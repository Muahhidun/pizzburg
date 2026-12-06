import assert from 'node:assert/strict';
import test from 'node:test';
import { CartController } from '../src/promotions/cart.controller';
import { LoyaltyService } from '../src/loyalty/loyalty.service';
import { AvailabilityService } from '../src/availability/availability.service';

/** Акция или баллы — выбирает клиент (Дом, 29.11.2026) */
function controller(settings: any = {}) {
  const prisma: any = {
    tenant: { findUnique: async () => ({ id: 't', slug: 'pizzburg', settings }) },
    product: {
      findMany: async () => [
        { id: 'p1', name: 'Пепперони', price: 3150, priceOverride: null, isActive: true },
        { id: 'g1', name: 'Маргарита', price: 2950, priceOverride: null, isActive: true },
      ],
    },
  };
  const promotions: any = {
    evaluate: async () => ({
      gifts: [{ productId: 'g1', qty: 1, promotionName: '2+1', value: 2950 }],
      giftValue: 2950,
      moneyDiscount: 0,
      freeDelivery: false,
      applied: ['2+1'],
      appliedPromotions: [],
      nextGift: null,
    }),
  };
  const upsell: any = { suggest: async () => [] };
  return new CartController(prisma, promotions, new LoyaltyService(undefined as never), new AvailabilityService(), upsell);
}

test('с акцией — подарок есть, баллы нельзя', async () => {
  const r: any = await controller().preview('pizzburg', { items: [{ productId: 'p1', qty: 2 }] } as any);
  assert.deepEqual(r.appliedPromotions, ['2+1']);
  assert.equal(r.gifts.length, 1);
  assert.equal(r.loyalty.pointsAllowed, false);
  assert.deepEqual(r.skippedPromotions, []);
});

test('«баллы вместо акции» — без подарка, баллы можно, видно от какой акции отказались', async () => {
  const r: any = await controller().preview('pizzburg', { items: [{ productId: 'p1', qty: 2 }], skipPromotions: true } as any);
  assert.deepEqual(r.appliedPromotions, []);
  assert.equal(r.gifts.length, 0);
  assert.equal(r.loyalty.pointsAllowed, true);
  assert.deepEqual(r.skippedPromotions, ['2+1']);
});

test('высокая загрузка доходит до оформления (Дом, 06.12.2026)', async () => {
  const until = new Date(Date.now() + 20 * 60_000).toISOString();
  const r: any = await controller({ rush: { extraMinutes: 20, until } }).preview('pizzburg', { items: [{ productId: 'p1', qty: 1 }] } as any);
  assert.equal(r.availability.rushExtraMinutes, 20);
  assert.match(r.availability.rushNotice, /15–20 минут позже/);
  assert.ok(r.availability.rushNoticeKk);
});
