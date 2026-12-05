import assert from 'node:assert/strict';
import test from 'node:test';
import { bestPartner, detourKm, distanceKm, pickHolder, routeOrder, streetHouseOf } from '../src/couriers/batching';
import { nextInBatch } from '../src/couriers/courier-app.service';
import { departmentOf, otherDepartments } from '../src/couriers/dispatch-board.service';

// Раздача и точки вокруг: ~0,009° широты ≈ 1 км
const V = { lat: 51.72, lng: 75.32 };
const north1 = { lat: 51.729, lng: 75.32 }; // 1 км на север
const north2 = { lat: 51.738, lng: 75.321 }; // 2 км на север
const south1 = { lat: 51.711, lng: 75.32 }; // 1 км на юг
const east1 = { lat: 51.72, lng: 75.3345 }; // 1 км на восток

test('расстояние по прямой', () => {
  assert.ok(Math.abs(distanceKm(V, north1) - 1) < 0.02);
  assert.equal(distanceKm(V, V), 0);
});

test('в одну сторону — крюк почти нулевой, в разные — большой', () => {
  assert.ok(detourKm(V, north1, north2) < 0.2);
  // Север и юг: круг 4 км против 2 км поездки к дальнему
  assert.ok(Math.abs(detourKm(V, north1, south1) - 2) < 0.05);
  // Север и восток (под прямым углом) — тоже не по пути
  assert.ok(detourKm(V, north1, east1) > 0.5);
});

test('крюк не зависит от того, какой заказ первый', () => {
  assert.ok(Math.abs(detourKm(V, north1, north2) - detourKm(V, north2, north1)) < 1e-9);
});

test('напарник: ближайший по крюку, только в пределах лимита и с координатами', () => {
  const cands = [
    { id: 'south', point: south1 },
    { id: 'none', point: null },
    { id: 'far-north', point: north2 },
    { id: 'east', point: east1 },
  ];
  assert.equal(bestPartner(V, north1, cands, 1.5)?.item.id, 'far-north');
  assert.equal(bestPartner(V, north1, [cands[0], cands[1]], 1.5), null);
  // С лимитом 0 связок нет вовсе, кроме совпадающих точек
  assert.equal(bestPartner(V, north1, [cands[3]], 0), null);
});

test('кому вторым: в любую сторону — меньший крюк, потом без координат', () => {
  const near = { id: 'near', point: north2 };
  const opposite = { id: 'opp', point: south1 };
  const blind = { id: 'blind', point: null };
  assert.equal(pickHolder(V, north1, [opposite, near], 1.5, true)?.item.id, 'near');
  assert.equal(pickHolder(V, north1, [opposite], 1.5, true)?.item.id, 'opp');
  assert.equal(pickHolder(V, north1, [opposite], 1.5, false), null);
  assert.deepEqual(pickHolder(V, null, [opposite, blind], 1.5, true), { item: blind, detourKm: null });
  assert.equal(pickHolder(null, north1, [opposite], 1.5, true)?.item.id, 'opp');
  assert.equal(pickHolder(V, north1, [], 1.5, true), null);
});

test('улица и дом из адреса точки', () => {
  assert.deepEqual(streetHouseOf('Экибастуз, Ауэзова 47Б, ТРЦ'), { street: 'Ауэзова', house: '47Б' });
  assert.deepEqual(streetHouseOf('Ауэзова 47б'), { street: 'Ауэзова', house: '47б' });
  assert.deepEqual(streetHouseOf('Экибастуз, улица Мáшхур Жусупа 12/1'), {
    street: 'улица Мáшхур Жусупа',
    house: '12/1',
  });
  assert.equal(streetHouseOf('Экибастуз'), null);
});

test('адрес второго заказа связки скрыт, пока первый в пути', () => {
  const a = { id: 'a', status: 'PICKED_UP', batchId: 'b1', batchSeq: 1 };
  const b = { id: 'b', status: 'PICKED_UP', batchId: 'b1', batchSeq: 2 };
  const solo = { id: 's', status: 'PICKED_UP', batchId: null, batchSeq: null };
  assert.equal(nextInBatch(b, [a, b]), a);
  assert.equal(nextInBatch(a, [a, b]), null);
  assert.equal(nextInBatch(solo, [solo]), null);
  // Первый доставлен — в списке активных его уже нет
  assert.equal(nextInBatch(b, [b]), null);
});

