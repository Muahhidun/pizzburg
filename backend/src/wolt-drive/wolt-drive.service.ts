import {
  BadRequestException,
  Injectable,
  Logger,
  Optional,
  NotFoundException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { TelegramService } from '../telegram/telegram.service';
import { OrdersService } from '../orders/orders.service';
import {
  handTaskToWolt,
  releaseTaskFromWolt,
  woltHandoffBlockFor,
  woltTookTask,
} from '../couriers/wolt-handoff';
import {
  WoltDriveApiError,
  WoltDriveConfig,
  WoltDriveMode,
  WoltDriveProvider,
  ShipmentPromise,
  woltBaseUrl,
} from './wolt-drive.provider';
import {
  decodeUnverifiedWoltWebhookToken,
  nextWoltDeliveryStatus,
  verifyWoltWebhookToken,
  woltEventKey,
  WoltWebhookPayload,
} from './wolt-drive.webhook';
import {
  WOLT_FINAL_STATUSES,
  woltCalledMessage,
  woltFinishedMessage,
  woltTimelineUpdate,
} from './wolt-drive.stats';

type WoltOrder = Prisma.OrderGetPayload<{
  include: { customer: true; tenant: true; venue: true };
}>;

type Address = Record<string, unknown>;

function text(value: unknown) {
  return typeof value === 'string' ? value.trim() : '';
}

function number(value: unknown) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() && Number.isFinite(Number(value))) {
    return Number(value);
  }
  return undefined;
}

/** Wolt принимает цены в наименьших единицах валюты; для KZT это тиыны. */
export function tengeToMinor(amount: number) {
  return Math.round(amount * 100);
}

/**
 * Максимальная цена резервного курьера зависит от итоговой суммы заказа.
 * Суммы заказа хранятся в тенге, цена Wolt — в тиынах.
 */
export function woltDeliveryPriceLimitTenge(orderTotalTenge: number) {
  if (orderTotalTenge >= 8_000) return 2_000;
  if (orderTotalTenge >= 6_000) return 1_500;
  return 1_200;
}

export function assertWoltQuoteWithinLimit(
  quotePriceAmount: number,
  quoteCurrency: string,
  orderTotalTenge: number,
) {
  if (quoteCurrency !== 'KZT') {
    throw new BadRequestException(
      `Wolt Drive вернул неожиданную валюту: ${quoteCurrency}`,
    );
  }
  const maxDeliveryPriceAmount = tengeToMinor(
    woltDeliveryPriceLimitTenge(orderTotalTenge),
  );
  if (quotePriceAmount > maxDeliveryPriceAmount) {
    const quote = Math.ceil(quotePriceAmount / 100)
      .toLocaleString('ru-RU')
      .replace(/\u00a0/g, ' ');
    const limit = Math.ceil(maxDeliveryPriceAmount / 100)
      .toLocaleString('ru-RU')
      .replace(/\u00a0/g, ' ');
    throw new BadRequestException(
      `Стоимость Wolt ${quote} ₸ превышает лимит ${limit} ₸`,
    );
  }
}

export function woltStreet(address: Address) {
  const street = text(address.street);
  const house = text(address.house);
  if (!street || !house) {
    throw new BadRequestException('Для Wolt Drive нужны улица и номер дома');
  }
  return `${street}, ${house}`;
}

export function woltDropoffComment(address: Address, orderComment: string) {
  const parts = [
    text(address.entrance) && `подъезд ${text(address.entrance)}`,
    text(address.floor) && `этаж ${text(address.floor)}`,
    text(address.flat) && `кв. ${text(address.flat)}`,
    text(address.comment),
    orderComment.trim(),
  ].filter(Boolean);
  return parts.join('; ').slice(0, 500);
}

/**
 * SMS клиенту от Wolt не заказываем (Дом, 16.12.2026): клиент заказал у
 * нас, и SMS «Wolt доставит ваш заказ» его запутает. Без поля
 * `sms_notifications` Wolt SMS не шлёт (проверено на тестовом API:
 * `tracking_sms: null`). Если когда-нибудь включим — в каждом тексте
 * обязательна метка {TRACKING_LINK}, иначе 422 (заказ №1600, 15.12).
 */

/**
 * Wolt точно отклонил заявку (ошибка в данных, 4xx кроме 429): доставка
 * не создана, после исправления можно рассчитать заново. Таймаут и 5xx
 * остаются неопределёнными — там заказ мог успеть создаться.
 */
export function woltRejectedForSure(error: unknown) {
  return (
    error instanceof WoltDriveApiError &&
    !error.retryable &&
    error.status >= 400 &&
    error.status < 500
  );
}

