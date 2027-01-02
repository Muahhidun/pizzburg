import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { WdrinkClient, WdrinkError } from '../wdrink/wdrink.client';
import { PosterClient } from '../poster/poster.client';
import { ObjectStorageService } from '../storage/object-storage.service';
import {
  PosterAccountDto,
  PromotionDto,
  CreateAddressDto,
  UpdateAddressDto,
  UpdateCancellationDto,
  UpdateMessagesDto,
  UpdateLoyaltyLevelsDto,
  UpdateCategoryDto,
  UpdateOrderingDto,
  UpdatePaymentsDto,
  UpdatePreorderDto,
  UpdateProductDto,
  UpdateScheduleDto,
  UpdateDeliveryZonesDto,
  UpdateSettingsDto,
  PublishLegalDto,
  CancelReasonDto,
  UpdateCancelReasonDto,
  RefundPaymentDto,
  SetAddressPointDto,
} from './admin.dto';
import { LoyaltyService } from '../loyalty/loyalty.service';
import { OrdersService } from '../orders/orders.service';
import { AvailabilityService } from '../availability/availability.service';
import { UpsellService } from '../upsell/upsell.service';
import { reviewBreakdown } from '../orders/feedback-report';
import { MESSAGE_TOPICS } from '../orders/order-messages.service';
import { LegalService } from '../legal/legal.service';
import { CancelReasonsService } from '../orders/cancel-reasons.service';
import { ShortageService } from '../orders/shortage.service';
import { StopListService } from '../stoplist/stoplist.service';
import { STOP_PRESETS, type StopPreset } from '../stoplist/stop-deadline';
import { TelegramService } from '../telegram/telegram.service';
import { PosterSyncService } from '../poster/poster-sync.service';
import { PromotionsService } from '../promotions/promotions.service';
import { OrderStatus, Prisma } from '@prisma/client';
import { DeliveryZone, streetInZone, zoneStats } from '../delivery/delivery-zones';
import { courierSettings } from '../couriers/courier-settings';
import { orderOf } from '../couriers/task-order';
import { GeoService } from '../geo/geo.service';
import { metersBetween, sameHouseNumber, streetKey } from '../geo/address-search';
import { groupMissing, houseKey, MissingTask, parsePoint, tidyAddress } from '../geo/missing-coords';
import { Point, streetHouseOf } from '../couriers/batching';
import { cityOf, mapUrl } from '../couriers/courier-app.service';
import { PaymentsService } from '../payments/payments.service';
import { buildOrderTimeline } from './order-timeline';

/**
 * Период отчёта из строк «ГГГГ-ММ-ДД».
 *
 * Две ловушки, обе видны только на реальных данных:
 * — запрос идёт `cancelledAt < to`, а голая дата парсится как полночь, и без
 *   сдвига на сутки «по 14 августа» молча выкидывает все отмены за 14-е,
 *   то есть чаще всего за сегодня, ради которого отчёт и открывают;
 * — день считается по локальному времени, как и в `orders()`: это
 *   календарный день заведения, а не UTC-сутки.
 */
export function reportRange(fromStr?: string, toStr?: string) {
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/;

  const startOfDay = (value: string) => {
    const [y, m, d] = value.split('-').map(Number);
    const date = new Date();
    date.setFullYear(y, m - 1, d);
    date.setHours(0, 0, 0, 0);
    return date;
  };

  let to: Date;
  if (!toStr) to = new Date();
  else if (dateOnly.test(toStr)) {
    to = startOfDay(toStr);
    to.setDate(to.getDate() + 1); // граница включительно по выбранный день
  } else to = new Date(toStr);

  const from = fromStr
    ? dateOnly.test(fromStr)
      ? startOfDay(fromStr)
      : new Date(fromStr)
    : new Date(to.getTime() - 30 * 24 * 60 * 60 * 1000);

  return { from, to };
}

/**
 * Приводит лестницу кэшбэка к виду, пригодному для хранения, и отвергает
 * заведомо сломанные варианты.
 *
 * Номера ступеней проставляются заново по возрастанию порога: `loyaltyLevel`
 * у клиента — это номер в лестнице, и если сохранить пришедшие номера, после
 * перестановки строк клиент с уровнем 3 получит процент чужой ступени.
 */
export function normalizeLoyaltyLevels(
  input: { name: string; cashbackPct: number; minSpent: number }[],
) {
  if (input.length === 0) throw new BadRequestException('Нужен хотя бы один уровень');

  const sorted = [...input].sort((a, b) => a.minSpent - b.minSpent);
  if (sorted[0].minSpent !== 0) {
    throw new BadRequestException(
      'Первый уровень должен начинаться с 0 ₸ — иначе новый клиент окажется без уровня',
    );
  }
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i].minSpent === sorted[i - 1].minSpent) {
      throw new BadRequestException(
        `Два уровня с одинаковым порогом ${sorted[i].minSpent} ₸`,
      );
    }
    // Лестница, которая идёт вниз, читается клиентом как обман:
    // «трачу больше — получаю меньше».
    if (sorted[i].cashbackPct < sorted[i - 1].cashbackPct) {
      throw new BadRequestException(
        `«${sorted[i].name}» даёт меньший кэшбэк, чем предыдущий уровень`,
      );
    }
  }

  return sorted.map((l, i) => ({
    level: i + 1,
    name: l.name.trim(),
    cashbackPct: l.cashbackPct,
    minSpent: l.minSpent,
  }));
}

/**
 * Админка владельца. Правит ТОЛЬКО витринные поля — данные, приходящие
 * синком из Poster (name, price, isActive, категория кассы), неизменны.
 */
