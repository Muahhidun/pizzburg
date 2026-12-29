import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { PrismaService } from '../prisma/prisma.service';
import { esc, TelegramService } from '../telegram/telegram.service';
import { AssignmentService } from './assignment.service';
import { CourierActorValue } from './courier-auth.guard';
import { localDayStartUtc, localYmd } from './delivery-forecast.service';
import { addDaysYmd } from './forecast';
import { distanceKm, Point } from './batching';
import { shortName } from './names';
import { courierSettings } from './courier-settings';
import { slowCouriers, slowText, Trip } from './slow-trips';
import { buildNorm, indexText, rankSpeed, SpeedRow, SpeedTrip } from './speed-rating';
import { orderOf } from './task-order';
import { buildTripNorm, TripNorm } from './trip-norm';

const DEFAULT_TIMEZONE = 'Asia/Almaty';
/** Место в рейтинге — от 6 одиночных поездок за неделю и минимум в 2 разных дня (Дом, 06.12.2026) */
const MIN_TRIPS = 6;
const MIN_DAYS = 2;
const NORM_DAYS = 28;
const CACHE_MS = 10 * 60_000;
/** Обычное время поездки меняется медленно — раз в 6 часов достаточно */
const TRIP_NORM_MS = 6 * 60 * 60_000;

type Week = { from: Date; to: Date; label: string; key: string };
type Rated = { week: Week; rows: (SpeedRow & { name: string })[] };

/**
 * Рейтинг скорости курьеров: в приложении курьера всегда, итог прошлой
 * недели — в понедельник сообщением каждому и таблицей админам.
 */
