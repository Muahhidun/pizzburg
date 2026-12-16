import { Injectable, Optional } from '@nestjs/common';
import { GeoService } from '../geo/geo.service';
import { distanceKm } from './batching';
import { PrismaService } from '../prisma/prisma.service';
import { shortName } from './names';
import { orderOf } from './task-order';
import { buildWoltReport } from '../wolt-drive/wolt-drive.stats';

/**
 * Отчёт по доставкам курьерского модуля (ТЗ §14).
 *
 * Зачем: по нему решаем, сколько курьеров нужно по часам и дням, и видим,
 * где теряются минуты — на кухне, в ожидании курьера или в дороге.
 *
 * Этапы заказа:
 * - «кухня» — от оформления до «Готов» на планшете;
 * - «ждал курьера» — от «Готов» до «Поехали»;
 * - «в пути» — от «Поехали» до «Доставлен»;
 * - «всего» — от оформления до «Доставлен».
 * Предзаказы в «кухню» и «всего» не входят: их время задаёт клиент.
 *
 * Часы и дни — по времени сервера (оно же время заведения).
 */

export type ReportTask = {
  id: string;
  kind: string;
  status: string;
  courierId: string | null;
  courierName: string | null;
  batchId: string | null;
  pickupMethod: string | null;
  /** DISPATCH — «Доставлен» отметила раздача */
  handoffMethod?: string | null;
  number: string;
  /** APP — наш заказ, POSTER — старое приложение или сайт через Poster */
  source?: string;
  orderAt: Date;
  scheduled: boolean;
  readyAt: Date | null;
  pickedUpAt: Date | null;
  deliveredAt: Date | null;
};

export type ReportShift = {
  courierId: string;
  courierName: string;
  startedAt: Date;
  endedAt: Date | null;
  endedBy: string | null;
};

export type ReportEvent = { type: string; courierId: string | null; taskId?: string | null; at?: Date };

export type ReportPayout = { courierId: string; amount: number };

const min = (a: Date | null, b: Date | null) =>
  a && b && b >= a ? (b.getTime() - a.getTime()) / 60_000 : null;

function stats(values: (number | null)[]) {
  const v = values.filter((x): x is number => x !== null).sort((a, b) => a - b);
  if (v.length === 0) return { count: 0, avg: null, median: null };
  const avg = v.reduce((s, x) => s + x, 0) / v.length;
  const mid = Math.floor(v.length / 2);
  const median = v.length % 2 ? v[mid] : (v[mid - 1] + v[mid]) / 2;
  return { count: v.length, avg: round(avg), median: round(median) };
}

const round = (x: number) => Math.round(x * 10) / 10;

const dayKey = (d: Date) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

/** Часы смены, попавшие в период */
function shiftHours(s: ReportShift, from: Date, to: Date, now: Date) {
  const start = Math.max(s.startedAt.getTime(), from.getTime());
  const end = Math.min((s.endedAt ?? now).getTime(), to.getTime());
  return end > start ? (end - start) / 3_600_000 : 0;
}

/**
 * Выгодно ли возить по два (Дом, 28.11.2026). Одиночный — «Забрал» →
 * «Доставлен». Связка — от «Забрал» до первого «Доставлен», от первого до
 * второго и вся поездка. Две одиночные поездки = 2 × одиночная + дорога
 * назад, поэтому сравниваем поездку связкой с удвоенной одиночной.
 * Отметки раздачи задним числом не берём: там время нажатия.
 */
