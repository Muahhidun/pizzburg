import assert from 'node:assert/strict';
import test from 'node:test';
import { coverage, CourierScheduleService, hourTone } from '../src/couriers/courier-schedule.service';

/** График курьеров (Дом, 28.11.2026) */

test('по часам: записались, в графике и в запасе', () => {
  const c = coverage([
    { courierId: 'a', startHour: 10, endHour: 14, status: 'CONFIRMED' },
    { courierId: 'b', startHour: 12, endHour: 16, status: 'SIGNED' },
    { courierId: 'c', startHour: 12, endHour: 13, status: 'RESERVE' },
    { courierId: 'd', startHour: 12, endHour: 20, status: 'CANCELLED' },
  ]);
  assert.equal(c.signed[11], 1);
  assert.equal(c.signed[12], 2);
  assert.equal(c.confirmed[12], 1);
  assert.equal(c.reserve[12], 1);
  assert.equal(c.signed[14], 1);
  assert.equal(c.signed[16], 0);
});

test('цвет часа: красный, оранжевый, зелёный, синий', () => {
  assert.equal(hourTone(6, 4, 0), 'red');
  assert.equal(hourTone(5, 4, 0), 'orange');
  assert.equal(hourTone(4, 4, 0), 'green');
  assert.equal(hourTone(4, 4, 1), 'blue');
  assert.equal(hourTone(3, 5, 0), 'blue');
  assert.equal(hourTone(0, 0, 0), 'none');
});

// ─── Сервис с подменённой базой ─────────────────────────────────

function world() {
  const entries: any[] = [];
  const responses: any[] = [];
  const sent: string[] = [];
  const settings = {
    timezone: 'Asia/Almaty',
    schedule: { profiles: [{ id: 'p', name: 'Обычный', hours: Object.fromEntries(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].map((d) => [d, [['10:00', '21:20']]])) }] },
  };
  const prisma: any = {
    tenant: { findUnique: async () => ({ settings, slug: 'pizzburg' }) },
    courierScheduleEntry: {
      findUnique: async ({ where }: any) =>
        entries.find((e) => e.courierId === where.courierId_date.courierId && e.date === where.courierId_date.date) ?? null,
      findFirst: async ({ where }: any) =>
        where.id
          ? (entries.find((e) => e.id === where.id) ? { ...entries.find((e) => e.id === where.id), courier: { telegramUserId: 'tg' } } : null)
          : entries.find(
              (e) =>
                e.courierId === where.courierId &&
                e.date === where.date &&
                e.status === where.status &&
                e.startHour <= where.startHour.lte &&
                e.endHour > where.endHour.gt,
            ) ?? null,
      findMany: async ({ where }: any) =>
        entries
          .filter((e) => (!where.date?.in || where.date.in.includes(e.date)) && (!where.status || e.status === where.status))
          .map((e) => ({ ...e, courier: { telegramUserId: 'tg' } })),
      upsert: async ({ where, create, update }: any) => {
        const e = entries.find((x) => x.courierId === where.courierId_date.courierId && x.date === where.courierId_date.date);
        if (e) return Object.assign(e, update);
        const row = { id: `e${entries.length + 1}`, status: 'SIGNED', source: 'COURIER', ...create };
        entries.push(row);
        return row;
      },
      update: async ({ where, data }: any) => Object.assign(entries.find((e) => e.id === where.id), data),
      updateMany: async () => ({ count: 0 }),
    },
    courierCall: { findMany: async () => [] },
    courierShift: { count: async () => 0 },
    courierCallResponse: {
      findFirst: async ({ where }: any) => responses.find((r) => r.id === where.id) ?? null,
      update: async ({ where, data }: any) => Object.assign(responses.find((r) => r.id === where.id), data),
    },
  };
  const assignment: any = { sendToCourier: async (_t: string, _c: string, text: string) => sent.push(text) };
  const availability: any = {
    hoursOn: () => [['10:00', '21:20']],
  };
  const svc = new CourierScheduleService(prisma, {} as any, { register: () => undefined } as any, assignment, availability, {} as any);
  const actor: any = { tenantId: 't', courier: { id: 'c1' } };
  return { svc, actor, entries, responses, sent };
}

const ymd = (d: Date) => d.toLocaleDateString('en-CA', { timeZone: 'Asia/Almaty' });
const tomorrow = () => ymd(new Date(Date.now() + 86_400_000));

