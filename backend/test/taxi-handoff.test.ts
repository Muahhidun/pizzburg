import assert from 'node:assert/strict';
import test from 'node:test';
import { TAXI_FLAG, WOLT_FLAG, woltHandoffBlock } from '../src/couriers/wolt-handoff';
import {
  handTaskToTaxi,
  parseTaxiPrice,
  releaseTaskFromTaxi,
  taxiHandoffBlock,
  taxiTookTask,
} from '../src/couriers/taxi-handoff';
import { taxiMenuRow } from '../src/orders/taxi-actions.service';
import { deliverySpendText } from '../src/couriers/courier-cash.service';

type Task = {
  id: string; tenantId: string; orderId: string; kind: string; status: string;
  courierId: string | null; shiftId: string | null; batchId: string | null; readyAt: Date | null;
  flags: string[]; pickedUpAt: Date | null;
  courier: { fullName: string; telegramUserId: string } | null;
};

function fakeTx(task: Task | null) {
  const events: string[] = [];
  const shifts: string[] = [];
  const trips: any[] = [];
  const tx: any = {
    deliveryTask: {
      findFirst: async () => (task ? { ...task, flags: [...task.flags] } : null),
      updateMany: async ({ where, data }: any) => {
        if (where.batchId) return { count: 0 };
        const statusOk = typeof where.status === 'string'
          ? where.status === task?.status
          : !where.status?.in || where.status.in.includes(task?.status);
        if (!task || !statusOk || ('courierId' in where && where.courierId !== task.courierId)) return { count: 0 };
        if (where.flags?.has && !task.flags.includes(where.flags.has)) return { count: 0 };
        if (Array.isArray(data.flags)) task.flags = data.flags;
        else if (data.flags?.push) task.flags.push(data.flags.push);
        for (const k of ['status', 'courierId', 'shiftId', 'pickedUpAt', 'batchId'] as const) {
          if (k in data) (task as any)[k] = data[k];
        }
        return { count: 1 };
      },
    },
    courierShift: { updateMany: async ({ where }: any) => (shifts.push(where.id), { count: 1 }) },
    deliveryTaskEvent: { create: async ({ data }: any) => events.push(data.type) },
    taxiTrip: { updateMany: async ({ data }: any) => (trips.push(data), { count: 1 }) },
  };
  return { tx, events, shifts, trips };
}

const base = (over: Partial<Task> = {}): Task => ({
  id: 't1', tenantId: 'pb', orderId: 'o1', kind: 'DELIVERY', status: 'READY',
  courierId: null, shiftId: null, batchId: null, readyAt: null, flags: [], pickedUpAt: null, courier: null, ...over,
});

test('на такси нельзя, если заказ уже везёт наш курьер или Wolt', () => {
  assert.equal(taxiHandoffBlock(base()), null);
  assert.equal(taxiHandoffBlock(base({ status: 'NEW' })), null);
  assert.equal(taxiHandoffBlock(base({ status: 'ASSIGNED', courierId: 'c1' })), null);
  assert.match(taxiHandoffBlock(base({ status: 'PICKED_UP', courierId: 'c1' }))!, /уже везёт наш курьер/);
  assert.match(taxiHandoffBlock(base({ flags: [WOLT_FLAG] }))!, /Wolt/);
  assert.match(taxiHandoffBlock(null)!, /ещё не на раздаче/);
  // И наоборот: заказ на такси Wolt не отдаём
  assert.match(woltHandoffBlock(base({ flags: [TAXI_FLAG] }))!, /такси/);
});

test('назначенный нашему заказ снимается с курьера, курьеру — «отбой»', async () => {
  const task = base({
    status: 'ASSIGNED', courierId: 'c1', shiftId: 's1',
    courier: { fullName: 'Сериков Александр', telegramUserId: '77' },
  });
  const { tx, events, shifts } = fakeTx(task);
  const r = await handTaskToTaxi(tx, 'o1', 'TG:1');
  assert.equal(r.error, null);
  assert.deepEqual(r.unassigned, { telegramUserId: '77', inBatch: false });
  assert.equal(task.status, 'READY');
  assert.equal(task.courierId, null);
  assert.deepEqual(task.flags, [TAXI_FLAG]);
  assert.deepEqual(shifts, ['s1']);
  assert.deepEqual(events, ['TAXI_SENT']);
});

test('передумали до «забрал» — снова у наших; после «забрал» — плитка уходит', async () => {
  const task = base();
  const { tx, events, trips } = fakeTx(task);
  assert.equal((await handTaskToTaxi(tx, 'o1', 'TG:1')).error, null);
  assert.equal(await releaseTaskFromTaxi(tx, 'o1', 'TG:1'), true);
  assert.deepEqual(task.flags, []);
  assert.equal((await handTaskToTaxi(tx, 'o1', 'TG:1')).error, null);
  const at = new Date('2026-12-20T19:00:00');
  assert.equal(await taxiTookTask(tx, 'o1', at, 'DEVICE:d'), true);
  assert.equal(task.status, 'CANCELLED');
  assert.equal(task.pickedUpAt, at);
  assert.deepEqual(trips, [{ pickedUpAt: at }]);
  assert.equal(await releaseTaskFromTaxi(tx, 'o1', 'TG:1'), false);
  assert.deepEqual(events, ['TAXI_SENT', 'TAXI_RELEASED', 'TAXI_SENT', 'TAXI_PICKED_UP']);
});

test('цена поездки из ответа кассира', () => {
  assert.equal(parseTaxiPrice('1200'), 1200);
  assert.equal(parseTaxiPrice('1 200'), 1200);
  assert.equal(parseTaxiPrice('1.200 тг'), 1200);
  assert.equal(parseTaxiPrice('900₸'), 900);
  assert.equal(parseTaxiPrice('ок'), null);
  assert.equal(parseTaxiPrice('5'), null);
  assert.equal(parseTaxiPrice('1200 и 800'), null);
});

test('кнопка в «Действиях»: только доставка, пока таксист не забрал', () => {
  const order = { type: 'DELIVERY', status: 'READY' };
  assert.equal(taxiMenuRow('o', order, null)[0][0].callback_data, 'o:t:o');
  assert.equal(taxiMenuRow('o', order, { cancelledAt: new Date(), pickedUpAt: null })[0][0].callback_data, 'o:t:o');
  assert.equal(taxiMenuRow('o', order, { cancelledAt: null, pickedUpAt: null })[0][0].callback_data, 'o:tr:o');
  assert.deepEqual(taxiMenuRow('o', order, { cancelledAt: null, pickedUpAt: new Date() }), []);
  assert.deepEqual(taxiMenuRow('o', { type: 'PICKUP', status: 'READY' }, null), []);
  assert.deepEqual(taxiMenuRow('o', { type: 'DELIVERY', status: 'ON_WAY' }, null), []);
});

test('итог дня: на доставку всего, курьерам и такси отдельно', () => {
  assert.equal(deliverySpendText(56_000, 40, []), '');
  const text = deliverySpendText(56_000, 40, [
    { price: 1000, order: { number: 1 } },
    { price: 1500, order: { number: 2 } },
    { price: null, order: { number: 3 } },
  ]).replace(/\u00a0/g, ' ');
  assert.match(text, /На доставку 58 500 ₸: курьерам 56 000 ₸ · 40 дост\., такси 2 500 ₸ · 3 дост\. \(~1 250 ₸ за поездку\)/);
  assert.match(text, /Такси без цены: №3/);
});
