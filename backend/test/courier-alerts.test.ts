import assert from 'node:assert/strict';
import test from 'node:test';
import { alertOutcome, alertText, CourierAlertsService, orderClockStart, taskAlert } from '../src/couriers/courier-alerts.service';
import { telNumber } from '../src/couriers/task-order';
import { COURIER_DEFAULTS } from '../src/couriers/courier-settings';

const NOW = new Date('2026-11-23T13:00:00Z');
const ago = (min: number) => new Date(NOW.getTime() - min * 60_000);
const task = (over: Partial<Parameters<typeof taskAlert>[0]> = {}) => ({
  kind: 'DELIVERY' as const,
  status: 'NEW' as const,
  createdAt: ago(10),
  pickedUpAt: null,
  order: { createdAt: ago(10), scheduledAt: null },
  ...over,
});
const none = { waitingCouriers: 0, firstWaitingSince: null };

test('готов 15 минут и курьеров в очереди нет — «нет курьера»', () => {
  const t = task({ status: 'READY', readyAt: ago(15), order: { createdAt: ago(41), scheduledAt: null } });
  assert.equal(taskAlert(t, none, COURIER_DEFAULTS, NOW), 'NO_COURIER');
  assert.equal(taskAlert(t, { waitingCouriers: 1, firstWaitingSince: ago(1) }, COURIER_DEFAULTS, NOW), null);
  // Готов 14 минут — ещё рано, хоть заказу и 40
  assert.equal(taskAlert({ ...t, readyAt: ago(14) }, none, COURIER_DEFAULTS, NOW), null);
  assert.match(
    alertText('NO_COURIER', { ...t, order: { ...t.order, number: 1838 } }, NOW),
    /№1838 готов уже 15 мин, а свободных курьеров нет/,
  );
});

test('заказ ещё готовится — «нет курьера» не бывает, сколько бы ему ни было (№1838, 18.12)', () => {
  const t = task({ status: 'NEW', createdAt: ago(37), order: { createdAt: ago(37), scheduledAt: null } });
  assert.equal(taskAlert(t, none, COURIER_DEFAULTS, NOW), null);
  assert.equal(taskAlert({ ...t, createdAt: ago(90), order: { createdAt: ago(90), scheduledAt: null } }, none, COURIER_DEFAULTS, NOW), null);
});

test('курьер ждёт 25 минут, а заказ в «Новом» — «курьер ждёт»; отсчёт от позднего', () => {
  const t = task({ createdAt: ago(60), order: { createdAt: ago(60), scheduledAt: null } });
  assert.equal(taskAlert(t, { waitingCouriers: 1, firstWaitingSince: ago(26) }, COURIER_DEFAULTS, NOW), 'NOT_READY');
  // Курьер пришёл 5 минут назад — ещё рано, хоть заказу и час
  assert.equal(taskAlert(t, { waitingCouriers: 1, firstWaitingSince: ago(5) }, COURIER_DEFAULTS, NOW), null);
});

test('новый заказу 2 минуты, курьер только пришёл — тревоги нет', () => {
  const t = task({ createdAt: ago(2), order: { createdAt: ago(2), scheduledAt: null } });
  assert.equal(taskAlert(t, { waitingCouriers: 1, firstWaitingSince: ago(1) }, COURIER_DEFAULTS, NOW), null);
});

test('предзаказ: тревога только за 20 минут до времени клиента (№482, 30.11)', () => {
  const at = (min: number) => new Date(NOW.getTime() + min * 60_000);
  // Предзаказ к 12:30 на раздаче с 11:30, курьер ждёт давно
  const pre = (toClient: number) =>
    task({ createdAt: ago(90), order: { createdAt: ago(180), scheduledAt: at(toClient) } });
  const waiting = { waitingCouriers: 1, firstWaitingSince: ago(40) };
  assert.equal(taskAlert(pre(30), waiting, COURIER_DEFAULTS, NOW), null);
  assert.equal(taskAlert(pre(21), waiting, COURIER_DEFAULTS, NOW), null);
  assert.equal(taskAlert(pre(20), waiting, COURIER_DEFAULTS, NOW), 'NOT_READY');
  assert.equal(taskAlert(pre(5), waiting, COURIER_DEFAULTS, NOW), 'NOT_READY');
  // Курьеров нет, а заказ ещё готовится — тревоги нет
  assert.equal(taskAlert(pre(5), none, COURIER_DEFAULTS, NOW), null);
});

