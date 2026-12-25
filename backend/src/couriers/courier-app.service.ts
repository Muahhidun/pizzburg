import { BadRequestException, Injectable, Logger, NotFoundException, OnModuleInit } from '@nestjs/common';
import { DeliveryTaskKind, Prisma } from '@prisma/client';
import { Cron } from '@nestjs/schedule';
import { GeoService } from '../geo/geo.service';
import { PrismaService } from '../prisma/prisma.service';
import { esc, TelegramService } from '../telegram/telegram.service';
import { TelegramUpdatesService } from '../telegram/telegram-updates.service';
import { TgCallbackQuery, TgUpdate } from '../telegram/telegram.types';
import { CourierAlertsService, hm } from './courier-alerts.service';
import { AssignmentService, itemsLine, paymentLine } from './assignment.service';
import { CourierActorValue } from './courier-auth.guard';
import { CourierCashService, PaidBy } from './courier-cash.service';
import { CourierPhotoService } from './courier-photo.service';
import { CourierRegistrationService } from './courier-registration.service';
import { courierSettings, queueOrderBy } from './courier-settings';
import { CustomerNoticesService } from './customer-notices.service';
import { HousePointsService } from './house-points';
import { CourierScheduleService } from './courier-schedule.service';
import { CourierGuaranteeService } from './courier-guarantee';
import { verifyQrToken } from './dispatch-qr';
import { changeFloatOf, changeMarkId, completeDelivery } from './delivery-completion';
import { historyRows, shiftStats, SHIFT_EVENT_TYPES } from './courier-history';
import { shortName } from './names';
import { distanceKm } from './batching';
import { LIVE_EVENT, LIVE_LOOKBACK, LIVE_RESTART_STEPS, LIVE_STEPS, liveAll, liveCourier, livePilot, liveStatus } from './courier-live.service';
import { findVisit, handoffAt, TRACE, tracePoints, Visit } from './courier-trace';
import { externalOf, externalPaymentLine, orderOf, telNumber } from './task-order';

/**
 * Что курьер делает в Mini App (docs/COURIER_SYSTEM_SPEC.md §5–7):
 * «Я на месте» сканом QR → получает заказ → отмечает состав галочками и
 * «Поехали» сканом QR (только тогда видит адрес) → «Доставлен» или
 * «Не удалось».
 *
 * Этапы 1–3: клиент ничего не видит, Order.status не трогаем.
 */

type Address = {
  street?: string;
  house?: string;
  flat?: string;
  entrance?: string;
  floor?: string;
  comment?: string;
  lat?: number;
  lng?: number;
};

const ACTIVE_TASK = ['ASSIGNED', 'PICKED_UP'] as const;

@Injectable()
export class CourierAppService implements OnModuleInit {
  constructor(
    private readonly prisma: PrismaService,
    private readonly telegram: TelegramService,
    private readonly assignment: AssignmentService,
    private readonly registration: CourierRegistrationService,
    private readonly cash: CourierCashService,
    private readonly geo: GeoService,
    private readonly photos: CourierPhotoService,
    private readonly updates?: TelegramUpdatesService,
    private readonly alerts?: CourierAlertsService,
    private readonly notices?: CustomerNoticesService,
    private readonly schedule?: CourierScheduleService,
    private readonly housePoints?: HousePointsService,
    private readonly guarantee?: CourierGuaranteeService,
  ) {}

  private readonly logger = new Logger(CourierAppService.name);

  onModuleInit() {
    this.updates?.register((tenantId, update) => this.onTelegram(tenantId, update));
  }

  // ─── Ответ на «вы уже долго в пути» прямо из чата ──────────────

  async onTelegram(tenantId: string, update: TgUpdate): Promise<boolean> {
    const cb = update.callback_query;
    const m = cb?.data?.match(/^dv:(w|d|x|n):(.+)$/);
    if (!cb || !m) return false;
    await this.onReminderButton(tenantId, cb, m[1] as 'w' | 'd' | 'x' | 'n', m[2]);
    return true;
  }

  private async onReminderButton(tenantId: string, cb: TgCallbackQuery, kind: 'w' | 'd' | 'x' | 'n', taskId: string) {
    const answer = (text: string, alert = false) =>
      this.telegram.call(tenantId, 'answerCallbackQuery', {
        callback_query_id: cb.id,
        text,
        show_alert: alert,
      });
    const courier = await this.prisma.courier.findUnique({
      where: { tenantId_telegramUserId: { tenantId, telegramUserId: String(cb.from.id) } },
      include: { tenant: { select: { slug: true, settings: true } } },
    });
    if (!courier || courier.status !== 'ACTIVE') return answer('Нет доступа', true);
    const actor: CourierActorValue = {
      courier,
      tenantId,
      tenantSlug: courier.tenant.slug,
      tenantSettings: courier.tenant.settings,
    };
    const task = await this.prisma.deliveryTask.findFirst({
      where: { id: taskId, courierId: courier.id },
      include: { order: { select: { number: true } } },
    });
    if (!task) return answer('Заказ не найден', true);
    const n = orderOf(task).number;
    const now = new Date();
    const close = (line: string) =>
      cb.message
        ? this.telegram.call(tenantId, 'editMessageText', {
            chat_id: cb.message.chat.id,
            message_id: cb.message.message_id,
            text: `${cb.message.text ?? ''}\n\n${line}`,
          })
        : null;

    if (kind === 'n') {
      // «Заказ не отдан» под автоматическим «Доставлен» — админам разобраться
      if (task.status !== 'DELIVERED') return answer(`№${n} не закрыт — отметьте его в приложении`, true);
      if (task.flags.includes(TRACE_DISPUTED)) return answer('Уже передали администратору');
      await this.prisma.deliveryTask.update({ where: { id: task.id }, data: { flags: { push: TRACE_DISPUTED } } });
      await this.event(actor, task.id, TRACE_DISPUTED);
      await this.toAdmins(
        tenantId,
        `❗ <b>№${n}: курьер пишет, что заказ не отдан</b>\n` +
          `${esc(courier.fullName)}. Система закрыла заказ сама — по геопозиции курьер постоял у адреса и уехал. ` +
          'Свяжитесь с курьером и клиентом.',
      );
      await close(`❗ Вы сообщили: заказ не отдан (${hm(now)}). Администратор свяжется с вами.`);
      return answer('Передали администратору');
    }
    if (task.status !== 'PICKED_UP') {
      await close(task.status === 'DELIVERED' ? '✅ Уже отмечен доставленным' : 'Заказ уже закрыт');
      return answer(`№${n} уже не в пути`);
    }
    if (kind === 'w') {
      await this.stillOnWay(actor, task.id, now);
      await close(`🚗 Вы ответили: ещё везу (${hm(now)})`);
      return answer('Хорошо. Когда отдадите, нажмите «Уже отдал» или протяните «Заказ доставлен»');
    }
    if (kind === 'x') {
      await this.stillWaiting(actor, task.id);
      await close(`⏳ Вы ответили: ещё жду клиента (${hm(now)})`);
      return answer('Хорошо. Когда отдадите, протяните «Заказ доставлен»');
    }
    // «Уже отдал» из старых сообщений: из чата геолокацию не передать,
    // а «Доставлен» без неё не засчитывается (Дом, 07.12.2026)
    return answer(
      `Отметьте №${n} в приложении: нажмите «Открыть» и протяните «Заказ доставлен».`,
      true,
    );
  }

  // ─── Экран курьера ─────────────────────────────────────────────

