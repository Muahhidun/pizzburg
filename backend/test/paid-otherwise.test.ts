import assert from 'node:assert/strict';
import test from 'node:test';
import { CourierCashService } from '../src/couriers/courier-cash.service';

/**
 * «Клиент оплатил иначе» (25.11.2026): заказ был «за наличные», клиент
 * заплатил картой. Курьер отмечает, кассир подтверждает — только тогда
 * сумма снимается с курьера.
 */

function world() {
  const task: any = { id: 'k', cashToCollect: 5000, needsTerminal: false, external: { label: '4321' }, order: null };
  const entries: any[] = [
    { id: 'col', tenantId: 't', courierId: 'c1', taskId: 'k', type: 'COLLECTED', status: 'CONFIRMED', amount: 5000, createdAt: new Date() },
  ];
  const calls: any[] = [];
  const sent: string[] = [];
  const events: any[] = [];
  const courier: any = { id: 'c1', fullName: 'Иван Петров', telegramUserId: 'tg1' };
  const match = (row: any, where: any): boolean =>
    Object.entries(where).every(([k, v]: [string, any]) =>
      k === 'OR'
        ? v.some((w: any) => match(row, w))
        : v && typeof v === 'object' && 'in' in v
          ? v.in.includes(row[k])
          : v && typeof v === 'object' && 'gt' in v
            ? row[k] > v.gt
            : v && typeof v === 'object'
              ? true
              : row[k] === v,
    );
  const prisma: any = {
    courierCashEntry: {
      findFirst: async ({ where }: any) => {
        const e = entries.find((x) => match(x, where));
        return e ? { ...e, task, courier } : null;
      },
      findMany: async ({ where }: any) => entries.filter((x) => match(x, where)).map((e) => ({ ...e, task })),
      create: async ({ data }: any) => {
        const e = { id: `e${entries.length}`, createdAt: new Date(), ...data };
        entries.push(e);
        return e;
      },
      update: async ({ where, data }: any) => Object.assign(entries.find((e) => e.id === where.id), data),
      updateMany: async ({ where, data }: any) => {
        const rows = entries.filter((e) => match(e, where));
        rows.forEach((e) => Object.assign(e, data));
        return { count: rows.length };
      },
      aggregate: async ({ where }: any) => ({
        _sum: { amount: entries.filter((e) => match(e, where)).reduce((n, e) => n + e.amount, 0) },
      }),
    },
    deliveryTask: { update: async ({ data }: any) => Object.assign(task, data), findMany: async () => [] },
    courierSettlement: { findFirst: async () => null },
    deliveryTaskEvent: { create: async ({ data }: any) => events.push(data), findMany: async () => [] },
  };
  const telegram: any = {
    cashierTargetChat: async () => '-100',
    call: async (_t: string, method: string, body: any) => (calls.push({ method, body }), { result: { message_id: 7 } }),
  };
  const assignment: any = { sendToCourier: async (_t: string, chat: string, text: string) => sent.push(`${chat}: ${text}`) };
  const service = new CourierCashService(prisma, telegram, { register: () => undefined } as any, assignment, {} as never);
  return { service, entries, calls, sent, events, task, courier };
}

test('курьер отмечает «картой» — кассиру карточка, долг пока на курьере', async () => {
  const w = world();
  await w.service.requestPaidOtherwise('t', w.courier, 'k', 'CARD');
  const adj = w.entries.find((e) => e.type === 'ADJUSTMENT');
  assert.equal(adj.status, 'PENDING');
  assert.equal(adj.amount, -5000);
  assert.equal(adj.paidBy, 'CARD');
  assert.equal(await w.service.balance('c1'), 5000);
  const card = w.calls.find((c) => c.method === 'sendMessage');
  assert.match(card.body.text, /№4321 оплачен картой через терминал/);
  assert.deepEqual(
    card.body.reply_markup.inline_keyboard[0].map((b: any) => b.callback_data),
    [`pay:ok:${adj.id}`, `pay:no:${adj.id}`],
  );
  // Второй раз, пока кассир не ответил, — нельзя
  await assert.rejects(w.service.requestPaidOtherwise('t', w.courier, 'k', 'KASPI'), /Уже отправлено/);
});

test('кассир подтвердил — сумма снята с курьера, заказ больше не «наличными»', async () => {
  const w = world();
  const adj = await w.service.requestPaidOtherwise('t', w.courier, 'k', 'CARD');
  assert.equal(await w.service.resolvePaidOtherwise('t', adj.id, 'Кассир', true), true);
  assert.equal(await w.service.balance('c1'), 0);
  assert.equal(w.task.cashToCollect, 0);
  assert.equal(w.task.needsTerminal, true);
  assert.equal(w.events[0].type, 'PAYMENT_CHANGED');
  assert.match(w.sent.at(-1)!, /подтвердил.*На руках: 0/);
  // Повторное нажатие ничего не меняет
  assert.equal(await w.service.resolvePaidOtherwise('t', adj.id, 'Кассир', true), false);
});

