import assert from 'node:assert/strict';
import test from 'node:test';
import { CourierAppService, LIVE_REQUIRED_TEXT, TRACE_HANDOFF } from '../src/couriers/courier-app.service';
import { createQrToken } from '../src/couriers/dispatch-qr';

/**
 * Пилот трансляции (Дом, 09.12.2026): «Доставлен» по треку — сам, при QR и
 * вместо «Не получается отметить»; без трансляции в очередь не встать.
 */
const T0 = new Date('2026-12-09T08:00:00Z');
const sec = (s: number) => new Date(T0.getTime() + s * 1000);
const VENUE = { lat: 51.7, lng: 75.3 };
const HOME = { lat: 51.73, lng: 75.32 };
const north = (m: number) => ({ lat: HOME.lat + m / 111_195, lng: HOME.lng });

function world(opts: { pilot?: boolean; live?: boolean; trace?: [number, number][]; auto?: boolean } = {}) {
  const pilot = opts.pilot ?? true;
  const courier = { id: 'c1', status: 'ACTIVE', fullName: 'Силуянов Александр', telegramUserId: '555' };
  const settings = { couriers: { livePilot: pilot ? ['c1'] : [], traceAuto: opts.auto ?? true } };
  const task: any = {
    id: 'k1',
    kind: 'DELIVERY',
    cashToCollect: 0,
    batchId: null,
    batchSeq: null,
    venueId: 'v1',
    shiftId: 's1',
    courierId: 'c1',
    status: 'PICKED_UP',
    pickedUpAt: sec(0),
    flags: [],
    order: { number: 1086, address: { street: 'Ауэзова', house: '1', ...HOME } },
    courier,
  };
  const events: any[] = [];
  const sent: any[] = [];
  const live = (opts.trace ?? []).map(([s, m]) => ({ at: sec(s), meta: { ...north(m), acc: 5, live: 0x7fffffff, start: 1 } }));
  const liveEvent = { at: sec(0), meta: { live: opts.live === false ? null : 0x7fffffff, start: Math.floor(T0.getTime() / 1000) } };
  const prisma: any = {
    tenant: { findMany: async () => [{ id: 't', slug: 'pb', settings }] },
    deliveryTask: {
      findMany: async () => (task.status === 'PICKED_UP' ? [task] : []),
      findFirst: async ({ where }: any) => (where.status === 'PICKED_UP' && task.status !== 'PICKED_UP' ? null : task),
      findUnique: async () => task,
      updateMany: async ({ data }: any) => {
        if (task.status !== 'PICKED_UP') return { count: 0 };
        Object.assign(task, { ...data, flags: data.flags?.push ? [...task.flags, data.flags.push] : task.flags });
        return { count: 1 };
      },
      count: async () => 0,
    },
    venue: { findUnique: async () => ({ address: 'Ауэзова 47Б', ...VENUE }), findFirst: async () => ({ id: 'v1' }) },
    courierShift: { update: async () => ({}) },
    courierPayoutLine: { createMany: async () => ({}) },
    deliveryTaskEvent: {
      create: async ({ data }: any) => (events.push(data), data),
      // Без периода — статус трансляции (последние события), с периодом — трек
      findMany: async ({ where }: any) => (where?.at ? live : [liveEvent]),
      findFirst: async ({ where }: any) =>
        where.type === 'LIVE_LOCATION'
          ? liveEvent
          : events.find((e) => e.type === where.type && e.taskId === where.taskId) ?? null,
    },
    $transaction: async (fn: any) => fn(prisma),
  };
  const telegram: any = {
    call: async (_t: string, method: string, p: any) => (sent.push({ method, ...p }), { error: null }),
    adminChatId: async () => 'admins',
  };
  const assignment: any = { venuePoint: async () => VENUE };
  const notices: any = { arrived: async () => events.push({ type: 'PUSH_ARRIVED' }), closed: async () => undefined };
  const svc = new CourierAppService(prisma, telegram, assignment, {} as any, {} as any, {} as any, {} as any, undefined, undefined, notices);
  (svc as any).me = async () => ({ ok: true });
  const actor: any = { courier, tenantId: 't', tenantSlug: 'pb', tenantSettings: settings };
  return { svc, task, events, sent, actor };
}

// Едет 10 мин, 3 мин у дома, уезжает
const TRIP: [number, number][] = [[0, 4000], [300, 2000], [600, 120], [610, 30], [780, 40], [790, 200], [796, 450]];

test('уехал от клиента — «Доставлен» сам, временем отъезда, курьеру без сообщений', async () => {
  const w = world({ trace: TRIP });
  await w.svc.traceTick(sec(900));
  assert.equal(w.task.status, 'DELIVERED');
  assert.equal(w.task.deliveredAt.getTime(), sec(790).getTime());
  assert.deepEqual(w.task.flags, [TRACE_HANDOFF]);
  const types = w.events.map((e) => e.type);
  assert.ok(types.includes('ARRIVED'));
  assert.ok(types.includes('DELIVERED'));
  // Уже уехал — клиенту «курьер приехал» не шлём
  assert.ok(!types.includes('PUSH_ARRIVED'));
  // Не отдан — редкость, это отмечают в админке (Дом, 19.12.2026)
  assert.equal(w.sent.find((s) => s.chat_id === '555'), undefined);
});

