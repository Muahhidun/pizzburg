import assert from 'node:assert/strict';
import test from 'node:test';
import { CourierLiveService, livePilot, liveStatus } from '../src/couriers/courier-live.service';

const NOW = new Date('2026-12-07T12:00:00Z');
const sec = (d: Date) => Math.floor(d.getTime() / 1000);

test('статус трансляции: живая точка в сроке — идёт, разовая или истёкшая — нет', () => {
  assert.deepEqual(liveStatus(null, NOW), { on: false, lastAt: null, startedAt: null });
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

function world(pilot: string[]) {
  const events: any[] = [];
  const sent: any[] = [];
  const prisma: any = {
    courier: {
      findUnique: async ({ where }: any) =>
        where.tenantId_telegramUserId.telegramUserId === '555'
          ? { id: 'c1', tenant: { settings: { couriers: { livePilot: pilot } } } }
          : null,
    },
    courierShift: { findFirst: async () => ({ id: 's1' }) },
    deliveryTaskEvent: { create: async ({ data }: any) => events.push(data) },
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
