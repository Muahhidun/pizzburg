import {
  BadRequestException,
  HttpException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { appVersionRefusal } from './app-version-gate';
import { PrismaService } from '../prisma/prisma.service';
import { PosterClient } from '../poster/poster.client';
import { PromotionsService } from '../promotions/promotions.service';
import { CreateOrderDto } from './orders.dto';
import { normalizeKzPhone } from '../common/phone';
import { LoyaltyService } from '../loyalty/loyalty.service';
import { OrderStatus, Prisma } from '@prisma/client';
import { NotificationsService } from '../notifications/notifications.service';
import { AvailabilityService } from '../availability/availability.service';
import { deliveryPrice, zoneOf, ZoneTermsSeen, zoneTerms, zoneUnavailable } from '../delivery/delivery-zones';
import { actionsButton, dispatchFailedKeyboard } from './order-keyboards';
import { CancelReasonsService } from './cancel-reasons.service';
import { LegalService } from '../legal/legal.service';
import { AddressesService } from '../auth/addresses.service';
import { TelegramService } from '../telegram/telegram.service';
import { ServiceReceiptService } from './service-receipt.service';
import { OrderMessagesService } from './order-messages.service';
import { PaymentsService } from '../payments/payments.service';
import { posterModifications } from './poster-modifications';
import { WdrinkClient, wdrinkDryRun, wdrinkPartStatus } from '../wdrink/wdrink.client';
import {
  isWdrink,
  wdrinkExternalId,
  wdrinkItems,
  wdrinkShowAt,
} from '../wdrink/wdrink-dispatch';

/**
 * Окно, в котором повторный такой же заказ считается сорвавшимся
 * запросом, а не вторым заказом (см. findRecentDuplicate).
 */
const DUPLICATE_WINDOW_MS = 2 * 60 * 1000;

/**
 * Буфер между концом окна отмены и отправкой в кассу (DECISIONS §12.12).
 *
 * Если отправлять ровно в тот момент, когда у клиента истекает право
 * отменить, появляется щель в одну секунду: он жмёт «Отменить», а чек уже
 * печатается. Десять секунд эту гонку закрывают.
 */
const DISPATCH_BUFFER_MS = 10 * 1000;

/** На сколько заказ «занят» отправкой; упавшую отправку повторим после */
export const DISPATCH_LEASE_MS = 60_000;

/**
 * Сколько ждём запись заказа в базу. По умолчанию у Prisma 5 с, и №2394
 * (25.12.2026) в них не уложился: запись заняла 5,5 с, клиент увидел ошибку.
 */
const ORDER_TX = { maxWait: 10_000, timeout: 20_000 };
/** Сколько раз пробуем записать заказ, если номер успел занять другой */
const NUMBER_ATTEMPTS = 5;

/**
 * Отпечаток заказа для сравнения «тот же самый».
 *
 * Позиции сортируются: порядок в корзине ничего не значит, а вот
 * несортированный список сделал бы два одинаковых заказа разными.
 */
function orderFingerprint(order: {
  type: string;
  paymentMethod: string;
  address?: Record<string, unknown> | null;
  items: { productId: string; qty: number }[];
}) {
  const address = order.address
    ? [order.address.street, order.address.house, order.address.flat]
        .map((part) => String(part ?? ""))
        .join("|")
    : "";
  const items = order.items
    .map((i) => `${i.productId}x${i.qty}`)
    .sort()
    .join(",");
  return [order.type, order.paymentMethod, address, items].join("#");
}

/**
 * Русское склонение после числа. Нужно ровно там, где текст видит клиент:
 * «в течение 1 минут» читается как небрежность и подрывает доверие к
 * остальному тексту на экране.
 */
function plural(n: number, one: string, few: string, many: string) {
  const mod10 = n % 10;
  const mod100 = n % 100;
  if (mod10 === 1 && mod100 !== 11) return one;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return few;
  return many;
}

/**
 * Ядро заказов.
 *
 * Сходимость кассы (главный инвариант): все позиции уходят в Poster по
 * полным кассовым ценам. Скидочная часть (акции, баллы, промокоды) и
 * онлайн-оплата передаются предоплатой payment{sum} — в чеке Poster это
 * «Личная интеграция». Остаток кассир закрывает реальным методом. Тогда
 * выручка Poster сходится с деньгами при закрытии смены.
 *
 * Заказ из двух отделов расщепляется на OrderDispatch — по одному
 * входящему заказу в каждый аккаунт Poster, с пометкой «часть X/Y» в
 * комментарии, чтобы отделы знали об общем заказе.
 */
/// Решение кассира о деньгах при отмене оплаченного онлайн заказа.
export type OperatorCancelRefund =
  | { mode: "FULL" }
  | { mode: "NONE" }
  | { mode: "PARTIAL"; amount: number };

@Injectable()
export class OrdersService {
  private readonly logger = new Logger(OrdersService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly poster: PosterClient,
    private readonly promotions: PromotionsService,
    private readonly loyalty: LoyaltyService,
    private readonly notifications: NotificationsService,
    private readonly availability: AvailabilityService,
    private readonly cancelReasons: CancelReasonsService,
    private readonly legal: LegalService,
    private readonly addresses: AddressesService,
    private readonly telegram: TelegramService,
    private readonly serviceReceipt: ServiceReceiptService,
    private readonly messages: OrderMessagesService,
    private readonly payments: PaymentsService,
    // Касса WDrink как отдел (DECISIONS §15). Последним: без отдела WDRINK
    // не используется вовсе.
    private readonly wdrink?: WdrinkClient,
  ) {}

  private readonly zoneTerms = new ZoneTermsSeen();

  async createOrder(
    tenantSlug: string,
    dto: CreateOrderDto,
    authCustomer?: { sub: string; tenantId: string; phone: string },
    client?: { web: boolean; version?: string | null; platform?: string | null; lang?: string | null },
  ) {
    const tenant = await this.prisma.tenant.findUnique({
      where: { slug: tenantSlug },
      include: { venues: { where: { isActive: true }, take: 1 } },
    });
    if (!tenant) throw new NotFoundException("Unknown tenant");

    // Устаревшее приложение (1.0.0 не умеет закрываться само) — отказ с
    // просьбой обновиться: этот текст старая версия покажет на оформлении
    if (client) {
      const refusal = appVersionRefusal(tenant.settings, client);
      if (refusal) throw new HttpException(refusal, 426); // Upgrade Required
    }
    const venue = tenant.venues[0];
    if (!venue) throw new BadRequestException("Нет активной точки");

    // Режим приёма, расписание, предзаказ и включённые способы оплаты.
    // Клиент прячет недоступные варианты, но решает сервер.
    const availability = this.availability.assertOrderAllowed(tenant.settings, {
      type: dto.type,
      paymentMethod: dto.paymentMethod,
      scheduledAt: dto.scheduledAt,
    });

    if (dto.type === "DELIVERY" && !dto.address) {
      throw new BadRequestException("Для доставки нужен адрес");
    }

    // «Сдача с» имеет смысл только для наличных
    if (dto.changeFrom != null) {
      if (dto.paymentMethod !== "CASH") {
        throw new BadRequestException(
          "Сдача указывается только при оплате наличными",
        );
      }
      if (!availability.payments.askChangeFrom) {
        throw new BadRequestException("Уточнение сдачи отключено");
      }
    }

    // Загружаем товары корзины и проверяем доступность
    const ids = dto.items.map((i) => i.productId);
    const products = await this.prisma.product.findMany({
      where: { id: { in: ids }, tenantId: tenant.id },
      include: { posterAccount: true, category: true, appCategory: true },
    });
    const byId = new Map(products.map((p) => [p.id, p]));
    const now = new Date();
    for (const item of dto.items) {
      const p = byId.get(item.productId);
      if (!p || !p.isVisible || !p.posterAccount.isActive) {
        throw new BadRequestException(`Товар недоступен: ${item.productId}`);
      }
      if (!p.isActive || !p.category.isActive) {
        throw new BadRequestException(
          `«${p.displayName ?? p.name}» сейчас в стоп-листе`,
        );
      }
      // Наш стоп со сроком (DECISIONS §12.3). Приложение такую позицию
      // показывает неактивной, но решает сервер: корзина могла пролежать
      // с прошлого захода, когда позиция ещё продавалась.
      const stoppedUntil =
        (p.appCategory?.stoppedUntil && p.appCategory.stoppedUntil > now
          ? p.appCategory.stoppedUntil
          : null) ??
        (p.stoppedUntil && p.stoppedUntil > now ? p.stoppedUntil : null);
      if (stoppedUntil) {
        throw new BadRequestException(
          `«${p.displayName ?? p.name}» временно недоступна — уберите её из корзины`,
        );
      }
    }

    // Расчёт. Цена клиента = priceOverride ?? кассовая цена.
    let subtotal = 0;
    for (const item of dto.items) {
      const p = byId.get(item.productId)!;
      const unit =
        (p.priceOverride ?? p.price) +
        (item.modifiers?.reduce((s, m) => s + m.price, 0) ?? 0);
      subtotal += unit * item.qty;
    }

    // Цена — по адресу: в зоне с особыми условиями она своя
    const delivery = deliveryPrice(tenant.settings, subtotal, dto.address);
    const zone = dto.type === "DELIVERY" ? delivery.zone : null;
    const unavailable = zone && zoneUnavailable(zone, availability.payments.kaspiOnline);
    if (unavailable) throw new BadRequestException(unavailable);

    let deliveryFee = 0;
    if (dto.type === "DELIVERY") {
      if (subtotal < delivery.minOrder) {
        throw new BadRequestException(
          `Минимальная сумма для доставки — ${delivery.minOrder} ₸ (доступен самовывоз)`,
        );
      }
      deliveryFee = delivery.fee;
    }

    const legalVersions = await this.legal.currentVersions(tenant.id);

    // Клиент по телефону (профиль сохраняется между заказами).
    // Формат единый с OTP, иначе один человек создаёт несколько профилей,
    // а Poster может отклонить заказ из-за невалидного номера.
    const normalizedPhone = normalizeKzPhone(dto.phone);
    const requestedPoints = dto.pointsToSpend ?? 0;
    const loyaltyPolicy = this.loyalty.policy(tenant.settings);
    if (
      requestedPoints > 0 &&
      (!authCustomer ||
        authCustomer.tenantId !== tenant.id ||
        authCustomer.phone !== normalizedPhone)
    ) {
      throw new BadRequestException(
        "Чтобы использовать баллы, войдите по номеру из заказа",
      );
    }
    let customer = authCustomer
      ? await this.prisma.customer.findFirst({
          where: {
            id: authCustomer.sub,
            tenantId: tenant.id,
            phone: normalizedPhone,
          },
        })
      : await this.prisma.customer.upsert({
          where: {
            tenantId_phone: { tenantId: tenant.id, phone: normalizedPhone },
          },
          create: {
            tenantId: tenant.id,
            phone: normalizedPhone,
            name: dto.name,
          },
          update: dto.name ? { name: dto.name } : {},
        });
    if (!customer) {
      throw new BadRequestException("Номер заказа не совпадает с профилем");
    }
    // Без имени заказ не оформить (Дом, 29.11.2026): постоянных клиентов
    // касса и курьеры узнают по имени, одного номера мало
    if (!dto.name?.trim() && !customer.name?.trim()) {
      throw new BadRequestException("Укажите имя — так кассир и курьер к вам обратятся");
    }
    if (authCustomer && dto.name && customer.name !== dto.name) {
      customer = await this.prisma.customer.update({
        where: { id: customer.id },
        data: { name: dto.name },
      });
    }
    // Незакрытый вопрос по прошлому заказу держит оформление нового.
    //
    // Иначе выходит так: кассир спросила, чего везти без пропавшего ролла,
    // человек не ответил и пошёл оформлять второй заказ — карточка с
    // вопросом на главном экране сменилась на новый заказ, вопрос ушёл из
    // виду, и через пять минут мы решили за него.
    //
    // Ждём именно **срока**, а не ответа: привязка к ответу заперла бы
    // клиента навсегда, если разбирательство зависнет (крон не отработал,
    // сбой в кассе). По сроку он свободен через пять минут в любом случае.
    // Согласие с офертой даётся оформлением заказа, а не отдельным экраном
    // при запуске (DECISIONS §12.36). Снимок редакций лежит в самом заказе
    // и отвечает на вопрос «с какой версией оформляли этот заказ»; отметка
    // в профиле отвечает на другой — «соглашался ли человек вообще».
    await this.prisma.customer.update({
      where: { id: customer.id },
      data: {
        legalVersions: legalVersions as object,
        legalAcceptedAt: new Date(),
      },
    });

    const pending = await this.prisma.order.findFirst({
      where: {
        customerId: customer.id,
        shortageState: "AWAITING_CUSTOMER",
        shortageDeadline: { gt: new Date() },
      },
      select: { number: true, shortageDeadline: true },
    });
    if (pending) {
      const leftMinutes = Math.max(
        1,
        Math.ceil((pending.shortageDeadline!.getTime() - Date.now()) / 60_000),
      );
      throw new BadRequestException(
        `Сначала ответьте по заказу №${pending.number}: там не оказалось одной ` +
          `позиции. Или подождите ${leftMinutes} мин — привезём остальное`,
      );
    }

    // Тот же заказ, отправленный дважды, — это не второй заказ.
    //
    // Защиты от повтора у создания заказа не было: хватало отвалившейся
    // сети и второго нажатия, чтобы на планшет уехало два одинаковых чека
    // и кухня приготовила всё дважды. Честный клиент ничего не заметит —
    // ему вернётся уже созданный заказ.
    const duplicate = await this.findRecentDuplicate(customer.id, dto);
    if (duplicate) {
      this.logger.warn(
        `Повтор заказа №${duplicate.number} от клиента ${customer.id} — ` +
          "возвращаем существующий вместо нового",
      );
      return {
        id: duplicate.id,
        number: duplicate.number,
        subtotal: duplicate.subtotal,
        deliveryFee: duplicate.deliveryFee,
        total: duplicate.total,
        pointsSpent: duplicate.pointsSpent,
        dispatches: duplicate.dispatches.map((d) => ({
          department: d.posterAccount.name,
          status: d.status,
        })),
      };
    }

    // Акции считаем после клиента: ограничения «первый заказ», «раз на
    // клиента» и лимит применений без него не проверить.
    const ordersBefore = await this.prisma.order.count({
      where: { customerId: customer.id },
    });
    let promo = await this.promotions.evaluate(
      tenant.id,
      dto.items,
      dto.promoCode,
      {
        subtotal,
        orderType: dto.type,
        customerId: customer.id,
        isFirstOrder: ordersBefore === 0,
        noFreeDelivery: !!zone,
      },
    );

    if (
      requestedPoints > 0 &&
      promo.applied.length > 0 &&
      !loyaltyPolicy.allowPointsWithPromotions
    ) {
      if (!dto.skipPromotions) {
        throw new BadRequestException(
          "Баллы нельзя использовать вместе с акцией. Выберите акцию или баллы",
        );
      }
      promo = {
        gifts: [],
        giftValue: 0,
        moneyDiscount: 0,
        freeDelivery: false,
        applied: [],
        appliedPromotions: [],
        nextGift: null,
      };
    }
    const giftProducts =
      promo.gifts.length > 0
        ? await this.prisma.product.findMany({
            where: { id: { in: promo.gifts.map((g) => g.productId) } },
          })
        : [];
    const giftById = new Map(giftProducts.map((p) => [p.id, p]));

    // Бесплатная доставка по акции применяется к уже посчитанной цене
    if (promo.freeDelivery) deliveryFee = 0;

    // Денежная скидка уменьшает сумму к оплате — в отличие от подарка,
    // за который клиент просто не платит. В Poster она уходит той же
    // «Личной интеграцией», что и баллы, иначе смена не сойдётся.
    const moneyDiscount = Math.min(promo.moneyDiscount, subtotal);
    const payableBeforePoints = subtotal + deliveryFee - moneyDiscount;

    // Потолок списания — настройка заведения. Приложение его показывает,
    // но решает сервер: корзина могла пролежать с прошлой настройки.
    const pointsSpent = this.loyalty.validateSpend(
      customer.pointsBalance,
      Math.min(
        payableBeforePoints,
        this.loyalty.maxSpend(tenant.settings, subtotal),
      ),
      requestedPoints,
    );
    const total = payableBeforePoints - pointsSpent;

    // Зона с особыми условиями: клиент должен был увидеть её цену. Новое
    // приложение показывает её само и присылает, сколько показало; старому
    // отвечаем условиями один раз, второе нажатие — согласие.
    if (zone) {
      const shown = dto.shownDeliveryFee === zone.fee;
      const agreed =
        shown || this.zoneTerms.check(`${tenant.id}|${normalizedPhone}|${zone.id}|${zone.fee}`);
      if (!agreed || (zone.prepayOnly && dto.paymentMethod !== "KASPI_ONLINE")) {
        throw new BadRequestException(zoneTerms(zone, total));
      }
    }

    // Крупный заказ — только с предоплатой. Считаем по итоговой сумме к
    // оплате: именно её мы теряем, если клиент не возьмёт заказ.
    const prepayRefusal = AvailabilityService.prepaymentRefusal(
      availability.payments,
      total,
      dto.paymentMethod,
    );
    if (prepayRefusal) throw new BadRequestException(prepayRefusal);

    const cancelWindowMs =
      availability.cancellation.customerWindowMinutes * 60_000;

    // Заказ + позиции + отправки + срок отправки в кассу в транзакции.
    //
    // Срок — обязательно вместе с заказом. Раньше его дописывали следом, и
    // №2394 (25.12.2026) остался без него: база записала заказ, но ответила
    // позже лимита, сервер счёл это ошибкой и до срока не дошёл. Повторное
    // нажатие клиента вернуло уже созданный заказ, и о нём не узнал никто —
    // ни Poster, ни Телеграм.
    const order = await this.withFreeNumber(() => this.prisma.$transaction(async (tx) => {
      const cancelUntil =
        cancelWindowMs > 0 ? new Date(Date.now() + cancelWindowMs) : null;
      const last = await tx.order.aggregate({
        where: { tenantId: tenant.id },
        _max: { number: true },
      });
      const created = await tx.order.create({
        data: {
          tenantId: tenant.id,
          venueId: venue.id,
          customerId: customer.id,
          number: (last._max.number ?? 0) + 1,
          cancelUntil,
          // Без окна отмены отправляем сразу ниже; срок — страховка: если
          // та отправка не состоится, заказ через минуту заберёт крон.
          dispatchAfter: new Date(
            cancelUntil
              ? cancelUntil.getTime() + DISPATCH_BUFFER_MS
              : Date.now() + DISPATCH_LEASE_MS,
          ),
          type: dto.type,
          address: dto.address ? { ...dto.address } : undefined,
          scheduledAt: dto.scheduledAt ? new Date(dto.scheduledAt) : null,
          comment: dto.comment ?? "",
          subtotal,
          deliveryFee,
          // Вся выгода клиента одной строкой: подарки, денежная скидка
          // и баллы. Ровно эта сумма гасится «Личной интеграцией».
          discount: promo.giftValue + moneyDiscount + pointsSpent,
          promoDiscount: moneyDiscount,
          pointsSpent,
          total,
          promoCode: dto.promoCode,
          changeFrom: dto.changeFrom ?? null,
          // Снимок действующих редакций: при споре видно, с какой
          // версией оферты клиент оформлял именно этот заказ
          legalVersions: legalVersions as object,
          paymentMethod: dto.paymentMethod,
          customerOrderNo:
            customer.legacyOrders +
            (await tx.order.count({
              where: { customerId: customer.id, status: { not: "CANCELLED" } },
            })) +
            1,
          paymentStatus:
            dto.paymentMethod === "KASPI_ONLINE" ? "PENDING" : "NOT_REQUIRED",
          items: {
            create: [
              ...dto.items.map((i) => {
                const p = byId.get(i.productId)!;
                return {
                  productId: p.id,
                  name: p.displayName ?? p.name,
                  price: p.priceOverride ?? p.price,
                  qty: i.qty,
                  modifiers: (i.modifiers ?? []).map((m) => ({
                    ...(m.posterId ? { posterId: m.posterId } : {}),
                    name: m.name,
                    price: m.price,
                    ...(m.qty ? { qty: m.qty } : {}),
                  })),
                };
              }),
              ...promo.gifts.map((g) => ({
                productId: g.productId,
                name: g.name,
                price: g.price, // полная цена — для Poster и интеграции
                qty: g.qty,
                isGift: true,
              })),
            ],
          },
        },
        include: { items: true },
      });

      await this.loyalty.spendForOrder(tx, {
        tenantId: tenant.id,
        customerId: customer.id,
        orderId: created.id,
        orderNumber: created.number,
        amount: pointsSpent,
      });

      // Расщепление по отделам (включая отделы подарочных позиций)
      const accountIds = [
        ...new Set([
          ...dto.items.map((i) => byId.get(i.productId)!.posterAccountId),
          ...promo.gifts.map((g) => giftById.get(g.productId)!.posterAccountId),
        ]),
      ];
      for (const accId of accountIds) {
        await tx.orderDispatch.create({
          data: { orderId: created.id, posterAccountId: accId },
        });
      }
      // Фиксируем применения акций: на них держатся лимиты «первый заказ»
      // и «раз на клиента». Ключ (акция, заказ) уникален, поэтому повтор
      // не съедает лимит дважды.
      await this.promotions.recordUses(
        tenant.id,
        created.id,
        customer.id,
        promo.appliedPromotions,
        tx,
      );
      return created;
    }, ORDER_TX));

    // Адрес запоминаем вне транзакции: справочник для следующего заказа —
    // удобство, и его сбой не должен отменять уже принятый заказ.
    if (dto.type === "DELIVERY" && dto.address && customer.id) {
      try {
        await this.addresses.remember(tenant.id, customer.id, dto.address);
      } catch (error) {
        this.logger.warn(`Не удалось запомнить адрес заказа: ${String(error)}`);
      }
    }

    // Отправка на планшеты — вне транзакции (сетевые вызовы).
    //
    // Пока у клиента есть право отменить, заказ в кассу не уходит вовсе:
    // тогда отмена в это окно не оставляет чека, который кассир должна
    // искать и отклонять, и она о заказе просто не узнаёт. Срок кладём в
    // базу, отправляет крон — таймер в памяти умер бы вместе с
    // контейнером при деплое, и заказ не уехал бы никогда.
    if (cancelWindowMs > 0) {
      this.logger.log(
        order.paymentMethod === "KASPI_ONLINE"
          ? `Заказ №${order.number}: ждём оплату Kaspi, в кассу — только после неё`
          : `Заказ №${order.number}: отправка в кассу через ` +
              `${Math.round((cancelWindowMs + DISPATCH_BUFFER_MS) / 1000)} с — идёт окно отмены`,
      );
    } else {
      await this.dispatchToPoster(order.id);
      await this.prisma.order.update({
        where: { id: order.id },
        data: { dispatchAfter: null },
      });
    }

    // «Похоже на перезаказ» проверяем не здесь, а при отправке на кухню:
    // в минутное окно отмены первый заказ ещё может исчезнуть, и тогда
    // никакого «второго заказа» нет.

    const fresh = await this.prisma.order.findUniqueOrThrow({
      where: { id: order.id },
      include: { dispatches: { include: { posterAccount: true } } },
    });
    return {
      id: fresh.id,
      number: fresh.number,
      subtotal,
      deliveryFee,
      total,
      pointsSpent,
      cancelUntil: fresh.cancelUntil,
      dispatchAfter: fresh.dispatchAfter,
      dispatches: fresh.dispatches.map((d) => ({
        department: d.posterAccount.name,
        status: d.status,
      })),
    };
  }

  /**
   * Говорит кассе, что заказ умер и чек надо отклонить руками.
   *
   * Это единственное событие, о котором планшет узнать не может: на
   * отмену в Poster ничего не отправляется, отменить входящий заказ через
   * API нельзя, и чек продолжает лежать как живой. Без сообщения кассир
   * приготовит еду по отменённому заказу — и узнает об этом, только если
   * сама заглянет в консоль.
   *
   * Если чек уже отклонён или его не было вовсе, молчим: сообщение без
   * действия учит не читать этот канал.
   */
  private async announceCancellation(orderId: string) {
    try {
      const order = await this.prisma.order.findUnique({
        where: { id: orderId },
        select: {
          number: true,
          tenantId: true,
          total: true,
          cancelReason: true,
          cancelledBy: true,
          cancelledByName: true,
          paymentMethod: true,
          paidAt: true,
          paymentRefunds: {
            select: { amount: true, idempotencyKey: true },
          },
          customer: { select: { phone: true } },
          dispatches: {
            select: {
              status: true,
              posterStatus: true,
              posterOrderId: true,
              posterAccountId: true,
              posterAccount: { select: { name: true, kind: true } },
            },
          },
        },
      });
      if (!order) return;
      const who = cancelledByText(order.cancelledBy, order.cancelledByName);

      // Дошёл ли заказ до кухни вообще. Отменённый в бесплатное окно не
      // уходил на планшеты, никто ничего не готовил и не терял.
      const reachedKitchen = (order.dispatches ?? []).some(
        (d) =>
          d.status === "SENT" &&
          d.posterOrderId &&
          d.posterOrderId !== "dry-run",
      );

      // Руководству — только то, что стоило денег или требует разговора.
      // Клиент передумал за полминуты, кухня об этом не узнала — сообщать
      // не о чем, а поток таких сообщений и есть то замыливание, из-за
      // которого перестают замечать важное (DECISIONS §12.11).
      // Неоплаченный заказ, снятый системой, тоже ничего не стоил.
      if (
        reachedKitchen ||
        !["CUSTOMER", "SYSTEM"].includes(order.cancelledBy ?? "")
      ) {
        await this.telegram.notify(
          order.tenantId,
          `🚫 <b>Заказ №${order.number} отменён ${who}</b>` +
            (order.cancelReason ? `\nПричина: ${order.cancelReason}` : "") +
            `\nСумма: ${order.total} ₸` +
            moneyLine(order), 'alerts',
        );
      }

      // Кассе — только если есть что отклонять. Сообщение без действия
      // учит не читать этот канал.
      // Касса WDrink получает отмену сама (окно «не готовьте»), отклонять
      // там ничего не нужно.
      const live = (order.dispatches ?? []).filter(
        (d) =>
          d.status === "SENT" &&
          d.posterStatus !== "REJECTED" &&
          d.posterOrderId &&
          d.posterOrderId !== "dry-run" &&
          !isWdrink(d.posterAccount),
      );
      if (live.length === 0) return;
      await this.telegram.notifyCashier(
        order.tenantId,
        `🚫 <b>Заказ №${order.number} отменён ${who}</b>` +
          (order.cancelReason ? `\n${order.cancelReason}` : "") +
          `\n\nОтклоните на планшете:\n` +
          live
            .map((d) => `• ${d.posterAccount.name} — чек №${d.posterOrderId}`)
            .join("\n"), undefined, { topic: 'alerts' },
      );

      // И тем же сообщением — на сам планшет. Телеграм кассир может не
      // увидеть посреди смены, а печатающийся чек не заметить нельзя.
      // Шлём в каждый отдел отдельно: отклонять чек каждому свой.
      for (const d of live) {
        await this.serviceReceipt.send(
          d.posterAccountId,
          `ЗАКАЗ №${order.number} ОТМЕНЁН ${who.toUpperCase()}. ` +
            `ОТКЛОНИТЕ ЧЕК №${d.posterOrderId}, НЕ ГОТОВЬТЕ.` +
            (order.cancelReason ? ` Причина: ${order.cancelReason}.` : ""),
          order.customer?.phone ?? "",
        );
      }
    } catch (e) {
      // Побочный канал: сообщение не должно ломать саму отмену
      this.logger.warn(`Сообщение об отмене не ушло: ${e}`);
    }
  }

  /**
   * Другие живые заказы этих же клиентов — сигнал «похоже на перезаказ».
   *
   * Только сигнал: ни один заказ автоматически не отменяется. Отменить
   * чек в Poster нельзя, и «аннулировали старый» жило бы только у нас,
   * пока кухня его готовит. А второй заказ часто настоящий — себе и
   * родителям, или семья попросила добавки. Ошибиться в эту сторону
   * дороже: не отменили лишний — потеряли немного еды, отменили
   * настоящий — человек остался голодным.
   */
  /**
   * «Похоже на перезаказ» — кассе, а не только пометкой в консоли.
   * При обычном заказе она в консоль не заходит вовсе и предупреждение
   * не увидит, а решать, что готовить, нужно в ближайшие минуты.
   * Автоматически по-прежнему ничего не отменяется (DECISIONS §12.10).
   */
  private async warnPossibleReorder(
    tenantId: string,
    customerId: string,
    phone: string,
    orderNumber: number,
  ) {
    try {
      const others = (await this.otherActiveOrders(tenantId, [customerId]))
        .get(customerId)
        ?.filter((n) => n !== orderNumber);
      if (others && others.length > 0) {
        await this.telegram.notifyCashier(
          tenantId,
          `♻️ <b>Похоже на перезаказ</b>\nКлиент ${phone} оформил ` +
            `№${orderNumber}, а у него уже ${others.length === 1 ? "есть заказ" : "есть заказы"} ` +
            `№${others.join(", №")}.\nУточните, что готовить, лишний отмените.`, undefined, { topic: 'orders' },
        );
      }
    } catch (e) {
      this.logger.warn(`Сообщение о перезаказе не ушло: ${e}`);
    }
  }

  async otherActiveOrders(tenantId: string, customerIds: string[]) {
    const ids = [...new Set(customerIds.filter(Boolean))];
    if (ids.length === 0) return new Map<string, number[]>();

    const active = await this.prisma.order.findMany({
      where: {
        tenantId,
        customerId: { in: ids },
        status: { in: ["NEW", "ACCEPTED", "COOKING", "READY", "ON_WAY"] },
        // Считаем только заказы, которые кухня уже получила. Заказ в окне
        // отмены и неоплаченный Kaspi до кассы не дошли — это не «второй
        // заказ», и предупреждать о нём рано.
        dispatches: { some: { status: "SENT", posterOrderId: { not: null } } },
      },
      select: { id: true, number: true, customerId: true },
      orderBy: { number: "asc" },
    });

    const byCustomer = new Map<string, number[]>();
    for (const order of active) {
      if (!order.customerId) continue;
      const list = byCustomer.get(order.customerId) ?? [];
      list.push(order.number);
      byCustomer.set(order.customerId, list);
    }
    return byCustomer;
  }

  /**
   * Номер заказа — «последний + 1», и два клиента, оформившие одновременно,
   * получали один и тот же: второму база отказывала, и он видел ошибку
   * (23 и 24.12.2026). Берём следующий номер и записываем заново.
   */
  private async withFreeNumber<T>(create: () => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await create();
      } catch (e) {
        const taken =
          e instanceof Prisma.PrismaClientKnownRequestError &&
          e.code === "P2002" &&
          (e.meta?.target as string[] | undefined)?.includes("number");
        if (!taken || attempt >= NUMBER_ATTEMPTS) throw e;
        this.logger.warn(`Номер заказа занял другой клиент — берём следующий (попытка ${attempt + 1})`);
      }
    }
  }

  /**
   * Ищет только что созданный такой же заказ этого клиента.
   *
   * Окно намеренно короткое: две минуты — это про сорвавшийся запрос и
   * повторное нажатие, а не про «передумал и заказал ещё». Человек,
   * который через полчаса заказывает то же самое, делает это осознанно, и
   * подменять ему заказ старым было бы враньём.
   *
   * Сравниваем состав, способ получения, оплату и адрес. Тот же набор
   * блюд на другой адрес — обычное дело (себе и родителям), и это разные
   * заказы.
   */
  private async findRecentDuplicate(
    customerId: string,
    dto: CreateOrderDto,
    now = new Date(),
  ) {
    const recent = await this.prisma.order.findMany({
      where: {
        customerId,
        status: { not: "CANCELLED" },
        createdAt: { gt: new Date(now.getTime() - DUPLICATE_WINDOW_MS) },
      },
      include: {
        items: true,
        dispatches: { include: { posterAccount: { select: { name: true } } } },
      },
      orderBy: { createdAt: "desc" },
    });
    if (recent.length === 0) return null;

    const wanted = orderFingerprint({
      type: dto.type,
      paymentMethod: dto.paymentMethod,
      address: dto.address as unknown as Record<string, unknown> | undefined,
      items: dto.items.map((i) => ({ productId: i.productId, qty: i.qty })),
    });

    return (
      recent.find(
        (order) =>
          orderFingerprint({
            type: order.type,
            paymentMethod: order.paymentMethod,
            address: order.address as Record<string, unknown> | null,
            items: order.items
              .filter((i) => !i.isGift)
              .map((i) => ({ productId: i.productId ?? "", qty: i.qty })),
          }) === wanted,
      ) ?? null
    );
  }

  /**
   * Отправляет каждую часть заказа в свой аккаунт Poster.
   *
   * `resend` — id частей, которые нужно отправить заново с исправленным
   * составом после нехватки позиции (DECISIONS §12.9). Poster не умеет
   * менять состав уже отправленного входящего заказа: в API есть только
   * создание и чтение. Поэтому «исправить» — значит создать новый
   * входящий заказ, а старый кассир отклоняет на планшете; его номер
   * уходит в комментарий и в `replacedOrders`, чтобы два чека на один
   * заказ не выглядели дублем при разборе смены.
   */
  async dispatchToPoster(orderId: string, options?: { resend?: string[] }) {
    const order = await this.prisma.order.findUniqueOrThrow({
      where: { id: orderId },
      include: {
        items: { include: { product: true } },
        dispatches: {
          include: { posterAccount: true },
          orderBy: { posterAccount: { sortOrder: "asc" } },
        },
        customer: true,
        tenant: { select: { settings: true } },
      },
    });

    // Онлайн-заказ не должен попасть на кухню по одному факту создания.
    // Только подтверждённый Kaspi Processed открывает отправку в Poster.
    if (
      order.paymentMethod === "KASPI_ONLINE" &&
      !["PAID", "PARTIALLY_REFUNDED"].includes(order.paymentStatus)
    ) {
      throw new BadRequestException(
        `Заказ №${order.number}: оплата Kaspi ещё не подтверждена`,
      );
    }
    // Заказ впервые уходит на кухню — теперь и время проверить, нет ли у
    // клиента другого заказа, который кухня уже получила. Раньше любой
    // заказ проверялся сразу при оформлении, и отменённый за минуту
    // первый заказ давал ложное «похоже на перезаказ».
    if (
      !options?.resend &&
      order.customerId &&
      order.customer &&
      order.dispatches.every((d) => d.status === "PENDING")
    ) {
      await this.warnPossibleReorder(
        order.tenantId,
        order.customerId,
        order.customer.phone,
        order.number,
      );
    }

    const resendIds = new Set(options?.resend ?? []);
    // Часть, в которой не осталось ни одной позиции, из нумерации выпадает:
    // иначе «часть 1/2» ссылалась бы на планшет, который ничего не готовит,
    // а стоимость доставки повисла бы на несуществующем чеке.
    const parts = order.dispatches.filter((d) => d.status !== "VOID");
    // Отсутствующие позиции в кассу не уходят — ни в состав, ни в суммы.
    const liveItems = order.items.filter((it) => !it.isUnavailable);
    // Предоплата «Личной интеграцией» — это баллы И денежная скидка по
    // акциям: и то, и другое клиент не платит наличными, но в кассе
    // позиции стоят полную цену.
    let remainingPrepaid = order.pointsSpent + order.promoDiscount;
    const prepaidByDispatch = new Map<string, number>();
    for (const part of parts) {
      const payableInPart = liveItems
        .filter(
          (it) =>
            !it.isGift && it.product?.posterAccountId === part.posterAccountId,
        )
        .reduce((sum, it) => {
          const modifierTotal = ((it.modifiers as any[]) ?? []).reduce(
            (modifierSum, modifier) =>
              modifierSum +
              Number(modifier.price ?? 0) * Number(modifier.qty ?? 1),
            0,
          );
          return sum + (it.price + modifierTotal) * it.qty;
        }, 0);
      const allocated = Math.min(remainingPrepaid, payableInPart);
      prepaidByDispatch.set(part.id, allocated);
      remainingPrepaid -= allocated;
    }
    // Первая отправка заказа на кухню — момент, когда о нём пишем в
    // телеграм кассы. Не при создании: в окно отмены клиент мог передумать,
    // и кассир увидел бы заказ, которого нет. Исправленный состав и
    // повторы после сбоя второго сообщения не дают.
    const firstSend =
      resendIds.size === 0 && parts.every((d) => d.status !== 'SENT');
    let sentNow = 0;
    const failedNow: { name: string; error: string }[] = [];
    for (let i = 0; i < parts.length; i++) {
      const d = parts[i];
      const resending = resendIds.has(d.id);
      if (d.status === "SENT" && !resending) continue;

      // Касса WDrink — свой канал: номер, напитки и количество, без
      // телефона, адреса и комментария (DECISIONS §15).
      if (isWdrink(d.posterAccount)) {
        if (await this.sendWdrinkPart(order, d, liveItems, resending)) sentNow++;
        continue;
      }

      // Кассира просили не принимать заказ, пока идёт разбирательство, но
      // если чек всё же приняли, второй такой же — это две готовки и два
      // чека. Тогда отправку отменяем и оставляем ошибку в ленте: править
      // состав придётся на планшете руками.
      if (resending && d.posterOrderId && d.posterOrderId !== "dry-run") {
        let accepted = false;
        try {
          const live = await this.poster.getIncomingOrder(
            d.posterAccount.token,
            d.posterOrderId,
          );
          accepted = live.status === 1;
        } catch (e) {
          this.logger.warn(`Проверка чека ${d.posterOrderId} не удалась: ${e}`);
        }
        if (accepted) {
          this.logger.error(
            `Заказ №${order.number}: чек №${d.posterOrderId} (${d.posterAccount.name}) ` +
              "уже принят — исправленный состав не отправлен",
          );
          await this.prisma.orderDispatch.update({
            where: { id: d.id },
            data: {
              error:
                `Чек №${d.posterOrderId} приняли до ответа клиента — ` +
                "исправьте состав на планшете вручную",
            },
          });
          continue;
        }
      }

      const items = liveItems.filter(
        (it) => it.product?.posterAccountId === d.posterAccountId,
      );
      // Кассир должен понять с чека, что старый заказ надо отклонить, —
      // отдельного канала связи с планшетом у нас нет.
      const replaceNote = resending
        ? `СОСТАВ ИЗМЕНЁН — ЧЕК №${d.posterOrderId ?? "—"} ОТКЛОНИТЬ, готовить этот`
        : "";
      const partNote =
        parts.length > 1
          ? `ОБЩИЙ ЗАКАЗ №${order.number}: часть ${i + 1}/${parts.length} (${parts
              .filter((p) => p.id !== d.id)
              .map((p) => p.posterAccount.name)
              .join(", ")})`
          : "";
      const tz = (order.tenant?.settings as any)?.timezone ?? "Asia/Almaty";
      // Сдачу показываем только на первой части: разменивает один кассир,
      // а видеть строку на обоих планшетах — путаница.
      const pay = payStatus(order, { withChange: i === 0 });

      // «Личная интеграция» этой части: подарки + списанные баллы.
      const giftIntegrationSum = items
        .filter((it) => it.isGift)
        .reduce((s, it) => s + it.price * it.qty, 0);
      const prepaidIntegrationSum = prepaidByDispatch.get(d.id) ?? 0;
      const integrationSum = giftIntegrationSum + prepaidIntegrationSum;
      const giftNote = items
        .filter((it) => it.isGift)
        .map((it) => `ПОДАРОК ПО АКЦИИ: ${it.name} ×${it.qty} (оплачен интеграцией)`)
        .join(" | ");
      // Кассиру важно видеть, чем закрыта разница: баллами клиента или
      // скидкой по акции — это разные разговоры при спорах.
      const pointsNote =
        prepaidIntegrationSum > 0
          ? `${
              order.promoDiscount > 0 && order.pointsSpent > 0
                ? "БАЛЛЫ И СКИДКА"
                : order.promoDiscount > 0
                  ? "СКИДКА ПО АКЦИИ"
                  : "БАЛЛЫ ПРИЛОЖЕНИЯ"
            }: ${prepaidIntegrationSum} ₸ (оплачено интеграцией)`
          : "";
      const comment = posterComment({
        number: order.number,
        scheduledAt: order.scheduledAt,
        tz,
        pay,
        wish: order.comment,
        notes: [replaceNote, giftNote, pointsNote, partNote],
      });

      const addr = order.address as any;

      // Дев-режим: не слать на боевые планшеты
      if (process.env.POSTER_DRY_RUN === "1") {
        this.logger.warn(
          `DRY RUN: заказ №${order.number} часть ${i + 1}/${parts.length} → ` +
            `${d.posterAccount.name}: ${items.map((x) => `${x.name}×${x.qty}`).join(", ")}${partNote}` +
            // Комментарий кассира целиком: по нему проверяем сдачу,
            // предзаказ и пометки подарков перед боевым тестом
            `\n  комментарий в Poster:\n${comment}`,
        );
        await this.prisma.orderDispatch.update({
          where: { id: d.id },
          data: {
            status: "SENT",
            posterOrderId: "dry-run",
            sentAt: new Date(),
            ...(resending ? { replacedOrders: this.withReplaced(d) } : {}),
          },
        });
        sentNow++;
        continue;
      }

      try {
        const res = await this.poster.createIncomingOrder(
          d.posterAccount.token,
          {
            spot_id: 1,
            phone: order.customer?.phone ?? "",
            service_mode: order.type === "DELIVERY" ? 3 : 2,
            // Один текст и на кассовый чек, и на бегунок повару (Poster
            // не даёт их разделить). Первыми — время и оплата: кассиры
            // пропускали предзаказ в конце строки, а кухне время важнее
            // всего — заказ на 19:30 сейчас готовить не надо.
            comment,
            // Адрес в Poster не отправляем (Дом, 07.12.2026): бланк доставки
            // печатает его всегда, а чек уходит с пакетом. Курьер видит адрес
            // в своём приложении. Заглушка — чтобы Poster принял доставку.
            client_address:
              order.type === "DELIVERY" && addr
                ? { address1: "Адрес — в приложении курьера" }
                : undefined,
            products: mergePosterProducts(items.map((it) => {
              const selected = (it.modifiers as any[]) ?? [];
              const posterMods = posterModifications(
                it.product?.modifiers,
                selected,
              );
              return {
                product_id: Number(it.product!.posterId),
                count: it.qty,
                // выбор в наборах тех.карты: [{m: dish_modification_id, a: кол-во}]
                modification:
                  posterMods.length > 0
                    ? JSON.stringify(posterMods)
                    : undefined,
              };
            })),
            // Стоимость доставки вешаем на первую часть, чтобы не задвоить
            delivery_price:
              i === 0 && order.deliveryFee > 0
                ? order.deliveryFee * 100
                : undefined,
            payment:
              integrationSum > 0
                ? { type: 1, sum: integrationSum * 100, currency: "KZT" }
                : undefined,
          },
        );
        await this.prisma.orderDispatch.update({
          where: { id: d.id },
          data: {
            status: "SENT",
            posterOrderId: String(res.incoming_order_id),
            sentAt: new Date(),
            // Новый чек — новая жизнь: старый статус с планшета относится
            // к отклонённому заказу и сбил бы агрегацию.
            posterStatus: null,
            error: null,
            ...(resending ? { replacedOrders: this.withReplaced(d) } : {}),
          },
        });
        sentNow++;
      } catch (e) {
        this.logger.error(`Dispatch ${d.id} failed: ${e}`);
        await this.prisma.orderDispatch.update({
          where: { id: d.id },
          data: { status: "FAILED", error: String(e) },
        });
        failedNow.push({ name: d.posterAccount.name, error: String(e) });
      }
    }

    // Чек не дошёл до Poster — раньше это видел только лог сервера, и №357
    // (27.11.2026) кассир спасла сама, заметив пустой планшет. Пишем сразу
    // в группу кассиров; если не ушло ни одной части, сообщения о заказе
    // не будет вовсе — тогда кладём в это сообщение весь заказ.
    if (failedNow.length > 0) {
      await this.announceDispatchFailure(
        order,
        failedNow,
        firstSend && sentNow === 0 ? liveItems : null,
      );
    }

    if (firstSend && sentNow > 0) {
      try {
        const posted = await this.telegram.notifyCashier(
          order.tenantId,
          newOrderMessage(order, liveItems),
          actionsButton(order.id),
          { topic: 'orders', links: false, silent: order.scheduledAt == null },
        );
        // Запоминаем, где лежит сообщение: «№N» в других сообщениях бота
        // будет вести прямо на него
        if (posted.messageId && posted.chatId) {
          await this.prisma.order.update({
            where: { id: order.id },
            data: { cashierChatId: posted.chatId, cashierMessageId: posted.messageId },
          });
        }
      } catch (e) {
        this.logger.warn(`Сообщение о заказе №${order.number} не ушло: ${e}`);
      }
    }
  }

  /**
   * Отправка части на кассу WDrink.
   *
   * В отличие от Poster, заказ в WDrink можно отменить, поэтому новый
   * состав после нехватки не требует от кассира ничего: старый заказ
   * снимаем сами («REPLACED» — на кассе без окна об отмене), новый уходит
   * под следующим номером.
   */
  private async sendWdrinkPart(
    order: {
      number: number;
      scheduledAt: Date | null;
    },
    d: {
      id: string;
      posterAccountId: string;
      posterOrderId: string | null;
      posterStatus: string | null;
      replacedOrders: unknown;
      posterAccount: { name: string; token: string; apiUrl: string | null; preorderLeadMin: number };
    },
    liveItems: {
      qty: number;
      price: number;
      name: string;
      product: { posterAccountId: string; posterId: string | null } | null;
    }[],
    resending: boolean,
  ): Promise<boolean> {
    const items = liveItems.filter((it) => it.product?.posterAccountId === d.posterAccountId);
    if (resending && d.posterStatus === "ACCEPTED") {
      // Принятый заказ касса уже провела и бариста готовит: подменять
      // состав поверх — две готовки. Как и с Poster, только руками.
      await this.prisma.orderDispatch.update({
        where: { id: d.id },
        data: {
          error: `«${d.posterAccount.name}» уже принял заказ — исправьте состав с кассой WeDrink вручную`,
        },
      });
      return false;
    }
    const replaced = resending
      ? this.withReplaced(d)
      : Array.isArray(d.replacedOrders)
        ? d.replacedOrders
        : [];
    const externalId = wdrinkExternalId(d.id, replaced.length);
    const now = new Date();
    const showAt = wdrinkShowAt(order.scheduledAt, d.posterAccount.preorderLeadMin, now);
    const body = {
      external_id: externalId,
      number: order.number,
      items: wdrinkItems(items),
      ...(showAt ? { show_at: showAt.toISOString() } : {}),
    };

    if (wdrinkDryRun()) {
      this.logger.warn(
        `DRY RUN: заказ №${order.number} → ${d.posterAccount.name} (WDrink): ` +
          `${items.map((x) => `${x.name}×${x.qty}`).join(", ")}` +
          (showAt ? `, показать в ${showAt.toISOString()}` : ""),
      );
      await this.prisma.orderDispatch.update({
        where: { id: d.id },
        data: {
          status: "SENT",
          posterOrderId: "dry-run",
          sentAt: now,
          showAt,
          ...(resending ? { replacedOrders: replaced } : {}),
        },
      });
      return true;
    }

    try {
      if (!this.wdrink) throw new Error("Клиент WDrink не подключён");
      if (resending && d.posterOrderId && d.posterOrderId !== "dry-run") {
        try {
          await this.wdrink.cancelOrder(d.posterAccount, d.posterOrderId, "REPLACED");
        } catch (e) {
          this.logger.warn(`WDrink: старый заказ ${d.posterOrderId} не снят: ${e}`);
        }
      }
      await this.wdrink.createOrder(d.posterAccount, body);
      await this.prisma.orderDispatch.update({
        where: { id: d.id },
        data: {
          status: "SENT",
          posterOrderId: externalId,
          sentAt: now,
          showAt,
          posterStatus: null,
          error: null,
          acceptReminders: 0,
          ...(resending ? { replacedOrders: replaced } : {}),
        },
      });
      return true;
    } catch (e) {
      this.logger.error(`WDrink: часть ${d.id} заказа №${order.number} не ушла: ${e}`);
      await this.prisma.orderDispatch.update({
        where: { id: d.id },
        data: { status: "FAILED", error: String(e) },
      });
      return false;
    }
  }

  /**
   * Снимает части WDrink отменённого заказа: на кассе окно «не готовьте»,
   * продажа сторнируется. Кассиру PizzBurg отклонять здесь нечего.
   */
  private async cancelWdrinkParts(orderId: string) {
    if (!this.wdrink || wdrinkDryRun()) return;
    const parts = await this.prisma.orderDispatch.findMany({
      where: { orderId, status: "SENT", posterOrderId: { not: null } },
      include: { posterAccount: true },
    });
    for (const d of parts) {
      if (!isWdrink(d.posterAccount) || !d.posterOrderId || d.posterOrderId === "dry-run") continue;
      try {
        const res = await this.wdrink.cancelOrder(d.posterAccount, d.posterOrderId, "CUSTOMER");
        await this.prisma.orderDispatch.update({
          where: { id: d.id },
          data: { posterStatus: wdrinkPartStatus(res.status) },
        });
      } catch (e) {
        this.logger.error(`WDrink: отмена части ${d.id} не дошла: ${e}`);
      }
    }
  }

  /** Дописывает отменяемый чек в историю замен этой части */
  private withReplaced(dispatch: {
    posterOrderId: string | null;
    replacedOrders: unknown;
  }) {
    const previous = Array.isArray(dispatch.replacedOrders)
      ? dispatch.replacedOrders
      : [];
    if (!dispatch.posterOrderId) return previous;
    return [
      ...previous,
      {
        posterOrderId: dispatch.posterOrderId,
        replacedAt: new Date().toISOString(),
      },
    ];
  }

  /**
   * Подтягивает статусы частей заказа с планшетов Poster и агрегирует
   * статус заказа. Пуш клиенту (позже) триггерится «главным» отделом:
   * при общем заказе — основной (меньший sortOrder аккаунта).
   */
  async syncStatus(orderId: string) {
    const order = await this.prisma.order.findUniqueOrThrow({
      where: { id: orderId },
      include: {
        dispatches: { include: { posterAccount: true } },
        items: {
          select: {
            id: true,
            isGift: true,
            isUnavailable: true,
            product: { select: { posterAccountId: true, posterId: true } },
          },
        },
      },
    });

    const map: Record<number, string> = {
      0: "NEW",
      1: "ACCEPTED",
      7: "REJECTED",
    };
    // Касса WDrink нажала «Нет позиции»: отдел → номера позиций WDrink
    const wdrinkShortage = new Map<string, string[]>();
    for (const d of order.dispatches) {
      if (
        d.status !== "SENT" ||
        !d.posterOrderId ||
        d.posterOrderId === "dry-run"
      )
        continue;
      try {
        if (isWdrink(d.posterAccount)) {
          if (!this.wdrink) continue;
          const res = await this.wdrink.getOrder(d.posterAccount, d.posterOrderId);
          await this.prisma.orderDispatch.update({
            where: { id: d.id },
            data: { posterStatus: wdrinkPartStatus(res.status) },
          });
          if (res.status === "SHORTAGE") {
            wdrinkShortage.set(d.posterAccountId, res.unavailable_item_ids ?? []);
          }
          continue;
        }
        const res = await this.poster.getIncomingOrder(
          d.posterAccount.token,
          d.posterOrderId,
        );
        await this.prisma.orderDispatch.update({
          where: { id: d.id },
          data: { posterStatus: map[res.status] ?? `UNKNOWN_${res.status}` },
        });
      } catch (e) {
        this.logger.warn(`Status sync failed for dispatch ${d.id}: ${e}`);
      }
    }

    const fresh = await this.prisma.orderDispatch.findMany({
      where: { orderId },
      include: { posterAccount: { select: { name: true, sortOrder: true } } },
      orderBy: { posterAccount: { sortOrder: "asc" } },
    });

    // Пока клиент выбирает, судьба отдела с нехваткой ещё не решена: его
    // чек будет отправлен заново, и кассир отклонит старый. Считать этот
    // отказ отказом отдела нельзя — иначе разбирательство по одному роллу
    // отменяло бы заказ ровно в тот момент, когда мы спрашиваем клиента.
    // Погашенные части (VOID) не считаются по той же причине: готовить в
    // них уже нечего.
    const undecided = new Set(
      order.shortageState === "AWAITING_CUSTOMER"
        ? order.items
            .filter((i) => i.isUnavailable)
            .map((i) => i.product?.posterAccountId)
        : [],
    );
    const counted = fresh.filter(
      (d) => d.status !== "VOID" && !undecided.has(d.posterAccountId),
    );

    // Главный отдел = первый по sortOrder среди частей заказа
    const main = counted[0];
    let orderStatus = order.status;
    // Отказ основного отдела отменяет заказ целиком, вместе со второй
    // частью: через него идёт большинство позиций, и без них заказ обычно
    // не имеет смысла. Раньше условием было «отказались все», и отказ
    // одного отдела оставлял заказ живым — клиент ждал полный состав, а
    // приехала бы половина.
    //
    // Обратный случай — отказ второго отдела при живом основном — заказ
    // не отменяет: там разбираются по позициям (DECISIONS §12.9), и
    // отдельный отказ отдела остаётся сигналом кассиру, а не отменой.
    if (
      counted.length > 0 &&
      (main?.posterStatus === "REJECTED" ||
        counted.every((d) => d.posterStatus === "REJECTED"))
    ) {
      orderStatus = "CANCELLED";
    } else if (main?.posterStatus === "ACCEPTED" && order.status === "NEW") {
      orderStatus = "ACCEPTED";
    }
    if (orderStatus !== order.status)
      await this.setStatus(orderId, orderStatus as OrderStatus, undefined, {
        cancelledBy: "POSTER",
      });

    // Позиции заказа, которых не оказалось на кассе WDrink (её «Нет позиции»)
    const unavailableItemIds = order.items
      .filter(
        (i) =>
          !i.isGift &&
          i.product &&
          (wdrinkShortage.get(i.product.posterAccountId) ?? []).includes(
            String(i.product.posterId),
          ),
      )
      .map((i) => i.id);

    return {
      orderId,
      status: orderStatus,
      unavailableItemIds,
      parts: fresh.map((d) => ({
        department: d.posterAccount.name,
        posterOrderId: d.posterOrderId,
        posterStatus: d.posterStatus,
      })),
    };
  }

  /** Ручное продвижение статуса; DELIVERED начисляет кэшбэк, CANCELLED возвращает списание. */
  /**
   * Отмена заказа самим клиентом в отведённое окно.
   *
   * Окно намеренно короткое: пока кассир не принял заказ на планшете,
   * отмена бесплатна для всех. Возврат баллов делает LoyaltyService
   * через общий обработчик статуса.
   */
  async cancelByCustomer(
    orderId: string,
    customerId: string,
    reason: string | undefined,
    reasonId?: string,
    now = new Date(),
  ) {
    const order = await this.prisma.order.findFirst({
      where: { id: orderId, customerId },
      include: { tenant: { select: { settings: true } } },
    });
    if (!order) throw new NotFoundException("Заказ не найден");

    if (order.status === "CANCELLED") {
      return this.prisma.order.findUniqueOrThrow({ where: { id: order.id } });
    }

    const { cancellation } = this.availability.getState(
      order.tenant.settings,
      now,
    );
    if (cancellation.customerWindowMinutes <= 0) {
      throw new BadRequestException(
        "Отмена из приложения недоступна — позвоните нам, пожалуйста",
      );
    }

    // Принятый кассиром заказ клиент уже не отменяет сам: еда могла
    // уйти в работу, и списание должен разбирать оператор.
    if (order.status !== "NEW") {
      throw new BadRequestException(
        "Заказ уже принят — отмену нужно согласовать с оператором",
      );
    }

    // Неоплаченный Kaspi-заказ клиент отменяет в любой момент: денег не
    // списано, на кухню он не уходил. Иначе после первой минуты человек
    // застревал бы с «висящим» заказом и заблокированными баллами.
    const unpaidKaspi =
      order.paymentMethod === "KASPI_ONLINE" &&
      order.paymentStatus === "PENDING";

    // Новые заказы получают точный срок. Fallback по createdAt оставлен
    // для заказов, созданных до миграции поля cancelUntil.
    const deadline =
      order.cancelUntil ??
      new Date(
        order.createdAt.getTime() + cancellation.customerWindowMinutes * 60_000,
      );
    if (!unpaidKaspi && now > deadline) {
      throw new BadRequestException(
        `Отменить можно в течение ${cancellation.customerWindowMinutes} ` +
          `${plural(cancellation.customerWindowMinutes, "минуты", "минут", "минут")} после оформления`,
      );
    }

    // Причина из справочника — иначе отчёт по отменам не сгруппировать
    const label = reasonId
      ? await this.cancelReasons.resolve(order.tenantId, reasonId, true)
      : null;

    await this.prisma.order.update({
      where: { id: order.id },
      data: {
        cancelReasonId: reasonId ?? null,
        cancelReason: reason?.slice(0, 300) || label || "Отменён клиентом",
        cancelledBy: "CUSTOMER",
        cancelledAt: now,
      },
    });
    return this.setStatus(order.id, "CANCELLED", order.tenantId);
  }

  /**
   * Отмена оператором из ленты заказов.
   *
   * Отдельный метод, а не смена статуса на CANCELLED: без причины из
   * справочника отчёт по отменам превращается в число без разбивки, ради
   * которой он и делался. Окно отмены на оператора не распространяется —
   * он отменяет и принятый, и готовящийся заказ.
   */
  async cancelByOperator(
    orderId: string,
    tenantId: string,
    reasonId: string,
    comment?: string,
    now = new Date(),
    /// Что делать с деньгами Kaspi. По умолчанию — вернуть всё: так вела
    /// себя отмена до появления выбора, и так безопаснее для клиента.
    refund: OperatorCancelRefund = { mode: "FULL" },
    /// Кто нажал: имя сотрудника из админки или из Телеграма — для итогов дня
    actorName?: string,
  ) {
    const order = await this.prisma.order.findFirst({
      where: { id: orderId, tenantId },
    });
    if (!order) throw new NotFoundException("Заказ не найден");
    if (order.status === "CANCELLED") {
      return this.prisma.order.findUniqueOrThrow({ where: { id: order.id } });
    }

    // Сумму частичного возврата проверяем ДО отмены: ошибка после неё
    // оставила бы отменённый заказ без возврата и без понятной причины.
    if (refund.mode === "PARTIAL") {
      if (!Number.isInteger(refund.amount) || refund.amount <= 0) {
        throw new BadRequestException("Сумма возврата должна быть больше нуля");
      }
      if (refund.amount > order.total) {
        throw new BadRequestException(
          `Вернуть можно не больше суммы заказа — ${order.total} ₸`,
        );
      }
    }

    // Оператору доступны все причины, включая внутренние
    // («нет курьеров», «нет позиции») — их клиент выбирать не должен.
    const label = await this.cancelReasons.resolve(tenantId, reasonId, false);

    await this.prisma.order.update({
      where: { id: order.id },
      data: {
        cancelReasonId: reasonId,
        cancelReason: comment?.slice(0, 300) || label,
        // Именно ADMIN, а не OPERATOR: значение уже зафиксировано схемой и
        // отчётом по отменам, второе написание разбило бы разбивку надвое.
        cancelledBy: "ADMIN",
        cancelledByName: actorName?.slice(0, 80) || null,
        cancelledAt: now,
      },
    });
    return this.setStatus(order.id, "CANCELLED", tenantId, { refund });
  }

  async setStatus(
    orderId: string,
    next: OrderStatus,
    tenantId?: string,
    /// `notify: false` — молчаливое закрытие: автозакрытие через три часа
    /// не повод писать клиенту, он к этому времени давно поел.
    /// `cancelledBy` — кто отменил, если вызывающий не записал это сам:
    /// без него в итогах дня отмена шла с прочерком.
    options?: { notify?: boolean; refund?: OperatorCancelRefund; cancelledBy?: string },
  ) {
    const order = await this.prisma.order.findFirst({
      where: { id: orderId, ...(tenantId ? { tenantId } : {}) },
    });
    if (!order) throw new NotFoundException("Заказ не найден");
    if (order.status === next) {
      // Повторный запрос безопасно завершает начисление/возврат после временного
      // сбоя между сохранением статуса и записью операции лояльности.
      await this.loyalty.onStatusChanged(order.id, next);
      if (next === "CANCELLED") await this.ensureKaspiRefund(order.id, options?.refund);
      return this.prisma.order.findUniqueOrThrow({ where: { id: order.id } });
    }
    const allowed: Record<OrderStatus, OrderStatus[]> = {
      NEW: ["ACCEPTED", "CANCELLED"],
      ACCEPTED: ["COOKING", "READY", "ON_WAY", "DELIVERED", "CANCELLED"],
      COOKING: ["READY", "ON_WAY", "DELIVERED", "CANCELLED"],
      READY: ["ON_WAY", "DELIVERED", "CANCELLED"],
      ON_WAY: ["DELIVERED", "CANCELLED"],
      DELIVERED: [],
      CANCELLED: [],
    };
    if (!allowed[order.status].includes(next)) {
      throw new BadRequestException(
        `Нельзя изменить статус ${order.status} на ${next}`,
      );
    }
    const updated = await this.prisma.order.update({
      where: { id: order.id },
      data: {
        status: next,
        // Когда касса приняла — для хронологии заказа в админке (06.12.2026)
        ...(next === "ACCEPTED" && !order.acceptedAt ? { acceptedAt: new Date() } : {}),
        ...(next === "CANCELLED" && !order.cancelledBy && options?.cancelledBy
          ? { cancelledBy: options.cancelledBy }
          : {}),
      },
    });
    // Отменённый заказ больше никого ни о чём не спрашивает.
    //
    // Ожидание ответа по нехватке живёт отдельным полем и переживало
    // отмену: фоновая задача находила заказ по одному только
    // `shortageState` и через пять минут «решала за клиента» —
    // пересчитывала отменённый заказ и отправляла на планшет чек по нему.
    // Гасим здесь, а не в каждом методе отмены: их четыре (клиент,
    // оператор, отказ основного отдела, автозакрытие), и пятый забудут.
    //
    // Условие по AWAITING_CUSTOMER обязательно: отмена, которую выбрал сам
    // клиент из-за нехватки, уже проставила CANCELLED_BY_CUSTOMER, и
    // затирать её здесь значило бы потерять причину отмены.
    if (next === "CANCELLED") {
      await this.prisma.order.updateMany({
        where: { id: order.id, shortageState: "AWAITING_CUSTOMER" },
        // Пометки `isUnavailable` намеренно остаются: чего именно не
        // хватало, видно и в отменённом заказе.
        data: { shortageState: "NONE", shortageDeadline: null },
      });
      // Заказ, отменённый в своё окно, в кассу не уезжает вовсе — ради
      // этого задержка и вводилась (DECISIONS §12.12).
      await this.prisma.order.update({
        where: { id: order.id },
        data: { dispatchAfter: null },
      });
    }
    await this.loyalty.onStatusChanged(order.id, next);
    if (next === "CANCELLED") await this.ensureKaspiRefund(order.id, options?.refund);
    if (next === "ACCEPTED") await this.markAcceptedInChat(order);
    if (options?.notify !== false) {
      await this.notifications.sendOrderStatus(order.id, next);
    }
    if (next === "CANCELLED") {
      await this.cancelWdrinkParts(order.id);
      await this.announceCancellation(order.id);
    }
    return this.prisma.order.findUniqueOrThrow({ where: { id: updated.id } });
  }

  /**
   * Чек не дошёл до Poster: кассе — что пробить и две кнопки (повторить
   * или «пробили вручную»), руководству — коротко. Сбой Телеграма заказ
   * не роняет.
   */
  private async announceDispatchFailure(
    order: Parameters<typeof newOrderMessage>[0] & { id: string; tenantId: string },
    failed: { name: string; error: string }[],
    fullItems: Parameters<typeof newOrderMessage>[1] | null,
  ) {
    try {
      const names = [...new Set(failed.map((f) => f.name))].join(", ");
      const reason = esc(posterErrorText(failed[0].error));
      const text =
        `⚠️ <b>Заказ №${order.number} не дошёл до Poster ${esc(names)}</b>\n` +
        `Ошибка Poster: ${reason}\n\n` +
        `Пробейте заказ вручную и нажмите «✍️ Пробили вручную». ` +
        `Ещё не пробивали — можно «🔁 Отправить в Poster ещё раз».` +
        (fullItems ? `\n\n${newOrderMessage(order, fullItems)}` : "");
      const posted = await this.telegram.notifyCashier(
        order.tenantId,
        text,
        dispatchFailedKeyboard(order.id),
        { topic: 'orders', links: false },
      );
      // Сообщения о заказе нет — «№N» в других сообщениях ведёт сюда
      if (fullItems && posted.messageId && posted.chatId) {
        await this.prisma.order.update({
          where: { id: order.id },
          data: { cashierChatId: posted.chatId, cashierMessageId: posted.messageId },
        });
      }
      await this.telegram.notify(
        order.tenantId,
        `⚠️ <b>Заказ №${order.number} не дошёл до Poster ${esc(names)}</b>\n` +
          `Ошибка Poster: ${reason}\nКассирам написали.`, 'alerts',
      );
    } catch (e) {
      this.logger.warn(`Сообщение о сбое отправки №${order.number} не ушло: ${e}`);
    }
  }

  /**
   * «✅ Принят» над «Действиями» в сообщении о заказе — кассир видит, какие
   * заказы уже приняты, а какие ещё ждут (неважно, приняли на планшете или
   * кнопкой). Сбой Телеграма статус не откатывает.
   */
  private async markAcceptedInChat(order: {
    id: string;
    number: number;
    tenantId: string;
    cashierChatId: string | null;
    cashierMessageId: number | null;
  }) {
    if (!order.cashierChatId || !order.cashierMessageId || !this.telegram?.call) return;
    try {
      const { error } = await this.telegram.call(order.tenantId, "editMessageReplyMarkup", {
        chat_id: order.cashierChatId,
        message_id: order.cashierMessageId,
        reply_markup: { inline_keyboard: actionsButton(order.id, true) },
      });
      if (error && !/not modified/i.test(error)) {
        this.logger.warn(`Метка «Принят» у №${order.number} не поставлена: ${error}`);
      }
    } catch (e) {
      this.logger.warn(`Метка «Принят» у №${order.number} не поставлена: ${e}`);
    }
  }

  /**
   * Отмена заказа не должна откатиться из-за временной ошибки Kaspi.
   * Возврат имеет собственный durable-статус и будет повторён фоном.
   */
  /**
   * Возврат разницы, когда заказ подешевел из-за нехватки позиции.
   *
   * До 13.12.2026 сумма заказа уменьшалась, а деньги за пропавшие
   * позиции оставались у нас: клиент заплатил Kaspi за то, чего не
   * привезли. Ключ идемпотентности один на заказ — повторный пересчёт
   * не вернёт разницу дважды.
   */
  async refundShortageDifference(orderId: string, amount: number, reason: string) {
    if (!this.payments || !Number.isInteger(amount) || amount <= 0) return null;
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      select: { tenantId: true, number: true, paymentMethod: true, paymentStatus: true },
    });
    if (
      !order ||
      order.paymentMethod !== "KASPI_ONLINE" ||
      !["PAID", "PARTIALLY_REFUNDED"].includes(order.paymentStatus)
    ) {
      return null;
    }
    try {
      return await this.payments.requestRefund({
        orderId,
        tenantId: order.tenantId,
        requestedBy: "SYSTEM",
        reason: reason.slice(0, 300),
        amount,
        idempotencyKey: `shortage:${orderId}`,
        processImmediately: false,
      });
    } catch (error) {
      this.logger.error(
        `Заказ №${order.number}: возврат ${amount} ₸ за отсутствующие позиции не поставлен: ${String(error)}`,
      );
      await this.telegram.notify(
        order.tenantId,
        `⚠️ <b>Заказ №${order.number}</b>: не удалось вернуть ${amount} ₸ ` +
          `за отсутствующие позиции. Верните вручную в карточке заказа.`, 'money',
      );
      return null;
    }
  }

  private async ensureKaspiRefund(
    orderId: string,
    refund: OperatorCancelRefund = { mode: "FULL" },
  ) {
    // Часть unit-тестов собирает сервис вручную без Nest-контейнера.
    // В приложении PaymentsService обязателен и всегда присутствует.
    if (!this.payments) return;
    // «Без возврата» — осознанное решение кассира (например, заказ уже
    // отдан). Вернуть деньги позже можно кнопкой в карточке заказа.
    if (refund.mode === "NONE") {
      this.logger.log(`Заказ ${orderId} отменён без возврата денег`);
      return;
    }
    try {
      if (refund.mode === "PARTIAL") {
        const order = await this.prisma.order.findUnique({
          where: { id: orderId },
          select: {
            tenantId: true,
            paymentMethod: true,
            paymentStatus: true,
            cancelReason: true,
          },
        });
        if (
          !order ||
          order.paymentMethod !== "KASPI_ONLINE" ||
          !["PAID", "PARTIALLY_REFUNDED"].includes(order.paymentStatus)
        ) {
          return;
        }
        await this.payments.requestRefund({
          orderId,
          tenantId: order.tenantId,
          requestedBy: "ADMIN",
          reason: order.cancelReason ?? "Отмена заказа",
          amount: refund.amount,
          idempotencyKey: `order-cancel:${orderId}`,
          processImmediately: false,
        });
        return;
      }
      await this.payments.refundCancelledOrder(orderId);
    } catch (error) {
      this.logger.error(
        `Заказ ${orderId} отменён, но возврат Kaspi не поставлен в очередь: ${String(error)}`,
      );
    }
  }

  /**
   * Последний заказ клиента для блока «Тот же заказ?».
   *
   * Отменённые не предлагаем: человек их отменил, повторять незачем.
   */
  async lastOrder(tenantId: string, customerId: string) {
    const order = await this.prisma.order.findFirst({
      where: { tenantId, customerId, status: { not: "CANCELLED" } },
      orderBy: { createdAt: "desc" },
      include: {
        items: {
          where: { isGift: false },
          include: {
            product: {
              select: { displayPhotoUrl: true, photoUrl: true },
            },
          },
        },
      },
    });
    if (!order) return null;

    const items = order.items;
    return {
      id: order.id,
      number: order.number,
      createdAt: order.createdAt,
      total: order.total,
      type: order.type,
      positions: items.reduce((sum, i) => sum + i.qty, 0),
      // Состав одной строкой — как в хендоффе: «Маргарита, Комбо Хот-Дог»
      summary: items.map((i) => i.name).join(", "),
      photoUrl:
        items[0]?.product?.displayPhotoUrl ??
        items[0]?.product?.photoUrl ??
        null,
    };
  }

  /**
   * Собирает корзину из прошлого заказа.
   *
   * Позиции пересобираются по **текущему** меню, а не по снимку заказа:
   * цены могли измениться, и человек платит сегодняшнюю. Подарки по акциям
   * не переносятся — их заново выдаст промо-движок, если условие снова
   * выполнено; иначе клиент увидел бы подарок, на который не заработал.
   */
  async repeatOrder(orderId: string, tenantId: string, customerId: string) {
    const order = await this.prisma.order.findFirst({
      where: { id: orderId, tenantId, customerId },
      include: { items: { where: { isGift: false } } },
    });
    if (!order) throw new NotFoundException("Заказ не найден");

    const ids = order.items
      .map((i) => i.productId)
      .filter((id): id is string => id !== null);
    const products = await this.prisma.product.findMany({
      where: { id: { in: ids }, tenantId },
      include: { category: true, posterAccount: true },
    });
    const byId = new Map(products.map((p) => [p.id, p]));

    const items: {
      productId: string;
      qty: number;
      modifiers: unknown;
    }[] = [];
    const unavailable: { name: string; reason: string }[] = [];

    for (const item of order.items) {
      const product = item.productId ? byId.get(item.productId) : undefined;
      if (!product || !product.isVisible) {
        unavailable.push({ name: item.name, reason: "больше нет в меню" });
        continue;
      }
      if (!product.isActive || !product.category.isActive) {
        unavailable.push({ name: item.name, reason: "сегодня закончилось" });
        continue;
      }
      if (!product.posterAccount.isActive) {
        unavailable.push({ name: item.name, reason: "отдел не работает" });
        continue;
      }
      items.push({
        productId: product.id,
        qty: item.qty,
        modifiers: item.modifiers,
      });
    }

    return { items, unavailable };
  }

  async getOrder(orderId: string) {
    const o = await this.prisma.order.findUnique({
      where: { id: orderId },
      include: {
        items: true,
        dispatches: { include: { posterAccount: { select: { name: true } } } },
        deliveryTasks: {
          where: { kind: { in: ['DELIVERY', 'PICKUP'] } },
          select: { id: true, kind: true, status: true, deliveredAt: true },
        },
        woltDriveDelivery: { select: { deliveredAt: true } },
      },
    });
    if (!o) throw new NotFoundException("Заказ не найден");
    // Лимит обращений отдаём вместе со статусом: экран заказа его и так
    // опрашивает, а кнопка «Написать нам» должна знать своё состояние
    // до нажатия, а не после отказа (DECISIONS §12.21).
    const { deliveryTasks, woltDriveDelivery, ...order } = o;
    return {
      ...order,
      deliveredAt: deliveredAtOf({ ...order, deliveryTasks, woltDriveDelivery }),
      deliveryReady:
        order.type === 'DELIVERY' &&
        (order.status === 'ACCEPTED' || order.status === 'COOKING') &&
        deliveryTasks.some((t) => t.kind === 'DELIVERY' && ['READY', 'ASSIGNED', 'PICKED_UP'].includes(t.status)),
      messages: await this.messages.state(orderId),
    };
  }
}