test('ещё у дома — только «Я на месте» и пуш клиенту', async () => {
  const w = world({ trace: TRIP.slice(0, 5) });
  await w.svc.traceTick(sec(790));
  assert.equal(w.task.status, 'PICKED_UP');
  assert.deepEqual(w.events.map((e) => e.type), ['ARRIVED', 'PUSH_ARRIVED']);
  await w.svc.traceTick(sec(800));
  assert.equal(w.events.filter((e) => e.type === 'ARRIVED').length, 1);
});

test('автоотметки выключены — трек ничего не отмечает сам (Дом, 13.12.2026)', async () => {
  const w = world({ trace: TRIP, auto: false });
  await w.svc.traceTick(sec(900));
  assert.equal(w.task.status, 'PICKED_UP');
  assert.deepEqual(w.events.filter((e) => ['ARRIVED', 'DELIVERED'].includes(e.type)), []);
});

test('не из пробы — трек не трогаем', async () => {
  const w = world({ pilot: false, trace: TRIP });
  await w.svc.traceTick(sec(900));
  assert.equal(w.task.status, 'PICKED_UP');
});

test('QR у раздачи: забытый заказ закрывается по треку, без трансляции в очередь нельзя', async () => {
  const w = world({ trace: [...TRIP, [1500, 4000]], live: false });
  await assert.rejects(w.svc.checkIn(w.actor, createQrToken('v1').token), (e: any) => e.message === LIVE_REQUIRED_TEXT);
  assert.equal(w.task.status, 'DELIVERED');
  assert.equal(w.events.find((e) => e.type === 'DELIVERED').meta.trace, 'QR');
});

test('«Доставлен» у кассы: по треку был у клиента — засчитываем без сообщения админам', async () => {
  const w = world({ trace: [...TRIP, [1500, 4000]] });
  await w.svc.delivered(w.actor, 'k1', VENUE.lat, VENUE.lng);
  assert.equal(w.task.status, 'DELIVERED');
  assert.equal(w.events.find((e) => e.type === 'DELIVERED').meta.trace, 'BUTTON');
  assert.ok(!w.events.some((e) => e.type === 'DELIVER_REJECTED'));

  const cant = world({ trace: [...TRIP, [1500, 4000]] });
  await cant.svc.delivered(cant.actor, 'k1', VENUE.lat, VENUE.lng, true);
  assert.equal(cant.task.status, 'DELIVERED');
  assert.ok(!cant.sent.some((s) => s.chat_id === 'admins'));
});

test('«Доставлен» у кассы без визита к клиенту — как раньше, отказ', async () => {
  const w = world({ trace: [[0, 4000], [600, 2000], [1500, 4000]] });
  await assert.rejects(w.svc.delivered(w.actor, 'k1', VENUE.lat, VENUE.lng), /от адреса клиента/);
  assert.equal(w.task.status, 'PICKED_UP');
});

test('«Заказ не отдан» под автозакрытием — админам, один раз', async () => {
  const w = world({ trace: TRIP });
  await w.svc.traceTick(sec(900));
  (w.svc as any).prisma.courier = {
    findUnique: async () => ({ ...w.actor.courier, tenant: { slug: 'pb', settings: w.actor.tenantSettings } }),
  };
  (w.svc as any).prisma.deliveryTask.update = async ({ data }: any) => w.task.flags.push(data.flags.push);
  const cb = { id: 'q', from: { id: 555 }, data: 'dv:n:k1', message: { chat: { id: 555 }, message_id: 1, text: 'x' } };
  await w.svc.onTelegram('t', { callback_query: cb } as any);
  await w.svc.onTelegram('t', { callback_query: cb } as any);
  const admin = w.sent.filter((s) => s.chat_id === 'admins');
  assert.equal(admin.length, 1);
  assert.match(admin[0].text, /№1086: курьер пишет, что заказ не отдан/);
  assert.ok(w.task.flags.includes('TRACE_DISPUTED'));
});

test('трансляция всем (liveAll): курьер не из пробы тоже закрывается по треку', async () => {
  const w = world({ pilot: false, trace: TRIP });
  (w.actor.tenantSettings.couriers as any).liveAll = true;
  await w.svc.traceTick(sec(900));
  assert.equal(w.task.status, 'DELIVERED');
});

test('автоотметки включены, если traceAuto не задан', async () => {
  const { traceAutoOn } = await import('../src/couriers/courier-app.service');
  assert.equal(traceAutoOn({ couriers: {} }), true);
  assert.equal(traceAutoOn({ couriers: { traceAuto: false } }), false);
});

test('«Доставлен» без GPS телефона: по треку был у клиента — засчитываем сразу', async () => {
  const w = world({ trace: [...TRIP.slice(0, 5)] });
  await w.svc.delivered(w.actor, 'k1');
  assert.equal(w.task.status, 'DELIVERED');
  assert.ok(!w.events.some((e) => e.type === 'DELIVER_REJECTED'));
});

test('«Доставлен» по адресу без точки на карте — сразу, GPS не нужен', async () => {
  const w = world({ trace: [] });
  w.task.order.address = { street: 'Новая', house: '5' };
  (w.svc as any).geo = { coordsOf: async () => null };
  (w.svc as any).housePoints = undefined;
  await w.svc.delivered(w.actor, 'k1');
  assert.equal(w.task.status, 'DELIVERED');
  assert.ok(!w.events.some((e) => e.type === 'DELIVER_REJECTED'));
});