const depts = { mainId: 'pb', names: new Map([['pb', 'Основной'], ['sun', 'Sunday']]) };
const item = (dept: string | null, qty = 1, isUnavailable = false) => ({
  qty,
  isUnavailable,
  product: dept ? { posterAccountId: dept } : null,
});

test('отдел позиции: основной и без товара не помечаются', () => {
  assert.equal(departmentOf(item('sun'), depts), 'Sunday');
  assert.equal(departmentOf(item('pb'), depts), null);
  assert.equal(departmentOf(item(null), depts), null);
  // Один отдел у тенанта — меток нет
  assert.equal(departmentOf(item('sun'), { mainId: 'sun', names: new Map([['sun', 'Sunday']]) }), null);
});

test('плитка: сколько позиций Sunday и весь ли заказ из Sunday', () => {
  assert.deepEqual(otherDepartments([item('pb'), item('sun', 2), item('sun')], depts), [
    { name: 'Sunday', count: 3, only: false },
  ]);
  assert.deepEqual(otherDepartments([item('sun'), item('pb', 1, true)], depts), [
    { name: 'Sunday', count: 1, only: true },
  ]);
  assert.deepEqual(otherDepartments([item('pb')], depts), []);
});

// ─── Назначение со связками на памяти ───────────────────────────────

import { AssignmentService } from '../src/couriers/assignment.service';

function matches(row: any, where: any = {}): boolean {
  return Object.entries(where).every(([k, v]: [string, any]) => {
    if (k === 'courier') return true; // статус курьера в фикстуре всегда ACTIVE
    if (v && typeof v === 'object' && !(v instanceof Date)) {
      if ('in' in v) return v.in.includes(row[k]);
      if ('not' in v) return row[k] !== v.not;
      if ('lt' in v) return row[k] != null && row[k] < v.lt;
      return true;
    }
    return row[k] === v;
  });
}

function world(points: Record<string, { lat: number; lng: number }>, waiting = 1, settings: any = {}) {
  const tasks: any[] = [];
  const shifts: any[] = [];
  const events: any[] = [];
  const sent: string[] = [];
  for (let i = 0; i < waiting; i++) {
    shifts.push({ id: `s${i}`, venueId: 'v', courierId: `c${i}`, state: 'WAITING', endedAt: null, queuedAt: i, scheduled: false });
  }
  const sortBy = (rows: any[], key: string) => [...rows].sort((a, b) => (a[key] < b[key] ? -1 : a[key] > b[key] ? 1 : 0));
  const prisma: any = {
    venue: {
      findUnique: async () => ({ address: 'Экибастуз, Ауэзова 47Б', lat: V.lat, lng: V.lng, tenant: { slug: 'x', settings: { couriers: settings } } }),
    },
    deliveryTask: {
      findFirst: async ({ where }: any) => sortBy(tasks.filter((t) => matches(t, where)), 'readyAt')[0] ?? null,
      findMany: async ({ where }: any) =>
        sortBy(tasks.filter((t) => matches(t, where)), 'readyAt').map((t) => ({ ...t, order: t.order })),
      findUnique: async () => null, // уведомления в тесте не нужны
      updateMany: async ({ where, data }: any) => {
        const rows = tasks.filter((t) => matches(t, where));
        rows.forEach((t) => Object.assign(t, data));
        return { count: rows.length };
      },
    },
    courierShift: {
      findFirst: async ({ where }: any) => sortBy(shifts.filter((s) => matches(s, where)), 'queuedAt')[0] ?? null,
      findMany: async ({ where }: any) =>
        shifts
          .filter((s) => matches(s, where))
          .map((s) => ({ ...s, tasks: tasks.filter((t) => t.shiftId === s.id && ['ASSIGNED', 'PICKED_UP'].includes(t.status)) })),
      updateMany: async ({ where, data }: any) => {
        const rows = shifts.filter((s) => matches(s, where));
        rows.forEach((s) => Object.assign(s, data));
        return { count: rows.length };
      },
    },
    deliveryTaskEvent: { create: async ({ data }: any) => events.push(data) },
    tenant: { findUnique: async () => ({ slug: 'x' }) },
    $transaction: async (fn: any) => fn(prisma),
  };
  const geo: any = { coordsOf: async () => null };
  const telegram: any = { call: async (_t: string, _m: string, p: any) => (sent.push(p.text), {}) };
  const service = new AssignmentService(prisma, telegram, geo);
  // orderedAt — когда оформлен (по умолчанию за 20 минут до «Готов»)
  const ready = (id: string, minute: number, orderedAt = minute - 20) =>
    tasks.push({
      id, tenantId: 't', venueId: 'v', kind: 'DELIVERY', status: 'READY', courierId: null, shiftId: null,
      batchId: null, batchSeq: null, readyAt: new Date(T(minute)),
      order: { number: id, createdAt: new Date(T(orderedAt)), address: { street: 's', house: '1', ...points[id] } },
    });
  return { service, tasks, shifts, events, ready };
}
const T = (m: number) => 1_800_000_000_000 + m * 60_000;

