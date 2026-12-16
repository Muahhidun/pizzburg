import assert from 'node:assert/strict';
import test from 'node:test';
import { CourierScheduleService } from '../src/couriers/courier-schedule.service';

/**
 * Вызов на сегодня — для тех, кто не работает (Дом, 16.12.2026): Никита
 * на смене увидел вызов в приложении, нажал «смогу», и система решила, что
 * едет новый курьер.
 */

const ymd = (d: Date) => d.toLocaleDateString('en-CA', { timeZone: 'Asia/Almaty' });

function world(onShift: number) {
  const today = ymd(new Date());
  const tomorrow = ymd(new Date(Date.now() + 86_400_000));
  const calls = [
    { id: 'now', tenantId: 't', date: today, startHour: 12, endHour: 22, needed: 2, createdBy: 'Система: задержки', closedAt: null, responses: [] },
    { id: 'next', tenantId: 't', date: tomorrow, startHour: 16, endHour: 22, needed: 1, createdBy: 'Система', closedAt: null, responses: [] },
  ];
  const upserts: any[] = [];
  const prisma: any = {
    tenant: { findUnique: async () => ({ settings: { timezone: 'Asia/Almaty' }, slug: 'pizzburg' }) },
    courierCall: {
      findMany: async () => calls,
      findFirst: async ({ where }: any) => calls.find((c) => c.id === where.id) ?? null,
    },
    courierShift: { count: async () => onShift },
    courierCallResponse: { upsert: async (a: any) => upserts.push(a) },
  };
  const svc = new CourierScheduleService(prisma, {} as any, { register: () => undefined } as any, {} as any, {} as any, {} as any);
  return { svc, upserts, today };
}

test('на смене: вызов на сегодня в приложении не виден, на завтра — виден', async () => {
  const w = world(1);
  const list = await (w.svc as any).openCallsFor('t', 'nikita', w.today);
  assert.deepEqual(list.map((c: any) => c.id), ['next']);
  const free = world(0);
  assert.deepEqual((await (free.svc as any).openCallsFor('t', 'x', free.today)).map((c: any) => c.id), ['now', 'next']);
});

test('на смене «смогу» на сегодня не принимаем, «не смогу» — можно', async () => {
  const w = world(1);
  await assert.rejects(w.svc.respond('t', 'nikita', 'now', true), /уже на смене/);
  assert.equal(w.upserts.length, 0);
  await w.svc.respond('t', 'nikita', 'now', false);
  assert.equal(w.upserts.length, 1);
});
