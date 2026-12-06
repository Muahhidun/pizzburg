import assert from 'node:assert/strict';
import test from 'node:test';
import { DispatchBoardService } from '../src/couriers/dispatch-board.service';
import { buildDeliveryReport } from '../src/couriers/courier-report.service';

/**
 * Ручные статусы на планшете (25.11.2026): у планшета пропадал интернет,
 * курьеры забирали и отвозили заказы, а плитки так и висели «Новыми».
 */

function world(taskOver: Record<string, unknown> = {}, others: any[] = [], firstOverride?: string) {
  const task: any = {
    id: 'k',
    tenantId: 't',
    venueId: 'v',
    kind: 'DELIVERY',
    status: 'NEW',
    source: 'POSTER',
    courierId: null,
    shiftId: null,
    batchId: null,
    readyAt: null,
    assignedAt: null,
    pickedUpAt: null,
    cashToCollect: 5000,
    external: { label: '4321', items: [], refs: [] },
    ...taskOver,
  };
  const shifts: any[] = [
    { id: 's1', tenantId: 't', venueId: 'v', courierId: 'c1', endedAt: null, state: 'WAITING', courier: { id: 'c1', telegramUserId: 'tg1' } },
    { id: 's2', tenantId: 't', venueId: 'v', courierId: 'c2', endedAt: null, state: 'ASSIGNED', courier: { id: 'c2', telegramUserId: 'tg2' } },
  ];
  const payouts: any[] = [];
  const cash: any[] = [];
  const events: any[] = [];
  const sent: string[] = [];
  const match = (row: any, where: any) =>
    Object.entries(where).every(([k, v]: [string, any]) =>
      v && typeof v === 'object' && 'in' in v ? v.in.includes(row[k]) : row[k] === v,
    );
  const prisma: any = {
    tenant: { findUnique: async () => ({ settings: {} }) },
    deliveryTask: {
      findFirst: async () => task,
      findUnique: async () => ({ ...task, order: null }),
      findMany: async ({ where }: any) =>
        others.filter((o) => o.courierId === where.courierId && where.status.in.includes(o.status)),
      updateMany: async ({ where, data }: any) => {
        const other = others.find((o) => o.id === where.id);
        if (other) {
          Object.assign(other, data);
          return { count: 1 };
        }
        if (!match(task, where)) return { count: 0 };
        Object.assign(task, data);
        return { count: 1 };
      },
      // Сколько заказов в поездке (связке): из others с тем же batchId
      count: async ({ where }: any) =>
        where.batchId
          ? others.filter((o) => o.batchId === where.batchId).length + (others.some((o) => o.batchId === where.batchId && o.batchSeq === 2) ? 1 : 0)
          : match(task, where) ? 1 : 0,
    },
    courierShift: {
      findFirst: async ({ where }: any) => shifts.find((s) => s.id === where.id) ?? null,
      update: async ({ where, data }: any) => Object.assign(shifts.find((s) => s.id === where.id), data),
      updateMany: async ({ where, data }: any) => {
        const rows = shifts.filter((s) => match(s, where));
        rows.forEach((s) => Object.assign(s, data));
        return { count: rows.length };
      },
    },
    courier: { findUnique: async ({ where }: any) => shifts.find((s) => s.courierId === where.id)?.courier ?? null },
    courierPayoutLine: { createMany: async ({ data }: any) => payouts.push(...data) },
    courierCashEntry: { createMany: async ({ data }: any) => cash.push(...data) },
    deliveryTaskEvent: { create: async ({ data }: any) => events.push(data) },
  };
  prisma.$transaction = async (fn: any) => fn(prisma);
  const assignment: any = {
    sendToCourier: async (_t: string, chat: string, text: string) => sent.push(`${chat}: ${text}`),
    assignVenue: async () => 0,
    // Порядок связки по срокам: по умолчанию первым остаётся тот, что на руках
    reorderBatch: async (batchId: string) => ({ firstId: firstOverride ?? batchId }),
  };
  const device = { id: 'd', tenantId: 't', venueId: 'v', name: 'Раздача' } as any;
  return { service: new DispatchBoardService(prisma, assignment, {} as any), task, shifts, payouts, cash, events, sent, device };
}

