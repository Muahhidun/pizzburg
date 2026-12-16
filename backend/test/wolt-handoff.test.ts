import assert from 'node:assert/strict';
import test from 'node:test';
import {
  WOLT_FLAG,
  handTaskToWolt,
  releaseTaskFromWolt,
  woltHandoffBlock,
  woltTookTask,
} from '../src/couriers/wolt-handoff';

type Task = {
  id: string; tenantId: string; orderId: string; kind: string; status: string;
  courierId: string | null; flags: string[]; pickedUpAt: Date | null;
  courier: { fullName: string } | null;
};

/** Минимальная подмена транзакции Prisma: одна задача, условные обновления. */
function fakeTx(task: Task | null) {
  const events: string[] = [];
  const matches = (where: any) =>
    !!task &&
    (!where.status?.in || where.status.in.includes(task.status)) &&
    (!('courierId' in where) || where.courierId === task.courierId) &&
    (!where.NOT?.flags?.has || !task.flags.includes(where.NOT.flags.has));
  const tx: any = {
    deliveryTask: {
      findFirst: async () => (task ? { ...task, flags: [...task.flags] } : null),
      updateMany: async ({ where, data }: any) => {
        if (!matches(where)) return { count: 0 };
        if (data.flags?.push) task!.flags.push(data.flags.push);
        if (data.status) task!.status = data.status;
        if (data.pickedUpAt) task!.pickedUpAt = data.pickedUpAt;
        return { count: 1 };
      },
      update: async ({ data }: any) => {
        if (data.flags) task!.flags = data.flags;
        return task;
      },
    },
    deliveryTaskEvent: { create: async ({ data }: any) => events.push(data.type) },
  };
  return { tx, events };
}

const base = (over: Partial<Task> = {}): Task => ({
  id: 't1', tenantId: 'pb', orderId: 'o1', kind: 'DELIVERY', status: 'READY',
  courierId: null, flags: [], pickedUpAt: null, courier: null, ...over,
});

test('Wolt нельзя вызвать, если заказ уже у нашего курьера', () => {
  assert.equal(woltHandoffBlock(base()), null);
  assert.equal(woltHandoffBlock(base({ status: 'NEW' })), null);
  assert.equal(woltHandoffBlock(null), null);
  assert.match(
    woltHandoffBlock(base({ status: 'ASSIGNED', courierId: 'c1', courier: { fullName: 'Сериков Александр' } }))!,
    /назначен нашему курьеру Александр С\./,
  );
  assert.match(woltHandoffBlock(base({ status: 'PICKED_UP', courierId: 'c1' }))!, /уже везёт наш курьер/);
  assert.match(woltHandoffBlock(base({ status: 'DELIVERED' }))!, /закрыт/);
  // Уже отдан Wolt — повторный вызов не блокируем
  assert.equal(woltHandoffBlock(base({ status: 'READY', flags: [WOLT_FLAG] })), null);
});

test('вызов ставит пометку один раз, отмена до «забрал» возвращает заказ нашим', async () => {
  const task = base();
  const { tx, events } = fakeTx(task);
  assert.equal(await handTaskToWolt(tx, 'o1'), null);
  assert.deepEqual(task.flags, [WOLT_FLAG]);
  assert.equal(await handTaskToWolt(tx, 'o1'), null);
  assert.deepEqual(task.flags, [WOLT_FLAG]);
  assert.equal(await releaseTaskFromWolt(tx, 'o1'), true);
  assert.deepEqual(task.flags, []);
  assert.equal(task.status, 'READY');
  assert.deepEqual(events, ['WOLT_CALLED', 'WOLT_RELEASED']);
});

test('Wolt забрал пакет — плитка уходит с раздачи, вернуть её уже нельзя', async () => {
  const task = base({ flags: [WOLT_FLAG] });
  const { tx, events } = fakeTx(task);
  const at = new Date('2026-12-16T19:12:00');
  assert.equal(await woltTookTask(tx, 'o1', at), true);
  assert.equal(task.status, 'CANCELLED');
  assert.equal(task.pickedUpAt, at);
  assert.equal(await releaseTaskFromWolt(tx, 'o1'), false);
  assert.deepEqual(events, ['WOLT_PICKED_UP']);
});

test('без пометки Wolt «забрал» чужую плитку не трогает', async () => {
  const task = base();
  const { tx } = fakeTx(task);
  assert.equal(await woltTookTask(tx, 'o1', new Date()), false);
  assert.equal(task.status, 'READY');
});

test('гонка: заказ назначили нашему между проверкой и пометкой — Wolt не зовём', async () => {
  const task = base();
  const { tx } = fakeTx(task);
  const original = tx.deliveryTask.findFirst;
  let calls = 0;
  tx.deliveryTask.findFirst = async () => {
    calls++;
    const snapshot = await original();
    if (calls === 1) {
      // Пока мы читали, раздача назначила курьера
      task.status = 'ASSIGNED';
      task.courierId = 'c1';
    }
    return snapshot;
  };
  const blocked = await handTaskToWolt(tx, 'o1');
  assert.match(blocked!, /назначен нашему курьеру/);
  assert.deepEqual(task.flags, []);
});
