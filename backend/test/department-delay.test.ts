import assert from 'node:assert/strict';
import test from 'node:test';
import { departmentDelays, deptDelayText } from '../src/couriers/department-delay';

/** «Похоже, задержка в Sunday» — 15.12 суши не успевали (Дом, 16.12.2026) */

const now = new Date('2026-12-15T13:30:00Z');
const ago = (m: number) => new Date(now.getTime() - m * 60_000);
const o = (number: string, min: number, ready: boolean, ...departments: string[]) => ({ number, orderAt: ago(min), ready, departments });

test('два заказа с суши стоят, более поздние без суши готовы — задержка в Sunday', () => {
  const orders = [
    o('1650', 45, false, 'Основной', 'Sunday'),
    o('1652', 35, false, 'Sunday'),
    o('1655', 25, true, 'Основной'),
    o('1657', 10, false, 'Основной'),
  ];
  const r = departmentDelays(orders, now);
  assert.deepEqual(r, [{ department: 'Sunday', orders: [{ number: '1650', ageMin: 45 }, { number: '1652', ageMin: 35 }] }]);
  assert.match(deptDelayText(r[0]), /задержка в отделе Sunday[\s\S]*№1650 — 45 мин, №1652 — 35 мин/);
});

test('один застрявший — ещё не закономерность; очередь не дошла — не задержка', () => {
  assert.deepEqual(departmentDelays([o('1', 40, false, 'Sunday'), o('2', 20, true, 'Основной')], now), []);
  // Позже готовых без Sunday нет — просто большая очередь у всех
  assert.deepEqual(departmentDelays([o('1', 40, false, 'Sunday'), o('2', 30, false, 'Основной', 'Sunday'), o('3', 25, false, 'Основной')], now), []);
});

test('свежие заказы (меньше 20 мин) не считаем, один отдел — сравнивать не с чем', () => {
  assert.deepEqual(departmentDelays([o('1', 15, false, 'Sunday'), o('2', 12, false, 'Sunday'), o('3', 5, true, 'Основной')], now), []);
  assert.deepEqual(departmentDelays([o('1', 40, false, 'Основной'), o('2', 35, false, 'Основной'), o('3', 5, true, 'Основной')], now), []);
});
