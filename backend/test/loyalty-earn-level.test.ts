import assert from 'node:assert/strict';
import test from 'node:test';
import { LoyaltyService } from '../src/loyalty/loyalty.service';

/**
 * Начисление по уровню. Импорт истории из старой системы заполнил
 * `lifetimeSpent`, но оставил `loyaltyLevel = 1`: профиль показывал 4–6%,
 * а за заказ приходили 3%. Начисляем по большему из двух.
 */
function fakeDb(customer: { loyaltyLevel: number; lifetimeSpent: number }) {
  const created: any[] = [];
  const updates: any[] = [];
  const order = {
    id: 'o1',
    tenantId: 't1',
    number: 7,
    status: 'DELIVERED',
    customerId: 'c1',
    subtotal: 10_000,
    total: 10_000,
    discount: 0,
    pointsSpent: 0,
    tenant: { settings: {} },
  };
  const db: any = {
    $queryRaw: async () => [],
    order: { findUnique: async () => order, update: async () => ({}) },
    customer: {
      findUnique: async () => customer,
      update: async (args: any) => updates.push(args.data),
    },
    loyaltyTransaction: {
      findFirst: async () => null,
      create: async (args: any) => created.push(args.data),
    },
  };
  db.$transaction = async (fn: any) => fn(db);
  return { db, created, updates };
}

test('импортированный оборот даёт процент своего уровня, а не 3%', async () => {
  const { db, created } = fakeDb({ loyaltyLevel: 1, lifetimeSpent: 160_000 });
  const amount = await new LoyaltyService(db).earnForDeliveredOrder('o1');
  assert.equal(amount, 600, '6% по умолчанию от 150 000 ₸');
  assert.match(created[0].comment, /6%/);
});

test('новичок по-прежнему получает 3%', async () => {
  const { db } = fakeDb({ loyaltyLevel: 1, lifetimeSpent: 0 });
  assert.equal(await new LoyaltyService(db).earnForDeliveredOrder('o1'), 300);
});

test('уровень не понижается, даже если оборот ниже порога', async () => {
  const { db, updates } = fakeDb({ loyaltyLevel: 3, lifetimeSpent: 0 });
  assert.equal(await new LoyaltyService(db).earnForDeliveredOrder('o1'), 500);
  assert.equal(updates[0].loyaltyLevel, 3);
});
