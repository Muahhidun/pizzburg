import assert from 'node:assert/strict';
import test from 'node:test';
import { bandOf, buildNorm, indexText, rankSpeed } from '../src/couriers/speed-rating';

test('норма — среднее по полосе расстояния, без данных — формула', () => {
  const history = Array.from({ length: 10 }, (_, i) => ({ km: 1.2, minutes: i < 9 ? 8 : 26 })); // 9×8 + 26
  const norm = buildNorm(history);
  assert.equal(norm(1.4), 9.8); // та же полоса 1,0–1,5 км; долгая поездка поднимает норму
  assert.equal(norm(3), 4 + 2.5 * 3); // в полосе 3,0–3,5 поездок нет
  assert.equal(bandOf(10), 12);
});

test('дальние адреса не наказывают: процент к норме, а не голое время', () => {
  const norm = (km: number) => 4 + 3 * km;
  const trips = [
    // Айдос возит далеко (4 км, норма 16), едет 14 — быстрее нормы
    ...Array.from({ length: 10 }, (_, i) => ({ courierId: 'far', km: 4, minutes: 14, day: `d${i % 2}` })),
    // Ансар возит близко (1 км, норма 7), едет 8 — медленнее
    ...Array.from({ length: 10 }, (_, i) => ({ courierId: 'near', km: 1, minutes: 8, day: `d${i % 3}` })),
    // мало поездок — без места
    ...Array.from({ length: 3 }, () => ({ courierId: 'rare', km: 1, minutes: 3, day: 'd1' })),
  ];
  const rows = rankSpeed(trips, norm);
  assert.deepEqual(rows.map((r) => [r.courierId, r.place, r.percent]), [
    ['far', 1, 14],
    ['near', 2, -12],
    ['rare', null, 133],
  ]);
});

test('ошибки отметок (1 мин и 3 часа) в рейтинг не идут', () => {
  const rows = rankSpeed([
    { courierId: 'a', km: 1, minutes: 1 },
    { courierId: 'a', km: 1, minutes: 180 },
  ], () => 7, { minTrips: 1, minDays: 0 });
  assert.equal(rows.length, 0);
});

test('место — от 10 поездок и минимум 2 дня: один длинный день не в счёт (Дом, 06.12.2026)', () => {
  const oneDay = Array.from({ length: 12 }, () => ({ courierId: 'a', km: 1, minutes: 5, day: 'mon' }));
  const twoDays = Array.from({ length: 10 }, (_, i) => ({ courierId: 'b', km: 1, minutes: 7, day: i < 5 ? 'mon' : 'tue' }));
  const rows = rankSpeed([...oneDay, ...twoDays], () => 7);
  assert.deepEqual(rows.map((r) => [r.courierId, r.place, r.days]), [['b', 1, 2], ['a', null, 1]]);
});

test('индекс скорости вместо «медленнее нормы»', () => {
  assert.equal(indexText(12), 'индекс 112');
  assert.equal(indexText(-5), 'индекс 95');
  assert.equal(indexText(0), 'индекс 100');
});
