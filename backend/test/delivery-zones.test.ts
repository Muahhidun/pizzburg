import assert from 'node:assert/strict';
import test from 'node:test';
import { BadRequestException } from '@nestjs/common';
import {
  deliveryPrice, streetInZone, zoneOf, zoneStats, zoneTerms, ZoneTermsSeen, zoneUnavailable,
} from '../src/delivery/delivery-zones';
import { payBreakdown, taskTripPay, tripPay } from '../src/couriers/delivery-completion';
import { settlementText } from '../src/couriers/courier-cash.service';
import { fulfillmentQuote } from '../src/orders/order-fulfillment.service';
import { newOrderMessage, OrdersService } from '../src/orders/orders.service';
import { AvailabilityService } from '../src/availability/availability.service';
import { CartController } from '../src/promotions/cart.controller';
import { LoyaltyService } from '../src/loyalty/loyalty.service';
import { PromotionsService } from '../src/promotions/promotions.service';

const zone = {
  id: 'rail', name: 'За железной дорогой', fee: 1000, courierPay: 1200, prepayOnly: true, isActive: true,
  streets: ['207 квартал', 'улица Деповская', 'улица Станционная', 'улица Угольная'],
};
const settings = { delivery: { minOrder: 2000, fee: 700, freeFrom: 5000 }, deliveryZones: [zone] };
const far = { street: '207 квартал', house: '5' };
const city = { street: 'улица Мәшһүр Жүсіп', house: '40' };
const plain = (s: string) => s.replace(/<[^>]+>/g, '').replace(/[\u00a0\u202f]/g, ' ');

test('улица узнаётся по названию, а похожие городские — нет', () => {
  for (const s of ['207 квартал', '207', '207-квартал', '207 кв', '207 квартал 5', 'Деповская улица', 'ул. Деповская', 'станционная']) {
    assert.ok(zoneOf(settings, { street: s }), s);
  }
  // Станционный и Угольный переулки — в городе, по эту сторону дороги
  for (const s of ['Станционный переулок', 'Угольный переулок', 'улица Угольщиков', '20 квартал', '2077 квартал', '', '207 Абая']) {
    assert.equal(zoneOf(settings, { street: s }), null, s);
  }
  assert.equal(streetInZone('улица Абая', 'улица'), false);
  assert.equal(zoneOf(settings, null), null);
  assert.equal(zoneOf({ deliveryZones: [{ ...zone, isActive: false }] }, far), null);
});

test('цена: в зоне всегда 1000, в городе и без адреса — как раньше', () => {
  assert.equal(deliveryPrice(settings, 3000, far).fee, 1000);
  assert.equal(deliveryPrice(settings, 90_000, far).fee, 1000);
  assert.equal(deliveryPrice(settings, 90_000, far).freeFrom, null);
  assert.equal(deliveryPrice(settings, 4999, city).fee, 700);
  assert.equal(deliveryPrice(settings, 5000, city).fee, 0);
  assert.equal(deliveryPrice(settings, 5000).fee, 0);
  assert.deepEqual(deliveryPrice({}, 5000, far), { minOrder: 0, fee: 0, freeFrom: null, zone: null });
});

test('курьеру в зоне 1200, в городе 800 или ставка из настроек; заказ Poster — тоже', async () => {
  assert.deepEqual(tripPay(settings, far), { deliveryPay: 1200, payNote: 'За железной дорогой' });
  assert.deepEqual(tripPay(settings, city), { deliveryPay: 800, payNote: null });
  assert.equal(tripPay({ ...settings, couriers: { deliveryPay: 900 } }, city).deliveryPay, 900);
  const db = (row: unknown) => ({ deliveryTask: { findUnique: async () => row } }) as any;
  assert.equal((await taskTripPay(db({ external: { address: far }, order: null }), settings, 't')).deliveryPay, 1200);
  assert.equal((await taskTripPay(db({ external: null, order: { number: 1, address: far } }), settings, 't')).deliveryPay, 1200);
  // Без зон лишнего запроса к базе нет
  assert.equal((await taskTripPay({} as any, {}, 't')).deliveryPay, 800);
});