test('кассир «были наличные» — долг остаётся, можно отметить заново', async () => {
  const w = world();
  const adj = await w.service.requestPaidOtherwise('t', w.courier, 'k', 'KASPI');
  await w.service.resolvePaidOtherwise('t', adj.id, 'Кассир', false);
  assert.equal(await w.service.balance('c1'), 5000);
  assert.equal(w.task.cashToCollect, 5000);
  assert.match(w.sent.at(-1)!, /не подтвердил.*остаются на вас/);
  const list = (await w.service.summary('c1')).cashOrders;
  assert.equal(list[0].paidOtherwise?.status, 'REJECTED');
});

test('без наличных по заказу отметить нельзя', async () => {
  const w = world();
  w.entries.length = 0;
  await assert.rejects(w.service.requestPaidOtherwise('t', w.courier, 'k', 'CARD'), /наличных на вас нет/);
});

// ─── Уже сданные деньги (27.11.2026: наличка ушла в минус 22 510 ₸) ──

import { stillOnHand } from '../src/couriers/courier-cash.service';

test('сданный заказ отметить «картой» нельзя — счёт не уходит в минус', async () => {
  const w = world();
  w.entries.push({ id: 'h', courierId: 'c1', type: 'HANDED_IN', status: 'CONFIRMED', amount: -5000, createdAt: new Date() });
  assert.equal(await w.service.balance('c1'), 0);
  assert.deepEqual((await w.service.summary('c1')).cashOrders, []);
  await assert.rejects(w.service.requestPaidOtherwise('t', w.courier, 'k', 'CARD'), /уже сдали кассиру/);
  assert.equal(w.entries.filter((e) => e.type === 'ADJUSTMENT').length, 0);
});

test('курьер сдал наличку, пока карточка ждала кассира — подтверждение ничего не снимает', async () => {
  const w = world();
  const adj = await w.service.requestPaidOtherwise('t', w.courier, 'k', 'CARD');
  w.entries.push({ id: 'h', courierId: 'c1', type: 'HANDED_IN', status: 'CONFIRMED', amount: -5000, createdAt: new Date() });
  assert.equal(await w.service.resolvePaidOtherwise('t', adj.id, 'Кассир', true), true);
  assert.equal(adj.status, 'REJECTED');
  assert.equal(await w.service.balance('c1'), 0);
  assert.equal(w.task.cashToCollect, 5000);
  assert.match(w.sent.at(-1)!, /ничего не снято/);
});

test('список «оплатил иначе»: только то, что умещается в наличку на руках', () => {
  const o = (taskId: string, amount: number, status?: string) => ({
    taskId,
    number: taskId,
    amount,
    paidOtherwise: status ? { status, paidBy: 'CARD' } : null,
  });
  const list = [o('new', 3000), o('wait', 2000, 'PENDING'), o('done', 4000, 'CONFIRMED'), o('mid', 2500), o('old', 6000)];
  // На руках 5 500 (ожидающие кассира уже вычтены)
  assert.deepEqual(stillOnHand(list, 5500).map((x) => x.taskId), ['new', 'wait', 'mid']);
  assert.deepEqual(stillOnHand(list, 0).map((x) => x.taskId), ['wait']);
});

test('«картой», пока ждёт карточка «сдаёт» — карточка заменяется на новую сумму (13.12.2026)', async () => {
  const w = world();
  (w as any).service['telegram'].linkOrders = async (_t: string, s: string) => s;
  w.entries.push(
    { id: 'col2', tenantId: 't', courierId: 'c1', taskId: 'k2', type: 'COLLECTED', status: 'CONFIRMED', amount: 3000, createdAt: new Date() },
    { id: 'h1', tenantId: 't', courierId: 'c1', taskId: null, type: 'HANDED_IN', status: 'PENDING', amount: -8000, claimedAmount: 8000, createdAt: new Date() },
  );
  await w.service.requestPaidOtherwise('t', w.courier, 'k', 'CARD');
  assert.equal(w.entries.find((e) => e.id === 'h1').status, 'REJECTED');
  const fresh = w.entries.filter((e) => e.type === 'HANDED_IN' && e.status === 'PENDING');
  assert.deepEqual(fresh.map((e) => e.claimedAmount), [3000]);
});

// ─── Сдача из кассы к новому заказу (26.12.2026, №2583 и №2591) ──────

