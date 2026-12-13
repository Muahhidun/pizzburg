/**
 * Хронология заказа для админки (Дом, 06.12.2026): во сколько оформлен,
 * оплачен, ушёл в кассу, кухня нажала «Готов», какой курьер и во сколько
 * забрал и отвёз. Собирается из полей заказа и журнала доставки.
 */

export type TimelineEntry = { at: string; title: string; note?: string };

type TimelineOrder = {
  createdAt: Date;
  scheduledAt: Date | null;
  paidAt: Date | null;
  /** Когда касса приняла; у заказов до 06.12.2026 пусто */
  acceptedAt?: Date | null;
  paymentMethod: string;
  cancelledAt: Date | null;
  cancelledBy: string | null;
  cancelledByName: string | null;
  cancelReason: string | null;
  dispatches: {
    sentAt: Date | null;
    posterAccount: { name: string } | null;
    /** Для нехватки: отклонил ли отдел чек сам */
    posterStatus?: string | null;
  }[];
  /** Нехватка позиций (DECISIONS §12.9) — необязательно для старых вызовов */
  shortageState?: string;
  shortageAt?: Date | null;
  shortageResolvedAt?: Date | null;
  shortageResolvedBy?: string | null;
  items?: { name: string; qty: number; isUnavailable: boolean; department: string | null }[];
  /** Сколько Kaspi списал при оплате */
  paidAmount?: number | null;
  pointsSpent?: number;
  refunds?: {
    amount: number;
    status: string;
    requestedBy: string;
    reason: string | null;
    createdAt: Date;
    completedAt: Date | null;
  }[];
  /** Движения баллов по заказу: списание и возвраты */
  loyalty?: { type: string; amount: number; createdAt: Date }[];
  deliveryTasks: {
    kind: string;
    extraReason: string | null;
    events: { type: string; at: Date; actor: string; courierId: string | null; meta: unknown }[];
  }[];
};

const PICKUP_HOW: Record<string, string> = {
  SCAN: 'скан QR',
  MANUAL: 'вручную в приложении',
  DISPATCH: 'отметила раздача',
};

const CANCELLED_BY: Record<string, string> = {
  CUSTOMER: 'клиент',
  ADMIN: 'сотрудник',
  POSTER: 'касса (Poster)',
  SYSTEM: 'система',
  AUTO: 'система: никто не принял',
};

const REFUND_BY: Record<string, string> = {
  CUSTOMER: 'отмена клиентом',
  ADMIN: 'сотрудник',
  SYSTEM: 'система',
};

const tg = (n: number) => `${n.toLocaleString('ru-RU').replace(/\u00a0/g, ' ')} ₸`;

/** Сколько баллов списали при оформлении: после нехватки поле заказа уменьшается */
function spentPoints(order: TimelineOrder) {
  const spend = (order.loyalty ?? []).find((l) => l.type === 'SPEND');
  return spend ? Math.abs(spend.amount) : order.pointsSpent ?? 0;
}