test('один курьер, два заказа почти одного времени в одну сторону → связка, ближний по пути первым', async () => {
  const w = world({ a: north2, b: north1 });
  w.ready('a', 0);
  w.ready('b', 1);
  assert.equal(await w.service.assignVenue('v'), 2);
  const [a, b] = w.tasks;
  assert.equal(a.courierId, 'c0');
  assert.equal(b.courierId, 'c0');
  assert.equal(a.batchId, 'a');
  assert.equal(b.batchId, 'a');
  // Оба не горят: ближний по пути, дальнему это стоит только остановки
  assert.equal(b.batchSeq, 1);
  assert.equal(a.batchSeq, 2);
});

test('дальний горит, у ближнего запас → дальний первым, ближний на обратном пути', async () => {
  const w = world({ a: north2, b: north1 });
  w.ready('a', 0, -52); // дальний: срок через 8 минут
  w.ready('b', 1, 0); // ближний: только что оформлен
  assert.equal(await w.service.assignVenue('v', new Date(T(1))), 2);
  const [a, b] = w.tasks;
  assert.equal(a.batchSeq, 1);
  assert.equal(b.batchSeq, 2);
});

test('«только в одну сторону»: заказы в разные стороны не связываются', async () => {
  const w = world({ a: north1, b: south1 }, 1, { batchAnyDirection: false });
  w.ready('a', 0);
  w.ready('b', 1);
  assert.equal(await w.service.assignVenue('v'), 1);
  assert.equal(w.tasks[1].status, 'READY');
  assert.equal(w.tasks[0].batchId, null);
});

test('по умолчанию (с 28.11.2026): в разные стороны не связываем, неизвестное направление — как раньше', async () => {
  const w = world({ a: north1, b: south1 });
  w.ready('a', 0);
  w.ready('b', 1); // в другую сторону — ждёт следующего курьера
  w.ready('c', 2); // адрес без координат — вторым, как раньше
  assert.equal(await w.service.assignVenue('v'), 2);
  assert.equal(w.tasks[1].status, 'READY');
  assert.equal(w.tasks[2].batchId, 'a');
});

test('Дом, 28.11: 1-й и 3-й на север, 2-й и 4-й на юг — два курьера едут каждый в свою сторону', async () => {
  const w = world({ a: north1, b: south1, c: north2, d: south1 }, 2);
  for (const [i, id] of ['a', 'b', 'c', 'd'].entries()) w.ready(id, i);
  assert.equal(await w.service.assignVenue('v'), 4);
  const [a, b, c, d] = w.tasks;
  assert.equal(c.courierId, a.courierId);
  assert.equal(d.courierId, b.courierId);
  assert.notEqual(a.courierId, b.courierId);
});

test('«в любую сторону», если включить: связка и без координат', async () => {
  const any = { batchAnyDirection: true };
  const w = world({ a: north1, b: south1 }, 1, any);
  w.ready('a', 0);
  w.ready('b', 1);
  w.ready('c', 2); // адрес без координат
  const w2 = world({ a: north1, b: south1 }, 2, any);
  w2.ready('a', 0);
  w2.ready('b', 1);
  w2.ready('c', 2);
  w2.ready('d', 3);
  assert.equal(await w.service.assignVenue('v'), 2);
  assert.equal(w.tasks[1].batchId, 'a');
  assert.equal(w.tasks[2].status, 'READY');
  // Два курьера: каждому по одному, оставшиеся — вторыми, в том числе без координат
  assert.equal(await w2.service.assignVenue('v'), 4);
  assert.deepEqual(w2.tasks.map((t) => t.courierId), ['c0', 'c1', 'c0', 'c1']);
});

