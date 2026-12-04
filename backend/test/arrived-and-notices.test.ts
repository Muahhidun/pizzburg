import assert from 'node:assert/strict';
import test from 'node:test';
import { arrivalCheck } from '../src/couriers/courier-app.service';
import { CustomerNoticesService } from '../src/couriers/customer-notices.service';
import { taskAlert } from '../src/couriers/courier-alerts.service';
import { arrivalStats } from '../src/couriers/courier-report.service';
import { COURIER_DEFAULTS } from '../src/couriers/courier-settings';

// Экибастуз: дом клиента и точка в ~100 и ~400 м от него
const HOME = { lat: 51.7236, lng: 75.3226 };
const NEAR = { lat: 51.7245, lng: 75.3226 };
const FAR = { lat: 51.7272, lng: 75.3226 };

test('«Я на месте»: в 150 м засчитываем, в 400 м — нет', () => {
  const near = arrivalCheck(NEAR, HOME, 150);
  assert.equal(near.ok, true);
  assert.equal(near.verified, true);
  assert.ok(near.distanceM! > 90 && near.distanceM! < 110);
  const far = arrivalCheck(FAR, HOME, 150);
  assert.equal(far.ok, false);
  assert.ok(far.distanceM! > 350);
});

test('«Я на месте»: адрес без координат — засчитываем без проверки', () => {
  assert.deepEqual(arrivalCheck(FAR, { lat: undefined } as any, 150), { ok: true, verified: false, distanceM: null });
  assert.deepEqual(arrivalCheck(FAR, null, 150), { ok: true, verified: false, distanceM: null });
});

test('курьер на месте — «долго в пути» не шлём', () => {
  const now = new Date('2026-11-28T13:00:00Z');
  const t = {
    kind: 'DELIVERY' as const,
    status: 'PICKED_UP' as const,
    createdAt: new Date(now.getTime() - 50 * 60_000),
    pickedUpAt: new Date(now.getTime() - 30 * 60_000),
    order: { createdAt: new Date(now.getTime() - 50 * 60_000), scheduledAt: null },
  };
  const none = { waitingCouriers: 0, firstWaitingSince: null };
  assert.equal(taskAlert(t, none, COURIER_DEFAULTS, now), 'ON_WAY');
  assert.equal(taskAlert({ ...t, arrivedAt: new Date(now.getTime() - 5 * 60_000) }, none, COURIER_DEFAULTS, now), null);
});

test('отчёт: езда до «Я на месте» и ожидание после', () => {
  const T = (m: number) => new Date(Date.UTC(2026, 10, 28, 13, m));
  const task: any = {
    id: 'a', kind: 'DELIVERY', status: 'DELIVERED', pickupMethod: 'SCAN', handoffMethod: 'BUTTON',
    pickedUpAt: T(0), deliveredAt: T(17),
  };
  const s = arrivalStats([task, { ...task, id: 'b' }], [
    { type: 'ARRIVED', courierId: 'c', taskId: 'a', at: T(9) },
    { type: 'ARRIVE_REJECTED', courierId: 'c', taskId: 'b', at: T(5) },
  ]);
  assert.equal(s.marked, 1);
  assert.equal(s.of, 2);
  assert.equal(s.rejected, 1);
  assert.equal(s.drive.median, 9);
  assert.equal(s.wait.median, 8);
});

// ─── Статусы клиенту ─────────────────────────────────────────────

