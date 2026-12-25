import assert from 'node:assert/strict';
import test from 'node:test';
import { Prisma } from '@prisma/client';
import { AvailabilityService } from '../src/availability/availability.service';
import { AcceptReminderService } from '../src/orders/accept-reminder.service';
import { OrdersService } from '../src/orders/orders.service';

/**
 * №2394 (25.12.2026): заказ записался, но срок отправки в кассу дописывали
 * следующим шагом, и до него не дошло. Ни Poster, ни Телеграм о заказе не
 * узнали, клиент ждал больше часа.
 */
const taken = () =>
  new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
    code: 'P2002',
    clientVersion: 'test',
    meta: { target: ['tenantId', 'number'] },
  });

function setup(opts: { windowMinutes?: number; numberTaken?: number; commitFails?: boolean } = {}) {
  const saved: any[] = [];
  const uses: unknown[] = [];
  const dispatched: string[] = [];
  let busy = opts.numberTaken ?? 0;
  const txOptions: any[] = [];
  const tx = {
    order: {
      aggregate: async () => ({ _max: { number: 2393 } }),
      count: async () => 0,
      create: async ({ data }: any) => {
        if (busy-- > 0) throw taken();
        const row = { id: 'o1', ...data };
        saved.push(row);
        return row;
      },
    },
    orderDispatch: { create: async () => ({}) },
  };
  const product = {
    id: 'p1', name: 'Пепперони', displayName: null, price: 3150, priceOverride: null,
    isVisible: true, isActive: true, posterAccountId: 'a1',
    posterAccount: { isActive: true }, category: { isActive: true }, appCategory: null, stoppedUntil: null,
  };
  const prisma = {
    tenant: { findUnique: async () => ({ id: 't1', settings: {}, venues: [{ id: 'v1' }] }) },
    product: { findMany: async () => [product] },
    customer: {
      upsert: async () => ({ id: 'c1', name: 'Клиент', pointsBalance: 0, legacyOrders: 0 }),
      update: async () => ({}),
    },
    order: {
      findFirst: async () => null,
      findMany: async () => [],
      count: async () => 0,
      update: async ({ data }: any) => Object.assign(saved[0], data),
      findUniqueOrThrow: async () => ({ ...saved[0], dispatches: [] }),
    },
    $transaction: async (fn: any, options: unknown) => {
      txOptions.push(options);
      const result = await fn(tx);
      if (opts.commitFails) throw new Error('Transaction already closed');
      return result;
    },
  };
  const service = new OrdersService(
    prisma as never,
    {} as never,
    {
      evaluate: async () => ({
        gifts: [], giftValue: 0, moneyDiscount: 0, freeDelivery: false, applied: [], appliedPromotions: [{ id: 'promo', discount: 0 }],
      }),
      recordUses: async (...args: unknown[]) => uses.push(args),
    } as never,
    { policy: () => ({}), maxSpend: () => 0, validateSpend: () => 0, spendForOrder: async () => undefined } as never,
    {} as never,
    {
      assertOrderAllowed: () => ({ payments: {}, cancellation: { customerWindowMinutes: opts.windowMinutes ?? 1 } }),
    } as never,
    {} as never,
    { currentVersions: async () => ({}) } as never,
    {} as never, {} as never, {} as never, {} as never, {} as never,
  );
  (service as any).dispatchToPoster = async (id: string) => dispatched.push(id);
  const create = () =>
    service.createOrder('demo', {
      type: 'PICKUP', paymentMethod: 'CASH', phone: '+77010000000', name: 'Клиент',
      items: [{ productId: 'p1', qty: 1 }],
    } as never);
  return { create, saved, uses, dispatched, txOptions, tx };
}

test('срок отправки в кассу записывается вместе с заказом', async () => {
  const s = setup({ commitFails: true });
  const before = Date.now();
  await assert.rejects(s.create()); // клиент увидел ошибку, как в №2394
  const wait = s.saved[0].dispatchAfter.getTime() - before;
  assert.ok(wait >= 70_000 && wait < 75_000, `в кассу через ~70 с, а не ${wait}`);
  assert.ok(s.saved[0].cancelUntil);
  assert.equal((s.uses[0] as unknown[])[4], s.tx, 'применение акции — в той же транзакции');
  assert.ok(s.txOptions[0].timeout > 5_000);
});

test('номер занял другой клиент — заказ получает следующий, а не ошибку', async () => {
  const s = setup({ numberTaken: 2 });
  const order = await s.create();
  assert.equal(order.number, 2394);
  assert.equal(s.saved.length, 1);
});

test('без окна отмены отправляем сразу и снимаем срок', async () => {
  const s = setup({ windowMinutes: 0 });
  await s.create();
  assert.deepEqual(s.dispatched, ['o1']);
  assert.equal(s.saved[0].dispatchAfter, null);
});

test('заказ без отправки и без очереди: тревога кассе и руководству один раз', async () => {
  const now = new Date('2026-12-25T05:10:00Z');
  const cashier: any[] = [];
  const owner: string[] = [];
  let reminders = 0;
  const lost = {
    id: 'o1', number: 2394, tenantId: 't1', type: 'PICKUP', address: null, scheduledAt: null, comment: '',
    total: 6300, deliveryFee: 0, pointsSpent: 0, promoDiscount: 0, paymentMethod: 'CASH', changeFrom: null,
    customer: null, items: [{ name: 'Пепперони', qty: 1, price: 3150, isGift: false, modifiers: [], isUnavailable: false }],
  };
  let where: any;
  const prisma = {
    order: {
      findMany: async (args: any) => {
        if (args.where.dispatchAfter !== null) return [];
        where = args.where;
        return reminders === 0 ? [lost] : [];
      },
      updateMany: async ({ data }: any) => {
        reminders = data.acceptReminders;
        return { count: 1 };
      },
    },
  };
  const telegram = {
    notifyCashier: async (_t: string, text: string, keyboard: unknown) => cashier.push({ text, keyboard }),
    notify: async (_t: string, text: string) => owner.push(text),
  };
  const svc = new AcceptReminderService(prisma as never, telegram as never, new AvailabilityService());
  await svc.run(now);
  await svc.run(now);
  assert.equal(cashier.length, 1);
  assert.equal(owner.length, 1);
  assert.match(cashier[0].text, /№2394 не ушёл в Poster[\s\S]*Пепперони/);
  assert.match(JSON.stringify(cashier[0].keyboard), /o:mn:o1/);
  assert.equal(where.createdAt.lte.toISOString(), '2026-12-25T05:07:00.000Z');
});
