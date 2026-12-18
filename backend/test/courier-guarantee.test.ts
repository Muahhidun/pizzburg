import assert from 'node:assert/strict';
import test from 'node:test';
import {
  activeSpans,
  computeGuarantee,
  CourierGuaranteeService,
  guaranteeLine,
  guaranteeOn,
  guaranteeSettings,
} from '../src/couriers/courier-guarantee';
import { settlementText } from '../src/couriers/courier-cash.service';

/** Гарантия за смену (Дом, 16.12.2026): большее из «часы графика × 1 300» и доставок */

// Экибастуз UTC+5: 10:00 местного = 05:00Z
const at = (hm: string) => new Date(`2026-12-14T${hm}:00+05:00`);
const graph = (from: string, to: string) => ({ from: at(from), to: at(to) });
const shift = (from: string, to: string | null, events: { type: string; at: Date }[] = []) => ({
  startedAt: at(from),
  endedAt: to ? at(to) : null,
  events,
});
const calc = (p: Partial<Parameters<typeof computeGuarantee>[0]>) =>
  computeGuarantee({ rate: 1300, maxMissed: 1, window: null, shifts: [], earned: 0, alreadyPaid: 0, missed: 0, now: at('23:00'), ...p });

test('12 часов по графику, 15 доставок — платим гарантию, доплата', () => {
  const r = calc({ window: graph('10:30', '22:30'), shifts: [shift('10:30', '22:30')], earned: 15 * 800 });
  assert.equal(r.minutes, 720);
  assert.equal(r.guaranteed, 15_600);
  assert.equal(r.topUp, 3_600);
  assert.equal(r.reason, 'TOP_UP');
});

test('6 часов, 15 доставок — заработал больше гарантии, доплаты нет', () => {
  const r = calc({ window: graph('16:00', '22:00'), shifts: [shift('16:00', '22:00')], earned: 12_000 });
  assert.equal(r.guaranteed, 7_800);
  assert.equal(r.topUp, 0);
  assert.equal(r.reason, 'EARNED_MORE');
});

test('приехал сам раньше графика — гарантия только с начала графика', () => {
  const r = calc({ window: graph('16:00', '22:00'), shifts: [shift('12:00', '22:00')], earned: 4_000 });
  assert.equal(r.minutes, 360);
  assert.equal(r.guaranteed, 7_800);
});

test('опоздал или ушёл раньше — только время, что был', () => {
  const r = calc({ window: graph('10:00', '22:00'), shifts: [shift('11:11', '14:41')], earned: 800 });
  assert.equal(r.minutes, 210);
  assert.equal(r.guaranteed, 4_550);
  assert.equal(r.topUp, 3_750);
});

test('вне графика — гарантии нет', () => {
  assert.equal(calc({ shifts: [shift('14:00', '21:30')], earned: 13_600 }).reason, 'NO_GRAPH');
});

test('время вне очереди не считается: от «не вернулся» до нового скана', () => {
  const s = shift('12:00', '20:00', [
    { type: 'CHECK_IN', at: at('12:00') },
    { type: 'AWAY', at: at('14:00') },
    { type: 'CHECK_IN', at: at('15:30') },
    { type: 'CHECK_IN', at: at('17:00') },
  ]);
  assert.deepEqual(activeSpans(s, at('23:00')).map(([a, b]) => (b - a) / 60_000), [120, 270]);
  const r = calc({ window: graph('12:00', '20:00'), shifts: [s], earned: 0 });
  assert.equal(r.minutes, 390);
});

test('не закрыл смену и ушёл — после «не вернулся» до ночного закрытия не считается', () => {
  const s = shift('10:00', '23:59', [{ type: 'AWAY', at: at('14:41') }]);
  const r = calc({ window: graph('10:00', '22:00'), shifts: [s] });
  assert.equal(r.minutes, 281);
});

