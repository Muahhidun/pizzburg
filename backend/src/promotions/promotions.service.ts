import { Injectable } from '@nestjs/common';
import { Prisma, Promotion, PromotionKind } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';

export interface CartItemInput {
  productId: string;
  qty: number;
}

export interface GiftLine {
  productId: string;
  name: string;
  price: number; // полная кассовая цена (для Poster и «Личной интеграции»)
  qty: number;
  promotionId: string;
  promotionName: string;
}

export interface PromoContext {
  /// Сумма товаров до скидок, ₸
  subtotal: number;
  orderType?: 'DELIVERY' | 'PICKUP';
  customerId?: string;
  /// Заказ первый у этого клиента
  isFirstOrder?: boolean;
  /// Не учитывать применения этого заказа в лимитах.
  ///
  /// Нужно при пересчёте уже оформленного заказа (нехватка позиции,
  /// DECISIONS §12.9): его применения уже записаны в PromotionUse, и без
  /// этого акция с лимитом «раз на клиента» выглядела бы исчерпанной
  /// собственным заказом — подарок молча пропал бы при пересчёте.
  excludeOrderId?: string;
  /// Адрес в зоне с особой ценой: «бесплатная доставка» там не действует.
  /// Акцию пропускаем целиком, чтобы она не тратила лимит клиента и не
  /// мешала списать баллы.
  noFreeDelivery?: boolean;
}

export interface PromoResult {
  gifts: GiftLine[];
  /// Стоимость подарков — не вычитается из суммы, клиент их просто не платит
  giftValue: number;
  /// Денежная скидка, ₸ — её нужно вычесть из суммы к оплате
  moneyDiscount: number;
  freeDelivery: boolean;
  applied: string[];
  /// Что именно сработало — нужно для записи в PromotionUse
  appliedPromotions: { id: string; name: string; discount: number }[];

  /// Ближайшая невыполненная акция на сумму: «добавьте ещё на N ₸».
  /// Считает сервер — приложение не должно знать пороги акций.
  nextGift: { name: string; missing: number; giftName: string } | null;
}

export type PromoCodeReason =
  | 'NOT_FOUND'
  | 'DELIVERY_ONLY'
  | 'PICKUP_ONLY'
  /// Адрес в зоне, где бесплатной доставки нет
  | 'ADDRESS'
  | 'MIN_SUM'
  | 'LOGIN'
  | 'FIRST_ORDER'
  | 'USED'
  /// В корзине нет того, на что действует код
  | 'CART';
export type PromoCodeStatus = { applied: boolean; reason?: PromoCodeReason; minSum?: number };

/** Позиции корзины: витринная категория и цена, по которой их продаём */
type CartProducts = Map<string, { categoryId: string | null; price: number }>;

const EMPTY: PromoResult = {
  gifts: [],
  giftValue: 0,
  moneyDiscount: 0,
  freeDelivery: false,
  applied: [],
  appliedPromotions: [],
  nextGift: null,
};

/**
 * Промо-движок приложения. Правила живут в нашей БД.
 *
 * Два вида выгоды принципиально разные и не смешиваются:
 * — **подарок** не уменьшает сумму заказа, клиент просто не платит за
 *   позицию; в Poster она уходит полной ценой и гасится «Личной
 *   интеграцией»;
 * — **денежная скидка** уменьшает сумму к оплате и точно так же уходит
 *   в Poster предоплатой, иначе смена не сойдётся.
 *
 * Ограничения («первый заказ», «раз на клиента», лимит применений)
 * проверяются по таблице PromotionUse: сама акция истории не хранит.
 */
