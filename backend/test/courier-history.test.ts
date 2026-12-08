import assert from 'node:assert/strict';
import test from 'node:test';
import { cashStates, historyRows, shiftStats, shortAddress } from '../src/couriers/courier-history';
import { changeCheck } from '../src/couriers/courier-app.service';

/**
 * История смены курьера (Дом, 27.11.2026): заказы для сверки без данных
 * клиента, наличные с отметкой «сдано / на руках», хронология смены.
 */

const at = (hm: string) => new Date(`2026-11-27T${hm}:00+05:00`);

const ourTask = (id: string, number: number, payment: string, total: number, deliveredAt = at('12:00')) => ({
  id,
  kind: 'DELIVERY',
  status: 'DELIVERED',
  deliveredAt,
  updatedAt: deliveredAt,
  extraReason: null,
  external: null,
  order: {
    number,
    total,
    paymentMethod: payment,
    address: { street: 'улица Мухтара Ауэзова', house: '83', flat: '110', entrance: '5', comment: 'код 12' },
    items: [{ id: 'i1', name: 'BBQ Бургер', qty: 2, modifiers: [], isGift: false, isUnavailable: false }],
  },
});

const entry = (taskId: string, type: string, amount: number, status = 'CONFIRMED', paidBy: string | null = null) => ({
  taskId,
  type,
  status,
  amount,
  paidBy,
});

test('адрес — только улица и дом, без квартиры, подъезда и комментария', () => {
  assert.equal(shortAddress({ street: 'улица Мухтара Ауэзова', house: '83', flat: '110', comment: 'код' }), 'улица Мухтара Ауэзова, 83');
  assert.equal(shortAddress(null), '—');
});

test('в истории нет телефона и имени клиента', () => {
  const [row] = historyRows([ourTask('t1', 351, 'CASH', 6920)], [entry('t1', 'COLLECTED', 6920)], 6920);
  const json = JSON.stringify(row);
  assert.ok(!json.includes('110'), 'квартира не должна попасть в историю');
  assert.ok(!json.includes('код'), 'комментарий не должен попасть в историю');
  assert.deepEqual(Object.keys(row).sort(), ['address', 'at', 'batch', 'cash', 'id', 'items', 'number', 'onWayMin', 'payment', 'status', 'total']);
});

test('№351: заказ 6 920 + сдача 3 080 — сдать 10 000, пока на руках', () => {
  const [row] = historyRows(
    [ourTask('t1', 351, 'CASH', 6920)],
    [entry('t1', 'COLLECTED', 6920), entry('t1', 'CHANGE_FLOAT', 3080)],
    10_000,
  );
  assert.deepEqual(row.cash, { order: 6920, change: 3080, owed: 10_000, state: 'ON_HAND', paidOtherwise: null });
  assert.equal(row.payment, 'Наличные');
  assert.equal(row.items, '2× BBQ Бургер');
});

test('сдал кассиру — старые заказы «сдано», последние «на руках»', () => {
  const rows = historyRows(
    [ourTask('new', 323, 'CASH', 11_930, at('17:25')), ourTask('old', 316, 'CASH', 7334, at('15:58'))],
    [entry('new', 'COLLECTED', 11_930), entry('old', 'COLLECTED', 7334)],
    11_930,
  );
  assert.deepEqual(rows.map((r) => r.cash?.state), ['ON_HAND', 'HANDED_IN']);
});

test('открытая наличка поднимает заказ над более свежим; после сдачи снова по времени', () => {
  const tasks = [
    ourTask('online', 3, 'KASPI_ONLINE', 8000, at('17:30')),
    ourTask('cash', 2, 'CASH', 5000, at('17:15')),
    ourTask('older', 1, 'CASH', 4000, at('17:00')),
  ];
  const entries = [entry('cash', 'COLLECTED', 5000), entry('older', 'COLLECTED', 4000)];
  assert.deepEqual(historyRows(tasks, entries, 2000).map((r) => r.id), ['cash', 'online', 'older']);
  assert.deepEqual(historyRows(tasks, entries, 0).map((r) => r.id), ['online', 'cash', 'older']);
});

test('клиент заплатил картой, подтверждено — сдавать нечего', () => {
  const [row] = historyRows(
    [ourTask('t1', 310, 'CASH', 2940)],
    [entry('t1', 'COLLECTED', 2940), entry('t1', 'ADJUSTMENT', -2940, 'CONFIRMED', 'CARD')],
    0,
  );
  assert.equal(row.cash?.owed, 0);
  assert.deepEqual(row.cash?.paidOtherwise, { status: 'CONFIRMED', paidBy: 'CARD' });
});