test('первыми раздаются опоздавшие, а не раньше собранные', async () => {
  const w = world({ a: north1, b: north1, c: north1 });
  w.ready('a', 0, -5); // собран раньше всех, но оформлен 5 минут назад
  w.ready('b', 1, -40); // оформлен 40 минут назад — опаздывает сильнее всех
  w.ready('c', 2, -20);
  assert.equal(await w.service.assignVenue('v'), 2);
  const [a, b, c] = w.tasks;
  assert.equal(b.courierId, 'c0');
  assert.equal(c.courierId, 'c0');
  assert.equal(a.status, 'READY');
  assert.equal(b.batchSeq, 1); // опоздавший везут первым
  assert.equal(c.batchSeq, 2);
});

test('4 готовых, курьеров нет; пришёл курьер — сразу 2 заказа, следующий — ещё 2', async () => {
  // Адреса без координат, как у большинства заказов старого приложения
  const w = world({}, 0);
  for (const [i, id] of ['a', 'b', 'c', 'd'].entries()) w.ready(id, i);
  assert.equal(await w.service.assignVenue('v'), 0);
  const arrive = async (n: number) => {
    w.shifts.push({ id: `s${n}`, venueId: 'v', courierId: `c${n}`, state: 'WAITING', endedAt: null, queuedAt: n, scheduled: false });
    return w.service.assignVenue('v');
  };
  assert.equal(await arrive(0), 2);
  assert.deepEqual(w.tasks.map((t) => t.courierId), ['c0', 'c0', null, null]);
  assert.equal(await arrive(1), 2);
  assert.deepEqual(w.tasks.map((t) => t.courierId), ['c0', 'c0', 'c1', 'c1']);
  assert.deepEqual(w.tasks.map((t) => t.batchSeq), [1, 2, 1, 2]);

  // «В одну сторону», но направление неизвестно — так же, по два
  const strict = world({}, 0, { batchAnyDirection: false });
  for (const [i, id] of ['a', 'b', 'c', 'd'].entries()) strict.ready(id, i);
  strict.shifts.push({ id: 's0', venueId: 'v', courierId: 'c0', state: 'WAITING', endedAt: null, queuedAt: 0, scheduled: false });
  assert.equal(await strict.service.assignVenue('v'), 2);
});

// Решение «вторым сейчас или ждать курьера, который едет назад»: срок 60 мин,
// сборы 4, поездка 15, переезд ко второму 8, дорога назад 10
function withReturning(...deliveredAtMin: number[]) {
  const w = world({}, 1);
  deliveredAtMin.forEach((m, i) =>
    w.shifts.push({ id: `r${i}`, venueId: 'v', courierId: `r${i}`, state: 'RETURNING', endedAt: null, queuedAt: 100 + i, scheduled: false, lastDeliveredAt: new Date(T(m)) }),
  );
  return w;
}

test('оба варианта вовремя — заказ ждёт курьера, который едет назад', async () => {
  const w = withReturning(-2); // отвёз 2 минуты назад
  w.ready('a', 0, -30);
  w.ready('b', 0, -25); // так ~52 мин, со следующим тоже ~52 — оба в срок
  assert.equal(await w.service.assignVenue('v', new Date(T(0))), 1);
  assert.equal(w.tasks[1].status, 'READY');
});

test('со следующим опоздаем, а вторым успеваем — отдаём вторым', async () => {
  const w = withReturning(0);
  w.ready('a', 0, -40);
  w.ready('b', 0, -32); // срок через 28: вторым ~27, со следующим ~29
  assert.equal(await w.service.assignVenue('v', new Date(T(0))), 2);
  assert.equal(w.tasks[1].courierId, 'c0');
});

test('опаздываем в обоих вариантах — что раньше, при равенстве сейчас', async () => {
  const w = withReturning(-2);
  w.ready('a', 0, -45);
  w.ready('b', 0, -40); // оба ~67 мин
  assert.equal(await w.service.assignVenue('v', new Date(T(0))), 2);
});

test('3 готовых, двое едут назад: приехавшему один, остальные ждут своих', async () => {
  const w = withReturning(-1, -3);
  w.ready('a', 0, -10);
  w.ready('b', 0, -8);
  w.ready('c', 0, -6);
  assert.equal(await w.service.assignVenue('v', new Date(T(0))), 1);
  assert.deepEqual(w.tasks.map((t) => t.status), ['ASSIGNED', 'READY', 'READY']);
});