/**
 * Когда клиент получил заказ — для «Доставлен HH:MM» в приложении (Дом,
 * 19.12.2026). Время отдачи курьером или раздачей, у Wolt — из Wolt;
 * у заказов без задач (старое приложение) — когда статус сменился.
 */
export function deliveredAtOf(o: {
  status: string;
  updatedAt: Date;
  deliveryTasks?: { status: string; deliveredAt: Date | null }[];
  woltDriveDelivery?: { deliveredAt: Date | null } | null;
}): Date | null {
  if (o.status !== 'DELIVERED') return null;
  const task = o.deliveryTasks?.find((t) => t.status === 'DELIVERED' && t.deliveredAt)?.deliveredAt;
  return task ?? o.woltDriveDelivery?.deliveredAt ?? o.updatedAt;
}

const esc = (v: unknown) =>
  String(v ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');

/**
 * Сообщение кассе о новом заказе из приложения. Временная мера на время
 * переезда: кассиры следят за заказами старого приложения в телеграме, и
 * новый должен приходить туда же, а не только на планшет.
 */
export function newOrderMessage(
  order: {
    number: number;
    type: string;
    address: unknown;
    scheduledAt: Date | null;
    comment: string;
    total: number;
    deliveryFee: number;
    pointsSpent: number;
    promoDiscount: number;
    paymentMethod: string;
    changeFrom: number | null;
    customer?: { phone: string; name?: string | null } | null;
    tenant?: { settings: unknown } | null;
    /** Какой это по счёту заказ клиента — «5-й заказ» / «первый заказ» */
    customerOrderNo?: number | null;
  },
  items: Array<{ name: string; qty: number; price: number; isGift: boolean; modifiers: unknown }>,
  now = new Date(),
): string {
  const lines: string[] = [];
  const delivery = order.type === 'DELIVERY';
  // Кассиру с первого взгляда нужно две вещи: когда готовить и оплачен ли
  // заказ. Цвета текста в телеграме нет — выделяем значками и капсом.
  const tz = (order.tenant?.settings as any)?.timezone ?? 'Asia/Almaty';
  const pay = payStatus(order);
  // Номер первым: по нему кассир ищет чек на планшете и переписывается
  lines.push(
    `🆕 <b>Заказ №${order.number}</b> · ${delivery ? '🚗 Доставка' : '🏃 Самовывоз'}`,
    order.scheduledAt
      ? `🟥🟥 <b>ПРЕДЗАКАЗ — НА ${preorderDay(order.scheduledAt, tz, now)}${preorderLabel(order.scheduledAt, tz)}</b> 🟥🟥`
      : '🟩 <b>СРАЗУ</b>',
    pay.paid
      ? `✅ <b>ОПЛАЧЕН</b> · ${pay.how}`
      : `❌ <b>НЕ ОПЛАЧЕН</b> · ${pay.how}`,
  );
  const a = order.address as any;
  if (delivery && a) {
    const extra = [
      a.entrance && `подъезд ${a.entrance}`,
      a.floor && `этаж ${a.floor}`,
      a.flat && `кв. ${a.flat}`,
    ].filter(Boolean);
    lines.push(
      `📍 ${esc([a.street, a.house].filter(Boolean).join(', '))}` +
        (extra.length ? `, ${esc(extra.join(', '))}` : ''),
    );
    if (a.comment) lines.push(`   ${esc(a.comment)}`);
    // Особая зона: кассир видит повышенную ставку ещё до расчёта смены
    const zone = zoneOf(order.tenant?.settings, a);
    if (zone) lines.push(`🚩 <b>${esc(zone.name)}</b> · курьеру за доставку ${zone.courierPay} ₸`);
  }
  const who = [order.customer?.name, order.customer?.phone]
    .filter(Boolean)
    .join(', ');
  // Постоянный или новый — видно сразу (Дом, 29.11.2026)
  const no = order.customerOrderNo;
  const count = no ? (no === 1 ? ' · 🆕 первый заказ' : ` · ${no}-й заказ`) : '';
  if (who) lines.push(`📞 ${esc(who)}${count}`);
  lines.push('');
  for (const it of items) {
    const mods = ((it.modifiers as any[]) ?? [])
      .map((m) => (m?.qty && m.qty > 1 ? `${m.name} ×${m.qty}` : m?.name))
      .filter(Boolean);
    lines.push(
      `• ${esc(it.name)} ×${it.qty}` +
        (it.isGift ? ' (подарок)' : '') +
        (mods.length ? `
   ${esc(mods.join(', '))}` : ''),
    );
  }
  lines.push('');
  if (order.deliveryFee > 0) lines.push(`Доставка: ${order.deliveryFee} ₸`);
  if (order.pointsSpent > 0) lines.push(`Баллами: ${order.pointsSpent} ₸`);
  if (order.promoDiscount > 0) lines.push(`Скидка: ${order.promoDiscount} ₸`);
  // Только сумма заказа: как брать — в строке оплаты наверху. «Взять с
  // клиента 4400» рядом с «у клиента 10000» путало, сколько брать.
  lines.push(`💰 <b>Сумма заказа: ${order.total} ₸</b>` + (pay.paid ? ' (оплачено)' : ''));
  if (order.comment) lines.push(`💬 ${esc(order.comment)}`);
  return lines.join('\n');
}

/**
 * «ЗАВТРА, » / «СЕГОДНЯ, » перед временем предзаказа — в сообщении
 * кассирам, которое читают сразу. Клиент выбирает «Сегодня / Завтра», и
 * кассир должен видеть то же слово, а не высчитывать день по дате. В чек
 * Poster слово не пишем: чек живёт до выдачи, и «завтра» к тому времени
 * уже стало бы «сегодня».
 */
export function preorderDay(at: Date, tz: string, now = new Date()) {
  const ymd = (d: Date) =>
    new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
  const today = ymd(now);
  const [y, m, d] = today.split('-').map(Number);
  const tomorrow = new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);
  const day = ymd(at);
  return day === today ? 'СЕГОДНЯ, ' : day === tomorrow ? 'ЗАВТРА, ' : '';
}

