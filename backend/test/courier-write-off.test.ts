import assert from 'node:assert/strict';
import test from 'node:test';
import { CourierCashService } from '../src/couriers/courier-cash.service';

// Дом, 01.12.2026: с Дамиром и Бекарысом рассчитались вне системы
function world(openShifts = 0) {
  const lines = [
    { courierId: 'b', amount: 800, type: 'DELIVERY', settledAt: null as Date | null },
    { courierId: 'b', amount: 1600, type: 'DELIVERY', settledAt: null as Date | null },
  ];
  const cash: any[] = [{ courierId: 'b', amount: -7140, status: 'CONFIRMED' }];
  const sent: string[] = [];
  const prisma: any = {
    courier: { findFirst: async () => ({ id: 'b', fullName: 'Даутов Бекарыс', telegramUserId: '1' }) },
    courierShift: { count: async () => openShifts },
    courierPayoutLine: {
      aggregate: async () => ({ _sum: { amount: lines.filter((l) => !l.settledAt).reduce((a, l) => a + l.amount, 0) } }),
      count: async () => lines.filter((l) => !l.settledAt).length,
      updateMany: async ({ data }: any) => (lines.forEach((l) => (l.settledAt ??= data.settledAt)), { count: 2 }),
    },
    courierCashEntry: {
      aggregate: async () => ({ _sum: { amount: cash.reduce((a, c) => a + c.amount, 0) } }),
      create: async ({ data }: any) => cash.push(data),
    },
    courierSettlement: { updateMany: async () => ({ count: 0 }) },
  };
  prisma.$transaction = async (fn: any) => fn(prisma);
  const assignment: any = { sendToCourier: async (_t: string, _c: string, text: string) => sent.push(text) };
  const service = new CourierCashService(prisma, {} as any, { register: () => undefined } as any, assignment, {} as never);
  return { service, lines, cash, sent };
}

test('списать старое: выплаты закрыты, наличные обнулены, курьеру не пишем', async () => {
  const w = world();
  const r = await w.service.writeOffOld('t', 'b', 'Дом');
  assert.deepEqual(r, { earned: 2400, cash: -7140 });
  assert.ok(w.lines.every((l) => l.settledAt));
  assert.equal(w.cash.reduce((a, c) => a + c.amount, 0), 0);
  assert.equal(w.sent.length, 0);
});

test('курьер на смене — списывать нельзя', async () => {
  await assert.rejects(world(1).service.writeOffOld('t', 'b', 'Дом'), /на смене/);
});
