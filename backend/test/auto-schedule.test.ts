import assert from 'node:assert/strict';
import test from 'node:test';
import { gapSpans, planDay, reliabilityScore } from '../src/couriers/auto-schedule';
import { autoConfirmText, softWarnText } from '../src/couriers/courier-schedule.service';

/** Автографик (Дом, 11.12.2026) */

const need = (spec: Record<number, number>) => Array.from({ length: 24 }, (_, h) => spec[h] ?? 0);
const range = (a: number, b: number, n: number) => Object.fromEntries(Array.from({ length: b - a }, (_, i) => [a + i, n]));

test('записался 10–22, а нужен с 12 — ставим 12–22', () => {
  const { decisions, gap } = planDay(need({ ...range(12, 22, 1) }), [], [
    { kind: 'ENTRY', id: 'e1', courierId: 'a', startHour: 10, endHour: 22, score: 0.9 },
  ]);
  assert.deepEqual(decisions.map((d) => [d.action, (d as any).startHour, (d as any).endHour]), [['CONFIRM', 12, 22]]);
  assert.ok(gap.every((g) => g === 0));
});

test('надёжный — первым; лишний — в запас; отклик без дыр ждёт', () => {
  const { decisions } = planDay(need(range(10, 22, 1)), [], [
    { kind: 'ENTRY', id: 'weak', courierId: 'w', startHour: 10, endHour: 22, score: 0.3 },
    { kind: 'ENTRY', id: 'good', courierId: 'g', startHour: 10, endHour: 22, score: 0.9 },
    { kind: 'RESPONSE', id: 'r', courierId: 'x', startHour: 12, endHour: 16, score: 0.8 },
  ]);
  const by = Object.fromEntries(decisions.map((d) => [d.c.id, d.action]));
  assert.deepEqual(by, { good: 'CONFIRM', weak: 'RESERVE', r: 'WAIT' });
});

test('уже в графике считаются; ставим только в дыру, не меньше двух часов', () => {
  const fixed = [{ courierId: 'core', startHour: 10, endHour: 22 }];
  const n = need({ ...range(10, 22, 1), 19: 2 });
  const { decisions, gap } = planDay(n, fixed, [
    { kind: 'RESPONSE', id: 'r', courierId: 'x', startHour: 14, endHour: 22, score: 0.7 },
  ]);
  assert.deepEqual([(decisions[0] as any).startHour, (decisions[0] as any).endHour], [19, 21]);
  assert.ok(gap.every((g) => g === 0));
});

test('дыры: от двух часов зовём, час без курьера терпим', () => {
  const gap = need({ 12: 1, 13: 1, 14: 2, 18: 1 });
  assert.deepEqual(gapSpans(gap), [{ startHour: 12, endHour: 15, needed: 2 }]);
});

test('надёжность: новичок посередине, не пришёл — сильно ниже', () => {
  const fresh = reliabilityScore({ worked: 0, noShows: 0, lateNo: 0 });
  const steady = reliabilityScore({ worked: 10, noShows: 0, lateNo: 0 });
  const flaky = reliabilityScore({ worked: 3, noShows: 1, lateNo: 1 });
  assert.ok(steady > fresh && fresh > flaky);
  assert.ok(flaky < 0.6);
});

test('тексты: «в остальные часы хватает», мягкое предупреждение без цифр', () => {
  assert.match(autoConfirmText('2026-12-12', { kind: 'ENTRY', startHour: 10, endHour: 22 }, 12, 22), /Вы записались на 10:00–22:00 — в остальные часы курьеров хватает/);
  assert.doesNotMatch(autoConfirmText('2026-12-12', { kind: 'ENTRY', startHour: 12, endHour: 22 }, 12, 22), /хватает/);
  assert.match(softWarnText('NO_SHOW', 0.9)!, /не вышли на смену/);
  assert.equal(softWarnText('LATE_NO', 0.8), null);
  assert.match(softWarnText('LATE_NO', 0.4)!, /отменяли выход накануне/);
  assert.doesNotMatch(softWarnText('NO_SHOW', 0.2)!, /\d/);
});

import { CourierScheduleService } from '../src/couriers/courier-schedule.service';

