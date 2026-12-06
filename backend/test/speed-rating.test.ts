import assert from 'node:assert/strict';
import test from 'node:test';
import { bandOf, buildNorm, percentText, rankSpeed } from '../src/couriers/speed-rating';

test('норма — медиана по полосе расстояния, без данных — формула', () => {
  const history = Array.from({ length: 10 }, (_, i) => ({ km: 1.2, minutes: 8 + (i % 3) })); // 8,9,10…
  const norm = buildNorm(history);
  assert.equal(norm(1.4), 9); // та же полоса 1,0–1,5 км
  assert.equal(norm(3), 4 + 2.5 * 3); // в полосе 3,0–3,5 поездок нет
  assert.equal(bandOf(10), 12);
});

test('дальние адреса не наказывают: процент к норме, а не голое время', () => {
  const norm = (km: number) => 4 + 3 * km;
  const trips = [
    // Айдос возит далеко (4 км, норма 16), едет 14 — быстрее нормы
    ...Array.from({ length: 8 }, () => ({ courierId: 'far', km: 4, minutes: 14 })),
    // Ансар возит близко (1 км, норма 7), едет 8 — медленнее
    ...Array.from({ length: 8 }, () => ({ courierId: 'near', km: 1, minutes: 8 })),
    // мало поездок — без места
    ...Array.from({ length: 3 }, () => ({ courierId: 'rare', km: 1, minutes: 3 })),
  ];
  const rows = rankSpeed(trips, norm, 8);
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
  ], () => 7, 1);
  assert.equal(rows.length, 0);
});

test('текст процента', () => {
  assert.equal(percentText(12), 'на 12% быстрее нормы');
  assert.equal(percentText(-5), 'на 5% медленнее нормы');
  assert.equal(percentText(0), 'точно по норме');
});