test('кто ещё везёт заказ, следующим не считается', async () => {
  const w = world({}, 1);
  w.shifts.push({ id: 'd', venueId: 'v', courierId: 'd', state: 'ON_DELIVERY', endedAt: null, queuedAt: 50, scheduled: false });
  w.ready('a', 0, -10);
  w.ready('b', 0, -8);
  assert.equal(await w.service.assignVenue('v', new Date(T(0))), 2);
});

test('предзаказ на 11:00 уходит раньше обычного заказа из 10:40', async () => {
  const w = world({}, 1);
  w.ready('a', 0, -20); // обычный, оформлен 20 минут назад: срок через 40
  w.ready('pre', 0, -120); // предзаказ, оформлен давно, клиент ждёт через 20
  w.tasks[1].order.scheduledAt = new Date(T(20));
  w.ready('b', 0, -15);
  assert.equal(await w.service.assignVenue('v', new Date(T(0))), 2);
  const [a, pre, b] = w.tasks;
  assert.equal(pre.courierId, 'c0');
  assert.equal(pre.batchSeq, 1); // срок раньше — везут первым
  assert.equal(a.batchSeq, 2);
  assert.equal(b.status, 'READY');
});

test('при двух свободных курьерах связки нет: каждому по заказу', async () => {
  const w = world({ a: north2, b: north1 }, 2);
  w.ready('a', 0);
  w.ready('b', 1);
  assert.equal(await w.service.assignVenue('v'), 2);
  assert.equal(w.tasks[0].courierId, 'c0');
  assert.equal(w.tasks[1].courierId, 'c1');
  assert.equal(w.tasks[0].batchId, null);
});

test('третий заказ в связку не попадает: не больше двух', async () => {
  const w = world({ a: north2, b: north1, c: north1 });
  w.ready('a', 0);
  w.ready('b', 1);
  w.ready('c', 2);
  assert.equal(await w.service.assignVenue('v'), 2);
  assert.equal(w.tasks[2].status, 'READY');
});

test('«Уехал»: назначенная связка возвращается в «Готов», курьер вне очереди', async () => {
  const w = world({ a: north2, b: north1 });
  w.ready('a', 0);
  w.ready('b', 1);
  await w.service.assignVenue('v');
  const prisma: any = (w.service as any).prisma;
  prisma.courierShift.findUnique = async () => ({
    ...w.shifts[0],
    tenantId: 't',
    courier: { telegramUserId: '1' },
    tasks: w.tasks.filter((t) => t.status === 'ASSIGNED').map((t) => ({ ...t, order: { number: t.id === 'a' ? 101 : 102 } })),
  });
  prisma.deliveryTask.count = async () => 0;
  const released = await w.service.releaseShift('s0', 'COURIER_LEFT', 'DEVICE:d');
  assert.deepEqual(released, ['101', '102']);
  assert.equal(w.shifts[0].state, 'AWAY');
  for (const t of w.tasks) {
    assert.equal(t.status, 'READY');
    assert.equal(t.courierId, null);
    assert.equal(t.batchId, null);
  }
  assert.ok(w.events.some((e) => e.type === 'COURIER_LEFT'));
});

// ─── Ночное автозакрытие смен ───────────────────────────────────────

import { CourierCashService } from '../src/couriers/courier-cash.service';
import { courierSettings } from '../src/couriers/courier-settings';

