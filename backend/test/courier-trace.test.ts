import assert from 'node:assert/strict';
import test from 'node:test';
import { findVisit, handoffAt, tracePoints, TracePoint } from '../src/couriers/courier-trace';
import { traceDeliveredText, LIVE_REQUIRED_TEXT } from '../src/couriers/courier-app.service';

const HOME = { lat: 51.73, lng: 75.32 };
const T0 = new Date('2026-12-09T08:00:00Z');
// Сдвиг на север в метрах (1° широты ≈ 111,2 км)
const at = (sec: number, northM: number, acc: number | null = 5): TracePoint => ({
  at: new Date(T0.getTime() + sec * 1000),
  lat: HOME.lat + northM / 111_195,
  lng: HOME.lng,
  acc,
});
const NOW = new Date(T0.getTime() + 3600_000);

test('постоял у дома и уехал — визит с временем отъезда', () => {
  const pts = [at(0, 2000), at(60, 800), at(120, 140), at(130, 40), at(250, 30), at(260, 200), at(266, 400)];
  const v = findVisit(pts, HOME, NOW)!;
  assert.ok(v);
  assert.equal(v.arrivedAt.getTime(), pts[2].at.getTime());
  assert.equal(v.exitAt!.getTime(), pts[5].at.getTime());
  assert.equal(v.leftAt!.getTime(), pts[6].at.getTime());
  assert.equal(v.distanceM, 30);
  assert.equal(handoffAt(v, NOW).getTime(), pts[5].at.getTime());
});

test('проезд мимо дома — не визит', () => {
  // 20 км/ч сквозь точку адреса: точки каждые 4 с
  const pts: TracePoint[] = [];
  for (let s = 0; s <= 120; s += 4) pts.push(at(s, -330 + s * 5.5));
  assert.equal(findVisit(pts, HOME, NOW), null);
});

test('стоя Телеграм молчит — время тишины засчитывается', () => {
  const pts = [at(0, 900), at(30, 120), at(400, 60), at(404, 350)];
  const v = findVisit(pts, HOME, NOW)!;
  assert.equal(v.arrivedAt.getTime(), pts[1].at.getTime());
  assert.equal(v.leftAt!.getTime(), pts[3].at.getTime());
});

test('ещё у дома — визит без отъезда, «Доставлен» не ставим', () => {
  const pts = [at(0, 900), at(30, 50), at(40, 45)];
  const now = new Date(T0.getTime() + 200_000);
  const v = findVisit(pts, HOME, now)!;
  assert.equal(v.leftAt, null);
  assert.equal(v.exitAt, null);
  assert.equal(handoffAt(v, now).getTime(), now.getTime());
  // Только подъехал — ещё не визит
  assert.equal(findVisit(pts, HOME, new Date(T0.getTime() + 60_000)), null);
});

test('прыжки GPS у дома не обрывают визит, грубые точки не считаются', () => {
  const pts = [at(0, 900), at(10, 100), at(40, 220), at(60, 80), at(70, 5000, 900), at(150, 90), at(160, 400)];
  const v = findVisit(pts, HOME, NOW)!;
  assert.ok(v);
  assert.equal(v.arrivedAt.getTime(), pts[1].at.getTime());
  assert.equal(v.leftAt!.getTime(), pts[6].at.getTime());
});

test('точки из событий: без координат (вне смены) пропускаем', () => {
  const pts = tracePoints([
    { at: T0, meta: { lat: 1, lng: 2, acc: 5 } },
    { at: T0, meta: { live: 1, offShift: true } },
    { at: T0, meta: { lat: 3, lng: 4 } },
  ]);
  assert.deepEqual(pts.map((p) => [p.lat, p.acc]), [[1, 5], [3, null]]);
});

test('тексты: автозакрытие и требование трансляции', () => {
  const t = traceDeliveredText(1086, new Date('2026-12-09T08:19:00Z'), new Date('2026-12-09T08:21:00Z'));
  assert.match(t, /№1086 отмечен доставленным/);
  assert.match(t, /13:19–13:21/);
  assert.match(LIVE_REQUIRED_TEXT, /Пока не выключу/);
});