  async me(actor: CourierActorValue) {
    const { courier } = actor;
    const shift = await this.openShift(courier.id);
    const cfg = courierSettings(actor.tenantSettings);

    let queuePosition: number | null = null;
    if (shift?.state === 'WAITING') {
      // Тот же порядок, что у раздачи заказов (queueOrderBy)
      const queue = await this.prisma.courierShift.findMany({
        where: { venueId: shift.venueId, endedAt: null, state: 'WAITING' },
        orderBy: queueOrderBy(cfg),
        select: { id: true },
      });
      queuePosition = queue.findIndex((q) => q.id === shift.id) + 1 || null;
    }

    const tasks = await this.prisma.deliveryTask.findMany({
      where: { courierId: courier.id, status: { in: [...ACTIVE_TASK] } },
      orderBy: [{ batchSeq: 'asc' }, { assignedAt: 'asc' }],
      include: {
        order: {
          select: {
            number: true,
            comment: true,
            changeFrom: true,
            total: true,
            address: true,
            customer: { select: { phone: true, name: true } },
            items: {
              select: {
                id: true,
                name: true,
                qty: true,
                modifiers: true,
                isGift: true,
                isUnavailable: true,
              },
              orderBy: { id: 'asc' },
            },
          },
        },
        venue: { select: { address: true } },
      },
    });

    // Вопросы в чате без ответа — те же кнопки на карточке заказа:
    // «где вы?» (перед тревогой или после неё) и «ещё ждёте клиента?»
    const pickedIds = tasks.filter((t) => t.status === 'PICKED_UP').map((t) => t.id);
    const prompts = pickedIds.length
      ? await this.prisma.deliveryTaskEvent.findMany({
          where: {
            taskId: { in: pickedIds },
            type: { in: ['ALERT_ON_WAY', 'ASK_WHERE', 'STILL_ON_WAY', 'ARRIVED', 'ASK_WAITING', 'STILL_WAITING'] },
          },
          select: { taskId: true, type: true, at: true },
        })
      : [];
    const lastOf = (taskId: string, types: string[]) =>
      prompts
        .filter((p) => p.taskId === taskId && types.includes(p.type))
        .reduce<Date | null>((acc, p) => (!acc || p.at > acc ? p.at : acc), null);
    const open = (taskId: string, asked: string[], answers: string[]) => {
      const q = lastOf(taskId, asked);
      const a = lastOf(taskId, answers);
      return !!q && (!a || a < q);
    };
    const arrivedAt = new Map(
      prompts.filter((p) => p.type === 'ARRIVED').map((p) => [p.taskId, p.at.toISOString()]),
    );
    const askOnWay = new Set(
      pickedIds.filter((id) => !arrivedAt.has(id) && open(id, ['ALERT_ON_WAY', 'ASK_WHERE'], ['STILL_ON_WAY', 'ARRIVED'])),
    );
    const askWaiting = new Set(pickedIds.filter((id) => open(id, ['ASK_WAITING'], ['STILL_WAITING'])));

    // Очередь у раздачи целиком: кто ждёт, кто в пути, кто на паузе.
    // Видно, что очередь честная, — главный вопрос курьеров к раздаче
    const venueShifts =
      shift && courier.status === 'ACTIVE'
        ? await this.prisma.courierShift.findMany({
            where: { venueId: shift.venueId, endedAt: null, state: { not: 'AWAY' } },
            select: {
              state: true,
              scheduled: true,
              queuedAt: true,
              pauseUntil: true,
              courier: { select: { id: true, fullName: true, selfieFileId: true } },
              tasks: {
                where: { status: 'PICKED_UP' },
                select: { pickedUpAt: true },
                orderBy: { pickedUpAt: 'asc' },
                take: 1,
              },
            },
          })
        : [];

    const since = startOfDay();
    const [today, todayTrips] = await Promise.all([
      this.prisma.courierPayoutLine.aggregate({
        where: { courierId: courier.id, createdAt: { gte: since } },
        _sum: { amount: true },
      }),
      // Доплата по гарантии — тоже строка начисления, но не доставка
      this.prisma.courierPayoutLine.count({
        where: { courierId: courier.id, createdAt: { gte: since }, type: { in: ['DELIVERY', 'EXTRA_TRIP'] } },
      }),
    ]);

    return {
      courier: {
        name: courier.fullName,
        status: courier.status,
        // Пауза — курьер сам (Дом, 13.12.2026); «Что нового» — что уже прочитал
        pausedUntil: courier.pausedUntil && courier.pausedUntil > new Date() ? courier.pausedUntil.toISOString() : null,
        newsSeen: courier.newsSeen,
      },
      cash: await this.cash.summary(courier.id),
      shift: shift
        ? {
            state: shift.state,
            startedAt: shift.startedAt.toISOString(),
            queuePosition,
            pauseUntil: shift.pauseUntil?.toISOString() ?? null,
            pausesLeft: Math.max(cfg.pauseMaxPerShift - shift.pausesUsed, 0),
          }
        : null,
      pauseMin: cfg.pauseMin,
      pickupTimeoutMin: cfg.pickupTimeoutMin,
      // Трансляция геопозиции — всем (liveAll) или курьерам из пробы
      live: liveCourier(actor.tenantSettings, courier.id)
        ? liveStatus(
            await this.prisma.deliveryTaskEvent.findMany({
              where: { courierId: courier.id, type: LIVE_EVENT },
              orderBy: { at: 'desc' },
              take: LIVE_LOOKBACK,
              select: { at: true, meta: true },
            }),
            new Date(),
          )
        : null,
      queue: buildQueue(venueShifts, courier.id, new Date(), cfg.queueScheduledFirst),
      tasks: await Promise.all(tasks.map(async (t) => {
        // Адрес и телефон — только после «Забрал»: до этого курьер видит
        // номер и состав, чтобы найти пакет. Во второй заказ связки —
        // только после первого: сначала везут более старый
        const first = nextInBatch(t, tasks);
        const picked = t.status === 'PICKED_UP' && !first;
        const o = orderOf(t);
        const ext = externalOf(t.external);
        const addr = picked ? await this.withCoords(actor.tenantSlug, o.address) : null;
        return {
          id: t.id,
          kind: t.kind,
          status: t.status,
          number: o.number,
          /// Спросить «Ещё везу / Уже отдал»: тревога «долго в пути» без ответа
          askOnWay: askOnWay.has(t.id),
          /// Спросить «Ещё жду / Уже отдал»: на месте давно, а «Доставлен» нет
          askWaiting: askWaiting.has(t.id),
          /// Заказ старого приложения или сайта, подтянутый из Poster
          external: o.external,
          items:
            t.kind === 'EXTRA_TRIP'
              ? `Довоз: ${t.extraReason ?? 'без причины'}`
              : itemsLine(o.items),
          // Галочки комплектации: по ним курьер сверяет пакет перед «Поехали».
          // Сдача из кассы — тоже галочкой: курьер пересчитал и подтвердил,
          // что она в пакете (27.11.2026)
          checklist:
            t.kind === 'EXTRA_TRIP'
              ? []
              : [...checklist(o.items), ...changeCheck(t.id, o.changeFrom, t.cashToCollect)],
          payment: ext ? externalPaymentLine(ext) : paymentLine({ ...t, changeFrom: o.changeFrom, total: o.total }),
          cash: t.cashToCollect,
          needsTerminal: t.needsTerminal,
          assignedAt: t.assignedAt?.toISOString() ?? null,
          pickedUpAt: t.pickedUpAt?.toISOString() ?? null,
          /// «Я на месте»: когда курьер отметился у дома клиента
          arrivedAt: arrivedAt.get(t.id) ?? null,
          extraReason: t.extraReason,
          batchId: t.batchId,
          batchSeq: t.batchSeq,
          afterNumber: first ? orderOf(first).number : null,
          ...(picked
            ? {
                address: addr ? formatAddress(addr) : null,
                addressComment: addr?.comment || null,
                mapUrl: addr ? mapUrl(addr, cityOf(t.venue.address)) : null,
                phone: o.phone ? telNumber(o.phone) : null,
                customerName: o.customerName,
                comment: o.comment || null,
              }
            : {}),
        };
      })),
      today: { deliveries: todayTrips, earned: today._sum.amount ?? 0 },
      // Гарантия за смену (Дом, 16.12.2026): только тем, кому включена
      guarantee: this.guarantee ? await this.guarantee.today(actor.tenantId, actor.tenantSettings, courier) : null,
      history: await this.history(courier.id),
    };
  }

  /**
   * Заказы с последнего закрытого расчёта (но не старше 36 часов): курьер
   * сверяет поездки и видит, сколько наличных должен кассе и за что.
   */
  private async history(courierId: string, now = new Date()) {
    const floor = new Date(now.getTime() - 36 * 3_600_000);
    const last = await this.prisma.courierSettlement.findFirst({
      where: { courierId, status: 'CONFIRMED', resolvedAt: { gt: floor } },
      orderBy: { resolvedAt: 'desc' },
      select: { resolvedAt: true },
    });
    const since = last?.resolvedAt ?? floor;
    const tasks = await this.prisma.deliveryTask.findMany({
      where: {
        courierId,
        kind: { in: ['DELIVERY', 'EXTRA_TRIP'] },
        OR: [
          { status: 'DELIVERED', deliveredAt: { gte: since } },
          { status: 'FAILED', updatedAt: { gte: since } },
        ],
      },
      orderBy: [{ deliveredAt: { sort: 'desc', nulls: 'last' } }, { updatedAt: 'desc' }],
      take: 60,
      select: {
        id: true,
        kind: true,
        status: true,
        deliveredAt: true,
        updatedAt: true,
        assignedAt: true,
        pickedUpAt: true,
        batchId: true,
        batchSeq: true,
        extraReason: true,
        external: true,
        order: {
          select: {
            number: true,
            total: true,
            paymentMethod: true,
            address: true,
            items: {
              select: { id: true, name: true, qty: true, modifiers: true, isGift: true, isUnavailable: true },
              orderBy: { id: 'asc' },
            },
          },
        },
      },
    });
    const [events, entries, handed, onHand] = await Promise.all([
      this.prisma.deliveryTaskEvent.findMany({
        where: { courierId, type: { in: [...SHIFT_EVENT_TYPES] }, at: { gte: since } },
        orderBy: { at: 'asc' },
        take: 300,
        select: { type: true, at: true },
      }),
      tasks.length
        ? this.prisma.courierCashEntry.findMany({
            where: { courierId, taskId: { in: tasks.map((t) => t.id) } },
            select: { taskId: true, type: true, status: true, amount: true, paidBy: true },
          })
        : [],
      this.prisma.courierCashEntry.aggregate({
        where: { courierId, type: { in: ['HANDED_IN', 'PAYOUT_OFFSET'] }, status: 'CONFIRMED', createdAt: { gte: since } },
        _sum: { amount: true },
      }),
      this.cash.balance(courierId),
    ]);
    const rows = historyRows(tasks, entries, onHand);
    const cash = rows.flatMap((r) => (r.cash ? [r.cash] : []));
    return {
      since: since.toISOString(),
      rows,
      stats: shiftStats(tasks, events, now),
      totals: {
        /// Наличные за заказы и сдача из кассы — всё, что прошло через руки
        // За вычетом подтверждённых «клиент заплатил картой / Kaspi»
        orders: cash.reduce((s, c) => s + c.owed - c.change, 0),
        change: cash.reduce((s, c) => s + c.change, 0),
        owed: cash.reduce((s, c) => s + c.owed, 0),
        handedIn: -(handed._sum.amount ?? 0),
        onHand,
      },
    };
  }

