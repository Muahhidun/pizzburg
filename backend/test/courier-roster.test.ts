import assert from 'node:assert/strict';
import test from 'node:test';
import { CourierRosterService } from '../src/couriers/courier-roster.service';

/** «Касса» → «Курьеры»: кто на смене, кто отработал, кто не рассчитан */
const NOW = new Date('2026-11-28T14:00:00Z'); // 19:00 по Экибастузу
const at = (h: number) => new Date(Date.UTC(2026, 10, 28, h - 5));

function service() {
  const couriers = [
    { id: 'a', fullName: 'Марлен Ә.', phone: '+7701', selfieFileId: 'f1' },
    { id: 'b', fullName: 'Даурен К.', phone: '+7702', selfieFileId: null },
    { id: 'c', fullName: 'Ислам О.', phone: '+7703', selfieFileId: null },
  ];
  const prisma: any = {
    tenant: { findUnique: async () => ({ settings: {} }) },
    courier: {
      findMany: async ({ where }: any) =>
        where.status === 'ACTIVE'
          ? couriers
          : where.status === 'REJECTED'
          ? [{ id: 'x', fullName: 'Отклонён Зря', phone: '+7708', selfieFileId: null, approvedAt: at(13), approvedBy: 'Кассир' }]
          : [{ id: 'n', fullName: 'Новый Курьер', phone: '+7709', selfieFileId: 'f9', createdAt: at(12) }],
    },
    courierShift: {
      findMany: async () => [
        { courierId: 'a', startedAt: at(10), endedAt: null, state: 'ON_DELIVERY' },
        { courierId: 'b', startedAt: at(11), endedAt: at(16), state: 'AWAY' },
      ],
      groupBy: async () => [
        { courierId: 'a', _max: { startedAt: at(10) } },
        { courierId: 'b', _max: { startedAt: at(11) } },
        { courierId: 'c', _max: { startedAt: new Date('2026-11-20T05:00:00Z') } },
      ],
    },
    deliveryTask: { groupBy: async () => [{ courierId: 'a', _count: { _all: 12 } }, { courierId: 'b', _count: { _all: 7 } }] },
    courierPayoutLine: {
      findMany: async () => [
        ...Array.from({ length: 11 }, () => ({ courierId: 'a', type: 'DELIVERY', amount: 800, note: null })),
        { courierId: 'a', type: 'DELIVERY', amount: 1200, note: 'За железной дорогой' },
      ],
    },
    courierCashEntry: {
      findFirst: async ({ where }: any) =>
        where.courierId === 'a' ? { id: 'e1', claimedAmount: 15000, amount: -15000, createdAt: at(18) } : null,
    },
    courierSettlement: {
      findFirst: async ({ where }: any) =>
        where.courierId === 'b'
          ? { id: 's1', earned: 5600, cashHeld: 8000, courierPays: 2400, venuePays: 0, deliveries: 7 }
          : null,
    },
  };
  const cash: any = { unsettled: async () => ({ breakdown: null }), onHand: async (id: string) => ({ a: 15000, b: 8000, c: 0 } as any)[id], cardState: async () => ({ orders: [], amount: 0, pending: null }) };
  return new CourierRosterService(prisma, cash, {} as any, {} as any);
}

test('на смене, отработали, остальные и заявки', async () => {
  const r = await service().today('t', NOW);
  assert.deepEqual(r.onShift.map((c) => c.name), ['Марлен Ә.']);
  assert.equal(r.onShift[0].state, 'ON_DELIVERY');
  assert.equal(r.onShift[0].deliveriesToday, 12);
  assert.equal(r.onShift[0].earnedToday, 10_000);
  assert.match(r.onShift[0].breakdownToday!.replace(/\s/g, ' '), /^11 × 800 ₸ \+ 1 × 1 200 ₸ \(За железной дорогой\)$/);
  assert.equal(r.onShift[0].handover?.amount, 15000);
  assert.deepEqual(r.finished.map((c) => c.name), ['Даурен К.']);
  assert.equal(r.finished[0].settlement?.courierPays, 2400);
  assert.deepEqual(r.others.map((c) => c.name), ['Ислам О.']);
  assert.deepEqual(r.debts, []);
  assert.deepEqual(r.applications.map((a) => a.name), ['Новый Курьер']);
  assert.equal(r.applications[0].hasPhoto, true);
  assert.deepEqual(r.rejected.map((a) => [a.name, a.rejectedBy]), [['Отклонён Зря', 'Кассир']]);
});

test('итог для конца смены: кто не рассчитан и сколько наличных', async () => {
  const s = (await service().today('t', NOW)).summary;
  assert.equal(s.onShift, 1);
  assert.equal(s.worked, 2);
  assert.equal(s.deliveries, 19);
  assert.equal(s.cashOnHand, 23000);
  assert.deepEqual(
    s.open.map((o) => [o.name, o.cashOnHand, o.waiting]),
    [
      ['Марлен Ә.', 15000, true],
      ['Даурен К.', 8000, true],
    ],
  );
});

test('долги прошлых смен — наверх и в итог «не рассчитаны»', async () => {
  const svc: any = service();
  svc.cash = { unsettled: async () => ({ breakdown: null }), onHand: async (id: string) => ({ a: 0, b: 0, c: 8520 } as any)[id], cardState: async () => ({ orders: [], amount: 0, pending: null }) };
  const r = await svc.today('t', NOW);
  assert.deepEqual(r.debts.map((c: any) => [c.name, c.cashOnHand]), [['Ислам О.', 8520]]);
  assert.deepEqual(r.others, []);
  assert.ok(r.summary.open.some((o: any) => o.name === 'Ислам О.' && o.cashOnHand === 8520));
});
