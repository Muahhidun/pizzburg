import assert from 'node:assert/strict';
import test from 'node:test';
import { CourierRosterService } from '../src/couriers/courier-roster.service';

/** «Удалить курьера» — отключить, история остаётся (Дом, 13.12.2026) */

function world(o: { open?: number; cash?: number; settlement?: number; card?: number } = {}) {
  const courier: any = { id: 'c1', tenantId: 't', status: 'ACTIVE', isCore: true, weeklyTemplate: { mon: [10, 22] } };
  const entries: any[] = [
    { courierId: 'c1', date: '2026-12-12', status: 'CONFIRMED' },
    { courierId: 'c1', date: '2026-12-14', status: 'CONFIRMED' },
  ];
  const prisma: any = {
    courier: { findFirst: async () => courier, update: ({ data }: any) => Object.assign(courier, data) },
    courierShift: { count: async () => o.open ?? 0 },
    courierSettlement: { count: async () => o.settlement ?? 0 },
    tenant: { findUnique: async () => ({ settings: {} }) },
    courierScheduleEntry: {
      updateMany: ({ where, data }: any) =>
        entries.filter((e) => e.date >= where.date.gte && e.status !== 'CANCELLED').forEach((e) => Object.assign(e, data)),
    },
    $transaction: async (ops: any[]) => ops,
  };
  const cash: any = {
    onHand: async () => o.cash ?? 0,
    cardState: async () => ({ orders: [], amount: o.card ?? 0, pending: null }),
  };
  const svc = new CourierRosterService(prisma, cash, {} as any, {} as any);
  return { svc, courier, entries };
}

test('в архив: отключён, будущие дни сняты, прошлые остались', async () => {
  const w = world();
  await w.svc.remove('t', 'c1', 'Дом', new Date('2026-12-13T08:00:00Z'));
  assert.equal(w.courier.status, 'DISABLED');
  assert.deepEqual(w.entries.map((e) => e.status), ['CONFIRMED', 'CANCELLED']);
});

test('с открытой сменой, наличными, расчётом или несверенной картой — нельзя', async () => {
  await assert.rejects(world({ open: 1 }).svc.remove('t', 'c1', 'Дом'), /на смене/);
  await assert.rejects(world({ cash: 1450 }).svc.remove('t', 'c1', 'Дом'), /наличные/);
  await assert.rejects(world({ settlement: 1 }).svc.remove('t', 'c1', 'Дом'), /расчёт/);
  await assert.rejects(world({ card: 3290 }).svc.remove('t', 'c1', 'Дом'), /картой/);
});

test('в архиве «основной» и неделя остаются — вернём как было', async () => {
  const w = world();
  await w.svc.remove('t', 'c1', 'Дом', new Date('2026-12-13T08:00:00Z'));
  assert.equal(w.courier.isCore, true);
  assert.deepEqual(w.courier.weeklyTemplate, { mon: [10, 22] });
});
