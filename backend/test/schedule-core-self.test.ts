import assert from 'node:assert/strict';
import test from 'node:test';
import { coreRemindText, coreSubmitText, CourierScheduleService } from '../src/couriers/courier-schedule.service';

/** Основные сами ставят график на месяц, админы подтверждают (Дом, 11.12.2026) */

test('напоминание основному: график кончается, пустой, отмечен, но не отправлен', () => {
  const today = '2026-12-11';
  assert.match(coreRemindText([], today)!, /не заполнен/);
  assert.match(coreRemindText([{ date: '2026-12-13', status: 'CONFIRMED' }], today)!, /заканчивается вс 13\.12/);
  assert.equal(coreRemindText([{ date: '2026-12-20', status: 'CONFIRMED' }], today), null);
  assert.match(
    coreRemindText([{ date: '2026-12-20', status: 'CONFIRMED' }, { date: '2026-12-18', status: 'SIGNED' }], today)!,
    /1 дн\. не отправлены/,
  );
  // Отправлен и ждёт админа — не дёргаем
  assert.equal(
    coreRemindText([{ date: '2026-12-20', status: 'SIGNED', decidedBy: 'отправлено админам' }], today),
    null,
  );
});

test('сообщение админам: дни и часы списком', () => {
  const t = coreSubmitText('Берген Алла', [
    { date: '2026-12-12', startHour: 10, endHour: 22 },
    { date: '2026-12-13', startHour: 12, endHour: 22 },
  ]);
  assert.match(t, /поставил\(а\) себе график<\/b> — 2 дн\./);
  assert.match(t, /сб 12\.12, 10:00–22:00/);
  assert.match(t, /вс 13\.12, 12:00–22:00/);
});

function world() {
  const entries: any[] = [
    { id: 'e1', courierId: 'c1', date: '2099-01-02', startHour: 10, endHour: 22, status: 'SIGNED', decidedBy: null },
    { id: 'e2', courierId: 'c1', date: '2099-01-03', startHour: 10, endHour: 22, status: 'SIGNED', decidedBy: null },
  ];
  const sent: any[] = [];
  const match = (e: any, where: any) =>
    (!where.courierId || e.courierId === where.courierId) &&
    (!where.status || e.status === where.status) &&
    (!where.id?.in || where.id.in.includes(e.id));
  const prisma: any = {
    tenant: { findUnique: async () => ({ settings: {}, slug: 'pb' }) },
    courier: { findFirst: async () => ({ id: 'c1', telegramUserId: '777', fullName: 'Берген Алла' }) },
    courierScheduleEntry: {
      findMany: async ({ where }: any) => entries.filter((e) => match(e, where)),
      updateMany: async ({ where, data }: any) => {
        const hit = entries.filter((e) => match(e, where));
        hit.forEach((e) => Object.assign(e, data));
        return { count: hit.length };
      },
    },
    courierCall: { findMany: async () => [] },
  };
  const telegram: any = {
    adminChatId: async () => '-100',
    call: async (_t: string, method: string, p: any) => (sent.push({ method, ...p }), { error: null }),
  };
  const availability: any = { hoursOn: () => [['10:00', '21:20']] };
  const svc = new CourierScheduleService(prisma, telegram, { register: () => undefined } as any, {} as any, availability, {} as any);
  (svc as any).myWeek = async () => ({ ok: true });
  const actor: any = { tenantId: 't', courier: { id: 'c1', isCore: true, fullName: 'Берген Алла' } };
  return { svc, entries, sent, actor };
}

test('«Отправить на подтверждение» → в группу админов с кнопками, повтор не шлёт', async () => {
  const w = world();
  await w.svc.submitCore(w.actor);
  const msg = w.sent.find((s) => s.chat_id === '-100');
  assert.match(msg.text, /2 дн\./);
  assert.equal(msg.reply_markup.inline_keyboard[0][0].callback_data, 'cs:y:c1');
  assert.ok(w.entries.every((e) => e.decidedBy === 'отправлено админам'));
  await assert.rejects(w.svc.submitCore(w.actor), /Новых дней нет/);
  // Не основной — нельзя
  await assert.rejects(w.svc.submitCore({ ...w.actor, courier: { ...w.actor.courier, isCore: false } }), /основных/);
});

test('админ подтвердил в группе — дни в графике, курьеру сообщение; не из группы — нельзя', async () => {
  const w = world();
  await w.svc.submitCore(w.actor);
  const cb = (chat: string) => ({
    id: 'q',
    from: { id: 1, first_name: 'Дом' },
    data: 'cs:y:c1',
    message: { chat: { id: chat }, message_id: 5, text: 'график' },
  });
  await (w.svc as any).onTelegram('t', { callback_query: cb('-200') });
  assert.ok(w.entries.every((e) => e.status === 'SIGNED'));
  await (w.svc as any).onTelegram('t', { callback_query: cb('-100') });
  assert.ok(w.entries.every((e) => e.status === 'CONFIRMED' && e.decidedBy === 'Дом'));
  assert.match(w.sent.find((s) => s.chat_id === '777').text, /График подтверждён<\/b> — 2 дн\./);
  assert.match(w.sent.find((s) => s.method === 'editMessageText').text, /Подтвердил: Дом/);
});
