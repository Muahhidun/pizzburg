import assert from 'node:assert/strict';
import test from 'node:test';
import { CARD_CHECK, cardCheckText, CourierCashService } from '../src/couriers/courier-cash.service';

/** Касса проверяет оплату картой, когда курьер вернулся (Дом, 12.12.2026) */

function world() {
  const courier: any = { id: 'c1', fullName: 'Сидоров Александр', telegramUserId: 'tg1' };
  const events: any[] = [];
  const tasks: any[] = [
    { id: 't1', courierId: 'c1', status: 'DELIVERED', needsTerminal: true, order: { number: 1102, total: 6500 }, courier },
    { id: 't2', courierId: 'c1', status: 'DELIVERED', needsTerminal: true, order: { number: 1103, total: 4000 }, courier },
  ];
  events.push({ taskId: 't2', type: 'PAYMENT_CHANGED' }); // «оплатил иначе» касса уже проверила
  const cashier: any[] = [];
  const admins: string[] = [];
  const told: string[] = [];
  const prisma: any = {
    deliveryTask: {
      findMany: async () => tasks.map((t) => ({ ...t, events: events.filter((e) => e.taskId === t.id && [CARD_CHECK.sent, 'PAYMENT_CHANGED'].includes(e.type)) })),
    },
    deliveryTaskEvent: {
      create: async ({ data }: any) => events.push(data),
      findFirst: async ({ where }: any) => {
        const types = typeof where.type === 'string' ? [where.type] : where.type.in;
        const e = events.find((x) => x.taskId === where.taskId && types.includes(x.type));
        return e ? { ...e, task: tasks.find((t) => t.id === e.taskId) } : null;
      },
    },
  };
  const telegram: any = {
    notifyCashier: async (_t: string, text: string, kb: any) => (cashier.push({ text, kb }), { sent: true, chatId: '-5', messageId: 9 }),
    notify: async (_t: string, text: string) => admins.push(text),
    call: async () => ({ error: null }),
  };
  const assignment: any = { sendToCourier: async (_t: string, _c: string, text: string) => told.push(text) };
  const svc = new CourierCashService(prisma, telegram, { register: () => undefined } as any, assignment, {} as any);
  return { svc, courier, events, cashier, admins, told };
}

test('вернулся — кассе карточка по заказу картой, один раз; «оплатил иначе» не шлём', async () => {
  const w = world();
  assert.equal(await w.svc.cardChecks('t', w.courier), 1);
  assert.equal(w.cashier[0].text, cardCheckText('Сидоров Александр', '1102', 6500));
  assert.match(w.cashier[0].text, /№1102 — оплата картой 6\s500 ₸/);
  assert.deepEqual(w.cashier[0].kb[0].map((b: any) => b.callback_data), ['card:ok:t1', 'card:no:t1']);
  assert.equal(await w.svc.cardChecks('t', w.courier), 0);
});

test('«Оплаты нет» — руководству и курьеру; повторное нажатие — уже решено', async () => {
  const w = world();
  await w.svc.cardChecks('t', w.courier);
  assert.equal(await w.svc.resolveCardCheck('t', 't1', 'Айгерим', false), true);
  assert.match(w.admins[0], /Нет оплаты картой: №1102 6\s500 ₸/);
  assert.match(w.told[0], /не нашёл оплату картой по №1102/);
  assert.equal(await w.svc.resolveCardCheck('t', 't1', 'Айгерим', true), false);
});