export function tripStats(delivered: ReportTask[], marked: (t: ReportTask) => boolean) {
  const clean = delivered.filter((t) => !marked(t) && t.pickedUpAt && t.deliveredAt);
  const single = clean.filter((t) => !t.batchId);
  const groups = new Map<string, ReportTask[]>();
  for (const t of clean.filter((t) => t.batchId)) {
    groups.set(t.batchId!, [...(groups.get(t.batchId!) ?? []), t]);
  }
  const first: (number | null)[] = [];
  const second: (number | null)[] = [];
  const trip: (number | null)[] = [];
  for (const legs of groups.values()) {
    if (legs.length < 2) continue;
    legs.sort((a, b) => a.deliveredAt!.getTime() - b.deliveredAt!.getTime());
    const start = new Date(Math.min(...legs.map((l) => l.pickedUpAt!.getTime())));
    first.push(min(start, legs[0].deliveredAt));
    second.push(min(legs[0].deliveredAt, legs[legs.length - 1].deliveredAt));
    trip.push(min(start, legs[legs.length - 1].deliveredAt));
  }
  return {
    single: stats(single.map((t) => min(t.pickedUpAt, t.deliveredAt))),
    pairFirst: stats(first),
    pairSecond: stats(second),
    pairTrip: stats(trip),
  };
}

/**
 * «Я на месте» (Дом, 28.11.2026): до отметки — езда курьера, после —
 * ожидание клиента. Отказы — сколько раз нажимали далеко от адреса.
 */
export function arrivalStats(delivered: ReportTask[], events: ReportEvent[]) {
  const arrivedAt = new Map<string, Date>();
  for (const e of events) {
    if (e.type === 'ARRIVED' && e.taskId && e.at) arrivedAt.set(e.taskId, e.at);
  }
  const marked = delivered.filter((t) => arrivedAt.has(t.id));
  return {
    marked: marked.length,
    of: delivered.filter((t) => t.kind !== 'PICKUP').length,
    rejected: events.filter((e) => e.type === 'ARRIVE_REJECTED').length,
    drive: stats(marked.map((t) => (t.pickupMethod === 'DISPATCH' ? null : min(t.pickedUpAt, arrivedAt.get(t.id)!)))),
    wait: stats(marked.map((t) => (t.handoffMethod === 'DISPATCH' ? null : min(arrivedAt.get(t.id)!, t.deliveredAt)))),
  };
}