test('сколько вёз: от «Забрал» до «Доставлен»', () => {
  const [row] = historyRows([{ ...ourTask('t1', 353, 'CASH', 7050, at('20:35')), pickedUpAt: at('20:22') }], [], 0);
  assert.equal(row.onWayMin, 13);
  const [noPick] = historyRows([ourTask('t2', 354, 'CASH', 7050)], [], 0);
  assert.equal(noPick.onWayMin, null);
});

test('связка: у каждого заказа своё время, у связки — вся поездка (как у админов)', () => {
  const pick = at('20:10');
  const first = { ...ourTask('t1', 1045, 'CASH', 5000, at('20:22')), pickedUpAt: pick, batchId: 'b1', batchSeq: 1 };
  const second = { ...ourTask('t2', 1046, 'KASPI_ONLINE', 4000, at('20:31')), pickedUpAt: pick, batchId: 'b1', batchSeq: 2 };
  const rows = historyRows([second, first], [], 0);
  const byNum = new Map(rows.map((r) => [r.number, r]));
  assert.equal(byNum.get('1045')!.onWayMin, 12);
  assert.deepEqual(byNum.get('1045')!.batch, { seq: 1, with: ['1046'], tripMin: 21 });
  assert.equal(byNum.get('1046')!.onWayMin, 9, 'второй — после доставки первого, а не вся поездка');
  assert.deepEqual(byNum.get('1046')!.batch, { seq: 2, with: ['1045'], tripMin: 21 });
});

test('связка, от которой остался один заказ, — как одиночный', () => {
  const only = { ...ourTask('t1', 1047, 'CASH', 5000, at('20:30')), pickedUpAt: at('20:10'), batchId: 'b2', batchSeq: 2 };
  const [row] = historyRows([only], [], 0);
  assert.equal(row.onWayMin, 20);
  assert.equal(row.batch, null);
});

test('связка: первый не доставлен — второй считается от «Забрал»', () => {
  const pick = at('20:10');
  const failed = { ...ourTask('t1', 1048, 'CASH', 5000, null as unknown as Date), status: 'FAILED', updatedAt: at('20:20'), pickedUpAt: pick, batchId: 'b3', batchSeq: 1 };
  const done = { ...ourTask('t2', 1049, 'CASH', 4000, at('20:35')), pickedUpAt: pick, batchId: 'b3', batchSeq: 2 };
  const rows = historyRows([done, failed], [], 0);
  const byNum = new Map(rows.map((r) => [r.number, r]));
  assert.equal(byNum.get('1048')!.onWayMin, null);
  assert.equal(byNum.get('1049')!.onWayMin, 25);
  assert.equal(byNum.get('1049')!.batch!.tripMin, 25);
});

test('оплата онлайн — без строки наличных', () => {
  const [row] = historyRows([ourTask('t1', 309, 'KASPI_ONLINE', 5000)], [], 0);
  assert.equal(row.cash, null);
  assert.equal(row.payment, 'Kaspi онлайн');
});

test('остаток на руках меньше заказа — «частично сдано»', () => {
  assert.deepEqual(cashStates([5000, 3000, 2000], 6000), ['ON_HAND', 'PARTLY', 'HANDED_IN']);
  assert.deepEqual(cashStates([5000], -9176), ['HANDED_IN']);
});

test('сводка: средние минуты у раздачи и в пути, паузы', () => {
  const stats = shiftStats(
    [
      { status: 'DELIVERED', assignedAt: at('11:05'), pickedUpAt: at('11:10'), deliveredAt: at('11:30') },
      { status: 'DELIVERED', assignedAt: at('12:00'), pickedUpAt: at('12:07'), deliveredAt: at('12:37') },
      { status: 'FAILED', assignedAt: at('13:00'), pickedUpAt: at('13:05'), deliveredAt: null },
    ],
    [
      { type: 'PAUSE_START', at: at('14:00') },
      { type: 'PAUSE_END', at: at('14:15') },
    ],
    at('15:00'),
  );
  assert.deepEqual(stats, { delivered: 2, failed: 1, avgOnWayMin: 25, avgAtVenueMin: 6, pauseMin: 15 });
});

test('галочка «Сдача 3 080 ₸» появляется только при сдаче из кассы', () => {
  // toLocaleString ставит неразрывный пробел между разрядами
  const plain = (x: unknown) => JSON.parse(JSON.stringify(x).replace(/\u00a0|\u202f/g, ' '));
  assert.deepEqual(plain(changeCheck('t1', 10_000, 6920)), [
    { id: 'change:t1', name: 'Сдача 3 080 ₸', qty: 1, note: 'пересчитайте: клиент даст 10 000 ₸' },
  ]);
  assert.deepEqual(changeCheck('t1', null, 6920), []);
  assert.deepEqual(changeCheck('t1', 6920, 6920), []);
  assert.deepEqual(changeCheck('t1', 10_000, 0), []);
});