export function buildOrderTimeline(
  order: TimelineOrder,
  courierNames: Map<string, string>,
  timeZone: string,
): TimelineEntry[] {
  const hm = (d: Date) => new Intl.DateTimeFormat('ru-RU', { hour: '2-digit', minute: '2-digit', timeZone }).format(d);
  const out: { at: Date; title: string; note?: string }[] = [];
  const who = (id: string | null) => (id ? courierNames.get(id) ?? 'курьер' : 'курьер');
  const minutesFromOrder = (at: Date) => Math.round((at.getTime() - order.createdAt.getTime()) / 60_000);

  out.push({
    at: order.createdAt,
    title: 'Оформлен',
    note: order.scheduledAt ? `предзаказ к ${hm(order.scheduledAt)}` : undefined,
  });
  if (order.paidAt) {
    const paid = [
      order.paidAmount ? `Kaspi ${tg(order.paidAmount)}` : null,
      order.pointsSpent ? `баллами ${tg(spentPoints(order))}` : null,
    ].filter(Boolean);
    out.push({ at: order.paidAt, title: 'Оплачен онлайн', note: paid.join(' + ') || undefined });
  }
  for (const d of order.dispatches) {
    if (d.sentAt) out.push({ at: d.sentAt, title: `Ушёл в кассу${d.posterAccount ? `: ${d.posterAccount.name}` : ''}` });
  }
  if (order.acceptedAt) out.push({ at: order.acceptedAt, title: 'Принят кассой' });

  for (const t of order.deliveryTasks) {
    const extra = t.kind === 'EXTRA_TRIP';
    const prefix = extra ? 'Довоз: ' : '';
    for (const e of t.events) {
      const meta = (e.meta ?? {}) as Record<string, unknown>;
      const courier = who(e.courierId);
      let title: string | null = null;
      let note: string | undefined;
      switch (e.type) {
        case 'EXTRA_TRIP_CREATED':
          title = 'Создан довоз';
          note = t.extraReason ?? undefined;
          break;
        case 'READY':
          title = 'Кухня/раздача: «Готов»';
          break;
        case 'READY_UNDONE':
          title = '«Готов» снят';
          break;
        case 'ASSIGNED':
          title = `Назначен курьеру ${courier}`;
          if (meta.batchWith) note = 'вторым в связку';
          break;
        case 'PICKUP_TIMEOUT':
        case 'UNASSIGNED':
          title = `Снят с курьера ${courier}`;
          note = e.type === 'PICKUP_TIMEOUT' ? 'не забрал вовремя' : undefined;
          break;
        case 'PICKED_UP':
          title = `${courier} забрал`;
          note = PICKUP_HOW[String(meta.method ?? '')];
          break;
        case 'ARRIVED':
          title = `${courier}: «Я на месте»`;
          break;
        case 'DELIVERED':
          title = `Доставлен (${courier})`;
          break;
        case 'HANDED_OVER':
          title = 'Выдан клиенту (самовывоз)';
          break;
        case 'FAILED':
          title = `Не удалось доставить (${courier})`;
          note = typeof meta.reason === 'string' ? meta.reason : undefined;
          break;
        case 'CANCELLED':
          title = extra ? 'Довоз отменён' : 'Снят с раздачи';
          break;
        case 'ALERT_NOT_READY':
          title = '⚠️ Тревога: курьер ждёт, заказ не готов';
          break;
        case 'ALERT_NO_COURIER':
          title = '⚠️ Тревога: нет свободных курьеров';
          break;
        case 'ALERT_ON_WAY':
          title = '⚠️ Тревога: долго в пути';
          break;
        case 'STILL_ON_WAY':
          title = `${courier}: «ещё везу»`;
          break;
        case 'PAYMENT_CHANGED':
          title = 'Изменён способ оплаты';
          break;
        case 'READY_OUT_OF_ORDER':
          title = '🔀 «Готов» нажат не по очереди';
          break;
        case 'BATCH_ORDER_WARN':
          title = `${courier} закрыл заказы связки разом`;
          break;
      }
      if (title) out.push({ at: e.at, title: prefix + title, note });
    }
  }

  // Нехватка: кто убрал позиции, что ответил клиент
  const gone = (order.items ?? []).filter((i) => i.isUnavailable);
  if (order.shortageAt && gone.length > 0) {
    const departments = [...new Set(gone.map((i) => i.department).filter((d): d is string => !!d))];
    const rejectedByTablet = order.dispatches.some(
      (d) => d.posterStatus === 'REJECTED' && d.posterAccount && departments.includes(d.posterAccount.name),
    );
    out.push({
      at: order.shortageAt,
      title: `Нет позиций${departments.length ? `: ${departments.join(', ')}` : ''}`,
      note:
        (rejectedByTablet ? 'отдел отклонил чек на планшете; ' : 'отметила касса; ') +
        gone.map((i) => (i.qty > 1 ? `${i.name} × ${i.qty}` : i.name)).join(', ') +
        '. Клиента спросили: везти остальное или отменить',
    });
  }
  if (order.shortageResolvedAt) {
    const title =
      order.shortageState === 'CANCELLED_BY_CUSTOMER'
        ? 'Клиент отменил заказ из-за нехватки'
        : order.shortageResolvedBy === 'TIMEOUT'
          ? 'Клиент не ответил — везём остальное'
          : 'Клиент согласился: везём остальное';
    out.push({ at: order.shortageResolvedAt, title });
  }

  for (const r of order.refunds ?? []) {
    const why = r.reason ? r.reason : undefined;
    out.push({
      at: r.createdAt,
      title: `Возврат на Kaspi: ${tg(r.amount)} — ${REFUND_BY[r.requestedBy] ?? 'запрошен'}`,
      note: why,
    });
    if (r.status === 'SUCCEEDED' && r.completedAt) {
      out.push({ at: r.completedAt, title: `Kaspi вернул клиенту ${tg(r.amount)}` });
    } else if (r.status === 'FAILED') {
      out.push({ at: r.completedAt ?? r.createdAt, title: `⚠️ Возврат ${tg(r.amount)} не прошёл — нужен ручной повтор` });
    }
  }
  for (const l of order.loyalty ?? []) {
    if (l.type === 'ADJUST' && l.amount > 0) {
      out.push({ at: l.createdAt, title: `Баллы возвращены клиенту: ${l.amount}` });
    }
  }

  if (order.cancelledAt) {
    const by = CANCELLED_BY[order.cancelledBy ?? ''] ?? 'не записано';
    out.push({
      at: order.cancelledAt,
      title: `Отменён: ${by}${order.cancelledByName ? ` (${order.cancelledByName})` : ''}`,
      note: order.cancelReason ?? undefined,
    });
  }

  return out
    .sort((a, b) => a.at.getTime() - b.at.getTime())
    .map((e) => ({
      at: e.at.toISOString(),
      title: e.title,
      note: [e.note, e.at > order.createdAt ? `+${minutesFromOrder(e.at)} мин от оформления` : undefined]
        .filter(Boolean)
        .join(' · ') || undefined,
    }));
}