test('«курьер ждёт» называет курьера', () => {
  const t = { ...task(), order: { number: 2568, createdAt: ago(30), scheduledAt: null } };
  assert.match(alertText('NOT_READY', t, NOW, ['Александр']), /№2568: курьер Александр ждёт, а заказ всё ещё в «Новом»/);
  assert.match(alertText('NOT_READY', t, NOW, ['Александр', 'Руслан']), /курьер Александр \(и ещё 1\) ждёт/);
  assert.match(alertText('NOT_READY', t, NOW), /№2568: курьер ждёт/);
  const pre = { ...t, order: { ...t.order, scheduledAt: new Date('2026-11-23T07:30:00Z') } };
  assert.match(alertText('NOT_READY', pre, NOW, ['Ансар']), /предзаказ к 12:30/);
});

test('в пути больше 20 минут — «долго в пути»', () => {
  assert.equal(taskAlert(task({ status: 'PICKED_UP', pickedUpAt: ago(21) }), none, COURIER_DEFAULTS, NOW), 'ON_WAY');
  assert.equal(taskAlert(task({ status: 'PICKED_UP', pickedUpAt: ago(10) }), none, COURIER_DEFAULTS, NOW), null);
});

test('курьер ждёт без заказов и самовывоз тревог не дают', () => {
  assert.equal(taskAlert(task({ kind: 'PICKUP', order: { createdAt: ago(90), scheduledAt: null } }), none, COURIER_DEFAULTS, NOW), null);
});

test('предзаказ считается оформленным за час до нужного времени', () => {
  const order = { createdAt: ago(300), scheduledAt: new Date(NOW.getTime() + 30 * 60_000) };
  assert.equal(orderClockStart(order).getTime(), ago(30).getTime());
  // Готов давно, но до времени клиента полчаса — ждёт с «за час до», 30 мин
  assert.equal(taskAlert(task({ status: 'READY', readyAt: ago(120), order }), none, COURIER_DEFAULTS, NOW), 'NO_COURIER');
  const later = { createdAt: ago(300), scheduledAt: new Date(NOW.getTime() + 50 * 60_000) };
  assert.equal(taskAlert(task({ status: 'READY', readyAt: ago(120), order: later }), none, COURIER_DEFAULTS, NOW), null);
});

// ─── Итог тревоги ────────────────────────────────────────────────────

const at = (h: number, m: number) => new Date(Date.UTC(2026, 10, 23, h - 5, m)); // время Экибастуза
const done = (over: Partial<Parameters<typeof alertOutcome>[1]> = {}) => ({
  status: 'NEW' as const,
  readyAt: null,
  pickedUpAt: null,
  deliveredAt: null,
  order: { createdAt: at(18, 0), scheduledAt: null },
  courier: { fullName: 'Әбенов Марлен' },
  ...over,
});

test('итог тревоги: забрали, доставлен, готов, отменён; пока идёт — пусто', () => {
  assert.equal(alertOutcome('NO_COURIER', done({ status: 'READY' })), null);
  assert.equal(alertOutcome('NO_COURIER', done({ status: 'ASSIGNED' as any })), null);
  assert.equal(
    alertOutcome('NO_COURIER', done({ status: 'PICKED_UP' as any, pickedUpAt: at(18, 52) })),
    '✅ Марлен Ә. забрал в 18:52, с оформления 52 мин',
  );
  assert.equal(alertOutcome('ON_WAY', done({ status: 'PICKED_UP' as any, pickedUpAt: at(18, 52) })), null);
  assert.equal(
    alertOutcome('ON_WAY', done({ status: 'DELIVERED' as any, pickedUpAt: at(18, 52), deliveredAt: at(19, 20) })),
    '✅ Доставлен в 19:20, в пути 28 мин, с оформления 80 мин',
  );
  assert.equal(alertOutcome('NOT_READY', done({ status: 'READY', readyAt: at(18, 30) })), '✅ Готов в 18:30, с оформления 30 мин');
  // Предзаказ: от оформления не считаем, пишем время клиента
  assert.equal(
    alertOutcome(
      'ON_WAY',
      done({
        status: 'DELIVERED' as any,
        pickedUpAt: at(18, 52),
        deliveredAt: at(19, 20),
        order: { createdAt: at(10, 0), scheduledAt: at(19, 30) },
      }),
    ),
    '✅ Доставлен в 19:20, в пути 28 мин, предзаказ к 19:30',
  );
  assert.equal(alertOutcome('ON_WAY', done({ status: 'CANCELLED' as any })), '✖️ Заказ отменён');
  assert.equal(
    alertOutcome('ON_WAY', done({ status: 'FAILED' as any, failedReason: 'Клиент не отвечает' })),
    '❌ Не доставлен: Клиент не отвечает',
  );
});

