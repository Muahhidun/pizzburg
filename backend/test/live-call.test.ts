import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CourierLiveCallService,
  delayNow,
  LIVE_ASK_EVENT,
  LIVE_CALL_DEFAULTS,
  liveCallCfg,
  neededFor,
  tooLateToCall,
} from '../src/couriers/courier-live-call';
import { CourierScheduleService, LIVE_WHO } from '../src/couriers/courier-schedule.service';
import { localYmd } from '../src/couriers/delivery-forecast.service';

/** Вызов курьеров днём с подтверждением админов (Дом, 13.12.2026) */

const cfg = LIVE_CALL_DEFAULTS;

test('задержка: готовый заказ 15 мин никто не забирает, и только если свободных курьеров нет', () => {
  const w = (n: string, ageMin: number) => ({ number: n, ageMin });
  assert.equal(delayNow([w('1', 40), w('2', 30)], 1, cfg), null, 'курьер ждёт у раздачи — дело не в курьерах');
  assert.equal(delayNow([w('1', 14), w('2', 10)], 0, cfg), null, 'готовы меньше 15 минут — ещё не задержка');
  assert.equal(delayNow([w('1', 15)], 0, cfg)?.oldest.number, '1');
  const d = delayNow([w('1', 5), w('2', 16), w('3', 21)], 0, cfg)!;
  assert.deepEqual([d.late.map((x) => x.number), d.oldest.number, d.waiting], [['3', '2'], '3', 3]);
  assert.equal(neededFor(d), 1);
  assert.equal(neededFor({ ...d, waiting: 4 }), 2);
  assert.equal(neededFor({ ...d, waiting: 12 }), 2, 'больше двух за раз не зовём');
  assert.equal(liveCallCfg({ couriers: { liveCall: { on: false } } }).on, false);
  assert.equal(liveCallCfg({}).repeatMin, 45);
});

function world(opts: { free?: number; ages?: number[]; manual?: any; cashier?: string | null; status?: string } = {}) {
  const events: any[] = [];
  const sent: any[] = [];
  const edits: any[] = [];
  const answers: any[] = [];
  const notes: string[] = [];
  const calls: any[] = [];
  const now = new Date('2026-12-13T09:30:00Z'); // 14:30 по Экибастузу
  const tasks = (opts.ages ?? [30, 27]).map((age, i) => ({
    id: `t${i}`,
    kind: 'DELIVERY',
    status: opts.status ?? 'READY',
    external: null,
    createdAt: new Date(now.getTime() - (age + 20) * 60_000),
    readyAt: new Date(now.getTime() - age * 60_000),
    order: { number: String(1500 + i), createdAt: new Date(now.getTime() - (age + 20) * 60_000), scheduledAt: null },
  }));
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
  const prisma: any = {
    tenant: { findUnique: async () => ({ settings: {} }) },
    dispatchDevice: {
      findMany: async ({ distinct }: any) =>
        distinct?.[0] === 'tenantId' ? [{ tenantId: 't', tenant: { settings: {} } }] : [{ venueId: 'v' }],
    },
    courierShift: {
      count: async ({ where }: any) => (where.state === 'WAITING' ? opts.free ?? 0 : 3),
      findMany: async () => [{ courierId: 'onShift' }],
    },
    deliveryTask: { findMany: async ({ where }: any) => tasks.filter((t) => !where?.status || t.status === where.status) },
    deliveryTaskEvent: {
      findFirst: async ({ where }: any) =>
        events.find(
          (e) => (!where.id || e.id === where.id) && e.type === where.type && (!where.at || e.at > where.at.gt),
        ) ?? null,
      findMany: async ({ where }: any) => events.filter((e) => e.type === where.type),
      create: async ({ data }: any) => {
        const row = { id: `ev${events.length + 1}`, meta: null, ...data };
        events.push(row);
        return row;
      },
      update: async ({ where, data }: any) => Object.assign(events.find((e) => e.id === where.id), data),
      updateMany: async ({ where, data }: any) => {
        const e = events.find((x) => x.id === where.id && same(x.meta, where.meta.equals));
        if (e) Object.assign(e, data);
        return { count: e ? 1 : 0 };
      },
      delete: async ({ where }: any) => events.splice(events.findIndex((e) => e.id === where.id), 1),
    },
    courierCall: { updateMany: async () => ({ count: 0 }), findMany: async () => [], findFirst: async () => opts.manual ?? null },
  };
  const telegram: any = {
    adminChatId: async () => '-100',
    cashierTargetChat: async () => (opts.cashier === undefined ? '-200' : opts.cashier),
    notify: async (_t: string, text: string) => {
      notes.push(text);
      return { sent: true };
    },
    call: async (_t: string, method: string, payload: any) => {
      if (method === 'sendMessage') sent.push(payload);
      if (method === 'sendMessage' && payload.chat_id !== '-100') notes.push(`касса: ${payload.text}`);
      if (method === 'editMessageText') edits.push(payload);
      if (method === 'answerCallbackQuery') answers.push(payload);
      return { error: null, result: { message_id: 77 } };
    },
  };
  const schedule: any = {
    hoursLeftToday: async () => ({ date: '2026-12-13', startHour: 14, endHour: 23 }),
    timezoneOf: async () => 'Asia/Almaty',
    reliability: async () => new Map(),
    call: async (...args: any[]) => {
      calls.push(args);
      return { id: 'call1', sent: 6 };
    },
  };
  const svc = new CourierLiveCallService(prisma, telegram, { register: () => undefined } as any, schedule);
  const cb = (data: string, chat = '-100') => ({ id: 'q', data, from: { id: 1, first_name: 'Дом' }, message: { chat: { id: chat }, message_id: 77 } }) as any;
  return { svc, events, sent, edits, answers, notes, calls, now, cb };
}

