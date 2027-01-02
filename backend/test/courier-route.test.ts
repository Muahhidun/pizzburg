import assert from 'node:assert/strict';
import test from 'node:test';
import { analyzeTrip, issueLines, TripInput } from '../src/couriers/courier-route';
import { CourierRouteService } from '../src/couriers/courier-route.service';
import { TracePoint } from '../src/couriers/courier-trace';

// На экваторе 0,009° ≈ 1 км: координаты прямо в километрах от раздачи
const T0 = new Date('2026-12-29T08:00:00Z');
const min = (m: number) => new Date(T0.getTime() + m * 60_000);
const pt = (x: number, y = 0) => ({ lat: y * 0.008993, lng: x * 0.008993 });
const VENUE = pt(0);

/** Ведёт курьера по точкам [минута, x км, y км], между ними — ровная езда каждые 10 с */
function drive(way: [number, number, number][]): TracePoint[] {
  const out: TracePoint[] = [];
  for (let i = 1; i < way.length; i++) {
    const [t0, x0, y0] = way[i - 1];
    const [t1, x1, y1] = way[i];
    // Стоит — Телеграм молчит
    if (x0 === x1 && y0 === y1) continue;
    const n = Math.max(1, Math.round((t1 - t0) * 6));
    for (let k = 0; k <= n; k++) out.push({ at: min(t0 + ((t1 - t0) * k) / n), acc: 5, ...pt(x0 + ((x1 - x0) * k) / n, y0 + ((y1 - y0) * k) / n) });
  }
  return out;
}
const trip = (points: TracePoint[], over: Partial<TripInput> = {}): TripInput => ({
  venue: VENUE, pickedUpAt: min(0), points, until: min(60),
  drops: [{ point: pt(2), seq: 1, deliveredAt: min(13) }], ...over,
});
const kinds = (t: TripInput) => analyzeTrip(t)!.issues.map((i) => i.kind);

test('обычная поездка: туда, у клиента, сразу обратно — без находок', () => {
  const r = analyzeTrip(trip(drive([[5, 0, 0], [10, 2, 0], [13, 2, 0], [19, 0, 0]])))!;
  assert.deepEqual(r.issues, []);
  assert.equal(r.back!.returned, true);
  assert.ok(Math.abs(r.out.km - 2) < 0.2);
});

test('крюк к клиенту и стоянка по дороге', () => {
  const r = analyzeTrip(trip(drive([[5, 0, 0], [9, 0, 3], [17, 0, 3], [24, 2, 0], [27, 2, 0], [32, 0, 0]]), {
    drops: [{ point: pt(2), seq: 1, deliveredAt: min(27) }],
  }))!;
  assert.deepEqual(r.issues.map((i) => i.kind), ['DETOUR', 'STOP']);
  assert.match(issueLines(r.issues, () => '13:09').join('\n'), /проехал 6,\d км, по прямой 2,0\nСтоял 8 мин по пути к клиенту, с 13:09/);
});

test('долгий возврат: крюк, стоянка, не вернулся', () => {
  assert.deepEqual(kinds(trip(drive([[5, 0, 0], [10, 2, 0], [13, 2, 0], [20, 5, 2], [29, 5, 2], [40, 0, 0]]))), ['BACK_LONG', 'BACK_DETOUR', 'BACK_STOP']);
  const r = analyzeTrip(trip(drive([[5, 0, 0], [10, 2, 0], [13, 2, 0], [16, 3, 0], [50, 3, 0]]), { until: min(58) }))!;
  assert.match(issueLines(r.issues, () => '')[0], /Не вернулся за 4\d мин, обычно 9/);
});

test('закрыл смену по дороге — возврата не ждём; клиент у ТРЦ — тоже', () => {
  const home = drive([[5, 0, 0], [10, 2, 0], [13, 2, 0], [20, 6, 0]]);
  assert.equal(analyzeTrip(trip(home, { skipBack: true }))!.back, null);
  assert.deepEqual(kinds(trip(home, { skipBack: true })), []);
});

