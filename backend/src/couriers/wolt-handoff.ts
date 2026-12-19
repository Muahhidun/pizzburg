import { Prisma } from '@prisma/client';
import { shortName } from './names';

/**
 * Заказ отдан резервному курьеру Wolt (Дом, 16.12.2026).
 *
 * Плитка остаётся на раздаче: кухня так же собирает пакет и жмёт «Готов»,
 * но с пометкой `WOLT` система не назначает заказ нашим курьерам, не зовёт
 * их на смену и не поднимает тревогу «нет курьера». Иначе за одним
 * пакетом приедут двое: наш и Wolt.
 *
 * - вызов Wolt — пометка ставится, только если заказ ещё ничей
 *   (NEW/READY без курьера); назначенный или уехавший заказ Wolt не отдаём;
 * - Wolt забрал пакет — плитка уходит с раздачи (CANCELLED с пометкой):
 *   оплата поездки, наличные и статистика наших курьеров её не касаются;
 * - Wolt отменил до того, как забрал, — пометка снимается, заказ снова
 *   в общей очереди наших курьеров.
 */
export const WOLT_FLAG = 'WOLT';

/** Заказ отправили на такси (taxi-handoff.ts): наши курьеры его не везут */
export const TAXI_FLAG = 'TAXI';

/**
 * Фрагмент where: задачи, отданные Wolt или такси, нашим курьерам не
 * раздаём, на смену под них не зовём и тревогу «нет курьера» не поднимаем.
 */
export const notHandedToWolt = {
  NOT: { flags: { hasSome: [WOLT_FLAG, TAXI_FLAG] } },
} satisfies Prisma.DeliveryTaskWhereInput;

type Tx = Prisma.TransactionClient;

const mainTask = (tx: Tx, orderId: string) =>
  tx.deliveryTask.findFirst({
    where: { orderId, kind: 'DELIVERY' },
    include: { courier: { select: { fullName: true } } },
  });

/** Почему заказ нельзя отдать Wolt; null — можно. */
export function woltHandoffBlock(task: {
  status: string;
  courierId: string | null;
  flags: string[];
  courier?: { fullName: string } | null;
} | null): string | null {
  if (!task || task.flags.includes(WOLT_FLAG)) return null;
  if (task.flags.includes(TAXI_FLAG)) return 'Заказ уже отправлен на такси';
  const who = task.courier ? ` ${shortName(task.courier.fullName)}` : '';
  if (task.status === 'ASSIGNED') return `Заказ уже назначен нашему курьеру${who} — Wolt не нужен`;
  if (task.status === 'PICKED_UP') return `Заказ уже везёт наш курьер${who}`;
  if (['NEW', 'READY'].includes(task.status) && !task.courierId) return null;
  return 'Заказ уже закрыт на раздаче';
}

export async function woltHandoffBlockFor(tx: Tx, orderId: string) {
  return woltHandoffBlock(await mainTask(tx, orderId));
}

/**
 * Отдаём заказ Wolt. Условное обновление: если параллельно заказ
 * назначили нашему курьеру, вернём причину и Wolt вызывать не будем.
 * Плитки ещё нет (предзаказ не вышел на раздачу) — пометку поставит
 * синхронизация плиток при создании.
 */
export async function handTaskToWolt(tx: Tx, orderId: string): Promise<string | null> {
  const task = await mainTask(tx, orderId);
  const blocked = woltHandoffBlock(task);
  if (blocked || !task || task.flags.includes(WOLT_FLAG)) return blocked;
  const changed = await tx.deliveryTask.updateMany({
    where: { id: task.id, status: { in: ['NEW', 'READY'] }, courierId: null, ...notHandedToWolt },
    data: { flags: { push: WOLT_FLAG } },
  });
  if (changed.count === 0) {
    return woltHandoffBlock(await mainTask(tx, orderId)) ?? null;
  }
  await tx.deliveryTaskEvent.create({
    data: { tenantId: task.tenantId, taskId: task.id, type: 'WOLT_CALLED', actor: 'SYSTEM' },
  });
  return null;
}

/** Wolt не взял заказ — снова в общей очереди. true — вернули. */
export async function releaseTaskFromWolt(tx: Tx, orderId: string): Promise<boolean> {
  const task = await mainTask(tx, orderId);
  if (!task || !task.flags.includes(WOLT_FLAG) || !['NEW', 'READY'].includes(task.status)) return false;
  await tx.deliveryTask.update({
    where: { id: task.id },
    data: { flags: task.flags.filter((f) => f !== WOLT_FLAG) },
  });
  await tx.deliveryTaskEvent.create({
    data: { tenantId: task.tenantId, taskId: task.id, type: 'WOLT_RELEASED', actor: 'SYSTEM' },
  });
  return true;
}

/** Курьер Wolt забрал пакет — плитка уходит с раздачи. */
export async function woltTookTask(tx: Tx, orderId: string, at: Date): Promise<boolean> {
  const task = await mainTask(tx, orderId);
  if (!task || !task.flags.includes(WOLT_FLAG)) return false;
  const changed = await tx.deliveryTask.updateMany({
    where: { id: task.id, status: { in: ['NEW', 'READY'] }, courierId: null },
    data: { status: 'CANCELLED', pickedUpAt: at },
  });
  if (changed.count === 0) return false;
  await tx.deliveryTaskEvent.create({
    data: { tenantId: task.tenantId, taskId: task.id, type: 'WOLT_PICKED_UP', actor: 'SYSTEM', at },
  });
  return true;
}