test('курьер записывается на завтра 12–18; меньше двух часов и вне часов работы — нельзя', async () => {
  const w = world();
  await w.svc.setMine(w.actor, tomorrow(), 12, 18);
  assert.equal(w.entries[0].startHour, 12);
  assert.equal(w.entries[0].status, 'SIGNED');
  await assert.rejects(w.svc.setMine(w.actor, tomorrow(), 12, 13), /не меньше двух часов/);
  await assert.rejects(w.svc.setMine(w.actor, tomorrow(), 9, 13), /с 10:00 до 22:00/);
});

test('изменил часы в графике — снова ждёт кассира', async () => {
  const w = world();
  await w.svc.setMine(w.actor, tomorrow(), 12, 18);
  w.entries[0].status = 'CONFIRMED';
  await w.svc.setMine(w.actor, tomorrow(), 12, 18);
  assert.equal(w.entries[0].status, 'CONFIRMED', 'те же часы — статус не трогаем');
  await w.svc.setMine(w.actor, tomorrow(), 14, 20);
  assert.equal(w.entries[0].status, 'SIGNED');
});

test('«Подтвердить день»: все записавшиеся — в график, каждому сообщение', async () => {
  const w = world();
  w.entries.push({ id: 'a', courierId: 'c1', date: '2026-12-01', startHour: 12, endHour: 18, status: 'SIGNED' });
  w.entries.push({ id: 'b', courierId: 'c2', date: '2026-12-01', startHour: 16, endHour: 22, status: 'SIGNED' });
  const r = await w.svc.confirmDay('t', '2026-12-01', 'Алия');
  assert.equal(r.confirmed, 2);
  assert.ok(w.entries.every((e) => e.status === 'CONFIRMED' && e.decidedBy === 'Алия'));
  assert.equal(w.sent.length, 2);
  assert.match(w.sent[0], /Вы в графике: вт 01\.12, 12:00–18:00/);
});

test('принять отклик на вызов: курьер в графике на эти часы, уже записан — запись расширяется', async () => {
  const w = world();
  w.entries.push({ id: 'a', courierId: 'c1', date: '2026-12-01', startHour: 12, endHour: 16, status: 'SIGNED' });
  w.responses.push({
    id: 'r1',
    courierId: 'c1',
    answer: 'CAN',
    startHour: 17,
    endHour: 21,
    status: 'PENDING',
    call: { date: '2026-12-01', startHour: 17, endHour: 21 },
    courier: { telegramUserId: 'tg' },
  });
  await w.svc.decideResponse('t', 'r1', true, 'Алия');
  assert.equal(w.responses[0].status, 'ACCEPTED');
  assert.deepEqual([w.entries[0].startHour, w.entries[0].endHour, w.entries[0].status], [12, 21, 'CONFIRMED']);
  assert.match(w.sent[0], /Вы в графике: вт 01\.12, 12:00–21:00/);
});

test('отклонить отклик — курьеру «спасибо, в этот раз не нужно»', async () => {
  const w = world();
  w.responses.push({
    id: 'r1', courierId: 'c1', answer: 'CAN', startHour: null, endHour: null, status: 'PENDING',
    call: { date: '2026-12-01', startHour: 17, endHour: 21 }, courier: { telegramUserId: 'tg' },
  });
  await w.svc.decideResponse('t', 'r1', false, 'Алия');
  assert.equal(w.responses[0].status, 'REJECTED');
  assert.equal(w.entries.length, 0);
  assert.match(w.sent[0], /в этот раз курьер уже нашёлся/);
});

test('в графике на этот час — в очереди впереди (можно прийти за час до начала)', async () => {
  const w = world();
  const now = new Date();
  const today = ymd(now);
  const hour = Number(now.toLocaleString('en-GB', { timeZone: 'Asia/Almaty', hour: '2-digit', hour12: false }));
  w.entries.push({ id: 'a', courierId: 'c1', date: today, startHour: hour + 1, endHour: hour + 4, status: 'CONFIRMED' });
  assert.equal(await w.svc.isScheduledNow('t', 'c1', now), true);
  w.entries[0].status = 'SIGNED';
  assert.equal(await w.svc.isScheduledNow('t', 'c1', now), false, 'не подтверждён кассиром — без приоритета');
});

