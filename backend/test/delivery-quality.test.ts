import assert from 'node:assert/strict';
import test from 'node:test';
import { adminDelayMin } from '../src/couriers/courier-alerts.service';
import { COURIER_DEFAULTS } from '../src/couriers/courier-settings';
import { GradedOrder, gradeOf, gradeText, lateCause } from '../src/couriers/delivery-grade';
import { CourierRatingService } from '../src/couriers/courier-rating.service';
import { isSlow, slowCouriers, slowText, Trip } from '../src/couriers/slow-trips';
import { MissingCoordsReminderService, missingCoordsText } from '../src/admin/missing-coords-reminder.service';

const T0 = Date.UTC(2026, 11, 24, 6, 0);
const at = (m: number) => new Date(T0 + m * 60_000);
const order = (number: number, ready: number | null, picked: number | null, done: number): GradedOrder => ({
  number, createdAt: at(0), readyAt: ready === null ? null : at(ready), pickedUpAt: picked === null ? null : at(picked), deliveredAt: at(done),
});

test('оценка дня: границы шкалы', () => {
  assert.equal(gradeOf(50, 45, 0), 'отлично');
  assert.equal(gradeOf(50, 49, 1), 'хорошо', 'один заказ дольше 80 минут — уже не «отлично»');
  assert.equal(gradeOf(50, 40, 2), 'хорошо');
  assert.equal(gradeOf(50, 36, 4), 'удовлетворительно', '24.12.2026');
  assert.equal(gradeOf(50, 34, 0), 'плохо');
  assert.equal(gradeOf(50, 40, 6), 'плохо');
});

test('причина опоздания — этап, где потеряли больше всего', () => {
  assert.equal(lateCause(order(1, 14, 84, 99)), 'COURIER');
  assert.equal(lateCause(order(2, 61, 75, 93)), 'KITCHEN');
  assert.equal(lateCause(order(3, 20, 25, 70)), 'ROAD');
  assert.equal(lateCause(order(4, null, 25, 70)), null);
});

test('оценка в итоге дня: доля до часа, причины и самые долгие по номерам', () => {
  const text = gradeText([order(1, 14, 84, 99), order(2, 40, 48, 65), ...[3, 4, 5, 6, 7, 8, 9, 10].map((n) => order(n, 20, 25, 45))], 60);
  assert.match(text, /удовлетворительно|плохо|хорошо/);
  assert.match(text, /До 60 мин — 8 из 10 \(80%\), дольше — 2: ждали курьера 1, долго готовились 1/);
  assert.match(text, /Дольше 80 мин: №1 \(99 мин\)/);
  assert.equal(gradeText([], 60), '');
});

test('рамки руководства: один заказ — 35 мин, второй связки — 25 после первого, не готов — 40', () => {
  const cfg = COURIER_DEFAULTS;
  const t = (batchSeq: number | null, scheduledAt: Date | null = null) => ({ batchSeq, order: { scheduledAt } });
  assert.equal(cfg.alertOnWayMin + adminDelayMin('ON_WAY', t(null), cfg), 35);
  assert.equal(cfg.alertOnWaySecondMin + adminDelayMin('ON_WAY', t(2), cfg), 25);
  assert.equal(cfg.alertNotReadyMin + adminDelayMin('NOT_READY', t(null), cfg), 40);
  assert.equal(cfg.alertNotReadyPreorderMin - adminDelayMin('NOT_READY', t(null, at(60)), cfg), 10);
  assert.equal(adminDelayMin('ON_WAY', t(null), { ...cfg, adminOnWayMin: 5 }), 0, 'раньше кассиров не бывает');
});

test('часто возит долго: нужна закономерность, одна долгая поездка не в счёт', () => {
  assert.equal(isSlow({ minutes: 14, expected: 9 }), false, 'полтора раза, но всего 5 минут');
  assert.equal(isSlow({ minutes: 30, expected: 15 }), true);
  const trip = (courierId: string, kind: Trip['kind'], minutes: number): Trip => ({ courierId, kind, minutes, expected: 15 });
  const rows = slowCouriers([
    ...Array(5).fill(trip('a', 'ONE', 16)), ...Array(2).fill(trip('a', 'ONE', 35)), trip('a', 'PAIR', 35), trip('a', 'RETURN', 40),
    ...Array(9).fill(trip('b', 'ONE', 14)), trip('b', 'ONE', 60),
  ]);
  assert.equal(rows.length, 1);
  const text = slowText(rows, () => 'Айдос <К>');
  assert.match(text, /Айдос &lt;К&gt;<\/b> — 3 из 8 поездок/);
  assert.match(text, /по одному заказу 2 из 7, по два 1 из 1\), в среднем на 20 мин; долго возвращался 1 из 1/);
  assert.match(text, /не доказательство/);
  assert.match(slowText([], () => ''), /никто/);
});

