import assert from 'node:assert/strict';
import test from 'node:test';
import { CARD_CHECK, CARD_HANDOVER, cardAmount, CourierCashService } from '../src/couriers/courier-cash.service';

/** Сдача оплат картой — как наличных (Дом, 13.12.2026) */

function world() {
  const courier: any = { id: 'c1', fullName: 'Сидоров Александр', telegramUserId: 'tg1', completedShifts: 50 };
  const events: any[] = [];
  const now = Date.now();
  const tasks: any[] = [
    { id: 't1', courierId: 'c1', status: 'DELIVERED', needsTerminal: true, deliveredAt: new Date(now - 3_600_000), order: { number: 1102, total: 6500 }, courier },
    { id: 't2', courierId: 'c1', status: 'DELIVERED', needsTerminal: true, deliveredAt: new Date(now - 1_800_000), order: null, external: { label: '1622', card: 4000, total: 4500 }, courier },
    { id: 't3', courierId: 'c1', status: 'DELIVERED', needsTerminal: true, deliveredAt: new Date(now - 600_000), order: { number: 1110, total: 3000 }, courier },
  ];
  events.push({ id: 'x', taskId: 't3', type: 'PAYMENT_CHANGED' }); // «оплатил иначе» касса уже проверила
  const sent: any[] = [];
  const cashier: any[] = [];
  const told: string[] = [];
  const closed: string[] = [];
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
  const prisma: any = {
    deliveryTask: {
      findMany: async ({ where }: any) =>
        tasks
          .filter((t) => t.deliveredAt >= where.deliveredAt.gte)
          .map((t) => ({ ...t, events: events.filter((e) => e.taskId === t.id && where && e.type !== CARD_HANDOVER) })),
    },
    deliveryTaskEvent: {
      create: async ({ data }: any) => {
        const row = { id: `ev${events.length + 1}`, at: new Date(), taskId: null, ...data };
        events.push(row);
        return row;
      },
      createMany: async ({ data }: any) => data.forEach((d: any) => events.push({ id: `ev${events.length + 1}`, ...d })),
      findMany: async ({ where }: any) => events.filter((e) => e.type === where.type && e.courierId === where.courierId).reverse(),
      findFirst: async ({ where }: any) => {
        const types = typeof where.type === 'string' ? [where.type] : where.type.in;
        const e = events.find((x) => (where.id ? x.id === where.id : x.taskId === where.taskId) && types.includes(x.type));
        return e ? { ...e, task: tasks.find((t) => t.id === e.taskId) } : null;
      },
      update: async ({ where, data }: any) => Object.assign(events.find((e) => e.id === where.id), data),
      updateMany: async ({ where, data }: any) => {
        const rows = events.filter((e) =>
          where.id ? e.id === where.id && same(e.meta, where.meta.equals) : e.taskId === where.taskId && e.type === where.type,
        );
        rows.forEach((r) => Object.assign(r, data));
        return { count: rows.length };
      },
    },
    courier: { findUnique: async () => courier, findFirst: async () => courier },
    courierCashEntry: { aggregate: async () => ({ _sum: { amount: 0 } }) },
  };
  const telegram: any = {
    cashierTargetChat: async () => '-5',
    linkOrders: async (_t: string, text: string) => text,
    notifyCashier: async (_t: string, text: string, kb: any) => (cashier.push({ text, kb }), { sent: true, chatId: '-5', messageId: 10 + cashier.length }),
    notify: async () => undefined,
    call: async (_t: string, method: string, payload: any) => {
      if (method === 'sendMessage' && payload.reply_markup) sent.push(payload);
      if (method === 'sendMessage' && payload.reply_to_message_id) closed.push(payload.text);
      return { error: null, result: { message_id: 7 } };
    },
  };
  const assignment: any = { sendToCourier: async (_t: string, _c: string, text: string) => told.push(text) };
  const svc = new CourierCashService(prisma, telegram, { register: () => undefined } as any, assignment, {} as any);
  return { svc, courier, events, sent, cashier, told, closed };
}

test('сумма картой: наш заказ — к оплате, чек Poster — его «картой»', () => {
  assert.equal(cardAmount({ order: { total: 6500 } }), 6500);
  assert.equal(cardAmount({ order: null, external: { card: 4000, total: 4500 } }), 4000);
  assert.equal(cardAmount({ order: null, external: { card: 0, total: 4500 } }), 4500);
});

test('«Сдаю чеки картой» — одна карточка кассе со списком, повторно не шлём', async () => {
  const w = world();
  const state = await w.svc.cardState('c1');
  assert.deepEqual(state.orders.map((o) => [o.number, o.amount]), [['1102', 6500], ['1622', 4000]]);
  assert.equal(state.amount, 10500);

  await w.svc.requestCardHandover('t', w.courier, 'COURIER');
  assert.equal(w.sent.length, 1);
  assert.match(w.sent[0].text, /Александр С\. сдаёт оплаты картой: 10\s500 ₸/);
  assert.match(w.sent[0].text, /№1102 — 6\s500 ₸\n• №1622 — 4\s000 ₸/);
  assert.deepEqual(w.sent[0].reply_markup.inline_keyboard[0].map((b: any) => b.callback_data.split(':').slice(0, 2).join(':')), ['slip:ok', 'slip:no']);

  const after = await w.svc.cardState('c1');
  assert.equal(after.amount, 0, 'заказы ушли в сдачу');
  assert.equal(after.pending?.amount, 10500);
  await assert.rejects(w.svc.requestCardHandover('t', w.courier, 'COURIER'), /ждём сверки/);
});

test('«Всё сходится» — заказы сверены, курьеру спасибо; второй раз — уже обработано', async () => {
  const w = world();
  const ev: any = await w.svc.requestCardHandover('t', w.courier, 'COURIER');
  assert.equal(await w.svc.resolveCardHandover('t', ev.id, 'Айгерим', true), true);
  assert.equal(w.events.filter((e) => e.type === CARD_CHECK.ok).length, 2);
  assert.match(w.closed[0], /Сверил\(а\) 10\s500 ₸: Айгерим/);
  assert.match(w.told[0], /Кассир сверил оплаты картой: 10\s500 ₸/);
  assert.equal((await w.svc.cardState('c1')).pending, null);
  assert.equal(await w.svc.resolveCardHandover('t', ev.id, 'Айгерим', true), false);
});

test('«Не сходится» — по каждому заказу карточка «Оплата есть / нет»', async () => {
  const w = world();
  const ev: any = await w.svc.requestCardHandover('t', w.courier, 'COURIER');
  await w.svc.resolveCardHandover('t', ev.id, 'Айгерим', false);
  assert.equal(w.cashier.length, 2);
  assert.deepEqual(w.cashier[0].kb[0].map((b: any) => b.callback_data), ['card:ok:t1', 'card:no:t1']);
  const sentEv = w.events.find((e) => e.taskId === 't1' && e.type === CARD_CHECK.sent);
  assert.equal(sentEv.meta.messageId, 11, 'кнопки заказа закроются по его карточке');
  assert.equal(await w.svc.resolveCardCheck('t', 't1', 'Айгерим', true), true);
});

test('«Касса»: «Всё сходится» без кнопки курьера — сверено сразу, без карточки в чате', async () => {
  const w = world();
  assert.equal(await w.svc.acceptCard('t', 'c1', 'Айгерим'), true);
  assert.equal(w.sent.length, 0);
  assert.equal(w.events.filter((e) => e.type === CARD_CHECK.ok).length, 2);
});