test('задержки — в группу «Вызвать курьера? Да / Нет», повтор не раньше чем через 45 минут', async () => {
  const w = world();
  assert.equal(await w.svc.check(w.now), 1);
  assert.equal(w.sent[0].chat_id, '-100');
  assert.match(w.sent[0].text, /2 заказа готовы, их никто не забирает/);
  assert.match(w.sent[0].text, /Дольше всех №1500 — 30 мин в «Готово»\. На смене 3, у раздачи 0/);
  assert.match(w.sent[0].text, /Вызвать курьера на сегодня с 14:00 до 23:00\?/);
  assert.deepEqual(w.sent[0].reply_markup.inline_keyboard[0].map((b: any) => b.callback_data), ['lc:y:ev1', 'lc:n:ev1']);
  assert.equal(w.events[0].type, LIVE_ASK_EVENT);
  // Кассирам — тот же вопрос в «Тревоги», с теми же кнопками
  assert.deepEqual([w.sent[1].chat_id, w.sent[1].topic, w.sent[1].text], ['-200', 'alerts', w.sent[0].text]);
  assert.deepEqual(w.sent[1].reply_markup, w.sent[0].reply_markup);
  // Звук — у кассиров; руководству молча, пока у кассы своя группа
  assert.deepEqual([w.sent[0].disable_notification, w.sent[1].disable_notification], [true, undefined]);
  const single = world({ cashier: null });
  await single.svc.check(single.now);
  assert.equal(single.sent[0].disable_notification, undefined);

  assert.equal(await w.svc.check(new Date(w.now.getTime() + 30 * 60_000)), 0, 'через 30 мин не спрашиваем');
  assert.equal(await w.svc.check(new Date(w.now.getTime() + 46 * 60_000)), 1, 'задержки остались — спрашиваем снова');
  assert.equal(w.events[0].meta.answer, 'EXPIRED', 'прошлый вопрос без ответа закрыт');
  assert.match(w.edits[0].text, /Без ответа — курьера не вызывали/);
  assert.deepEqual(w.edits.slice(0, 2).map((e) => e.chat_id), ['-100', '-200'], 'копия у кассы закрыта так же');
});

test('у кассы нет своей группы (или это та же группа админов) — копию не шлём', async () => {
  for (const cashier of [null, '-100']) {
    const w = world({ cashier });
    assert.equal(await w.svc.check(w.now), 1);
    assert.equal(w.sent.length, 1);
    assert.equal(w.events[0].meta.copy, undefined);
  }
});

test('свободный курьер у раздачи или заказы недавние — не спрашиваем', async () => {
  const free = world({ free: 1 });
  assert.equal(await free.svc.check(free.now), 0);
  const recent = world({ ages: [10, 12] });
  assert.equal(await recent.svc.check(recent.now), 0);
});

