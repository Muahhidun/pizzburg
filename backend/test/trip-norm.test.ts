import assert from 'node:assert/strict';
import test from 'node:test';
import { CourierAlertsService, taskAlert } from '../src/couriers/courier-alerts.service';
import { COURIER_DEFAULTS } from '../src/couriers/courier-settings';
import { alertAfterMin, approaching, askAfterMin, buildTripNorm, secondLegMin } from '../src/couriers/trip-norm';

const NOW = new Date('2026-12-29T13:00:00Z');
const ago = (m: number) => new Date(NOW.getTime() - m * 60_000);
const trips = (n: number, km: number, minutes: number) => Array.from({ length: n }, () => ({ km, minutes }));

test('обычное время: мало поездок — формула, без точки — середина города', () => {
  const norm = buildTripNorm(trips(19, 1.5, 40));
  assert.equal(norm(1.5), 15);
  assert.equal(norm(null), 15);
  assert.equal(norm(2.5), 18);
});

test('обычное время — медиана: несколько очень долгих поездок его не двигают', () => {
  const norm = buildTripNorm([...trips(20, 1.5, 16), ...trips(5, 1.5, 80)]);
  assert.equal(norm(1.5), 16);
});

test('задержки не становятся нормой: дальше 25% от формулы время не уходит', () => {
  assert.equal(buildTripNorm(trips(50, 1.5, 40))(1.5), 15 * 1.25);
  assert.equal(buildTripNorm(trips(50, 1.5, 5))(1.5), 15 * 0.75);
});

test('пороги: вопрос — на 30% и от 5 минут дольше, тревога — в полтора раза и от 8', () => {
  assert.deepEqual([12, 15, 18, 25.5].map(askAfterMin), [17, 20, 24, 34]);
  assert.deepEqual([12, 15, 18, 25.5].map(alertAfterMin), [20, 23, 27, 39]);
  assert.equal(secondLegMin(2, COURIER_DEFAULTS), 12);
});

test('тревога кассирам считается от того же обычного времени', () => {
  const t = (m: number) => ({
    kind: 'DELIVERY' as const, status: 'PICKED_UP' as const, createdAt: ago(60), pickedUpAt: ago(m), expectedMin: 18,
    order: { createdAt: ago(60), scheduledAt: null },
  });
  const ctx = { waitingCouriers: 0, firstWaitingSince: null };
  assert.equal(taskAlert(t(26), ctx, COURIER_DEFAULTS, NOW), null);
  assert.equal(taskAlert(t(27), ctx, COURIER_DEFAULTS, NOW), 'ON_WAY');
});

const target = { lat: 0, lng: 0.03 }; // 0,01° ≈ 1,1 км
const at = (min: number, lng: number) => ({ at: ago(min), lat: 0, lng });

test('едет к клиенту: приблизился за 3 минуты; стоит, уезжает или молчит — нет', () => {
  assert.equal(approaching([at(2.5, 0.01), at(0.2, 0.02)], target, NOW), true);
  assert.equal(approaching([at(2.5, 0.01), at(0.2, 0.0101)], target, NOW), false);
  assert.equal(approaching([at(2.5, 0.02), at(0.2, 0.01)], target, NOW), false);
  assert.equal(approaching([at(2.9, 0.01), at(2, 0.02)], target, NOW), false);
  assert.equal(approaching([], target, NOW), false);
});

function service(pickedUp: number, points: ReturnType<typeof at>[]) {
  const sent: string[] = [];
  const asked: string[] = [];
  const raw = {
    id: 'k', tenantId: 't', courierId: 'c', venueId: 'v', kind: 'DELIVERY', status: 'PICKED_UP', createdAt: ago(60),
    pickedUpAt: ago(pickedUp), batchId: null, batchSeq: null,
    order: { number: 7, createdAt: ago(60), scheduledAt: null, address: target },
    courier: { fullName: 'А Б', telegramUserId: '5' },
    tenant: { slug: 'x', settings: {} },
    venue: { address: '', lat: 0, lng: 0 },
  };
  const prisma: any = {
    deliveryTask: { findMany: async () => [raw] },
    deliveryTaskEvent: {
      findMany: async ({ where }: any) =>
        where.type === 'LIVE_LOCATION' ? points.map((p) => ({ at: p.at, meta: { lat: p.lat, lng: p.lng } })) : [],
      create: async ({ data }: any) => asked.push(data.type),
    },
  };
  const assignment: any = {
    pointOf: async (_s: string, a: any) => a,
    venuePoint: async (_s: string, v: any) => v,
    sendToCourier: async (_t: string, _c: string, text: string) => sent.push(text),
  };
  // Обычно 18 минут: вопрос с 24-й, тревога с 27-й
  const ratings: any = { tripNorm: async () => () => 18 };
  return { s: new CourierAlertsService(prisma, {} as any, assignment, ratings), sent, asked };
}

test('вопрос: до порога молчим, едет к клиенту — откладываем, после порога тревоги — спрашиваем всё равно', async () => {
  const driving = [at(2.5, 0.01), at(0.2, 0.02)];
  assert.equal(await service(20, []).s.askCouriers(NOW), 0);
  const quiet = service(25, driving);
  assert.equal(await quiet.s.askCouriers(NOW), 0);
  assert.deepEqual(quiet.asked, []);
  assert.equal(await service(25, []).s.askCouriers(NOW), 1);
  const late = service(28, driving);
  assert.equal(await late.s.askCouriers(NOW), 1);
  assert.deepEqual(late.asked, ['ASK_WHERE']);
});
