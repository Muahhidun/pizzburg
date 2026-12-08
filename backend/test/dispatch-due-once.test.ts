import assert from 'node:assert/strict';
import test from 'node:test';
import { DISPATCH_LEASE_MS, StatusPollerService } from '../src/orders/status-poller.service';

/**
 * Двойная отправка №1035 (08.12.2026): Poster отвечал дольше 10 секунд,
 * следующий круг крона брал тот же заказ, и в кассу уходило два чека.
 */
function setup(orderCount = 1) {
  const now = new Date('2026-12-08T10:04:40Z');
  const orders = Array.from({ length: orderCount }, (_, i) => ({
    id: `o${i + 1}`,
    number: 1035 + i,
    dispatchAfter: new Date(now.getTime() - 5_000) as Date | null,
  }));
  const sent: string[] = [];
  let release: () => void = () => {};
  let slow = false;
  const prisma = {
    order: {
      findMany: async () =>
        orders.filter((o) => o.dispatchAfter && o.dispatchAfter <= now).map((o) => ({ ...o })),
      updateMany: async ({ where, data }: any) => {
        const o = orders.find((x) => x.id === where.id);
        if (!o || o.dispatchAfter?.getTime() !== where.dispatchAfter?.getTime()) return { count: 0 };
        o.dispatchAfter = data.dispatchAfter;
        return { count: 1 };
      },
      update: async ({ where, data }: any) => {
        const o = orders.find((x) => x.id === where.id)!;
        o.dispatchAfter = data.dispatchAfter;
      },
    },
  };
  const ordersSvc = {
    dispatchToPoster: async (id: string) => {
      sent.push(id);
      if (slow) await new Promise<void>((r) => (release = r));
    },
  };
  const svc = new StatusPollerService(prisma as never, ordersSvc as never, {} as never);
  return {
    svc, now, orders, sent,
    slowPoster: () => (slow = true),
    finish: () => release(),
  };
}

test('медленный Poster: следующий круг крона не отправляет заказ второй раз', async () => {
  const s = setup();
  s.slowPoster();
  const first = s.svc.dispatchDue(s.now);
  await new Promise((r) => setImmediate(r));
  await s.svc.dispatchDue(s.now); // круг через 10 с, пока первый ждёт Poster
  s.finish();
  await first;
  assert.deepEqual(s.sent, ['o1'], 'ровно одна отправка');
  assert.equal(s.orders[0].dispatchAfter, null, 'срок снят после успешной отправки');
});

test('заказ, уже занятый другим контейнером, не отправляем', async () => {
  const s = setup();
  // Другой экземпляр успел сдвинуть срок между нашим чтением и захватом
  const stale = { ...s.orders[0] };
  s.orders[0].dispatchAfter = new Date(s.now.getTime() + DISPATCH_LEASE_MS);
  (s.svc as any).prisma.order.findMany = async () => [stale];
  await s.svc.dispatchDue(s.now);
  assert.deepEqual(s.sent, []);
});

test('отправка упала — заказ повторится после истечения захвата, а не потеряется', async () => {
  const s = setup();
  (s.svc as any).orders.dispatchToPoster = async () => {
    throw new Error('Poster недоступен');
  };
  await s.svc.dispatchDue(s.now);
  assert.equal(s.orders[0].dispatchAfter?.getTime(), s.now.getTime() + DISPATCH_LEASE_MS);
});

test('несколько заказов в одном круге уходят по разу', async () => {
  const s = setup(3);
  await s.svc.dispatchDue(s.now);
  await s.svc.dispatchDue(s.now);
  assert.deepEqual(s.sent, ['o1', 'o2', 'o3']);
});