test('итог дописывается в оба сообщения тревоги один раз', async () => {
  const calls: any[] = [];
  const updates: any[] = [];
  const event = {
    id: 'e1',
    tenantId: 't',
    type: 'ALERT_ON_WAY',
    meta: {
      text: '🐢 <b>№1431 в пути уже 20 мин</b>',
      messages: [
        { chatId: '-100cash', messageId: 10 },
        { chatId: '-100own', messageId: 20 },
      ],
    } as any,
    task: {
      ...done({ status: 'DELIVERED' as any, pickedUpAt: at(18, 52), deliveredAt: at(19, 20) }),
      order: { number: 1431, createdAt: at(18, 0), scheduledAt: null },
    },
  };
  const prisma: any = {
    deliveryTaskEvent: {
      findMany: async () => [event],
      updateMany: async ({ data }: any) => {
        updates.push(data);
        Object.assign(event, data);
        return { count: 1 };
      },
    },
  };
  const telegram: any = { call: async (_t: string, method: string, p: any) => (calls.push({ method, ...p }), { error: null }) };
  const s = new CourierAlertsService(prisma, telegram);
  assert.equal(await s.resolve(at(19, 21)), 1);
  assert.deepEqual(calls.map((c) => [c.method, c.chat_id, c.message_id]), [
    ['editMessageText', '-100cash', 10],
    ['editMessageText', '-100own', 20],
  ]);
  assert.equal(calls[0].text, '🐢 <b>№1431 в пути уже 20 мин</b>\n\n✅ Доставлен в 19:20, в пути 28 мин, с оформления 80 мин');
  assert.ok(updates[0].meta.resolvedAt);
  // Второй проход ничего не правит
  assert.equal(await s.resolve(at(19, 22)), 0);
  assert.equal(calls.length, 2);
});

test('номер для звонка: только плюс и цифры', () => {
  assert.equal(telNumber('+7 705 866 33 23'), '+77058663323');
  assert.equal(telNumber('8 (705) 866-33-23'), '+77058663323');
  assert.equal(telNumber('77058663323'), '+77058663323');
  assert.equal(telNumber('+77768147963'), '+77768147963');
});

test('связка: о втором заказе тревога позже — его везут после первого', () => {
  const first = task({ status: 'PICKED_UP', pickedUpAt: ago(21), batchSeq: 1 });
  const second = task({ status: 'PICKED_UP', pickedUpAt: ago(21), batchSeq: 2 });
  assert.equal(taskAlert(first, none, COURIER_DEFAULTS, NOW), 'ON_WAY');
  assert.equal(taskAlert(second, none, COURIER_DEFAULTS, NOW), null);
  // Связка не загружена — запас на первый: 20 + 15 от «Забрал»
  assert.equal(taskAlert({ ...second, pickedUpAt: ago(34) }, none, COURIER_DEFAULTS, NOW), null);
  assert.equal(taskAlert({ ...second, pickedUpAt: ago(35) }, none, COURIER_DEFAULTS, NOW), 'ON_WAY');
});

test('второй в связке: пока первый в пути — тревоги нет, после — 15 минут', () => {
  const second = task({ status: 'PICKED_UP', pickedUpAt: ago(60), batchSeq: 2 });
  // Первый ещё везут — по второму молчим, сколько бы ни прошло
  assert.equal(taskAlert({ ...second, prevDoneAt: null }, none, COURIER_DEFAULTS, NOW), null);
  // Первый отдан 14 минут назад — рано; 15 — тревога
  assert.equal(taskAlert({ ...second, prevDoneAt: ago(14) }, none, COURIER_DEFAULTS, NOW), null);
  assert.equal(taskAlert({ ...second, prevDoneAt: ago(15) }, none, COURIER_DEFAULTS, NOW), 'ON_WAY');
  assert.match(
    alertText('ON_WAY', { ...second, prevDoneAt: ago(16), order: { number: 308, createdAt: ago(70), scheduledAt: null } }, NOW),
    /№308 в пути уже 16 мин<\/b> после доставки первого в связке/,
  );
});

