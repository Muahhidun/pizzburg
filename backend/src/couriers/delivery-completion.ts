import { DeliveryTaskKind, HandoffMethod, Prisma } from '@prisma/client';
import { deliveryZones, zoneOf } from '../delivery/delivery-zones';
import { courierSettings } from './courier-settings';
import { orderOf } from './task-order';

/**
 * Сколько курьер получит за поездку по этому адресу: обычная ставка или
 * ставка особой зоны. Довоз в зону — та же дорога и та же ставка.
 */
export function tripPay(tenantSettings: unknown, address: unknown): { deliveryPay: number; payNote: string | null } {
  const zone = zoneOf(tenantSettings, address);
  return zone
    ? { deliveryPay: zone.courierPay, payNote: zone.name }
    : { deliveryPay: courierSettings(tenantSettings).deliveryPay, payNote: null };
}

/** То же по плитке раздачи: адрес берём из заказа или снимка Poster */
export async function taskTripPay(
  prisma: Pick<Prisma.TransactionClient, 'deliveryTask'>,
  tenantSettings: unknown,
  taskId: string,
) {
  if (!deliveryZones(tenantSettings).length) return tripPay(tenantSettings, null);
  const task = await prisma.deliveryTask.findUnique({
    where: { id: taskId },
    select: { external: true, order: { select: { number: true, address: true } } },
  });
  return tripPay(tenantSettings, task && orderOf(task).address);
}

/**
 * Из чего сложилась сумма за доставки: «7 × 800 ₸ + 1 × 1 200 ₸ (За
 * железной дорогой)». Кассир привык умножать число доставок на 800, и с
 * особой зоной это даст не ту сумму. Все по одной ставке — null.
 */
export function payBreakdown(lines: { type: string; amount: number; note: string | null }[]): string | null {
  const trips = lines.filter((l) => l.type === 'DELIVERY' || l.type === 'EXTRA_TRIP');
  const groups = new Map<string, { n: number; amount: number; note: string | null }>();
  for (const l of trips) {
    const key = `${l.amount}|${l.note ?? ''}`;
    const g = groups.get(key) ?? { n: 0, amount: l.amount, note: l.note };
    g.n += 1;
    groups.set(key, g);
  }
  if (![...groups.values()].some((g) => g.note) && groups.size < 2) return null;
  return [...groups.values()]
    .sort((a, b) => Number(!!a.note) - Number(!!b.note) || a.amount - b.amount)
    .map((g) => `${g.n} × ${g.amount.toLocaleString('ru-RU')} ₸${g.note ? ` (${g.note})` : ''}`)
    .join(' + ');
}

/**
 * «Доставлен»: оплата поездки курьеру и наличные на нём. Общая часть для
 * ползунка курьера и отметки раздачи на планшете — начисление одно и то же,
 * кто бы ни нажал. Повтор безопасен: уникальные индексы на задачу.
 *
 * Возвращает false, если заказ уже не в нужном статусе (гонка).
 */
export async function completeDelivery(
  tx: Prisma.TransactionClient,
  p: {
    tenantId: string;
    task: { id: string; kind: DeliveryTaskKind; cashToCollect: number; orderId?: string | null };
    courierId: string;
    shiftId: string | null;
    /** Из каких статусов можно закрыть */
    from: ('NEW' | 'READY' | 'ASSIGNED' | 'PICKED_UP')[];
    /** Чей заказ сейчас — для гонки с другим курьером; null — ничей */
    currentCourierId: string | null;
    deliveryPay: number;
    /** Особая зона, если ставка из неё, — для расчёта у кассира */
    payNote?: string | null;
    now: Date;
    handoffMethod: HandoffMethod;
    data?: Prisma.DeliveryTaskUpdateManyMutationInput;
  },
): Promise<boolean> {
  const changed = await tx.deliveryTask.updateMany({
    where: { id: p.task.id, status: { in: p.from }, courierId: p.currentCourierId, kind: p.task.kind },
    data: {
      status: 'DELIVERED',
      deliveredAt: p.now,
      handoffMethod: p.handoffMethod,
      courierId: p.courierId,
      shiftId: p.shiftId,
      ...p.data,
    },
  });
  if (changed.count === 0) return false;
  await tx.courierPayoutLine.createMany({
    data: [
      {
        tenantId: p.tenantId,
        courierId: p.courierId,
        shiftId: p.shiftId,
        taskId: p.task.id,
        type: p.task.kind === 'EXTRA_TRIP' ? 'EXTRA_TRIP' : 'DELIVERY',
        amount: p.deliveryPay,
        note: p.payNote ?? null,
      },
    ],
    skipDuplicates: true,
  });
  if (p.task.cashToCollect > 0) {
    const entry = { tenantId: p.tenantId, courierId: p.courierId, taskId: p.task.id, status: 'CONFIRMED' as const };
    const float = p.task.orderId ? await changeFloat(tx, p.task.orderId, p.task.cashToCollect) : 0;
    await tx.courierCashEntry.createMany({
      data: [
        { ...entry, type: 'COLLECTED', amount: p.task.cashToCollect },
        // Отдельной строкой, не в COLLECTED: «клиент заплатил картой»
        // снимает только оплату заказа, а сдачу из кассы курьер всё
        // равно должен вернуть (27.11.2026, заказ №351).
        ...(float > 0 ? [{ ...entry, type: 'CHANGE_FLOAT' as const, amount: float, note: 'Сдача из кассы для клиента' }] : []),
      ],
      skipDuplicates: true,
    });
  }
  return true;
}

/**
 * Сколько сдачи касса положила курьеру к заказу. Клиент просил сдачу с
 * 10 000 при заказе на 6 920 — кассир даёт курьеру 3 080 (см. чек:
 * «ПОЛОЖИТЬ СДАЧУ»). Курьер берёт у клиента 10 000, отдаёт 3 080 — и
 * кассе должен 10 000, а не 6 920.
 */
async function changeFloat(tx: Prisma.TransactionClient, orderId: string, cash: number): Promise<number> {
  const order = await tx.order.findUnique({ where: { id: orderId }, select: { changeFrom: true } });
  return changeFloatOf(order?.changeFrom, cash);
}

/** Сдача, которую касса кладёт в пакет: «сдача с» минус наличные к оплате */
export function changeFloatOf(changeFrom: number | null | undefined, cash: number): number {
  return cash > 0 && changeFrom != null && changeFrom > cash ? changeFrom - cash : 0;
}

/** Галочка «сдача в пакете» в списке комплектации курьера */
export const changeMarkId = (taskId: string) => `change:${taskId}`;