/** «19:30 (21.11)» — время предзаказа по часам заведения */
export function preorderLabel(at: Date, tz: string) {
  const part = (o: Intl.DateTimeFormatOptions) =>
    new Intl.DateTimeFormat('ru-RU', { timeZone: tz, ...o }).format(at);
  return `${part({ hour: '2-digit', minute: '2-digit' })} (${part({ day: '2-digit', month: '2-digit' })})`;
}

/**
 * Оплачен ли заказ и как брать деньги — для группы (`how`) и чека
 * (`receipt`). Kaspi до кассы доходит только оплаченным, остальное берут
 * при выдаче.
 *
 * Сдачу пишем готовой суммой: «положить сдачу 5600», а не «сдача с
 * 10000» — кассиру не нужно считать в уме, что положить курьеру.
 */
export function payStatus(
  order: {
    paymentMethod: string;
    type: string;
    total?: number;
    changeFrom?: number | null;
  },
  opts: { withChange?: boolean } = {},
): { paid: boolean; how: string; receipt: string } {
  if (order.paymentMethod === 'KASPI_ONLINE') {
    return { paid: true, how: 'Kaspi', receipt: 'ОПЛАЧЕН Kaspi' };
  }
  if (order.paymentMethod === 'CARD_ON_DELIVERY') {
    return {
      paid: false,
      how: 'картой через терминал',
      receipt: 'НЕ ОПЛАЧЕН, картой через терминал',
    };
  }
  const change = changeOf(order, opts.withChange ?? true);
  return {
    paid: false,
    how:
      'наличными' +
      (change?.give
        ? `, <b>положить сдачу ${change.give} ₸</b> (у клиента ${change.from} ₸)`
        : change?.give === 0
          ? ', без сдачи'
          : change
            ? `, у клиента ${change.from} ₸`
            : ''),
    receipt:
      'НЕ ОПЛАЧЕН, наличными' +
      (change?.give
        ? `. ПОЛОЖИТЬ СДАЧУ ${change.give} тг (у клиента ${change.from})`
        : change?.give === 0
          ? ', без сдачи'
          : change
            ? `, у клиента ${change.from} тг`
            : ''),
  };
}