test('«Забрал курьер…»: заказ в пути у выбранного, курьеру сообщение', async () => {
  const w = world();
  assert.deepEqual(await w.service.markPickedUp(w.device, 'k', 's1'), { status: 'PICKED_UP' });
  assert.equal(w.task.courierId, 'c1');
  assert.equal(w.task.shiftId, 's1');
  assert.equal(w.task.pickupMethod, 'DISPATCH');
  assert.ok(w.task.readyAt && w.task.pickedUpAt);
  assert.equal(w.shifts[0].state, 'ON_DELIVERY');
  assert.equal(w.events[0].type, 'PICKED_UP');
  assert.match(w.sent[0], /^tg1: .*вы везёте №4321/);
  // Начислений при «Забрал» нет — только при «Доставлен»
  assert.equal(w.payouts.length, 0);
});

test('«Забрал» другой курьер: назначенному «отбой», он снова в очереди', async () => {
  const w = world({ status: 'ASSIGNED', courierId: 'c2', shiftId: 's2' });
  await w.service.markPickedUp(w.device, 'k', 's1');
  assert.equal(w.task.courierId, 'c1');
  assert.equal(w.shifts[1].state, 'WAITING');
  assert.ok(w.sent.some((m) => m.startsWith('tg2: ↩️ №4321 забрал другой курьер')));
});

test('«Доставлен» из «Нового»: доставка и наличные — выбранному, очередь не трогаем', async () => {
  const w = world();
  assert.deepEqual(await w.service.markDelivered(w.device, 'k', 's1'), { status: 'DELIVERED' });
  assert.equal(w.task.status, 'DELIVERED');
  assert.equal(w.task.handoffMethod, 'DISPATCH');
  assert.equal(w.task.pickupMethod, 'DISPATCH');
  assert.equal(w.payouts.length, 1);
  assert.equal(w.payouts[0].courierId, 'c1');
  assert.deepEqual(
    w.cash.map((c) => [c.courierId, c.type, c.amount]),
    [['c1', 'COLLECTED', 5000]],
  );
  // Курьер стоял в очереди — место за ним
  assert.equal(w.shifts[0].state, 'WAITING');
  assert.match(w.sent[0], /засчитана.*Наличные/);
});

test('«Доставлен» у того, кто везёт: без выбора, курьер возвращается', async () => {
  const w = world({ status: 'PICKED_UP', courierId: 'c2', shiftId: 's2', pickupMethod: 'SCAN', pickedUpAt: new Date() });
  w.shifts[1].state = 'ON_DELIVERY';
  await w.service.markDelivered(w.device, 'k');
  assert.equal(w.task.courierId, 'c2');
  assert.equal(w.task.pickupMethod, 'SCAN');
  assert.equal(w.payouts[0].courierId, 'c2');
  assert.equal(w.shifts[1].state, 'RETURNING');
});

test('ручные статусы: без курьера, самовывоз, закрытый — ошибка', async () => {
  await assert.rejects(world().service.markDelivered(world().device, 'k'), /Выберите курьера/);
  const p = world({ kind: 'PICKUP' });
  await assert.rejects(p.service.markPickedUp(p.device, 'k', 's1'), /самовывоз/);
  const done = world({ status: 'FAILED' });
  await assert.rejects(done.service.markDelivered(done.device, 'k', 's1'), /закрыт/);
  const other = world({ status: 'PICKED_UP', courierId: 'c2', shiftId: 's2' });
  await assert.rejects(other.service.markPickedUp(other.device, 'k', 's1'), /другой курьер/);
});

