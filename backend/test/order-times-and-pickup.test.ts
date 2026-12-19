import assert from 'node:assert/strict';
import test from 'node:test';
import { deliveredAtOf } from '../src/orders/orders.service';
import { pickupLooksWrong } from '../src/wolt-drive/wolt-drive.service';

const VENUE = 'Экибастуз, Ауэзова 47б, ТРЦ «MaxiMall», 3 этаж';

test('Wolt забирает не у нас — предупреждение кассе (№1975, 19.12.2026)', () => {
  assert.equal(pickupLooksWrong('бульвар К. Сатпаева, д. 38А, кв. 3, 141200, Ekibastuz', VENUE), true);
  assert.equal(pickupLooksWrong('улица Мухтара Ауэзова, 47Б, Экибастуз', VENUE), false);
  assert.equal(pickupLooksWrong('Ауэзова 470', VENUE), true);
  assert.equal(pickupLooksWrong(null, VENUE), false);
  assert.equal(pickupLooksWrong('Сатпаева 38А', null), false);
});

test('«Доставлен HH:MM» для клиента: время отдачи, у Wolt — из Wolt, иначе смена статуса', () => {
  const upd = new Date('2026-12-19T10:00:00Z');
  const handed = new Date('2026-12-19T09:40:00Z');
  const wolt = new Date('2026-12-19T09:45:00Z');
  assert.equal(deliveredAtOf({ status: 'ON_WAY', updatedAt: upd }), null);
  assert.equal(
    deliveredAtOf({ status: 'DELIVERED', updatedAt: upd, deliveryTasks: [{ status: 'DELIVERED', deliveredAt: handed }] }),
    handed,
  );
  assert.equal(
    deliveredAtOf({ status: 'DELIVERED', updatedAt: upd, deliveryTasks: [{ status: 'CANCELLED', deliveredAt: null }], woltDriveDelivery: { deliveredAt: wolt } }),
    wolt,
  );
  assert.equal(deliveredAtOf({ status: 'DELIVERED', updatedAt: upd }), upd);
});