@Injectable()
export class WoltDriveService {
  private readonly logger = new Logger(WoltDriveService.name);
  constructor(
    private readonly prisma: PrismaService,
    private readonly provider: WoltDriveProvider,
    @Optional() private readonly telegram?: TelegramService,
    @Optional() private readonly orders?: OrdersService,
  ) {}

  async publicSettings(tenantId: string) {
    const account = await this.prisma.woltDriveAccount.findUnique({
      where: { tenantId },
    });
    return {
      mode: account?.mode ?? 'disabled',
      merchantKeyConfigured: Boolean(account?.merchantKey),
      merchantKeyHint: account?.merchantKey
        ? `••••${account.merchantKey.slice(-4)}`
        : null,
      merchantId: account?.merchantId ?? '',
      venueId: account?.venueId ?? '',
      city: account?.city ?? '',
      postCode: account?.postCode ?? '',
      webhookConfigured: Boolean(account?.webhookId && account?.webhookSecret),
      webhookId: account?.webhookId ?? '',
      webhookCallbackUrl: account?.webhookCallbackUrl ?? '',
      ready: Boolean(
        account &&
          account.mode !== 'disabled' &&
          account.merchantKey &&
          account.venueId &&
          account.city,
      ),
    };
  }

  async updateSettings(
    tenantId: string,
    dto: {
      mode: 'disabled' | 'test' | 'production';
      merchantKey?: string;
      merchantId?: string;
      venueId: string;
      city: string;
      postCode?: string;
    },
  ) {
    const current = await this.prisma.woltDriveAccount.findUnique({
      where: { tenantId },
    });
    const merchantKey = dto.merchantKey?.trim() || current?.merchantKey || '';
    const venueId = dto.venueId.trim();
    const city = dto.city.trim();
    if (dto.mode !== 'disabled' && (!merchantKey || !venueId || !city)) {
      throw new BadRequestException(
        'Для включения нужны Merchant Key, Venue ID и город',
      );
    }

    await this.prisma.tenant.findUniqueOrThrow({ where: { id: tenantId } });
    // Webhook живёт у конкретного мерчанта в конкретном контуре Wolt
    // (тест и бой — разные серверы). Сменили контур или мерчанта —
    // старая регистрация к новым доступам не относится, иначе кнопка
    // «Подключить статусы» навсегда упрётся в «уже зарегистрирован».
    const merchantId = dto.merchantId?.trim() || null;
    const webhookStale =
      current?.webhookId &&
      (current.merchantId !== merchantId ||
        // «Выключен» контур не меняет: включили обратно — та же регистрация
        (current.mode !== 'disabled' &&
          dto.mode !== 'disabled' &&
          current.mode !== dto.mode));
    await this.prisma.woltDriveAccount.upsert({
      where: { tenantId },
      create: {
        tenantId,
        mode: dto.mode,
        merchantKey,
        merchantId: dto.merchantId?.trim() || null,
        venueId,
        city,
        postCode: dto.postCode?.trim() || null,
      },
      update: {
        mode: dto.mode,
        merchantKey,
        merchantId,
        venueId,
        city,
        postCode: dto.postCode?.trim() || null,
        ...(webhookStale
          ? { webhookId: null, webhookSecret: null, webhookCallbackUrl: null }
          : {}),
      },
    });
    return this.publicSettings(tenantId);
  }

  async state(tenantId: string, orderId: string) {
    const order = await this.order(tenantId, orderId);
    const [settings, delivery] = await Promise.all([
      this.publicSettings(tenantId),
      this.prisma.woltDriveDelivery.findUnique({ where: { orderId } }),
    ]);
    return { settings, delivery: delivery ? this.present(delivery, order.venue?.address) : null };
  }