test('отчёт: отметки раздачи считаются, но не портят сроки', () => {
  const at = (m: number) => new Date(2026, 10, 25, 12, m);
  const base = { kind: 'DELIVERY', status: 'DELIVERED', courierId: 'c1', courierName: 'Иван', batchId: null, scheduled: false, orderAt: at(0) };
  const r = buildDeliveryReport({
    from: new Date(2026, 10, 25),
    to: new Date(2026, 10, 26),
    now: at(59),
    tasks: [
      { ...base, id: 'a', number: '1', pickupMethod: 'SCAN', handoffMethod: 'BUTTON', readyAt: at(10), pickedUpAt: at(15), deliveredAt: at(35) },
      // Отметили через полчаса после доставки — время нажатия, не события
      { ...base, id: 'b', number: '2', pickupMethod: 'DISPATCH', handoffMethod: 'DISPATCH', readyAt: at(50), pickedUpAt: at(50), deliveredAt: at(50) },
    ],
    shifts: [],
    events: [],
    payouts: [],
  });
  assert.equal(r.summary.delivered, 2);
  assert.equal(r.summary.dispatchMarked, 1);
  assert.equal(r.summary.onWay.count, 1);
  assert.equal(r.summary.total.median, 35);
  assert.equal(r.byCourier[0].dispatchMarked, 1);
  assert.equal(r.list.find((x) => x.id === 'b')!.dispatchMarked, true);
});

// ─── Не больше двух заказов у курьера (Дом, 28.11.2026) ───────────

const carried = (id: string, label: string, over: Record<string, unknown> = {}) => ({
  id, courierId: 'c1', status: 'PICKED_UP', batchId: null, batchSeq: null, order: null,
  external: { label, items: [], refs: [] }, ...over,
});

test('«Забрал»: у курьера уже два заказа — третий не выдать', async () => {
  const w = world({}, [carried('a', '100'), carried('b', '101', { status: 'ASSIGNED' })]);
  await assert.rejects(w.service.markPickedUp(w.device, 'k', 's1'), /уже 2 заказа \(№100 и №101\).*Третий выдать нельзя/);
  assert.equal(w.task.status, 'NEW');
  assert.equal(w.sent.length, 0);
});

test('«Доставлен» из «Нового» тоже не обходит лимит', async () => {
  const w = world({}, [carried('a', '100'), carried('b', '101')]);
  await assert.rejects(w.service.markDelivered(w.device, 'k', 's1'), /Третий выдать нельзя/);
  assert.equal(w.payouts.length, 0);
});

test('«Забрал» к одному заказу в пути — вторым в связке, адрес после первого', async () => {
  const first = carried('a', '100');
  const w = world({}, [first]);
  await w.service.markPickedUp(w.device, 'k', 's1');
  assert.equal(w.task.status, 'PICKED_UP');
  assert.equal(first.batchId, 'a');
  assert.equal(first.batchSeq, 1);
  assert.equal(w.task.batchId, 'a');
  assert.equal(w.task.batchSeq, 2);
  assert.match(w.sent[0], /вторым\. Сначала доставьте №100/);
});

test('«Забрал» вторым, но по срокам новый выгоднее везти первым — курьеру так и пишем', async () => {
  const first = carried('a', '100');
  const w = world({}, [first], 'k');
  await w.service.markPickedUp(w.device, 'k', 's1');
  assert.match(w.sent[0], /сначала №\S+, потом №100/);
});

// Дом, 06.12.2026: связки по 3–4 заказа — «Забрал» нажимали по одному,
// пока курьер был в пути
test('«Забрал» к заказу, который курьер везёт больше 10 минут, — нельзя', async () => {
  const w = world({}, [carried('a', '100', { pickedUpAt: new Date(Date.now() - 25 * 60_000) })]);
  await assert.rejects(w.service.markPickedUp(w.device, 'k', 's1'), /забрал №100 25 мин назад и уже в пути/);
  assert.equal(w.task.status, 'NEW');
});

test('«Забрал» третьим в поездку, где уже была связка из двух, — нельзя', async () => {
  // №100 — второй в связке b1, первый уже доставлен
  const w = world({}, [carried('a', '100', { batchId: 'b1', batchSeq: 2, pickedUpAt: new Date() })]);
  await assert.rejects(w.service.markPickedUp(w.device, 'k', 's1'), /уже два заказа/);
});
