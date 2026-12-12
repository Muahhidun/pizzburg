import assert from 'node:assert/strict';
import test from 'node:test';
import { Prisma } from '@prisma/client';
import { CourierScheduleService, parseTemplate, weekdayKey } from '../src/couriers/courier-schedule.service';

/** Основные курьеры и подтверждение накануне (Дом, 29.11.2026) */

test('обычная неделя: только корректные дни от двух часов', () => {
  assert.deepEqual(parseTemplate({ mon: [12, 18], tue: [12, 13], wed: 'x', sun: [10, 22] }), { mon: [12, 18], sun: [10, 22] });
  assert.deepEqual(parseTemplate(null), {});
  assert.equal(weekdayKey('2026-11-30'), 'mon');
});

function world() {
  const entries: any[] = [];
  const sent: any[] = [];
  const cashier: string[] = [];
  const calls: any[] = [];
  const courier = { id: 'c1', tenantId: 't', status: 'ACTIVE', isCore: false, weeklyTemplate: null as any, telegramUserId: 'tg1', fullName: 'Әділхан Марлен' };
  const prisma: any = {
    tenant: { findUnique: async () => ({ settings: {}, slug: 'pizzburg' }) },
    courier: {
      findFirst: async () => courier,
      update: async ({ data }: any) => Object.assign(courier, data),
      findMany: async () => (courier.isCore ? [courier] : []),
      findUnique: async () => courier,
    },
    courierScheduleEntry: {
      // Смена шаблона снимает его прежние дни с завтрашнего (без ответа курьера)
      deleteMany: async ({ where }: any) => {
        const drop = entries.filter(
          (e) =>
            e.courierId === where.courierId &&
            e.date > where.date.gt &&
            e.source === 'TEMPLATE' &&
            e.decidedBy === 'обычная неделя' &&
            !e.dayAnswer &&
            !e.askedAt,
        );
        for (const d of drop) entries.splice(entries.indexOf(d), 1);
        return { count: drop.length };
      },
      create: async ({ data }: any) => {
        if (entries.some((e) => e.courierId === data.courierId && e.date === data.date)) {
          throw new Prisma.PrismaClientKnownRequestError('dup', { code: 'P2002', clientVersion: 'x' });
        }
        const row = { id: `e${entries.length + 1}`, askedAt: null, remindedAt: null, dayAnswer: null, ...data };
        entries.push(row);
        return row;
      },
      findMany: async ({ where }: any) =>
        entries
          .filter((e) => e.date === where.date && e.status === where.status)
          .filter((e) => (where.askedAt === null ? !e.askedAt : true))
          .filter((e) =>
            where.OR
              ? where.OR.some((o: any) =>
                  o.askedAt === null ? !e.askedAt : !!e.askedAt && !e.dayAnswer && !e.remindedAt,
                )
              : true,
          )
          .map((e) => ({ ...e, courier })),
      findFirst: async ({ where }: any) => {
        const e = entries.find((x) => x.id === where.id);
        return e ? { ...e, courier } : null;
      },
      update: async ({ where, data }: any) => Object.assign(entries.find((e) => e.id === where.id), data),
    },
    courierCall: { create: async ({ data }: any) => { calls.push(data); return { id: 'call1', ...data }; } },
  };
  // distinct tenants для вечернего вопроса
  const origFindMany = prisma.courierScheduleEntry.findMany;
  prisma.courierScheduleEntry.findMany = async (args: any) => (args.distinct ? [{ tenantId: 't' }] : origFindMany(args));
  prisma.courier.findMany = async (args: any) => (args?.select?.telegramUserId ? [] : courier.isCore ? [courier] : []);
  const telegram: any = {
    call: async (_t: string, method: string, payload: any) => {
      if (method === 'sendMessage') sent.push(payload);
      return { error: null };
    },
    notifyCashier: async (_t: string, text: string) => cashier.push(text),
  };
  const availability: any = { hoursOn: () => [['10:00', '21:20']] };
  const svc = new CourierScheduleService(prisma, telegram, { register: () => undefined } as any, { sendToCourier: async () => undefined } as any, availability, {} as any);
  (svc as any).call = async (...args: any[]) => calls.push(args);
  return { svc, entries, sent, cashier, calls, courier };
}

test('основной с обычной неделей — на 7 дней вперёд «в графике», свои записи не трогаем', async () => {
  const w = world();
  const ymd = (d: Date) => d.toLocaleDateString('en-CA', { timeZone: 'Asia/Almaty' });
  const tomorrow = ymd(new Date(Date.now() + 86_400_000));
  // На завтра уже записан сам на другие часы
  w.entries.push({ id: 'own', courierId: 'c1', date: tomorrow, startHour: 16, endHour: 20, status: 'SIGNED', source: 'COURIER' });
  const all = { mon: [12, 18], tue: [12, 18], wed: [12, 18], thu: [12, 18], fri: [12, 18], sat: [12, 18], sun: [12, 18] };
  const r = await w.svc.setCore('t', 'c1', true, all);
  assert.equal(r.added, 6, 'семь дней минус завтрашний, где своя запись');
  assert.equal(w.courier.isCore, true);
  const mine = w.entries.find((e) => e.id === 'own');
  assert.deepEqual([mine.startHour, mine.status], [16, 'SIGNED']);
  const tpl = w.entries.filter((e) => e.source === 'TEMPLATE');
  assert.ok(tpl.every((e) => e.status === 'CONFIRMED' && e.startHour === 12 && e.endHour === 18));
});

