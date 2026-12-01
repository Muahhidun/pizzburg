import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildDailySummary,
  localDayStart,
} from '../src/orders/daily-summary.service';
import { moneyLine } from '../src/orders/orders.service';

test('начало дня считается по времени заведения, а не сервера', () => {
  // 21:30 в Экибастузе (UTC+5) = 16:30 UTC; полночь там = 19:00 UTC накануне
  const start = localDayStart(new Date('2026-11-13T16:30:00Z'), 'Asia/Almaty');
  assert.equal(start.toISOString(), '2026-11-12T19:00:00.000Z');
});

test('в строке отмены видно, что сделали с деньгами Kaspi', () => {
  const base = { paymentMethod: 'KASPI_ONLINE', paidAt: new Date(), total: 5000 };
  assert.match(moneyLine({ ...base, paymentRefunds: [] }), /не возвращали/);
  assert.match(
    moneyLine({ ...base, paymentRefunds: [{ amount: 5000, idempotencyKey: 'order-cancel:o1' }] }),
    /полностью/,
  );
  assert.match(
    moneyLine({ ...base, paymentRefunds: [{ amount: 1200, idempotencyKey: 'order-cancel:o1' }] }),
    /1200 ₸ из 5000 ₸.*частично/,
  );
  assert.equal(moneyLine({ paymentMethod: 'CASH', total: 3000 }), '');
});

test('сводка дня собирает заказы, отмены и возвраты', () => {
  const text = buildDailySummary(
    [
      { number: 1, status: 'DELIVERED', total: 4000, paymentMethod: 'CASH', paidAt: null, cancelledBy: null, cancelReason: null, paymentRefunds: [] },
      { number: 2, status: 'DELIVERED', total: 6000, paymentMethod: 'KASPI_ONLINE', paidAt: new Date(), cancelledBy: null, cancelReason: null, paymentRefunds: [] },
      { number: 3, status: 'CANCELLED', total: 5000, paymentMethod: 'KASPI_ONLINE', paidAt: new Date(), cancelledBy: 'ADMIN', cancelledByName: 'Айгерим', cancelReason: 'Нет <курьеров>', paymentRefunds: [{ amount: 5000, idempotencyKey: 'order-cancel:3' }] },
      { number: 4, status: 'CANCELLED', total: 2000, paymentMethod: 'KASPI_ONLINE', paidAt: null, cancelledBy: 'SYSTEM', cancelReason: 'Не оплачен', paymentRefunds: [] },
    ],
    [
      { amount: 5000, status: 'SUCCEEDED', order: { number: 3 } },
      { amount: 700, status: 'FAILED', order: { number: 9 } },
    ],
    '13 ноября',
  );
  assert.match(text, /Заказов: 2 на 10000 ₸/);
  // Оплачено через Kaspi два: №2 и отменённый №3 — деньги пришли оба раза
  assert.match(
    text,
    /Kaspi онлайн \(приложение\): 2 заказа на 11000 ₸, возвращено 5000 ₸, итого 6000 ₸/,
  );
  // №4 не оплатили и до кассы он не дошёл — его никто не видел, в сводке нет
  assert.match(text, /Отмен: 1/);
  assert.doesNotMatch(text, /№4/);
  assert.match(text, /отменил сотрудник: 1/);
  assert.match(text, /№3, 5000 ₸ — отменил сотрудник Айгерим, причина/);
  assert.doesNotMatch(text, /, —/);
  assert.match(text, /Нет &lt;курьеров&gt;/);
  assert.match(text, /Вернули: 1 на 5000 ₸/);
  assert.match(text, /Повторить.*№9 \(700 ₸\)/);
});

import { cancelSeen } from '../src/orders/daily-summary.service';
test('отмены в первую минуту, до кассы и без денег, в сводку не попадают (Дом, 01.12.2026)', () => {
  const base = { number: 1, status: 'CANCELLED', total: 1000, paymentMethod: 'CASH', cancelledBy: 'CUSTOMER', cancelReason: 'x', paymentRefunds: [] };
  assert.equal(cancelSeen({ paidAt: null, dispatches: [] }), false);
  assert.equal(cancelSeen({ paidAt: null, dispatches: [{ sentAt: null }] }), false);
  assert.equal(cancelSeen({ paidAt: null, dispatches: [{ sentAt: new Date() }] }), true);
  assert.equal(cancelSeen({ paidAt: new Date(), dispatches: [] }), true);
  const text = buildDailySummary(
    [
      { ...base, number: 486, paidAt: null, dispatches: [] },
      { ...base, number: 511, paidAt: null, cancelledBy: 'ADMIN', dispatches: [{ sentAt: new Date() }] },
    ],
    [],
    '30 ноября',
  );
  assert.match(text, /Отмен: 1/);
  assert.match(text, /№511/);
  assert.doesNotMatch(text, /№486/);
});