@Injectable()
export class PromotionsService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Считает выгоду для корзины.
   *
   * `promoCode` передаётся, если клиент ввёл код; акции с `code = null`
   * применяются автоматически.
   */
  async evaluate(
    tenantId: string,
    items: CartItemInput[],
    promoCode?: string,
    context: PromoContext = { subtotal: 0 },
  ): Promise<PromoResult> {
    const now = new Date();
    const promos = await this.prisma.promotion.findMany({
      where: {
        tenantId,
        isActive: true,
        OR: [{ code: null }, ...(promoCode ? [{ code: promoCode }] : [])],
      },
    });
    const active = promos.filter(
      (p) =>
        (!p.activeFrom || p.activeFrom <= now) &&
        (!p.activeTo || p.activeTo >= now),
    );
    if (active.length === 0) return { ...EMPTY };

    const products = await this.prisma.product.findMany({
      where: { id: { in: items.map((i) => i.productId) } },
      select: { id: true, appCategoryId: true, price: true, priceOverride: true },
    });
    const byId: CartProducts = new Map(
      products.map((p) => [
        p.id,
        { categoryId: p.appCategoryId, price: p.priceOverride ?? p.price },
      ]),
    );

    const result: PromoResult = {
      gifts: [],
      giftValue: 0,
      moneyDiscount: 0,
      freeDelivery: false,
      applied: [],
      appliedPromotions: [],
      nextGift: null,
    };

    for (const promo of active) {
      if (promo.kind === 'FREE_DELIVERY' && context.noFreeDelivery) continue;
      if (!(await this.isAllowed(promo, context))) continue;

      const before = result.moneyDiscount + result.giftValue;
      switch (promo.kind) {
        case 'GIFT_FOR_QTY':
          await this.applyGiftForQty(promo, items, byId, result);
          break;
        case 'GIFT_FOR_SUM':
          await this.applyGiftForSum(promo, context, result);
          break;
        case 'PERCENT_OFF':
        case 'FIXED_OFF':
          this.applyMoneyDiscount(promo, context, result);
          break;
        case 'FREE_DELIVERY':
          if (context.orderType === 'PICKUP') break;
          result.freeDelivery = true;
          this.markApplied(promo, 0, result);
          break;
      }
      const gained = result.moneyDiscount + result.giftValue - before;
      // Акция, которая ничего не дала, не должна светиться в списке
      // применённых и тратить лимит клиента.
      if (
        gained === 0 &&
        promo.kind !== 'FREE_DELIVERY' &&
        result.appliedPromotions.at(-1)?.id === promo.id
      ) {
        result.appliedPromotions.pop();
        result.applied.pop();
      }
    }

    result.nextGift = await this.nearestGift(active, context, result);
    return result;
  }

  /**
   * До какой акции на сумму человеку не хватило немного.
   *
   * Показываем только **ближайшую** и только если подарок ещё не получен:
   * список «до чего вам не хватило» превращает корзину в рекламный щит,
   * а один конкретный шаг человек действительно делает.
   */
  private async nearestGift(
    active: Promotion[],
    context: PromoContext,
    result: PromoResult,
  ) {
    const candidates = active
      .filter(
        (promo) =>
          promo.kind === 'GIFT_FOR_SUM' &&
          promo.minOrderSum != null &&
          promo.minOrderSum > context.subtotal &&
          promo.giftProductId != null &&
          // Акцию, подарок по которой уже в корзине, не предлагаем снова
          !result.gifts.some((g) => g.promotionId === promo.id),
      )
      .sort((a, b) => (a.minOrderSum ?? 0) - (b.minOrderSum ?? 0));

    const promo = candidates[0];
    if (!promo?.giftProductId || promo.minOrderSum == null) return null;

    const gift = await this.prisma.product.findUnique({
      where: { id: promo.giftProductId },
      select: {
        name: true,
        displayName: true,
        isActive: true,
        category: { select: { isActive: true } },
      },
    });
    // Обещать подарок, которого сегодня нет в кассе, нельзя
    if (!gift?.isActive || !gift.category.isActive) return null;

    return {
      name: promo.name,
      missing: promo.minOrderSum - context.subtotal,
      giftName: gift.displayName ?? gift.name,
    };
  }

  /** Ограничения акции: тип заказа, порог суммы, лимиты применений */
  private async isAllowed(
    promo: Promotion,
    context: PromoContext,
  ): Promise<boolean> {
    if (promo.orderType && context.orderType && promo.orderType !== context.orderType) {
      return false;
    }
    if (promo.minOrderSum != null && context.subtotal < promo.minOrderSum) {
      return false;
    }
    // «Только первый заказ» без входа проверить нельзя: гость каждый раз
    // выглядел бы новым клиентом, и акция раздавалась бы бесконечно.
    if (promo.firstOrderOnly) {
      if (!context.customerId || !context.isFirstOrder) return false;
    }
    const ownUses = context.excludeOrderId
      ? { orderId: { not: context.excludeOrderId } }
      : {};
    if (promo.totalLimit != null) {
      const total = await this.prisma.promotionUse.count({
        where: { promotionId: promo.id, ...ownUses },
      });
      if (total >= promo.totalLimit) return false;
    }
    if (promo.perCustomerLimit != null) {
      if (!context.customerId) return false;
      const mine = await this.prisma.promotionUse.count({
        where: {
          promotionId: promo.id,
          customerId: context.customerId,
          ...ownUses,
        },
      });
      if (mine >= promo.perCustomerLimit) return false;
    }
    return true;
  }

  /**
   * Сработал ли введённый код, а если нет — почему. «Такого промокода
   * нет» на рабочий код с условием отправляет человека спорить с кассой.
   */
  async codeStatus(
    tenantId: string,
    code: string,
    context: PromoContext,
    applied: { id: string }[],
  ): Promise<PromoCodeStatus> {
    const now = new Date();
    const promos = (
      await this.prisma.promotion.findMany({ where: { tenantId, isActive: true, code } })
    ).filter((p) => (!p.activeFrom || p.activeFrom <= now) && (!p.activeTo || p.activeTo >= now));
    if (promos.some((p) => applied.some((a) => a.id === p.id))) return { applied: true };
    const promo = promos[0];
    const no = (reason: PromoCodeReason, minSum?: number): PromoCodeStatus => ({
      applied: false,
      reason,
      ...(minSum != null ? { minSum } : {}),
    });
    if (!promo) return no('NOT_FOUND');
    const only = promo.orderType ?? (promo.kind === 'FREE_DELIVERY' ? 'DELIVERY' : null);
    if (only && context.orderType && only !== context.orderType) {
      return no(only === 'DELIVERY' ? 'DELIVERY_ONLY' : 'PICKUP_ONLY');
    }
    if (promo.kind === 'FREE_DELIVERY' && context.noFreeDelivery) return no('ADDRESS');
    if (promo.minOrderSum != null && context.subtotal < promo.minOrderSum) {
      return no('MIN_SUM', promo.minOrderSum);
    }
    if (!context.customerId && (promo.firstOrderOnly || promo.perCustomerLimit != null)) return no('LOGIN');
    if (promo.firstOrderOnly && !context.isFirstOrder) return no('FIRST_ORDER');
    // Условия прошли, а применить не дали — исчерпан лимит
    if (!(await this.isAllowed(promo, context))) return no('USED');
    return no('CART');
  }

  private markApplied(promo: Promotion, discount: number, result: PromoResult) {
    result.applied.push(promo.name);
    result.appliedPromotions.push({
      id: promo.id,
      name: promo.name,
      discount,
    });
  }

  /**
   * «N штук → подарок». Что дарим, решает `giftMode` (27.11.2026, Дом):
   * — FIXED: заранее выбранная позиция (2+1 пицца, кола за крылья);
   * — CHEAPEST: самые дешёвые из подходящих позиций корзины. 4+1 бургеры:
   *   за 4 любых бургера пятым идёт самый дешёвый из заказанных;
   * — SAME: каждая позиция считается отдельно, подарок — такая же.
   *   4+1 донеры: 4 маленьких → пятый маленький, 2 маленьких + 2 больших
   *   → ничего.
   * Условие — категория или одна позиция (`conditionProductId`, «Крылышки
   * - 24шт»: 6 и 12 штук не в счёт).
   */
  private async applyGiftForQty(
    promo: Promotion,
    items: CartItemInput[],
    byId: CartProducts,
    result: PromoResult,
  ) {
    if (!promo.conditionCategoryId && !promo.conditionProductId) return;
    const counts = (productId: string) =>
      promo.conditionProductId
        ? productId === promo.conditionProductId
        : byId.get(productId)?.categoryId === promo.conditionCategoryId;

    // Одна позиция может прийти несколькими строками (разные модификаторы)
    const qtyById = new Map<string, number>();
    for (const i of items) {
      if (i.qty > 0 && counts(i.productId)) {
        qtyById.set(i.productId, (qtyById.get(i.productId) ?? 0) + i.qty);
      }
    }
    const times = (qty: number) =>
      promo.repeatPerCart
        ? Math.floor(qty / promo.conditionQty)
        : qty >= promo.conditionQty
          ? 1
          : 0;

    const gifts = new Map<string, number>();
    if (promo.giftMode === 'SAME') {
      for (const [id, qty] of qtyById) {
        const n = times(qty) * promo.giftQty;
        if (n > 0) gifts.set(id, n);
      }
    } else if (promo.giftMode === 'CHEAPEST') {
      const total = [...qtyById.values()].reduce((a, b) => a + b, 0);
      let n = Math.min(times(total) * promo.giftQty, total);
      const cheapFirst = [...qtyById.keys()].sort(
        (a, b) => (byId.get(a)?.price ?? 0) - (byId.get(b)?.price ?? 0) || (a < b ? -1 : 1),
      );
      for (const id of cheapFirst) {
        if (n <= 0) break;
        const take = Math.min(n, qtyById.get(id)!);
        gifts.set(id, take);
        n -= take;
      }
    } else {
      const total = [...qtyById.values()].reduce((a, b) => a + b, 0);
      const n = times(total) * promo.giftQty;
      if (n > 0 && promo.giftProductId) gifts.set(promo.giftProductId, n);
    }

    let value = 0;
    for (const [id, qty] of gifts) {
      const added = await this.addGift(promo, id, qty, result);
      // Нет в кассе хоть одного подарка — акция не срабатывает целиком,
      // как и раньше: полподарка хуже, чем честное «не сработало».
      if (added === null) {
        result.gifts = result.gifts.filter((g) => g.promotionId !== promo.id);
        result.giftValue -= value;
        return;
      }
      value += added;
    }
    if (value > 0) this.markApplied(promo, value, result);
  }

  private async applyGiftForSum(
    promo: Promotion,
    context: PromoContext,
    result: PromoResult,
  ) {
    // Порог уже проверен в isAllowed через minOrderSum
    if (promo.minOrderSum == null || !promo.giftProductId) return;
    const added = await this.addGift(promo, promo.giftProductId, promo.giftQty, result);
    if (added) this.markApplied(promo, added, result);
  }

  /** Кладёт подарок в результат; null — позиции нет в кассе */
  private async addGift(
    promo: Promotion,
    productId: string,
    qty: number,
    result: PromoResult,
  ): Promise<number | null> {
    if (qty <= 0) return 0;
    const gift = await this.prisma.product.findUnique({
      where: { id: productId },
      include: { category: true, posterAccount: true },
    });
    // Подарок должен быть доступен в кассе, иначе акцию пропускаем:
    // обещать позицию, которой нет, хуже, чем не обещать вовсе.
    if (
      !gift ||
      !gift.isActive ||
      !gift.category.isActive ||
      !gift.posterAccount.isActive
    ) {
      return null;
    }

    const price = gift.priceOverride ?? gift.price;
    result.gifts.push({
      productId: gift.id,
      name: gift.displayName ?? gift.name,
      price,
      qty,
      promotionId: promo.id,
      promotionName: promo.name,
    });
    result.giftValue += price * qty;
    return price * qty;
  }

  private applyMoneyDiscount(
    promo: Promotion,
    context: PromoContext,
    result: PromoResult,
  ) {
    if (promo.discountValue <= 0) return;

    let discount =
      promo.kind === 'PERCENT_OFF'
        ? Math.floor((context.subtotal * promo.discountValue) / 100)
        : promo.discountValue;

    // Потолок процента: без него «−50%» на крупном заказе уносит выручку.
    if (promo.maxDiscount != null) {
      discount = Math.min(discount, promo.maxDiscount);
    }
    // Скидка не может превысить сумму товаров — иначе заказ уходит в минус
    // и «Личная интеграция» в Poster перестаёт сходиться.
    const room = context.subtotal - result.moneyDiscount;
    discount = Math.max(0, Math.min(discount, room));
    if (discount === 0) return;

    result.moneyDiscount += discount;
    this.markApplied(promo, discount, result);
  }

  /**
   * Записывает применения акций к заказу.
   *
   * Ключ (promotionId, orderId) уникален: повторная отправка заказа не
   * должна удваивать счётчик и съедать лимит клиента.
   */
  async recordUses(
    tenantId: string,
    orderId: string,
    customerId: string | null,
    applied: { id: string; discount: number }[],
    db: Prisma.TransactionClient = this.prisma,
  ) {
    if (applied.length === 0) return;
    await db.promotionUse.createMany({
      data: applied.map((a) => ({
        tenantId,
        promotionId: a.id,
        orderId,
        customerId,
        discount: a.discount,
      })),
      skipDuplicates: true,
    });
  }

  /** Сколько раз сработала каждая акция и сколько это стоило */
  async report(tenantId: string, from: Date, to: Date) {
    const uses = await this.prisma.promotionUse.findMany({
      where: { tenantId, createdAt: { gte: from, lt: to } },
      include: { promotion: { select: { name: true, kind: true } } },
    });
    const byPromo = new Map<
      string,
      { name: string; kind: PromotionKind; count: number; discount: number }
    >();
    for (const use of uses) {
      const row = byPromo.get(use.promotionId) ?? {
        name: use.promotion.name,
        kind: use.promotion.kind,
        count: 0,
        discount: 0,
      };
      row.count += 1;
      row.discount += use.discount;
      byPromo.set(use.promotionId, row);
    }
    return {
      from,
      to,
      total: uses.length,
      totalDiscount: uses.reduce((s, u) => s + u.discount, 0),
      byPromotion: [...byPromo.values()].sort((a, b) => b.count - a.count),
    };
  }
}
