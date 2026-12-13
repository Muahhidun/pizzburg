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
import { buildNorm, indexText, rankSpeed, SpeedRow, SpeedTrip } from './speed-rating';
import { orderOf } from './task-order';

const DEFAULT_TIMEZONE = 'Asia/Almaty';
/** Место в рейтинге — от 6 одиночных поездок за неделю и минимум в 2 разных дня (Дом, 06.12.2026) */
const MIN_TRIPS = 6;
const MIN_DAYS = 2;
const NORM_DAYS = 28;
const CACHE_MS = 10 * 60_000;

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

  /** Понедельник 10:00 по Экибастузу — итог прошлой недели */
  @Cron('0 0 5 * * 1', { timeZone: 'UTC' })
  async weeklyResults(now = new Date()) {
    const tenants = await this.prisma.courier.findMany({ distinct: ['tenantId'], select: { tenantId: true } });
    for (const { tenantId } of tenants) {
      try {
        const r = await this.rating(tenantId, -1, now);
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
