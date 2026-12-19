import { Prisma } from '@prisma/client';
import { shortName } from './names';
import { TAXI_FLAG, WOLT_FLAG } from './wolt-handoff';

/**
 * Заказ отправили на такси (Дом, 20.12.2026): своих курьеров не хватило,
 * кассир вызвала InDrive. Устроено как с Wolt (wolt-handoff.ts):
 *
 * - пометка `TAXI` — заказ не назначается нашим курьерам, под него не
 *   зовут на смену и не поднимают тревогу «нет курьера»; плитка остаётся
 *   на раздаче, кухня так же собирает пакет;
 * - заказ уже назначен нашему, но тот ещё не забрал — назначение снимаем,
 *   курьер остаётся в очереди на своём месте;
 * - уже везёт наш курьер — на такси не отправляем;
 * - «Такси забрал» на планшете — плитка уходит (CANCELLED с пометкой),
 *   оплата и статистика наших курьеров её не касаются;
 * - передумали до «забрал» — пометка снимается, заказ снова у наших.
 */

type Tx = Prisma.TransactionClient;

const mainTask = (tx: Tx, orderId: string) =>
  tx.deliveryTask.findFirst({
    where: { orderId, kind: 'DELIVERY' },
    include: { courier: { select: { fullName: true, telegramUserId: true } } },
  });

export const isTaxi = (t: { flags?: string[] | null }) => (t.flags ?? []).includes(TAXI_FLAG);

/** Почему заказ нельзя отправить на такси; null — можно. */
export function taxiHandoffBlock(task: {
  status: string;
  courierId: string | null;
  flags: string[];
  courier?: { fullName: string } | null;
} | null): string | null {
  if (!task) return 'Заказ ещё не на раздаче: отправить на такси можно, когда он появится на планшете';
  if (task.flags.includes(TAXI_FLAG)) return null;
  if (task.flags.includes(WOLT_FLAG)) return 'Заказ уже отдан курьеру Wolt';
  const who = task.courier ? ` ${shortName(task.courier.fullName)}` : '';
  if (task.status === 'PICKED_UP') return `Заказ уже везёт наш курьер${who}`;
  if (['NEW', 'READY', 'ASSIGNED'].includes(task.status)) return null;
  return 'Заказ уже закрыт на раздаче';
}

export interface TaxiHandoff {
  error: string | null;
  taskId?: string;
  /** Снятый с заказа наш курьер: ему — «отбой» */
  unassigned?: { telegramUserId: string; inBatch: boolean } | null;
}

/**
 * Ставим пометку. Условное обновление: если параллельно курьер забрал
 * пакет, вернём причину и пометку не поставим.
 */
export async function handTaskToTaxi(tx: Tx, orderId: string, actor: string): Promise<TaxiHandoff> {
  const task = await mainTask(tx, orderId);
  const blocked = taxiHandoffBlock(task);
  if (blocked || !task) return { error: blocked };
  if (task.flags.includes(TAXI_FLAG)) return { error: null, taskId: task.id, unassigned: null };

  const assigned = task.status === 'ASSIGNED' && task.courierId && task.shiftId;
  const changed = await tx.deliveryTask.updateMany({
    where: { id: task.id, status: task.status, courierId: task.courierId },
    data: {
      flags: { push: TAXI_FLAG },
      ...(assigned
        ? { status: 'READY', readyAt: task.readyAt ?? new Date(), courierId: null, shiftId: null, assignedAt: null, batchId: null, batchSeq: null }
        : {}),
    },
  });
  if (changed.count === 0) {
    return { error: taxiHandoffBlock(await mainTask(tx, orderId)) ?? 'Заказ только что изменился, попробуйте ещё раз' };
  }
  if (assigned) {
    // Второй заказ связки остаётся за курьером одиночным
    const rest = task.batchId
      ? await tx.deliveryTask.updateMany({
          where: { batchId: task.batchId, courierId: task.courierId },
          data: { batchId: null, batchSeq: null },
        })
      : { count: 0 };
    if (rest.count === 0) {
      await tx.courierShift.updateMany({ where: { id: task.shiftId!, state: 'ASSIGNED' }, data: { state: 'WAITING' } });
    }
  }
  await tx.deliveryTaskEvent.create({
    data: {
      tenantId: task.tenantId,
      taskId: task.id,
      shiftId: assigned ? task.shiftId : null,
      courierId: assigned ? task.courierId : null,
      type: 'TAXI_SENT',
      actor,
    },
  });
  return {
    error: null,
    taskId: task.id,
    unassigned: assigned && task.courier ? { telegramUserId: task.courier.telegramUserId, inBatch: !!task.batchId } : null,
  };
}

/** Передумали: заказ снова в общей очереди. true — вернули. */
export async function releaseTaskFromTaxi(tx: Tx, orderId: string, actor: string): Promise<boolean> {
  const task = await mainTask(tx, orderId);
  if (!task || !isTaxi(task) || !['NEW', 'READY'].includes(task.status)) return false;
  const changed = await tx.deliveryTask.updateMany({
    where: { id: task.id, status: { in: ['NEW', 'READY'] }, flags: { has: TAXI_FLAG } },
    data: { flags: task.flags.filter((f) => f !== TAXI_FLAG) },
  });
  if (changed.count === 0) return false;
  await tx.deliveryTaskEvent.create({
    data: { tenantId: task.tenantId, taskId: task.id, type: 'TAXI_RELEASED', actor },
  });
  return true;
}

/** Таксист забрал пакет — плитка уходит с раздачи. */
export async function taxiTookTask(tx: Tx, orderId: string, at: Date, actor: string): Promise<boolean> {
  const task = await mainTask(tx, orderId);
  if (!task || !isTaxi(task)) return false;
  const changed = await tx.deliveryTask.updateMany({
    where: { id: task.id, status: { in: ['NEW', 'READY'] }, courierId: null },
    data: { status: 'CANCELLED', pickedUpAt: at },
  });
  if (changed.count === 0) return false;
  await tx.taxiTrip.updateMany({ where: { orderId, pickedUpAt: null }, data: { pickedUpAt: at } });
  await tx.deliveryTaskEvent.create({
    data: { tenantId: task.tenantId, taskId: task.id, type: 'TAXI_PICKED_UP', actor, at },
  });
  return true;
}

/** «1200», «1 200», «1200 тг», «1.200» — цена поездки; null — не цена */
export function parseTaxiPrice(text: string): number | null {
  const digits = text.replace(/(\d)[\s.,](?=\d{3}\b)/g, '$1').match(/\d+/g);
  if (!digits || digits.length !== 1) return null;
  const n = Number(digits[0]);
  return Number.isInteger(n) && n >= 100 && n <= 50_000 ? n : null;
}