@Injectable()
export class CourierRatingService {
  private readonly logger = new Logger(CourierRatingService.name);
  private readonly cache = new Map<string, { at: number; value: Rated }>();
  private readonly norms = new Map<string, { at: number; value: Promise<TripNorm> }>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly assignment: AssignmentService,
    private readonly telegram: TelegramService,
  ) {}

  /** Неделя с понедельника по времени заведения; offset −1 — прошлая */
  week(now: Date, timezone: string, offset = 0): Week {
    const today = localYmd(now, timezone);
    const weekday = (new Date(`${today}T00:00:00Z`).getUTCDay() + 6) % 7; // пн = 0
    const monday = addDaysYmd(today, -weekday + offset * 7);
    const sunday = addDaysYmd(monday, 6);
    const dm = (ymd: string) => `${ymd.slice(8, 10)}.${ymd.slice(5, 7)}`;
    return {
      from: localDayStartUtc(monday, timezone),
      to: offset === 0 ? now : localDayStartUtc(addDaysYmd(monday, 7), timezone),
      label: `${dm(monday)}–${dm(sunday)}`,
      key: monday,
    };
  }

  /** Одиночные поездки с отметками курьера и расстоянием от раздачи */
  private async trips(tenantId: string, slug: string, from: Date, to: Date, timezone: string): Promise<SpeedTrip[]> {
    const tasks = await this.prisma.deliveryTask.findMany({
      where: {
        tenantId,
        kind: 'DELIVERY',
        status: 'DELIVERED',
        batchId: null,
        courierId: { not: null },
        pickedUpAt: { not: null },
        deliveredAt: { gte: from, lt: to },
        pickupMethod: { in: ['SCAN', 'MANUAL'] },
        // Раздача закрыла за курьера или «Не получается отметить» — время не его
        NOT: [{ handoffMethod: 'DISPATCH' }, { flags: { has: 'UNVERIFIED_HANDOFF' } }],
      },
      select: {
        courierId: true,
        venueId: true,
        pickedUpAt: true,
        deliveredAt: true,
        external: true,
        order: { select: { number: true, address: true } },
        venue: { select: { address: true, lat: true, lng: true } },
      },
    });
    const venues = new Map<string, Point | null>();
    const out: SpeedTrip[] = [];
    for (const t of tasks) {
      if (!venues.has(t.venueId)) venues.set(t.venueId, await this.assignment.venuePoint(slug, t.venue));
      const venue = venues.get(t.venueId);
      const point = await this.assignment.pointOf(slug, orderOf(t).address);
      if (!venue || !point) continue;
      out.push({
        courierId: t.courierId!,
        km: distanceKm(venue, point),
        minutes: (t.deliveredAt!.getTime() - t.pickedUpAt!.getTime()) / 60_000,
        day: localYmd(t.deliveredAt!, timezone),
      });
    }
    return out;
  }

  /** Обычное время поездки по расстоянию за 4 недели — для вопросов курьеру и тревог */
  tripNorm(tenantId: string, now = new Date()): Promise<TripNorm> {
    const hit = this.norms.get(tenantId);
    if (hit && now.getTime() - hit.at < TRIP_NORM_MS) return hit.value;
    const value = (async () => {
      const tenant = await this.prisma.tenant.findUnique({ where: { id: tenantId }, select: { slug: true, settings: true } });
      const timezone = ((tenant?.settings as any)?.timezone as string) ?? DEFAULT_TIMEZONE;
      const from = new Date(now.getTime() - NORM_DAYS * 86_400_000);
      return buildTripNorm(await this.trips(tenantId, tenant?.slug ?? '', from, now, timezone));
    })();
    this.norms.set(tenantId, { at: now.getTime(), value });
    // Не посчиталось — не запоминаем ошибку на 6 часов
    value.catch(() => this.norms.delete(tenantId));
    return value;
  }

  async rating(tenantId: string, offset = 0, now = new Date()): Promise<Rated> {
    const tenant = await this.prisma.tenant.findUnique({ where: { id: tenantId }, select: { slug: true, settings: true } });
    const timezone = ((tenant?.settings as any)?.timezone as string) ?? DEFAULT_TIMEZONE;
    const week = this.week(now, timezone, offset);
    const key = `${tenantId}:${week.key}:${offset}`;
    const hit = this.cache.get(key);
    if (hit && now.getTime() - hit.at < CACHE_MS) return hit.value;

    const slug = tenant?.slug ?? '';
    const [history, current] = await Promise.all([
      this.trips(tenantId, slug, new Date(week.to.getTime() - NORM_DAYS * 86_400_000), week.to, timezone),
      this.trips(tenantId, slug, week.from, week.to, timezone),
    ]);
    const rows = rankSpeed(current, buildNorm(history), { minTrips: MIN_TRIPS, minDays: MIN_DAYS });
    const couriers = await this.prisma.courier.findMany({
      where: { id: { in: rows.map((r) => r.courierId) } },
      select: { id: true, fullName: true },
    });
    const names = new Map(couriers.map((c) => [c.id, shortName(c.fullName)]));
    const value = { week, rows: rows.map((r) => ({ ...r, name: names.get(r.courierId) ?? 'Курьер' })) };
    this.cache.set(key, { at: now.getTime(), value });
    return value;
  }

  /**
   * Для приложения курьера: места и проценты без числа доставок у других —
   * по нему видно, кто сколько заработал.
   */
  async forCourier(actor: CourierActorValue) {
    const view = (r: Rated) => {
      const mine = r.rows.find((x) => x.courierId === actor.courier.id) ?? null;
      return {
        label: r.week.label,
        key: r.week.key,
        top: r.rows.filter((x) => x.place !== null).slice(0, 10).map((x) => ({
          place: x.place,
          name: x.name,
          percent: x.percent,
          me: x.courierId === actor.courier.id,
        })),
        me: mine
          ? {
              place: mine.place,
              percent: mine.percent,
              trips: mine.trips,
              days: mine.days,
              needed: Math.max(0, MIN_TRIPS - mine.trips),
              neededDays: Math.max(0, MIN_DAYS - mine.days),
            }
          : { place: null, percent: null, trips: 0, days: 0, needed: MIN_TRIPS, neededDays: MIN_DAYS },
      };
    };
    const [current, last] = await Promise.all([this.rating(actor.tenantId, 0), this.rating(actor.tenantId, -1)]);
    return { minTrips: MIN_TRIPS, minDays: MIN_DAYS, current: view(current), last: view(last) };
  }

  /**
   * Кто часто возит долго и кто закрывал заказы без проверки места — для
   * недельного сообщения руководству (Дом, 25.12.2026). Одиночные, связки
   * целиком и дорога назад; ожидание клиента после «Я на месте» вычитаем.
   */
  async slowReport(tenantId: string, offset = 0, now = new Date()): Promise<string> {
    const tenant = await this.prisma.tenant.findUnique({ where: { id: tenantId }, select: { slug: true, settings: true } });
    const timezone = ((tenant?.settings as any)?.timezone as string) ?? DEFAULT_TIMEZONE;
    const slug = tenant?.slug ?? '';
    const cfg = courierSettings(tenant?.settings);
    const week = this.week(now, timezone, offset);
    const norm = buildNorm(
      await this.trips(tenantId, slug, new Date(week.to.getTime() - NORM_DAYS * 86_400_000), week.to, timezone),
    );
    const [tasks, events] = await Promise.all([
      this.prisma.deliveryTask.findMany({
        where: {
          tenantId,
          kind: 'DELIVERY',
          status: 'DELIVERED',
          courierId: { not: null },
          pickedUpAt: { not: null },
          deliveredAt: { gte: week.from, lt: week.to },
        },
        select: {
          id: true, courierId: true, shiftId: true, venueId: true, batchId: true, pickedUpAt: true, deliveredAt: true,
          pickupMethod: true, handoffMethod: true, flags: true, external: true,
          order: { select: { number: true, address: true } },
          venue: { select: { address: true, lat: true, lng: true } },
        },
        orderBy: { deliveredAt: 'asc' },
      }),
      this.prisma.deliveryTaskEvent.findMany({
        where: { tenantId, type: { in: ['ARRIVED', 'CHECK_IN'] }, at: { gte: week.from, lt: week.to } },
        select: { type: true, taskId: true, shiftId: true, at: true },
        orderBy: { at: 'asc' },
      }),
    ]);
    const min = (a: Date, b: Date) => (b.getTime() - a.getTime()) / 60_000;
    const arrived = new Map<string, Date>();
    for (const e of events) if (e.type === 'ARRIVED' && e.taskId && !arrived.has(e.taskId)) arrived.set(e.taskId, e.at);
    const waited = (t: (typeof tasks)[number]) => {
      const at = arrived.get(t.id);
      return at ? Math.max(0, min(at, t.deliveredAt!)) : 0;
    };
    // Отметки раздачи и «Не получается отметить» — время не курьера
    const honest = (t: (typeof tasks)[number]) =>
      ['SCAN', 'MANUAL'].includes(String(t.pickupMethod)) && t.handoffMethod !== 'DISPATCH' && !t.flags.includes('UNVERIFIED_HANDOFF');

    const venues = new Map<string, Point | null>();
    const groups = new Map<string, typeof tasks>();
    for (const t of tasks) {
      if (!venues.has(t.venueId)) venues.set(t.venueId, await this.assignment.venuePoint(slug, t.venue));
      const key = t.batchId ?? t.id;
      groups.set(key, [...(groups.get(key) ?? []), t]);
    }
    const trips: Trip[] = [];
    for (const legs of groups.values()) {
      const last = legs[legs.length - 1];
      const venue = venues.get(last.venueId);
      if (!venue || legs.length > 2 || !legs.every(honest)) continue;
      const points = await Promise.all(legs.map((t) => this.assignment.pointOf(slug, orderOf(t).address)));
      if (points.some((p) => !p)) continue;
      const pickedUp = new Date(Math.min(...legs.map((t) => t.pickedUpAt!.getTime())));
      const minutes = min(pickedUp, last.deliveredAt!) - legs.reduce((s, t) => s + waited(t), 0);
      const expected =
        norm(distanceKm(venue, points[0]!)) +
        // Второй адрес: переезд и остановка — те же оценки, что при сборе связки
        (points[1] ? distanceKm(points[0]!, points[1]) * cfg.driveMinPerKm + cfg.stopMin : 0);
      // Сутки «в пути» — забытая отметка, а не поездка
      if (minutes < 2 || minutes > 120) continue;
      trips.push({ courierId: last.courierId!, kind: legs.length === 2 ? 'PAIR' : 'ONE', minutes, expected });

      const back = events.find((e) => e.type === 'CHECK_IN' && e.shiftId === last.shiftId && e.at > last.deliveredAt!);
      const nextPickup = tasks.find((t) => t.shiftId === last.shiftId && t.pickedUpAt! > last.deliveredAt!);
      if (!last.shiftId || !back || (nextPickup && nextPickup.pickedUpAt! < back.at)) continue;
      const home = min(last.deliveredAt!, back.at);
      if (home <= 120) {
        trips.push({ courierId: last.courierId!, kind: 'RETURN', minutes: home, expected: norm(distanceKm(venue, points[points.length - 1]!)) });
      }
    }

    const unverified = new Map<string, number>();
    for (const t of tasks) {
      if (t.flags.includes('UNVERIFIED_HANDOFF')) unverified.set(t.courierId!, (unverified.get(t.courierId!) ?? 0) + 1);
    }
    const couriers = await this.prisma.courier.findMany({
      where: { id: { in: [...new Set(tasks.map((t) => t.courierId!))] } },
      select: { id: true, fullName: true },
    });
    const names = new Map(couriers.map((c) => [c.id, shortName(c.fullName)]));
    const name = (id: string) => names.get(id) ?? 'Курьер';
    return (
      slowText(slowCouriers(trips), name) +
      (unverified.size
        ? '\n\n📍 <b>«Доставлен» без проверки места</b>\n' +
          [...unverified].sort((a, b) => b[1] - a[1]).map(([id, n]) => `• ${esc(name(id))} — ${n}`).join('\n')
        : '')
    );
  }

  /** Понедельник 10:00 по Экибастузу — итог прошлой недели */
  @Cron('0 0 5 * * 1', { timeZone: 'UTC' })
  async weeklyResults(now = new Date()) {
    const tenants = await this.prisma.courier.findMany({ distinct: ['tenantId'], select: { tenantId: true } });
    for (const { tenantId } of tenants) {
      try {
        const r = await this.rating(tenantId, -1, now);
        if (r.rows.length) {
          await this.slowReport(tenantId, -1, now)
            .then((text) => this.telegram.notify(tenantId, `📋 <b>Курьеры за неделю · ${r.week.label}</b>\n\n${text}`, 'reports'))
            .catch((e) => this.logger.warn(`Отчёт «кто возит долго» не ушёл: ${e instanceof Error ? e.message : e}`));
        }
        const ranked = r.rows.filter((x) => x.place !== null);
        if (ranked.length === 0) continue;
        const top = ranked
          .slice(0, 5)
          .map((x) => `${medal(x.place!)} ${esc(x.name)} — ${indexText(x.percent)}`)
          .join('\n');
        // Админам — вся таблица с числом поездок: по ней решают премии
        await this.telegram.notify(
          tenantId,
          `🏁 <b>Рейтинг скорости · ${r.week.label}</b>\n` +
            ranked.map((x) => `${medal(x.place!)} ${esc(x.name)} — ${indexText(x.percent)} · ${x.trips} поездок`).join('\n') +
            `\n\nИндекс 100 — средняя скорость всех курьеров на таких расстояниях, выше — быстрее.` +
            `\nБез места (меньше ${MIN_TRIPS} одиночных поездок или меньше ${MIN_DAYS} дней): ${r.rows.length - ranked.length}`, 'reports',
        );
        const couriers = await this.prisma.courier.findMany({
          where: { id: { in: r.rows.map((x) => x.courierId) }, status: 'ACTIVE' },
          select: { id: true, telegramUserId: true },
        });
        for (const c of couriers) {
          const mine = r.rows.find((x) => x.courierId === c.id)!;
          const you = mine.place
            ? `Вы — ${mine.place} место, ${indexText(mine.percent)}.`
            : `В рейтинг попадают от ${MIN_TRIPS} поездок минимум за ${MIN_DAYS} дня — у вас ${mine.trips} за ${mine.days} дн.`;
          await this.assignment
            .sendToCourier(tenantId, c.telegramUserId, `🏁 <b>Итоги недели по скорости · ${r.week.label}</b>\n${top}\n\n${you}`)
            .catch(() => undefined);
        }
      } catch (e) {
        this.logger.warn(`Рейтинг недели не ушёл: ${e instanceof Error ? e.message : e}`);
      }
    }
  }
}

const medal = (place: number) => (place === 1 ? '🥇' : place === 2 ? '🥈' : place === 3 ? '🥉' : `${place}.`);