test('недельный отчёт: ожидание клиента вычитаем, без проверки места — отдельной строкой', async () => {
  const now = new Date('2026-12-28T05:00:00Z');
  const day = (d: number, m: number) => new Date(Date.UTC(2026, 11, 21 + d, 6, m));
  const base = {
    kind: 'DELIVERY', courierId: 'c', shiftId: 's', venueId: 'v', batchId: null, pickupMethod: 'SCAN', handoffMethod: 'BUTTON',
    flags: [], external: null, order: { number: 1, address: { lat: 0, lng: 0.02 } }, venue: { address: '', lat: 0, lng: 0 },
  };
  // Три поездки по 45 минут; в четвёртой 35 из 45 минут ждал клиента
  const tasks = [0, 1, 2, 3].map((d) => ({ ...base, id: `t${d}`, pickedUpAt: day(d, 0), deliveredAt: day(d, 45) }));
  const noProof = { ...base, id: 'u', flags: ['UNVERIFIED_HANDOFF'], pickedUpAt: day(4, 0), deliveredAt: day(4, 50) };
  const service = new CourierRatingService(
    {
      tenant: { findUnique: async () => ({ slug: 'x', settings: {} }) },
      // Первый запрос — история для нормы
      deliveryTask: { findMany: async ({ where }: any) => (where.batchId === null ? [] : [...tasks, noProof]) },
      deliveryTaskEvent: { findMany: async () => [
        { type: 'CHECK_IN', taskId: null, shiftId: 's', at: new Date(day(0, 45).getTime() + 50 * 60_000) },
        { type: 'ARRIVED', taskId: 't3', shiftId: 's', at: day(3, 10) },
      ] },
      courier: { findMany: async () => [{ id: 'c', fullName: 'Аманов Асылбек' }] },
    } as never,
    { venuePoint: async (_s: string, v: any) => ({ lat: v.lat, lng: v.lng }), pointOf: async (_s: string, a: any) => a } as never,
    {} as never,
  );
  const text = await service.slowReport('t', -1, now);
  assert.match(text, /3 из 4 поездок намного дольше обычного/);
  assert.match(text, /долго возвращался 1 из 1/);
  assert.match(text, /без проверки места<\/b>\n• Асылбек А\. — 1/);
});

test('адреса без точки: одно сообщение во вторник в 12:00 по местному времени', async () => {
  const sent: string[] = [];
  const list = { missingOrders: 14, items: Array.from({ length: 12 }, (_, i) => ({ street: `Улица <${i}>`, house: '5', orders: 2 })) };
  const svc = (l: any) => new MissingCoordsReminderService(
    { tenantClock: async () => ({ id: 't', timezone: 'Asia/Almaty' }), missingCoords: async () => l } as never,
    { notify: async (_t: string, text: string) => sent.push(text) } as never,
  );
  assert.equal(await svc(list).tick(new Date('2026-12-29T06:00:00Z')), false, '11:00');
  assert.equal(await svc(list).tick(new Date('2026-12-28T07:00:00Z')), false, 'понедельник');
  assert.equal(await svc({ missingOrders: 0, items: [] }).tick(new Date('2026-12-29T07:00:00Z')), false, 'нечего расставлять');
  assert.equal(await svc(list).tick(new Date('2026-12-29T07:00:00Z')), true);
  assert.match(sent[0], /без точки на карте: 12/);
  assert.match(sent[0], /Улица &lt;0&gt;, 5 — заказов 2/);
  assert.match(sent[0], /…и ещё 2/);
  assert.match(missingCoordsText(list, 'https://a')!, /href="https:\/\/a\/addresses"/);
});
