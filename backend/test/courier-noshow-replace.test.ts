import assert from 'node:assert/strict';
import test from 'node:test';
import { noShowGap } from '../src/couriers/courier-schedule.service';

/**
 * Молчун не пришёл — зовём замену, только если без него не хватает
 * (Дом, 16.12.2026). Время — по UTC+5: день начинается в 19:00 UTC.
 */

const today = '2026-12-16';
const dayStart = new Date('2026-12-15T19:00:00Z');
const at = (h: number, m = 0) => new Date(dayStart.getTime() + (h * 60 + m) * 60_000);
const entry = (courierId: string, startHour: number, endHour: number) => ({
  courierId,
  date: today,
  startHour,
  endHour,
  status: 'CONFIRMED',
  dayAnswer: null,
});
const shift = (courierId: string, h: number, m = 0) => ({ courierId, startedAt: at(h, m), endedAt: null });
const need = (pairs: [number, number, number][]) => {
  const n = new Array(24).fill(0);
  for (const [a, b, v] of pairs) for (let h = a; h < b; h++) n[h] = v;
  return n;
};

test('16.12: пятеро в графике, трое не пришли — двоих на смене хватает до 15:00, дальше зовём', () => {
  const entries = [entry('allaberg', 10, 22), entry('marlen', 10, 22), entry('telzhan', 10, 22), entry('sasha', 10, 22), entry('nikita', 10, 22)];
  const shifts = [shift('sasha', 11, 5), shift('nikita', 11, 9)];
  const n = need([[10, 15, 1], [15, 18, 2], [18, 20, 3], [20, 21, 2], [21, 22, 1]]);
  const gap = noShowGap(n, entries, shifts, today, dayStart, at(10, 35), 11, 22);
  assert.deepEqual(gap, { startHour: 18, endHour: 20, needed: 1 });
});

test('без него хватает — замену не зовём', () => {
  const entries = [entry('ghost', 10, 22), entry('a', 10, 22), entry('b', 11, 22)];
  const shifts = [shift('a', 10)];
  const gap = noShowGap(need([[10, 22, 2]]), entries, shifts, today, dayStart, at(10, 40), 11, 22);
  assert.equal(gap, null);
});

test('курьер на смене без записи в графике тоже считается', () => {
  const entries = [entry('ghost', 10, 22)];
  const gap = noShowGap(need([[10, 22, 1]]), entries, [shift('walkin', 10, 20)], today, dayStart, at(10, 40), 11, 22);
  assert.equal(gap, null);
});

test('не хватает час — терпим, ради часа никто не поедет', () => {
  const entries = [entry('ghost', 10, 22), entry('a', 10, 22)];
  const gap = noShowGap(need([[10, 19, 1], [19, 20, 2], [20, 22, 1]]), entries, [shift('a', 10)], today, dayStart, at(10, 40), 11, 22);
  assert.equal(gap, null);
});

test('тот, чьи часы ещё не начались, может приехать — его считаем', () => {
  const entries = [entry('ghost', 10, 22), entry('later', 12, 22)];
  const gap = noShowGap(need([[12, 22, 1]]), entries, [], today, dayStart, at(10, 40), 11, 22);
  assert.equal(gap, null);
});