test('кассир видит, что ставки разные, а при одинаковых — ничего лишнего', () => {
  const line = (amount: number, note: string | null = null, type = 'DELIVERY') => ({ type, amount, note });
  assert.equal(payBreakdown([line(800), line(800), line(1500, 'Гарантия', 'GUARANTEE')]), null);
  const text = payBreakdown([line(1200, zone.name), line(800), line(800)])!;
  assert.equal(plain(text), '2 × 800 ₸ + 1 × 1 200 ₸ (За железной дорогой)');
  const card = plain(settlementText({
    name: 'Никита', deliveries: 3, earned: 2800, cashHeld: 0, courierPays: 0, venuePays: 2800, breakdown: text,
  }));
  assert.match(card, /Ставки разные: 2 × 800 ₸ \+ 1 × 1 200 ₸/);
  assert.match(card, /Касса платит курьеру 2 800 ₸/);
});

test('самовывоз в доставку за железную дорогу кассир не переделает', () => {
  const order = {
    type: 'PICKUP', subtotal: 6000, total: 6000, deliveryFee: 0,
    paymentMethod: 'CASH', paidAt: null, paymentStatus: 'NOT_REQUIRED',
  } as const;
  assert.throws(() => fulfillmentQuote(order, settings, far), /только с оплатой Kaspi/);
  assert.equal(fulfillmentQuote(order, settings, city).deliveryFee, 0);
  const noPrepay = { ...settings, deliveryZones: [{ ...zone, prepayOnly: false }] };
  assert.deepEqual(fulfillmentQuote(order, noPrepay, far), { type: 'DELIVERY', deliveryFee: 1000, total: 7000 });
});

test('условия зоны словами и запрет, пока Kaspi выключен', () => {
  assert.match(plain(zoneTerms(zone, 6000)), /1 000 ₸ при любой сумме заказа, оплата только Kaspi онлайн. К оплате 6 000 ₸/);
  assert.match(zoneUnavailable(zone, false)!, /забрать заказ самим/);
  assert.equal(zoneUnavailable(zone, true), null);
  const seen = new ZoneTermsSeen();
  assert.equal(seen.check('a', 0), false);
  assert.equal(seen.check('a', 60_000), true);
  assert.equal(seen.check('a', 31 * 60_000), false);
});

test('сообщение кассе: зона и ставка курьеру', () => {
  const order: any = {
    number: 1, type: 'DELIVERY', address: far, scheduledAt: null, comment: '', total: 7000, deliveryFee: 1000,
    pointsSpent: 0, promoDiscount: 0, paymentMethod: 'KASPI_ONLINE', changeFrom: null, tenant: { settings },
  };
  assert.match(plain(newOrderMessage(order, [])), /🚩 За железной дорогой · курьеру за доставку 1200 ₸/);
  assert.doesNotMatch(newOrderMessage({ ...order, address: city }, []), /🚩/);
});

test('отчёт по зонам: город отдельно, улицы внутри зоны', () => {
  const rows = zoneStats([zone], [
    { street: '207 квартал', total: 6000, failed: false },
    { street: '207 кв', total: 4000, failed: true },
    { street: 'улица Абая', total: 3000, failed: false },
  ]);
  assert.deepEqual(rows, [
    { zoneId: null, orders: 1, failed: 0, avgTotal: 3000, streets: [] },
    { zoneId: 'rail', orders: 2, failed: 1, avgTotal: 5000, streets: [{ street: '207 квартал', orders: 2 }] },
  ]);
});

const freePromo = {
  id: 'f', name: 'Бесплатная доставка', kind: 'FREE_DELIVERY', isActive: true, code: null, activeFrom: null,
  activeTo: null, orderType: null, minOrderSum: null, firstOrderOnly: false, totalLimit: null, perCustomerLimit: null,
};
const product = {
  id: 'p1', name: 'Пепперони', displayName: null, price: 3000, priceOverride: null, isActive: true, isVisible: true,
  appCategoryId: null, posterAccountId: 'pa', posterAccount: { isActive: true }, category: { isActive: true }, appCategory: null,
};

test('корзина: с адресом зоны — 1000 ₸ и без акции, без адреса — как раньше', async () => {
  const prisma: any = {
    tenant: { findUnique: async () => ({ id: 't', settings: { ...settings, payments: { kaspiOnline: true } } }) },
    product: { findMany: async () => [product] },
    promotion: { findMany: async () => [freePromo] },
    promotionUse: { count: async () => 0 },
  };
  const cart = new CartController(
    prisma, new PromotionsService(prisma), new LoyaltyService(undefined as never), new AvailabilityService(),
    { suggest: async () => [] } as any,
  );
  const run = (address?: object) => cart.preview('x', { items: [{ productId: 'p1', qty: 3 }], address } as any) as any;
  const there = await run(far);
  assert.equal(there.delivery.fee, 1000);
  assert.deepEqual(there.delivery.zone, { name: zone.name, fee: 1000, prepayOnly: true, unavailable: null });
  assert.equal(there.freeDelivery, false);
  assert.equal(there.loyalty.pointsAllowed, true);
  const here = await run(city);
  assert.equal(here.delivery.fee, 0);
  assert.equal(here.delivery.zone, null);
  assert.equal(here.freeDelivery, true);
  assert.equal((await run()).delivery.zone, null);
});