test('заказы ещё готовятся, курьеров нет — не спрашиваем (№1837–1839, 18.12)', async () => {
  // Кассир: «готовых нет, курьеры едут», а пришло «3 заказа ждут курьера»
  const cooking = world({ ages: [35, 19, 10], status: 'NEW' });
  assert.equal(await cooking.svc.check(cooking.now), 0);
  assert.equal(cooking.sent.length, 0);
});

test('один готовый заказ 15 мин — вопрос про один заказ', async () => {
  const w = world({ ages: [15] });
  assert.equal(await w.svc.check(w.now), 1);
  assert.match(w.sent[0].text, /^⏱ <b>1 заказ готов, его никто не забирает<\/b>\n№1500 стоит готовым 15 мин\. На смене 3, у раздачи 0\./);
});

test('«Да» — вызов курьерам (кроме тех, кто на смене), второе нажатие — «Уже решено»', async () => {
  const w = world();
  await w.svc.check(w.now);
  await w.svc.onButton('t', w.cb('lc:y:ev1'), true, 'ev1', w.now);
  const [tenant, date, start, end, needed, who, opts] = w.calls[0];
  assert.deepEqual([tenant, date, start, end, needed, who], ['t', '2026-12-13', 14, 23, 1, LIVE_WHO]);
  assert.ok(opts.skip.has('onShift'));
  assert.match(w.edits.at(-1).text, /✅ Вызываем — Дом\. Сообщение ушло 6 курьерам на сегодня 14:00–23:00/);
  assert.deepEqual(w.edits.slice(-2).map((e) => e.chat_id), ['-100', '-200'], 'ответ админов — и в копию у кассы');
  assert.deepEqual([w.events[0].meta.answer, w.events[0].meta.callId], ['YES', 'call1']);

  await w.svc.onButton('t', w.cb('lc:y:ev1'), true, 'ev1', w.now);
  assert.equal(w.answers.at(-1).text, 'Уже решено');
  assert.equal(w.calls.length, 1);
});

test('«Да» от кассира: вызов уходит, в группе админов видно, кто решил', async () => {
  const w = world();
  await w.svc.check(w.now);
  await w.svc.onButton('t', w.cb('lc:y:ev1', '-200'), true, 'ev1', w.now);
  assert.equal(w.calls.length, 1);
  assert.deepEqual(w.edits.slice(-2).map((e) => e.chat_id), ['-100', '-200']);
  assert.match(w.edits.at(-2).text, /✅ Вызываем — Дом/);
  await w.svc.onButton('t', w.cb('lc:n:ev1', '-100'), false, 'ev1', w.now);
  assert.equal(w.answers.at(-1).text, 'Уже решено', 'админ нажал позже — решение кассира в силе');
});

test('«Нет» — никого не зовём; кнопки работают только в группах админов и кассиров', async () => {
  const w = world();
  await w.svc.check(w.now);
  await w.svc.onButton('t', w.cb('lc:n:ev1', '555'), false, 'ev1', w.now);
  assert.equal(w.answers.at(-1).text, 'Решают админы и кассиры в своих группах');
  await w.svc.onButton('t', w.cb('lc:n:ev1'), false, 'ev1', w.now);
  assert.equal(w.calls.length, 0);
  assert.match(w.edits.at(-1).text, /✖ Не вызываем — Дом\. Если задержки останутся, спрошу через 45 мин/);
});

test('после «Да» за 15 минут никто не откликнулся — отчёт в группу, один раз', async () => {
  const w = world();
  await w.svc.check(w.now);
  await w.svc.onButton('t', w.cb('lc:y:ev1'), true, 'ev1', w.now);
  const created = w.now;
  (w.svc as any).prisma.courierCall.findUnique = async () => ({ id: 'call1', createdAt: created, responses: [{ answer: 'CANNOT', status: 'PENDING' }] });
  w.events[0].at = new Date();
  w.notes.length = 0; // копия вопроса у кассы
  await w.svc.followUp(new Date(w.now.getTime() + 10 * 60_000));
  assert.equal(w.notes.length, 0);
  await w.svc.followUp(new Date(w.now.getTime() + 16 * 60_000));
  assert.match(w.notes[0], /На вызов за 15 мин никто не откликнулся/);
  assert.match(w.notes[0], /ушло 6 курьерам, «не смогу» — 1/);
  assert.match(w.notes[1], /^касса: .*никто не откликнулся/);
  await w.svc.followUp(new Date(w.now.getTime() + 20 * 60_000));
  assert.equal(w.notes.length, 2);
});