test('не забрал заказ дважды — гарантии за день нет', () => {
  const r = calc({ window: graph('10:00', '22:00'), shifts: [shift('10:00', '22:00')], missed: 2 });
  assert.equal(r.reason, 'MISSED');
  assert.equal(r.topUp, 0);
  assert.match(guaranteeLine(r, 1300, 1)!, /не действует/);
});

test('две смены за день: считаем день целиком, уже доплаченное вычитаем', () => {
  const shifts = [shift('10:00', '14:00'), shift('15:00', '22:00')];
  const r = calc({ window: graph('10:00', '22:00'), shifts, earned: 8_000, alreadyPaid: 1_000 });
  assert.equal(r.minutes, 660);
  assert.equal(r.guaranteed, 14_300);
  assert.equal(r.topUp, 14_300 - 8_000 - 1_000);
});

test('включение: выключена по умолчанию, основным, всем, отдельному курьеру', () => {
  const off = guaranteeSettings({});
  assert.equal(off.mode, 'OFF');
  assert.equal(off.rate, 1300);
  assert.equal(guaranteeOn(off, { id: 'a', isCore: true }), false);
  const core = guaranteeSettings({ couriers: { guarantee: { mode: 'CORE' } } });
  assert.equal(guaranteeOn(core, { id: 'a', isCore: true }), true);
  assert.equal(guaranteeOn(core, { id: 'b', isCore: false }), false);
  const one = guaranteeSettings({ couriers: { guarantee: { mode: 'OFF', couriers: ['b'] } } });
  assert.equal(guaranteeOn(one, { id: 'b', isCore: false }), true);
  assert.equal(guaranteeOn(one, { id: 'a', isCore: true }), false);
  assert.equal(guaranteeOn(guaranteeSettings({ couriers: { guarantee: { mode: 'ALL' } } }), { id: 'z', isCore: false }), true);
});

test('выключена — в конце смены ничего не начисляем', async () => {
  let created = 0;
  const prisma: any = {
    courierShift: { findUnique: async () => ({ startedAt: at('10:00') }) },
    tenant: { findUnique: async () => ({ settings: {} }) },
    courierPayoutLine: { create: async () => created++ },
  };
  const svc = new CourierGuaranteeService(prisma);
  assert.equal(await svc.apply('t', { id: 'c', isCore: true }, 's', at('22:00')), null);
  assert.equal(created, 0);
});

test('включена — доплата строкой GUARANTEE и строка в расчёте', async () => {
  const lines: any[] = [];
  const prisma: any = {
    tenant: { findUnique: async () => ({ settings: { timezone: 'Asia/Almaty', couriers: { guarantee: { couriers: ['c'] } } } }) },
    courierShift: {
      findUnique: async () => ({ startedAt: at('12:00') }),
      findMany: async () => [{ id: 's', startedAt: at('12:00'), endedAt: at('22:00') }],
    },
    courierScheduleEntry: { findUnique: async () => ({ status: 'CONFIRMED', startHour: 12, endHour: 22 }) },
    deliveryTaskEvent: { findMany: async () => [] },
    courierPayoutLine: {
      findMany: async () => Array.from({ length: 10 }, () => ({ type: 'DELIVERY', amount: 800 })),
      create: async ({ data }: any) => lines.push(data),
    },
  };
  const svc = new CourierGuaranteeService(prisma);
  const applied = await svc.apply('t', { id: 'c', isCore: false }, 's', at('22:00'));
  assert.equal(lines.length, 1);
  assert.equal(lines[0].type, 'GUARANTEE');
  assert.equal(lines[0].amount, 13_000 - 8_000);
  const text = settlementText({
    name: 'Никита К.', deliveries: 10, earned: 13_000, cashHeld: 0, courierPays: 0, venuePays: 13_000, guarantee: applied!.line,
  }).replace(/\s/g, ' ');
  assert.match(text, /10 ч по графику = 13 000 ₸, за доставки 8 000 ₸ — <b>доплата 5 000 ₸<\/b>/);
  assert.match(text, /Касса платит курьеру 13 000 ₸<\/b> за смену/);
});
