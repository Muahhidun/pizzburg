import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { adminBaseUrl, esc, TelegramService } from '../telegram/telegram.service';
import { AssignmentService } from './assignment.service';
import { Point } from './batching';
import { hm } from './courier-alerts.service';
import { LIVE_EVENT } from './courier-live.service';
import { analyzeTrip, backAt, clean, issueLines, RouteIssue, TripInput, TripRoute } from './courier-route';
import { TracePoint, tracePoints } from './courier-trace';
import { shortName } from './names';
import { roadsNear } from './road-graph';
import { orderOf } from './task-order';
import { isTaxi } from './taxi-handoff';
import { WOLT_FLAG } from './wolt-handoff';

export const ROUTE_EVENT = 'ROUTE_CHECK';

/** Столько ждём возврата; дольше — пишем «не вернулся» и больше не ждём */
const WAIT_BACK_MIN = 45;
/** Насколько старые поездки разбираем: перезапуск сервера, задержка крона */
const LOOKBACK_MIN = 120;

const taskInclude = {
  order: { select: { number: true, createdAt: true, scheduledAt: true, address: true } },
  courier: { select: { fullName: true } },
  shift: { select: { endedAt: true } },
  venue: { select: { address: true, lat: true, lng: true } },
  tenant: { select: { slug: true, settings: true } },
} satisfies Prisma.DeliveryTaskInclude;
type Task = Prisma.DeliveryTaskGetPayload<{ include: typeof taskInclude }>;

type RouteMeta = { numbers: string[]; issues: RouteIssue[] };

export function routeAlertsOn(settings: unknown): boolean {
  return (settings as any)?.couriers?.routeAlerts !== false;
}

/**
 * Крюки и долгий возврат (Дом, 29.12.2026): после каждой поездки сверяем
 * трек курьера с адресами. Есть на что посмотреть — сообщение руководству
 * со ссылкой на карту. Курьеру и кассирам не пишем: сначала смотрим сами.
 */
@Injectable()
export class CourierRouteService {
  private readonly logger = new Logger(CourierRouteService.name);
  /** Дороги города; подменяется в тестах */
  roads: (venue: Point) => { km(from: Point, to: Point): number | null } | null = roadsNear;

  constructor(
    private readonly prisma: PrismaService,
    private readonly telegram: TelegramService,
    private readonly assignment: AssignmentService,
  ) {}

