import assert from 'node:assert/strict';
import test from 'node:test';
import { CourierScheduleService, lateAskText, soonText } from '../src/couriers/courier-schedule.service';

/** Опоздал — «вы едете?»; весь день не было — тогда «не вышел» (Дом, 12.12.2026) */

function world() {
  const entries: any[] = [
    { id: 'e1', tenantId: 't', courierId: 'c1', date: '2026-12-12', startHour: 10, endHour: 14, status: 'CONFIRMED', dayAnswer: null,
      courier: { fullName: 'Курьер Тест', phone: null, telegramUserId: 'tg1' } },
  ];
  const events: any[] = [];
  const sent: any[] = [];
  const notified: string[] = [];
  const warned: any[] = [];
  const onShift = { value: false };
  const prisma: any = {
    tenant: { findUnique: async () => ({ settings: {}, slug: 'pb' }) },
    courierScheduleEntry: { findMany: async ({ distinct }: any) => (distinct ? [{ tenantId: 't' }] : entries) },
    courierShift: { findMany: async () => [], findFirst: async () => (onShift.value ? { id: 's1' } : null) },
    deliveryTaskEvent: {
      findFirst: async ({ where }: any) => events.find((e) => e.type === where.type && e.courierId === where.courierId) ?? null,
      create: async ({ data }: any) => events.push(data),
    },
  };
  const telegram: any = {
    call: async (_t: string, _m: string, p: any) => (sent.push(p), { error: null }),
    notify: async (_t: string, text: string) => notified.push(text),
  };
  const svc = new CourierScheduleService(prisma, telegram, { register: () => undefined } as any, {} as any, {} as any, {} as any);
  (svc as any).softWarn = async (...a: any[]) => (warned.push(a), true);
  return { svc, events, sent, notified, warned, onShift };
}

test('через полчаса — админам и курьеру «вы едете?», без предупреждения о надёжности', async () => {
  const w = world();
  await w.svc.noShows(new Date('2026-12-12T05:31:00Z')); // 10:31 по Экибастузу
  assert.match(w.notified[0], /ещё не на смене/);
  assert.equal(w.sent[0].chat_id, 'tg1');
  assert.equal(w.sent[0].text, lateAskText(10, 14));
  assert.deepEqual(w.sent[0].reply_markup.inline_keyboard.map((r: any) => r[0].callback_data), ['sl:y:e1', 'sl:n:e1']);
  assert.equal(w.warned.length, 0);
  // Повторно не пишем
  await w.svc.noShows(new Date('2026-12-12T05:36:00Z'));
  assert.equal(w.sent.length, 1);
});

test('часы кончились, а курьера не было — мягкое сообщение один раз', async () => {
  const w = world();
  await w.svc.noShows(new Date('2026-12-12T09:01:00Z')); // 14:01
  await w.svc.noShows(new Date('2026-12-12T09:06:00Z'));
  assert.equal(w.warned.length, 1);
  assert.equal(w.warned[0][2], 'NO_SHOW');
});

test('за полчаса до часов — «через полчаса смена» один раз; уже на смене — не пишем', async () => {
  const w = world();
  await w.svc.shiftSoon(new Date('2026-12-12T04:25:00Z')); // 9:25 — рано
  assert.equal(w.sent.length, 0);
  await w.svc.shiftSoon(new Date('2026-12-12T04:31:00Z')); // 9:31
  assert.equal(w.sent[0].text, soonText(10, 14));
  assert.deepEqual(w.sent[0].reply_markup.inline_keyboard.map((r: any) => r[0].callback_data), ['ss:y:e1', 'ss:n:e1']);
  await w.svc.shiftSoon(new Date('2026-12-12T04:36:00Z'));
  assert.equal(w.sent.length, 1);
  const v = world();
  v.onShift.value = true;
  await v.svc.shiftSoon(new Date('2026-12-12T04:31:00Z'));
  assert.equal(v.sent.length, 0);
});
