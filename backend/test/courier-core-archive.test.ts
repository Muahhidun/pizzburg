import assert from 'node:assert/strict';
import test from 'node:test';
import { CourierScheduleService } from '../src/couriers/courier-schedule.service';
import { CourierActivityService } from '../src/couriers/courier-activity.service';

/** Основной пропускает смены и архив без админов (Дом, 16.12.2026) */

const now = new Date('2026-12-16T17:00:00Z');
const daysAgo = (d: number) => new Date(now.getTime() - d * 86_400_000);

function scheduleWorld(missed: Date[], told = false, isCore = true) {
  const sent: any[] = [];
  const created: any[] = [];
  const prisma: any = {
    tenant: { findUnique: async () => ({ settings: { timezone: 'Asia/Almaty' }, slug: 'p' }) },
    courier: { findFirst: async () => (isCore ? { id: 'm', fullName: 'Әділхан Марлен', phone: '+7700' } : null) },
    deliveryTaskEvent: {
      findMany: async () => missed.map((at) => ({ at })),
      findFirst: async () => (told ? { id: 'x' } : null),
      create: async (a: any) => created.push(a),
    },
    courierShift: { findFirst: async () => ({ startedAt: daysAgo(2) }) },
  };
  const telegram: any = {
    adminChatId: async () => '-100',
    call: async (_t: string, _m: string, p: any) => (sent.push(p), { error: null }),
  };
  const svc = new CourierScheduleService(prisma, telegram, { register: () => undefined } as any, {} as any, {} as any, {} as any);
  return { svc, sent, created };
}

test('основной не вышел 2 раза за 14 дней — в группу с кнопками, раз в неделю', async () => {
  const w = scheduleWorld([daysAgo(1), daysAgo(0)]);
  assert.equal(await w.svc.coreMissedAlert('t', 'm', now), true);
  assert.match(w.sent[0].text, /отмечен основным, но пропустил смены по графику: 2 за 14 дней \(15\.12, 16\.12\)/);
  const buttons = w.sent[0].reply_markup.inline_keyboard.flat().map((b: any) => b.callback_data);
  assert.deepEqual(buttons, ['act:arc:m', 'act:unc:m', 'act:keep:m']);
  assert.equal(await scheduleWorld([daysAgo(1)]).svc.coreMissedAlert('t', 'm', now), false, 'один пропуск — рано');
  assert.equal(await scheduleWorld([daysAgo(1), daysAgo(0)], true).svc.coreMissedAlert('t', 'm', now), false, 'на неделе уже писали');
  assert.equal(await scheduleWorld([daysAgo(1), daysAgo(0)], false, false).svc.coreMissedAlert('t', 'm', now), false, 'не основной');
});

function activityWorld(removeFails = false) {
  const sent: any[] = [];
  const removed: string[] = [];
  const updates: any[] = [];
  const courier = { id: 'c1', fullName: 'Кавун Алёна', telegramUserId: '55', status: 'ACTIVE', isCore: false };
  const prisma: any = {
    tenant: { findUnique: async () => ({ settings: { timezone: 'Asia/Almaty' }, name: 'PizzBurg' }) },
    courier: {
      findFirst: async () => courier,
      update: async (a: any) => (updates.push(a.data), courier),
    },
    courierShift: { findFirst: async () => null },
  };
  const telegram: any = {
    adminChatId: async () => '-100',
    call: async (_t: string, m: string, p: any) => (sent.push({ m, ...p }), { error: null }),
  };
  const roster: any = {
    remove: async (_t: string, id: string) => {
      if (removeFails) throw new Error('У курьера наличные — сначала примите их');
      removed.push(id);
      courier.status = 'DISABLED';
    },
  };
  const svc = new CourierActivityService(prisma, telegram, { register: () => undefined } as any, roster, {} as any);
  return { svc, sent, removed, updates };
}

test('«Больше не езжу» — сразу в архив, в группу строка с «Вернуть»', async () => {
  const w = activityWorld();
  const cb: any = { id: 'q', from: { id: 55 }, data: 'act:n', message: { chat: { id: 55 }, message_id: 1 } };
  await w.svc.onCourierButton('t', cb, 'act:n', now);
  assert.deepEqual(w.removed, ['c1']);
  const group = w.sent.find((s) => s.chat_id === '-100');
  assert.match(group.text, /в архиве: сам ответил, что больше не ездит/);
  assert.equal(group.reply_markup.inline_keyboard[0][0].callback_data, 'act:ret:c1');
});

test('в архив не вышло (наличные) — спрашиваем админов, как раньше', async () => {
  const w = activityWorld(true);
  assert.equal(await w.svc.archive('t', 'c1', 'три раза спросили', true), false);
  const group = w.sent.find((s) => s.chat_id === '-100');
  assert.match(group.text, /Сам в архив не убрал: У курьера наличные/);
  assert.equal(group.reply_markup.inline_keyboard[0][0].callback_data, 'act:arc:c1');
});
