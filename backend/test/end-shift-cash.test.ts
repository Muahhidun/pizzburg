import assert from 'node:assert/strict';
import test from 'node:test';
import { CourierAppService } from '../src/couriers/courier-app.service';

/**
 * Закрыть смену можно только после того, как кассир принял наличные
 * (Дом, 29.11.2026): иначе курьер уходит с деньгами, а утром — долг.
 */
function world(onHand: number) {
  const calls: string[] = [];
  const shift = { id: 's1', courierId: 'c1', endedAt: null as Date | null };
  const prisma: any = {
    courierShift: {
      findFirst: async () => (shift.endedAt ? null : shift),
      updateMany: async ({ data }: any) => {
        Object.assign(shift, data);
        calls.push('closed');
        return { count: 1 };
      },
    },
    deliveryTask: { findFirst: async () => null },
    courier: { update: async () => ({}) },
    deliveryTaskEvent: { create: async () => ({}) },
  };
  const cash: any = {
    onHand: async () => onHand,
    requestHandover: async () => calls.push('handover'),
    createSettlement: async () => calls.push('settlement'),
  };
  const svc = new CourierAppService(prisma, {} as any, {} as any, {} as any, cash, {} as any, {} as any);
  (svc as any).me = async () => ({ ok: true });
  const actor: any = { courier: { id: 'c1', telegramUserId: '5' }, tenantId: 't', tenantSlug: 'p', tenantSettings: {} };
  return { svc, actor, calls, shift };
}

test('наличные на руках — смена не закрывается, кассиру уходит «сдаёт»', async () => {
  const w = world(8520);
  await assert.rejects(w.svc.endShift(w.actor), /Сначала сдайте кассиру наличные 8\s520 ₸/);
  assert.deepEqual(w.calls, ['handover']);
  assert.equal(w.shift.endedAt, null);
});

test('наличных нет — смена закрывается и уходит расчёт', async () => {
  const w = world(0);
  await w.svc.endShift(w.actor);
  assert.deepEqual(w.calls, ['closed', 'settlement']);
});
