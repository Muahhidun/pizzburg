import assert from 'node:assert/strict';
import test from 'node:test';
import { changeAddress, fulfillmentQuote } from '../src/orders/order-fulfillment.service';

const settings = { delivery: { fee: 700, freeFrom: 5000 } };
const cashOrder = {
  type: 'PICKUP', subtotal: 4999, total: 4499, deliveryFee: 0,
  paymentMethod: 'CASH', paidAt: null, paymentStatus: 'NOT_REQUIRED',
} as const;

test('тариф доставки применяется по сумме товаров, скидка заказа сохраняется', () => {
  assert.deepEqual(fulfillmentQuote(cashOrder, settings), { type: 'DELIVERY', total: 5199, deliveryFee: 700 });
  assert.deepEqual(fulfillmentQuote({ ...cashOrder, subtotal: 5000, total: 4500 }, settings),
    { type: 'DELIVERY', total: 4500, deliveryFee: 0 });
});

test('возврат на самовывоз убирает исходную стоимость доставки', () => {
  assert.deepEqual(fulfillmentQuote({ ...cashOrder, type: 'DELIVERY', deliveryFee: 700, total: 5199 }, settings),
    { type: 'PICKUP', total: 4499, deliveryFee: 0 });
});

test('сумму оплаченного заказа Kaspi нельзя поменять одной правкой заказа', () => {
  const paid = { ...cashOrder, paymentMethod: 'KASPI_ONLINE', paidAt: new Date(), paymentStatus: 'PAID' } as const;
  assert.throws(() => fulfillmentQuote(paid, settings), /доплата или возврат/);
  assert.equal(fulfillmentQuote({ ...paid, type: 'DELIVERY' }, settings).total, paid.total);
});

test('адрес для курьера требует улицу и дом и сохраняет пояснение', () => {
  assert.deepEqual(changeAddress('Ауэзова, 83/1, кв. 110, подъезд 5'),
    { street: 'Ауэзова', house: '83/1', comment: 'кв. 110, подъезд 5' });
  assert.equal(changeAddress('Ауэзова'), null);
});