  async quote(
    tenantId: string,
    orderId: string,
    preparationTimeMinutes: number,
    bagCount: number,
  ) {
    const order = await this.order(tenantId, orderId);
    this.assertOrderCanUseWolt(order);
    const existing = await this.prisma.woltDriveDelivery.findUnique({
      where: { orderId },
    });
    if (existing?.woltOrderReferenceId) return this.present(existing);
    const busy = await woltHandoffBlockFor(this.prisma, orderId);
    if (busy) throw new BadRequestException(busy);
    if (existing && ['REQUESTING', 'ERROR'].includes(existing.status)) {
      throw new BadRequestException(
        'Предыдущий вызов Wolt имеет неопределённый результат. Проверьте заказ в Wolt Drive перед повтором',
      );
    }

    const { account, config } = await this.config(tenantId);
    const address = order.address as Address;
    const body = {
      street: woltStreet(address),
      city: account.city,
      ...(account.postCode ? { post_code: account.postCode } : {}),
      ...(number(address.lat) !== undefined && number(address.lng) !== undefined
        ? { lat: number(address.lat), lon: number(address.lng) }
        : {}),
      language: 'ru',
      min_preparation_time_minutes: preparationTimeMinutes,
      parcels: [
        {
          // Это один заказ с общей стоимостью. Физические пакеты
          // передаются отдельно в bag_count, иначе цена умножится.
          count: 1,
          price: { amount: tengeToMinor(order.total), currency: 'KZT' },
        },
      ],
      ...(order.paymentMethod === 'CASH'
        ? { cash: { amount_to_collect: tengeToMinor(order.total) } }
        : {}),
    };

    let promise: ShipmentPromise;
    try {
      promise = await this.provider.forConfig(config).createShipmentPromise(body);
    } catch (error) {
      this.rethrow(error);
    }
    if (!promise.is_binding) {
      throw new BadRequestException(
        'Wolt не смог точно определить адрес. Проверьте улицу и дом',
      );
    }

    const delivery = await this.prisma.woltDriveDelivery.upsert({
      where: { orderId },
      create: {
        tenantId,
        orderId,
        status: 'QUOTED',
        shipmentPromiseId: promise.id,
        promiseValidUntil: new Date(promise.valid_until),
        promiseDropoff: promise.dropoff.location as Prisma.InputJsonValue,
        promisePickup: (promise.pickup.location ?? Prisma.DbNull) as Prisma.InputJsonValue,
        quotePriceAmount: promise.price.amount,
        quoteCurrency: promise.price.currency,
        quoteIsBinding: promise.is_binding,
        pickupEtaMinutes: promise.pickup.eta_minutes ?? null,
        dropoffEtaMinutes: promise.dropoff.eta_minutes ?? null,
        preparationTimeMinutes,
        bagCount,
        errorCode: null,
        errorMessage: null,
      },
      update: {
        status: 'QUOTED',
        shipmentPromiseId: promise.id,
        promiseValidUntil: new Date(promise.valid_until),
        promiseDropoff: promise.dropoff.location as Prisma.InputJsonValue,
        promisePickup: (promise.pickup.location ?? Prisma.DbNull) as Prisma.InputJsonValue,
        quotePriceAmount: promise.price.amount,
        quoteCurrency: promise.price.currency,
        quoteIsBinding: promise.is_binding,
        pickupEtaMinutes: promise.pickup.eta_minutes ?? null,
        dropoffEtaMinutes: promise.dropoff.eta_minutes ?? null,
        preparationTimeMinutes,
        bagCount,
        errorCode: null,
        errorMessage: null,
      },
    });
    return this.present(delivery, order.venue?.address);
  }

