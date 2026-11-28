import assert from 'node:assert/strict';
import test from 'node:test';
import { StaffRole } from '@prisma/client';
import { AdminGuard } from '../src/admin/admin.guard';
import { signInitData } from '../src/couriers/telegram-init-data';

/**
 * «Касса» из Telegram (Дом, 28.11.2026): принятый кассир получает ту же
 * роль «Кассир», что и вход по логину. Остальным — отказ.
 */
const TOKEN = '123456:TEST-token';
const initFor = (id: number) =>
  signInitData({ auth_date: String(Math.floor(Date.now() / 1000) - 60), user: JSON.stringify({ id }) }, TOKEN);

function guard(cashier: any, roles: StaffRole[] = [StaffRole.OWNER, StaffRole.CASHIER]) {
  const prisma: any = {
    tenant: { findUnique: async () => ({ id: 't1', settings: { telegram: { botToken: TOKEN } } }) },
    cashier: { findUnique: async () => cashier },
  };
  const reflector: any = { getAllAndOverride: () => roles };
  return new AdminGuard(reflector, {} as any, prisma);
}
const ctx = (headers: Record<string, string>) => {
  const req: any = { headers };
  return { req, ctx: { switchToHttp: () => ({ getRequest: () => req }), getHandler: () => null, getClass: () => null } as any };
};

test('принятый кассир из Telegram входит с ролью «Кассир»', async () => {
  const { req, ctx: c } = ctx({ 'x-tenant': 'pizzburg', 'x-telegram-init-data': initFor(777) });
  const g = guard({ status: 'ACTIVE', fullName: 'Алия', telegramUserId: '777' });
  assert.equal(await g.canActivate(c), true);
  assert.equal(req.adminActor.role, StaffRole.CASHIER);
  assert.equal(req.adminActor.displayName, 'Алия');
  assert.equal(req.adminActor.tenantId, 't1');
});

test('кассир из Telegram не попадает в разделы владельца', async () => {
  const { ctx: c } = ctx({ 'x-tenant': 'pizzburg', 'x-telegram-init-data': initFor(777) });
  const g = guard({ status: 'ACTIVE', fullName: 'Алия', telegramUserId: '777' }, [StaffRole.OWNER]);
  await assert.rejects(g.canActivate(c), /нет доступа/i);
});

test('заявка у админов, отключённый и чужой — отказ', async () => {
  for (const cashier of [{ status: 'PENDING' }, { status: 'DISABLED' }, null]) {
    const { ctx: c } = ctx({ 'x-tenant': 'pizzburg', 'x-telegram-init-data': initFor(777) });
    await assert.rejects(guard(cashier).canActivate(c));
  }
});

test('поддельная подпись — отказ', async () => {
  const forged = initFor(777).replace(/hash=[0-9a-f]+/, 'hash=' + '0'.repeat(64));
  const { ctx: c } = ctx({ 'x-tenant': 'pizzburg', 'x-telegram-init-data': forged });
  await assert.rejects(guard({ status: 'ACTIVE' }).canActivate(c), /заново/);
});