  @Cron('45 * * * * *', { waitForCompletion: true })
  async tick() {
    try {
      await this.check();
    } catch (e) {
      this.logger.error(`Маршруты курьеров: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  async check(now = new Date()): Promise<number> {
    const recent = await this.prisma.deliveryTask.findMany({
      where: {
        status: 'DELIVERED',
        kind: { in: ['DELIVERY', 'EXTRA_TRIP'] },
        courierId: { not: null },
        pickedUpAt: { not: null },
        deliveredAt: { gte: new Date(now.getTime() - LOOKBACK_MIN * 60_000), lte: now },
        events: { none: { type: ROUTE_EVENT } },
      },
      include: taskInclude,
      orderBy: { deliveredAt: 'asc' },
    });
    const seen = new Set<string>();
    let sent = 0;
    for (const task of recent) {
      const key = task.batchId ?? task.id;
      if (seen.has(key) || isTaxi(task) || task.flags.includes(WOLT_FLAG) || !routeAlertsOn(task.tenant.settings)) continue;
      seen.add(key);
      try {
        if (await this.checkTrip(task, now)) sent++;
      } catch (e) {
        this.logger.warn(`Маршрут №${orderOf(task).number}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    return sent;
  }

  private async checkTrip(task: Task, now: Date): Promise<boolean> {
    const legs = await this.legs(task);
    // Связка ещё не довезена — ждём; «не доставлен» — другой разговор, не маршрут
    if (legs.some((l) => ['NEW', 'READY', 'ASSIGNED', 'PICKED_UP'].includes(l.status))) return false;
    const trip = await this.load(legs, now);
    if (trip && !trip.closed) return false;
    const route = trip ? analyzeTrip(this.withRoads(trip.input)) : null;
    // Мелочь не копим и не шлём: её видно на карте поездки из «Отчёта доставок»
    const issues = route?.loud ? route.issues : [];
    const numbers = legs.map((l) => orderOf(l).number);
    // Сначала отметка на каждом заказе, потом сообщение: лучше промолчать, чем слать дважды
    const meta: RouteMeta = { numbers, issues };
    await this.prisma.deliveryTaskEvent.createMany({
      data: legs
        .filter((l) => l.status === 'DELIVERED')
        .map((l) => ({
          tenantId: l.tenantId,
          taskId: l.id,
          shiftId: l.shiftId,
          courierId: l.courierId,
          type: ROUTE_EVENT,
          actor: 'SYSTEM',
          at: now,
          // Находки — на одном заказе связки, иначе поездка попадёт в список дважды
          meta: (l.id === task.id ? meta : { numbers, issues: [] }) as unknown as Prisma.InputJsonValue,
        })),
    });
    if (issues.length === 0) return false;
    const base = adminBaseUrl();
    const text =
      `🧭 <b>${esc(shortName(task.courier?.fullName ?? 'Курьер'))} · ${numbers.map((n) => `№${n}`).join(' + ')}</b>\n` +
      issueLines(issues, hm).map((l) => `• ${esc(l)}`).join('\n') +
      (base ? `\n\n<a href="${base}/couriers/trip?task=${task.id}">🗺 Маршрут на карте</a>` : '');
    await this.telegram.notify(task.tenantId, text, 'couriers', { silent: true });
    return true;
  }

  /** Все заказы поездки: связка целиком или один */
  private async legs(task: Task): Promise<Task[]> {
    if (!task.batchId) return [task];
    return this.prisma.deliveryTask.findMany({
      where: { batchId: task.batchId, courierId: task.courierId },
      include: taskInclude,
      orderBy: [{ deliveredAt: 'asc' }, { batchSeq: 'asc' }],
    });
  }

  /** Точка клиента: адрес, а без него — где курьер отметил «Доставлен» */
  private async dropPoint(t: Task): Promise<{ point: Point; approx: boolean } | null> {
    const p = await this.assignment.pointOf(t.tenant.slug, orderOf(t).address);
    if (p) return { point: p, approx: false };
    return t.handoffLat != null && t.handoffLng != null
      ? { point: { lat: t.handoffLat, lng: t.handoffLng }, approx: true }
      : null;
  }

  /**
   * Поездка с треком. `closed` — можно подводить итог: вернулся, закрыл
   * смену, повёз следующий заказ или вышло время ожидания.
   */
  private async load(
    legs: Task[],
    now: Date,
  ): Promise<{ input: TripInput; closed: boolean; points: TracePoint[] } | null> {
    const done = legs.filter((l) => l.status === 'DELIVERED' && l.deliveredAt && l.pickedUpAt);
    if (done.length === 0 || done.length < legs.length || !done[0].courierId) return null;
    const venue = await this.assignment.venuePoint(done[0].tenant.slug, done[0].venue);
    const points = await Promise.all(done.map((l) => this.dropPoint(l)));
    if (!venue || points.some((p) => !p)) return null;
    const { courierId, tenantId, shiftId } = done[0];
    const pickedUpAt = new Date(Math.min(...done.map((l) => l.pickedUpAt!.getTime())));
    const end = done[done.length - 1].deliveredAt!;
    const limit = new Date(end.getTime() + WAIT_BACK_MIN * 60_000);
    const [scan, next, events] = await Promise.all([
      this.prisma.deliveryTaskEvent.findFirst({
        where: { tenantId, courierId, type: 'CHECK_IN', at: { gt: end } },
        orderBy: { at: 'asc' },
        select: { at: true },
      }),
      this.prisma.deliveryTask.findFirst({
        where: { courierId, pickedUpAt: { gt: end } },
        orderBy: { pickedUpAt: 'asc' },
        select: { pickedUpAt: true },
      }),
      this.prisma.deliveryTaskEvent.findMany({
        where: { tenantId, courierId, type: LIVE_EVENT, at: { gte: pickedUpAt, lte: limit < now ? limit : now } },
        orderBy: { at: 'asc' },
        select: { at: true, meta: true },
      }),
    ]);
    const track = clean(tracePoints(events));
    const shiftEnd = shiftId ? (done[0].shift?.endedAt ?? null) : null;
    const until = new Date(
      Math.min(...[now, limit, scan?.at, next?.pickedUpAt, shiftEnd && shiftEnd > end ? shiftEnd : null]
        .filter((d): d is Date => !!d).map((d) => d.getTime())),
    );
    const returned = backAt(track.filter((p) => p.at > end && p.at <= until), venue);
    const scannedAt = scan && scan.at <= limit ? scan.at : next?.pickedUpAt && next.pickedUpAt <= limit ? next.pickedUpAt : null;
    return {
      closed: !!returned || !!scannedAt || !!shiftEnd || now >= limit,
      points: track,
      input: {
        venue,
        drops: done.map((l, i) => ({ point: points[i]!.point, seq: l.batchSeq ?? i + 1, deliveredAt: l.deliveredAt! })),
        approx: points.some((p) => p!.approx),
        pickedUpAt,
        points: track,
        until,
        scannedAt: scannedAt && scannedAt <= until ? scannedAt : null,
        // Закрыл смену, не доехав, — поехал домой, а не в ТРЦ
        skipBack: !!shiftEnd && !returned && !(scannedAt && scannedAt <= shiftEnd),
      },
    };
  }

  /** Обычный путь по дорогам. Не посчитался — судим по прямой, как раньше */
  private withRoads(input: TripInput): TripInput {
    if (input.approx) return input;
    try {
      const roads = this.roads(input.venue);
      if (!roads) return input;
      let outKm: number | null = 0;
      let from = input.venue;
      for (const { point } of input.drops) {
        const km = roads.km(from, point);
        outKm = outKm == null || km == null ? null : outKm + km;
        from = point;
      }
      return { ...input, road: { outKm, backKm: roads.km(from, input.venue) } };
    } catch (e) {
      this.logger.warn(`Дороги города: ${e instanceof Error ? e.message : String(e)}`);
      return input;
    }
  }

  /** Поездка для карты в админке */
  async trip(tenantId: string, taskId: string, now = new Date()) {
    const task = await this.prisma.deliveryTask.findFirst({ where: { id: taskId, tenantId }, include: taskInclude });
    if (!task) throw new NotFoundException('Поездка не найдена');
    const legs = await this.legs(task);
    const trip = await this.load(legs, now);
    const route: TripRoute | null = trip ? analyzeTrip(this.withRoads(trip.input)) : null;
    const splitAt = route?.back?.from ?? null;
    const endAt = route?.back?.to ?? legs[legs.length - 1].deliveredAt?.toISOString() ?? null;
    return {
      courier: task.courier ? shortName(task.courier.fullName) : null,
      pickedUpAt: trip?.input.pickedUpAt.toISOString() ?? task.pickedUpAt?.toISOString() ?? null,
      venue: trip?.input.venue ?? null,
      drops: legs.map((l, i) => {
        const a = (orderOf(l).address ?? {}) as { street?: string; house?: string };
        return {
          number: orderOf(l).number,
          address: [a.street, a.house].filter(Boolean).join(', '),
          deliveredAt: l.deliveredAt?.toISOString() ?? null,
          ...(trip?.input.drops[i]?.point ?? { lat: null, lng: null }),
        };
      }),
      lines: route ? issueLines(route.issues, hm) : [],
      out: route?.out ?? null,
      back: route?.back ?? null,
      // Почему маршрута нет: не доставлен, адрес без точки или нет трансляции
      noRoute: route ? null : trip ? 'Трансляции за эту поездку нет или точек слишком мало' : 'Поездка не завершена или у адреса нет точки на карте',
      points: (trip?.points ?? [])
        .filter((p) => !endAt || p.at.toISOString() <= endAt)
        .map((p) => ({ at: p.at.toISOString(), lat: p.lat, lng: p.lng, back: !!splitAt && p.at.toISOString() > splitAt })),
    };
  }

  /**
   * Поездки с находками за последние дни — новые сверху. `trips` — сколько
   * всего поездок у курьера: кто больше ездит, у того и находок больше.
   */
  async flagged(tenantId: string, days: number, now = new Date()) {
    const events = await this.prisma.deliveryTaskEvent.findMany({
      where: { tenantId, type: ROUTE_EVENT, at: { gte: new Date(now.getTime() - days * 86_400_000) } },
      orderBy: { at: 'desc' },
      select: { taskId: true, at: true, meta: true, task: { select: { pickedUpAt: true, courier: { select: { fullName: true } } } } },
    });
    const marks = events.map((e) => ({ e, meta: e.meta as unknown as RouteMeta | null }));
    const nameOf = (e: (typeof events)[number]) => (e.task?.courier ? shortName(e.task.courier.fullName) : '—');
    // Связка отмечена на каждом заказе, а поездка одна
    const trips: Record<string, number> = {};
    const seen = new Set<string>();
    for (const { e, meta } of marks) {
      const key = meta?.numbers?.length ? [...meta.numbers].sort().join('+') : (e.taskId ?? '');
      if (seen.has(key)) continue;
      seen.add(key);
      trips[nameOf(e)] = (trips[nameOf(e)] ?? 0) + 1;
    }
    const rows = marks
      .filter(({ meta }) => !!meta?.issues?.length)
      .map(({ e, meta }) => ({
        taskId: e.taskId,
        at: (e.task?.pickedUpAt ?? e.at).toISOString(),
        courier: nameOf(e),
        numbers: meta!.numbers,
        lines: issueLines(meta!.issues, hm),
      }));
    return { rows, trips };
  }
}