  async dispatch(tenantId: string, orderId: string, actorName: string) {
    const order = await this.order(tenantId, orderId);
    this.assertOrderCanUseWolt(order);
    const quoted = await this.prisma.woltDriveDelivery.findUnique({
      where: { orderId },
    });
    if (!quoted) throw new BadRequestException('Сначала рассчитайте доставку');
    if (quoted.woltOrderReferenceId) return this.present(quoted);
    if (quoted.promiseValidUntil.getTime() <= Date.now()) {
      throw new BadRequestException('Расчёт Wolt устарел. Рассчитайте заново');
    }
    if (quoted.status !== 'QUOTED') {
      throw new BadRequestException('Заказ Wolt уже обрабатывается или требует проверки');
    }

    const { config } = await this.config(tenantId);
    assertWoltQuoteWithinLimit(
      quoted.quotePriceAmount,
      quoted.quoteCurrency,
      order.total,
    );

    // Сначала снимаем заказ с наших курьеров, потом зовём Wolt: иначе
    // между вызовом и пометкой заказ успеют назначить нашему (двое за одним)
    const claim = await this.prisma.$transaction(async (tx) => {
      const claimed = await tx.woltDriveDelivery.updateMany({
        where: { id: quoted.id, status: 'QUOTED', woltOrderReferenceId: null },
        data: { status: 'REQUESTING', requestedBy: actorName },
      });
      if (claimed.count !== 1) return { count: 0, blocked: null as string | null };
      const blocked = await handTaskToWolt(tx, orderId);
      if (blocked) {
        await tx.woltDriveDelivery.update({
          where: { id: quoted.id },
          data: { status: 'QUOTED', requestedBy: null },
        });
      }
      return { count: 1, blocked };
    });
    if (claim.blocked) throw new BadRequestException(claim.blocked);
    if (claim.count !== 1) {
      const latest = await this.prisma.woltDriveDelivery.findUniqueOrThrow({
        where: { orderId },
      });
      return this.present(latest);
    }

    const address = order.address as Address;
    const promiseLocation = quoted.promiseDropoff as {
      coordinates?: { lat: number; lon: number };
    };
    const support = (order.tenant.settings as any)?.support ?? {};
    const customerSupport = {
      ...(text(support.url) ? { url: text(support.url) } : {}),
      ...(text(support.email) ? { email: text(support.email) } : {}),
      ...(text(support.phone) ? { phone_number: text(support.phone) } : {}),
    };
    const body = {
      pickup: { comment: woltPickupComment(order.number, quoted.bagCount, order.venue?.address) },
      dropoff: {
        location: {
          ...(promiseLocation.coordinates
            ? { coordinates: promiseLocation.coordinates }
            : {}),
        },
        comment: woltDropoffComment(address, order.comment),
        options: { is_no_contact: false },
      },
      recipient: {
        name: order.customer?.name?.trim() || 'Клиент',
        phone_number: order.customer!.phone,
      },
      parcels: [
        {
          count: 1,
          description: `Заказ №${order.number}`,
          identifier: order.id,
          price: { amount: tengeToMinor(order.total), currency: 'KZT' },
        },
      ],
      shipment_promise_id: quoted.shipmentPromiseId,
      ...(Object.keys(customerSupport).length ? { customer_support: customerSupport } : {}),
      merchant_order_reference_id: `${order.tenant.slug}:${order.id}`,
      order_number: String(order.number).slice(-5),
      ...(order.paymentMethod === 'CASH'
        ? {
            cash: {
              amount_to_collect: tengeToMinor(order.total),
              ...(order.changeFrom
                ? { amount_to_expect: tengeToMinor(order.changeFrom) }
                : {}),
            },
          }
        : {}),
      bag_count: quoted.bagCount,
      language: 'ru',
    };

    try {
      const created = await this.provider.forConfig(config).createDelivery(body);
      const delivery = await this.prisma.woltDriveDelivery.update({
        where: { id: quoted.id },
        data: {
          status: created.status || 'INFO_RECEIVED',
          woltOrderReferenceId: created.wolt_order_reference_id,
          trackingUrl: created.tracking?.url ?? null,
          quotePriceAmount: created.price?.amount ?? quoted.quotePriceAmount,
          quoteCurrency: created.price?.currency ?? quoted.quoteCurrency,
          calledAt: new Date(),
          errorCode: null,
          errorMessage: null,
        },
      });
      await this.notifyCalled(order, delivery, actorName);
      return this.present(delivery);
    } catch (error) {
      const apiError = error instanceof WoltDriveApiError ? error : null;
      this.logger.warn(
        `Wolt Drive отклонил вызов заказа №${order.number}: ` +
          `${apiError?.status ?? '—'} ${apiError?.code ?? 'UNKNOWN'} ` +
          `${error instanceof Error ? error.message : String(error)}`,
      );
      // Курьера Wolt нет (или неизвестно) — заказ возвращаем нашим. Если
      // Wolt всё же создал доставку, первое его событие снова снимет заказ
      // с наших курьеров, а при конфликте придёт тревога (receiveWebhook).
      await this.prisma.$transaction((tx) => releaseTaskFromWolt(tx, orderId));
      await this.prisma.woltDriveDelivery.update({
        where: { id: quoted.id },
        data: {
          status: woltRejectedForSure(error) ? 'FAILED' : 'ERROR',
          errorCode: apiError?.code ?? 'UNKNOWN',
          errorMessage: error instanceof Error ? error.message.slice(0, 500) : 'Неизвестная ошибка',
        },
      });
      this.rethrow(error);
    }
  }

  async cancel(tenantId: string, orderId: string, reason: string) {
    const delivery = await this.prisma.woltDriveDelivery.findFirst({
      where: { orderId, tenantId },
    });
    if (!delivery?.woltOrderReferenceId) {
      throw new BadRequestException('Курьер Wolt для этого заказа не вызван');
    }
    if (delivery.status === 'CANCELLED' || delivery.status === 'REJECTED') {
      return this.present(delivery);
    }
    const { config } = await this.config(tenantId);
    try {
      const result = await this.provider
        .forConfig(config)
        .cancelDelivery(delivery.woltOrderReferenceId, reason.trim());
      const updated = await this.prisma.woltDriveDelivery.update({
        where: { id: delivery.id },
        data: { status: result.status || 'REJECTED', errorCode: null, errorMessage: null },
      });
      await this.afterWoltGone(delivery.tenantId, orderId, 'Вызов Wolt отменён');
      return this.present(updated);
    } catch (error) {
      this.rethrow(error);
    }
  }

