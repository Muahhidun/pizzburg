/**
 * История заказов курьера за смену — для сверки (Дом, 27.11.2026): номер,
 * улица и дом, состав, сумма, оплата; по наличным — сколько взять с
 * клиента, сколько сдачи дала касса и сдано ли это кассиру.
 *
 * Телефона, имени, квартиры и комментария клиента здесь нет нарочно:
 * история нужна для отчёта, а не чтобы курьер потом мог написать клиенту.
 */

import { itemsLine } from './assignment.service';
import { externalOf, orderOf } from './task-order';

type CashEntry = {
  taskId: string | null;
  type: string;
  status: string;
  amount: number;
  paidBy: string | null;
};

type HistoryTask = {
  id: string;
  kind: string;
  status: string;
  deliveredAt: Date | null;
  updatedAt: Date;
  pickedUpAt?: Date | null;
  batchId?: string | null;
  batchSeq?: number | null;
  extraReason: string | null;
  external: unknown;
  order: {
    number: number;
    total: number;
    paymentMethod: string;
    address: unknown;
    items: { id: string; name: string; qty: number; modifiers: unknown; isGift: boolean; isUnavailable: boolean }[];
  } | null;
};

export type CashState = 'ON_HAND' | 'PARTLY' | 'HANDED_IN';

export type HistoryRow = {
  id: string;
  number: string;
  status: 'DELIVERED' | 'FAILED';
  at: string;
  /**
   * Сколько вёз, мин. Одиночный и первый в связке — от «Забрал» до
   * «Доставлен»; второй в связке — от доставки предыдущего (Дом,
   * 08.12.2026: как в отчёте о связке у админов, а не всю поездку).
   */
  onWayMin: number | null;
  /** Связка: с какими заказами и сколько заняла вся поездка; null — одиночный */
  batch: {
    /** Порядок доставки в связке: 1, 2 */
    seq: number;
    /** Номера остальных заказов связки */
    with: string[];
    /** От первого «Забрал» до последнего «Доставлен», мин */
    tripMin: number | null;
  } | null;
  address: string;
  items: string;
  total: number;
  payment: string;
  /** Только у заказов за наличные */
  cash: {
    /** Наличные за заказ */
    order: number;
    /** Сдача, которую касса положила курьеру для клиента */
    change: number;
    /** Сколько сдать кассиру за этот заказ */
    owed: number;
    state: CashState;
    /** «Клиент оплатил иначе»: ждём кассира / подтверждено / отказано */
    paidOtherwise: { status: string; paidBy: string | null } | null;
  } | null;
};

const PAYMENT: Record<string, string> = {
  CASH: 'Наличные',
  CARD_ON_DELIVERY: 'Картой, терминал',
  KASPI_ONLINE: 'Kaspi онлайн',
};

const minutesBetween = (a: Date, b: Date) => Math.max(Math.round((b.getTime() - a.getTime()) / 60_000), 0);

/** Улица и дом — без подъезда, квартиры и комментария */
export function shortAddress(raw: unknown): string {
  if (!raw || typeof raw !== 'object') return '—';
  const a = raw as { street?: string; house?: string };
  return [a.street?.trim(), a.house?.trim()].filter(Boolean).join(', ') || '—';
}

/**
 * Что из наличных ещё на руках. Сдают кассиру общей суммой, а не по
 * заказам, поэтому считаем, что сдано самое раннее: на руках — последние
 * заказы на сумму баланса. Строки — от новых к старым.
 */
export function cashStates(owed: number[], onHand: number): CashState[] {
  let left = Math.max(onHand, 0);
  return owed.map((amount) => {
    if (amount <= 0) return 'HANDED_IN';
    if (left >= amount) {
      left -= amount;
      return 'ON_HAND';
    }
    if (left > 0) {
      left = 0;
      return 'PARTLY';
    }
    return 'HANDED_IN';
  });
}

type BatchInfo = { onWayMin: number | null; batch: NonNullable<HistoryRow['batch']> };

/**
 * Минуты по заказам связки — те же, что в отчёте о связке
 * (`batchReportText`): порядок по `batchSeq`, первый — от «Забрал»,
 * следующий — от доставки предыдущего, поездка — от первого «Забрал» до
 * последнего «Доставлен». Связка, от которой в истории остался один
 * заказ (второй отменён), считается одиночным.
 */
export function batchMinutes(tasks: HistoryTask[]): Map<string, BatchInfo> {
  const groups = new Map<string, HistoryTask[]>();
  for (const t of tasks) {
    if (!t.batchId || t.kind !== 'DELIVERY') continue;
    groups.set(t.batchId, [...(groups.get(t.batchId) ?? []), t]);
  }
  const out = new Map<string, BatchInfo>();
  for (const legs of groups.values()) {
    if (legs.length < 2) continue;
    const sorted = [...legs].sort(
      (a, b) =>
        (a.batchSeq ?? 0) - (b.batchSeq ?? 0) ||
        (a.deliveredAt?.getTime() ?? 0) - (b.deliveredAt?.getTime() ?? 0),
    );
    const picked = sorted
      .map((l) => l.pickedUpAt)
      .filter((d): d is Date => !!d)
      .sort((a, b) => a.getTime() - b.getTime())[0] ?? null;
    const lastDone = sorted
      .filter((l) => l.status === 'DELIVERED' && l.deliveredAt)
      .map((l) => l.deliveredAt!)
      .sort((a, b) => b.getTime() - a.getTime())[0] ?? null;
    const tripMin = picked && lastDone ? minutesBetween(picked, lastDone) : null;
    const numbers = sorted.map((l) => orderOf(l).number);
    let prev: Date | null = picked;
    sorted.forEach((l, i) => {
      const delivered = l.status === 'DELIVERED' && l.deliveredAt ? l.deliveredAt : null;
      out.set(l.id, {
        onWayMin: delivered && prev ? minutesBetween(prev, delivered) : null,
        batch: { seq: i + 1, with: numbers.filter((_, j) => j !== i), tripMin },
      });
      if (delivered) prev = delivered;
    });
  }
  return out;
}