@Injectable()
export class AdminService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly poster: PosterClient,
    private readonly storage: ObjectStorageService,
    private readonly loyalty: LoyaltyService,
    private readonly orderService: OrdersService,
    private readonly availability: AvailabilityService,
    private readonly upsell: UpsellService,
    private readonly legal: LegalService,
    private readonly reasons: CancelReasonsService,
    private readonly promoEngine: PromotionsService,
    private readonly geo: GeoService,
    private readonly shortage: ShortageService,
    private readonly stops: StopListService,
    private readonly telegram: TelegramService,
    private readonly posterSync: PosterSyncService,
    private readonly payments: PaymentsService,
    private readonly wdrink?: WdrinkClient,
  ) {}

  /** Заведение и его часовой пояс — для сообщений по расписанию */
  async tenantClock() {
    const t = await this.tenant();
    return { id: t.id, timezone: this.availability.localTime(t.settings).timezone };
  }

  private async tenant(slug = 'pizzburg') {
    const t = await this.prisma.tenant.findUnique({ where: { slug } });
    if (!t) throw new NotFoundException('Unknown tenant');
    return t;
  }

  /** Полная витрина, включая скрытое (в отличие от публичного /menu) */
  async storefront(slug?: string) {
    const tenant = await this.tenant(slug);
    const categories = await this.prisma.appCategory.findMany({
      where: { tenantId: tenant.id },
      orderBy: { sortOrder: 'asc' },
      include: {
        products: {
          orderBy: [
            { sortOverride: { sort: 'asc', nulls: 'last' } },
            { sortOrder: 'asc' },
          ],
          include: {
            posterAccount: { select: { id: true, name: true } },
            category: { select: { name: true, isActive: true } },
          },
        },
      },
    });

    return {
      tenantId: tenant.id,
      categories: categories.map((c) => ({
        id: c.id,
        name: c.name,
        nameKk: c.nameKk,
        sortOrder: c.sortOrder,
        isVisible: c.isVisible,
        productsTotal: c.products.length,
        productsVisible: c.products.filter(
          (p) => p.isVisible && p.isActive && p.category.isActive,
        ).length,
        products: c.products.map((p) => ({
          id: p.id,
          name: p.name, // из кассы
          displayName: p.displayName,
          description: p.description,
          displayDescription: p.displayDescription,
          photoUrl: p.photoUrl,
          displayPhotoUrl: p.displayPhotoUrl,
          weightLabel: p.weightLabel,
          displayNameKk: p.displayNameKk,
          displayDescriptionKk: p.displayDescriptionKk,
          weightLabelKk: p.weightLabelKk,
          isHit: p.isHit,
          isSpicy: p.isSpicy,
          isNew: p.isNew,
          price: p.price, // из кассы
          priceOverride: p.priceOverride,
          isVisible: p.isVisible,
          inStopList: !p.isActive || !p.category.isActive,
          department: p.posterAccount.name,
          posterCategory: p.category.name,
          hasModifiers:
            Array.isArray(p.modifiers) && (p.modifiers as unknown[]).length > 0,
        })),
      })),
    };
  }

  async updateCategory(id: string, dto: UpdateCategoryDto) {
    return this.prisma.appCategory.update({
      where: { id },
      data: {
        ...dto,
        name: dto.name?.trim(),
        nameKk: dto.nameKk === '' ? null : dto.nameKk?.trim(),
      },
    });
  }

  async reorderCategories(ids: string[]) {
    await this.prisma.$transaction(
      ids.map((id, i) =>
        this.prisma.appCategory.update({
          where: { id },
          data: { sortOrder: i + 1 },
        }),
      ),
    );
    return { ok: true, count: ids.length };
  }

  async updateProduct(id: string, dto: UpdateProductDto) {
    const previous =
      dto.displayPhotoUrl !== undefined
        ? await this.prisma.product.findUnique({
            where: { id },
            select: { displayPhotoUrl: true },
          })
        : null;
    // пустая строка от формы = сброс оверрайда
    const data = {
      ...dto,
      displayName:
        dto.displayName === '' ? null : dto.displayName?.trim(),
      displayDescription:
        dto.displayDescription === ''
          ? null
          : dto.displayDescription?.trim(),
      displayPhotoUrl:
        dto.displayPhotoUrl === '' ? null : dto.displayPhotoUrl?.trim(),
      weightLabel: dto.weightLabel === '' ? null : dto.weightLabel?.trim(),
      displayNameKk:
        dto.displayNameKk === '' ? null : dto.displayNameKk?.trim(),
      displayDescriptionKk:
        dto.displayDescriptionKk === ''
          ? null
          : dto.displayDescriptionKk?.trim(),
      weightLabelKk:
        dto.weightLabelKk === '' ? null : dto.weightLabelKk?.trim(),
    };
    const updated = await this.prisma.product.update({ where: { id }, data });
    if (
      previous?.displayPhotoUrl &&
      previous.displayPhotoUrl !== updated.displayPhotoUrl
    ) {
      await this.storage.deleteIfManaged(previous.displayPhotoUrl);
    }
    return updated;
  }

  async uploadProductPhoto(id: string, file: Express.Multer.File) {
    const product = await this.prisma.product.findUnique({
      where: { id },
      select: { id: true, displayPhotoUrl: true },
    });
    if (!product) throw new NotFoundException('Товар не найден');

    const displayPhotoUrl = await this.storage.uploadProductImage(id, file);
    try {
      await this.prisma.product.update({
        where: { id },
        data: { displayPhotoUrl },
      });
    } catch (error) {
      await this.storage.deleteIfManaged(displayPhotoUrl);
      throw error;
    }

    await this.storage.deleteIfManaged(product.displayPhotoUrl);
    return { displayPhotoUrl };
  }

  async reorderProducts(ids: string[]) {
    await this.prisma.$transaction(
      ids.map((id, i) =>
        this.prisma.product.update({
          where: { id },
          data: { sortOverride: i + 1 },
        }),
      ),
    );
    return { ok: true, count: ids.length };
  }

  async orders(params: { date?: string; status?: string; number?: number }) {
    const tenant = await this.tenant();
    // Дата приходит как YYYY-MM-DD и означает КАЛЕНДАРНЫЙ ДЕНЬ ЗАВЕДЕНИЯ:
    // парсим по локальному времени сервера, не по UTC (иначе ночные
    // заказы попадают в соседние сутки).
    const from = new Date();
    // Ссылка из Телеграма «№114»: открываем ленту за день этого заказа
    const byNumber = params.number
      ? await this.prisma.order.findFirst({
          where: { tenantId: tenant.id, number: params.number },
          select: { createdAt: true },
        })
      : null;
    if (byNumber) {
      from.setTime(byNumber.createdAt.getTime());
    } else if (params.date) {
      const [y, m, d] = params.date.split('-').map(Number);
      from.setFullYear(y, m - 1, d);
    }
    from.setHours(0, 0, 0, 0);
    const to = new Date(from);
    to.setDate(to.getDate() + 1);
    const localDate = `${from.getFullYear()}-${String(from.getMonth() + 1).padStart(2, '0')}-${String(from.getDate()).padStart(2, '0')}`;

    const orders = await this.prisma.order.findMany({
      where: {
        tenantId: tenant.id,
        createdAt: { gte: from, lt: to },
        ...(params.status ? { status: params.status as any } : {}),
      },
      orderBy: { createdAt: 'desc' },
      include: {
        customer: { select: { name: true, phone: true } },
        items: true,
        dispatches: {
          include: { posterAccount: { select: { name: true, sortOrder: true } } },
          orderBy: { posterAccount: { sortOrder: 'asc' } },
        },
        paymentAttempts: {
          orderBy: { createdAt: 'desc' },
          take: 1,
          include: { refunds: { orderBy: { createdAt: 'desc' } } },
        },
      },
    });

    const activeByCustomer = await this.orderService.otherActiveOrders(
      tenant.id,
      orders.map((o) => o.customerId ?? ''),
    );

    return {
      date: localDate,
      total: orders.length,
      revenue: orders
        .filter((o) => o.status !== 'CANCELLED')
        .reduce((s, o) => s + o.total, 0),
      orders: orders.map((o) => ({
        id: o.id,
        number: o.number,
        createdAt: o.createdAt,
        scheduledAt: o.scheduledAt,
        type: o.type,
        status: o.status,
        paymentMethod: o.paymentMethod,
        paymentStatus: o.paymentStatus,
        paidAt: o.paidAt,
        cancelUntil: o.cancelUntil,
        payment: o.paymentAttempts[0]
          ? {
              id: o.paymentAttempts[0].id,
              status: o.paymentAttempts[0].status,
              amount: o.paymentAttempts[0].amount,
              processedAt: o.paymentAttempts[0].processedAt,
              errorMessage: o.paymentAttempts[0].errorMessage,
              refunds: o.paymentAttempts[0].refunds.map((refund) => ({
                id: refund.id,
                amount: refund.amount,
                status: refund.status,
                attemptCount: refund.attemptCount,
                nextRetryAt: refund.nextRetryAt,
                lastError: refund.lastError,
                completedAt: refund.completedAt,
              })),
            }
          : null,
        customer: o.customer,
        address: o.address,
        comment: o.comment,
        subtotal: o.subtotal,
        deliveryFee: o.deliveryFee,
        discount: o.discount,
        pointsSpent: o.pointsSpent,
        pointsEarned: o.pointsEarned,
        total: o.total,
        /// Другие живые заказы того же клиента — сигнал о перезаказе.
        /// Никаких автоматических отмен: смотрит и решает оператор.
        otherActiveOrders: (activeByCustomer.get(o.customerId ?? '') ?? [])
          .filter((n) => n !== o.number),
        items: o.items.map((i) => ({
          name: i.name,
          qty: i.qty,
          price: i.price,
          isGift: i.isGift,
          /// Позиции не было: в сумме заказа её уже нет, в составе — зачёркнута
          isUnavailable: i.isUnavailable,
          modifiers: i.modifiers,
        })),
        parts: o.dispatches.map((d) => ({
          department: d.posterAccount.name,
          status: d.status,
          posterStatus: d.posterStatus,
          posterOrderId: d.posterOrderId,
          error: d.error,
        })),
      })),
    };
  }

  /** Дашборд: показатели дня + сравнение со вчера */
  async dashboard(dateStr?: string, now = new Date()) {
    const tenant = await this.tenant();
    const from = new Date(now);
    if (dateStr) {
      const [y, m, d] = dateStr.split('-').map(Number);
      from.setFullYear(y, m - 1, d);
    }
    from.setHours(0, 0, 0, 0);
    const to = new Date(from);
    to.setDate(to.getDate() + 1);
    const prevFrom = new Date(from);
    prevFrom.setDate(prevFrom.getDate() - 1);

    const [today, yesterday] = await Promise.all([
      this.prisma.order.findMany({
        where: { tenantId: tenant.id, createdAt: { gte: from, lt: to } },
        include: { items: true },
      }),
      this.prisma.order.findMany({
        where: { tenantId: tenant.id, createdAt: { gte: prevFrom, lt: from } },
        select: { total: true, status: true, createdAt: true },
      }),
    ]);

    const paid = today.filter((o) => o.status !== 'CANCELLED');
    const revenue = paid.reduce((s, o) => s + o.total, 0);
    // Сегодня — со вчера к этому же часу и минуте (Дом, 19.12.2026): утром
    // сравнение с целым вчерашним днём всегда было в минусе
    const live = now >= from && now < to;
    const sameTime = live ? new Date(now.getTime() - (from.getTime() - prevFrom.getTime())) : from;
    const prevPaid = yesterday.filter((o) => o.status !== 'CANCELLED' && o.createdAt < sameTime);

    // выручка по часам, с разбивкой по способам оплаты
    const byHour = Array.from({ length: 24 }, (_, h) => ({
      hour: h,
      orders: 0,
      revenue: 0,
      cash: { orders: 0, revenue: 0 },
      card: { orders: 0, revenue: 0 },
      online: { orders: 0, revenue: 0 },
    }));
    const payKey = (m: string) => (m === 'CASH' ? 'cash' : m === 'CARD_ON_DELIVERY' ? 'card' : 'online') as 'cash' | 'card' | 'online';
    for (const o of paid) {
      const h = new Date(o.createdAt).getHours();
      byHour[h].orders++;
      byHour[h].revenue += o.total;
      const k = payKey(o.paymentMethod);
      byHour[h][k].orders++;
      byHour[h][k].revenue += o.total;
    }

    // топ товаров
    const productStats = new Map<string, { name: string; qty: number; sum: number }>();
    for (const o of paid) {
      for (const i of o.items) {
        const cur = productStats.get(i.name) ?? { name: i.name, qty: 0, sum: 0 };
        cur.qty += i.qty;
        cur.sum += i.isGift ? 0 : i.price * i.qty;
        productStats.set(i.name, cur);
      }
    }

    return {
      date: `${from.getFullYear()}-${String(from.getMonth() + 1).padStart(2, '0')}-${String(from.getDate()).padStart(2, '0')}`,
      orders: paid.length,
      revenue,
      averageCheck: paid.length ? Math.round(revenue / paid.length) : 0,
      cancelled: today.length - paid.length,
      comparison: {
        orders: prevPaid.length,
        revenue: prevPaid.reduce((s, o) => s + o.total, 0),
        // До какого времени взят вчерашний день (сегодня — «к этому часу»)
        until: live ? `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}` : null,
      },
      byType: {
        delivery: paid.filter((o) => o.type === 'DELIVERY').length,
        pickup: paid.filter((o) => o.type === 'PICKUP').length,
      },
      byPayment: {
        cash: paid.filter((o) => o.paymentMethod === 'CASH').length,
        card: paid.filter((o) => o.paymentMethod === 'CARD_ON_DELIVERY').length,
        online: paid.filter((o) => o.paymentMethod === 'KASPI_ONLINE').length,
      },
      byHour,
      // По выручке, а не по штукам (Дом, 19.12.2026): что приносит деньги
      topProducts: [...productStats.values()]
        .sort((a, b) => b.sum - a.sum || b.qty - a.qty)
        .slice(0, 10),
    };
  }

  /** Клиентская база с поиском и сортировкой */
  async customers(params: { search?: string; page?: number; sort?: string }) {
    const tenant = await this.tenant();
    const take = 50;
    const skip = ((params.page ?? 1) - 1) * take;
    const where = {
      tenantId: tenant.id,
      ...(params.search
        ? {
            OR: [
              { phone: { contains: params.search } },
              { name: { contains: params.search, mode: 'insensitive' as const } },
            ],
          }
        : {}),
    };

    const [total, customers] = await Promise.all([
      this.prisma.customer.count({ where }),
      this.prisma.customer.findMany({
        where,
        take,
        skip,
        orderBy: { createdAt: 'desc' },
        include: {
          orders: {
            where: { status: { not: 'CANCELLED' } },
            select: { total: true, createdAt: true },
          },
        },
      }),
    ]);

    return {
      total,
      page: params.page ?? 1,
      pages: Math.ceil(total / take),
      customers: customers.map((c) => {
        const sum = c.orders.reduce((s, o) => s + o.total, 0);
        const last = c.orders.reduce<Date | null>(
          (acc, o) => (!acc || o.createdAt > acc ? o.createdAt : acc),
          null,
        );
        return {
          id: c.id,
          name: c.name,
          phone: c.phone,
          pointsBalance: c.pointsBalance,
          loyaltyLevel: c.loyaltyLevel,
          ordersCount: c.orders.length,
          totalSpent: sum,
          averageCheck: c.orders.length ? Math.round(sum / c.orders.length) : 0,
          lastOrderAt: last,
          createdAt: c.createdAt,
        };
      }),
    };
  }

  async customerDetails(id: string) {
    const customer = await this.prisma.customer.findUnique({
      where: { id },
      include: {
        orders: {
          orderBy: { createdAt: 'desc' },
          take: 50,
          include: { items: { select: { name: true, qty: true, isGift: true } } },
        },
        loyaltyTxns: { orderBy: { createdAt: 'desc' }, take: 30 },
      },
    });
    if (!customer) throw new NotFoundException('Клиент не найден');
    return customer;
  }

  async adjustCustomerPoints(id: string, amount: number, comment: string) {
    const tenant = await this.tenant();
    return this.loyalty.adjust(id, amount, comment, tenant.id);
  }

  async updateOrderStatus(id: string, status: OrderStatus) {
    const tenant = await this.tenant();
    return this.orderService.setStatus(id, status, tenant.id, { cancelledBy: 'ADMIN' });
  }

  async cancelOrder(
    id: string,
    reasonId: string,
    comment?: string,
    refundMode: 'FULL' | 'PARTIAL' | 'NONE' = 'FULL',
    refundAmount?: number,
    actorName?: string,
  ) {
    const tenant = await this.tenant();
    if (refundMode === 'PARTIAL' && refundAmount === undefined) {
      throw new BadRequestException('Укажите сумму частичного возврата');
    }
    return this.orderService.cancelByOperator(
      id,
      tenant.id,
      reasonId,
      comment,
      new Date(),
      refundMode === 'PARTIAL'
        ? { mode: 'PARTIAL', amount: refundAmount! }
        : { mode: refundMode },
      actorName,
    );
  }

  /** Хронология заказа: оформлен → касса → «Готов» → курьер → доставлен */
  async orderTimeline(id: string) {
    const tenant = await this.tenant();
    const order = await this.prisma.order.findFirst({
      where: { id, tenantId: tenant.id },
      select: {
        createdAt: true,
        scheduledAt: true,
        paidAt: true,
        acceptedAt: true,
        paymentMethod: true,
        cancelledAt: true,
        cancelledBy: true,
        cancelledByName: true,
        cancelReason: true,
        dispatches: { select: { sentAt: true, posterStatus: true, posterAccount: { select: { name: true } } } },
        shortageState: true,
        shortageAt: true,
        shortageResolvedAt: true,
        shortageResolvedBy: true,
        pointsSpent: true,
        items: {
          select: {
            name: true,
            qty: true,
            isUnavailable: true,
            product: { select: { posterAccount: { select: { name: true } } } },
          },
        },
        paymentAttempts: {
          where: { status: 'PROCESSED' },
          orderBy: { processedAt: 'desc' },
          take: 1,
          select: { amount: true },
        },
        paymentRefunds: {
          select: { amount: true, status: true, requestedBy: true, reason: true, createdAt: true, completedAt: true },
        },
        loyaltyTxns: { select: { type: true, amount: true, createdAt: true } },
        deliveryTasks: {
          select: {
            kind: true,
            extraReason: true,
            events: { select: { type: true, at: true, actor: true, courierId: true, meta: true }, orderBy: { at: 'asc' } },
          },
        },
      },
    });
    if (!order) throw new NotFoundException('Заказ не найден');
    const ids = [...new Set(order.deliveryTasks.flatMap((t) => t.events.map((e) => e.courierId)).filter((x): x is string => !!x))];
    const couriers = ids.length
      ? await this.prisma.courier.findMany({ where: { id: { in: ids } }, select: { id: true, fullName: true } })
      : [];
    const names = new Map(couriers.map((c) => [c.id, c.fullName.split(/\s+/).slice(0, 2).reverse().join(' ')]));
    const timeZone = ((tenant as any).settings?.timezone as string) ?? 'Asia/Almaty';
    return buildOrderTimeline(
      {
        ...order,
        items: order.items.map((i) => ({
          name: i.name,
          qty: i.qty,
          isUnavailable: i.isUnavailable,
          department: i.product?.posterAccount.name ?? null,
        })),
        paidAmount: order.paymentAttempts[0]?.amount ?? null,
        refunds: order.paymentRefunds,
        loyalty: order.loyaltyTxns,
      },
      names,
      timeZone,
    );
  }

  async orderPayment(id: string) {
    const tenant = await this.tenant();
    return this.payments.orderPayment(id, tenant.id);
  }

  async refundPayment(id: string, dto: RefundPaymentDto) {
    const tenant = await this.tenant();
    return this.payments.requestRefund({
      orderId: id,
      tenantId: tenant.id,
      requestedBy: 'ADMIN',
      reason: dto.reason,
      amount: dto.amount,
      idempotencyKey: dto.idempotencyKey,
    });
  }

  async retryRefund(id: string) {
    const tenant = await this.tenant();
    return this.payments.retryRefund(id, tenant.id);
  }

  /** Живая лента для консоли кассира (DECISIONS §12.9) */
  async orderQueue() {
    const tenant = await this.tenant();
    return this.shortage.queue(tenant.id);
  }

  /** Кассир отмечает позиции, которых нет; пустой список снимает пометку */
  async markShortage(orderId: string, itemIds: string[], actorName?: string) {
    const tenant = await this.tenant();
    return this.shortage.markUnavailable(tenant.id, orderId, itemIds, new Date(), actorName);
  }

  // ─── Стоп-листы со сроком (DECISIONS §12.3) ──────────────────

  async stopList() {
    const tenant = await this.tenant();
    return { presets: STOP_PRESETS, ...(await this.stops.active(tenant.id)) };
  }

  async stopItem(dto: {
    productId?: string;
    appCategoryId?: string;
    preset: StopPreset;
    reason?: string;
  }, actorName?: string) {
    const tenant = await this.tenant();
    return this.stops.stop(
      tenant.id,
      { productId: dto.productId, appCategoryId: dto.appCategoryId },
      dto.preset,
      dto.reason ?? '',
      new Date(),
      actorName,
    );
  }

  async releaseStop(dto: { productId?: string; appCategoryId?: string }) {
    const tenant = await this.tenant();
    return this.stops.release(tenant.id, dto);
  }

  /** Ручной синк меню с Poster — кнопка в админке */
  async syncPoster() {
    const tenant = await this.tenant();
    return this.posterSync.syncTenant(tenant.id);
  }

  // ─── Телеграм-канал руководства (DECISIONS §12.7) ────────────

  async telegramSettings() {
    const tenant = await this.tenant();
    return this.telegram.publicSettings(tenant.id);
  }

  async updateTelegram(dto: {
    enabled?: boolean;
    botToken?: string;
    chatId?: string;
    cashierChatId?: string;
  }) {
    const tenant = await this.tenant();
    await this.telegram.saveSettings(tenant.id, dto);
    return this.telegram.publicSettings(tenant.id);
  }

  async telegramDetectChat() {
    const tenant = await this.tenant();
    return this.telegram.detectChat(tenant.id);
  }

  async telegramTopics(force: boolean) {
    const tenant = await this.tenant();
    return this.telegram.setupTopics(tenant.id, force);
  }

  async telegramTest(target: 'OWNER' | 'CASHIER') {
    const tenant = await this.tenant();
    return this.telegram.sendTest(tenant.id, target);
  }

  /** Ссылка регистрации курьеров (курьерский модуль, DECISIONS §14) */
  async telegramCourierLink() {
    const tenant = await this.tenant();
    return { courierLink: await this.telegram.courierLink(tenant.id) };
  }

  async promotions() {
    const tenant = await this.tenant();
    const promos = await this.prisma.promotion.findMany({
      where: { tenantId: tenant.id },
      orderBy: { name: 'asc' },
    });
    // подтягиваем читаемые имена условия и подарка
    // Поля стали необязательными: у скидочных акций категории и подарка нет
    const catIds = promos
      .map((p) => p.conditionCategoryId)
      .filter((id): id is string => id !== null);
    const prodIds = promos
      .flatMap((p) => [p.giftProductId, p.conditionProductId])
      .filter((id): id is string => id !== null);
    const [cats, prods] = await Promise.all([
      this.prisma.appCategory.findMany({ where: { id: { in: catIds } } }),
      this.prisma.product.findMany({ where: { id: { in: prodIds } } }),
    ]);
    const catById = new Map(cats.map((c) => [c.id, c.name]));
    const prodById = new Map(prods.map((p) => [p.id, p.displayName ?? p.name]));

    return promos.map((p) => ({
      ...p,
      conditionCategoryName: p.conditionProductId
        ? (prodById.get(p.conditionProductId) ?? '—')
        : p.conditionCategoryId
          ? (catById.get(p.conditionCategoryId) ?? '—')
          : '—',
      giftProductName:
        p.kind === 'GIFT_FOR_QTY' && p.giftMode === 'CHEAPEST'
          ? 'самый дешёвый из корзины'
          : p.kind === 'GIFT_FOR_QTY' && p.giftMode === 'SAME'
            ? 'такой же'
            : p.giftProductId
              ? (prodById.get(p.giftProductId) ?? '—')
              : '—',
    }));
  }

  async createPromotion(dto: PromotionDto) {
    const tenant = await this.tenant();
    const kind = dto.kind ?? 'GIFT_FOR_QTY';

    // Каждый тип требует своего набора полей. Проверяем здесь, а не в DTO:
    // class-validator не умеет «обязательно, если kind такой-то», а
    // акция без подарка или без процента просто ничего не делает и
    // выглядит как поломка.
    // «Самый дешёвый» и «такой же» берут подарок из корзины — выбирать его не нужно
    const giftMode = kind === 'GIFT_FOR_QTY' ? (dto.giftMode ?? 'FIXED') : 'FIXED';
    const needsGift =
      (kind === 'GIFT_FOR_QTY' && giftMode === 'FIXED') || kind === 'GIFT_FOR_SUM';
    const needsValue = kind === 'PERCENT_OFF' || kind === 'FIXED_OFF';

    if (kind === 'GIFT_FOR_QTY' && !dto.conditionCategoryId && !dto.conditionProductId) {
      throw new BadRequestException('Для «N товаров → подарок» нужна категория или позиция');
    }
    if (kind === 'GIFT_FOR_SUM' && !dto.minOrderSum) {
      throw new BadRequestException('Для «сумма → подарок» нужна минимальная сумма');
    }
    if (needsGift && !dto.giftProductId) {
      throw new BadRequestException('Не выбран подарочный товар');
    }
    if (needsValue && !dto.discountValue) {
      throw new BadRequestException('Не указан размер скидки');
    }
    if (kind === 'PERCENT_OFF' && (dto.discountValue ?? 0) > 100) {
      throw new BadRequestException('Скидка не может быть больше 100%');
    }

    if (dto.conditionCategoryId) {
      const category = await this.prisma.appCategory.findFirst({
        where: { id: dto.conditionCategoryId, tenantId: tenant.id },
        select: { id: true },
      });
      if (!category) throw new BadRequestException('Категория акции не найдена');
    }
    if (dto.conditionProductId) {
      const product = await this.prisma.product.findFirst({
        where: { id: dto.conditionProductId, tenantId: tenant.id },
        select: { id: true },
      });
      if (!product) throw new BadRequestException('Позиция условия не найдена');
    }
    if (dto.giftProductId) {
      const gift = await this.prisma.product.findFirst({
        where: { id: dto.giftProductId, tenantId: tenant.id },
        select: { id: true },
      });
      if (!gift) throw new BadRequestException('Подарочный товар не найден');
    }
    if (
      dto.activeFrom &&
      dto.activeTo &&
      new Date(dto.activeFrom) >= new Date(dto.activeTo)
    ) {
      throw new BadRequestException('Дата окончания должна быть позже начала');
    }

    return this.prisma.promotion.create({
      data: {
        tenantId: tenant.id,
        name: dto.name.trim(),
        kind,
        code: dto.code?.trim().toUpperCase() || null,
        // Позиция точнее категории: если выбрана она, категорию не храним
        conditionCategoryId: dto.conditionProductId ? null : dto.conditionCategoryId || null,
        conditionProductId: dto.conditionProductId || null,
        conditionQty: dto.conditionQty ?? 2,
        minOrderSum: dto.minOrderSum ?? null,
        giftProductId: needsGift ? dto.giftProductId || null : null,
        giftQty: dto.giftQty ?? 1,
        giftMode,
        discountValue: dto.discountValue ?? 0,
        maxDiscount: dto.maxDiscount ?? null,
        repeatPerCart: dto.repeatPerCart ?? true,
        firstOrderOnly: dto.firstOrderOnly ?? false,
        perCustomerLimit: dto.perCustomerLimit ?? null,
        totalLimit: dto.totalLimit ?? null,
        orderType: dto.orderType || null,
        isActive: dto.isActive ?? true,
        activeFrom: dto.activeFrom ? new Date(dto.activeFrom) : null,
        activeTo: dto.activeTo ? new Date(dto.activeTo) : null,
      },
    });
  }

  async updatePromotion(id: string, dto: Partial<PromotionDto>) {
    return this.prisma.promotion.update({
      where: { id },
      data: {
        ...dto,
        code: dto.code === '' ? null : dto.code,
        activeFrom: dto.activeFrom ? new Date(dto.activeFrom) : undefined,
        activeTo: dto.activeTo ? new Date(dto.activeTo) : undefined,
      } as any,
    });
  }

  async settings() {
    const tenant = await this.tenant();
    const [venues, accounts, welcomeBonusGranted] = await Promise.all([
      this.prisma.venue.findMany({ where: { tenantId: tenant.id } }),
      this.prisma.posterAccount.findMany({
        where: { tenantId: tenant.id },
        orderBy: { sortOrder: 'asc' },
        select: { id: true, name: true, sortOrder: true, isActive: true, kind: true },
      }),
      // Сколько клиентов получили подарок за вход — мерило перехода
      this.prisma.customer.count({
        where: { tenantId: tenant.id, welcomeBonusAt: { not: null } },
      }),
    ]);
    return {
      welcomeBonusGranted,
      tenant: { id: tenant.id, slug: tenant.slug, name: tenant.name },
      settings: tenant.settings,
      venues,
      posterAccounts: accounts, // без токенов
      // Что видит клиент прямо сейчас — чтобы владелец сразу понимал
      // последствия своих настроек, не открывая приложение
      availabilityNow: this.availability.getState(tenant.settings),
    };
  }

  async updateSettings(dto: UpdateSettingsDto) {
    const tenant = await this.tenant();
    const current = (tenant.settings as any) ?? {};
    const {
      cashbackPct,
      earnWhenPointsSpent,
      allowPointsWithPromotions,
      earnOnPromotionalOrders,
      maxSpendPct,
      welcomeBonusAmount,
      welcomeBonusUntil,
      welcomeBonusSpendUntil,
      webPromoPopup,
      webPromoBar,
      webPromoQr,
      ...deliveryPatch
    } = dto;
    const webPromo = {
      ...(current.webPromo ?? {}),
      ...(webPromoPopup !== undefined ? { popup: webPromoPopup } : {}),
      ...(webPromoBar !== undefined ? { bar: webPromoBar } : {}),
      ...(webPromoQr !== undefined ? { qr: webPromoQr } : {}),
    };
    const delivery = { ...(current.delivery ?? {}), ...deliveryPatch };
    const loyalty = {
      ...(current.loyalty ?? {}),
      ...(cashbackPct !== undefined ? { cashbackPct } : {}),
      ...(earnWhenPointsSpent !== undefined ? { earnWhenPointsSpent } : {}),
      ...(allowPointsWithPromotions !== undefined
        ? { allowPointsWithPromotions }
        : {}),
      ...(earnOnPromotionalOrders !== undefined
        ? { earnOnPromotionalOrders }
        : {}),
      ...(maxSpendPct !== undefined ? { maxSpendPct } : {}),
    };
    if (
      welcomeBonusAmount !== undefined ||
      welcomeBonusUntil !== undefined ||
      welcomeBonusSpendUntil !== undefined
    ) {
      loyalty.welcomeBonus = {
        ...(current.loyalty?.welcomeBonus ?? {}),
        ...(welcomeBonusAmount !== undefined ? { amount: welcomeBonusAmount } : {}),
        ...(welcomeBonusUntil !== undefined ? { until: welcomeBonusUntil } : {}),
        ...(welcomeBonusSpendUntil !== undefined
          ? { spendUntil: welcomeBonusSpendUntil }
          : {}),
      };
    }
    if (
      delivery.freeFrom > 0 &&
      delivery.minOrder > 0 &&
      delivery.freeFrom < delivery.minOrder
    ) {
      throw new BadRequestException(
        'Порог бесплатной доставки не может быть ниже минимального заказа',
      );
    }
    return this.prisma.tenant.update({
      where: { id: tenant.id },
      data: { settings: { ...current, delivery, loyalty, webPromo } },
      select: { settings: true },
    });
  }

  /**
   * Зоны доставки и сколько домов справочника попало на каждую улицу:
   * ноль — улица написана не так, и зона на ней не сработает.
   */
  async deliveryZones() {
    const tenant = await this.tenant();
    const zones = ((tenant.settings as { deliveryZones?: DeliveryZone[] } | null)?.deliveryZones ?? []) as DeliveryZone[];
    const rows = await this.prisma.address.groupBy({
      by: ['street'],
      where: { tenantId: tenant.id },
      _count: { _all: true },
    });
    return {
      zones: zones.map((z) => ({
        ...z,
        houses: Object.fromEntries(
          z.streets.map((s) => [
            s,
            rows.filter((r) => streetInZone(r.street, s)).reduce((sum, r) => sum + r._count._all, 0),
          ]),
        ),
      })),
      courierPay: courierSettings(tenant.settings).deliveryPay,
      kaspiOnline: this.availability.getState(tenant.settings).payments.kaspiOnline,
    };
  }

  /**
   * Заказы по зонам за 60 дней — по плиткам раздачи, чтобы вошли и заказы
   * старого приложения из Poster. Выключенные зоны тоже считаем: сначала
   * посмотреть, потом включить.
   */
  async deliveryZoneStats(days = 60) {
    const tenant = await this.tenant();
    const zones = ((tenant.settings as { deliveryZones?: DeliveryZone[] } | null)?.deliveryZones ?? []) as DeliveryZone[];
    const tasks = await this.prisma.deliveryTask.findMany({
      where: { tenantId: tenant.id, kind: 'DELIVERY', createdAt: { gt: new Date(Date.now() - days * 86_400_000) } },
      select: {
        status: true,
        external: true,
        order: { select: { number: true, address: true, total: true } },
      },
    });
    return {
      days,
      rows: zoneStats(
        zones,
        tasks.map((t) => ({
          street: (orderOf(t).address as { street?: string } | null)?.street ?? '',
          total: t.order?.total ?? (t.external as { total?: number } | null)?.total ?? 0,
          failed: t.status === 'FAILED' || t.status === 'CANCELLED',
        })),
      ),
    };
  }

  async updateDeliveryZones(dto: UpdateDeliveryZonesDto) {
    const tenant = await this.tenant();
    const zones = dto.zones.map((z) => ({
      id: z.id,
      name: z.name.trim(),
      streets: [...new Set(z.streets.map((s) => s.trim()).filter(Boolean))],
      fee: z.fee,
      courierPay: z.courierPay,
      prepayOnly: z.prepayOnly,
      isActive: z.isActive,
    }));
    if (new Set(zones.map((z) => z.id)).size !== zones.length) {
      throw new BadRequestException('Две зоны с одним номером');
    }
    const taken = new Map<string, string>();
    for (const z of zones) {
      for (const s of z.streets) {
        const key = streetKey(s);
        if (!key) throw new BadRequestException(`«${s}» — не название улицы`);
        const other = taken.get(key);
        if (other && other !== z.id) throw new BadRequestException(`Улица «${s}» уже есть в другой зоне`);
        taken.set(key, z.id);
      }
    }
    await this.prisma.tenant.update({
      where: { id: tenant.id },
      data: {
        settings: { ...((tenant.settings as Record<string, unknown>) ?? {}), deliveryZones: zones } as unknown as Prisma.InputJsonValue,
      },
    });
    return this.deliveryZones();
  }

  /** Лестница кэшбэка: что действует сейчас и что стоит по умолчанию */
  async loyaltyLevels() {
    const tenant = await this.tenant();
    return {
      levels: this.loyalty.levels(tenant.settings),
      defaults: LoyaltyService.defaultLevels,
      // Плоский процент перекрывает лестницу целиком — владелец должен
      // видеть, что уровни в этом случае не работают
      flatCashbackPct:
        (tenant.settings as any)?.loyalty?.cashbackPct ?? null,
    };
  }

  /** Перезаписывает лестницу целиком */
  async updateLoyaltyLevels(dto: UpdateLoyaltyLevelsDto) {
    const levels = normalizeLoyaltyLevels(dto.levels);

    const tenant = await this.tenant();
    const current = (tenant.settings as any) ?? {};
    const loyalty = { ...(current.loyalty ?? {}), levels };
    // Плоский процент имеет приоритет над лестницей в cashbackPct():
    // оставить его — значит сохранить уровни, которые ни на что не влияют.
    delete loyalty.cashbackPct;

    await this.prisma.tenant.update({
      where: { id: tenant.id },
      data: { settings: { ...current, loyalty } },
    });
    return { levels };
  }

  // ─── Адресный справочник города ──────────────────────────────

  /**
   * Справочник с поиском. Отдаём страницами: адресов около 7 700, и
   * выгружать их целиком в браузер незачем.
   */
  async addresses(query = '', page = 1, take = 50) {
    const tenant = await this.tenant();
    const q = query.trim();
    const where = {
      tenantId: tenant.id,
      ...(q
        ? {
            OR: [
              { street: { contains: q, mode: 'insensitive' as const } },
              { house: { startsWith: q, mode: 'insensitive' as const } },
            ],
          }
        : {}),
    };
    const [items, total, undeliverable] = await Promise.all([
      this.prisma.address.findMany({
        where,
        orderBy: [{ street: 'asc' }, { house: 'asc' }],
        skip: (page - 1) * take,
        take,
      }),
      this.prisma.address.count({ where }),
      this.prisma.address.count({
        where: { tenantId: tenant.id, isDeliverable: false },
      }),
    ]);
    return {
      items,
      total,
      page,
      pages: Math.max(1, Math.ceil(total / take)),
      totalAll: await this.prisma.address.count({
        where: { tenantId: tenant.id },
      }),
      undeliverable,
    };
  }

  /**
   * Адрес, заведённый оператором.
   *
   * Улицу подтягиваем к уже существующему написанию: если в справочнике
   * «улица Абая», а оператор напечатал «Абая», в подсказках появятся две
   * строки на одну улицу, и человек прочитает это как ошибку.
   */
  async createAddress(dto: CreateAddressDto) {
    const tenant = await this.tenant();
    const key = streetKey(dto.street);
    const streets = await this.prisma.address.findMany({
      where: { tenantId: tenant.id },
      select: { street: true },
      distinct: ['street'],
    });
    const existing = streets.find((s) => streetKey(s.street) === key);

    const address = await this.prisma.address.upsert({
      where: {
        tenantId_street_house: {
          tenantId: tenant.id,
          street: existing?.street ?? dto.street.trim(),
          house: dto.house.trim(),
        },
      },
      update: { isDeliverable: true },
      create: {
        tenantId: tenant.id,
        street: existing?.street ?? dto.street.trim(),
        house: dto.house.trim(),
        source: 'MANUAL',
      },
    });
    this.geo.invalidate();
    return address;
  }

  /** Куда не возим. Адрес не удаляем — следующий импорт вернул бы его назад */
  async updateAddress(id: string, dto: UpdateAddressDto) {
    const address = await this.prisma.address.update({
      where: { id },
      data: dto,
    });
    this.geo.invalidate();
    return address;
  }

  /**
   * Адреса заказов, у которых нет точки (Дом, 12.12.2026): ни своих
   * координат, ни дома в справочнике с координатами. По ним раздача не
   * может проверить направление связки. Рядом — подсказка точки по
   * отметкам «Доставлен» курьеров.
   */
  /**
   * Список домов без точки считается дорого: на каждый заказ — нечёткий
   * поиск по всему справочнику. 19.12.2026 он держал весь сервер 17–35 с
   * (касса, планшет и приложение ждали). Теперь: одинаковые адреса ищем
   * один раз, отдаём управление каждые 5 адресов и держим ответ 2 минуты.
   */
  private missingCache = new Map<string, { at: number; value: Promise<unknown> }>();

  async missingCoords(days = 30) {
    const tenant = await this.tenant();
    const key = `${tenant.id}:${days}`;
    const hit = this.missingCache.get(key);
    if (hit && Date.now() - hit.at < 120_000) return hit.value as ReturnType<AdminService['computeMissingCoords']>;
    const value = this.computeMissingCoords(tenant, days);
    this.missingCache.set(key, { at: Date.now(), value });
    value.catch(() => this.missingCache.delete(key));
    return value;
  }

  private async computeMissingCoords(tenant: { id: string; slug: string }, days: number) {
    const memo = new Map<string, Promise<{ lat: number; lng: number } | null>>();
    let steps = 0;
    const coordsOf = async (street: string, house: string) => {
      if (++steps % 5 === 0) await new Promise((r) => setImmediate(r));
      const k = houseKey(street, house);
      if (!memo.has(k)) memo.set(k, this.geo.coordsOf(tenant.slug, street, house));
      return memo.get(k)!;
    };
    const since = new Date(Date.now() - Math.min(Math.max(days, 1), 120) * 86_400_000);
    const [tasks, venues, withoutCoords] = await Promise.all([
      this.prisma.deliveryTask.findMany({
        where: { tenantId: tenant.id, kind: 'DELIVERY', createdAt: { gte: since } },
        select: {
          createdAt: true,
          handoffLat: true,
          handoffLng: true,
          external: true,
          order: { select: { number: true, address: true } },
        },
      }),
      this.prisma.venue.findMany({
        where: { tenantId: tenant.id },
        select: { address: true, lat: true, lng: true },
      }),
      this.prisma.address.count({
        where: { tenantId: tenant.id, isDeliverable: true, OR: [{ lat: null }, { lng: null }] },
      }),
    ]);

    const venuePoints: Point[] = [];
    for (const v of venues) {
      if (v.lat != null && v.lng != null) venuePoints.push({ lat: v.lat, lng: v.lng });
      else {
        const sh = streetHouseOf(v.address);
        const p = sh ? await coordsOf(sh.street, sh.house) : null;
        if (p) venuePoints.push(p);
      }
    }

    const missing: MissingTask[] = [];
    let noAddress = 0;
    for (const t of tasks) {
      const ext = (t.external ?? null) as { label?: string; address?: unknown } | null;
      const a = (t.order?.address ?? ext?.address ?? null) as {
        street?: string;
        house?: string;
        lat?: unknown;
        lng?: unknown;
      } | null;
      if (a && typeof a.lat === 'number' && typeof a.lng === 'number') continue;
      // Номер дома в улице («…Ауэзова 32/3» + «32/3») — один дом с «…Ауэзова, 32/3»
      const { street, house } = tidyAddress(a?.street ?? '', a?.house ?? '');
      if (!street) {
        noAddress++;
        continue;
      }
      if (house && (await coordsOf(street, house))) continue;
      missing.push({
        street,
        house,
        number: String(t.order?.number ?? ext?.label ?? '—'),
        at: t.createdAt,
        handoff:
          t.handoffLat != null && t.handoffLng != null ? { lat: t.handoffLat, lng: t.handoffLng } : null,
      });
    }

    const city = venues.map((v) => cityOf(v.address)).find(Boolean) ?? '';
    return {
      days,
      deliveries: tasks.length,
      missingOrders: missing.length,
      noAddress,
      directoryWithoutCoords: withoutCoords,
      items: groupMissing(missing, venuePoints).map((m) => ({
        ...m,
        // Проверить дом глазами: поиск 2ГИС, а с подсказкой — сразу точка
        checkUrl: m.suggestion
          ? `https://2gis.kz/geo/${m.suggestion.lng},${m.suggestion.lat}`
          : mapUrl({ street: m.street, house: m.house }, city),
      })),
    };
  }

  /**
   * Точка дома: дом есть в справочнике — дописываем координаты, нет —
   * заводим с координатами. Написание улицы подтягиваем к справочнику,
   * как при обычном добавлении.
   */
  /**
   * Подсказка точки одного дома — для карты из Telegram (Дом, 19.12.2026).
   * Только заказы этого дома, без пересчёта всего списка.
   */
  async pointHint(rawStreet: string, rawHouse: string) {
    const { street, house } = tidyAddress(rawStreet, rawHouse);
    const tenant = await this.tenant();
    const since = new Date(Date.now() - 120 * 86_400_000);
    const tasks = await this.prisma.deliveryTask.findMany({
      where: {
        tenantId: tenant.id,
        kind: 'DELIVERY',
        createdAt: { gte: since },
        handoffLat: { not: null },
      },
      select: { createdAt: true, handoffLat: true, handoffLng: true, order: { select: { number: true, address: true } } },
    });
    const venues = await this.prisma.venue.findMany({ where: { tenantId: tenant.id }, select: { lat: true, lng: true } });
    const venuePoints = venues.flatMap((v) => (v.lat != null && v.lng != null ? [{ lat: v.lat, lng: v.lng }] : []));
    // Тот же дом под любым написанием, и с номером, вписанным в улицу
    const want = houseKey(street, house);
    const rows: MissingTask[] = tasks
      .filter((t) => {
        const a = (t.order?.address ?? null) as { street?: string; house?: string } | null;
        const x = tidyAddress(String(a?.street ?? ''), String(a?.house ?? ''));
        return houseKey(x.street, x.house) === want;
      })
      .map((t) => ({
        street,
        house,
        number: String(t.order?.number ?? '—'),
        at: t.createdAt,
        handoff: { lat: t.handoffLat!, lng: t.handoffLng! },
      }));
    const point = await this.geo.coordsOf(tenant.slug, street, house);
    return { point, suggestion: rows.length ? groupMissing(rows, venuePoints)[0]?.suggestion ?? null : null };
  }

  async setAddressPoint(dto: SetAddressPointDto) {
    this.missingCache.clear();
    const tenant = await this.tenant();
    const point = parsePoint(dto.point);
    if (!point) {
      throw new BadRequestException(
        'Не понял точку. Вставьте «широта, долгота» (51.7298, 75.3221) или ссылку 2ГИС',
      );
    }
    // Номер, вписанный в улицу, в справочник не попадает: «…Ауэзова», «32/3»
    const { street, house } = tidyAddress(dto.street, dto.house);
    if (!house) throw new BadRequestException('Без номера дома точку не сохранить');
    const key = houseKey(street, house);
    const candidates = await this.prisma.address.findMany({
      where: { tenantId: tenant.id, house: { equals: house, mode: 'insensitive' } },
    });
    // Тот же дом под другим написанием («Маншук Маметова» при «улице Маншук
    // Маметовой», старое название улицы) — обновляем его, а не заводим двойника
    const hit = await this.geo.entryOf(tenant.slug, street, house).catch(() => null);
    const same = hit
      ? await this.prisma.address.findFirst({ where: { tenantId: tenant.id, street: hit.street, house: hit.house } })
      : null;
    const existing =
      same ??
      candidates.find((c) => houseKey(c.street, c.house) === key) ??
      (await this.buildingAt(tenant.id, point, house));
    let address;
    if (existing) {
      address = await this.prisma.address.update({
        where: { id: existing.id },
        data: { lat: point.lat, lng: point.lng },
      });
    } else {
      const streets = await this.prisma.address.findMany({
        where: { tenantId: tenant.id },
        select: { street: true },
        distinct: ['street'],
      });
      const sameStreet = streets.find((s) => streetKey(s.street) === streetKey(street));
      address = await this.prisma.address.create({
        data: {
          tenantId: tenant.id,
          street: sameStreet?.street ?? street,
          house,
          lat: point.lat,
          lng: point.lng,
          source: 'MANUAL',
        },
      });
    }
    this.geo.invalidate();
    return { address, created: !existing, point };
  }

  /**
   * Дом справочника с тем же номером там, куда поставили точку (19.12.2026).
   * Клиенты пишут «Московская» вместо «Маметовой», «Маршхур Жусупа», «дом
   * 7-2», «186 сто 4 колеса» — по названию такой дом не найти, а по месту
   * он очевиден: тот же номер в 40 м — это он, а не новый дом.
   */
  private async buildingAt(tenantId: string, point: { lat: number; lng: number }, house: string) {
    const near = await this.prisma.address.findMany({
      where: {
        tenantId,
        lat: { gte: point.lat - 0.0005, lte: point.lat + 0.0005 },
        lng: { gte: point.lng - 0.0008, lte: point.lng + 0.0008 },
      },
    });
    return (
      near.find(
        (a) =>
          a.lat !== null &&
          a.lng !== null &&
          metersBetween(a.lat, a.lng, point.lat, point.lng) <= 40 &&
          sameHouseNumber(a.house, house),
      ) ?? null
    );
  }

  /** Заявки «моего адреса нет в списке» */
  async addressRequests(resolved = false) {
    const tenant = await this.tenant();
    return this.prisma.addressRequest.findMany({
      where: { tenantId: tenant.id, resolvedAt: resolved ? { not: null } : null },
      orderBy: { createdAt: 'desc' },
      take: 100,
      include: { customer: { select: { name: true, phone: true } } },
    });
  }

  async resolveAddressRequest(id: string) {
    return this.prisma.addressRequest.update({
      where: { id },
      data: { resolvedAt: new Date() },
    });
  }

  // ─── Перенос истории покупок (DECISIONS §12.28) ──────────────

  /**
   * Проставляет клиентам сумму покупок из старой системы.
   *
   * Только вверх: если человек уже успел заказать у нас, его собственный
   * оборот выше перенесённого, и затирать его импортом нельзя — уровень
   * бы упал. Поэтому берём максимум, а не присваиваем.
   *
   * Идемпотентно: повторный прогон с теми же числами ничего не изменит.
   */
  async importLifetimeSpent(
    rows: { phone: string; spent: number }[],
    apply: boolean,
  ) {
    const tenant = await this.tenant();
    let matched = 0;
    let raised = 0;
    let unchanged = 0;
    const missing: string[] = [];

    for (const row of rows) {
      const customer = await this.prisma.customer.findFirst({
        where: { tenantId: tenant.id, phone: row.phone },
        select: { id: true, lifetimeSpent: true },
      });
      if (!customer) {
        if (missing.length < 50) missing.push(row.phone);
        continue;
      }
      matched += 1;
      const next = Math.max(customer.lifetimeSpent, Math.round(row.spent));
      if (next === customer.lifetimeSpent) {
        unchanged += 1;
        continue;
      }
      raised += 1;
      if (apply) {
        await this.prisma.customer.update({
          where: { id: customer.id },
          data: { lifetimeSpent: next },
        });
      }
    }

    return {
      applied: apply,
      received: rows.length,
      matched,
      raised,
      unchanged,
      notFound: rows.length - matched,
      missingSample: missing,
    };
  }

  // ─── Отзывы и обращения (DECISIONS §12.23, §12.21) ───────────

  /**
   * Лента отзывов со сводкой.
   *
   * Сводка идёт вместе с лентой, а не отдельной страницей: цифра без
   * примеров ничего не объясняет, а примеры без цифры не показывают,
   * единичный это случай или система.
   */
  async reviews(params: { from?: string; to?: string } = {}) {
    const tenant = await this.tenant();
    const { from, to } = this.range(params);

    const rows = await this.prisma.orderReview.findMany({
      where: { tenantId: tenant.id, createdAt: { gte: from, lt: to } },
      orderBy: { createdAt: 'desc' },
      take: 200,
      select: {
        id: true,
        rating: true,
        answers: true,
        text: true,
        alerted: true,
        createdAt: true,
        answeredAt: true,
        answeredBy: true,
        answerText: true,
        order: {
          select: {
            number: true,
            type: true,
            total: true,
            customer: { select: { name: true, phone: true } },
          },
        },
      },
    });

    return {
      from,
      to,
      ...reviewBreakdown(
        rows.map((r) => ({
          rating: r.rating,
          answers: (r.answers ?? {}) as Record<string, string>,
        })),
      ),
      items: rows.map(({ order, answers, ...rest }) => ({
        ...rest,
        answers: (answers ?? {}) as Record<string, string>,
        orderNumber: order.number,
        orderType: order.type,
        orderTotal: order.total,
        customerName: order.customer?.name ?? null,
        customerPhone: order.customer?.phone ?? null,
      })),
    };
  }

  /** Лента обращений по живым заказам */
  async orderMessages(params: { from?: string; to?: string } = {}) {
    const tenant = await this.tenant();
    const { from, to } = this.range(params);

    const rows = await this.prisma.orderMessage.findMany({
      where: {
        order: { tenantId: tenant.id },
        createdAt: { gte: from, lt: to },
      },
      orderBy: { createdAt: 'desc' },
      take: 200,
      select: {
        id: true,
        topic: true,
        text: true,
        createdAt: true,
        answeredAt: true,
        answeredBy: true,
        answerText: true,
        order: {
          select: {
            number: true,
            status: true,
            customer: { select: { name: true, phone: true } },
          },
        },
      },
    });

    const byTopic = new Map<string, number>();
    for (const row of rows) {
      byTopic.set(row.topic, (byTopic.get(row.topic) ?? 0) + 1);
    }

    return {
      from,
      to,
      total: rows.length,
      topics: MESSAGE_TOPICS,
      byTopic: Object.fromEntries(byTopic),
      items: rows.map(({ order, ...rest }) => ({
        ...rest,
        label: MESSAGE_TOPICS[rest.topic] ?? rest.topic,
        orderNumber: order.number,
        orderStatus: order.status,
        customerName: order.customer?.name ?? null,
        customerPhone: order.customer?.phone ?? null,
      })),
    };
  }

  /** Период по умолчанию — последние 30 дней */
  private range(params: { from?: string; to?: string }) {
    const to = params.to ? new Date(params.to) : new Date();
    const from = params.from
      ? new Date(params.from)
      : new Date(to.getTime() - 30 * 24 * 60 * 60_000);
    return { from, to };
  }

  /** Сырая техкарта из Poster по нашему productId */
  async posterProductRaw(productId: string) {
    const product = await this.prisma.product.findUniqueOrThrow({
      where: { id: productId },
      select: {
        posterId: true,
        name: true,
        posterAccount: { select: { name: true, token: true, kind: true } },
      },
    });
    if (!product.posterId) return { error: 'У позиции нет posterId' };
    // Ключ кассы WDrink не должен уйти в Poster
    if (product.posterAccount.kind === 'WDRINK') return { error: 'Позиция кассы WDrink, не Poster' };
    return {
      name: product.name,
      department: product.posterAccount.name,
      raw: await this.poster.getProductRaw(
        product.posterAccount.token,
        product.posterId,
      ),
    };
  }

  // ─── Допродажи (DECISIONS §12.20) ────────────────────────────

  async listUpsells() {
    const tenant = await this.tenant();
    return this.upsell.list(tenant.id);
  }

  async addUpsell(data: { productId: string; appCategoryId?: string | null }) {
    const tenant = await this.tenant();
    return this.upsell.add(tenant.id, data);
  }

  async removeUpsell(id: string) {
    const tenant = await this.tenant();
    return this.upsell.remove(tenant.id, id);
  }

  /** Общий помощник: патч одной секции настроек тенанта */
  private async patchSettings(section: string, patch: Record<string, unknown>) {
    const tenant = await this.tenant();
    return this.prisma.tenant.update({
      where: { id: tenant.id },
      data: { settings: mergeSettingsSection(tenant.settings, section, patch) as any },
      select: { settings: true },
    });
  }

  /**
   * Минимальная версия приложения (iOS и Android отдельно: ревью идут
   * в разном темпе). Поднимать только когда новая версия уже вышла в
   * сторе — иначе клиенту нечем будет обновиться.
   */
  async updateAppUpdate(dto: {
    minIos?: string;
    minAndroid?: string;
    recIos?: string;
    recAndroid?: string;
  }) {
    return this.patchSettings('appUpdate', {
      ...(dto.minIos !== undefined ? { minIos: dto.minIos } : {}),
      ...(dto.minAndroid !== undefined ? { minAndroid: dto.minAndroid } : {}),
      ...(dto.recIos !== undefined ? { recIos: dto.recIos } : {}),
      ...(dto.recAndroid !== undefined ? { recAndroid: dto.recAndroid } : {}),
    });
  }

  /** Аварийный режим приёма: всё / только самовывоз / приём закрыт */
  async updateOrdering(dto: UpdateOrderingDto) {
    // Владелец здесь задаёт бессрочный режим. Если до этого
    // кассир ставил таймер, его нельзя оставлять скрыто доживать.
    return this.patchSettings('ordering', {
      ...dto,
      ...(dto.mode ? { until: null, reason: null } : {}),
    });
  }

  /**
   * Профили расписания. Валидируем интервалы здесь: сломанное время
   * закрыло бы заведение молча, и владелец узнал бы об этом от клиентов.
   */
  async updateSchedule(dto: UpdateScheduleDto) {
    const days = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
    const seenIds = new Set<string>();

    for (const profile of dto.profiles) {
      if (seenIds.has(profile.id)) {
        throw new BadRequestException(`Дублируется профиль «${profile.id}»`);
      }
      seenIds.add(profile.id);

      if (profile.activeFrom && profile.activeTo && profile.activeFrom > profile.activeTo) {
        throw new BadRequestException(
          `Профиль «${profile.name}»: дата начала позже даты окончания`,
        );
      }

      for (const [day, intervals] of Object.entries(profile.hours ?? {})) {
        if (!days.includes(day)) {
          throw new BadRequestException(`Профиль «${profile.name}»: неизвестный день ${day}`);
        }
        if (!Array.isArray(intervals)) {
          throw new BadRequestException(`Профиль «${profile.name}»: интервалы дня ${day} должны быть списком`);
        }
        for (const interval of intervals) {
          if (!Array.isArray(interval) || interval.length !== 2) {
            throw new BadRequestException(
              `Профиль «${profile.name}», ${day}: интервал задаётся парой времён`,
            );
          }
          const [from, to] = interval;
          if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(from) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(to)) {
            throw new BadRequestException(
              `Профиль «${profile.name}», ${day}: время в формате ЧЧ:ММ`,
            );
          }
          if (from >= to) {
            throw new BadRequestException(
              `Профиль «${profile.name}», ${day}: «${from}» не раньше «${to}». ` +
                'Смену через полночь пока задавайте двумя интервалами.',
            );
          }
        }
      }
    }

    const tenant = await this.tenant();
    const current = (tenant.settings as any) ?? {};
    return this.prisma.tenant.update({
      where: { id: tenant.id },
      data: {
        settings: {
          ...current,
          ...(dto.timezone ? { timezone: dto.timezone } : {}),
          schedule: { profiles: dto.profiles },
        },
      },
      select: { settings: true },
    });
  }

  async updatePreorder(dto: UpdatePreorderDto) {
    return this.patchSettings('preorder', { ...dto });
  }

  async updatePayments(dto: UpdatePaymentsDto) {
    if (
      dto.cash === false &&
      dto.cardOnDelivery === false &&
      dto.kaspiOnline !== true
    ) {
      throw new BadRequestException(
        'Нельзя выключить все способы оплаты — заказ станет невозможно оформить',
      );
    }
    return this.patchSettings('payments', { ...dto });
  }

  async updateCancellation(dto: UpdateCancellationDto) {
    return this.patchSettings('cancellation', { ...dto });
  }

  async updateMessages(dto: UpdateMessagesDto) {
    return this.patchSettings('messages', { ...dto });
  }

  // ─── Юридические документы и причины отмены ───────────────────

  async legalDocuments() {
    const tenant = await this.tenant();
    const [current, offer, privacy, requisites] = await Promise.all([
      this.legal.current(tenant.id),
      this.legal.history(tenant.id, 'OFFER'),
      this.legal.history(tenant.id, 'PRIVACY'),
      this.legal.history(tenant.id, 'REQUISITES'),
    ]);
    return { current, history: { OFFER: offer, PRIVACY: privacy, REQUISITES: requisites } };
  }

  async publishLegal(dto: PublishLegalDto) {
    const tenant = await this.tenant();
    return this.legal.publish(tenant.id, dto.type as any, dto.title, dto.content);
  }

  async cancelReasons() {
    const tenant = await this.tenant();
    return this.reasons.listAll(tenant.id);
  }

  async createCancelReason(dto: CancelReasonDto) {
    const tenant = await this.tenant();
    return this.reasons.create(tenant.id, dto);
  }

  async updateCancelReason(id: string, dto: UpdateCancelReasonDto) {
    return this.reasons.update(id, dto);
  }

  /** Отчёт по отменам за период (по умолчанию — последние 30 дней) */
  /** Эффективность акций: сколько раз сработала и во сколько обошлась */
  async promotionReport(fromStr?: string, toStr?: string) {
    const tenant = await this.tenant();
    const { from, to } = reportRange(fromStr, toStr);
    return this.promoEngine.report(tenant.id, from, to);
  }

  async cancellationReport(fromStr?: string, toStr?: string) {
    const tenant = await this.tenant();
    const { from, to } = reportRange(fromStr, toStr);
    return this.reasons.report(tenant.id, from, to);
  }

  async addPosterAccount(dto: PosterAccountDto) {
    const tenant = await this.tenant();
    const kind = dto.kind ?? 'POSTER';
    const token = dto.token.trim();
    const apiUrl = kind === 'WDRINK' ? dto.apiUrl?.trim().replace(/\/+$/, '') : undefined;
    if (kind === 'WDRINK') {
      // Касса WDrink (DECISIONS §15): проверяем ключ, забрав меню доставки
      if (!apiUrl) throw new BadRequestException('Укажите адрес сервиса WDrink');
      try {
        await this.wdrink!.getMenu({ token, apiUrl });
      } catch (e) {
        throw new BadRequestException(
          e instanceof WdrinkError && e.code === 'MODULE_DISABLED'
            ? 'В WDrink у точки не включён модуль доставки'
            : 'Ключ или адрес WDrink не подходят',
        );
      }
    } else {
      try {
        await this.poster.getCategories(token);
      } catch {
        throw new BadRequestException('Токен Poster недействителен');
      }
    }
    const acc = await this.prisma.posterAccount.upsert({
      where: {
        tenantId_name: { tenantId: tenant.id, name: dto.name.trim() },
      },
      create: {
        tenantId: tenant.id,
        name: dto.name.trim(),
        token,
        kind,
        apiUrl: apiUrl ?? null,
        // Касса напитков не должна стать «главным» отделом общего заказа
        sortOrder: dto.sortOrder ?? (kind === 'WDRINK' ? 100 : 0),
      },
      update: {
        token,
        kind,
        apiUrl: apiUrl ?? null,
        sortOrder: dto.sortOrder ?? (kind === 'WDRINK' ? 100 : 0),
        isActive: true,
      },
      select: { id: true, name: true, sortOrder: true, isActive: true, kind: true },
    });
    return acc;
  }
}

/**
 * Новые настройки после патча одной секции. Поле, которого нет в запросе,
 * остаётся как было. DTO из class-transformer несёт необъявленные поля как
 * `undefined`, и обычный spread стирал ими сохранённые значения: 20.12.2026
 * запрос с одним `prepayFrom` выключил Kaspi онлайн. Сбросить поле можно
 * явным `null`.
 */
export function mergeSettingsSection(
  settings: unknown,
  section: string,
  patch: Record<string, unknown>,
): Record<string, unknown> {
  const current = ((settings ?? {}) as Record<string, unknown>) || {};
  const prev = (current[section] ?? {}) as Record<string, unknown>;
  const given = Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined));
  return { ...current, [section]: { ...prev, ...given } };
}
