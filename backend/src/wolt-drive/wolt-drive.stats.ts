/**
 * Wolt Drive глазами владельца (Дом, 16.12.2026).
 *
 * Wolt — резерв на часы пик, когда наши курьеры не успевают. Он нужен,
 * только если реально разгружает: быстро приезжает к нам и быстро везёт.
 * Поэтому каждый вызов приходит в группу администраторов, а отчёт
 * «Доставки» сравнивает Wolt с нашими курьерами в те же часы.
 *
 * Этапы Wolt:
 * - «подача» — от вызова до «курьер у нас» (pickup_arrival);
 * - «ждал у нас» — от «курьер у нас» до «забрал»;
 * - «в пути» — от «забрал» до «доставил»;
 * - «от вызова» — от вызова до «доставил»;
 * - «всего» — от оформления заказа до «доставил».
 */

export type WoltTimeline = {
  calledAt: Date | null;
  courierArrivedAt: Date | null;
  pickedUpAt: Date | null;
  dropoffArrivedAt: Date | null;
  deliveredAt: Date | null;
};

const TIMELINE_FIELD: Record<string, keyof WoltTimeline> = {
  'order.pickup_arrival': 'courierArrivedAt',
  'order.picked_up': 'pickedUpAt',
  'order.dropoff_arrival': 'dropoffArrivedAt',
  'order.dropoff_completed': 'deliveredAt',
  'order.delivered': 'deliveredAt',
};

/**
 * Какое время этапа записать по событию Wolt. События могут приходить не
 * по порядку и повторно, поэтому берём самое раннее, а не последнее.
 */
export function woltTimelineUpdate(
  current: Pick<WoltTimeline, 'courierArrivedAt' | 'pickedUpAt' | 'dropoffArrivedAt' | 'deliveredAt'>,
  eventType: string,
  at: Date,
): Partial<WoltTimeline> {
  const field = TIMELINE_FIELD[eventType];
  if (!field || field === 'calledAt') return {};
  const existing = current[field];
  return !existing || at < existing ? { [field]: at } : {};
}

export const WOLT_FINAL_STATUSES = ['DELIVERED', 'CUSTOMER_NO_SHOW', 'REJECTED', 'CANCELLED'];

const minutesBetween = (a: Date | null | undefined, b: Date | null | undefined) =>
  a && b && b >= a ? (b.getTime() - a.getTime()) / 60_000 : null;

const esc = (v: string) => v.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const tenge = (v: number) => `${Math.round(v).toLocaleString('ru-RU').replace(/\s/g, ' ')} ₸`;
const mins = (v: number | null) => (v === null ? '—' : `${Math.round(v)} мин`);

/** Сообщение в «Отчёты и действия кассиров» сразу после вызова. */
export function woltCalledMessage(input: {
  orderNumber: number;
  orderTotal: number;
  actorName: string;
  priceMinor: number;
  limitTenge: number;
  pickupEtaMinutes: number | null;
  dropoffEtaMinutes: number | null;
  pickupAddress?: string | null;
  today: { wolt: number; deliveries: number };
}) {
  const share = input.today.deliveries
    ? Math.round((input.today.wolt / input.today.deliveries) * 100)
    : null;
  return [
    `🛵 <b>Вызван курьер Wolt</b> · №${input.orderNumber}`,
    `Вызвал(а): ${esc(input.actorName)}`,
    `Заказ ${tenge(input.orderTotal)} · Wolt ${tenge(input.priceMinor / 100)} (лимит ${tenge(input.limitTenge)})`,
    `Обещают: курьер у нас через ${mins(input.pickupEtaMinutes)}, у клиента через ${mins(input.dropoffEtaMinutes)}`,
    ...(input.pickupAddress ? [`Забирать поедет: ${esc(input.pickupAddress)}`] : []),
    `Сегодня через Wolt: ${input.today.wolt} из ${input.today.deliveries} доставок` +
      (share === null ? '' : ` (${share}%)`),
  ].join('\n');
}

