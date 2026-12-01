/**
 * Заказ плитки — наш (Order) или подтянутый из Poster (снимок в
 * `DeliveryTask.external`, см. poster-import.ts). Курьерский модуль
 * читает заказ только через `orderOf`, чтобы оба вида вели себя одинаково.
 */

export type ExternalItem = {
  id: string;
  name: string;
  qty: number;
  /** Аккаунт Poster (отдел), из которого позиция */
  posterAccountId: string | null;
};

export type ExternalOrder = {
  /** Номер для плитки: последние цифры чека Poster */
  label: string;
  createdAt: string;
  /** Предзаказ: время доставки, которое выбрал клиент */
  scheduledAt?: string | null;
  phone: string | null;
  name: string | null;
  address: {
    street?: string;
    house?: string;
    flat?: string;
    comment?: string;
    lat?: number;
    lng?: number;
  } | null;
  comment: string;
  items: ExternalItem[];
  /** Оплата из чеков Poster, ₸ */
  cash: number;
  card: number;
  total: number;
  pickup: boolean;
  refs: { accountId: string; incomingOrderId: string; transactionId: string | null }[];
};

export type ViewItem = {
  id: string;
  name: string;
  qty: number;
  modifiers: unknown;
  isGift: boolean;
  isUnavailable: boolean;
  product: { posterAccountId: string } | null;
};

export type OrderView = {
  number: string;
  createdAt: Date;
  scheduledAt: Date | null;
  address: unknown;
  phone: string | null;
  customerName: string | null;
  comment: string;
  changeFrom: number | null;
  /** К оплате, ₸; null — не выбрано в запросе или заказ из Poster */
  total: number | null;
  items: ViewItem[];
  /** Подтянут из Poster (старое приложение или сайт) */
  external: boolean;
};

export type OurOrder = {
  number: number;
  /** Не выбран в запросе — для расчётов по времени он нужен, для текста нет */
  createdAt?: Date;
  scheduledAt?: Date | null;
  address?: unknown;
  comment?: string;
  changeFrom?: number | null;
  /** К оплате, ₸ — сумма для терминала при оплате картой у двери */
  total?: number;
  customer?: { phone: string | null; name: string | null } | null;
  items?: Partial<ViewItem>[];
};

export function externalOf(raw: unknown): ExternalOrder | null {
  return raw && typeof raw === 'object' ? (raw as ExternalOrder) : null;
}

export function orderOf(t: { order?: OurOrder | null; external?: unknown }): OrderView {
  if (t.order) {
    const o = t.order;
    return {
      number: String(o.number),
      createdAt: o.createdAt ?? new Date(0),
      scheduledAt: o.scheduledAt ?? null,
      address: o.address ?? null,
      phone: o.customer?.phone ?? null,
      customerName: o.customer?.name ?? null,
      comment: o.comment ?? '',
      changeFrom: o.changeFrom ?? null,
      total: o.total ?? null,
      items: (o.items ?? []).map((i) => ({
        id: i.id ?? '',
        name: i.name ?? '',
        qty: i.qty ?? 1,
        modifiers: i.modifiers ?? [],
        isGift: i.isGift ?? false,
        isUnavailable: i.isUnavailable ?? false,
        product: i.product ?? null,
      })),
      external: false,
    };
  }
  const e = externalOf(t.external);
  return {
    number: e?.label ?? '—',
    createdAt: e ? new Date(e.createdAt) : new Date(0),
    scheduledAt: e?.scheduledAt ? new Date(e.scheduledAt) : null,
    address: e?.address ?? null,
    phone: e?.phone ?? null,
    customerName: e?.name ?? null,
    comment: e?.comment ?? '',
    changeFrom: null,
    total: e?.total ?? null,
    items: (e?.items ?? []).map((i) => ({
      id: i.id,
      name: i.name,
      qty: i.qty,
      modifiers: [],
      isGift: false,
      isUnavailable: false,
      product: i.posterAccountId ? { posterAccountId: i.posterAccountId } : null,
    })),
    external: !!e,
  };
}

/** Когда заказ оформлен (у снимка Poster без времени — когда создана плитка) */
export function orderedAt(t: { createdAt?: Date; order?: OurOrder | null; external?: unknown }): number {
  const created = orderOf(t).createdAt.getTime();
  if (created > 0) return created;
  return t.createdAt ? t.createdAt.getTime() : 0;
}

/** Крайний срок доставки: предзаказ — время клиента, иначе оформление + цель */
export function deadlineAt(
  t: { createdAt?: Date; order?: OurOrder | null; external?: unknown },
  targetMin: number,
): number {
  const o = orderOf(t);
  return o.scheduledAt ? o.scheduledAt.getTime() : orderedAt(t) + targetMin * 60_000;
}

/**
 * Сначала те, чей срок наступает раньше (Дом, 25–26.11.2026: «в первую
 * очередь те, что опаздывают»). Предзаказ на 11:00 уходит раньше обычного
 * заказа из 10:40: у того срок 11:40.
 */
export function byLateness<T extends { createdAt?: Date; order?: OurOrder | null; external?: unknown; id: string }>(
  rows: T[],
  targetMin: number,
): T[] {
  return [...rows].sort(
    (a, b) => deadlineAt(a, targetMin) - deadlineAt(b, targetMin) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
}

/** За сколько до времени доставки предзаказ со вчера появляется на раздаче */
export const PREORDER_LEAD_MS = 60 * 60_000;

/**
 * С какого момента заказ нужен раздаче (27.11.2026). Обычный и
 * сегодняшний предзаказ — сразу, как кассир принял (у предзаказа срок всё
 * равно по времени клиента). Предзаказ, оформленный раньше сегодняшнего
 * дня, — за час до доставки: вчерашняя плитка висела бы на раздаче всю ночь.
 */
export function releaseAt(createdAt: Date, scheduledAt: Date | null, dayStart: Date): Date {
  if (!scheduledAt || createdAt >= dayStart) return createdAt;
  return new Date(scheduledAt.getTime() - PREORDER_LEAD_MS);
}

/** Начало сегодняшнего дня по часам сервера (= заведения) */
export function startOfDay(now: Date): Date {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  return d;
}

/**
 * Номер для ссылки tel: и для Телеграма — только «+» и цифры. С пробелами
 * и скобками из Poster кнопка «Позвонить» в Mini App не срабатывала.
 */
export function telNumber(phone: string): string {
  const digits = phone.replace(/\D/g, '');
  if (digits.length === 11 && digits.startsWith('8')) return `+7${digits.slice(1)}`;
  if (digits.length === 11 && digits.startsWith('7')) return `+${digits}`;
  if (digits.length === 10) return `+7${digits}`;
  return phone.trim().startsWith('+') ? `+${digits}` : digits;
}

const tenge = (n: number) => `${n.toLocaleString('ru-RU')} ₸`;

/**
 * Оплата заказа из Poster для курьера. У старого приложения три способа
 * (Дом, 25.11.2026): наличные — взять деньги (про сдачу пишут в
 * комментарии), «Карточкой» — картой у двери, нужен терминал,
 * «Онлайн-оплата» — уже оплачен через Kaspi.
 */
export function externalPaymentLine(e: ExternalOrder): string {
  const parts: string[] = [];
  if (e.cash > 0) parts.push(`Наличные ${tenge(e.cash)}`);
  if (e.card > 0) parts.push(`Картой ${tenge(e.card)}: возьмите терминал`);
  return parts.length ? parts.join('; ') : 'Оплачен онлайн';
}