/** Заказ доходит до записи в базу — или отказ раньше */
function ordering(extra: object = {}) {
  const saved: any[] = [];
  const STOP = new Error('записан');
  const tenant = {
    id: 't', slug: 'x', venues: [{ id: 'v' }],
    settings: { ...settings, payments: { cash: true, cardOnDelivery: true, kaspiOnline: true }, ...extra },
  };
  const prisma: any = {
    tenant: { findUnique: async () => tenant },
    product: { findMany: async () => [product] },
    customer: { upsert: async () => ({ id: 'c', name: 'Алия', pointsBalance: 0 }), update: async () => ({}) },
    order: { findFirst: async () => null, findMany: async () => [], count: async () => 3 },
    promotion: { findMany: async () => [freePromo] },
    promotionUse: { count: async () => 0 },
    $transaction: async (fn: any) => fn({
      order: { count: async () => 3, aggregate: async () => ({ _max: { number: 1 } }), create: async (a: any) => { saved.push(a.data); throw STOP; } },
    }),
  };
  const availability = new AvailabilityService();
  availability.assertOrderAllowed = ((s: unknown) => availability.getState(s)) as any;
  const service = new (OrdersService as any)(
    prisma, {}, new PromotionsService(prisma), new LoyaltyService(undefined as never), {}, availability, {},
    { currentVersions: async () => ({}) }, {}, {}, {}, {}, {},
  );
  const order = async (body: object) => {
    await assert.rejects(
      service.createOrder('x', {
        type: 'DELIVERY', phone: '+77010000000', name: 'Алия', address: far, paymentMethod: 'KASPI_ONLINE',
        items: [{ productId: 'p1', qty: 3 }], ...body,
      }),
      (e) => { last = e as Error; return true; },
    );
    return last!;
  };
  let last: Error | null = null;
  return { order, saved, STOP };
}

test('новое приложение показало 1000 ₸ — заказ сразу, акция доставку не обнуляет', async () => {
  const o = ordering();
  assert.equal(await o.order({ shownDeliveryFee: 1000 }), o.STOP);
  assert.equal(o.saved[0].deliveryFee, 1000);
  assert.equal(o.saved[0].total, 10_000);
});

test('старое приложение: сначала условия, второе нажатие — согласие', async () => {
  const o = ordering();
  const first = await o.order({});
  assert.ok(first instanceof BadRequestException);
  assert.match(plain(first.message), /1 000 ₸ при любой сумме.*К оплате 10 000 ₸.*ещё раз/);
  assert.equal(o.saved.length, 0);
  assert.equal(await o.order({}), o.STOP);
  assert.equal(o.saved[0].total, 10_000);
});

test('наличными и картой курьеру за железную дорогу нельзя, сколько ни нажимай', async () => {
  const o = ordering();
  for (const paymentMethod of ['CASH', 'CARD_ON_DELIVERY', 'CASH']) {
    assert.match((await o.order({ paymentMethod, shownDeliveryFee: 1000 })).message, /оплата только Kaspi/);
  }
  assert.equal(o.saved.length, 0);
});

test('Kaspi выключен — за железную дорогу не принимаем', async () => {
  const o = ordering({ payments: { cash: true, cardOnDelivery: true, kaspiOnline: false } });
  assert.match((await o.order({ paymentMethod: 'CASH' })).message, /сейчас недоступна/);
});

test('город не изменился: наличные, бесплатно по акции, без вопросов', async () => {
  const o = ordering();
  assert.equal(await o.order({ address: city, paymentMethod: 'CASH' }), o.STOP);
  assert.equal(o.saved[0].deliveryFee, 0);
  assert.equal(o.saved[0].total, 9000);
});

test('самовывоз с адресом зоны в запросе зоной не считается', async () => {
  const o = ordering();
  assert.equal(await o.order({ type: 'PICKUP', paymentMethod: 'CASH' }), o.STOP);
  assert.equal(o.saved[0].deliveryFee, 0);
});