test('долго в пути: курьеру приходит напоминание протянуть «Доставлен»', async () => {
  const sent: string[] = [];
  const prisma: any = {
    dispatchDevice: { findMany: async () => [{ venueId: 'v', tenantId: 't', tenant: { settings: {} } }] },
    courierShift: { findMany: async () => [] },
    tenant: { findUnique: async () => ({ slug: 'pizzburg' }) },
    deliveryTask: {
      findMany: async () => [
        {
          id: 'k', kind: 'DELIVERY', status: 'PICKED_UP', createdAt: ago(40), pickedUpAt: ago(21), batchSeq: null,
          order: { number: 1492, createdAt: ago(40), scheduledAt: null },
          courier: { fullName: 'Әбенов Марлен', phone: '+7', telegramUserId: '555' },
        },
      ],
    },
    deliveryTaskEvent: {
      findFirst: async () => null,
      create: async () => ({ id: 'e' }),
      update: async () => ({}),
    },
  };
  const telegram: any = {
    linkOrders: async (_t: string, text: string) => text,
    notifyCashier: async () => ({ sent: false }),
    notify: async () => ({ sent: false }),
  };
  const assignment: any = { sendToCourier: async (_t: string, chat: string, text: string) => sent.push(`${chat}:${text}`) };
  const s = new CourierAlertsService(prisma, telegram, assignment);
  assert.equal(await s.check(NOW), 1);
  assert.equal(sent.length, 1);
  assert.match(sent[0], /^555:⏰ <b>№1492: вы уже долго в пути/);
});

test('тревоги: кассе сразу, админам через 5 минут по ещё активным заказам', async () => {
  const ready = (id: string, number: number) => ({
    id, kind: 'DELIVERY', status: 'READY', createdAt: ago(45), pickedUpAt: null, readyAt: ago(20),
    order: { number, createdAt: ago(45), scheduledAt: null },
  });
  const tasks = [ready('a', 41), ready('b', 42), ready('c', 43),
    { ...ready('d', 44), status: 'PICKED_UP', pickedUpAt: ago(24) }];
  const events = new Map<string, any>();
  const cashier: string[] = [];
  const admin: string[] = [];
  const recorded = {
    findFirst: async ({ where }: any) => events.get(`${where.taskId}:${where.type}`) ?? null,
    findUnique: async ({ where }: any) => events.get(where.id) ?? null,
    create: async ({ data }: any) => {
      const id = `${data.taskId}:${data.type}`;
      const event = { ...data, id };
      events.set(id, event);
      return event;
    },
    update: async ({ where, data }: any) => Object.assign(events.get(where.id), data),
    updateMany: async ({ where, data }: any) => {
      const event = events.get(where.id);
      if (event.meta !== where.meta.equals) return { count: 0 };
      Object.assign(event, data);
      return { count: 1 };
    },
  };
  const service = new CourierAlertsService({
    // Вопрос «Вызвать курьера?» выключен — «нет курьера» по каждому заказу
    dispatchDevice: { findMany: async () => [{ venueId: 'v', tenantId: 't', tenant: { settings: { couriers: { liveCall: { on: false } } } } }] },
    courierShift: { findMany: async () => [] },
    deliveryTask: { findMany: async () => tasks },
    deliveryTaskEvent: recorded,
  } as never, {
    linkOrders: async (_: string, text: string) => text,
    notifyCashier: async (_: string, text: string) => {
      cashier.push(text);
      return { sent: true, chatId: 'cash', messageId: cashier.length };
    },
    notify: async (_: string, text: string) => {
      admin.push(text);
      return { sent: true, chatId: 'admin', messageId: admin.length };
    },
  } as never);

  await service.check(NOW);
  assert.equal(cashier.length, 4);
  tasks[0].status = 'ASSIGNED';
  await service.check(ago(-4));
  assert.equal(admin.length, 0);
  await service.check(ago(-5));
  await service.check(ago(-6));
  // Нет курьера — руководству через 5 минут, «долго в пути» — через 15
  assert.equal(admin.length, 1);
  assert.match(admin[0], /№42, №43/);
  await service.check(ago(-14));
  assert.equal(admin.length, 1);
  await service.check(ago(-15));
  await service.check(ago(-16));
  assert.equal(admin.length, 2);
  assert.match(admin[1], /№44 в пути/);
  assert.doesNotMatch(admin.join('\n'), /№41/);
  assert.deepEqual(events.get('d:ALERT_ON_WAY').meta.messages.map((m: any) => m.chatId), ['cash', 'admin']);
});

import { CourierAppService } from '../src/couriers/courier-app.service';