/**
 * Одинаковые позиции — одной строкой. Poster отклоняет весь чек, если
 * товар повторяется: «products cannot be duplicated» (27.11.2026, №357 —
 * 4 маленьких донера и пятый подарком по 4+1 не дошли до планшета).
 * Подарок от этого не теряется: он оплачен «Личной интеграцией» суммой,
 * а не отдельной строкой.
 */
export function mergePosterProducts<
  T extends { product_id: number; count: number; modification?: string },
>(products: T[]): T[] {
  const byKey = new Map<string, T>();
  for (const p of products) {
    const key = `${p.product_id}|${p.modification ?? ""}`;
    const same = byKey.get(key);
    if (same) same.count += p.count;
    else byKey.set(key, { ...p });
  }
  return [...byKey.values()];
}

/** Сколько сдачи положить курьеру; null — клиент про сдачу не писал */
function changeOf(
  order: { total?: number; changeFrom?: number | null },
  withChange: boolean,
): { from: number; give: number | null } | null {
  if (!withChange || !order.changeFrom) return null;
  const give =
    order.total != null && order.changeFrom >= order.total
      ? order.changeFrom - order.total
      : null;
  return { from: order.changeFrom, give };
}

/**
 * Комментарий чека Poster: номер заказа первым и заметно, затем предзаказ
 * (если есть), оплата, пожелание, служебные пометки. Раздача собирает
 * пакет по этому чеку и по номеру находит плитку на планшете — номер
 * не должен теряться в середине текста (просьба кассиров, 25.11.2026).
 * Принтер печатает комментарий сплошным текстом, переносы строк
 * склеивает — поэтому одна строка, части через точку.
 * Знаков ₸ и × в шрифте принтера нет: на чеке они пропадали.
 */