// ─── Отклик на срочный вызов ─────────────────────────────────────

function scheduleWorld() {
  const call = { id: 'call1', tenantId: 't', date: '2026-12-13', startHour: 14, endHour: 23, needed: 1, createdBy: LIVE_WHO, closedAt: null as Date | null };
  const responses: any[] = [];
  const entries: any[] = [];
  const notes: string[] = [];
  const told: string[] = [];
  const prisma: any = {
    tenant: { findUnique: async () => ({ settings: {}, slug: 'pizzburg' }) },
    courierCall: {
      findFirst: async () => ({ ...call }),
      updateMany: async ({ data }: any) => Object.assign(call, data),
    },
    courierCallResponse: {
      upsert: async ({ where, create }: any) => {
        const r = responses.find((x) => x.courierId === where.callId_courierId.courierId);
        if (!r) responses.push({ ...create, status: 'PENDING' });
      },
      count: async () => responses.filter((r) => r.status === 'ACCEPTED').length,
      update: async ({ where, data }: any) => Object.assign(responses.find((r) => r.courierId === where.callId_courierId.courierId), data),
    },
    courierScheduleEntry: {
      findUnique: async () => null,
      upsert: async ({ create }: any) => entries.push(create),
    },
    courier: { findUnique: async ({ where }: any) => ({ fullName: where.id === 'c1' ? 'Сергеев Александр' : 'Берген Алла', telegramUserId: `tg-${where.id}` }) },
  };
  const cashierNotes: any[] = [];
  const telegram: any = {
    notify: async (_t: string, text: string) => notes.push(text),
    adminChatId: async () => '-100',
    cashierTargetChat: async () => '-200',
    notifyCashier: async (_t: string, text: string, _k: unknown, opts: any) => cashierNotes.push({ text, opts }),
  };
  const svc = new CourierScheduleService(
    prisma,
    telegram,
    { register: () => undefined } as any,
    { sendToCourier: async (_t: string, _c: string, text: string) => told.push(text) } as any,
    { hoursOn: () => [['10:00', '23:00']] } as any,
    {} as any,
  );
  return { svc, call, responses, entries, notes, told, cashierNotes };
}

test('срочный вызов: первый «смогу» сразу в графике, вызов закрыт, второму — «уже нашёлся»', async () => {
  const w = scheduleWorld();
  const r = await w.svc.respond('t', 'c1', 'call1', true, 14, 23);
  assert.equal(r.accepted, true);
  assert.deepEqual([w.entries[0].courierId, w.entries[0].status, w.entries[0].startHour, w.entries[0].endHour], ['c1', 'CONFIRMED', 14, 23]);
  assert.equal(w.responses[0].status, 'ACCEPTED');
  assert.ok(w.call.closedAt, 'набрали сколько нужно — вызов закрыт');
  assert.match(w.told[0], /Ждём вас как можно скорее!/);
  assert.match(w.notes[0], /Александр С\. едет на вызов.*14:00–23:00[\s\S]*Курьеров хватает, вызов закрыт/);
  assert.equal(w.cashierNotes[0].text, w.notes[0], 'касса тоже знает, что курьер едет');
  assert.deepEqual(w.cashierNotes[0].opts, { topic: 'alerts', fallbackToOwner: false });
  await assert.rejects(w.svc.respond('t', 'c2', 'call1', true), /Курьер уже нашёлся/);
});

test('часы для вызова «сейчас»: с текущего часа до закрытия, меньше двух часов — не зовём', async () => {
  const w = scheduleWorld();
  assert.deepEqual(await w.svc.hoursLeftToday('t', new Date('2026-12-13T09:30:00Z')), { date: '2026-12-13', startHour: 14, endHour: 24 }, 'курьеры нужны час после закрытия');
  assert.equal(await w.svc.hoursLeftToday('t', new Date('2026-12-13T18:30:00Z')), null, '23:30 — поздно');
  assert.equal(await w.svc.hoursLeftToday('t', new Date('2026-12-13T03:30:00Z')), null, '08:30 — закрыто');
});