test('19:00 — «выходите завтра?» всем в графике, повторно не спрашиваем', async () => {
  const w = world();
  const now = new Date('2026-11-29T14:00:00Z'); // 19:00 по Экибастузу
  w.entries.push({ id: 'a', courierId: 'c1', date: '2026-11-30', startHour: 12, endHour: 18, status: 'CONFIRMED', askedAt: null });
  assert.equal(await w.svc.askTomorrow(false, now), 1);
  assert.match(w.sent[0].text, /Завтра пн 30\.11, 12:00–18:00 — выходите\?/);
  assert.deepEqual(w.sent[0].reply_markup.inline_keyboard.map((r: any) => r[0].callback_data), ['sd:y:a', 'sd:n:a']);
  assert.ok(w.entries[0].askedAt);
  assert.equal(await w.svc.askTomorrow(false, now), 0);
});

test('21:00 — повтор молчащим и первый вопрос тем, кого поставили после 19:00', async () => {
  const w = world();
  const now = new Date('2026-11-29T16:00:00Z'); // 21:00 по Экибастузу
  const asked = new Date('2026-11-29T14:00:00Z');
  w.entries.push(
    { id: 'silent', courierId: 'c1', date: '2026-11-30', startHour: 12, endHour: 18, status: 'CONFIRMED', askedAt: asked, remindedAt: null, dayAnswer: null },
    { id: 'late', courierId: 'c1', date: '2026-11-30', startHour: 18, endHour: 22, status: 'CONFIRMED', askedAt: null, remindedAt: null, dayAnswer: null },
    { id: 'yes', courierId: 'c1', date: '2026-11-30', startHour: 10, endHour: 14, status: 'CONFIRMED', askedAt: asked, remindedAt: null, dayAnswer: 'YES' },
  );
  assert.equal(await w.svc.askTomorrow(true, now), 2);
  assert.match(w.sent[0].text, /без ответа кассе сложно/);
  assert.match(w.sent[1].text, /Если планы изменились/);
  const by = (id: string) => w.entries.find((e) => e.id === id);
  assert.ok(by('silent').remindedAt && by('late').askedAt && by('late').remindedAt);
  assert.equal(await w.svc.askTomorrow(true, now), 0);
});

test('«Нет, планы изменились» — запись снята, кассирам сообщение, курьерам вызов на эти часы', async () => {
  const w = world();
  w.entries.push({ id: 'a', courierId: 'c1', date: '2026-11-30', startHour: 12, endHour: 18, status: 'CONFIRMED' });
  const r = await w.svc.answerDay('t', 'a', 'c1', false);
  assert.equal(r.called, true);
  assert.deepEqual([w.entries[0].status, w.entries[0].dayAnswer], ['CANCELLED', 'NO']);
  assert.deepEqual(w.calls[0], ['t', '2026-11-30', 12, 18, 1, 'Система']);
  assert.match(w.cashier[0], /Марлен Ә\. не выйдет: пн 30\.11, 12:00–18:00/);
});

test('«Да, выйду» — отмечено, без шума', async () => {
  const w = world();
  w.entries.push({ id: 'a', courierId: 'c1', date: '2026-11-30', startHour: 12, endHour: 18, status: 'CONFIRMED' });
  await w.svc.answerDay('t', 'a', 'c1', true);
  assert.equal(w.entries[0].dayAnswer, 'YES');
  assert.equal(w.cashier.length, 0);
});

test('сменили шаблон на 2/2 — прежние дни шаблона убраны, новые расставлены', async () => {
  const w = world();
  const ymd = (d: Date) => d.toLocaleDateString('en-CA', { timeZone: 'Asia/Almaty' });
  const day = (i: number) => ymd(new Date(Date.now() + i * 86_400_000));
  const all = { mon: [12, 18], tue: [12, 18], wed: [12, 18], thu: [12, 18], fri: [12, 18], sat: [12, 18], sun: [12, 18] };
  await w.svc.setCore('t', 'c1', true, all);
  assert.equal(w.entries.length, 7);
  // Курьер уже ответил «выйду» на послезавтра — эту запись не трогаем
  const answered = w.entries.find((e) => e.date === day(2));
  answered.dayAnswer = 'YES';
  const r = await w.svc.setCore('t', 'c1', true, { cycle: { from: day(0), on: 2, off: 2, start: 10, end: 22 } });
  assert.equal(r.removed, 5, 'с завтрашнего дня, кроме отвеченного');
  const dates = w.entries.map((e) => e.date).sort();
  // Сегодня и завтра — рабочие по кругу (сегодняшняя запись прежняя), послезавтра — отвеченная, 4–5 день — рабочие
  assert.deepEqual(dates, [day(0), day(1), day(2), day(4), day(5)]);
  assert.equal(w.courier.weeklyTemplate.cycle.on, 2);
});