  async registerWebhook(tenantId: string, callbackUrl: string) {
    const { account, config } = await this.config(tenantId);
    if (!account.merchantId) {
      throw new BadRequestException('Для webhook нужен Merchant ID');
    }
    if (account.webhookId) {
      throw new BadRequestException(
        'Webhook уже зарегистрирован. Сначала проверьте существующую настройку Wolt',
      );
    }

    const clientSecret = randomBytes(32).toString('base64url');
    try {
      const created = await this.provider.forConfig(config).createWebhook(
        account.merchantId,
        {
          callback_config: {
            exponential_retry_backoff: { exponent_base: 5, max_retry_count: 3 },
          },
          callback_url: callbackUrl,
          client_secret: clientSecret,
          disabled: false,
        },
      );
      await this.prisma.woltDriveAccount.update({
        where: { tenantId },
        data: {
          webhookId: created.id,
          webhookSecret: clientSecret,
          webhookCallbackUrl: created.callback_url || callbackUrl,
        },
      });
      return this.publicSettings(tenantId);
    } catch (error) {
      this.rethrow(error);
    }
  }

  async receiveWebhook(token: string) {
    let unverified: WoltWebhookPayload;
    try {
      unverified = decodeUnverifiedWoltWebhookToken(token);
    } catch {
      throw new UnauthorizedException('Некорректный Wolt webhook');
    }

    const account = await this.webhookAccount(unverified);
    if (!account?.webhookSecret) {
      throw new UnauthorizedException('Wolt webhook не настроен');
    }

    let payload: WoltWebhookPayload;
    try {
      payload = verifyWoltWebhookToken(token, account.webhookSecret);
    } catch {
      throw new UnauthorizedException('Неверная подпись Wolt webhook');
    }
    if (payload.details.venue_id && payload.details.venue_id !== account.venueId) {
      throw new UnauthorizedException('Webhook относится к другой точке Wolt');
    }

    const dispatchedAt = new Date(payload.dispatched_at);
    if (Number.isNaN(dispatchedAt.getTime())) {
      throw new BadRequestException('Некорректное время Wolt webhook');
    }
    const woltReference = payload.details.wolt_order_reference_id || null;
    const merchantReference = payload.details.merchant_order_reference_id || null;
    const delivery = await this.webhookDelivery(
      account.tenantId,
      woltReference,
      merchantReference,
    );

    let finished = false;
    let conflict: string | null = null;
    try {
      await this.prisma.$transaction(async (tx) => {
        await tx.woltDriveWebhookEvent.create({
          data: {
            tenantId: account.tenantId,
            deliveryId: delivery?.id ?? null,
            eventId: woltEventKey(payload),
            type: payload.type,
            dispatchedAt,
            woltOrderReferenceId: woltReference,
            merchantOrderReferenceId: merchantReference,
            payload: payload as unknown as Prisma.InputJsonValue,
          },
        });
        if (!delivery) return;

        const nextStatus = nextWoltDeliveryStatus(delivery.status, payload.type);
        if (payload.type === 'order.picked_up') {
          await woltTookTask(tx, delivery.orderId, dispatchedAt);
        } else if (
          ['REQUESTING', 'ERROR', 'FAILED'].includes(delivery.status) &&
          !WOLT_FINAL_STATUSES.includes(nextStatus)
        ) {
          // Вызов вернул ошибку, а Wolt всё-таки взял заказ: снова снимаем
          // его с наших курьеров; если уже поздно — тревога владельцу.
          // Только при неясном исходе: дальше статус уже от Wolt, и
          // тревога не повторяется на каждом событии.
          conflict = await handTaskToWolt(tx, delivery.orderId);
        }
        finished =
          WOLT_FINAL_STATUSES.includes(nextStatus) && !WOLT_FINAL_STATUSES.includes(delivery.status);
        const timeline = woltTimelineUpdate(delivery, payload.type, dispatchedAt);
        const pickupEta = this.webhookDate(payload.details.pickup?.eta);
        const dropoffEtaMin = this.webhookDate(payload.details.dropoff?.eta?.min);
        const dropoffEtaMax = this.webhookDate(payload.details.dropoff?.eta?.max);
        const deliveredAt = this.webhookDate(payload.details.dropoff?.completed_at);
        await tx.woltDriveDelivery.update({
          where: { id: delivery.id },
          data: {
            status: nextStatus,
            ...timeline,
            // Ответ на вызов потерялся, а доставка у Wolt есть — запоминаем её
            ...(woltReference && !delivery.woltOrderReferenceId ? { woltOrderReferenceId: woltReference } : {}),
            ...(!delivery.calledAt ? { calledAt: dispatchedAt } : {}),
            ...(pickupEta ? { pickupEta } : {}),
            ...(dropoffEtaMin ? { dropoffEtaMin } : {}),
            ...(dropoffEtaMax ? { dropoffEtaMax } : {}),
            ...(deliveredAt ? { deliveredAt } : {}),
            ...(payload.details.courier?.vehicle_type
              ? { courierVehicleType: payload.details.courier.vehicle_type }
              : {}),
            ...(payload.details.pin_code
              ? { handshakePin: payload.details.pin_code }
              : {}),
            ...(payload.details.purchase_rejected_reason
              ? {
                  errorCode: payload.details.purchase_rejected_reason,
                  errorMessage: 'Wolt отклонил доставку',
                }
              : {}),
          },
        });
      });
      if (delivery) await this.afterWebhook(delivery.id, payload.type, finished, conflict);
      return { received: true, duplicate: false };
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        return { received: true, duplicate: true };
      }
      throw error;
    }
  }

  /**
   * Каждый вызов — в группу администраторов, тема «Отчёты и действия
   * кассиров» (Дом, 16.12.2026): Wolt — платный резерв, и владелец должен
   * видеть, как часто к нему прибегают. Сбой Телеграма вызов не ломает.
   */
  private async notifyCalled(
    order: WoltOrder,
    delivery: {
      quotePriceAmount: number;
      pickupEtaMinutes: number | null;
      dropoffEtaMinutes: number | null;
      promisePickup?: unknown;
    },
    actorName: string,
  ) {
    if (!this.telegram) return;
    try {
      const dayStart = new Date();
      dayStart.setHours(0, 0, 0, 0);
      const [wolt, deliveries] = await Promise.all([
        this.prisma.woltDriveDelivery.count({
          where: { tenantId: order.tenantId, calledAt: { gte: dayStart } },
        }),
        this.prisma.order.count({
          where: {
            tenantId: order.tenantId,
            type: 'DELIVERY',
            status: { not: 'CANCELLED' },
            createdAt: { gte: dayStart },
          },
        }),
      ]);
      await this.telegram.notify(
        order.tenantId,
        woltCalledMessage({
          orderNumber: order.number,
          orderTotal: order.total,
          actorName,
          priceMinor: delivery.quotePriceAmount,
          limitTenge: woltDeliveryPriceLimitTenge(order.total),
          pickupEtaMinutes: delivery.pickupEtaMinutes,
          dropoffEtaMinutes: delivery.dropoffEtaMinutes,
          pickupAddress: pickupAddressOf(delivery.promisePickup),
          today: { wolt, deliveries },
        }),
        'reports',
      );
    } catch (error) {
      this.logger.warn(`Сообщение о вызове Wolt не ушло: ${error instanceof Error ? error.message : error}`);
    }
  }

  /**
   * Клиенту — те же статусы, что при нашем курьере: «курьер забрал и едет»,
   * «доставлен» тихо (с кэшбэком). Название Wolt клиент нигде не видит.
   */
  private async afterWebhook(deliveryId: string, eventType: string, finished: boolean, conflict: string | null) {
    const d = await this.prisma.woltDriveDelivery.findUnique({
      where: { id: deliveryId },
      include: { order: { select: { number: true } } },
    });
    if (!d) return;
    if (eventType === 'order.picked_up') await this.moveOrder(d.orderId, d.tenantId, 'ON_WAY', true);
    if (d.status === 'DELIVERED' && finished) await this.moveOrder(d.orderId, d.tenantId, 'DELIVERED', false);
    if (conflict && this.telegram) {
      await this.telegram.notify(
        d.tenantId,
        `⚠️ <b>Wolt везёт №${d.order.number}, но</b> ${conflict.charAt(0).toLowerCase()}${conflict.slice(1)}. ` +
          'Проверьте, не поехали ли за заказом двое.',
        'alerts',
      );
    }
    if (finished) {
      if (['REJECTED', 'CANCELLED'].includes(d.status) && !d.pickedUpAt) {
        await this.afterWoltGone(d.tenantId, d.orderId, 'Wolt отменил доставку');
      }
      await this.notifyFinished(d.id);
    }
  }

  /** Wolt не повезёт: заказ снова у наших курьеров, касса и раздача узнают. */
  private async afterWoltGone(tenantId: string, orderId: string, why: string) {
    const released = await this.prisma.$transaction((tx) => releaseTaskFromWolt(tx, orderId));
    if (!released || !this.telegram) return;
    const order = await this.prisma.order.findUnique({ where: { id: orderId }, select: { number: true } });
    await this.telegram.notifyCashier(
      tenantId,
      `↩️ ${why} · №${order?.number ?? '—'}: заказ снова в очереди наших курьеров.`,
      undefined,
      { topic: 'orders' },
    );
  }

  private async moveOrder(orderId: string, tenantId: string, next: 'ON_WAY' | 'DELIVERED', notify: boolean) {
    if (!this.orders) return;
    try {
      const order = await this.prisma.order.findUnique({ where: { id: orderId }, select: { status: true } });
      if (!order || order.status === 'CANCELLED' || order.status === 'DELIVERED' || order.status === next) return;
      if (order.status === 'NEW') await this.orders.setStatus(orderId, 'ACCEPTED', tenantId, { notify: false });
      await this.orders.setStatus(orderId, next, tenantId, { notify });
    } catch (error) {
      this.logger.warn(`Статус заказа после события Wolt не сменился: ${error instanceof Error ? error.message : error}`);
    }
  }

  /** Итог доставки Wolt с фактическим временем этапов — туда же. */
  private async notifyFinished(deliveryId: string) {
    if (!this.telegram) return;
    try {
      const d = await this.prisma.woltDriveDelivery.findUnique({
        where: { id: deliveryId },
        include: { order: { select: { number: true, createdAt: true } } },
      });
      if (!d) return;
      await this.telegram.notify(
        d.tenantId,
        woltFinishedMessage({
          orderNumber: d.order.number,
          status: d.status,
          orderCreatedAt: d.order.createdAt,
          timeline: d,
          pickupEtaMinutes: d.pickupEtaMinutes,
          dropoffEtaMinutes: d.dropoffEtaMinutes,
        }),
        'reports',
      );
    } catch (error) {
      this.logger.warn(`Итог доставки Wolt не ушёл: ${error instanceof Error ? error.message : error}`);
    }
  }

  private async order(tenantId: string, orderId: string) {
    const order = await this.prisma.order.findFirst({
      where: { id: orderId, tenantId },
      include: { customer: true, tenant: true, venue: true },
    });
    if (!order) throw new NotFoundException('Заказ не найден');
    return order;
  }

  private assertOrderCanUseWolt(order: WoltOrder) {
    if (order.type !== 'DELIVERY') {
      throw new BadRequestException('Wolt Drive доступен только для доставки');
    }
    if (['CANCELLED', 'DELIVERED'].includes(order.status)) {
      throw new BadRequestException('Заказ уже закрыт');
    }
    if (!order.customer?.phone || !order.address) {
      throw new BadRequestException('В заказе нет телефона или адреса клиента');
    }
    if (order.paymentMethod === 'CARD_ON_DELIVERY') {
      throw new BadRequestException(
        'Для оплаты картой при получении нужен терминал заведения; у курьера Wolt его нет. Выберите собственного курьера',
      );
    }
    if (order.paymentMethod === 'KASPI_ONLINE' && !['PAID', 'PARTIALLY_REFUNDED'].includes(order.paymentStatus)) {
      throw new BadRequestException('Онлайн-оплата ещё не подтверждена');
    }
  }

  private async config(tenantId: string): Promise<{
    account: {
      mode: string;
      merchantKey: string;
      merchantId: string | null;
      venueId: string;
      city: string;
      postCode: string | null;
      webhookId: string | null;
      webhookSecret: string | null;
    };
    config: WoltDriveConfig;
  }> {
    const account = await this.prisma.woltDriveAccount.findUnique({ where: { tenantId } });
    if (
      !account ||
      !['test', 'production'].includes(account.mode) ||
      !account.merchantKey ||
      !account.venueId ||
      !account.city
    ) {
      throw new ServiceUnavailableException(
        'Wolt Drive ещё не настроен: нужны Merchant Key, Venue ID и город',
      );
    }
    const mode = account.mode as WoltDriveMode;
    return {
      account,
      config: {
        mode,
        merchantKey: account.merchantKey,
        venueId: account.venueId,
        baseUrl: woltBaseUrl(mode),
        timeoutMs: Math.min(60_000, Math.max(1_000, Number(process.env.WOLT_DRIVE_TIMEOUT_MS) || 15_000)),
      },
    };
  }

  private present(delivery: {
    id: string;
    status: string;
    promiseValidUntil: Date;
    quotePriceAmount: number;
    quoteCurrency: string;
    quoteIsBinding: boolean;
    pickupEtaMinutes: number | null;
    dropoffEtaMinutes: number | null;
    preparationTimeMinutes: number;
    bagCount: number;
    woltOrderReferenceId: string | null;
    trackingUrl: string | null;
    pickupEta: Date | null;
    dropoffEtaMin: Date | null;
    dropoffEtaMax: Date | null;
    deliveredAt: Date | null;
    courierVehicleType: string | null;
    handshakePin: string | null;
    requestedBy: string | null;
    errorCode: string | null;
    errorMessage: string | null;
    updatedAt: Date;
    promisePickup?: unknown;
  }, venueAddress?: string | null) {
    const pickupAddress = pickupAddressOf(delivery.promisePickup);
    return {
      ...delivery,
      pickupAddress,
      // Wolt поедет не к нам (19.12.2026: в настройках точки у Wolt стоял
      // домашний адрес) — кассе предупреждение, вызов только с подтверждением
      pickupWrong: pickupLooksWrong(pickupAddress, venueAddress),
      promiseValidUntil: delivery.promiseValidUntil.toISOString(),
      pickupEta: delivery.pickupEta?.toISOString() ?? null,
      dropoffEtaMin: delivery.dropoffEtaMin?.toISOString() ?? null,
      dropoffEtaMax: delivery.dropoffEtaMax?.toISOString() ?? null,
      deliveredAt: delivery.deliveredAt?.toISOString() ?? null,
      updatedAt: delivery.updatedAt.toISOString(),
    };
  }

  private async webhookAccount(payload: WoltWebhookPayload) {
    if (payload.details.venue_id) {
      const matches = await this.prisma.woltDriveAccount.findMany({
        where: { venueId: payload.details.venue_id, webhookSecret: { not: null } },
        take: 2,
      });
      return matches.length === 1 ? matches[0] : null;
    }
    const reference = payload.details.merchant_order_reference_id;
    const tenantSlug = reference?.split(':', 1)[0];
    if (!tenantSlug) return null;
    const tenant = await this.prisma.tenant.findUnique({
      where: { slug: tenantSlug },
      include: { woltDriveAccount: true },
    });
    return tenant?.woltDriveAccount ?? null;
  }

  private async webhookDelivery(
    tenantId: string,
    woltReference: string | null,
    merchantReference: string | null,
  ) {
    if (woltReference) {
      const delivery = await this.prisma.woltDriveDelivery.findFirst({
        where: { tenantId, woltOrderReferenceId: woltReference },
      });
      if (delivery) return delivery;
    }
    const orderId = merchantReference?.split(':').slice(1).join(':');
    if (!orderId) return null;
    return this.prisma.woltDriveDelivery.findFirst({
      where: { tenantId, orderId },
    });
  }

  private webhookDate(value: string | null | undefined) {
    if (!value) return null;
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date;
  }

  private rethrow(error: unknown): never {
    if (error instanceof WoltDriveApiError) {
      const message = error.code ? `${error.message} (${error.code})` : error.message;
      if (error.status >= 400 && error.status < 500 && error.status !== 429) {
        throw new BadRequestException(`Wolt Drive: ${message}`);
      }
      throw new ServiceUnavailableException(`Wolt Drive: ${message}`);
    }
    throw new ServiceUnavailableException('Wolt Drive временно недоступен');
  }
}

