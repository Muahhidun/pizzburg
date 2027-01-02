import { Body, Controller, Headers, NotFoundException, Optional, Param, Post } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Type } from 'class-transformer';
import { IsArray, IsBoolean, IsIn, IsInt, IsOptional, IsString, MaxLength, Min, ValidateNested } from 'class-validator';
import { PrismaService } from '../prisma/prisma.service';
import { PromoContext, PromotionsService } from './promotions.service';
import { LoyaltyService } from '../loyalty/loyalty.service';
import { AvailabilityService } from '../availability/availability.service';
import { UpsellService } from '../upsell/upsell.service';
import { deliveryPrice, zoneUnavailable } from '../delivery/delivery-zones';

class CartPreviewItemDto {
  @IsString()
  productId: string;

  @IsInt()
  @Min(1)
  qty: number;
}

class CartPreviewAddressDto {
  @IsString()
  @MaxLength(100)
  street: string;

  @IsOptional()
  @IsString()
  @MaxLength(20)
  house?: string;
}

class CartPreviewDto {
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => CartPreviewItemDto)
  items: CartPreviewItemDto[];

  @IsOptional()
  @IsString()
  promoCode?: string;

  /**
   * Приложение умеет показать денежную скидку и отправляет промокод в
   * заказ (с 1.0.6) — акции считаем ровно как при оформлении. Версии до
   * 1.0.5 скидку не покажут, а код потеряют: им отвечаем по-старому.
   */
  @IsOptional()
  @IsBoolean()
  showsDiscount?: boolean;

  /** Доставка или самовывоз; нет — ещё не выбрали */
  @IsOptional()
  @IsIn(['DELIVERY', 'PICKUP'])
  type?: 'DELIVERY' | 'PICKUP';

  /**
   * Клиент отказался от акции, чтобы списать баллы (Дом, 29.11.2026):
   * акция и баллы не складываются, выбирает он сам.
   */
  @IsOptional()
  @IsBoolean()
  skipPromotions?: boolean;

  /**
   * Куда везти — с оформления, когда адрес уже выбран: в зоне с особыми
   * условиями доставка стоит по-другому. Без адреса — общая цена.
   */
  @IsOptional()
  @ValidateNested()
  @Type(() => CartPreviewAddressDto)
  address?: CartPreviewAddressDto;
}

/**
 * Превью корзины: приложение дёргает при каждом изменении — здесь
 * появляются подарки по акциям («в корзине появилась Маргарита
 * бесплатно») и итоговые суммы. Тот же движок используется при
 * оформлении заказа — расчёт всегда совпадает.
 */
