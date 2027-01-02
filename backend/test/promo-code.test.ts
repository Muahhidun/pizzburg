import assert from 'node:assert/strict';
import test from 'node:test';
import { JwtService } from '@nestjs/jwt';
import { AvailabilityService } from '../src/availability/availability.service';
import { LoyaltyService } from '../src/loyalty/loyalty.service';
import { OrdersService } from '../src/orders/orders.service';
import { CartController } from '../src/promotions/cart.controller';
import { PromotionsService } from '../src/promotions/promotions.service';

/**
 * Промокод (03.01.2027): корзина считала акции от суммы 0 ₸ и не знала
 * клиента, поэтому рабочий код называла несуществующим.
 */
const base = {
  isActive: true, activeFrom: null, activeTo: null, orderType: null, minOrderSum: null, firstOrderOnly: false,
  totalLimit: null, perCustomerLimit: null, maxDiscount: null, discountValue: 0, conditionCategoryId: null,
  conditionProductId: null, giftProductId: null, giftQty: 1, conditionQty: 1,
};
const promo = (code: string | null, over: object) => ({ ...base, id: code ?? 'auto', name: code ?? 'Акция', code, ...over });
const ALL = [
  promo('TEN', { kind: 'PERCENT_OFF', discountValue: 10 }),
  promo('BIG', { kind: 'FIXED_OFF', discountValue: 1000, minOrderSum: 15_000 }),
  promo('FREE', { kind: 'FREE_DELIVERY' }),
  promo('ONCE', { kind: 'FIXED_OFF', discountValue: 500, perCustomerLimit: 1 }),
  promo('FIRST', { kind: 'PERCENT_OFF', discountValue: 20, firstOrderOnly: true }),
  promo('OLD', { kind: 'FIXED_OFF', discountValue: 500, activeTo: new Date(0) }),
  promo('GIFT', { kind: 'GIFT_FOR_QTY', conditionCategoryId: 'нет такой', giftProductId: 'p1' }),
];
const product = {
  id: 'p1', name: 'Пепперони', displayName: null, price: 1000, priceOverride: null, isActive: true, isVisible: true,
  appCategoryId: null, posterAccountId: 'pa', posterAccount: { isActive: true }, category: { isActive: true }, appCategory: null,
};
const zone = { id: 'z', name: 'Дальний', streets: ['207 квартал'], fee: 1000, courierPay: 1200, prepayOnly: true, isActive: true };
const settings = {
  delivery: { minOrder: 0, fee: 700, freeFrom: 50_000 }, deliveryZones: [zone],
  payments: { cash: true, cardOnDelivery: true, kaspiOnline: true },
};
const STOP = new Error('записан');

function setup({ orders = 0, used = 0, auto = [] as object[] } = {}) {
  const saved: any[] = [];
  const promos: any[] = [...ALL, ...auto];
  const tenant = { id: 't', slug: 'x', venues: [{ id: 'v' }], settings };
  const prisma: any = {
    tenant: { findUnique: async () => tenant },
    product: { findMany: async () => [product], findUnique: async () => product },
    customer: { upsert: async () => ({ id: 'c', name: 'Алия', pointsBalance: 0 }), update: async () => ({}) },
    order: { findFirst: async () => null, findMany: async () => [], count: async () => orders },
    promotion: {
      findMany: async ({ where }: any) =>
        promos.filter((p) => (where.code ? p.code === where.code : where.OR.some((o: any) => o.code === p.code))),
    },
    promotionUse: { count: async () => used },
    $transaction: async (fn: any) =>
      fn({ order: { count: async () => orders, aggregate: async () => ({ _max: { number: 1 } }), create: async (a: any) => { saved.push(a.data); throw STOP; } } }),
  };
  const promotions = new PromotionsService(prisma);
  const availability = new AvailabilityService();
  availability.assertOrderAllowed = ((s: unknown) => availability.getState(s)) as any;
  const jwt = new JwtService({ secret: 's' });
  const cart = new CartController(prisma, promotions, new LoyaltyService(undefined as never), availability, { suggest: async () => [] } as any, jwt);
  const svc = new (OrdersService as any)(prisma, {}, promotions, new LoyaltyService(undefined as never), {}, availability, {}, { currentVersions: async () => ({}) }, {}, {}, {}, {}, {});
  const token = `Bearer ${jwt.sign({ sub: 'c', tenantId: 't' })}`;
  const see = (body: object, auth: string | undefined = token) =>
    cart.preview('x', { items: [{ productId: 'p1', qty: 10 }], showsDiscount: true, type: 'DELIVERY', ...body } as any, auth) as any;
  const order = async (body: object) => {
    await assert.rejects(
      svc.createOrder('x', { type: 'DELIVERY', phone: '+77010000000', name: 'Алия', address: { street: 'улица Абая', house: '1' }, paymentMethod: 'KASPI_ONLINE', items: [{ productId: 'p1', qty: 10 }], ...body }),
      (e) => e === STOP,
    );
    return saved.at(-1);
  };
  return { see, order, token };
}