test('связка: заехал сначала ко второму адресу', () => {
  const drops = [
    { point: pt(1), seq: 1, deliveredAt: min(23) },
    { point: pt(2), seq: 2, deliveredAt: min(24) },
  ];
  assert.deepEqual(kinds(trip(drive([[5, 0, 0], [10, 2, 0], [14, 2, 0], [17, 1, 0], [23, 1, 0], [28, 0, 0]]), { drops })), ['ORDER']);
  assert.deepEqual(
    kinds(trip(drive([[5, 0, 0], [8, 1, 0], [12, 1, 0], [15, 2, 0], [24, 2, 0], [30, 0, 0]]), { drops: [{ ...drops[0], deliveredAt: min(12) }, drops[1]] })),
    [],
  );
});

test('выключил трансляцию и уехал — «без геопозиции», а не стоянка', () => {
  const pts = [...drive([[5, 0, 0], [10, 2, 0], [13, 2, 0], [14, 1.8, 0]]), ...drive([[26, 0.6, 0.6], [28, 0, 0]])];
  assert.deepEqual(kinds(trip(pts)), ['GAP']);
});

test('без трансляции поездку не судим', () => {
  assert.equal(analyzeTrip(trip([])), null);
});

function world(points: TracePoint[], over: Record<string, unknown> = {}, settings: unknown = {}) {
  const sent: string[] = [];
  const marks: any[] = [];
  const task = {
    id: 'k', tenantId: 't', courierId: 'c', shiftId: 's', venueId: 'v', kind: 'DELIVERY', status: 'DELIVERED', flags: [],
    batchId: null, batchSeq: null, pickedUpAt: min(0), deliveredAt: min(13), external: null,
    order: { number: 2915, createdAt: min(-20), scheduledAt: null, address: { street: 'Мира', house: '5', ...pt(2) } },
    courier: { fullName: 'Иванов Пётр' }, shift: { endedAt: null }, venue: { address: '', ...VENUE },
    tenant: { slug: 'x', settings }, ...over,
  };
  const prisma: any = {
    deliveryTask: {
      findMany: async () => (marks.length ? [] : [task]),
      findFirst: async ({ where }: any) => (where.id ? task : null),
    },
    deliveryTaskEvent: {
      findFirst: async () => null,
      findMany: async ({ where }: any) =>
        points.filter((p) => p.at >= where.at.gte && p.at <= where.at.lte).map((p) => ({ at: p.at, meta: { lat: p.lat, lng: p.lng, acc: p.acc } })),
      createMany: async ({ data }: any) => marks.push(...data),
    },
  };
  const telegram: any = { notify: async (_t: string, text: string, topic: string, o: any) => sent.push(`${topic}:${o.silent}:${text}`) };
  const assignment: any = { pointOf: async (_s: string, a: any) => a, venuePoint: async (_s: string, v: any) => v };
  return { s: new CourierRouteService(prisma, telegram, assignment), sent, marks };
}
const longBack = drive([[5, 0, 0], [10, 2, 0], [13, 2, 0], [20, 5, 2], [29, 5, 2], [40, 0, 0]]);

test('сообщение: пока едет назад — ждём, вернулся — одно сообщение со ссылкой на карту', async () => {
  process.env.ADMIN_PUBLIC_URL = 'https://a';
  const w = world(longBack);
  assert.equal(await w.s.check(min(30)), 0);
  assert.equal(w.marks.length, 0);
  assert.equal(await w.s.check(min(41)), 1);
  assert.equal(await w.s.check(min(42)), 0);
  assert.equal(w.sent.length, 1);
  assert.match(w.sent[0], /^couriers:true:🧭 <b>Пётр И\. · №2915<\/b>\n• Возвращался 2\d мин, обычно 9/);
  assert.match(w.sent[0], /href="https:\/\/a\/couriers\/trip\?task=k"/);
  delete process.env.ADMIN_PUBLIC_URL;
});