/** Адрес забора из расчёта Wolt — его видит кассир до вызова */
export function pickupAddressOf(location: unknown): string | null {
  const address = (location as { formatted_address?: unknown } | null)?.formatted_address;
  return typeof address === 'string' && address.trim() ? address.trim() : null;
}

/**
 * Комментарий курьеру Wolt у точки (Дом, 19.12.2026): адрес и этаж ТРЦ,
 * чтобы курьер не ехал по адресу из регистрации в Wolt.
 */
export function woltPickupComment(number: number, bags: number, venueAddress?: string | null): string {
  const where = venueAddress?.trim();
  return `Заказ №${number}, пакетов: ${bags}` + (where ? `. Забрать: ${where}` : '');
}

/**
 * Адрес забора у Wolt не похож на адрес точки: нет улицы или номера дома
 * точки. Нет одного из адресов — не судим.
 */
export function pickupLooksWrong(pickup: string | null | undefined, venueAddress: string | null | undefined): boolean {
  if (!pickup || !venueAddress) return false;
  const norm = (v: string) => v.toLowerCase().replaceAll('ё', 'е');
  const p = norm(pickup);
  // «Экибастуз, Ауэзова 47б, ТРЦ…» → улица «ауэзова», дом «47»
  const m = norm(venueAddress).match(/([a-zа-яәіңғүұқөһ-]{4,})\s*,?\s*(?:д\.?\s*)?(\d+)/i);
  if (!m) return false;
  const [, street, house] = m;
  const stem = street.slice(0, Math.max(4, street.length - 2));
  return !p.includes(stem) || !new RegExp(`(^|\\D)${house}(\\D|$)`).test(p);
}
