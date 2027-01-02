import assert from 'node:assert/strict';
import test from 'node:test';
import { analyzeTrip, issueLines, TripInput } from '../src/couriers/courier-route';
import { TracePoint } from '../src/couriers/courier-trace';
import { RoadGraph, roadsNear } from '../src/couriers/road-graph';

const T0 = new Date('2027-01-02T11:00:00Z');
const min = (m: number) => new Date(T0.getTime() + m * 60_000);
// 0,009° ≈ 1 км на экваторе: [x, y] в километрах
const pt = (x: number, y = 0) => ({ lat: y * 0.008993, lng: x * 0.008993 });
const way = (weight: number, ...p: [number, number][]) => [weight, ...p.flatMap(([x, y]) => [Math.round(pt(x, y).lat * 1e6), Math.round(pt(x, y).lng * 1e6)])];
const near = (a: number | null, b: number, eps = 0.1) => assert.ok(a != null && Math.abs(a - b) < eps, `${a} ≠ ${b}`);

// Между (0,0) и (0,1) железная дорога: только в объезд через x = 3
const city = new RoadGraph({
  center: pt(0), radiusKm: 15, updatedAt: '',
  ways: [way(1, [0, 0], [3, 0]), way(1, [3, 0], [3, 1]), way(1, [3, 1], [0, 1]), way(1, [8, 8], [8.5, 8])],
});

test('дороги: объезд, а не прямая; оторванный двор и поле — null', () => {
  near(city.km(pt(0), pt(0, 1)), 7);
  near(city.km(pt(1), pt(2)), 1);
  assert.equal(city.km(pt(0), pt(8, 8)), null);
  assert.equal(city.km(pt(0), pt(0, 5)), null);
});

test('через грунтовку не срезаем, если есть нормальная дорога', () => {
  const g = new RoadGraph({
    center: pt(0), radiusKm: 15, updatedAt: '',
    ways: [way(1, [0, 0], [1, 1]), way(1, [1, 1], [2, 0]), way(3, [0, 0], [2, 0])],
  });
  near(g.km(pt(0), pt(2)), 2.83);
});

/** Едет по точкам [минута, x, y], точка каждые 10 с */
function drive(w: [number, number, number][]): TracePoint[] {
  const out: TracePoint[] = [];
  for (let i = 1; i < w.length; i++) {
    const [t0, x0, y0] = w[i - 1];
    const [t1, x1, y1] = w[i];
    if (x0 === x1 && y0 === y1) continue;
    const n = Math.round((t1 - t0) * 6);
    for (let k = 0; k <= n; k++) out.push({ at: min(t0 + ((t1 - t0) * k) / n), acc: 5, ...pt(x0 + ((x1 - x0) * k) / n, y0 + ((y1 - y0) * k) / n) });
  }
  return out;
}
const trip = (points: TracePoint[], deliveredAt: number, road?: TripInput['road']): TripInput => ({
  venue: pt(0), pickedUpAt: min(0), until: min(90), points, drops: [{ point: pt(0, 1), seq: 1, deliveredAt: min(deliveredAt) }], road,
});

test('№3238: честный объезд — не крюк, по прямой был крюком', () => {
  const pts = drive([[2, 0, 0], [8, 3, 0], [10, 3, 1], [16, 0, 1], [19, 0, 1], [25, 3, 1], [27, 3, 0], [33, 0, 0]]);
  const road = { outKm: city.km(pt(0), pt(0, 1)), backKm: city.km(pt(0, 1), pt(0)) };
  assert.ok(analyzeTrip(trip(pts, 19))!.issues.some((i) => i.kind === 'DETOUR'));
  const r = analyzeTrip(trip(pts, 19, road))!;
  assert.deepEqual([r.issues, r.loud], [[], false]);
});

test('№3234: уехал в другую сторону — крюк остаётся, в тексте обычный путь', () => {
  const pts = drive([[2, 0, 0], [10, -4, 0], [18, 0, 0], [20, 0, 1], [23, 0, 1], [25, 0, 0]]);
  const r = analyzeTrip(trip(pts, 23, { outKm: 1.4, backKm: 1.4 }))!;
  assert.equal(r.loud, true);
  assert.match(issueLines(r.issues, () => '')[0], /^Крюк по пути к клиенту: проехал 9,\d км, обычно 1,4$/);
});

test('дальняя поездка: 5 лишних км — крюк, хотя это не «в 1,8 раза»', () => {
  const pts = drive([[2, 0, 0], [20, 6, 0], [38, 0, 1], [41, 0, 1]]);
  const detour = (outKm: number) => analyzeTrip(trip(pts, 41, { outKm, backKm: 1 }))!.issues.some((i) => i.kind === 'DETOUR');
  assert.equal(detour(7), true);
  assert.equal(detour(9), false);
});

test('файл Экибастуза: 207 квартал за железной дорогой; чужой город — null', () => {
  const venue = { lat: 51.73, lng: 75.3235 };
  const g = roadsNear(venue)!;
  near(g.km(venue, { lat: 51.7554, lng: 75.3058 }), 7.4, 0.5);
  assert.equal(roadsNear({ lat: 43.24, lng: 76.9 }), null);
});