test('обычная поездка — только отметка, правило выключено — ничего', async () => {
  const ok = world(drive([[5, 0, 0], [10, 2, 0], [13, 2, 0], [19, 0, 0]]));
  assert.equal(await ok.s.check(min(20)), 0);
  assert.equal(ok.marks.length, 1);
  assert.equal(ok.sent.length, 0);
  const off = world(longBack, {}, { couriers: { routeAlerts: false } });
  assert.equal(await off.s.check(min(41)), 0);
  assert.equal(off.marks.length, 0);
});

test('мелочь в группу не идёт: крюк в 3 км и 11 минут сверх обычного', async () => {
  const small = drive([[5, 0, 0], [10, 2, 0], [13, 2, 0], [22, 4, 2], [33, 0, 0]]);
  const r = analyzeTrip(trip(small))!;
  assert.deepEqual([r.issues.map((i) => i.kind), r.loud], [['BACK_LONG', 'BACK_DETOUR'], false]);
  const w = world(small);
  assert.equal(await w.s.check(min(40)), 0);
  assert.equal(w.marks.length, 1);
});

test('у дома нет точки на карте: километры не судим, время — да', () => {
  const far = drive([[5, 0, 0], [12, 6, 0], [20, 2, 0], [23, 2, 0], [28, 0, 0]]);
  const drops = [{ point: pt(2), seq: 1, deliveredAt: min(23) }];
  assert.equal(analyzeTrip(trip(far, { drops }))!.loud, true);
  assert.deepEqual([kinds(trip(far, { drops, approx: true })), analyzeTrip(trip(far, { drops, approx: true }))!.loud], [[], false]);
  const long = drive([[5, 0, 0], [10, 2, 0], [13, 2, 0], [16, 3, 0], [50, 3, 0], [52, 0, 0]]);
  assert.equal(analyzeTrip(trip(long, { approx: true }))!.loud, true);
});

test('список: находки и сколько всего поездок у курьера, связка — одна', async () => {
  const task = { pickedUpAt: min(0), courier: { fullName: 'Иванов Пётр' } };
  const issue = { kind: 'BACK_LONG', minutes: 40, usual: 9, returned: true };
  const ev = (taskId: string, numbers: string[], issues: unknown[]) => ({ taskId, at: min(1), meta: { numbers, issues }, task });
  const prisma: any = { deliveryTaskEvent: { findMany: async () => [ev('a', ['1', '2'], [issue]), ev('b', ['1', '2'], []), ev('c', ['3'], [])] } };
  const r = await new CourierRouteService(prisma, {} as any, {} as any).flagged('t', 7);
  assert.equal(r.rows.length, 1);
  assert.deepEqual(r.trips, { 'Пётр И.': 2 });
});

test('закрыл смену и уехал домой — не крюк', async () => {
  const w = world(drive([[5, 0, 0], [10, 2, 0], [13, 2, 0], [25, 8, 0]]), { shift: { endedAt: min(15) } });
  assert.equal(await w.s.check(min(26)), 0);
  assert.equal(w.marks.length, 1);
});

test('карта: линия туда и обратно, адрес, находки', async () => {
  const t = await world(longBack).s.trip('t', 'k', min(60));
  assert.equal(t.drops[0].address, 'Мира, 5');
  assert.equal(t.back!.returned, true);
  assert.ok(t.points.some((p) => p.back) && t.points.some((p) => !p.back));
  assert.equal(t.lines.length, 3);
});

test('по дорогам объезд — в группу не пишем; сбой дорог — судим по прямой', async () => {
  // 7 км туда и обратно к дому в 2 км по прямой
  const around = drive([[5, 0, 0], [9, 0, 2.5], [13, 2, 2.5], [17, 2, 0], [20, 2, 0], [24, 2, 2.5], [28, 0, 2.5], [32, 0, 0]]);
  const at = { deliveredAt: min(20) };
  const ok = world(around, at);
  ok.s.roads = () => ({ km: () => 7 });
  assert.deepEqual((await ok.s.trip('t', 'k', min(60))).lines, []);
  const broken = world(around, at);
  broken.s.roads = () => { throw new Error('файл испорчен'); };
  assert.match((await broken.s.trip('t', 'k', min(60))).lines.join(), /Крюк по пути к клиенту: проехал 7,\d км, по прямой 2,0/);
});
