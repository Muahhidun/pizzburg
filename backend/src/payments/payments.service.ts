import {
  BadRequestException,
  Inject,
  ServiceUnavailableException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from "@nestjs/common";
import { randomInt, randomUUID } from "node:crypto";
import {
  Prisma,
  PaymentAttemptStatus,
  PaymentChannel,
  PaymentRefundStatus,
} from "@prisma/client";
import { AvailabilityService } from "../availability/availability.service";
import { PrismaService } from "../prisma/prisma.service";
import { NotificationsService } from "../notifications/notifications.service";
import { TelegramService } from "../telegram/telegram.service";
import {
  KASPI_PAYMENT_PROVIDER,
  PaymentProvider,
  PaymentProviderUnavailableError,
  ProviderPaymentState,
} from "./payment-provider";
import { KaspiApiError } from "./kaspi.provider";

/** Тот же технический буфер, что у отправки обычного заказа в Poster. */
export const PAYMENT_DISPATCH_BUFFER_MS = 10_000;

/** После этого автоматические попытки останавливаются, но запись не теряется. */
export const MAX_AUTOMATIC_REFUND_ATTEMPTS = 8;
/// Срок, в течение которого Kaspi принимает возврат (ответ Kaspi 13.11.2026).
export const KASPI_REFUND_MAX_AGE_DAYS = 365;
/// Сколько дней назад смотрим при ежедневной сверке. Возврат через Kaspi Pay
/// обычно делают в тот же день или после жалобы — полтора месяца с запасом.
export const RECONCILE_LOOKBACK_DAYS = 45;
/// Кто сделал возврат мимо нашей админки — его находит сверка.
export const KASPI_PAY_ACTOR = "KASPI_PAY";

export interface ReconcileFinding {
  tenantId: string;
  orderNumber: number;
  /// EXTERNAL — вернули в Kaspi Pay; MISMATCH — у нас возвратов больше,
  /// чем видит Kaspi, данные не трогаем, нужен человек.
  kind: "EXTERNAL" | "MISMATCH";
  amount: number;
}

export interface ReconcileResult {
  checked: number;
  failed: number;
  findings: ReconcileFinding[];
}

/**
 * Решение по одной покупке: сравниваем остаток у Kaspi с нашим.
 * Вынесено отдельно ради тестов — ошибка тут означала бы ложные возвраты.
 */
export function reconcileDecision(input: {
  paid: number;
  refundedByUs: number;
  availableAtKaspi: number;
}): { kind: "OK" } | { kind: "EXTERNAL" | "MISMATCH"; amount: number } {
  // Kaspi отдаёт Double; тенге у нас целые, копейки не принимаем.
  const available = Math.round(input.availableAtKaspi);
  const expected = input.paid - input.refundedByUs;
  if (available === expected) return { kind: "OK" };
  if (available < expected) {
    return { kind: "EXTERNAL", amount: expected - available };
  }
  return { kind: "MISMATCH", amount: available - expected };
}

/**
 * Экспоненциальная пауза: 1, 2, 4… минут, максимум час.
 * Экспортирована для теста — ошибка в формуле означала бы лавину в Kaspi.
 */
export function refundRetryDelayMs(attemptCount: number) {
  const exponent = Math.max(0, Math.min(attemptCount - 1, 6));
  return Math.min(60, 2 ** exponent) * 60_000;
}

/** Идентификатор покупки для Kaspi: 16 цифр, уникален и без данных заказа */
export function kaspiExternalId(now = Date.now()) {
  return `${now}${randomInt(100, 1000)}`;
}

type RefundActor = "CUSTOMER" | "ADMIN" | "SYSTEM";

@Injectable()
export class PaymentsService {
  private readonly logger = new Logger(PaymentsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly availability: AvailabilityService,
    @Inject(KASPI_PAYMENT_PROVIDER)
    private readonly provider: PaymentProvider,
    // Необязательные: в юнит-тестах сервис собирают без каналов связи.
    @Optional() private readonly notifications?: NotificationsService,
    @Optional() private readonly telegram?: TelegramService,
  ) {}

  /**
   * Создаёт попытку оплаты и вызывает провайдер.
   *
   * Публичного маршрута пока нет: Kaspi всё ещё скрыт в приложении. Метод
   * уже готов для будущего контроллера и полностью изолирован provider-ом.
   */
  async createKaspiPayment(orderId: string, channel: PaymentChannel) {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      select: {
        id: true,
        tenantId: true,
        number: true,
        total: true,
        paymentMethod: true,
        paymentStatus: true,
      },
    });
    if (!order) throw new NotFoundException("Заказ не найден");
    if (order.paymentMethod !== "KASPI_ONLINE") {
      throw new BadRequestException("Для заказа не выбрана оплата Kaspi");
    }
    if (order.paymentStatus === "PAID") {
      throw new BadRequestException("Заказ уже оплачен");
    }

    const active = await this.prisma.paymentAttempt.findFirst({
      where: {
        orderId,
        status: { in: ["CREATED", "QR_TOKEN_CREATED", "WAIT"] },
      },
      orderBy: { createdAt: "desc" },
    });
    if (active) return this.paymentSummary(active.id);

    // Только цифры и коротко, как в примерах Kaspi: боевой сервер ответил
    // -999 на длинный идентификатор с буквами и двоеточием (16.11.2026).
    const externalId = kaspiExternalId();
    const attempt = await this.prisma.paymentAttempt.create({
      data: {
        tenantId: order.tenantId,
        orderId: order.id,
        provider: "KASPI",
        channel,
        amount: order.total,
        externalId,
      },
    });
    await this.event(attempt.id, "PAYMENT_CREATED");

    const requestId = randomUUID();
    try {
      const created = await this.provider.createPayment({
        amount: order.total,
        externalId,
        channel,
        requestId,
      });
      await this.prisma.paymentAttempt.update({
        where: { id: attempt.id },
        data: {
          status: "QR_TOKEN_CREATED",
          providerPaymentId: created.providerPaymentId,
          expiresAt: created.expiresAt,
          paymentMethods: created.paymentMethods,
          paymentLink: created.paymentLink ?? null,
          qrToken: created.qrToken ?? null,
          statusPollingIntervalSec: created.statusPollingIntervalSec,
          activationTimeoutSec: created.activationTimeoutSec,
          confirmationTimeoutSec: created.confirmationTimeoutSec,
          lastStatusAt: new Date(),
        },
      });
      await this.event(attempt.id, "PROVIDER_PAYMENT_CREATED", {
        requestId,
        providerStatus: created.status,
      });
      return this.paymentSummary(attempt.id);
    } catch (error) {
      const message = this.errorMessage(error);
      const code = error instanceof KaspiApiError ? error.code : undefined;
      this.logger.warn(
        `Заказ №${order.number}: Kaspi не создал оплату, код ${code ?? "—"}: ${message}`,
      );
      await this.prisma.paymentAttempt.update({
        where: { id: attempt.id },
        data: {
          status: "ERROR",
          errorCode: code ?? null,
          errorMessage: message,
          lastStatusAt: new Date(),
        },
      });
      await this.event(attempt.id, "PROVIDER_CREATE_FAILED", {
        requestId,
        providerStatus: "ERROR",
        metadata: { message, code },
      });
      // Клиенту — понятный текст вместо «Internal server error».
      if (error instanceof KaspiApiError) {
        throw new ServiceUnavailableException(
          "Kaspi сейчас не создал оплату. Деньги не списаны — попробуйте ещё раз",
        );
      }
      throw error;
    }
  }

  async syncPayment(attemptId: string) {
    const attempt = await this.prisma.paymentAttempt.findUnique({
      where: { id: attemptId },
    });
    if (!attempt) throw new NotFoundException("Попытка оплаты не найдена");
    if (!attempt.providerPaymentId) {
      throw new BadRequestException("Kaspi ещё не вернул идентификатор оплаты");
    }
    if (["PROCESSED", "ERROR", "EXPIRED"].includes(attempt.status)) {
      return this.paymentSummary(attempt.id);
    }

    const requestId = randomUUID();
    const state = await this.provider.getPaymentStatus(
      attempt.providerPaymentId,
      requestId,
    );
    await this.applyProviderState(attempt.id, state, requestId);
    return this.paymentSummary(attempt.id);
  }

  /** Последняя активная попытка конкретного заказа для мобильного клиента. */
  async syncOrderPayment(orderId: string) {
    const attempt = await this.prisma.paymentAttempt.findFirst({
      where: { orderId },
      orderBy: { createdAt: "desc" },
      select: { id: true },
    });
    if (!attempt) throw new NotFoundException("Оплата для заказа не найдена");
    return this.syncPayment(attempt.id);
  }

  /**
   * Вызывается при любой отмене заказа. Для наличных/карты это быстрый
   * no-op; для подтверждённого Kaspi создаёт возврат оставшейся суммы.
   */
  async refundCancelledOrder(orderId: string) {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      select: {
        id: true,
        tenantId: true,
        paymentMethod: true,
        paymentStatus: true,
        cancelledBy: true,
        cancelReason: true,
      },
    });
    if (!order || order.paymentMethod !== "KASPI_ONLINE") return null;
    if (
      order.paymentStatus === "PENDING" ||
      order.paymentStatus === "REFUNDED"
    ) {
      return null;
    }
    return this.requestRefund({
      orderId,
      tenantId: order.tenantId,
      requestedBy:
        order.cancelledBy === "CUSTOMER"
          ? "CUSTOMER"
          : order.cancelledBy === "ADMIN"
            ? "ADMIN"
            : "SYSTEM",
      reason: order.cancelReason ?? "Отмена заказа",
      idempotencyKey: `order-cancel:${order.id}`,
      // Клиент не должен ждать сетевой таймаут Kaspi, чтобы увидеть саму
      // отмену. PENDING уже сохранён, вызов стартует сразу и подхватится
      // кроном после рестарта.
      processImmediately: false,
    });
  }

  async requestRefund(input: {
    orderId: string;
    tenantId: string;
    requestedBy: RefundActor;
    reason?: string;
    amount?: number;
    idempotencyKey: string;
    processImmediately?: boolean;
  }) {
    const reservation = await this.reserveRefund(input);
    if (!reservation.created) {
      // Процесс мог упасть между записью PENDING и сетевым вызовом.
      // Повтор того же HTTP-запроса безопасно продолжает ровно эту запись.
      if (reservation.refund.status !== "PENDING") return reservation.refund;
      return this.processOrQueue(
        reservation.refund,
        input.processImmediately !== false,
      );
    }
    await this.event(reservation.paymentAttemptId, "REFUND_REQUESTED", {
      refundId: reservation.refund.id,
      metadata: {
        amount: reservation.refund.amount,
        requestedBy: input.requestedBy,
      },
    });
    return this.processOrQueue(
      reservation.refund,
      input.processImmediately !== false,
    );
  }

  /** Повтор из админки после исчерпания автоматических попыток. */
  async retryRefund(refundId: string, tenantId: string) {
    const refund = await this.prisma.paymentRefund.findFirst({
      where: { id: refundId, tenantId },
    });
    if (!refund) throw new NotFoundException("Возврат не найден");
    if (refund.status === "SUCCEEDED") return refund;
    if (refund.status !== "FAILED") {
      throw new BadRequestException(
        "Ручной повтор доступен только после остановки автоматических попыток",
      );
    }
    await this.prisma.paymentRefund.update({
      where: { id: refund.id },
      data: { status: "PENDING", nextRetryAt: null, lastError: null },
    });
    return this.processRefund(refund.id);
  }

  async processRefund(refundId: string) {
    const refund = await this.prisma.paymentRefund.findUnique({
      where: { id: refundId },
      include: { paymentAttempt: true },
    });
    if (!refund) throw new NotFoundException("Возврат не найден");
    if (refund.status === "SUCCEEDED") return refund;
    if (refund.status === "PROCESSING") return refund;

    if (!refund.paymentAttempt.providerPaymentId) {
      const failed = await this.prisma.paymentRefund.update({
        where: { id: refund.id },
        data: {
          status: "FAILED",
          lastError: "У оплаты отсутствует идентификатор Kaspi",
          nextRetryAt: null,
        },
      });
      await this.refreshOrderRefundStatus(refund.orderId);
      return failed;
    }

    // Атомарно забираем операцию себе. На Railway может одновременно
    // работать несколько контейнеров; простой find+update отправил бы два
    // возврата. У Kaspi refund-метод не принимает ExternalId, поэтому
    // внутренняя блокировка обязательна.
    const claimed = await this.prisma.paymentRefund.updateMany({
      where: {
        id: refund.id,
        status: { in: ["PENDING", "RETRY_PENDING"] },
      },
      data: {
        status: "PROCESSING",
        attemptCount: { increment: 1 },
        nextRetryAt: null,
        lastError: null,
      },
    });
    if (claimed.count === 0) {
      return this.prisma.paymentRefund.findUniqueOrThrow({
        where: { id: refund.id },
      });
    }
    const processing = await this.prisma.paymentRefund.findUniqueOrThrow({
      where: { id: refund.id },
      include: { paymentAttempt: true },
    });
    const attemptCount = processing.attemptCount;
    await this.refreshOrderRefundStatus(processing.orderId);

    const requestId = randomUUID();
    try {
      const result = await this.provider.refundPayment({
        providerPaymentId: processing.paymentAttempt.providerPaymentId!,
        amount: processing.amount,
        requestId,
      });
      const succeeded = await this.prisma.paymentRefund.update({
        where: { id: processing.id },
        data: {
          status: "SUCCEEDED",
          providerRefundId: result.providerRefundId,
          completedAt: new Date(),
          nextRetryAt: null,
          lastError: null,
        },
      });
      await this.event(processing.paymentAttemptId, "REFUND_SUCCEEDED", {
        refundId: processing.id,
        requestId,
        metadata: { amount: processing.amount },
      });
      await this.refreshOrderRefundStatus(processing.orderId);
      await this.announceRefund(
        processing.orderId,
        processing.amount,
        "SUCCEEDED",
        undefined,
        processing.requestedBy,
        processing.idempotencyKey,
      );
      return succeeded;
    } catch (error) {
      const message = this.errorMessage(error);
      const retryable = !(error instanceof KaspiApiError) || error.retryable;
      const automaticRetriesExhausted =
        !retryable || attemptCount >= MAX_AUTOMATIC_REFUND_ATTEMPTS;
      const failed = await this.prisma.paymentRefund.update({
        where: { id: processing.id },
        data: {
          status: automaticRetriesExhausted ? "FAILED" : "RETRY_PENDING",
          lastError: message,
          nextRetryAt: automaticRetriesExhausted
            ? null
            : new Date(Date.now() + refundRetryDelayMs(attemptCount)),
        },
      });
      await this.event(processing.paymentAttemptId, "REFUND_FAILED", {
        refundId: processing.id,
        requestId,
        metadata: {
          attemptCount,
          willRetry: !automaticRetriesExhausted,
          errorCode: error instanceof KaspiApiError ? error.code : undefined,
        },
      });
      await this.refreshOrderRefundStatus(processing.orderId);
      this.logger.warn(
        `Возврат ${processing.id} не выполнен, попытка ${attemptCount}: ${message}`,
      );
      // Сообщаем не на каждую попытку, а на первую и на остановку повторов:
      // восемь сообщений подряд про один возврат в группе только мешают.
      if (automaticRetriesExhausted) {
        await this.announceRefund(processing.orderId, processing.amount, "STOPPED", message);
      } else if (attemptCount === 1) {
        await this.announceRefund(processing.orderId, processing.amount, "RETRYING", message);
      }
      return failed;
    }
  }

  /**
   * Сообщает о судьбе возврата: клиенту — пушем, руководству — в Telegram.
   *
   * Kaspi зачисляет возврат моментально после успешного payment/return,
   * поэтому «деньги вернулись» шлём сразу по успеху. При сбое клиенту
   * говорим, что возврат оформлен (деньги не потеряны), а владельцу —
   * что нужно проследить: в админке постоянно никто не сидит.
   */
  private async announceRefund(
    orderId: string,
    amount: number,
    outcome: "SUCCEEDED" | "RETRYING" | "STOPPED",
    error?: string,
    requestedBy?: string,
    idempotencyKey?: string,
  ) {
    try {
      const order = await this.prisma.order.findUnique({
        where: { id: orderId },
        select: { number: true, tenantId: true },
      });
      if (!order) return;
      if (outcome === "SUCCEEDED") {
        await this.notifications?.sendOrderEvent(
          orderId,
          (lang) =>
            lang === "kk"
              ? {
                  title: `№${order.number} тапсырыс`,
                  body: `${amount} ₸ Kaspi.kz-ке қайтарылды. Қосымшадан тексеріңіз.`,
                }
              : {
                  title: `Заказ №${order.number}`,
                  body: `${amount} ₸ вернулись на Kaspi.kz. Можно проверить в приложении Kaspi.`,
                },
          { type: "order_refund", outcome },
        );
        // Руководству — о возвратах, которые сделали в админке. Отмена
        // клиентом в свою минуту ничего не стоила и попадёт в вечернюю
        // сводку. Возврат при отмене (его делает кассир в окне отмены)
        // видит и касса: она его и оформляла. Отдельный возврат делает
        // только владелец — касса о нём не знает и знать не должна.
        if (requestedBy === "ADMIN") {
          const text =
            `✅ Деньги вернули: ${amount} ₸ по заказу №${order.number} зачислены клиенту на Kaspi.`;
          await this.telegram?.notify(order.tenantId, text, 'money', { silent: true });
          if (idempotencyKey?.startsWith("order-cancel:")) {
            await this.telegram?.notifyCashier(order.tenantId, text, undefined, { topic: 'money' });
          }
        }
        return;
      }
      if (outcome === "RETRYING") {
        await this.notifications?.sendOrderEvent(
          orderId,
          (lang) =>
            lang === "kk"
              ? {
                  title: `№${order.number} тапсырыс`,
                  body: `${amount} ₸ қайтару рәсімделді, ақша Kaspi.kz-ке жақын арада түседі.`,
                }
              : {
                  title: `Заказ №${order.number}`,
                  body: `Возврат ${amount} ₸ оформлен, деньги придут на Kaspi.kz в ближайшее время.`,
                },
          { type: "order_refund", outcome },
        );
      }
      const text =
        outcome === "STOPPED"
          ? `❗️ Возврат по заказу №${order.number} на ${amount} ₸ не прошёл, автоматические повторы остановлены. Админка → Заказы → заказ №${order.number} → «Повторить». Ошибка: ${error ?? "—"}`
          : `⚠️ Возврат по заказу №${order.number} на ${amount} ₸ не прошёл с первого раза. Повторяем автоматически, напишем, если не получится. Ошибка: ${error ?? "—"}`;
      // Звук — только когда повторы кончились и нужен человек
      await this.telegram?.notify(order.tenantId, text, 'money', { silent: outcome !== "STOPPED" });
    } catch (e) {
      this.logger.warn(`Уведомление о возврате ${orderId} не отправлено: ${this.errorMessage(e)}`);
    }
  }

  async orderPayment(orderId: string, tenantId: string) {
    const order = await this.prisma.order.findFirst({
      where: { id: orderId, tenantId },
      select: {
        id: true,
        number: true,
        paymentMethod: true,
        paymentStatus: true,
        paidAt: true,
        cancelUntil: true,
        paymentAttempts: {
          orderBy: { createdAt: "desc" },
          include: {
            refunds: { orderBy: { createdAt: "desc" } },
            events: { orderBy: { createdAt: "desc" }, take: 30 },
          },
        },
      },
    });
    if (!order) throw new NotFoundException("Заказ не найден");
    return order;
  }

  async retryDueRefunds(now = new Date()) {
    const due = await this.prisma.paymentRefund.findMany({
      where: {
        OR: [
          // PENDING остаётся после рестарта между записью и вызовом API.
          { status: "PENDING" },
          { status: "RETRY_PENDING", nextRetryAt: { lte: now } },
        ],
      },
      select: { id: true },
      take: 50,
      orderBy: { nextRetryAt: "asc" },
    });
    for (const refund of due) await this.processRefund(refund.id);
    return due.length;
  }

  private async applyProviderState(
    attemptId: string,
    state: ProviderPaymentState,
    requestId: string,
  ) {
    const status = state.status as PaymentAttemptStatus;
    // Телефон и серверный poller могут получить Processed одновременно.
    // Терминальный статус забирает только первый: иначе второй запрос
    // повторно сдвинул бы минуту отмены и срок отправки в Poster.
    const claimed = await this.prisma.paymentAttempt.updateMany({
      where: {
        id: attemptId,
        status: { in: ["CREATED", "QR_TOKEN_CREATED", "WAIT"] },
      },
      data: {
        status,
        providerTransactionId: state.transactionId,
        errorCode: state.errorCode,
        errorMessage: state.errorMessage,
        lastStatusAt: new Date(),
        ...(status === "PROCESSED" ? { processedAt: new Date() } : {}),
      },
    });
    if (claimed.count === 0) return;
    const attempt = await this.prisma.paymentAttempt.findUniqueOrThrow({
      where: { id: attemptId },
      include: {
        order: { include: { tenant: { select: { settings: true } } } },
      },
    });
    await this.event(attemptId, "PAYMENT_STATUS_CHANGED", {
      requestId,
      providerStatus: state.status,
    });

    if (status === "PROCESSED") {
      const now = new Date();
      const windowMinutes = this.availability.getState(
        attempt.order.tenant.settings,
        now,
      ).cancellation.customerWindowMinutes;
      const cancelUntil =
        windowMinutes > 0
          ? new Date(now.getTime() + windowMinutes * 60_000)
          : null;
      const cancelled = attempt.order.status === "CANCELLED";
      await this.prisma.order.update({
        where: { id: attempt.orderId },
        data: {
          paymentStatus: "PAID",
          paidAt: now,
          cancelUntil: cancelled ? null : cancelUntil,
          dispatchAfter: cancelled
            ? null
            : cancelUntil
              ? new Date(cancelUntil.getTime() + PAYMENT_DISPATCH_BUFFER_MS)
              : now,
        },
      });
      // Редкая гонка: клиент отменил ещё ожидающую оплату, а подтверждение
      // пришло следом. Заказ не оживает и не едет в Poster — деньги сразу
      // ставятся на возврат.
      if (cancelled) {
        await this.refundCancelledOrder(attempt.orderId);
        return;
      }
      // Kaspi после оплаты в приложение не возвращает, ссылки «назад» у
      // него нет. Пуш — короткий путь обратно: нажал и сразу на заказе.
      try {
        const number = attempt.order.number;
        await this.notifications?.sendOrderEvent(
          attempt.orderId,
          (lang) =>
            lang === "kk"
              ? {
                  title: `✅ №${number} тапсырыс төленді`,
                  body: "Тапсырыс күйін көру үшін басыңыз",
                }
              : {
                  title: `✅ Заказ №${number} оплачен`,
                  body: "Нажмите, чтобы посмотреть статус заказа",
                },
          { type: "order_paid" },
        );
      } catch (e) {
        this.logger.warn(`Пуш об оплате не отправлен: ${e}`);
      }
    }
  }

  /**
   * Ежедневная сверка с Kaspi.
   *
   * Kaspi позволяет вернуть деньги мимо нас — кассиром в Kaspi Pay или с
   * другого устройства точки. Тогда у нас заказ «оплачен», а деньги уже у
   * клиента. Раз в день спрашиваем у Kaspi остаток к возврату по свежим
   * покупкам; если он меньше нашего — записываем найденный возврат к заказу
   * (requestedBy KASPI_PAY) и сообщаем руководству.
   *
   * Покупки с возвратом «в работе» пропускаем: остаток у Kaspi в этот
   * момент законно расходится с нашим.
   */
  async reconcileKaspiPayments(
    now = new Date(),
    lookbackDays = RECONCILE_LOOKBACK_DAYS,
  ): Promise<ReconcileResult> {
    const result: ReconcileResult = { checked: 0, failed: 0, findings: [] };
    const getDetails = this.provider.getPaymentDetails?.bind(this.provider);
    if (!getDetails) return result;

    const since = new Date(now.getTime() - lookbackDays * 24 * 60 * 60 * 1000);
    const attempts = await this.prisma.paymentAttempt.findMany({
      where: {
        provider: "KASPI",
        status: "PROCESSED",
        providerPaymentId: { not: null },
        processedAt: { gte: since },
      },
      select: {
        id: true,
        tenantId: true,
        orderId: true,
        amount: true,
        providerPaymentId: true,
        order: { select: { number: true } },
        refunds: { select: { amount: true, status: true } },
      },
      orderBy: { processedAt: "asc" },
    });

    for (const attempt of attempts) {
      const inFlight = attempt.refunds.some((refund) =>
        ["PENDING", "PROCESSING", "RETRY_PENDING"].includes(refund.status),
      );
      if (inFlight) continue;
      const refundedByUs = attempt.refunds
        .filter((refund) => refund.status === "SUCCEEDED")
        .reduce((sum, refund) => sum + refund.amount, 0);

      let available: number;
      try {
        const details = await getDetails(
          attempt.providerPaymentId!,
          randomUUID(),
        );
        available = details.availableReturnAmount;
      } catch (error) {
        // Kaspi выключен — сверять нечего, это не ошибка.
        if (error instanceof PaymentProviderUnavailableError) return result;
        result.failed += 1;
        this.logger.warn(
          `Сверка Kaspi: заказ №${attempt.order.number} не проверен: ${this.errorMessage(error)}`,
        );
        continue;
      }
      result.checked += 1;

      const decision = reconcileDecision({
        paid: attempt.amount,
        refundedByUs,
        availableAtKaspi: available,
      });
      if (decision.kind === "OK") continue;

      if (decision.kind === "EXTERNAL") {
        const remaining = Math.round(available);
        // Остаток у Kaspi только убывает, поэтому ключ по нему не
        // повторится, а повторная сверка того же дня ничего не задвоит.
        const refund = await this.prisma.paymentRefund.upsert({
          where: {
            paymentAttemptId_idempotencyKey: {
              paymentAttemptId: attempt.id,
              idempotencyKey: `kaspi-pay:${remaining}`,
            },
          },
          update: {},
          create: {
            tenantId: attempt.tenantId,
            orderId: attempt.orderId,
            paymentAttemptId: attempt.id,
            amount: decision.amount,
            status: "SUCCEEDED",
            requestedBy: KASPI_PAY_ACTOR,
            reason: "Возврат сделан в Kaspi Pay, мимо админки (найден сверкой)",
            idempotencyKey: `kaspi-pay:${remaining}`,
            completedAt: now,
          },
        });
        await this.event(attempt.id, "REFUND_FOUND_BY_RECONCILE", {
          refundId: refund.id,
          metadata: { amount: decision.amount, availableAtKaspi: remaining },
        });
        await this.refreshOrderRefundStatus(attempt.orderId);
      } else {
        await this.event(attempt.id, "RECONCILE_MISMATCH", {
          metadata: {
            refundedByUs,
            availableAtKaspi: Math.round(available),
            paid: attempt.amount,
          },
        });
      }
      result.findings.push({
        tenantId: attempt.tenantId,
        orderNumber: attempt.order.number,
        kind: decision.kind,
        amount: decision.amount,
      });
    }
    return result;
  }

  private async refreshOrderRefundStatus(orderId: string) {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      select: {
        total: true,
        status: true,
        paymentRefunds: true,
        paymentAttempts: {
          where: { status: "PROCESSED" },
          orderBy: { processedAt: "desc" },
          take: 1,
          select: { amount: true },
        },
      },
    });
    if (!order) return;
    const paymentStatus = refundedPaymentStatus({
      captured: order.paymentAttempts?.[0]?.amount ?? order.total,
      orderTotal: order.total,
      cancelled: order.status === "CANCELLED",
      refunds: order.paymentRefunds,
    });
    await this.prisma.order.update({
      where: { id: orderId },
      data: { paymentStatus },
    });
  }

  /**
   * Проверка остатка и создание возврата идут в SERIALIZABLE-транзакции.
   * Иначе два разных клика с разными idempotencyKey одновременно увидят
   * один и тот же остаток и вместе вернут больше суммы заказа.
   */
  private async reserveRefund(input: {
    orderId: string;
    tenantId: string;
    requestedBy: RefundActor;
    reason?: string;
    amount?: number;
    idempotencyKey: string;
    processImmediately?: boolean;
  }) {
    for (
      let transactionAttempt = 1;
      transactionAttempt <= 3;
      transactionAttempt++
    ) {
      try {
        return await this.prisma.$transaction(
          async (tx) => {
            const order = await tx.order.findFirst({
              where: { id: input.orderId, tenantId: input.tenantId },
              include: {
                paymentAttempts: {
                  where: { status: "PROCESSED" },
                  orderBy: { processedAt: "desc" },
                  take: 1,
                },
                paymentRefunds: true,
              },
            });
            if (!order) throw new NotFoundException("Заказ не найден");
            if (
              order.paymentMethod !== "KASPI_ONLINE" ||
              order.paymentStatus === "PENDING"
            ) {
              throw new BadRequestException(
                "У заказа нет подтверждённой оплаты Kaspi",
              );
            }
            const payment = order.paymentAttempts[0];
            if (!payment) {
              throw new BadRequestException(
                "Не найдена подтверждённая операция Kaspi",
              );
            }
            // Ответ Kaspi 13.11.2026: возврат возможен по покупке не старше
            // 365 дней. Говорим это сразу, а не ловим непонятный код ошибки.
            const paidAt = payment.processedAt ?? order.paidAt;
            if (
              paidAt &&
              Date.now() - paidAt.getTime() >
                KASPI_REFUND_MAX_AGE_DAYS * 24 * 60 * 60_000
            ) {
              throw new BadRequestException(
                `Kaspi принимает возврат только по покупкам не старше ${KASPI_REFUND_MAX_AGE_DAYS} дней`,
              );
            }

            const existing = order.paymentRefunds.find(
              (refund) =>
                refund.paymentAttemptId === payment.id &&
                refund.idempotencyKey === input.idempotencyKey,
            );
            if (existing) {
              return {
                refund: existing,
                paymentAttemptId: payment.id,
                created: false as const,
              };
            }

            const reserved = order.paymentRefunds
              .filter((refund) =>
                // FAILED тоже резервирует сумму: сетевой таймаут мог
                // случиться после фактического возврата у Kaspi. Пока
                // оператор не сверил операцию, второй возврат опасен.
                [
                  "PENDING",
                  "PROCESSING",
                  "RETRY_PENDING",
                  "SUCCEEDED",
                  "FAILED",
                ].includes(refund.status),
              )
              .reduce((sum, refund) => sum + refund.amount, 0);
            // Потолок — то, что Kaspi действительно списал, а не нынешняя
            // сумма заказа. После нехватки позиции сумма заказа уменьшается,
            // и считать от неё значило навсегда запереть разницу у нас:
            // заказ №1418 (13.12.2026) оплачен на 10 977 ₸, после нехватки
            // стал 2 517 ₸, и полный возврат при отмене вернул только их.
            const available = Math.max(0, payment.amount - reserved);
            const amount = input.amount ?? available;
            if (!Number.isInteger(amount) || amount <= 0) {
              throw new BadRequestException(
                "Сумма возврата должна быть больше нуля",
              );
            }
            if (amount > available) {
              throw new BadRequestException(
                `Доступно к возврату не больше ${available} ₸`,
              );
            }

            const refund = await tx.paymentRefund.create({
              data: {
                tenantId: order.tenantId,
                orderId: order.id,
                paymentAttemptId: payment.id,
                amount,
                requestedBy: input.requestedBy,
                reason: input.reason?.slice(0, 300),
                idempotencyKey: input.idempotencyKey,
              },
            });
            return {
              refund,
              paymentAttemptId: payment.id,
              created: true as const,
            };
          },
          { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
        );
      } catch (error) {
        const retryable =
          error instanceof Prisma.PrismaClientKnownRequestError &&
          ["P2002", "P2034"].includes(error.code);
        if (!retryable || transactionAttempt === 3) throw error;
      }
    }
    throw new Error("Не удалось зарезервировать сумму возврата");
  }

  private processOrQueue<T extends { id: string }>(
    refund: T,
    immediate: boolean,
  ) {
    if (immediate) return this.processRefund(refund.id);
    void this.processRefund(refund.id).catch((error) =>
      this.logger.error(
        `Не удалось запустить возврат ${refund.id}; запись PENDING подхватит крон: ${String(error)}`,
      ),
    );
    return Promise.resolve(refund);
  }

  /// Ссылку и QR отдаём, только пока попытку ещё можно оплатить: после
  /// оплаты или истечения они клиенту не нужны и не должны всплывать.
  private async paymentSummary(attemptId: string) {
    const { paymentLink, qrToken, ...summary } =
      await this.prisma.paymentAttempt.findUniqueOrThrow({
      where: { id: attemptId },
      select: {
        id: true,
        orderId: true,
        channel: true,
        status: true,
        amount: true,
        currency: true,
        expiresAt: true,
        paymentMethods: true,
        statusPollingIntervalSec: true,
        activationTimeoutSec: true,
        confirmationTimeoutSec: true,
        processedAt: true,
        errorCode: true,
        errorMessage: true,
        paymentLink: true,
        qrToken: true,
      },
    });
    const payable = ["CREATED", "QR_TOKEN_CREATED", "WAIT"].includes(
      summary.status,
    );
    return {
      ...summary,
      paymentLink: payable ? (paymentLink ?? undefined) : undefined,
      qrToken: payable ? (qrToken ?? undefined) : undefined,
    };
  }

  private async event(
    paymentAttemptId: string,
    kind: string,
    input?: {
      refundId?: string;
      requestId?: string;
      providerStatus?: string;
      metadata?: Record<string, unknown>;
    },
  ) {
    await this.prisma.paymentEvent.create({
      data: {
        paymentAttemptId,
        kind,
        refundId: input?.refundId,
        requestId: input?.requestId,
        providerStatus: input?.providerStatus,
        metadata: (input?.metadata ?? {}) as Prisma.InputJsonValue,
      },
    });
  }

  private errorMessage(error: unknown) {
    return error instanceof Error
      ? error.message.slice(0, 500)
      : String(error).slice(0, 500);
  }
}

