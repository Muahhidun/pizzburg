import assert from 'node:assert/strict';
import test from 'node:test';
import { buildOrderTimeline } from '../src/admin/order-timeline';

test('хронология заказа: от оформления до «Доставлен», с курьером и минутами', () => {
  const t = (m: number) => new Date(Date.UTC(2026, 11, 5, 12, m));
  const items = buildOrderTimeline(
    {
      createdAt: t(0), scheduledAt: null, paidAt: t(1), acceptedAt: t(4), paymentMethod: 'KASPI_ONLINE',
      cancelledAt: null, cancelledBy: null, cancelledByName: null, cancelReason: null,
      dispatches: [{ sentAt: t(2), posterAccount: { name: 'PizzBurg' } }],
      deliveryTasks: [{
        kind: 'DELIVERY', extraReason: null,
        events: [
          { type: 'READY', at: t(22), actor: 'DEVICE:d', courierId: null, meta: null },
          { type: 'ASSIGNED', at: t(22), actor: 'SYSTEM', courierId: 'c', meta: null },
          { type: 'PICKED_UP', at: t(25), actor: 'COURIER:c', courierId: 'c', meta: { method: 'SCAN' } },
          { type: 'DELIVERED', at: t(39), actor: 'COURIER:c', courierId: 'c', meta: null },
        ],
      }],
    },
    new Map([['c', 'Александр Силуянов']]),
    'Asia/Almaty',
  );
  assert.deepEqual(items.map((i) => i.title), [
    'Оформлен', 'Оплачен онлайн', 'Ушёл в кассу: PizzBurg', 'Принят кассой', 'Кухня/раздача: «Готов»',
    'Назначен курьеру Александр Силуянов', 'Александр Силуянов забрал', 'Доставлен (Александр Силуянов)',
  ]);
  assert.match(items[6].note!, /скан QR · \+25 мин от оформления/);
  assert.match(items[7].note!, /\+39 мин/);
});