test('автозакрытие: закрывает открытые смены, расчёт с пометкой AUTO', async () => {
  const shifts = [
    { id: 's1', courierId: 'c1', endedAt: null, courier: { id: 'c1', telegramUserId: '1' } },
    { id: 's2', courierId: 'c2', endedAt: null, courier: { id: 'c2', telegramUserId: '2' } },
  ];
  let where: any = null;
  const prisma: any = {
    courierShift: {
      findMany: async (q: any) => ((where = q.where), shifts),
      updateMany: async ({ where: w, data }: any) => {
        const s = shifts.find((x) => x.id === w.id)!;
        if (s.endedAt) return { count: 0 };
        Object.assign(s, data);
        return { count: 1 };
      },
    },
    courier: { update: async () => ({}) },
    deliveryTaskEvent: { create: async () => ({}) },
  };
  const sent: string[] = [];
  const assignment: any = { sendToCourier: async (_t: string, _c: string, text: string) => sent.push(text) };
  const updates: any = { register: () => undefined };
  const cash = new CourierCashService(prisma, {} as any, updates, assignment, {} as never);
  const settled: string[] = [];
  (cash as any).createSettlement = async (_t: string, c: any, _s: string, by: string) => {
    settled.push(`${c.id}:${by}`);
    return c.id === 'c1' ? { id: 'st1' } : null;
  };
  assert.equal(await cash.autoCloseShifts('t1', new Date(T(0))), 2);
  assert.deepEqual(settled, ['c1:AUTO', 'c2:AUTO']);
  assert.equal((shifts[0] as any).endedBy, 'AUTO');
  // Смены с заказом на руках не трогаем
  assert.deepEqual(where.tasks, { none: { status: { in: ['ASSIGNED', 'PICKED_UP'] } } });
  // Курьеру без денег — отдельное сообщение, остальным пишет сам расчёт
  assert.equal(sent.length, 1);
});

test('час автозакрытия: по умолчанию полночь, −1 выключает', () => {
  assert.equal(courierSettings({}).shiftAutoCloseHour, 0);
  assert.equal(courierSettings({ couriers: { shiftAutoCloseHour: 4 } }).shiftAutoCloseHour, 4);
  assert.equal(courierSettings({ couriers: { shiftAutoCloseHour: -1 } }).shiftAutoCloseHour, -1);
});

// Порядок связки (Дом, 29.11.2026): худший из двух — как можно раньше
const ETA = { driveMinPerKm: 2.5, stopMin: 7 };
const M = 60_000;

test('порядок: лучше оба по 50 минут, чем 40 и 65', () => {
  // Ближний (1 км) оформлен 30 мин назад, дальний (2 км) — 45 мин назад
  const near = { point: north1, deadline: 30 * M };
  const far = { point: north2, deadline: 15 * M };
  const p = routeOrder(0, V, near, far, ETA);
  assert.equal(p.aFirst, false); // дальний первым: ~5 мин, ближний ~15
  // Наоборот было бы: ближний ~2,5 мин, дальний ~12 — дальнему почти 57 мин
  assert.ok(p.arriveB! < p.arriveA!);
});

test('порядок: ближний старше, дальний свежий — ближний по пути первым', () => {
  const near = { point: north1, deadline: 20 * M };
  const far = { point: north2, deadline: 55 * M };
  assert.equal(routeOrder(0, V, near, far, ETA).aFirst, true);
});

test('порядок: оба с запасом — первым тот, кто ближе к сроку (худший раньше)', () => {
  // Ближний ~2,5 мин, дальний ~5; дальний оформлен раньше на 5 минут
  const near = { point: north1, deadline: 50 * M };
  const far = { point: north2, deadline: 45 * M };
  assert.equal(routeOrder(0, V, near, far, ETA).aFirst, false);
});

test('порядок: оба опаздывают — делим опоздание, а не один на 80 минут', () => {
  const near = { point: north1, deadline: -5 * M }; // уже 65 мин
  const far = { point: north2, deadline: -5 * M };
  const p = routeOrder(0, V, near, far, ETA);
  const worst = Math.max(p.arriveA! - near.deadline, p.arriveB! - far.deadline);
  const other = routeOrder(0, V, far, near, ETA);
  const worstOther = Math.max(other.arriveA! - far.deadline, other.arriveB! - near.deadline);
  assert.ok(worst <= worstOther + M);
  assert.equal(p.aFirst, true); // ближний первым: дальнему это стоит только остановки
});

test('порядок: без координат — как раньше, по сроку', () => {
  const p = routeOrder(0, V, { point: null, deadline: 10 * M }, { point: north1, deadline: 5 * M }, ETA);
  assert.equal(p.measured, false);
  assert.equal(p.aFirst, false);
});

import { queueOrderBy } from '../src/couriers/courier-settings';
test('очередь у раздачи: по умолчанию только время скана (Дом, 01.12.2026)', () => {
  assert.deepEqual(queueOrderBy({ queueScheduledFirst: false }), [{ queuedAt: 'asc' }]);
  assert.deepEqual(queueOrderBy({ queueScheduledFirst: true }), [{ scheduled: 'desc' }, { queuedAt: 'asc' }]);
});