/** Итог вызова: сколько на самом деле заняли этапы и сравнение с обещанием. */
export function woltFinishedMessage(input: {
  orderNumber: number;
  status: string;
  orderCreatedAt: Date;
  timeline: WoltTimeline;
  pickupEtaMinutes: number | null;
  dropoffEtaMinutes: number | null;
}) {
  const t = input.timeline;
  const title: Record<string, string> = {
    DELIVERED: '✅ <b>Wolt доставил</b>',
    CUSTOMER_NO_SHOW: '⚠️ <b>Wolt: клиент не вышел</b>',
    REJECTED: '❌ <b>Wolt отменил доставку</b>',
    CANCELLED: '❌ <b>Wolt отменил доставку</b>',
  };
  const arrive = minutesBetween(t.calledAt, t.courierArrivedAt);
  const fromCall = minutesBetween(t.calledAt, t.deliveredAt);
  const late = fromCall !== null && input.dropoffEtaMinutes !== null
    ? Math.round(fromCall - input.dropoffEtaMinutes)
    : null;
  const lines = [`${title[input.status] ?? `Wolt: ${esc(input.status)}`} · №${input.orderNumber}`];
  if (arrive !== null) {
    lines.push(
      `Курьер у нас через ${mins(arrive)}` +
        (input.pickupEtaMinutes !== null ? ` (обещали ${input.pickupEtaMinutes})` : ''),
    );
  }
  const waited = minutesBetween(t.courierArrivedAt, t.pickedUpAt);
  if (waited !== null) lines.push(`Ждал у нас ${mins(waited)}`);
  const onWay = minutesBetween(t.pickedUpAt, t.deliveredAt);
  if (onWay !== null) lines.push(`В пути ${mins(onWay)}`);
  if (fromCall !== null) {
    lines.push(
      `От вызова до клиента ${mins(fromCall)}` +
        (input.dropoffEtaMinutes !== null ? ` (обещали ${input.dropoffEtaMinutes}` +
          (late !== null && late > 0 ? `, опоздал на ${late} мин)` : ')') : ''),
    );
  }
  const total = minutesBetween(input.orderCreatedAt, t.deliveredAt);
  if (total !== null) lines.push(`Клиент ждал всего ${mins(total)} от заказа`);
  return lines.join('\n');
}

export type WoltReportRow = WoltTimeline & {
  orderNumber: number;
  orderCreatedAt: Date;
  scheduled: boolean;
  status: string;
  requestedBy: string | null;
  priceMinor: number;
  pickupEtaMinutes: number | null;
  dropoffEtaMinutes: number | null;
};

/** Наша доставка из отчёта — ровно то, что нужно для сравнения. */
export type OurDeliveryForCompare = {
  orderAt: Date;
  scheduled: boolean;
  readyAt: Date | null;
  pickedUpAt: Date | null;
  deliveredAt: Date | null;
  /** Отметки раздачи задним числом: время нажатия, в сроки не берём */
  marked: boolean;
};

type Stat = { count: number; avg: number | null; median: number | null };

const round = (x: number) => Math.round(x * 10) / 10;

function stats(values: (number | null)[]): Stat {
  const v = values.filter((x): x is number => x !== null).sort((a, b) => a - b);
  if (v.length === 0) return { count: 0, avg: null, median: null };
  const avg = v.reduce((s, x) => s + x, 0) / v.length;
  const mid = Math.floor(v.length / 2);
  return { count: v.length, avg: round(avg), median: round(v.length % 2 ? v[mid] : (v[mid - 1] + v[mid]) / 2) };
}

/** Ключ «день + час» по времени сервера (оно же время заведения). */
const slot = (d: Date) => `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}-${d.getHours()}`;

/**
 * Wolt против наших курьеров. Честное сравнение — в те же часы: Wolt
 * зовут, когда у нас завал, и сравнивать его со спокойным утром нельзя.
 * «Наши в те же часы» — доставки, оформленные в тот же день и час, когда
 * вызывали Wolt.
 */