  // ─── «Я на месте» ──────────────────────────────────────────────

  async checkIn(actor: CourierActorValue, qr: string) {
    const venueId = await this.venueFromQr(actor.tenantId, qr);
    const { courier } = actor;

    if (courier.status === 'PENDING') {
      // Первый приезд: кассир сверяет удостоверение и подтверждает
      await this.registration.sendApprovalCard(actor.tenantId, courier, { atCounter: true });
      return { pending: true, ...(await this.me(actor)) };
    }

    const now = new Date();
    const pilot = this.isPilot(actor);
    // Пилот трансляции: забыл «Доставлен», а по треку отдал — закрываем сами.
    // Только при включённых автоотметках (пока у адресов нет координат — выкл.)
    if (pilot && traceAutoOn(actor.tenantSettings)) await this.closeCarriedByTrace(actor, now);
    const busy = await this.prisma.deliveryTask.findFirst({
      where: { courierId: courier.id, status: 'PICKED_UP' },
      include: { order: { select: { number: true } } },
    });
    if (busy) {
      throw new BadRequestException(`Сначала завершите доставку №${orderOf(busy).number}`);
    }
    if (pilot && !(await this.liveOn(courier.id, now))) {
      throw new BadRequestException(LIVE_REQUIRED_TEXT);
    }

    let shift = await this.openShift(courier.id);
    if (shift && shift.venueId !== venueId) {
      // Перешёл в другую точку: прежняя смена закрывается
      await this.closeShift(actor, shift.id, 'AUTO');
      shift = null;
    }

    if (!shift) {
      try {
        // В графике на этот час — в очереди впереди пришедших без записи
        const scheduled = (await this.schedule?.isScheduledNow(actor.tenantId, courier.id, now)) ?? false;
        shift = await this.prisma.courierShift.create({
          data: {
            tenantId: actor.tenantId,
            venueId,
            courierId: courier.id,
            state: 'WAITING',
            queuedAt: now,
            scheduled,
          },
        });
      } catch (e) {
        // Двойной скан: смену уже открыл параллельный запрос
        if (!(e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002')) throw e;
        shift = (await this.openShift(courier.id))!;
      }
    } else if (shift.state === 'ON_PAUSE') {
      // С паузы — на своё прежнее место в очереди
      shift = await this.prisma.courierShift.update({
        where: { id: shift.id },
        data: { state: 'WAITING', pauseUntil: null },
      });
    } else if (shift.state !== 'WAITING' && shift.state !== 'ASSIGNED') {
      // Вернулся после доставки, паузы или отлучки — в конец очереди
      shift = await this.prisma.courierShift.update({
        where: { id: shift.id },
        data: { state: 'WAITING', queuedAt: now, pauseUntil: null },
      });
    }

    await this.prisma.deliveryTaskEvent.create({
      data: {
        tenantId: actor.tenantId,
        shiftId: shift.id,
        courierId: courier.id,
        type: 'CHECK_IN',
        actor: `COURIER:${courier.id}`,
      },
    });
    await this.cash.onArrival(actor.tenantId, actor.tenantSettings, courier);
    await this.assignment.assignVenue(venueId);
    return this.me(actor);
  }

  // ─── Пауза ─────────────────────────────────────────────────────

  /**
   * «Пауза 15 мин» — честный способ отойти (туалет, поесть). Заказы не
   * назначаются, место в очереди сохраняется, по окончании курьер
   * возвращается сам. Не больше `pauseMaxPerShift` раз за смену.
   */
  async pause(actor: CourierActorValue) {
    const cfg = courierSettings(actor.tenantSettings);
    const shift = await this.openShift(actor.courier.id);
    if (!shift || shift.state !== 'WAITING') {
      throw new BadRequestException('Пауза доступна, когда вы ждёте заказ в очереди');
    }
    if (shift.pausesUsed >= cfg.pauseMaxPerShift) {
      throw new BadRequestException('Паузы на эту смену закончились');
    }
    const changed = await this.prisma.courierShift.updateMany({
      where: { id: shift.id, state: 'WAITING' },
      data: {
        state: 'ON_PAUSE',
        pauseUntil: new Date(Date.now() + cfg.pauseMin * 60_000),
        pausesUsed: { increment: 1 },
      },
    });
    // Пока нажимал, мог прийти заказ — тогда пауза не ставится
    if (changed.count === 0) throw new BadRequestException('Вам только что назначили заказ');
    await this.prisma.deliveryTaskEvent.create({
      data: {
        tenantId: actor.tenantId,
        shiftId: shift.id,
        courierId: actor.courier.id,
        type: 'PAUSE_START',
        actor: `COURIER:${actor.courier.id}`,
      },
    });
    return this.me(actor);
  }

  async resume(actor: CourierActorValue) {
    const shift = await this.openShift(actor.courier.id);
    if (shift?.state === 'ON_PAUSE') {
      await this.assignment.endPause(shift.id, `COURIER:${actor.courier.id}`);
    }
    return this.me(actor);
  }

  // ─── «Сдаю наличку» ────────────────────────────────────────────

  async handIn(actor: CourierActorValue) {
    await this.cash.requestHandover(actor.tenantId, actor.courier, 'COURIER');
    return this.me(actor);
  }

  /** «Сдаю чеки картой» (Дом, 13.12.2026) */
  async handInCard(actor: CourierActorValue) {
    await this.cash.requestCardHandover(actor.tenantId, actor.courier, 'COURIER');
    return this.me(actor);
  }

  /** «Клиент оплатил иначе»: карточка кассиру, он подтверждает */
  async paidOtherwise(actor: CourierActorValue, taskId: string, paidBy: PaidBy) {
    await this.cash.requestPaidOtherwise(actor.tenantId, actor.courier, taskId, paidBy);
    return this.me(actor);
  }

  // ─── «Забрал» ──────────────────────────────────────────────────

  /**
   * «Поехали»: QR у раздачи плюс галочки по составу. Без скана («уже уехал,
   * забыл») галочки не спрашиваем — пакет уже не перед глазами, такая
   * выдача и так идёт с пометкой.
   */
  async pickedUp(
    actor: CourierActorValue,
    taskId: string,
    qr: string | null,
    confirmedItemIds: string[] = [],
  ) {
    const task = await this.ownTask(actor, taskId);
    if (task.status === 'PICKED_UP') return this.me(actor);
    if (task.status !== 'ASSIGNED') throw new BadRequestException('Этот заказ уже не ваш');

    // Связку забирают одним «Поехали»: оба пакета, одни галочки, один скан
    const group = task.batchId
      ? await this.prisma.deliveryTask.findMany({
          where: { batchId: task.batchId, courierId: actor.courier.id, status: 'ASSIGNED' },
        })
      : [task];

    const manual = qr === null;
    const confirmed = new Map<string, number>();
    if (!manual) {
      for (const t of group) {
        if (t.kind === 'EXTRA_TRIP') continue;
        // У заказа из Poster состав — в снимке, своих строк заказа нет
        const items = t.orderId
          ? await this.prisma.orderItem.findMany({
              where: { orderId: t.orderId, isUnavailable: false },
              select: { id: true },
            })
          : orderOf(t).items.map((i) => ({ id: i.id }));
        // Состав могли поменять, пока курьер отмечал (кассир снял позицию,
        // добавил замену) — тогда пусть сверит ещё раз по свежему списку
        if (missingItems(items, confirmedItemIds).length > 0) {
          throw new BadRequestException('Состав заказа обновился. Отметьте все позиции ещё раз');
        }
        if (t.orderId && t.cashToCollect > 0 && !confirmedItemIds.includes(changeMarkId(t.id))) {
          const order = await this.prisma.order.findUnique({ where: { id: t.orderId }, select: { changeFrom: true } });
          if (changeFloatOf(order?.changeFrom, t.cashToCollect) > 0) {
            throw new BadRequestException('Проверьте сдачу в пакете и отметьте её');
          }
        }
        confirmed.set(t.id, items.length);
      }
      const venueId = await this.venueFromQr(actor.tenantId, qr);
      if (venueId !== task.venueId) throw new BadRequestException('Это QR другой точки');
    }
    const now = new Date();
    const changed = await this.prisma.deliveryTask.updateMany({
      where: { id: { in: group.map((t) => t.id) }, status: 'ASSIGNED', courierId: actor.courier.id },
      data: {
        status: 'PICKED_UP',
        pickedUpAt: now,
        pickupMethod: manual ? 'MANUAL' : 'SCAN',
        ...(manual ? { flags: { push: 'MANUAL_PICKUP' } } : {}),
      },
    });
    if (changed.count === 0) throw new BadRequestException('Этот заказ уже не ваш');
    if (task.shiftId) {
      await this.prisma.courierShift.update({
        where: { id: task.shiftId },
        data: { state: 'ON_DELIVERY' },
      });
    }
    for (const t of group) {
      const n = confirmed.get(t.id);
      await this.event(actor, t.id, 'PICKED_UP', {
        method: manual ? 'MANUAL' : 'SCAN',
        ...(n !== undefined ? { itemsConfirmed: n } : {}),
        ...(t.batchId ? { batchSeq: t.batchSeq } : {}),
      });
    }
    await this.notices?.pickedUp(group.map((t) => t.id));
    return this.me(actor);
  }

  // ─── «Доставлен» и «Не удалось» ────────────────────────────────

  /**
   * «Доставлен» (Дом, 07.12.2026: курьеры закрывали заказ сразу после скана
   * QR). Первые `deliverAfterMin` минут после «Забрал» — нельзя. Дальше —
   * только у адреса клиента: геолокация в пределах `arrivedRadiusM` или уже
   * проверенное «Я на месте». У адреса без координат проверить нечем —
   * засчитываем. Если GPS не работает или клиент встретил не у дома —
   * `unverified`: заказ закрывается, админам уходит уведомление, поездка
   * не идёт в рейтинг скорости.
   */
  async delivered(
    actor: CourierActorValue,
    taskId: string,
    lat?: number,
    lng?: number,
    unverified = false,
  ) {
    const task = await this.ownTask(actor, taskId);
    if (task.status === 'DELIVERED') return this.me(actor);
    if (task.status !== 'PICKED_UP') throw new BadRequestException('Сначала отметьте «Забрал»');
    await this.assertBatchOrder(actor, task);

    const cfg = courierSettings(actor.tenantSettings);
    const now = new Date();
    const wait = deliverWaitMin(task.pickedUpAt, now, cfg.deliverAfterMin);
    if (wait > 0) {
      await this.event(actor, taskId, 'DELIVER_TOO_EARLY', { waitMin: wait });
      throw new BadRequestException(
        `Рано: «Доставлен» можно отметить через ${wait} мин. Отмечайте, когда отдадите заказ клиенту.`,
      );
    }

    // Пилот трансляции: постоял у клиента по треку — засчитываем без
    // геолокации телефона и без сообщения админам (Дом, 09.12.2026)
    const byTrace = async () => {
      if (!this.isPilot(actor)) return false;
      const visit = await this.traceVisit(actor, task, now);
      if (!visit) return false;
      await this.closeByTrace(actor, task, visit, now, unverified ? 'CANT_MARK' : 'BUTTON');
      return true;
    };

    let distanceM: number | null = null;
    let atVenue = false;
    if (unverified && (await byTrace())) return this.me(actor);
    if (!unverified) {
      const arrived = await this.prisma.deliveryTaskEvent.findFirst({
        where: { taskId, type: 'ARRIVED' },
        select: { meta: true },
      });
      const arrivedChecked = (arrived?.meta as { verified?: boolean } | null)?.verified === true;
      const full = arrivedChecked
        ? null
        : await this.prisma.deliveryTask.findUnique({
            where: { id: taskId },
            include: { order: { select: { number: true, address: true } } },
          });
      const addr = arrivedChecked ? null : await this.withCoords(actor.tenantSlug, orderOf(full ?? task).address);
      // У адреса нет точки на карте — сверять не с чем, засчитываем сразу
      // (Дом, 19.12.2026): раньше сначала требовали GPS, и курьер жал
      // «Не получается отметить», хотя проверять было нечего
      const noPoint = !arrivedChecked && !hasPoint(addr);
      if (!arrivedChecked && !noPoint) {
        // С трансляцией сначала трек: без ожидания GPS телефона
        if (await byTrace()) return this.me(actor);
        if ((lat == null || lng == null) && this.isPilot(actor)) {
          // Только подъехал (визита по треку ещё нет) — свежая точка трансляции
          const p = await this.freshTracePoint(actor.courier.id, now);
          if (p) {
            lat = p.lat;
            lng = p.lng;
          }
        }
        if (lat == null || lng == null) {
          await this.event(actor, taskId, 'DELIVER_REJECTED', { noGeo: true });
          throw new BadRequestException(
            'Не видим, где вы. Разрешите Telegram доступ к геолокации и отметьте ещё раз.',
          );
        }
        const check = arrivalCheck({ lat, lng }, addr, cfg.arrivedRadiusM);
        if (!check.ok) {
          await this.event(actor, taskId, 'DELIVER_REJECTED', { lat, lng, distanceM: check.distanceM });
          throw new BadRequestException(
            `Вы в ${check.distanceM} м от адреса клиента. Отметьте «Доставлен», когда отдадите заказ.`,
          );
        }
      }
    } else if (lat != null && lng != null) {
      const addr = await this.withCoords(actor.tenantSlug, orderOf(task).address);
      distanceM = arrivalCheck({ lat, lng }, addr, cfg.arrivedRadiusM).distanceM;
      // Отметил уже вернувшись к раздаче — значит, забыл у клиента
      const venue = await this.prisma.venue.findUnique({
        where: { id: task.venueId },
        select: { address: true, lat: true, lng: true },
      });
      const vp = venue ? await this.assignment.venuePoint(actor.tenantSlug, venue) : null;
      atVenue = !!vp && distanceKm({ lat, lng }, vp) * 1000 <= AT_VENUE_M;
    }
    const done = await this.prisma.$transaction((tx) =>
      completeDelivery(tx, {
        tenantId: actor.tenantId,
        task,
        courierId: actor.courier.id,
        shiftId: task.shiftId,
        from: ['PICKED_UP'],
        currentCourierId: actor.courier.id,
        deliveryPay: cfg.deliveryPay,
        now,
        handoffMethod: 'BUTTON',
        data: {
          handoffLat: lat ?? null,
          handoffLng: lng ?? null,
          ...(unverified ? { flags: { push: UNVERIFIED_HANDOFF } } : {}),
        },
      }),
    );
    if (!done) return this.me(actor);
    await this.afterTrip(actor, task.shiftId, now);
    await this.event(actor, taskId, 'DELIVERED', {
      ...(lat != null ? { lat, lng } : {}),
      ...(unverified ? { unverified: true, distanceM } : {}),
    });
    if (unverified) await this.reportUnverified(actor, task, now, distanceM, lat != null, atVenue);
    await this.warnBatchOrder(actor, task, now, cfg.batchOrderWarnMin);
    await this.notices?.closed(taskId);
    await this.alerts?.batchDone(task.batchId);
    return this.me(actor);
  }

  /** «Не получается отметить» — админам, чтобы разобрались */
  private async reportUnverified(
    actor: CourierActorValue,
    task: { id: string; pickedUpAt: Date | null; order?: { number: number } | null; external?: unknown },
    now: Date,
    distanceM: number | null,
    hadGeo: boolean,
    atVenue: boolean,
  ) {
    try {
      const chat = await this.telegram.adminChatId(actor.tenantId);
      if (!chat) return;
      const { error } = await this.telegram.call(actor.tenantId, 'sendMessage', {
        chat_id: chat,
        topic: 'alerts',
        parse_mode: 'HTML',
        // Разбор после смены, а не срочное дело — без звука
        disable_notification: true,
        text: unverifiedText({
          number: orderOf(task).number,
          courier: actor.courier.fullName,
          minutes: task.pickedUpAt ? Math.round((now.getTime() - task.pickedUpAt.getTime()) / 60_000) : null,
          distanceM,
          hadGeo,
          atVenue,
        }),
      });
      if (error) this.logger.warn(`Уведомление о «Доставлен» без проверки не ушло: ${error}`);
    } catch (e) {
      this.logger.warn(`«Доставлен» без проверки: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /**
   * Второй в связке закрыт почти сразу после первого (Дом, 30.11.2026):
   * курьер, скорее всего, отвёз заказы в своём порядке (по чеку) и закрыл
   * оба у последнего клиента. Пишем ему, чтобы возил, как даёт система.
   */
  private async warnBatchOrder(
    actor: CourierActorValue,
    task: { id: string; batchId: string | null; batchSeq: number | null; order?: { number: number } | null; external?: unknown },
    now: Date,
    limitMin: number,
  ) {
    if (!task.batchId || (task.batchSeq ?? 0) < 2 || limitMin <= 0) return;
    try {
      const prev = await this.prisma.deliveryTask.findFirst({
        where: { batchId: task.batchId, batchSeq: { lt: task.batchSeq! }, status: 'DELIVERED', deliveredAt: { not: null } },
        orderBy: { batchSeq: 'desc' },
        include: { order: { select: { number: true } } },
      });
      if (!prev?.deliveredAt) return;
      const gap = rushedSecond(prev.deliveredAt, now, limitMin);
      if (gap == null) return;
      await this.event(actor, task.id, 'BATCH_ORDER_WARN', { gapMin: gap, after: prev.id });
      const { error } = await this.telegram.call(actor.tenantId, 'sendMessage', {
        chat_id: actor.courier.telegramUserId,
        parse_mode: 'HTML',
        text: batchOrderWarnText(orderOf(prev).number, orderOf(task).number, gap),
      });
      if (error) this.logger.warn(`Предупреждение о порядке связки не ушло курьеру: ${error}`);
    } catch (e) {
      this.logger.warn(`Проверка порядка связки: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /**
   * «Я на месте» (Дом, 28.11.2026): курьер у дома клиента. Дальше время —
   * ожидание клиента, за него с курьера не спрашиваем. Геолокация должна
   * быть в пределах `arrivedRadiusM` от адреса; у адреса без координат
   * засчитываем без проверки и помечаем.
   */
  async arrived(actor: CourierActorValue, taskId: string, lat?: number, lng?: number) {
    const task = await this.ownTask(actor, taskId);
    if (task.status !== 'PICKED_UP') throw new BadRequestException('Сначала отметьте «Забрал»');
    await this.assertBatchOrder(actor, task);
    const already = await this.prisma.deliveryTaskEvent.findFirst({
      where: { taskId, type: 'ARRIVED' },
      select: { id: true },
    });
    if (already) return this.me(actor);
    if (lat == null || lng == null) {
      throw new BadRequestException(
        'Не видим, где вы. Разрешите Telegram доступ к геолокации и нажмите ещё раз.',
      );
    }
    const cfg = courierSettings(actor.tenantSettings);
    const full = await this.prisma.deliveryTask.findUnique({
      where: { id: taskId },
      include: { order: { select: { number: true, address: true } } },
    });
    const addr = await this.withCoords(actor.tenantSlug, orderOf(full ?? task).address);
    const check = arrivalCheck({ lat, lng }, addr, cfg.arrivedRadiusM);
    if (!check.ok) {
      await this.event(actor, taskId, 'ARRIVE_REJECTED', { lat, lng, distanceM: check.distanceM });
      throw new BadRequestException(
        `Вы в ${check.distanceM} м от адреса. Нажмите «Я на месте», когда будете у дома.`,
      );
    }
    await this.event(actor, taskId, 'ARRIVED', {
      lat,
      lng,
      distanceM: check.distanceM,
      verified: check.verified,
    });
    await this.notices?.arrived(taskId);
    return this.me(actor);
  }

  /** «Ещё везу» в ответ на «вы уже долго в пути» — из приложения или из чата */
  async stillOnWay(actor: CourierActorValue, taskId: string, now = new Date()) {
    const task = await this.ownTask(actor, taskId);
    if (task.status !== 'PICKED_UP') throw new BadRequestException(`№${orderOf(task).number} уже не в пути`);
    await this.event(actor, taskId, 'STILL_ON_WAY');
    await this.alerts?.noteCourierReply(taskId, `🚗 Курьер ответил: ещё везу (${hm(now)})`);
    return this.me(actor);
  }

  /** «Ещё жду» в ответ на «вы всё ещё ждёте клиента?» */
  async stillWaiting(actor: CourierActorValue, taskId: string) {
    const task = await this.ownTask(actor, taskId);
    if (task.status !== 'PICKED_UP') throw new BadRequestException(`№${orderOf(task).number} уже не в пути`);
    await this.event(actor, taskId, 'STILL_WAITING');
    return this.me(actor);
  }

  async failed(actor: CourierActorValue, taskId: string, reason: string) {
    const task = await this.ownTask(actor, taskId);
    if (task.status !== 'PICKED_UP') throw new BadRequestException('Сначала отметьте «Забрал»');
    const now = new Date();
    const changed = await this.prisma.deliveryTask.updateMany({
      where: { id: taskId, status: 'PICKED_UP', courierId: actor.courier.id },
      data: { status: 'FAILED', failedReason: reason, deliveredAt: now },
    });
    if (changed.count === 0) return this.me(actor);
    await this.afterTrip(actor, task.shiftId, now);
    await this.event(actor, taskId, 'FAILED', { reason });
    await this.notices?.closed(taskId);
    await this.alerts?.batchDone(task.batchId);

    const chat = await this.telegram.cashierTargetChat(actor.tenantId);
    if (chat) {
      await this.telegram.call(actor.tenantId, 'sendMessage', {
        chat_id: chat,
        topic: 'alerts',
        parse_mode: 'HTML',
        text:
          `⚠️ <b>Курьер не смог доставить №${orderOf(task).number}</b>\n` +
          `${esc(actor.courier.fullName)}: ${esc(reason)}\n\n` +
          'Свяжитесь с клиентом и решите, что делать с заказом. Курьер везёт его обратно.',
      });
    }
    return this.me(actor);
  }

  /**
   * Номер клиента сообщением от бота. В части телефонов Telegram не даёт
   * Mini App открыть звонилку по tel:, а номер в чате нажимается всегда.
   */
  async sendPhone(actor: CourierActorValue, taskId: string) {
    const task = await this.prisma.deliveryTask.findFirst({
      where: { id: taskId, courierId: actor.courier.id, status: { in: ['ASSIGNED', 'PICKED_UP'] } },
      include: { order: { select: { number: true, customer: { select: { phone: true, name: true } } } } },
    });
    if (!task) throw new NotFoundException('Заказ не найден');
    const o = orderOf(task);
    if (!o.phone) throw new BadRequestException('У заказа нет телефона');
    const tel = telNumber(o.phone);
    const { error } = await this.telegram.call(actor.tenantId, 'sendMessage', {
      chat_id: actor.courier.telegramUserId,
      parse_mode: 'HTML',
      text:
        `📞 <b>Клиент №${esc(o.number)}</b>${o.customerName ? `, ${esc(o.customerName)}` : ''}\n` +
        `${tel}\n\nНажмите на номер, чтобы позвонить, или скопируйте его кнопкой.`,
      // Кнопка копирования (Bot API 7.11): звонилка не открылась — вставить номер вручную
      reply_markup: { inline_keyboard: [[{ text: '📋 Скопировать номер', copy_text: { text: tel } }]] },
    });
    if (error) {
      this.logger.warn(`Номер клиента №${o.number} не отправлен курьеру: ${error}`);
      throw new BadRequestException('Телеграм не принял сообщение, попробуйте ещё раз');
    }
    this.logger.log(`Номер клиента №${o.number} отправлен курьеру в чат`);
    return { sent: true };
  }

  // ─── Конец смены ───────────────────────────────────────────────

  async endShift(actor: CourierActorValue) {
    const shift = await this.openShift(actor.courier.id);
    if (!shift) return this.me(actor);
    const active = await this.prisma.deliveryTask.findFirst({
      where: { courierId: actor.courier.id, status: { in: [...ACTIVE_TASK] } },
      include: { order: { select: { number: true } } },
    });
    if (active) {
      throw new BadRequestException(`Сначала завершите №${orderOf(active).number}`);
    }
    // Сначала кассир принимает наличные, потом смена закрывается (Дом,
    // 29.11.2026): иначе курьер уходит домой с деньгами, а утром долг
    const onHand = await this.cash.onHand(actor.courier.id);
    if (onHand > 0) {
      await this.cash.requestHandover(actor.tenantId, actor.courier, 'SHIFT_END');
      throw new BadRequestException(
        `Сначала сдайте кассиру наличные ${onHand.toLocaleString('ru-RU')} ₸. ` +
          'Кассир подтвердит приём — после этого закройте смену.',
      );
    }
    await this.closeShift(actor, shift.id, 'COURIER');
    // Взаимозачёт: кто кому сколько отдаёт — карточкой в чат кассы
    await this.cash.createSettlement(actor.tenantId, actor.courier, shift.id);
    return this.me(actor);
  }

  // ─── Трансляция: «Я на месте» и «Доставлен» сами ──────────────

  /**
   * Пилот трансляции (Дом, 09.12.2026): курьер постоял у дома клиента —
   * «Я на месте»; уехал от него — «Доставлен» временем отъезда, курьеру
   * сообщение с кнопкой «Заказ не отдан». Второй в связке — только после
   * первого: по пути к первому курьер может стоять на светофоре у второго.
   */
  @Cron('*/30 * * * * *', { waitForCompletion: true })
  async traceTick(now = new Date()) {
    try {
      const tenants = await this.prisma.tenant.findMany({ select: { id: true, slug: true, settings: true } });
      for (const t of tenants) {
        const pilot = livePilot(t.settings);
        const all = liveAll(t.settings);
        if ((!all && pilot.length === 0) || !traceAutoOn(t.settings)) continue;
        const tasks = await this.prisma.deliveryTask.findMany({
          where: { tenantId: t.id, status: 'PICKED_UP', courierId: all ? { not: null } : { in: pilot } },
          include: { order: { select: { number: true } }, courier: true },
          orderBy: [{ batchSeq: 'asc' }, { pickedUpAt: 'asc' }],
        });
        for (const task of tasks) {
          if (!task.courier) continue;
          const actor: CourierActorValue = {
            courier: task.courier,
            tenantId: t.id,
            tenantSlug: t.slug,
            tenantSettings: t.settings,
          };
          try {
            await this.traceTask(actor, task, now);
          } catch (e) {
            this.logger.warn(`Трек №${orderOf(task).number}: ${e instanceof Error ? e.message : String(e)}`);
          }
        }
      }
    } catch (e) {
      this.logger.error(`Трек курьеров: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  private async traceTask(
    actor: CourierActorValue,
    task: TraceTask,
    now: Date,
  ) {
    let since = task.pickedUpAt;
    if (task.batchId && (task.batchSeq ?? 0) > 1) {
      const prev = await this.prisma.deliveryTask.findFirst({
        where: { batchId: task.batchId, batchSeq: { lt: task.batchSeq! } },
        orderBy: { batchSeq: 'desc' },
        select: { status: true, deliveredAt: true },
      });
      if (prev?.status === 'PICKED_UP' || prev?.status === 'ASSIGNED') return;
      if (prev?.deliveredAt && since && prev.deliveredAt > since) since = prev.deliveredAt;
    }
    const visit = await this.traceVisit(actor, task, now, since);
    if (!visit) return;
    if (!visit.leftAt) {
      await this.autoArrived(actor, task.id, visit);
      return;
    }
    await this.autoArrived(actor, task.id, visit, false);
    await this.closeByTrace(actor, task, visit, now, 'AUTO');
  }

  /** «Я на месте» по треку; клиенту — пуш, если курьер ещё у дома */
  private async autoArrived(actor: CourierActorValue, taskId: string, visit: Visit, notify = true) {
    const already = await this.prisma.deliveryTaskEvent.findFirst({
      where: { taskId, type: 'ARRIVED' },
      select: { id: true },
    });
    if (already) return;
    await this.event(actor, taskId, 'ARRIVED', {
      lat: visit.lat,
      lng: visit.lng,
      distanceM: visit.distanceM,
      verified: true,
      trace: true,
      arrivedAt: visit.arrivedAt.toISOString(),
    });
    if (notify) await this.notices?.arrived(taskId);
  }

  /** Визит к адресу клиента по треку после «Забрал» (или после `since`) */
  private async traceVisit(actor: CourierActorValue, task: TraceTask, now: Date, since?: Date | null) {
    const from = since ?? task.pickedUpAt;
    if (!from) return null;
    const full = await this.prisma.deliveryTask.findUnique({
      where: { id: task.id },
      include: { order: { select: { number: true, address: true } } },
    });
    const addr = await this.withCoords(actor.tenantSlug, orderOf(full ?? task).address);
    // Нет точки в справочнике — точка дома по отметкам курьеров (только
    // для трека: проверка «вы в N м от адреса» её не использует)
    const learned =
      addr && (typeof addr.lat !== 'number' || typeof addr.lng !== 'number')
        ? await this.housePoints?.learned(actor.tenantId, actor.tenantSlug, addr.street ?? '', addr.house ?? '').catch(() => null)
        : null;
    if (!addr || ((typeof addr.lat !== 'number' || typeof addr.lng !== 'number') && !learned)) return null;
    const target = learned ?? { lat: addr.lat as number, lng: addr.lng as number };
    // Клиент у самой раздачи: стоя у кассы, курьер «у дома» — трек не поможет
    const venue = await this.prisma.venue.findUnique({
      where: { id: task.venueId },
      select: { address: true, lat: true, lng: true },
    });
    const vp = venue ? await this.assignment.venuePoint(actor.tenantSlug, venue) : null;
    if (!vp || distanceKm(target, vp) * 1000 <= TRACE.leaveM) return null;
    const events = await this.prisma.deliveryTaskEvent.findMany({
      where: { courierId: actor.courier.id, type: LIVE_EVENT, at: { gte: from, lte: now } },
      orderBy: { at: 'asc' },
      select: { at: true, meta: true },
    });
    return findVisit(tracePoints(events), target, now);
  }

  /** Закрыть заказ по треку временем отъезда от клиента */
  private async closeByTrace(
    actor: CourierActorValue,
    task: TraceTask,
    visit: Visit,
    now: Date,
    how: 'AUTO' | 'QR' | 'BUTTON' | 'CANT_MARK',
  ): Promise<boolean> {
    const cfg = courierSettings(actor.tenantSettings);
    const at = handoffAt(visit, now);
    const done = await this.prisma.$transaction((tx) =>
      completeDelivery(tx, {
        tenantId: actor.tenantId,
        task,
        courierId: actor.courier.id,
        shiftId: task.shiftId,
        from: ['PICKED_UP'],
        currentCourierId: actor.courier.id,
        deliveryPay: cfg.deliveryPay,
        now: at,
        handoffMethod: 'BUTTON',
        data: { handoffLat: visit.lat, handoffLng: visit.lng, flags: { push: TRACE_HANDOFF } },
      }),
    );
    if (!done) return false;
    await this.afterTrip(actor, task.shiftId, at);
    await this.event(actor, task.id, 'DELIVERED', {
      trace: how,
      lat: visit.lat,
      lng: visit.lng,
      distanceM: visit.distanceM,
      arrivedAt: visit.arrivedAt.toISOString(),
      at: at.toISOString(),
    });
    await this.notices?.closed(task.id);
    await this.alerts?.batchDone(task.batchId);
    // Курьеру ничего не шлём (Дом, 19.12.2026): не отданный заказ — редкость,
    // его отмечают в админке, а лишние сообщения курьеров только отвлекают
    return true;
  }

  /** Перед QR у раздачи: везомые заказы, которые по треку уже отданы */
  private async closeCarriedByTrace(actor: CourierActorValue, now: Date) {
    const carried = await this.prisma.deliveryTask.findMany({
      where: { courierId: actor.courier.id, status: 'PICKED_UP' },
      include: { order: { select: { number: true } } },
      orderBy: [{ batchSeq: 'asc' }, { pickedUpAt: 'asc' }],
    });
    for (const t of carried) {
      try {
        const visit = await this.traceVisit(actor, t, now);
        if (visit) await this.closeByTrace(actor, t, visit, now, 'QR');
      } catch (e) {
        this.logger.warn(`Трек при QR №${orderOf(t).number}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  }

  /** Последняя точка трансляции не старше 90 с и не грубее 100 м */
  private async freshTracePoint(courierId: string, now: Date) {
    const last = await this.prisma.deliveryTaskEvent.findFirst({
      where: { courierId, type: LIVE_EVENT, at: { gte: new Date(now.getTime() - 90_000), lte: now } },
      orderBy: { at: 'desc' },
      select: { meta: true },
    });
    const m = (last?.meta ?? null) as { lat?: unknown; lng?: unknown; acc?: unknown } | null;
    if (!m || typeof m.lat !== 'number' || typeof m.lng !== 'number') return null;
    if (typeof m.acc === 'number' && m.acc > TRACE.maxAccM) return null;
    return { lat: m.lat, lng: m.lng };
  }

  private isPilot(actor: CourierActorValue) {
    return liveCourier(actor.tenantSettings, actor.courier.id);
  }

  /**
   * «Перейти в чат с ботом»: Mini App закрывается, а инструкция должна ждать
   * в чате последним сообщением — иначе курьер видит пустой чат и не знает,
   * что жать (Дом, 20.12.2026). Шаги те же, что в карточке приложения.
   */
  async liveHowto(actor: CourierActorValue) {
    const recent = await this.prisma.deliveryTaskEvent.findMany({
      where: { courierId: actor.courier.id, type: LIVE_EVENT },
      orderBy: { at: 'desc' },
      take: LIVE_LOOKBACK,
      select: { at: true, meta: true },
    });
    const status = liveStatus(recent, new Date());
    if (status.on && !status.until) return { sent: false, on: true };
    const text = status.on
      ? `📡 Трансляция выключится сама — выбрано не «Пока не выключу». Включите заново:\n${LIVE_RESTART_STEPS}`
      : `📡 Как включить трансляцию геопозиции:\n${LIVE_STEPS}`;
    const { error } = await this.telegram.call(actor.tenantId, 'sendMessage', {
      chat_id: actor.courier.telegramUserId,
      text,
    });
    if (error) this.logger.warn(`Инструкция по трансляции не ушла курьеру: ${error}`);
    return { sent: !error, on: status.on };
  }

  private async liveOn(courierId: string, now: Date) {
    const recent = await this.prisma.deliveryTaskEvent.findMany({
      where: { courierId, type: LIVE_EVENT },
      orderBy: { at: 'desc' },
      take: LIVE_LOOKBACK,
      select: { at: true, meta: true },
    });
    return liveStatus(recent, now).on;
  }

  private async toAdmins(tenantId: string, text: string) {
    try {
      const chat = await this.telegram.adminChatId(tenantId);
      if (!chat) return;
      const { error } = await this.telegram.call(tenantId, 'sendMessage', { chat_id: chat, topic: 'alerts', parse_mode: 'HTML', text });
      if (error) this.logger.warn(`Сообщение админам не ушло: ${error}`);
    } catch (e) {
      this.logger.warn(`Сообщение админам: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // ─── Вспомогательное ───────────────────────────────────────────

  private openShift(courierId: string) {
    return this.prisma.courierShift.findFirst({ where: { courierId, endedAt: null } });
  }

  private async closeShift(actor: CourierActorValue, shiftId: string, by: 'COURIER' | 'AUTO') {
    const closed = await this.prisma.courierShift.updateMany({
      where: { id: shiftId, endedAt: null },
      data: { endedAt: new Date(), endedBy: by, state: 'AWAY' },
    });
    if (closed.count === 0) return;
    await this.prisma.courier.update({
      where: { id: actor.courier.id },
      data: { completedShifts: { increment: 1 } },
    });
    await this.prisma.deliveryTaskEvent.create({
      data: {
        tenantId: actor.tenantId,
        shiftId,
        courierId: actor.courier.id,
        type: 'SHIFT_END',
        actor: by === 'COURIER' ? `COURIER:${actor.courier.id}` : 'SYSTEM',
      },
    });
  }

  /** После поездки: ещё есть заказы связки — везёт дальше, иначе возвращается */
  private async afterTrip(actor: CourierActorValue, shiftId: string | null, now: Date) {
    if (!shiftId) return;
    const more = await this.prisma.deliveryTask.count({
      where: { courierId: actor.courier.id, status: 'PICKED_UP' },
    });
    await this.prisma.courierShift.update({
      where: { id: shiftId },
      data: more > 0 ? { lastDeliveredAt: now } : { state: 'RETURNING', lastDeliveredAt: now },
    });
  }

  private async venueFromQr(tenantId: string, qr: string) {
    const venueId = verifyQrToken(qr);
    if (!venueId) throw new BadRequestException('Код устарел или не тот. Отсканируйте QR ещё раз');
    const venue = await this.prisma.venue.findFirst({ where: { id: venueId, tenantId } });
    if (!venue) throw new BadRequestException('Это QR другого заведения');
    return venueId;
  }

  // ─── Фото в очереди ────────────────────────────────────────────

  /**
   * Селфи коллеги для очереди. Только тем, кто сейчас на смене у той же
   * раздачи, и только тех, кто тоже на смене: фото не каталог курьеров.
   */
  async photo(actor: CourierActorValue, courierId: string) {
    const mine = await this.openShift(actor.courier.id);
    if (!mine || actor.courier.status !== 'ACTIVE') throw new NotFoundException('Нет фото');
    const theirs = await this.prisma.courierShift.findFirst({
      where: { venueId: mine.venueId, endedAt: null, courierId, tenantId: actor.tenantId },
      select: { courier: { select: { selfieFileId: true } } },
    });
    const fileId = theirs?.courier.selfieFileId;
    if (!fileId) throw new NotFoundException('Нет фото');
    const file = await this.photos.get(actor.tenantId, fileId);
    if (!file) throw new NotFoundException('Нет фото');
    return file;
  }

  /** Адрес заказа с координатами из справочника города, если своих нет */
  private async withCoords(tenantSlug: string, raw: unknown): Promise<Address | null> {
    const addr = (raw as Address | null) ?? null;
    if (!addr || (typeof addr.lat === 'number' && typeof addr.lng === 'number')) return addr;
    const point = await this.geo
      .coordsOf(tenantSlug, addr.street ?? '', addr.house ?? '')
      .catch(() => null);
    return point ? { ...addr, ...point } : addr;
  }

  /** Второй заказ связки закрывается только после первого */
  private async assertBatchOrder(
    actor: CourierActorValue,
    task: { id: string; batchId: string | null; batchSeq: number | null },
  ) {
    if (!task.batchId) return;
    const before = await this.prisma.deliveryTask.findFirst({
      where: {
        batchId: task.batchId,
        courierId: actor.courier.id,
        status: 'PICKED_UP',
        id: { not: task.id },
        batchSeq: { lt: task.batchSeq ?? 0 },
      },
      include: { order: { select: { number: true } } },
    });
    if (before) throw new BadRequestException(`Сначала доставьте №${orderOf(before).number}`);
  }

  private async ownTask(actor: CourierActorValue, taskId: string) {
    const task = await this.prisma.deliveryTask.findFirst({
      where: { id: taskId, courierId: actor.courier.id },
      include: { order: { select: { number: true } } },
    });
    if (!task) throw new NotFoundException('Заказ не найден');
    return task;
  }

  private event(
    actor: CourierActorValue,
    taskId: string,
    type: string,
    meta?: Prisma.InputJsonValue,
  ) {
    return this.prisma.deliveryTaskEvent.create({
      data: {
        tenantId: actor.tenantId,
        taskId,
        courierId: actor.courier.id,
        type,
        actor: `COURIER:${actor.courier.id}`,
        ...(meta !== undefined ? { meta } : {}),
      },
    });
  }
}

export function formatAddress(a: Address): string {
  const main = [a.street, a.house].filter(Boolean).join(', ');
  const extra = [
    a.entrance && `подъезд ${a.entrance}`,
    a.floor && `этаж ${a.floor}`,
    a.flat && `кв. ${a.flat}`,
  ]
    .filter(Boolean)
    .join(', ');
  return [main, extra].filter(Boolean).join('; ');
}

/**
 * Ссылка в 2ГИС. С координатами — сразу маршрут: начало пустое, его 2ГИС
 * берёт из местоположения телефона. Без координат — поиск по адресу, и тут
 * нужен город: без него 2ГИС ищет в городе, который угадал по IP (для
 * Экибастуза это Павлодар).
 */
export function mapUrl(a: Address, city = ''): string | null {
  if (typeof a.lat === 'number' && typeof a.lng === 'number') {
    return `https://2gis.kz/directions/points/${encodeURIComponent(`|${a.lng},${a.lat}`)}`;
  }
  const street = [a.street, a.house].filter(Boolean).join(' ');
  if (!street) return null;
  const q = city && !street.toLowerCase().includes(city.toLowerCase()) ? `${city} ${street}` : street;
  return `https://2gis.kz/search/${encodeURIComponent(q)}`;
}

/** Город точки — первая часть её адреса: «Экибастуз, Ауэзова 47б, …» */
export function cityOf(venueAddress: string): string {
  const [first, ...rest] = venueAddress.split(',');
  // Адрес без запятой — это улица, а не город
  return rest.length > 0 ? first.trim() : '';
}

type ChecklistItem = {
  id: string;
  name: string;
  qty: number;
  modifiers: unknown;
  isGift: boolean;
  isUnavailable: boolean;
};

/** Строки для галочек: что лежит в пакете, с добавками мелким шрифтом */
export function checklist(items: ChecklistItem[]) {
  return items
    .filter((i) => !i.isUnavailable)
    .map((i) => {
      const mods = Array.isArray(i.modifiers)
        ? i.modifiers
            .map((m) => (m && typeof m === 'object' ? (m as { name?: unknown }).name : null))
            .filter((n): n is string => typeof n === 'string' && n.trim() !== '')
        : [];
      return {
        id: i.id,
        name: i.name,
        qty: i.qty,
        note: [...mods, ...(i.isGift ? ['подарок'] : [])].join(', '),
      };
    });
}

/**
 * Первый заказ связки, который ещё в пути, — если `t` идёт после него.
 * Пока он не доставлен, адрес второго курьеру не показываем.
 */
export function nextInBatch<
  T extends { id: string; status: string; batchId: string | null; batchSeq: number | null },
>(t: T, all: T[]): T | null {
  if (!t.batchId || t.batchSeq == null) return null;
  return (
    all.find(
      (o) =>
        o.id !== t.id &&
        o.batchId === t.batchId &&
        o.status === t.status &&
        o.batchSeq != null &&
        o.batchSeq < t.batchSeq!,
    ) ?? null
  );
}

/** Строка «Сдача N ₸» для галочек комплектации; пусто, если сдачи нет */
export function changeCheck(taskId: string, changeFrom: number | null, cash: number) {
  const change = changeFloatOf(changeFrom, cash);
  return change > 0
    ? [{
        id: changeMarkId(taskId),
        name: `Сдача ${change.toLocaleString('ru-RU')} ₸`,
        qty: 1,
        note: `пересчитайте: клиент даст ${changeFrom!.toLocaleString('ru-RU')} ₸`,
      }]
    : [];
}

/** Каких позиций курьер не отметил */
export function missingItems(items: { id: string }[], confirmed: string[]): string[] {
  const seen = new Set(confirmed);
  return items.filter((i) => !seen.has(i.id)).map((i) => i.id);
}

/** Начало суток по часовому поясу сервера (TZ=Asia/Almaty на Railway) */
function startOfDay(now = new Date()): Date {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  return d;
}

type QueueShift = {
  state: string;
  scheduled: boolean;
  queuedAt: Date | null;
  pauseUntil: Date | null;
  courier: { id: string; fullName: string; selfieFileId: string | null };
  tasks: { pickedUpAt: Date | null }[];
};

/**
 * Очередь для экрана курьера в порядке, в котором раздаются заказы:
 * сначала ждущие (график, потом время скана), затем в пути, затем пауза.
 */
export function buildQueue(shifts: QueueShift[], meId: string, now = new Date(), scheduledFirst = false) {
  const person = (s: QueueShift) => ({
    id: s.courier.id,
    name: shortName(s.courier.fullName),
    photo: Boolean(s.courier.selfieFileId),
    me: s.courier.id === meId,
  });
  const time = (d: Date | null) => d?.getTime() ?? Number.MAX_SAFE_INTEGER;
  const minutes = (from: Date | null, to: Date) =>
    from ? Math.max(Math.floor((to.getTime() - from.getTime()) / 60_000), 0) : null;

  const waiting = shifts
    .filter((s) => s.state === 'WAITING')
    .sort(
      (a, b) =>
        (scheduledFirst ? Number(b.scheduled) - Number(a.scheduled) : 0) || time(a.queuedAt) - time(b.queuedAt),
    )
    .map(person);
  const onWay = shifts
    .filter((s) => ['ASSIGNED', 'ON_DELIVERY', 'RETURNING'].includes(s.state))
    .sort((a, b) => time(a.tasks[0]?.pickedUpAt ?? null) - time(b.tasks[0]?.pickedUpAt ?? null))
    .map((s) => ({
      ...person(s),
      state: s.state as 'ASSIGNED' | 'ON_DELIVERY' | 'RETURNING',
      minutes: s.state === 'ON_DELIVERY' ? minutes(s.tasks[0]?.pickedUpAt ?? null, now) : null,
    }));
  const pause = shifts
    .filter((s) => s.state === 'ON_PAUSE')
    .sort((a, b) => time(a.pauseUntil) - time(b.pauseUntil))
    .map((s) => ({
      ...person(s),
      minutesLeft: s.pauseUntil
        ? Math.max(Math.ceil((s.pauseUntil.getTime() - now.getTime()) / 60_000), 0)
        : null,
    }));
  return { waiting, onWay, pause };
}

/**
 * Курьер у адреса? `verified: false` — у адреса нет координат, проверить
 * нечем: засчитываем, но помечаем (заказы старого приложения без точки).
 */
export function arrivalCheck(
  at: { lat: number; lng: number },
  addr: { lat?: number; lng?: number } | null,
  radiusM: number,
): { ok: boolean; verified: boolean; distanceM: number | null } {
  if (!addr || typeof addr.lat !== 'number' || typeof addr.lng !== 'number') {
    return { ok: true, verified: false, distanceM: null };
  }
  const distanceM = Math.round(distanceKm(at, { lat: addr.lat, lng: addr.lng }) * 1000);
  return { ok: distanceM <= radiusM, verified: true, distanceM };
}

/** Пометка задачи: «Доставлен» без проверки места */
export const UNVERIFIED_HANDOFF = 'UNVERIFIED_HANDOFF';

/** Заказ закрыт по треку трансляции: постоял у клиента и уехал */
export const TRACE_HANDOFF = 'TRACE_HANDOFF';
/** Курьер нажал «Заказ не отдан» под автоматическим «Доставлен» */
export const TRACE_DISPUTED = 'TRACE_DISPUTED';

type TraceTask = {
  id: string;
  kind: DeliveryTaskKind;
  cashToCollect: number;
  batchId: string | null;
  batchSeq: number | null;
  venueId: string;
  shiftId: string | null;
  pickedUpAt: Date | null;
  order?: { number: number } | null;
  external?: unknown;
};

export const LIVE_REQUIRED_TEXT =
  'Без трансляции геопозиции встать в очередь нельзя. Включите её в чате с ботом:\n' +
  LIVE_STEPS +
  '\nПотом отсканируйте QR ещё раз.';

export function traceDeliveredText(number: string | number, arrivedAt: Date, at: Date): string {
  return (
    `✅ <b>№${number} отмечен доставленным</b> по геопозиции: вы были у клиента ` +
    `${hm(arrivedAt)}–${hm(at)}.\nЕсли заказ не отдан — нажмите кнопку ниже.`
  );
}

/** Ближе стольких метров к раздаче — курьер уже вернулся */
const AT_VENUE_M = 300;

/** Сколько ещё минут ждать до «Доставлен»; 0 — уже можно */
export function deliverWaitMin(pickedUpAt: Date | null, now: Date, afterMin: number): number {
  if (!pickedUpAt || afterMin <= 0) return 0;
  const left = afterMin * 60_000 - (now.getTime() - pickedUpAt.getTime());
  return left > 0 ? Math.ceil(left / 60_000) : 0;
}

export function unverifiedText(p: {
  number: string | number;
  courier: string;
  minutes: number | null;
  distanceM: number | null;
  hadGeo: boolean;
  atVenue?: boolean;
}): string {
  const where = !p.hadGeo
    ? 'геолокации нет'
    : p.atVenue
      ? 'отметил уже у раздачи — похоже, забыл отметить у клиента'
      : p.distanceM == null
        ? 'у адреса нет точки на карте'
        : `был в ${p.distanceM} м от адреса`;
  return (
    `⚠️ <b>№${p.number}: «Доставлен» без проверки места</b>\n` +
    `Курьер ${esc(p.courier)} нажал «Не получается отметить»` +
    (p.minutes != null ? ` через ${p.minutes} мин после «Забрал»` : '') +
    `, ${where}.\nПроверьте, получил ли клиент заказ.`
  );
}

/** Сколько минут между «Доставлен» первого и второго, если это подозрительно быстро */
export function rushedSecond(prevDeliveredAt: Date, now: Date, limitMin: number): number | null {
  const gap = Math.max(0, Math.round((now.getTime() - prevDeliveredAt.getTime()) / 60_000));
  return gap <= limitMin ? gap : null;
}

export function batchOrderWarnText(first: string | number, second: string | number, gapMin: number): string {
  return (
    `⚠️ <b>№${second} закрыт через ${gapMin} мин после №${first}</b>\n` +
    'Похоже, заказы отвезли не в том порядке, который дало приложение.\n\n' +
    'Везите заказы строго в той последовательности, которую даёт система: она ' +
    'считает, кого везти первым, чтобы оба клиента получили заказ вовремя. ' +
    '«Доставлен» нажимайте сразу у каждого клиента.'
  );
}

/**
 * Автоотметки по треку: «Я на месте» и «Доставлен» без нажатия курьера.
 *
 * С 13.12.2026 были выключены: у половины адресов не было координат. С
 * 19.12.2026 включены (Дом): трансляция обязательна всем, точки домов
 * набираются по трекам, а адреса без точки приходят админам. Выключить —
 * `settings.couriers.traceAuto = false`.
 */
export function traceAutoOn(settings: unknown): boolean {
  const couriers = ((settings ?? {}) as { couriers?: { traceAuto?: unknown } }).couriers;
  return couriers?.traceAuto !== false;
}

/** У адреса есть точка на карте — есть с чем сверять «Доставлен» */
export function hasPoint(addr: { lat?: unknown; lng?: unknown } | null | undefined): boolean {
  return !!addr && typeof addr.lat === 'number' && typeof addr.lng === 'number';
}