@Controller('cart')
export class CartController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly promotions: PromotionsService,
    private readonly loyalty: LoyaltyService,
    private readonly availability: AvailabilityService,
    private readonly upsell: UpsellService,
    @Optional() private readonly jwt?: JwtService,
  ) {}

  /**
   * Кто смотрит корзину — для «первый заказ» и «раз на клиента».
   * Просроченный вход корзину не ломает: считаем как гостю.
   */
  private async customerId(tenantId: string, auth?: string) {
    if (!this.jwt || !auth?.startsWith('Bearer ')) return undefined;
    try {
      const c = await this.jwt.verifyAsync(auth.slice(7));
      return c.tenantId === tenantId && typeof c.sub === 'string' ? (c.sub as string) : undefined;
    } catch {
      return undefined;
    }
  }

  @Post(':tenantSlug/preview')
  async preview(
    @Param('tenantSlug') tenantSlug: string,
    @Body() dto: CartPreviewDto,
    @Headers('authorization') auth?: string,
  ) {
    const tenant = await this.prisma.tenant.findUnique({
      where: { slug: tenantSlug },
    });
    if (!tenant) throw new NotFoundException('Unknown tenant');

    const products = await this.prisma.product.findMany({
      where: { id: { in: dto.items.map((i) => i.productId) }, tenantId: tenant.id },
    });
    const byId = new Map(products.map((p) => [p.id, p]));

    let subtotal = 0;
    const lines = dto.items.map((i) => {
      const p = byId.get(i.productId);
      if (!p) throw new NotFoundException(`Товар не найден: ${i.productId}`);
      const price = p.priceOverride ?? p.price;
      subtotal += price * i.qty;
      return {
        productId: p.id,
        name: p.displayName ?? p.name,
        price,
        qty: i.qty,
        inStopList: !p.isActive,
      };
    });

    const delivery = deliveryPrice(tenant.settings, subtotal, dto.address);
    const noFreeDelivery = dto.type !== 'PICKUP' && !!delivery.zone;
    const full = !!dto.showsDiscount;
    const customerId = full ? await this.customerId(tenant.id, auth) : undefined;
    const context: PromoContext = full
      ? {
          subtotal,
          orderType: dto.type,
          customerId,
          isFirstOrder: customerId
            ? (await this.prisma.order.count({ where: { customerId } })) === 0
            : undefined,
          noFreeDelivery,
        }
      : { subtotal: 0, noFreeDelivery };
    const evaluated = await this.promotions.evaluate(tenant.id, dto.items, dto.promoCode, context);
    const promoCode =
      full && dto.promoCode
        ? await this.promotions.codeStatus(tenant.id, dto.promoCode, context, evaluated.appliedPromotions)
        : null;
    // Отказ от акции ради баллов — считаем корзину без неё, но говорим,
    // от какой акции отказались: приложение покажет «Вернуть акцию»
    const loyaltyForSkip = this.loyalty.policy(tenant.settings);
    const skip =
      !!dto.skipPromotions &&
      evaluated.applied.length > 0 &&
      !loyaltyForSkip.allowPointsWithPromotions;
    const promo = skip
      ? { ...evaluated, gifts: [], giftValue: 0, moneyDiscount: 0, freeDelivery: false, applied: [] }
      : evaluated;
    const skippedPromotions = skip ? evaluated.applied : [];

    // Что предложить добавить. Считаем от того, что уже в корзине, и
    // после подарков: предлагать то, что человек и так получит даром, —
    // худший способ потратить его внимание.
    const upsell = await this.upsell.suggest(
      tenant.id,
      [
        ...dto.items.map((i) => i.productId),
        ...promo.gifts.map((g) => g.productId),
      ],
    );

    const loyaltyPolicy = this.loyalty.policy(tenant.settings);
    const availability = this.availability.getState(tenant.settings);
    return {
      items: lines,
      gifts: promo.gifts.map((g) => ({
        productId: g.productId,
        name: g.name,
        qty: g.qty,
        price: 0, // для клиента подарок бесплатный
        fullPrice: g.price,
        promotion: g.promotionName,
      })),
      appliedPromotions: promo.applied,
      skippedPromotions,
      upsell,
      subtotal,
      // Подарки не уменьшают сумму — клиент просто не платит за позицию.
      // Денежная скидка уменьшает, поэтому идёт отдельным полем.
      promoDiscount: promo.giftValue,
      moneyDiscount: promo.moneyDiscount,
      // «Добавьте ещё на N ₸ — подарок». Порог считает сервер: приложение
      // не должно знать условия акций и заново их сравнивать.
      nextGift: promo.nextGift,
      freeDelivery: promo.freeDelivery,
      /// Сработал ли введённый код и если нет — почему
      promoCode,
      loyalty: {
        ...loyaltyPolicy,
        /// Можно ли списать баллы в этой корзине.
        ///
        /// Считает сервер, а не приложение. Раньше приложение выводило
        /// это косвенно, по ненулевой стоимости подарков, и условие
        /// разъехалось с серверным: сервер отказывает при ЛЮБОЙ
        /// сработавшей акции. Человек выставлял ползунок, а отказ
        /// получал через два экрана, на оформлении.
        pointsAllowed:
          promo.applied.length === 0 || loyaltyPolicy.allowPointsWithPromotions,
        /// Сколько ₸ этой корзины можно закрыть баллами. Баланс клиента
        /// сюда не входит — его знает приложение, а правило знает сервер.
        maxPointsSpend: Math.min(
          this.loyalty.maxSpend(tenant.settings, subtotal),
          Math.max(0, subtotal - promo.moneyDiscount),
        ),
      },
      delivery: {
        minOrder: delivery.minOrder,
        fee: full && promo.freeDelivery ? 0 : delivery.fee,
        freeFrom: delivery.freeFrom,
        /// Особая зона адреса: цена не зависит от суммы, оплата — только
        /// заранее. Ставку курьера клиенту не отдаём.
        zone: delivery.zone && {
          name: delivery.zone.name,
          fee: delivery.zone.fee,
          prepayOnly: delivery.zone.prepayOnly,
          unavailable: zoneUnavailable(delivery.zone, availability.payments.kaspiOnline),
        },
        // Доставка доступна и по сумме, и по режиму приёма/расписанию
        available:
          subtotal >= delivery.minOrder && availability.deliveryAvailable,
      },
      // Режим приёма, расписание, предзаказ, способы оплаты и окно отмены
      availability: {
        mode: availability.mode,
        isOpenNow: availability.isOpenNow,
        deliveryAvailable: availability.deliveryAvailable,
        pickupAvailable: availability.pickupAvailable,
        asapAvailable: availability.asapAvailable,
        message: availability.message,
        todayHours: availability.todayHours,
        preorderEnabled: availability.preorder.enabled,
        payments: availability.payments,
        cancelWindowMinutes: availability.cancellation.customerWindowMinutes,
        // Высокая загрузка: плашка у кнопки «Заказать» в оформлении. Раньше
        // эти поля сюда не попадали, и клиент её не видел (Дом, 06.12.2026)
        rushExtraMinutes: availability.rushExtraMinutes,
        rushUntil: availability.rushUntil,
        rushNotice: availability.rushNotice,
        rushNoticeKk: availability.rushNoticeKk,
      },
    };
  }
}