export function buildWoltReport(rows: WoltReportRow[], ours: OurDeliveryForCompare[]) {
  const called = rows.filter((r) => r.calledAt);
  const delivered = called.filter((r) => r.status === 'DELIVERED' && r.deliveredAt);
  const woltSlots = new Set(called.map((r) => slot(r.calledAt!)));
  const oursDone = ours.filter((t) => t.deliveredAt && !t.marked);
  const oursSameHours = oursDone.filter((t) => woltSlots.has(slot(t.orderAt)));
  const ourStages = (list: OurDeliveryForCompare[]) => ({
    count: list.length,
    // От «Готов» до «Поехали» — аналог «вызов → забрал» у Wolt
    toPickup: stats(list.map((t) => minutesBetween(t.readyAt, t.pickedUpAt))),
    onWay: stats(list.map((t) => minutesBetween(t.pickedUpAt, t.deliveredAt))),
    total: stats(list.filter((t) => !t.scheduled).map((t) => minutesBetween(t.orderAt, t.deliveredAt))),
  });
  const fromCall = delivered.map((r) => minutesBetween(r.calledAt, r.deliveredAt));
  const lateBy = delivered
    .map((r) => {
      const actual = minutesBetween(r.calledAt, r.deliveredAt);
      return actual !== null && r.dropoffEtaMinutes !== null ? actual - r.dropoffEtaMinutes : null;
    })
    .filter((x): x is number => x !== null);
  const iso = (d: Date | null) => d?.toISOString() ?? null;
  const whole = (v: number | null) => (v === null ? null : Math.round(v));

  return {
    called: called.length,
    delivered: delivered.length,
    cancelled: called.filter((r) => ['REJECTED', 'CANCELLED'].includes(r.status)).length,
    noShow: called.filter((r) => r.status === 'CUSTOMER_NO_SHOW').length,
    inProgress: called.filter((r) => !['DELIVERED', 'CUSTOMER_NO_SHOW', 'REJECTED', 'CANCELLED'].includes(r.status)).length,
    /** Доля Wolt среди всех доставок периода — наших и Wolt */
    sharePct: called.length + oursDone.length
      ? Math.round((called.length / (called.length + oursDone.length)) * 100)
      : null,
    spentTenge: Math.round(called.reduce((s, r) => s + r.priceMinor, 0) / 100),
    avgPriceTenge: called.length ? Math.round(called.reduce((s, r) => s + r.priceMinor, 0) / called.length / 100) : null,
    arrive: stats(called.map((r) => minutesBetween(r.calledAt, r.courierArrivedAt))),
    waitAtUs: stats(called.map((r) => minutesBetween(r.courierArrivedAt, r.pickedUpAt))),
    toPickup: stats(called.map((r) => minutesBetween(r.calledAt, r.pickedUpAt))),
    onWay: stats(delivered.map((r) => minutesBetween(r.pickedUpAt, r.deliveredAt))),
    fromCall: stats(fromCall),
    total: stats(delivered.filter((r) => !r.scheduled).map((r) => minutesBetween(r.orderCreatedAt, r.deliveredAt))),
    /** Сколько доставок Wolt опоздали против своего же обещания */
    late: lateBy.filter((x) => x > 5).length,
    lateAvg: lateBy.length ? round(lateBy.reduce((s, x) => s + x, 0) / lateBy.length) : null,
    oursSameHours: ourStages(oursSameHours),
    oursAll: ourStages(oursDone),
    list: [...called]
      .sort((a, b) => b.calledAt!.getTime() - a.calledAt!.getTime())
      .map((r) => ({
        number: r.orderNumber,
        status: r.status,
        requestedBy: r.requestedBy,
        priceTenge: Math.round(r.priceMinor / 100),
        calledAt: iso(r.calledAt),
        arrive: whole(minutesBetween(r.calledAt, r.courierArrivedAt)),
        waitAtUs: whole(minutesBetween(r.courierArrivedAt, r.pickedUpAt)),
        onWay: whole(minutesBetween(r.pickedUpAt, r.deliveredAt)),
        fromCall: whole(minutesBetween(r.calledAt, r.deliveredAt)),
        promised: r.dropoffEtaMinutes,
        total: r.scheduled ? null : whole(minutesBetween(r.orderCreatedAt, r.deliveredAt)),
      })),
  };
}

export type WoltReport = ReturnType<typeof buildWoltReport>;
