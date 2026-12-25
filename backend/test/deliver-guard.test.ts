import assert from 'node:assert/strict';
import test from 'node:test';
import { deliverWaitMin } from '../src/couriers/courier-app.service';

test('«Доставлен» не раньше 4 минут после «Забрал»', () => {
  const picked = new Date('2026-12-07T10:00:00Z');
  const at = (sec: number) => new Date(picked.getTime() + sec * 1000);
  assert.equal(deliverWaitMin(picked, at(10), 4), 4);
  assert.equal(deliverWaitMin(picked, at(61), 4), 3);
  assert.equal(deliverWaitMin(picked, at(239), 4), 1);
  assert.equal(deliverWaitMin(picked, at(240), 4), 0);
  assert.equal(deliverWaitMin(picked, at(900), 4), 0);
  // запрет выключен или нет времени «Забрал» — не мешаем
  assert.equal(deliverWaitMin(picked, at(10), 0), 0);
  assert.equal(deliverWaitMin(null, at(10), 4), 0);
});