test('«Позвать записаться»: всем активным с кнопкой «Мой график», записанных на всю неделю не тревожим', async () => {
  process.env.ADMIN_PUBLIC_URL = 'https://admin.example';
  const sent: any[] = [];
  const prisma: any = {
    tenant: { findUnique: async () => ({ settings: {}, slug: 'pizzburg' }) },
    courier: { findMany: async () => [{ id: 'a', telegramUserId: '1' }, { id: 'b', telegramUserId: '2' }] },
    courierScheduleEntry: { groupBy: async () => [{ courierId: 'b', _count: { _all: 7 } }] },
  };
  const telegram: any = { call: async (_t: string, _m: string, p: any) => { sent.push(p); return { error: null }; } };
  const svc = new CourierScheduleService(prisma, telegram, { register: () => undefined } as any, {} as any, {} as any, {} as any);
  assert.deepEqual(await svc.inviteSignup('t'), { sent: 1 });
  assert.equal(sent[0].chat_id, '1');
  assert.equal(sent[0].reply_markup.inline_keyboard[0][0].web_app.url, 'https://admin.example/courier?t=pizzburg&schedule=1');
  delete process.env.ADMIN_PUBLIC_URL;
});

import { cashierScheduleText, shortageRanges } from '../src/couriers/courier-schedule.service';

// Понедельник 30.11: нужно / записались по часам
const mon = [
  { hour: 10, needed: 2, signed: 3 },
  { hour: 16, needed: 3, signed: 3 },
  { hour: 17, needed: 4, signed: 2 },
  { hour: 18, needed: 3, signed: 2 },
  { hour: 19, needed: 4, signed: 2 },
  { hour: 20, needed: 4, signed: 2 },
  { hour: 21, needed: 1, signed: 1 },
];

test('нехватка — часы подряд одним отрезком, «ещё» — наибольшая', () => {
  assert.deepEqual(shortageRanges(mon), [{ start: 17, end: 21, missing: 2 }]);
  assert.deepEqual(shortageRanges(mon, 19), [{ start: 19, end: 21, missing: 2 }]);
  assert.deepEqual(shortageRanges([{ hour: 12, needed: 2, signed: 1 }, { hour: 14, needed: 2, signed: 1 }]), [
    { start: 12, end: 13, missing: 1 },
    { start: 14, end: 15, missing: 1 },
  ]);
});

const day = (over: any = {}) => ({
  date: '2026-11-30',
  label: 'пн 30.11',
  hours: mon,
  entries: [
    { name: 'Силуянов Александр Максимович', startHour: 10, endHour: 22, status: 'CONFIRMED' },
    { name: 'Шоинова Дилафруз Юнусовна', startHour: 10, endHour: 17, status: 'SIGNED' },
  ],
  calls: [],
  ...over,
});

test('кассиру утром: кого подтвердить и где не хватает', () => {
  const t = cashierScheduleText('morning', day())!;
  assert.match(t, /График на сегодня, пн 30\.11/);
  assert.match(t, /подтвердите или отклоните:\n• Дилафруз Ш\., 10:00–17:00/);
  assert.match(t, /17:00–21:00 — ещё 2/);
  assert.match(t, /«Касса» → «График» → «Сегодня»/);
});

test('кассиру днём: только нехватка на оставшиеся часы; всё закрыто — не пишем', () => {
  const t = cashierScheduleText('day', day(), 15)!;
  assert.match(t, /Сегодня вечером не хватает курьеров/);
  assert.doesNotMatch(t, /Дилафруз/);
  const full = day({ hours: mon.map((h) => ({ ...h, signed: h.needed })), entries: [] });
  assert.equal(cashierScheduleText('day', full, 15), null);
  assert.equal(cashierScheduleText('morning', full), null);
});

test('кассиру в 18:00 про завтра: «если завтра ваша смена» и путь к дню', () => {
  const t = cashierScheduleText('tomorrow', day({ date: '2026-12-01', label: 'вт 01.12' }))!;
  assert.match(t, /Завтра вт 01\.12 — укомплектуйте день/);
  assert.match(t, /Если завтра ваша смена/);
  assert.match(t, /«Касса» → «График» → «вт 01\.12»/);
});

test('ответы курьеров на вызов — напоминаем принять', () => {
  const t = cashierScheduleText('morning', day({
    hours: mon.map((h) => ({ ...h, signed: h.needed })),
    entries: [],
    calls: [{ responses: [{ answer: 'CAN', status: 'PENDING' }, { answer: 'CANNOT', status: 'PENDING' }] }],
  }))!;
  assert.match(t, /Ответы курьеров на вызов ждут решения: 1/);
});
