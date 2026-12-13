import assert from 'node:assert/strict';
import test from 'node:test';
import { buildOrderTimeline } from '../src/admin/order-timeline';
import { ShortageService } from '../src/orders/shortage.service';
import { PaymentsService, refundedPaymentStatus } from '../src/payments/payments.service';

/**
 * Заказ №1418 (13.12.2026): оплачен Kaspi на 10 977 ₸ (+3 963 баллами),
 * SunDay отклонил свою часть на 8 460 ₸, клиент не ответил, заказ
 * подешевел до 2 517 ₸ — а деньги за отсутствующие позиции не вернулись.
 * Отмена потом вернула «полную сумму заказа», то есть 2 517 ₸.
 */

function keepRestHarness() {
  const refunds: { orderId: string; amount: number; reason: string }[] = [];
  const cashier: string[] = [];
  const pushes: string[] = [];
  const order = {
    id: 'o1418',
    number: 1418,
    tenantId: 't1',
    status: 'ACCEPTED',
    customerId: 'c1',
    total: 10977,
    deliveryFee: 0,
    promoDiscount: 0,
    pointsSpent: 3963,
    paymentMethod: 'KASPI_ONLINE',
    paymentStatus: 'PAID',
    items: [
      { id: 'i1', name: 'Маргарита', price: 2550, qty: 1, isGift: false, isUnavailable: false, modifiers: null, product: { posterAccountId: 'pb' } },
      { id: 'i2', name: 'Донер Гриль', price: 1590, qty: 1, isGift: false, isUnavailable: false, modifiers: null, product: { posterAccountId: 'pb' } },
      { id: 'i3', name: 'Чай и соки', price: 2340, qty: 1, isGift: false, isUnavailable: false, modifiers: null, product: { posterAccountId: 'wd' } },
      { id: 'i4', name: 'СанДэй сэндвич', price: 8460, qty: 1, isGift: false, isUnavailable: true, modifiers: null, product: { posterAccountId: 'sd' } },
    ],
    dispatches: [
      { id: 'd-pb', posterAccountId: 'pb', posterStatus: 'ACCEPTED', posterOrderId: '107252', posterAccount: { name: 'PizzBurg', kind: 'POSTER' } },
      { id: 'd-sd', posterAccountId: 'sd', posterStatus: 'REJECTED', posterOrderId: '11503', posterAccount: { name: 'SunDay', kind: 'POSTER' } },
      { id: 'd-wd', posterAccountId: 'wd', posterStatus: 'NEW', posterOrderId: 'x:1', posterAccount: { name: 'WeDrink', kind: 'WDRINK' } },
    ],
  };
  const tx = {
    orderItem: { deleteMany: async () => ({}), createMany: async () => ({}) },
    order: { update: async () => ({}) },
    customer: { update: async () => ({}) },
    loyaltyTransaction: { create: async () => ({}) },
  };
  const voided: Record<string, unknown>[] = [];
  const prisma = {
    order: { findUniqueOrThrow: async () => order },
    product: { findMany: async () => [] },
    orderDispatch: { update: async (a: { data: Record<string, unknown> }) => voided.push(a.data) },
    $transaction: async (fn: (t: unknown) => unknown) => fn(tx),
  };
  const orders = {
    dispatchToPoster: async () => undefined,
    refundShortageDifference: async (orderId: string, amount: number, reason: string) => {
      refunds.push({ orderId, amount, reason });
      return { id: 'r1' };
    },
  };
  const service = new ShortageService(
    prisma as never,
    undefined as never,
    orders as never,
    undefined as never,
    { sendOrderEvent: async (_id: string, text: (l: string) => { body: string }) => pushes.push(text('ru').body) } as never,
    undefined as never,
    { notifyCashier: async (_t: string, text: string) => cashier.push(text) } as never,
    { send: async () => undefined } as never,
  );
  const s = service as unknown as Record<string, unknown>;
  s.state = async () => ({});
  s.reevaluatePromotions = async () => ({ gifts: [], moneyDiscount: 0 });
  return { service, refunds, cashier, pushes, voided };
}

test('нехватка в оплаченном Kaspi-заказе: разница возвращается сама', async () => {
  const { service, refunds, cashier, pushes, voided } = keepRestHarness();

  await (service as unknown as { keepRest: (id: string, by: string) => Promise<unknown> }).keepRest('o1418', 'TIMEOUT');

  // Было 10 977 ₸ деньгами; осталось 6 480 − 3 963 баллов = 2 517 ₸
  assert.deepEqual(refunds.map((r) => r.amount), [8460]);
  assert.match(refunds[0].reason, /№1418.*СанДэй сэндвич/);
  assert.match(pushes[0], /К оплате 2517 ₸\. Вернём 8460 ₸ на Kaspi/);
  assert.ok(cashier.some((m) => /Разница 8460 ₸ возвращается на Kaspi сама/.test(m)));
  // Клиент не ответил — так и пишем, а не «согласился»
  assert.match(String(voided[0].error), /клиент не ответил/);
});

