import assert from 'node:assert/strict';
import test from 'node:test';
import { CashierRegistrationService, cashierAppUrl } from '../src/cashiers/cashier-registration.service';
import { CourierRegistrationService } from '../src/couriers/courier-registration.service';

/**
 * Регистрация кассира (Дом, 28.11.2026): ссылка → имя → свой телефон →
 * заявка только в группу админов; принять можно только оттуда.
 */
const ADMIN_CHAT = '-100500';
const CASH_CHAT = '-100600';
const TG = 777;

function fixture() {
  const rows: any[] = [];
  const calls: { method: string; payload: any }[] = [];
  const prisma: any = {
    tenant: { findUnique: async () => ({ slug: 'pizzburg' }) },
    cashier: {
      create: async ({ data }: any) => {
        const row = { id: `k${rows.length + 1}`, fullName: '', phone: null, ...data };
        rows.push(row);
        return row;
      },
      findUnique: async ({ where }: any) =>
        where.id
          ? rows.find((r) => r.id === where.id) ?? null
          : rows.find((r) => r.telegramUserId === where.tenantId_telegramUserId.telegramUserId) ?? null,
      update: async ({ where, data }: any) => Object.assign(rows.find((r) => r.id === where.id), data),
      updateMany: async ({ where, data }: any) => {
        const list = rows.filter((r) => r.id === where.id && r.status === where.status);
        list.forEach((r) => Object.assign(r, data));
        return { count: list.length };
      },
    },
  };
  const telegram: any = {
    call: async (_t: string, method: string, payload: any) => {
      calls.push({ method, payload });
      return { error: null };
    },
    adminChatId: async () => ADMIN_CHAT,
  };
  const service = new CashierRegistrationService(prisma, telegram, { register: () => undefined } as any);
  const msg = (text: string, extra: any = {}) =>
    service.handle('t', { update_id: 1, message: { message_id: 1, from: { id: TG }, chat: { id: TG, type: 'private' }, text, ...extra } } as any);
  const click = (data: string, chatId: string) =>
    service.handle('t', {
      update_id: 2,
      callback_query: { id: 'cb', from: { id: 1, first_name: 'Дом' }, data, message: { message_id: 9, chat: { id: Number(chatId) } } },
    } as any);
  return { service, rows, calls, msg, click };
}

test('ссылка → имя → свой телефон → заявка в группу админов', async () => {
  const f = fixture();
  assert.equal(await f.msg('/start cashier'), true);
  assert.equal(f.rows[0].registrationStep, 'NAME');
  await f.msg('Алия Серикова');
  assert.equal(f.rows[0].fullName, 'Алия Серикова');
  assert.equal(f.rows[0].registrationStep, 'PHONE');
  // Чужой контакт не подходит
  await f.msg('', { contact: { phone_number: '77001112233', user_id: 999 } });
  assert.equal(f.rows[0].status, 'DRAFT');
  await f.msg('', { contact: { phone_number: '77001112233', user_id: TG } });
  assert.equal(f.rows[0].status, 'PENDING');
  assert.equal(f.rows[0].phone, '+77001112233');
  const card = f.calls.find((c) => c.method === 'sendMessage' && c.payload.chat_id === ADMIN_CHAT);
  assert.ok(card, 'заявка ушла в группу админов');
  assert.match(card!.payload.text, /Алия Серикова/);
});

test('принять можно только из группы админов', async () => {
  process.env.ADMIN_PUBLIC_URL = 'https://admin.example';
  const f = fixture();
  await f.msg('/start cashier');
  await f.msg('Алия Серикова');
  await f.msg('', { contact: { phone_number: '+77001112233', user_id: TG } });
  await f.click('cs:a:k1', CASH_CHAT);
  assert.equal(f.rows[0].status, 'PENDING', 'из группы кассиров — нельзя');
  await f.click('cs:a:k1', ADMIN_CHAT);
  assert.equal(f.rows[0].status, 'ACTIVE');
  assert.equal(f.rows[0].decidedBy, 'Дом');
  assert.ok(f.calls.some((c) => c.method === 'setChatMenuButton' && c.payload.chat_id === String(TG)));
  delete process.env.ADMIN_PUBLIC_URL;
});

test('без ссылки кассира бот кассиров молчит — это сообщение курьерам', async () => {
  const f = fixture();
  assert.equal(await f.msg('/start'), false);
  assert.equal(await f.msg('/start courier'), false);
  assert.equal(f.rows.length, 0);
});

test('регистрация курьеров не перехватывает ссылку кассира', async () => {
  const prisma: any = {
    courier: { findUnique: async () => null },
    cashier: { findUnique: async () => null },
  };
  const courierReg = new CourierRegistrationService(prisma, { call: async () => ({}) } as any, { register: () => undefined } as any);
  const handled = await courierReg.handle('t', {
    update_id: 1,
    message: { message_id: 1, from: { id: TG }, chat: { id: TG, type: 'private' }, text: '/start cashier' },
  } as any);
  assert.equal(handled, false);
});

test('страница кассира — /kassa', () => {
  process.env.ADMIN_PUBLIC_URL = 'https://admin.example';
  assert.equal(cashierAppUrl('pizzburg'), 'https://admin.example/kassa?t=pizzburg');
  delete process.env.ADMIN_PUBLIC_URL;
});

test('ссылка кассира работает и для того, кто уже курьер', async () => {
  const prisma: any = {
    courier: { findUnique: async () => ({ id: 'c1', status: 'ACTIVE', telegramUserId: String(TG) }) },
    cashier: { findUnique: async () => null },
  };
  const courierReg = new CourierRegistrationService(prisma, { call: async () => ({}) } as any, { register: () => undefined } as any);
  const handled = await courierReg.handle('t', {
    update_id: 1,
    message: { message_id: 1, from: { id: TG }, chat: { id: TG, type: 'private' }, text: '/start cashier' },
  } as any);
  assert.equal(handled, false);
});
