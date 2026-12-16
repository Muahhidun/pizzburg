import assert from 'node:assert/strict';
import test from 'node:test';
import { ACTIVITY_DEFAULTS, afterAsking, askText, isBlocked, shouldAsk } from '../src/couriers/courier-activity.service';
import { stillOnHand } from '../src/couriers/courier-cash.service';

/** «Вы ещё работаете?», пауза и кнопка «Картой» при минусе (Дом, 13.12.2026) */

const now = new Date('2026-12-13T07:00:00Z');
const daysAgo = (d: number) => new Date(now.getTime() - d * 86_400_000);
const base = {
  id: 'c',
  approvedAt: daysAgo(60),
  createdAt: daysAgo(60),
  lastShiftAt: daysAgo(10),
  pausedUntil: null,
  activityAskedAt: null,
  hasPlans: false,
};

test('спрашиваем, кто не выходил неделю: до трёх раз через 3 дня (Дом, 16.12.2026)', () => {
  assert.equal(shouldAsk(base, ACTIVITY_DEFAULTS, now), true);
  assert.equal(shouldAsk({ ...base, lastShiftAt: daysAgo(3) }, ACTIVITY_DEFAULTS, now), false);
  // Второй и третий вопрос — через 3 дня, если не ответил или ответил «езжу»
  assert.equal(shouldAsk({ ...base, activityRound: 1, activityAskedAt: daysAgo(2) }, ACTIVITY_DEFAULTS, now), false);
  assert.equal(shouldAsk({ ...base, activityRound: 1, activityAskedAt: daysAgo(3) }, ACTIVITY_DEFAULTS, now), true);
  assert.equal(shouldAsk({ ...base, activityRound: 2, activityAskedAt: daysAgo(4), activityAnswer: 'YES' }, ACTIVITY_DEFAULTS, now), true);
  // После третьего — больше не спрашиваем, дальше архив
  assert.equal(shouldAsk({ ...base, activityRound: 3, activityAskedAt: daysAgo(10) }, ACTIVITY_DEFAULTS, now), false);
  // «Оставить» от админа — месяц тишины
  assert.equal(shouldAsk({ ...base, activityAnswer: 'KEEP', activityAnsweredAt: daysAgo(5) }, ACTIVITY_DEFAULTS, now), false);
});

test('после вопросов: вышел на смену — с нуля; три вопроса и 3 дня без смены — архив', () => {
  const asked = { ...base, activityRound: 3, activityAskedAt: daysAgo(3) };
  assert.equal(afterAsking(asked, ACTIVITY_DEFAULTS, now), 'ARCHIVE');
  assert.equal(afterAsking({ ...asked, activityAnswer: 'YES' }, ACTIVITY_DEFAULTS, now), 'ARCHIVE');
  assert.equal(afterAsking({ ...asked, activityAskedAt: daysAgo(2) }, ACTIVITY_DEFAULTS, now), null);
  assert.equal(afterAsking({ ...asked, lastShiftAt: daysAgo(1) }, ACTIVITY_DEFAULTS, now), 'RESET');
  assert.equal(afterAsking({ ...base, activityRound: 1, activityAskedAt: daysAgo(5) }, ACTIVITY_DEFAULTS, now), null);
  assert.equal(afterAsking(base, ACTIVITY_DEFAULTS, now), null);
  assert.match(askText(3, 3, 'PizzBurg'), /Последний раз/);
  assert.match(askText(2, 3, ''), /Напоминаем/);
});

test('не спрашиваем записанных, на паузе и неделю после паузы; новичка — с одобрения', () => {
  assert.equal(shouldAsk({ ...base, hasPlans: true }, ACTIVITY_DEFAULTS, now), false);
  assert.equal(shouldAsk({ ...base, pausedUntil: daysAgo(-5) }, ACTIVITY_DEFAULTS, now), false);
  assert.equal(shouldAsk({ ...base, pausedUntil: daysAgo(3) }, ACTIVITY_DEFAULTS, now), false);
  assert.equal(shouldAsk({ ...base, pausedUntil: daysAgo(8) }, ACTIVITY_DEFAULTS, now), true);
  assert.equal(shouldAsk({ ...base, lastShiftAt: null, approvedAt: daysAgo(2) }, ACTIVITY_DEFAULTS, now), false);
  assert.equal(shouldAsk({ ...base, lastShiftAt: null, approvedAt: daysAgo(9) }, ACTIVITY_DEFAULTS, now), true);
});

test('заблокированный бот — видно по ошибке Telegram', () => {
  assert.equal(isBlocked('Forbidden: bot was blocked by the user'), true);
  assert.equal(isBlocked('Bad Request: chat not found'), true);
  assert.equal(isBlocked('Forbidden: user is deactivated'), true);
  assert.equal(isBlocked('Too Many Requests: retry after 3'), false);
  assert.equal(isBlocked(null), false);
});

test('счёт в минусе: заказы после сдачи всё равно с кнопкой «Картой»', () => {
  const o = (taskId: string, amount: number, fresh: boolean, status?: string) => ({
    taskId,
    number: taskId,
    amount,
    fresh,
    paidOtherwise: status ? { status, paidBy: 'CARD' } : null,
  });
  // −8 550 до смены, сегодня два наличных заказа 4 000 и 3 000: счёт −1 550
  const list = [o('new', 4000, true), o('mid', 3000, true), o('old', 2500, false)];
  assert.deepEqual(stillOnHand(list, -1550).map((x) => x.taskId), ['new', 'mid']);
  // Положительный счёт: старые — по остатку после свежих
  assert.deepEqual(stillOnHand(list, 9500).map((x) => x.taskId), ['new', 'mid', 'old']);
  assert.deepEqual(stillOnHand(list, 8000).map((x) => x.taskId), ['new', 'mid']);
  // Подтверждённый «картой» — не показываем, ждущий — показываем
  assert.deepEqual(stillOnHand([o('a', 4000, true, 'CONFIRMED'), o('b', 3000, true, 'PENDING')], -4000).map((x) => x.taskId), ['b']);
});

test('пауза самим курьером: на смене нельзя, иначе — пауза и строка админам', async () => {
  const { CourierActivityService } = await import('../src/couriers/courier-activity.service');
  const notes: string[] = [];
  const paused: any[] = [];
  let open = 1;
  const prisma: any = {
    courierShift: { count: async () => open },
    tenant: { findUnique: async () => ({ settings: { timezone: 'Asia/Almaty' }, name: 'PizzBurg' }) },
    courier: { update: async () => ({}) },
  };
  const telegram: any = { notify: async (_t: string, text: string) => notes.push(text) };
  const roster: any = { pause: async (...a: any[]) => (paused.push(a), { ok: true, pausedUntil: 'x', isCore: false }) };
  const svc = new CourierActivityService(prisma, telegram, { register: () => undefined } as any, roster, {} as any);
  const courier: any = { id: 'c1', fullName: 'Аллаберген Ж.' };
  await assert.rejects(svc.selfPause('t', courier, 30, now), /закончите смену/);
  open = 0;
  await svc.selfPause('t', courier, 30, now);
  assert.equal(paused[0][2], '2027-01-11');
  assert.match(notes[0], /поставил себя на паузу по 11\.01 включительно/);
  await svc.selfPause('t', courier, null, now);
  assert.equal(paused[1][2], null);
  assert.match(notes[1], /снял паузу/);
});