export function posterComment(p: {
  number: number;
  scheduledAt: Date | null;
  tz: string;
  pay: { receipt: string };
  wish?: string | null;
  notes?: string[];
}) {
  return [
    `===== ЗАКАЗ №${p.number} =====`,
    p.scheduledAt ? `!!! ПРЕДЗАКАЗ НА ${preorderLabel(p.scheduledAt, p.tz)} !!!` : '',
    `${p.pay.receipt}.`,
    p.wish ? `ПОЖЕЛАНИЕ: ${p.wish.replace(/[.\s]+$/, '')}.` : '',
    ...(p.notes ?? []).filter(Boolean).map((n) => `${n}.`),
  ]
    .filter(Boolean)
    .join(' ')
    .replace(/₸/g, 'тг')
    .replace(/×/g, 'x');
}

/**
 * Ошибка Poster человеческим текстом: из «…HTTP 404: {"error":99,
 * "message":"products cannot be duplicated"}» — только message.
 */
export function posterErrorText(raw: string): string {
  const m = raw.match(/"message"\s*:\s*"([^"]+)"/);
  return (m ? m[1] : raw.replace(/^Error:\s*/, "")).slice(0, 200);
}

/**
 * Кто отменил — для сообщения руководству. Раньше всё, кроме клиента,
 * подписывалось «оператором», и ночное автозакрытие №357 выглядело как
 * действие человека (28.11.2026).
 */