export function buildDeliveryReport(input: {
  from: Date;
  to: Date;
  now?: Date;
  tasks: ReportTask[];
  shifts: ReportShift[];
  events: ReportEvent[];
  payouts: ReportPayout[];
  /** Лимит длинного списка доставок */
  listLimit?: number;
}) {
  const { from, to, tasks, shifts, events, payouts } = input;
  const now = input.now ?? new Date();
  const delivered = tasks.filter((t) => t.status === 'DELIVERED');
  // Отметки раздачи задним числом (у планшета не было связи): время
  // нажатия, а не события, — в сроки их не берём, только в счёт
  const marked = (t: ReportTask) => t.pickupMethod === 'DISPATCH' || t.handoffMethod === 'DISPATCH';
  const stage = (t: ReportTask) => {
    const pickedLate = t.pickupMethod === 'DISPATCH';
    const deliveredLate = t.handoffMethod === 'DISPATCH';
    return {
      kitchen: t.scheduled || (pickedLate && deliveredLate) ? null : min(t.orderAt, t.readyAt),
      wait: pickedLate ? null : min(t.readyAt, t.pickedUpAt),
      onWay: pickedLate || deliveredLate ? null : min(t.pickedUpAt, t.deliveredAt),
      total: t.scheduled || deliveredLate ? null : min(t.orderAt, t.deliveredAt),
    };
  };
  const totals = delivered.map((t) => stage(t).total).filter((x): x is number => x !== null);
  const share = (limit: number, list: number[]) =>
    list.length ? Math.round((list.filter((x) => x <= limit).length / list.length) * 100) : null;
  const count = (type: string, courierId?: string) =>
    events.filter((e) => e.type === type && (!courierId || e.courierId === courierId)).length;

  const summary = {
    delivered: delivered.length,
    deliveredFromPoster: delivered.filter((t) => t.source === 'POSTER').length,
    failed: tasks.filter((t) => t.status === 'FAILED').length,
    inProgress: tasks.filter((t) => ['NEW', 'READY', 'ASSIGNED', 'PICKED_UP'].includes(t.status)).length,
    extraTrips: tasks.filter((t) => t.kind === 'EXTRA_TRIP').length,
    batches: new Set(tasks.map((t) => t.batchId).filter(Boolean)).size,
    manualPickups: tasks.filter((t) => t.pickupMethod === 'MANUAL').length,
    scanPickups: tasks.filter((t) => t.pickupMethod === 'SCAN').length,
    dispatchMarked: tasks.filter(marked).length,
    pickupTimeouts: count('PICKUP_TIMEOUT'),
    courierLeft: count('COURIER_LEFT'),
    couriers: new Set(shifts.map((s) => s.courierId)).size,
    shifts: shifts.length,
    shiftsClosedByCourier: shifts.filter((s) => s.endedBy === 'COURIER').length,
    shiftsClosedAuto: shifts.filter((s) => s.endedBy === 'AUTO').length,
    shiftsClosedByDispatch: shifts.filter((s) => s.endedBy === 'DISPATCH').length,
    shiftsOpen: shifts.filter((s) => !s.endedAt).length,
    within60: share(60, totals),
    within45: share(45, totals),
    kitchen: stats(delivered.map((t) => stage(t).kitchen)),
    wait: stats(delivered.map((t) => stage(t).wait)),
    onWay: stats(delivered.map((t) => stage(t).onWay)),
    total: stats(delivered.map((t) => stage(t).total)),
    trips: tripStats(delivered, marked),
    arrival: arrivalStats(delivered, events),
  };

  // По дням периода
  const days: string[] = [];
  for (let d = new Date(from); d < to; d.setDate(d.getDate() + 1)) days.push(dayKey(d));
  const byDay = days.map((day) => {
    const list = delivered.filter((t) => dayKey(t.orderAt) === day);
    const dayTotals = list.map((t) => stage(t).total).filter((x): x is number => x !== null);
    return {
      day,
      delivered: list.length,
      couriers: new Set(shifts.filter((s) => dayKey(s.startedAt) === day).map((s) => s.courierId)).size,
      total: stats(list.map((t) => stage(t).total)).avg,
      wait: stats(list.map((t) => stage(t).wait)).avg,
      onWay: stats(list.map((t) => stage(t).onWay)).avg,
      within60: share(60, dayTotals),
    };
  });

  // По часам: заказы и сколько курьеров было на смене в этот час (в среднем за день)
  const dayCount = Math.max(days.length, 1);
  const byHour = Array.from({ length: 24 }, (_, hour) => {
    const list = tasks.filter((t) => t.kind === 'DELIVERY' && t.orderAt.getHours() === hour);
    const done = list.filter((t) => t.status === 'DELIVERED');
    let courierHours = 0;
    for (const day of days) {
      const [y, m, d] = day.split('-').map(Number);
      const slotFrom = new Date(y, m - 1, d, hour);
      const slotTo = new Date(y, m - 1, d, hour + 1);
      for (const s of shifts) courierHours += shiftHours(s, slotFrom, slotTo, now);
    }
    return {
      hour,
      orders: list.length,
      ordersPerDay: round(list.length / dayCount),
      couriersOnShift: round(courierHours / dayCount),
      total: stats(done.map((t) => stage(t).total)).avg,
      wait: stats(done.map((t) => stage(t).wait)).avg,
    };
  }).filter((h) => h.orders > 0 || h.couriersOnShift > 0);

  // По курьерам
  const ids = [...new Set([...shifts.map((s) => s.courierId), ...tasks.map((t) => t.courierId).filter((x): x is string => !!x)])];
  const nameOf = (id: string) =>
    shifts.find((s) => s.courierId === id)?.courierName ??
    tasks.find((t) => t.courierId === id)?.courierName ??
    '—';
  const byCourier = ids
    .map((id) => {
      const mine = tasks.filter((t) => t.courierId === id);
      const done = mine.filter((t) => t.status === 'DELIVERED');
      const myShifts = shifts.filter((s) => s.courierId === id);
      return {
        courierId: id,
        name: nameOf(id),
        delivered: done.length,
        failed: mine.filter((t) => t.status === 'FAILED').length,
        extraTrips: done.filter((t) => t.kind === 'EXTRA_TRIP').length,
        batches: new Set(mine.map((t) => t.batchId).filter(Boolean)).size,
        manualPickups: mine.filter((t) => t.pickupMethod === 'MANUAL').length,
        dispatchMarked: mine.filter(marked).length,
        pickupTimeouts: count('PICKUP_TIMEOUT', id),
        left: count('COURIER_LEFT', id),
        onWay: stats(done.map((t) => stage(t).onWay)).avg,
        wait: stats(done.map((t) => stage(t).wait)).avg,
        shifts: myShifts.length,
        shiftsNotClosed: myShifts.filter((s) => s.endedBy !== 'COURIER').length,
        hours: round(myShifts.reduce((h, s) => h + shiftHours(s, from, to, now), 0)),
        earned: payouts.filter((p) => p.courierId === id).reduce((n, p) => n + p.amount, 0),
      };
    })
    .sort((a, b) => b.delivered - a.delivered || a.name.localeCompare(b.name));

  const iso = (d: Date | null) => d?.toISOString() ?? null;
  const list = [...tasks]
    .sort((a, b) => b.orderAt.getTime() - a.orderAt.getTime())
    .slice(0, input.listLimit ?? 300)
    .map((t) => {
      const s = stage(t);
      return {
        id: t.id,
        number: t.number,
        source: t.source ?? 'APP',
        kind: t.kind,
        status: t.status,
        courier: t.courierName,
        batch: !!t.batchId,
        pickupMethod: t.pickupMethod,
        dispatchMarked: marked(t),
        scheduled: t.scheduled,
        orderAt: iso(t.orderAt),
        readyAt: iso(t.readyAt),
        pickedUpAt: iso(t.pickedUpAt),
        deliveredAt: iso(t.deliveredAt),
        kitchen: s.kitchen === null ? null : Math.round(s.kitchen),
        wait: s.wait === null ? null : Math.round(s.wait),
        onWay: s.onWay === null ? null : Math.round(s.onWay),
        total: s.total === null ? null : Math.round(s.total),
      };
    });

  return { from: from.toISOString(), to: to.toISOString(), summary, byDay, byHour, byCourier, list };
}