test('часы PizzBurg 10:00–21:20: срочный вызов до 22:00, после 20:59 уже не зовём', async () => {
  const w = scheduleWorld();
  (w.svc as any).availability = { hoursOn: () => [['10:00', '21:20']] };
  assert.deepEqual(await w.svc.hoursLeftToday('t', new Date('2026-12-13T09:30:00Z')), { date: '2026-12-13', startHour: 14, endHour: 22 });
  assert.deepEqual((await w.svc.hoursLeftToday('t', new Date('2026-12-13T15:10:00Z')))?.endHour, 22, '20:10 — ещё зовём');
  assert.equal(await w.svc.hoursLeftToday('t', new Date('2026-12-13T16:10:00Z')), null, '21:10 — поздно');
});

test('кассир уже вызвал курьеров — второй вызов не шлём, пишем в группу без кнопок (Дом, 14.12.2026)', async () => {
  const w = world({
    manual: {
      createdBy: 'Альбина Урбанайте',
      createdAt: new Date('2026-12-13T09:06:00Z'),
      startHour: 14,
      endHour: 16,
      responses: [{ courier: { fullName: 'Сарсекеев Алмас Амантаевич' } }],
    },
  });
  assert.equal(await w.svc.check(w.now), 0);
  assert.equal(w.sent.length, 1);
  assert.equal(w.sent[0].reply_markup, undefined, 'без кнопок «Да / Нет»');
  assert.match(w.sent[0].text, /2 заказа готовы, их никто не забирает/);
  assert.match(w.sent[0].text, /Альбина Урбанайте уже вызвал\(а\) курьеров в 14:06 на 14:00–16:00\. Откликнулись: Алмас С\./);
  assert.equal(w.events[0].meta.answer, 'MANUAL');
  assert.equal(await w.svc.check(new Date(w.now.getTime() + 10 * 60_000)), 0);
  assert.equal(w.sent.length, 1, 'не чаще раза в 45 минут');
});

test('ручной вызов на сегодня не уходит тем, кто уже на смене; на завтра — уходит', async () => {
  const sent: string[] = [];
  const prisma: any = {
    tenant: { findUnique: async () => ({ settings: {}, slug: 'pizzburg' }) },
    courierCall: { create: async () => ({ id: 'call9' }) },
    courierScheduleEntry: { findMany: async () => [{ courierId: 'inPlan' }] },
    courierShift: { findMany: async () => [{ courierId: 'working' }] },
    courier: {
      findMany: async () => ['inPlan', 'working', 'free'].map((id) => ({ id, telegramUserId: `tg-${id}` })),
    },
  };
  const telegram: any = {
    call: async (_t: string, method: string, payload: any) => {
      if (method === 'sendMessage') sent.push(payload.chat_id);
      return { error: null, result: { message_id: 1 } };
    },
  };
  const svc = new CourierScheduleService(
    prisma,
    telegram,
    { register: () => undefined } as any,
    {} as any,
    { hoursOn: () => [['00:00', '23:59']] } as any,
    {} as any,
  );
  const today = localYmd(new Date(), 'Asia/Almaty');
  await svc.call('t', today, 10, 16, 2, 'Альбина');
  assert.deepEqual(sent, ['tg-free']);
  sent.length = 0;
  const tomorrow = localYmd(new Date(Date.now() + 86_400_000), 'Asia/Almaty');
  await svc.call('t', tomorrow, 10, 16, 2, 'Альбина');
  assert.deepEqual(sent, ['tg-working', 'tg-free']);
});

test('после 19:30 по местному времени о вызове не спрашиваем (20:55 — закрытие скоро, 20.12)', async () => {
  const cfg = liveCallCfg({});
  assert.equal(tooLateToCall(new Date('2026-12-20T14:29:00Z'), 'Asia/Almaty', cfg), false, '19:29');
  assert.equal(tooLateToCall(new Date('2026-12-20T14:30:00Z'), 'Asia/Almaty', cfg), true, '19:30');
  assert.equal(tooLateToCall(new Date('2026-12-20T15:55:00Z'), 'Asia/Almaty', cfg), true, '20:55');
  assert.equal(tooLateToCall(new Date('2026-12-20T15:55:00Z'), 'Asia/Almaty', liveCallCfg({ couriers: { liveCall: { lastAskMin: 21 * 60 } } })), false, 'своё время из настроек');

  const late = world();
  assert.equal(await late.svc.check(new Date('2026-12-13T15:55:00Z')), 0, '20:55 — вопроса нет');
  assert.equal(late.sent.length, 0);
  const ok = world();
  assert.equal(await ok.svc.check(new Date('2026-12-13T14:25:00Z')), 1, '19:25 — ещё спрашиваем');
});