export function cancelledByText(by: string | null, name?: string | null): string {
  switch (by) {
    case "CUSTOMER":
      return "клиентом";
    case "ADMIN":
      return name ? `оператором (${esc(name)})` : "оператором";
    case "AUTO":
      return "автоматически: 3 ч его никто не принял";
    case "POSTER":
      return "кассой: чек отклонён в Poster";
    default:
      return "системой";
  }
}

/**
 * Что сделали с деньгами Kaspi при отмене — строка для руководства.
 *
 * Возврат к этому моменту только поставлен в очередь, поэтому пишем
 * «оформлен»; о зачислении придёт отдельное сообщение.
 */
export function moneyLine(order: {
  paymentMethod?: string | null;
  paidAt?: Date | null;
  paymentRefunds?: { amount: number; idempotencyKey: string }[];
  total: number;
}) {
  if (order.paymentMethod !== "KASPI_ONLINE") return "";
  if (!order.paidAt) return "\nДеньги: не оплачен, возвращать нечего";
  const onCancel = (order.paymentRefunds ?? []).find((r) =>
    r.idempotencyKey.startsWith("order-cancel:"),
  );
  if (!onCancel) return "\nДеньги: оплачено Kaspi, <b>не возвращали</b>";
  return onCancel.amount >= order.total
    ? `\nДеньги: возврат ${onCancel.amount} ₸ на Kaspi оформлен (полностью)`
    : `\nДеньги: возврат ${onCancel.amount} ₸ из ${order.total} ₸ на Kaspi оформлен (частично)`;
}