/** №2583 сдан целиком (4 169 + сдача 831), потом №2591: 5 432 + сдача 4 568 */
function changeWorld() {
  const at = (min: number) => new Date(Date.now() - min * 60_000);
  const row = (id: string, taskId: string | null, type: string, amount: number, min: number, number?: number) => ({
    id, tenantId: 't', courierId: 'c1', taskId, type, status: 'CONFIRMED', amount, createdAt: at(min),
    resolvedAt: null as Date | null, claimedAmount: null as number | null, note: null, paidBy: null,
    task: taskId ? { external: null, order: { number } } : null,
  });
  const entries: any[] = [
    row('o1', 'old', 'COLLECTED', 4169, 60, 2583),
    row('f1', 'old', 'CHANGE_FLOAT', 831, 60, 2583),
    { ...row('h1', null, 'HANDED_IN', -5000, 50), resolvedAt: at(49) },
    row('o2', 'new', 'COLLECTED', 5432, 15, 2591),
    row('f2', 'new', 'CHANGE_FLOAT', 4568, 15, 2591),
  ];
  const test1 = (v: any, c: any): boolean => {
    if (c === null || typeof c !== 'object' || c instanceof Date) return v === c;
    if ('in' in c) return c.in.includes(v);
    if ('not' in c) return v !== c.not;
    if ('gt' in c) return v > c.gt;
    if ('gte' in c) return v >= c.gte;
    throw new Error('условие не поддержано');
  };
  const match = (e: any, where: any): boolean =>
    Object.entries(where).every(([k, c]: [string, any]) => (k === 'OR' ? c.some((w: any) => match(e, w)) : test1(e[k], c)));
  const courier: any = { id: 'c1', fullName: 'Иван Петров', telegramUserId: 'tg1' };
  const texts: string[] = [];
  const find = (where: any) =>
    entries.filter((e) => match(e, where)).sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  const prisma: any = {
    courierCashEntry: {
      findFirst: async ({ where }: any) => {
        const e = find(where)[0];
        return e ? { ...e, courier } : null;
      },
      findMany: async ({ where }: any) => find(where),
      create: async ({ data }: any) => {
        const task = data.taskId ? entries.find((e) => e.taskId === data.taskId)!.task : null;
        const e = { ...row(`e${entries.length}`, null, data.type, data.amount, 0), ...data, task };
        entries.push(e);
        return e;
      },
      update: async ({ where, data }: any) => Object.assign(entries.find((e) => e.id === where.id), data),
      updateMany: async ({ where, data }: any) => {
        const rows = find(where);
        rows.forEach((e) => Object.assign(e, data));
        return { count: rows.length };
      },
      aggregate: async ({ where }: any) => ({ _sum: { amount: find(where).reduce((n, e) => n + e.amount, 0) } }),
    },
    deliveryTask: { update: async () => null, findMany: async () => [] },
    courierSettlement: { findFirst: async () => null },
    deliveryTaskEvent: { create: async () => null, findMany: async () => [] },
  };
  const telegram: any = {
    cashierTargetChat: async () => '-100',
    linkOrders: async (_t: string, s: string) => s,
    call: async (_t: string, _m: string, body: any) => {
      if (body.text) texts.push(body.text.replace(/[\u00a0\u202f]/g, ' '));
      return { result: { message_id: 7 } };
    },
  };
  const service = new CourierCashService(
    prisma, telegram, { register: () => undefined } as any, { sendToCourier: async () => undefined } as any, {} as never,
  );
  return { service, entries, texts, courier };
}

test('сданный заказ не предлагаем и не принимаем «картой», даже если на руках сдача к новому', async () => {
  const w = changeWorld();
  assert.deepEqual((await w.service.summary('c1')).cashOrders.map((o) => o.number), ['2591']);
  await w.service.requestPaidOtherwise('t', w.courier, 'new', 'CARD');
  assert.equal(await w.service.onHand('c1'), 4568);
  assert.deepEqual((await w.service.summary('c1')).cashOrders.map((o) => o.number), ['2591']);
  await assert.rejects(w.service.requestPaidOtherwise('t', w.courier, 'old', 'CARD'), /уже сдали кассиру/);
  await w.service.requestHandover('t', w.courier, 'COURIER');
  const card = w.texts.at(-1)!;
  assert.match(card, /сдаёт 4 568 ₸/);
  assert.match(card, /№2591 — 4 568 ₸$/m);
  assert.doesNotMatch(card, /2583/);
});

test('старая отметка по сданному заказу: подтверждение кассира не списывает сдачу к новому', async () => {
  const w = changeWorld();
  const mark = { ...w.entries[0], id: 'm', type: 'ADJUSTMENT', status: 'PENDING', amount: -4169, paidBy: 'CARD', createdAt: new Date() };
  w.entries.push(mark);
  await w.service.resolvePaidOtherwise('t', 'm', 'Кассир', true);
  assert.equal(mark.status, 'REJECTED');
  assert.equal(await w.service.balance('c1'), 10_000);
});

test('касса приняла только сдачу, а заказ правда оплачен картой — отметить можно', async () => {
  const w = changeWorld();
  w.entries.find((e) => e.id === 'h1').amount = -831;
  await w.service.requestPaidOtherwise('t', w.courier, 'old', 'CARD');
  assert.equal(await w.service.onHand('c1'), 10_000);
});