function reminderWorld(status = 'PICKED_UP') {
  const calls: any[] = [];
  const notes: string[] = [];
  const delivered: string[] = [];
  const events: string[] = [];
  const prisma: any = {
    courier: {
      findUnique: async () => ({ id: 'c1', status: 'ACTIVE', fullName: 'Әбенов Марлен', tenant: { slug: 'pb', settings: {} } }),
    },
    deliveryTask: { findFirst: async () => ({ id: 'k', status, order: { number: 1492 } }) },
    deliveryTaskEvent: { create: async ({ data }: any) => (events.push(data.type), data) },
  };
  const telegram: any = { call: async (_t: string, method: string, p: any) => (calls.push({ method, ...p }), { error: null }) };
  const alerts: any = { noteCourierReply: async (_id: string, line: string) => notes.push(line) };
  const svc = new CourierAppService(prisma, telegram, {} as any, {} as any, {} as any, {} as any, {} as any, undefined, alerts);
  (svc as any).delivered = async (_a: unknown, id: string) => delivered.push(id);
  (svc as any).me = async () => ({});
  const press = (data: string) =>
    svc.onTelegram('t', {
      callback_query: { id: 'q', from: { id: 555 }, data, message: { message_id: 7, chat: { id: 555 }, text: '⏰ №1492: вы уже долго в пути' } },
    });
  return { calls, notes, delivered, events, press };
}

test('напоминание: «Ещё везу» — пометка курьеру и под тревогой в группе', async () => {
  const w = reminderWorld();
  assert.equal(await w.press('dv:w:k'), true);
  assert.equal(w.delivered.length, 0);
  assert.match(w.notes[0], /^🚗 Курьер ответил: ещё везу \(\d\d:\d\d\)$/);
  // Ответ запомнили: в приложении вопрос больше не висит
  assert.deepEqual(w.events, ['STILL_ON_WAY']);
  const edit = w.calls.find((c) => c.method === 'editMessageText');
  assert.match(edit.text, /🚗 Вы ответили: ещё везу/);
});

test('напоминание: «Уже отдал» из старого сообщения — отправляем в приложение', async () => {
  // Из чата геолокацию не передать, а «Доставлен» без неё не засчитывается
  const w = reminderWorld();
  await w.press('dv:d:k');
  assert.equal(w.delivered.length, 0);
  const answer = w.calls.find((c) => c.method === 'answerCallbackQuery');
  assert.match(answer.text, /Отметьте №1492 в приложении/);
  assert.equal(answer.show_alert, true);
  // Уже доставлен в приложении — ничего не делаем
  const done = reminderWorld('DELIVERED');
  await done.press('dv:d:k');
  assert.equal(done.delivered.length, 0);
  // Чужие кнопки не трогаем
  assert.equal(await w.press('cash:x'), false);
});

test('вопрос «Вызвать курьера?» включён — «нет курьера» по заказам в группы не дублируем', async () => {
  const tasks = [1, 2, 3].map((i) => ({
    id: `r${i}`, kind: 'DELIVERY', status: 'READY', createdAt: ago(45), pickedUpAt: null, readyAt: ago(16),
    order: { number: 1840 + i, createdAt: ago(45), scheduledAt: null },
  }));
  const events = new Map<string, any>();
  const said: string[] = [];
  const service = new CourierAlertsService({
    dispatchDevice: { findMany: async () => [{ venueId: 'v', tenantId: 't', tenant: { settings: {} } }] },
    courierShift: { findMany: async () => [] },
    deliveryTask: { findMany: async () => tasks },
    deliveryTaskEvent: {
      findFirst: async ({ where }: any) => events.get(`${where.taskId}:${where.type}`) ?? null,
      findUnique: async ({ where }: any) => events.get(where.id) ?? null,
      create: async ({ data }: any) => {
        const event = { ...data, id: `${data.taskId}:${data.type}` };
        events.set(event.id, event);
        return event;
      },
      update: async ({ where, data }: any) => Object.assign(events.get(where.id), data),
      updateMany: async () => ({ count: 1 }),
    },
  } as never, {
    linkOrders: async (_: string, text: string) => text,
    notifyCashier: async (_: string, text: string) => (said.push(text), { sent: true, chatId: 'cash', messageId: 1 }),
    notify: async (_: string, text: string) => (said.push(text), { sent: true, chatId: 'admin', messageId: 1 }),
  } as never);
  await service.check(NOW);
  await service.check(ago(-6));
  assert.deepEqual(said, []);
  // Событие есть — в истории заказа видно, что он ждал курьера
  assert.equal(events.get('r1:ALERT_NO_COURIER').meta.adminPending, false);
});
