import assert from 'node:assert/strict';
import test from 'node:test';
import { woltEventKey } from '../src/wolt-drive/wolt-drive.webhook';
import { pickupAddressOf, woltPickupComment } from '../src/wolt-drive/wolt-drive.service';
import { woltCalledMessage } from '../src/wolt-drive/wolt-drive.stats';

// 19.12.2026, №1912 и №1952: у всех событий доставки один details.id —
// после «принят» остальные события считались повторами и терялись
test('события одной доставки Wolt — разные ключи, повтор события — тот же', () => {
  const base = { details: { id: 'delivery-1' }, dispatched_at: '2026-12-19T07:04:12Z' };
  const received = woltEventKey({ ...base, type: 'order.received' });
  const picked = woltEventKey({ ...base, type: 'order.picked_up', dispatched_at: '2026-12-19T07:30:00Z' });
  const eta = woltEventKey({ ...base, type: 'order.pickup_eta_updated' });
  assert.notEqual(received, picked);
  assert.notEqual(received, eta);
  assert.equal(woltEventKey({ ...base, type: 'order.received' }), received);
});

test('кассир видит, откуда Wolt поедет забирать, курьеру — адрес и этаж ТРЦ', () => {
  assert.equal(pickupAddressOf({ formatted_address: ' Сатпаева 38А, Ekibastuz ' }), 'Сатпаева 38А, Ekibastuz');
  assert.equal(pickupAddressOf(null), null);
  assert.equal(
    woltPickupComment(1952, 1, 'Экибастуз, Ауэзова 47б, ТРЦ «MaxiMall», 3 этаж'),
    'Заказ №1952, пакетов: 1. Забрать: Экибастуз, Ауэзова 47б, ТРЦ «MaxiMall», 3 этаж',
  );
  assert.equal(woltPickupComment(1952, 2, null), 'Заказ №1952, пакетов: 2');
  const text = woltCalledMessage({
    orderNumber: 1952,
    orderTotal: 10470,
    actorName: 'Меруерт',
    priceMinor: 106488,
    limitTenge: 2000,
    pickupEtaMinutes: 7,
    dropoffEtaMinutes: 35,
    pickupAddress: 'Сатпаева 38А',
    today: { wolt: 2, deliveries: 33 },
  });
  assert.match(text, /Забирать поедет: Сатпаева 38А/);
});
