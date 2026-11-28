import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AvailabilityService,
  PaymentSettings,
} from '../src/availability/availability.service';

const base: PaymentSettings = {
  cash: true,
  cardOnDelivery: true,
  kaspiOnline: true,
  askChangeFrom: true,
  prepayFrom: 15_000,
};

test('до порога наличные и карта курьеру разрешены', () => {
  assert.equal(AvailabilityService.prepaymentRefusal(base, 14_999, 'CASH'), null);
  assert.equal(
    AvailabilityService.prepaymentRefusal(base, 14_999, 'CARD_ON_DELIVERY'),
    null,
  );
});

test('с порога включительно — только Kaspi онлайн', () => {
  const cash = AvailabilityService.prepaymentRefusal(base, 15_000, 'CASH');
  assert.match(cash ?? '', /от 15 000 ₸ оплачивается заранее/);
  assert.ok(AvailabilityService.prepaymentRefusal(base, 25_000, 'CARD_ON_DELIVERY'));
  assert.equal(AvailabilityService.prepaymentRefusal(base, 25_000, 'KASPI_ONLINE'), null);
});

test('порог 0 — без ограничения', () => {
  const off = { ...base, prepayFrom: 0 };
  assert.equal(AvailabilityService.prepaymentRefusal(off, 90_000, 'CASH'), null);
});

test('без Kaspi онлайн порог не действует: иначе крупный заказ невозможен', () => {
  const noKaspi = { ...base, kaspiOnline: false };
  assert.equal(AvailabilityService.prepaymentRefusal(noKaspi, 90_000, 'CASH'), null);
});

test('по умолчанию порога нет', () => {
  const state = new AvailabilityService().getState({});
  assert.equal(state.payments.prepayFrom, 0);
});