export function historyRows(tasks: HistoryTask[], entries: CashEntry[], onHand: number): HistoryRow[] {
  const batches = batchMinutes(tasks);
  const byTask = new Map<string, CashEntry[]>();
  for (const e of entries) {
    if (!e.taskId) continue;
    byTask.set(e.taskId, [...(byTask.get(e.taskId) ?? []), e]);
  }

  const rows = tasks.map((t) => {
    const o = orderOf(t);
    const ext = externalOf(t.external);
    const mine = byTask.get(t.id) ?? [];
    const sum = (type: string) =>
      mine.filter((e) => e.type === type && e.status === 'CONFIRMED').reduce((s, e) => s + e.amount, 0);
    const collected = sum('COLLECTED');
    const change = sum('CHANGE_FLOAT');
    const adj = mine.find((e) => e.type === 'ADJUSTMENT') ?? null;
    const owed = collected + change + (adj?.status === 'CONFIRMED' ? adj.amount : 0);

    const payment = t.order
      ? (PAYMENT[t.order.paymentMethod] ?? t.order.paymentMethod)
      : ext
        ? ext.cash > 0 && ext.card > 0
          ? 'Наличные и картой'
          : ext.cash > 0
            ? 'Наличные'
            : ext.card > 0
              ? 'Картой, терминал'
              : 'Оплачен онлайн'
        : '—';

    return {
      id: t.id,
      number: o.number,
      status: (t.status === 'FAILED' ? 'FAILED' : 'DELIVERED') as HistoryRow['status'],
      at: (t.deliveredAt ?? t.updatedAt).toISOString(),
      onWayMin: batches.has(t.id)
        ? batches.get(t.id)!.onWayMin
        : t.pickedUpAt && t.deliveredAt
          ? minutesBetween(t.pickedUpAt, t.deliveredAt)
          : null,
      batch: batches.get(t.id)?.batch ?? null,
      address: shortAddress(o.address),
      items: t.kind === 'EXTRA_TRIP' ? `Довоз: ${t.extraReason ?? 'без причины'}` : itemsLine(o.items),
      total: t.order?.total ?? ext?.total ?? 0,
      payment,
      owed,
      cash:
        collected > 0 || change > 0
          ? { order: collected, change, paidOtherwise: adj ? { status: adj.status, paidBy: adj.paidBy } : null }
          : null,
    };
  });

  const states = cashStates(rows.map((r) => (r.cash ? r.owed : 0)), onHand);
  const history = rows.map(({ owed, cash, ...r }, i) => ({
    ...r,
    cash: cash ? { ...cash, owed, state: states[i] } : null,
  }));
  const needsAction = (r: HistoryRow) => Boolean(
    r.cash && (r.cash.state !== 'HANDED_IN' || r.cash.paidOtherwise?.status === 'PENDING'),
  );
  return [
    ...history.filter(needsAction),
    ...history.filter((r) => !needsAction(r)),
  ];
}

// ─── Сводка смены ────────────────────────────────────────────────

/** События смены, по которым считаются паузы */
export const SHIFT_EVENT_TYPES = ['CHECK_IN', 'PAUSE_START', 'PAUSE_END', 'SHIFT_END'] as const;

/** Сводка эффективности: доставки, средние минуты у раздачи и в пути, паузы */
export function shiftStats(
  tasks: { status: string; assignedAt: Date | null; pickedUpAt: Date | null; deliveredAt: Date | null }[],
  events: { type: string; at: Date }[],
  now = new Date(),
) {
  const done = tasks.filter((t) => t.status === 'DELIVERED');
  const avg = (xs: number[]) => (xs.length ? Math.round(xs.reduce((a, b) => a + b, 0) / xs.length) : null);
  const onWay = done.filter((t) => t.pickedUpAt && t.deliveredAt).map((t) => minutesBetween(t.pickedUpAt!, t.deliveredAt!));
  const atVenue = done.filter((t) => t.assignedAt && t.pickedUpAt).map((t) => minutesBetween(t.assignedAt!, t.pickedUpAt!));
  let pauseMin = 0;
  let pauseFrom: Date | null = null;
  for (const e of events) {
    if (e.type === 'PAUSE_START') pauseFrom = e.at;
    if ((e.type === 'PAUSE_END' || e.type === 'CHECK_IN' || e.type === 'SHIFT_END') && pauseFrom) {
      pauseMin += minutesBetween(pauseFrom, e.at);
      pauseFrom = null;
    }
  }
  if (pauseFrom) pauseMin += minutesBetween(pauseFrom, now);
  return {
    delivered: done.length,
    failed: tasks.filter((t) => t.status === 'FAILED').length,
    avgOnWayMin: avg(onWay),
    avgAtVenueMin: avg(atVenue),
    pauseMin,
  };
}