/**
 * Статус денег по заказу после возвратов.
 *
 * Считаем от списанной суммы, а не от нынешней суммы заказа: после
 * нехватки позиции заказ дешевеет, и «вернули сумму заказа» ещё не
 * значит «вернули всё».
 *
 * Живой заказ, у которого после возврата разницы остаток всё ещё
 * покрывает его сумму, остаётся оплаченным: иначе возврат за пропавший
 * ролл на минуту превращал заказ в «неоплаченный», и касса, курьер и
 * Wolt Drive переставали его принимать.
 */
export function refundedPaymentStatus(input: {
  captured: number;
  orderTotal: number;
  cancelled: boolean;
  refunds: { amount: number; status: string }[];
}) {
  const sum = (statuses: string[]) =>
    input.refunds
      .filter((refund) => statuses.includes(refund.status))
      .reduce((total, refund) => total + refund.amount, 0);
  const succeeded = sum(["SUCCEEDED"]);
  const reserved = sum(["PENDING", "PROCESSING", "RETRY_PENDING", "FAILED"]);
  const pending = input.refunds.some((refund) =>
    ["PENDING", "PROCESSING", "RETRY_PENDING"].includes(refund.status),
  );
  const failed = input.refunds.some((refund) => refund.status === "FAILED");
  if (succeeded >= input.captured) return "REFUNDED";
  if (
    !input.cancelled &&
    input.captured - succeeded - reserved >= input.orderTotal
  ) {
    return succeeded > 0 ? "PARTIALLY_REFUNDED" : "PAID";
  }
  return pending
    ? "REFUND_PENDING"
    : failed
      ? "REFUND_FAILED"
      : succeeded > 0
        ? "PARTIALLY_REFUNDED"
        : "PAID";
}