test('лимит возврата — списанная сумма, а не уменьшенная сумма заказа', async () => {
  const created: { amount: number }[] = [];
  const tx = {
    order: {
      findFirst: async () => ({
        id: 'o1418',
        tenantId: 't1',
        total: 2517,
        paymentMethod: 'KASPI_ONLINE',
        paymentStatus: 'REFUNDED',
        paidAt: new Date(),
        paymentAttempts: [{ id: 'pa1', amount: 10977, processedAt: new Date() }],
        paymentRefunds: [{ id: 'r0', paymentAttemptId: 'pa1', idempotencyKey: 'order-cancel:o1418', amount: 2517, status: 'SUCCEEDED' }],
      }),
    },
    paymentRefund: {
      create: async (a: { data: { amount: number } }) => {
        created.push(a.data);
        return { id: 'r1', status: 'PENDING', ...a.data };
      },
    },
  };
  const prisma = { $transaction: async (fn: (t: unknown) => unknown) => fn(tx) };
  const service = new PaymentsService(prisma as never, {} as never, {} as never);
  const s = service as unknown as Record<string, unknown>;
  s.event = async () => undefined;
  s.processRefund = async () => undefined;

  await service.requestRefund({ orderId: 'o1418', tenantId: 't1', requestedBy: 'ADMIN', idempotencyKey: 'manual:1', processImmediately: false });
  assert.deepEqual(created.map((c) => c.amount), [8460]);
});

test('статус денег считается от списанной суммы', () => {
  const ok = (amount: number) => ({ amount, status: 'SUCCEEDED' });
  // Как было с №1418: «возвращено полностью» при 2 517 из 10 977
  assert.equal(refundedPaymentStatus({ captured: 10977, orderTotal: 2517, cancelled: true, refunds: [ok(2517)] }), 'PARTIALLY_REFUNDED');
  assert.equal(refundedPaymentStatus({ captured: 10977, orderTotal: 2517, cancelled: true, refunds: [ok(8460), ok(2517)] }), 'REFUNDED');
  // Живой заказ, разница возвращается: он по-прежнему оплачен — кухня и курьер работают
  assert.equal(
    refundedPaymentStatus({ captured: 10977, orderTotal: 2517, cancelled: false, refunds: [{ amount: 8460, status: 'PENDING' }] }),
    'PAID',
  );
  assert.equal(refundedPaymentStatus({ captured: 10977, orderTotal: 2517, cancelled: false, refunds: [ok(8460)] }), 'PARTIALLY_REFUNDED');
  // Обычная отмена без нехватки — как раньше
  assert.equal(refundedPaymentStatus({ captured: 5000, orderTotal: 5000, cancelled: true, refunds: [{ amount: 5000, status: 'PENDING' }] }), 'REFUND_PENDING');
});

test('хронология показывает нехватку, ответ клиента, возвраты денег и баллов', () => {
  const t = (m: number) => new Date(Date.UTC(2026, 11, 13, 5, 23 + m));
  const items = buildOrderTimeline(
    {
      createdAt: t(0), scheduledAt: null, paidAt: t(0), acceptedAt: t(5), paymentMethod: 'KASPI_ONLINE',
      cancelledAt: t(26), cancelledBy: 'ADMIN', cancelledByName: 'PizzBurg MaxiMall', cancelReason: 'Клиент передумал',
      dispatches: [
        { sentAt: t(2), posterStatus: 'ACCEPTED', posterAccount: { name: 'PizzBurg' } },
        { sentAt: t(2), posterStatus: 'REJECTED', posterAccount: { name: 'SunDay' } },
      ],
      deliveryTasks: [],
      shortageState: 'KEPT_REST', shortageAt: t(8), shortageResolvedAt: t(13), shortageResolvedBy: 'TIMEOUT',
      items: [
        { name: 'Маргарита', qty: 1, isUnavailable: false, department: 'PizzBurg' },
        { name: 'СанДэй сэндвич', qty: 1, isUnavailable: true, department: 'SunDay' },
      ],
      paidAmount: 10977,
      pointsSpent: 3963,
      refunds: [{ amount: 2517, status: 'SUCCEEDED', requestedBy: 'ADMIN', reason: 'Клиент передумал', createdAt: t(26), completedAt: t(26) }],
      loyalty: [
        { type: 'SPEND', amount: -3963, createdAt: t(0) },
        { type: 'ADJUST', amount: 3963, createdAt: t(26) },
      ],
    },
    new Map(),
    'Asia/Almaty',
  );
  const titles = items.map((i) => i.title);
  assert.ok(titles.includes('Нет позиций: SunDay'));
  assert.ok(titles.includes('Клиент не ответил — везём остальное'));
  assert.ok(titles.includes('Возврат на Kaspi: 2 517 ₸ — сотрудник'));
  assert.ok(titles.includes('Kaspi вернул клиенту 2 517 ₸'));
  assert.ok(titles.includes('Баллы возвращены клиенту: 3963'));
  assert.match(items[1].note!, /Kaspi 10 977 ₸ \+ баллами 3 963 ₸/);
  assert.match(items.find((i) => i.title.startsWith('Нет позиций'))!.note!, /отдел отклонил чек на планшете; СанДэй сэндвич/);
});