test('процентный код: скидка в корзине та же, что в заказе', async () => {
  const s = setup();
  const r = await s.see({ promoCode: 'TEN' });
  assert.equal(r.moneyDiscount, 1000);
  assert.deepEqual(r.promoCode, { applied: true });
  assert.equal((await s.order({ promoCode: 'TEN' })).total, r.subtotal + r.delivery.fee - r.moneyDiscount);
});

test('корзина и заказ сходятся по каждому коду, доставка и самовывоз', async () => {
  for (const { code } of ALL) {
    for (const type of ['DELIVERY', 'PICKUP']) {
      const s = setup();
      const r = await s.see({ promoCode: code, type });
      const o = await s.order({ promoCode: code, type });
      assert.equal(o.total, r.subtotal + (type === 'DELIVERY' ? r.delivery.fee : 0) - r.moneyDiscount, `${code} ${type}`);
    }
  }
});

test('код не сработал — говорим почему', async () => {
  const why = async (s: ReturnType<typeof setup>, body: object, auth?: string) => (await s.see(body, auth)).promoCode;
  const s = setup();
  assert.deepEqual(await why(s, { promoCode: 'НЕТ' }), { applied: false, reason: 'NOT_FOUND' });
  assert.deepEqual(await why(s, { promoCode: 'OLD' }), { applied: false, reason: 'NOT_FOUND' });
  assert.deepEqual(await why(s, { promoCode: 'BIG' }), { applied: false, reason: 'MIN_SUM', minSum: 15_000 });
  assert.deepEqual(await why(s, { promoCode: 'GIFT' }), { applied: false, reason: 'CART' });
  assert.deepEqual(await why(s, { promoCode: 'FREE', type: 'PICKUP' }), { applied: false, reason: 'DELIVERY_ONLY' });
  assert.deepEqual(await why(s, { promoCode: 'FREE', address: { street: '207 квартал' } }), { applied: false, reason: 'ADDRESS' });
  assert.deepEqual(await why(s, { promoCode: 'ONCE' }, 'Bearer просрочен'), { applied: false, reason: 'LOGIN' });
  assert.deepEqual(await why(setup({ used: 1 }), { promoCode: 'ONCE' }), { applied: false, reason: 'USED' });
  assert.deepEqual(await why(setup({ orders: 2 }), { promoCode: 'FIRST' }), { applied: false, reason: 'FIRST_ORDER' });
  assert.equal(await why(s, {}), null);
});

test('другая акция сработала, а код выдуман — код не «применён»', async () => {
  const s = setup({ auto: [promo(null, { kind: 'PERCENT_OFF', discountValue: 5 })] });
  const r = await s.see({ promoCode: 'НЕТ' });
  assert.equal(r.moneyDiscount, 500);
  assert.equal(r.promoCode.applied, false);
});

test('код на бесплатную доставку: в корзине 0 ₸; за железной дорогой не действует', async () => {
  const s = setup();
  assert.equal((await s.see({ promoCode: 'FREE' })).delivery.fee, 0);
  assert.equal((await s.see({ promoCode: 'FREE', address: { street: '207 квартал' } })).delivery.fee, 1000);
});

test('версия 1.0.5 скидку показать не умеет — ответ для неё прежний', async () => {
  const s = setup();
  const r = await s.see({ promoCode: 'TEN', showsDiscount: undefined, type: undefined });
  assert.deepEqual([r.moneyDiscount, r.promoCode, r.appliedPromotions], [0, null, []]);
  const f = await s.see({ promoCode: 'FREE', showsDiscount: undefined, type: undefined });
  assert.equal(f.delivery.fee, 700);
});