function world(tasks: any[], orderStatus = 'ACCEPTED', settings: any = {}) {
  const moves: string[] = [];
  const events: string[] = [];
  const orders_: Record<string, string> = {};
  const status = (id: string) => orders_[id] ?? orderStatus;
  const order = { set status(v: string) { orders_['o-a'] = v; } } as any;
  const prisma: any = {
    deliveryTask: {
      findUnique: async ({ where }: any) => {
        const t = tasks.find((x) => x.id === where.id);
        return t ? { tenantId: 't', kind: 'DELIVERY', orderId: `o-${t.id}`, tenant: { settings }, ...t } : null;
      },
      findMany: async ({ where }: any) =>
        tasks.filter((t) => t.batchId === where.batchId && t.status === where.status && t.batchSeq > where.batchSeq.gt),
      count: async ({ where }: any) =>
        tasks.filter((t) => t.batchId === where.batchId && t.batchSeq < where.batchSeq.lt && where.status.in.includes(t.status)).length,
    },
    order: { findUnique: async ({ where }: any) => ({ status: status(where.id) }) },
  };
  const orders: any = {
    setStatus: async (id: string, next: string, _t: string, opts: any) => {
      moves.push(`${id}:${next}:${opts?.notify === false ? 'тихо' : 'громко'}`);
      orders_[id] = next;
    },
  };
  const notifications: any = {
    sendOrderEvent: async (id: string, build: any, data: any) => events.push(`${id}:${data.type}:${build('ru').title}`),
    sendOrderStatus: async (id: string, status: string) => events.push(`${id}:${status}`),
  };
  return { s: new CustomerNoticesService(prisma, orders, notifications), moves, events, tasks, order };
}

test('«Готов» на раздаче уведомляет клиента доставки, пока заказ ждёт выезда', async () => {
  const w = world([
    { id: 'a', status: 'ASSIGNED' },
    { id: 'b', status: 'NEW' },
    { id: 'c', status: 'READY', kind: 'PICKUP' },
    { id: 'external', status: 'READY', orderId: null },
  ]);
  for (const task of w.tasks) await w.s.ready(task.id);
  w.order.status = 'ON_WAY';
  await w.s.ready('a');
  assert.deepEqual(w.events, ['o-a:READY']);
  assert.deepEqual(w.moves, []);
});

test('«Забрал» одиночный — клиенту «едет к вам»', async () => {
  const w = world([{ id: 'a', status: 'PICKED_UP', batchId: null, batchSeq: null }]);
  await w.s.pickedUp(['a']);
  assert.deepEqual(w.moves, ['o-a:ON_WAY:громко']);
});

test('связка: второму «едет к вам» только после «Доставлен» по первому', async () => {
  const w = world([
    { id: 'a', status: 'PICKED_UP', batchId: 'b', batchSeq: 1 },
    { id: 'c', status: 'PICKED_UP', batchId: 'b', batchSeq: 2 },
  ]);
  await w.s.pickedUp(['a', 'c']);
  assert.deepEqual(w.moves, ['o-a:ON_WAY:громко']);
  w.tasks[0].status = 'DELIVERED';
  w.order.status = 'ON_WAY';
  await w.s.closed('a');
  assert.deepEqual(w.moves.slice(1), ['o-a:DELIVERED:тихо', 'o-c:ON_WAY:громко']);
});

test('касса ещё не приняла — принимаем молча, потом «едет»', async () => {
  const w = world([{ id: 'a', status: 'PICKED_UP', batchId: null, batchSeq: null }], 'NEW');
  await w.s.pickedUp(['a']);
  assert.deepEqual(w.moves, ['o-a:ACCEPTED:тихо', 'o-a:ON_WAY:громко']);
});

test('«Я на месте» — громкое уведомление без смены статуса', async () => {
  const w = world([{ id: 'a', status: 'PICKED_UP', batchId: null, batchSeq: null }]);
  await w.s.arrived('a');
  assert.deepEqual(w.events, ['o-a:order_courier_arrived:Курьер приехал']);
  assert.deepEqual(w.moves, []);
});

test('выключено в настройках — клиенту ничего', async () => {
  const w = world([{ id: 'a', status: 'PICKED_UP', batchId: null, batchSeq: null }], 'ACCEPTED', { couriers: { customerNotices: false } });
  await w.s.pickedUp(['a']);
  await w.s.arrived('a');
  assert.deepEqual([...w.moves, ...w.events], []);
});