function world() {
  const date = '2099-01-02';
  const entries: any[] = [
    { id: 'e-good', courierId: 'good', date, startHour: 10, endHour: 22, status: 'SIGNED', courier: { isCore: false, telegramUserId: 'tg-good', fullName: 'Хороший Курьер', status: 'ACTIVE' } },
    { id: 'e-extra', courierId: 'extra', date, startHour: 12, endHour: 18, status: 'SIGNED', courier: { isCore: false, telegramUserId: 'tg-extra', fullName: 'Лишний Курьер', status: 'ACTIVE' } },
  ];
  const calls: any[] = [];
  const sent: any[] = [];
  const told: any[] = [];
  const notified: string[] = [];
  const st = (e: any, w: any) =>
    (w.status === undefined || (typeof w.status === 'string' ? e.status === w.status : w.status.in.includes(e.status))) &&
    (w.date === undefined || e.date === w.date) &&
    (w.courierId === undefined || e.courierId === w.courierId);
  const prisma: any = {
    tenant: { findUnique: async () => ({ settings: {}, slug: 'pb' }) },
    courier: {
      findMany: async () => ['good', 'extra', 'weak', 'fresh'].map((id) => ({ id, telegramUserId: `tg-${id}` })),
    },
    courierScheduleEntry: {
      findMany: async ({ where }: any) => entries.filter((e) => st(e, where)),
      update: async ({ where, data }: any) => Object.assign(entries.find((e) => e.id === where.id), data),
      upsert: async ({ where, update }: any) => {
        const e = entries.find((x) => x.courierId === where.courierId_date.courierId && x.date === where.courierId_date.date);
        return Object.assign(e, update);
      },
    },
    courierCall: {
      findMany: async () => calls.filter((c) => !c.closedAt).map((c) => ({ ...c, responses: [] })),
      create: async ({ data }: any) => (calls.push({ id: `call${calls.length}`, ...data }), calls[calls.length - 1]),
      updateMany: async () => ({ count: 0 }),
    },
    courierCallResponse: { findMany: async () => [] },
    cashier: { findMany: async () => [] },
  };
  const telegram: any = {
    call: async (_t: string, _m: string, p: any) => (sent.push(p), { error: null }),
    notify: async (_t: string, text: string) => notified.push(text),
  };
  const availability: any = { hoursOn: () => [['10:00', '22:00']] };
  const forecast: any = {
    forecast: async () => ({
      days: [{ date, hours: Array.from({ length: 24 }, (_, hour) => ({ hour, couriers: hour >= 12 && hour < 22 ? 2 : hour >= 10 && hour < 22 ? 1 : 0 })) }],
    }),
  };
  const assignment: any = { sendToCourier: async (_t: string, chat: string, text: string) => told.push({ chat, text }) };
  const svc = new CourierScheduleService(prisma, telegram, { register: () => undefined } as any, assignment, availability, forecast);
  (svc as any).reliability = async () => new Map([['good', 0.9], ['extra', 0.7], ['weak', 0.3], ['fresh', 0.67]]);
  return { svc, date, entries, calls, sent, told, notified };
}

test('автографик: надёжного — в график, второго — на дыру, первый вызов без подводящих, итог админам', async () => {
  const w = world();
  const now = new Date('2099-01-01T11:00:00Z');
  const r = await w.svc.autoDay('t', w.date, 'first', now);
  const good = w.entries.find((e) => e.id === 'e-good');
  const extra = w.entries.find((e) => e.id === 'e-extra');
  assert.deepEqual([good.status, good.startHour, good.endHour], ['CONFIRMED', 10, 22]);
  assert.deepEqual([extra.status, extra.startHour, extra.endHour], ['CONFIRMED', 12, 18]);
  // Дыра 18–22 — один вызов; «weak» в первой волне не зовём, записанных тоже
  assert.deepEqual(r!.spans, [{ startHour: 18, endHour: 22, needed: 1 }]);
  assert.equal(w.calls.length, 1);
  assert.deepEqual(w.sent.map((s) => s.chat_id), ['tg-fresh']);
  assert.match(w.sent[0].text, /Ответ придёт в течение 15 минут/);
  // Вторая попытка — зовём всех, включая подводящих
  await w.svc.autoDay('t', w.date, 'second', now);
  assert.deepEqual(w.sent.slice(1).map((s) => s.chat_id), ['tg-fresh', 'tg-weak']);
  // Итог в 20:00 — не собран
  await w.svc.autoDay('t', w.date, 'final', now);
  assert.match(w.notified[0], /собрать не получилось/);
  assert.match(w.notified[0], /18:00–22:00 — 1 кур\./);
});
