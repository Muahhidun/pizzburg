import assert from 'node:assert/strict';
import test from 'node:test';
import { CourierLiveService, livePilot, liveStatus } from '../src/couriers/courier-live.service';

const NOW = new Date('2026-12-07T12:00:00Z');
const sec = (d: Date) => Math.floor(d.getTime() / 1000);

test('статус трансляции: живая точка в сроке — идёт, разовая или истёкшая — нет', () => {
  assert.deepEqual(liveStatus(null, NOW), { on: false, lastAt: null, startedAt: null, until: null });
  const start = sec(new Date(NOW.getTime() - 60 * 60_000));
  const forever = liveStatus({ at: NOW, meta: { live: 0x7fffffff, start } }, NOW);
  assert.equal(forever.on, true);
  assert.equal(liveStatus({ at: NOW, meta: { live: 900, start } }, NOW).on, false);
  assert.equal(liveStatus({ at: NOW, meta: { live: null, start } }, NOW).on, false);
});

test('список пробы — только строки', () => {
  assert.deepEqual(livePilot({ couriers: { livePilot: ['a', 1, 'b'] } }), ['a', 'b']);
  assert.deepEqual(livePilot({}), []);
});

function world(pilot: string[], opts: { shift?: boolean; prevShiftId?: string | null } = {}) {
  const events: any[] = [];
  const sent: any[] = [];
  const prisma: any = {
    courier: {
      findUnique: async ({ where }: any) =>
        where.tenantId_telegramUserId.telegramUserId === '555'
          ? { id: 'c1', tenant: { settings: { couriers: { livePilot: pilot } } } }
          : null,
    },
    courierShift: { findFirst: async () => (opts.shift === false ? null : { id: 's1' }) },
    deliveryTaskEvent: {
      create: async ({ data }: any) => events.push(data),
      findMany: async () => events.map((e) => ({ at: new Date(), meta: e.meta })).reverse(),
      findFirst: async () =>
        events.length ? { shiftId: events[events.length - 1].shiftId ?? null } : opts.prevShiftId !== undefined ? { shiftId: opts.prevShiftId } : null,
    },
  };
  const telegram: any = { call: async (_t: string, _m: string, p: any) => (sent.push(p), { error: null }) };
  return { svc: new CourierLiveService(prisma, telegram), events, sent };
}

const loc = (live?: number) => ({
  message_id: 9,
  date: sec(NOW),
  chat: { id: 555, type: 'private' },
  from: { id: 555 },
  location: { latitude: 51.72, longitude: 75.32, ...(live ? { live_period: live } : {}) },
});

test('точки трансляции пишем только у курьера из пробы', async () => {
  const w = world(['c1']);
  assert.equal(await w.svc.onTelegram('t', { message: loc(0x7fffffff) } as any), true);
  assert.equal(await w.svc.onTelegram('t', { edited_message: { ...loc(0x7fffffff), edit_date: sec(NOW) + 30 } } as any), true);
  assert.equal(w.events.length, 2);
  assert.equal(w.events[0].type, 'LIVE_LOCATION');
  assert.equal(w.events[0].shiftId, 's1');
  assert.equal(w.events[1].meta.edited, true);
  // Ответ курьеру — только на первую точку
  assert.equal(w.sent.length, 1);
  assert.match(w.sent[0].text, /Трансляция геопозиции идёт/);

  const other = world([]);
  assert.equal(await other.svc.onTelegram('t', { message: loc(0x7fffffff) } as any), false);
  assert.equal(other.events.length, 0);
  // Обычные сообщения не трогаем
  assert.equal(await w.svc.onTelegram('t', { message: { ...loc(), location: undefined, text: 'привет' } } as any), false);
});

test('разовая точка вместо трансляции — подсказываем, как включить', async () => {
  const w = world(['c1']);
  await w.svc.onTelegram('t', { message: loc() } as any);
  assert.match(w.sent[0].text, /Пока не выключу/);
});

test('вне смены координаты не храним: только начало трансляции', async () => {
  const w = world(['c1'], { shift: false });
  await w.svc.onTelegram('t', { message: loc(0x7fffffff) } as any);
  await w.svc.onTelegram('t', { edited_message: { ...loc(0x7fffffff), edit_date: sec(NOW) + 5 } } as any);
  assert.equal(w.events.length, 1);
  assert.equal(w.events[0].shiftId, undefined);
  assert.equal(w.events[0].meta.lat, undefined);
  assert.equal(w.events[0].meta.live, 0x7fffffff);
  assert.match(w.sent[0].text, /Трансляция геопозиции идёт/);
});

test('смена закрылась — один раз напоминаем выключить трансляцию', async () => {
  const w = world(['c1'], { shift: false, prevShiftId: 's1' });
  const edit = { edited_message: { ...loc(0x7fffffff), edit_date: sec(NOW) + 5 } } as any;
  await w.svc.onTelegram('t', edit);
  await w.svc.onTelegram('t', edit);
  await w.svc.onTelegram('t', edit);
  assert.equal(w.events.length, 1);
  assert.equal(w.events[0].meta.offShift, true);
  assert.equal(w.sent.length, 1);
  assert.match(w.sent[0].text, /Смена закрыта/);
});

test('выключил трансляцию на смене — пишем, что без неё не встать в очередь', async () => {
  const w = world(['c1']);
  await w.svc.onTelegram('t', { edited_message: { ...loc(), edit_date: sec(NOW) + 5 } } as any);
  assert.equal(w.events.length, 1);
  assert.equal(w.events[0].meta.live, null);
  assert.match(w.sent[0].text, /выключилась/);
  // Выключил вне смены — сохраняем конец, без координат и без сообщения
  const off = world(['c1'], { shift: false, prevShiftId: null });
  await off.svc.onTelegram('t', { edited_message: { ...loc(), edit_date: sec(NOW) + 5 } } as any);
  assert.equal(off.events.length, 1);
  assert.equal(off.events[0].meta.lat, undefined);
  assert.equal(off.sent.length, 0);
});

test('трансляция на время — советуем «Пока не выключу»', async () => {
  const w = world(['c1']);
  await w.svc.onTelegram('t', { message: loc(3600) } as any);
  assert.match(w.sent[0].text, /выключится сама через 60 мин/);
});

test('разовая точка поверх трансляции её не гасит; срок виден (20.12.2026)', () => {
  const start = sec(new Date(NOW.getTime() - 5 * 60_000));
  const oneOff = { at: NOW, meta: { live: null, start: sec(NOW), edited: false } };
  const forever = { at: new Date(NOW.getTime() - 5 * 60_000), meta: { live: 0x7fffffff, start, edited: false } };
  const s1 = liveStatus([oneOff, forever], NOW);
  assert.equal(s1.on, true);
  assert.equal(s1.until, null);
  // 15 минут: идёт, но выключится сама — время видно
  const short = { at: forever.at, meta: { live: 900, start, edited: false } };
  const s2 = liveStatus([oneOff, short], NOW);
  assert.equal(s2.on, true);
  assert.equal(s2.until, new Date((start + 900) * 1000).toISOString());
  // Выключил вручную — правка без live_period гасит
  const stop = { at: NOW, meta: { live: null, start, edited: true } };
  assert.equal(liveStatus([stop, forever], NOW).on, false);
  // Только разовые точки — не идёт
  assert.equal(liveStatus([oneOff], NOW).on, false);
});