@Injectable()
export class CourierReportService {
  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly geo?: GeoService,
  ) {}

  async report(tenantId: string, from: Date, to: Date) {
    const [tasks, shifts, events, payouts, wolt] = await Promise.all([
      this.prisma.deliveryTask.findMany({
        where: {
          tenantId,
          kind: { in: ['DELIVERY', 'EXTRA_TRIP'] },
          status: { not: 'CANCELLED' },
          createdAt: { gte: from, lt: to },
        },
        include: {
          courier: { select: { fullName: true } },
          order: { select: { number: true, createdAt: true, scheduledAt: true, address: true } },
        },
      }),
      this.prisma.courierShift.findMany({
        where: { tenantId, startedAt: { lt: to }, OR: [{ endedAt: null }, { endedAt: { gt: from } }] },
        include: { courier: { select: { fullName: true } } },
      }),
      this.prisma.deliveryTaskEvent.findMany({
        where: {
          tenantId,
          at: { gte: from, lt: to },
          type: { in: ['PICKUP_TIMEOUT', 'COURIER_LEFT', 'READY_UNDONE', 'ARRIVED', 'ARRIVE_REJECTED'] },
        },
        select: { type: true, courierId: true, taskId: true, at: true },
      }),
      this.prisma.courierPayoutLine.findMany({
        where: { tenantId, createdAt: { gte: from, lt: to } },
        select: { courierId: true, amount: true },
      }),
      this.prisma.woltDriveDelivery.findMany({
        where: { tenantId, calledAt: { gte: from, lt: to } },
        include: { order: { select: { number: true, createdAt: true, scheduledAt: true } } },
      }),
    ]);

    const gps = await this.gpsCheck(tenantId, tasks);
    const built = buildDeliveryReport({
      from,
      to,
      tasks: tasks.map((t) => ({
        id: t.id,
        kind: t.kind,
        status: t.status,
        courierId: t.courierId,
        courierName: t.courier ? shortName(t.courier.fullName) : null,
        batchId: t.batchId,
        pickupMethod: t.pickupMethod,
        handoffMethod: t.handoffMethod,
        number: orderOf(t).number,
        source: t.source,
        // Довоз считаем от его создания, а не от исходного заказа
        orderAt: t.kind === 'EXTRA_TRIP' ? t.createdAt : orderOf(t).createdAt,
        scheduled: t.kind !== 'EXTRA_TRIP' && !!orderOf(t).scheduledAt,
        readyAt: t.readyAt,
        pickedUpAt: t.pickedUpAt,
        deliveredAt: t.deliveredAt,
      })),
      shifts: shifts.map((s) => ({
        courierId: s.courierId,
        courierName: shortName(s.courier.fullName),
        startedAt: s.startedAt,
        endedAt: s.endedAt,
        endedBy: s.endedBy,
      })),
      events,
      payouts,
    });
    // Wolt против наших в те же часы (Дом, 16.12.2026)
    const woltReport = buildWoltReport(
      wolt.map((w) => ({
        orderNumber: w.order.number,
        orderCreatedAt: w.order.createdAt,
        scheduled: !!w.order.scheduledAt,
        status: w.status,
        requestedBy: w.requestedBy,
        priceMinor: w.quoteCurrency === 'KZT' ? w.quotePriceAmount : 0,
        pickupEtaMinutes: w.pickupEtaMinutes,
        dropoffEtaMinutes: w.dropoffEtaMinutes,
        calledAt: w.calledAt,
        courierArrivedAt: w.courierArrivedAt,
        pickedUpAt: w.pickedUpAt,
        dropoffArrivedAt: w.dropoffArrivedAt,
        deliveredAt: w.deliveredAt,
      })),
      tasks
        .filter((t) => t.kind === 'DELIVERY' && t.status === 'DELIVERED')
        .map((t) => ({
          orderAt: orderOf(t).createdAt,
          scheduled: !!orderOf(t).scheduledAt,
          readyAt: t.readyAt,
          pickedUpAt: t.pickedUpAt,
          deliveredAt: t.deliveredAt,
          marked: t.pickupMethod === 'DISPATCH' || t.handoffMethod === 'DISPATCH',
        })),
    );
    return { ...built, summary: { ...built.summary, gps }, wolt: woltReport };
  }

  /**
   * Проверка «Я на месте» на живых данных (Дом, 28.11.2026): у скольких
   * адресов есть координаты и далеко ли от них курьер жмёт «Доставлен».
   * Если почти все «Доставлен» ближе 150 м — радиус выбран верно.
   */
  private async gpsCheck(
    tenantId: string,
    tasks: {
      kind: string;
      status: string;
      handoffMethod?: string | null;
      handoffLat?: number | null;
      handoffLng?: number | null;
      order?: { address?: unknown } | null;
      external?: unknown;
    }[],
  ) {
    const tenant = await this.prisma.tenant.findUnique({ where: { id: tenantId }, select: { slug: true } });
    const done = tasks.filter((t) => t.kind === 'DELIVERY' && t.status === 'DELIVERED');
    let withCoords = 0;
    const distances: number[] = [];
    for (const t of done) {
      const addr = (orderOf(t as any).address ?? null) as { street?: string; house?: string; lat?: number; lng?: number } | null;
      let point = addr && typeof addr.lat === 'number' && typeof addr.lng === 'number' ? { lat: addr.lat, lng: addr.lng } : null;
      if (!point && addr && tenant && this.geo) {
        point = await this.geo.coordsOf(tenant.slug, addr.street ?? '', addr.house ?? '').catch(() => null);
      }
      if (!point) continue;
      withCoords++;
      if (t.handoffMethod === 'DISPATCH' || typeof t.handoffLat !== 'number' || typeof t.handoffLng !== 'number') continue;
      distances.push(Math.round(distanceKm(point, { lat: t.handoffLat, lng: t.handoffLng }) * 1000));
    }
    const share = (m: number) =>
      distances.length ? Math.round((distances.filter((d) => d <= m).length / distances.length) * 100) : null;
    return {
      delivered: done.length,
      withCoords,
      withGps: distances.length,
      distanceM: stats(distances),
      within150: share(150),
      within300: share(300),
    };
  }
}
