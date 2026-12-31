import { Injectable, Logger, Optional } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { DeliveryTaskKind, DeliveryTaskStatus } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { esc, TelegramService } from '../telegram/telegram.service';
import { AssignmentService, courierAppUrl } from './assignment.service';
import { COURIER_DEFAULTS, CourierSettings, courierSettings } from './courier-settings';
import { shortName } from './names';
import { orderOf } from './task-order';
import { notHandedToWolt } from './wolt-handoff';
import { distanceKm, Point } from './batching';
import { CourierRatingService } from './courier-rating.service';
import { LIVE_EVENT } from './courier-live.service';
import { tracePoints, TRACE } from './courier-trace';
import { alertAfterMin, APPROACH_WINDOW_MS, approaching, askAfterMin, secondLegMin } from './trip-norm';

/**
 * Тревоги (docs/COURIER_SYSTEM_SPEC.md §11).
 *
 * Правило одно и для Telegram, и для подсветки плитки на планшете, поэтому
 * оно — чистая функция. Ожидание курьера без заказов тревогой не считается:
 * утром курьер может час сидеть без доставок, и это нормально.
 */

export type TaskAlert = 'NO_COURIER' | 'NOT_READY' | 'ON_WAY';

export interface AlertTask {
  kind: DeliveryTaskKind;
  status: DeliveryTaskStatus;
  createdAt: Date;
  pickedUpAt: Date | null;
  /// Раздача нажала «Готов»
  readyAt?: Date | null;
  /// Порядок в связке: 2 — везут после первого
  batchSeq?: number | null;
  /// Второй в связке: когда закрыт предыдущий заказ связки. Пока он в
  /// пути — null: второй ещё не везут, адрес курьеру не показан.
  prevDoneAt?: Date | null;
  /// «Я на месте»: курьер у дома и ждёт клиента — «долго в пути» не про него
  arrivedAt?: Date | null;
  /// Обычное время этого отрезка, мин (trip-norm.ts). Нет — старые пороги
  expectedMin?: number | null;
  order: { createdAt: Date; scheduledAt: Date | null };
}

/** Предзаказ считаем «оформленным» за час до нужного времени */
const PREORDER_LEAD_MS = 60 * 60_000;
const NO_COURIER_ADMIN_DELAY_MIN = 5;

/**
 * Через сколько минут после кассиров тревога доходит до руководства — если
 * за это время не решилась. Кассирам — сразу, у руководства свои рамки
 * (`admin…Min`): за первые минуты оно всё равно ничего не меняет.
 */
export function adminDelayMin(
  alert: TaskAlert,
  task: { batchSeq?: number | null; order: { scheduledAt: Date | null } },
  cfg: CourierSettings,
): number {
  const gap =
    alert === 'NO_COURIER'
      ? NO_COURIER_ADMIN_DELAY_MIN
      : alert === 'ON_WAY'
        ? isFollowing(task)
          ? cfg.adminOnWaySecondMin - cfg.alertOnWaySecondMin
          : cfg.adminOnWayMin - cfg.alertOnWayMin
        : task.order.scheduledAt
          ? cfg.alertNotReadyPreorderMin - cfg.adminNotReadyPreorderMin
          : cfg.adminNotReadyMin - cfg.alertNotReadyMin;
  return Math.max(0, gap);
}

export function orderClockStart(order: { createdAt: Date; scheduledAt: Date | null }): Date {
  if (!order.scheduledAt) return order.createdAt;
  const lead = new Date(order.scheduledAt.getTime() - PREORDER_LEAD_MS);
  return lead > order.createdAt ? lead : order.createdAt;
}

/**
 * С какого момента готовый заказ ждёт курьера: от «Готов», но не раньше
 * часа до предзаказа — его отдают ближе к времени клиента.
 */
export function readySince(task: { createdAt: Date; readyAt?: Date | null; order: { createdAt: Date; scheduledAt: Date | null } }): Date {
  const start = orderClockStart(task.order);
  const ready = task.readyAt ?? start;
  return ready > start ? ready : start;
}

/** Вопрос «Вызвать курьера?» включён — он и есть сообщение о нехватке курьеров */
export function liveCallOn(settings: unknown): boolean {
  return ((((settings ?? {}) as Record<string, any>).couriers ?? {}).liveCall ?? {}).on !== false;
}

export function taskAlert(
  task: AlertTask,
  ctx: { waitingCouriers: number; firstWaitingSince: Date | null },
  cfg: Pick<
    CourierSettings,
    'alertReadyNoCourierMin' | 'alertNotReadyMin' | 'alertOnWayMin' | 'alertOnWaySecondMin'
  > &
    Partial<Pick<CourierSettings, 'alertNotReadyPreorderMin'>>,
  now = new Date(),
): TaskAlert | null {
  if (task.kind === 'PICKUP') return null;
  const min = (from: Date) => (now.getTime() - from.getTime()) / 60_000;
  const start = orderClockStart(task.order);
  if (start > now) return null;

  if (task.status === 'PICKED_UP') {
    if (task.arrivedAt) return null;
    const since = onWaySince(task);
    return since && min(since) >= onWayLimit(task, cfg) ? 'ON_WAY' : null;
  }
  if (task.status === 'NEW' && ctx.waitingCouriers > 0 && ctx.firstWaitingSince) {
    if (task.order.scheduledAt) {
      // Предзаказ (Дом, 30.11.2026): раньше времени клиента кухня его и не
      // должна готовить — тревога, только когда до времени осталось 20 минут
      const before = cfg.alertNotReadyPreorderMin ?? COURIER_DEFAULTS.alertNotReadyPreorderMin;
      if (task.order.scheduledAt.getTime() - now.getTime() <= before * 60_000) return 'NOT_READY';
    } else {
      // От более позднего: появился заказ или пришёл курьер
      const since = ctx.firstWaitingSince > task.createdAt ? ctx.firstWaitingSince : task.createdAt;
      if (min(since) >= cfg.alertNotReadyMin) return 'NOT_READY';
    }
  }
  // «Нет курьера» — только по готовому заказу (Дом, 18.12.2026): пока
  // заказ готовится, курьер ему не нужен, тревога была без основания
  if (task.status === 'READY' && ctx.waitingCouriers === 0) {
    if (min(readySince(task)) >= cfg.alertReadyNoCourierMin) return 'NO_COURIER';
  }
  return null;
}

/** Второй и дальше в связке: его везут после предыдущего */
const isFollowing = (task: { batchSeq?: number | null }) => (task.batchSeq ?? 0) >= 2;

/**
 * С какого момента заказ «в пути». Первый в связке и одиночный — от
 * «Забрал». Второй — от «Доставлен» по первому (Дом, 28.11.2026): до
 * этого курьер везёт первый, а адреса второго ещё не видит, и тревога по
 * второму на 21-й минуте срабатывала бы всегда.
 */
export function onWaySince(task: {
  pickedUpAt: Date | null;
  batchSeq?: number | null;
  prevDoneAt?: Date | null;
}): Date | null {
  if (!isFollowing(task)) return task.pickedUpAt;
  if (task.prevDoneAt === undefined) return task.pickedUpAt; // связка не загружена
  return task.prevDoneAt;
}

/**
 * Через сколько минут от `onWaySince` — «долго в пути»: в полтора раза
 * дольше обычного на такое расстояние (Дом, 29.12.2026). Обычного времени
 * нет — запасные пороги: одиночный и первый в связке — 20, второй — 15 после
 * первого. Если связку не загрузили, второй считаем от «Забрал» с запасом.
 */
export function onWayLimit(
  task: { batchSeq?: number | null; prevDoneAt?: Date | null; expectedMin?: number | null },
  cfg: Pick<CourierSettings, 'alertOnWayMin' | 'alertOnWaySecondMin'>,
): number {
  if (task.expectedMin != null && !(isFollowing(task) && task.prevDoneAt === undefined)) return alertAfterMin(task.expectedMin);
  if (!isFollowing(task)) return cfg.alertOnWayMin;
  return task.prevDoneAt === undefined
    ? cfg.alertOnWayMin + cfg.alertOnWaySecondMin
    : cfg.alertOnWaySecondMin;
}

@Injectable()
export class CourierAlertsService {
  private readonly logger = new Logger(CourierAlertsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly telegram: TelegramService,
    private readonly assignment?: AssignmentService,
    @Optional() private readonly ratings?: CourierRatingService,
  ) {}

  /** Очередь точки: сколько ждут и с какого времени ждёт первый */
  async venueContext(venueId: string) {
    const waiting = await this.prisma.courierShift.findMany({
      where: { venueId, endedAt: null, state: 'WAITING' },
      select: { queuedAt: true, courier: { select: { fullName: true } } },
      orderBy: { queuedAt: 'asc' },
    });
    return {
      waitingCouriers: waiting.length,
      firstWaitingSince: waiting[0]?.queuedAt ?? null,
      waitingNames: waiting.map((w) => shortName(w.courier?.fullName ?? '')).filter(Boolean),
    };
  }

  @Cron('15 * * * * *', { waitForCompletion: true })
  async tick() {
    try {
      await this.check();
      await this.askCouriers();
      await this.resolve();
    } catch (e) {
      this.logger.error(`Тревоги курьеров: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  async check(now = new Date()) {
    const venues = await this.prisma.dispatchDevice.findMany({
      where: { isActive: true },
      select: { venueId: true, tenantId: true, tenant: { select: { slug: true, settings: true } } },
      distinct: ['venueId'],
    });
    let sent = 0;
    for (const v of venues) {
      const cfg = courierSettings(v.tenant.settings);
      const ctx = await this.venueContext(v.venueId);
      const noCourierForAdmin: { eventId: string; number: string }[] = [];
      const tasks = await this.prisma.deliveryTask.findMany({
        where: {
          venueId: v.venueId,
          kind: { in: ['DELIVERY', 'EXTRA_TRIP'] },
          status: { in: ['NEW', 'READY', 'PICKED_UP'] },
          createdAt: { gt: new Date(now.getTime() - 12 * 60 * 60_000) },
          // Отдан Wolt: «нет курьера» по нему не тревога, его везёт Wolt
          ...notHandedToWolt,
        },
        include: {
          order: { select: { number: true, createdAt: true, scheduledAt: true, address: true } },
          courier: { select: { fullName: true, phone: true, telegramUserId: true } },
          venue: { select: { address: true, lat: true, lng: true } },
        },
      });
      for (const raw of tasks) {
        // Заказ из Poster без нашего Order — время и номер из снимка
        const view = orderOf(raw);
        const t = {
          ...raw,
          order: { number: view.number, createdAt: view.createdAt, scheduledAt: view.scheduledAt },
          prevDoneAt: await this.prevDoneAt(raw),
          expectedMin: (await this.leg(v.tenant, raw)).expectedMin,
          arrivedAt:
            raw.status === 'PICKED_UP'
              ? (
                  await this.prisma.deliveryTaskEvent.findFirst({
                    where: { taskId: raw.id, type: 'ARRIVED' },
                    select: { at: true },
                  })
                )?.at ?? null
              : null,
        };
        const alert = taskAlert(t, ctx, cfg, now);
        if (!alert) continue;
        // Одна тревога каждого вида на заказ: иначе группа утонет в повторах
        const type = `ALERT_${alert}`;
        const already = await this.prisma.deliveryTaskEvent.findFirst({
          where: { taskId: t.id, type },
          select: { id: true, at: true, meta: true },
        });
        if (already) {
          const meta = already.meta as AlertMeta | null;
          if (
            meta?.adminPending &&
            !meta.resolvedAt &&
            now.getTime() - already.at.getTime() >= adminDelayMin(alert, t, cfg) * 60_000 &&
            await this.updateAlertMeta(already.id, meta, { ...meta, adminPending: false })
          ) {
            if (alert === 'NO_COURIER') {
              noCourierForAdmin.push({ eventId: already.id, number: view.number });
            } else {
              await this.notifyAdminAlert(v.tenantId, already.id);
            }
          }
          continue;
        }
        const event = await this.prisma.deliveryTaskEvent.create({
          data: { tenantId: v.tenantId, taskId: t.id, type, actor: 'SYSTEM', at: now },
        });
        // О нехватке курьеров группам пишет вопрос «Вызвать курьера?» —
        // по каждому заказу отдельно не дублируем (Дом, 18.12.2026).
        // Плитка на планшете всё равно подсвечена.
        if (alert === 'NO_COURIER' && liveCallOn(v.tenant.settings)) {
          const quiet: AlertMeta = { text: alertText(alert, t, now), messages: [], adminPending: false };
          await this.prisma.deliveryTaskEvent.update({ where: { id: event.id }, data: { meta: quiet } });
          continue;
        }
        // Ссылки на номер ставим один раз: тот же текст потом дополняем итогом
        const text = await this.telegram.linkOrders(v.tenantId, alertText(alert, t, now, ctx.waitingNames));
        const cashier = await this.telegram.notifyCashier(v.tenantId, text, undefined, { topic: 'alerts',
          links: false,
          fallbackToOwner: false,
        });
        const messages = cashier.sent && cashier.chatId && cashier.messageId
          ? [{ chatId: cashier.chatId, messageId: cashier.messageId }]
          : [];
        const meta: AlertMeta = { text, messages, adminPending: true };
        await this.prisma.deliveryTaskEvent.update({ where: { id: event.id }, data: { meta } });
        // Курьера спрашиваем раньше тревоги (askCouriers); старое
        // напоминание — только если вопроса почему-то не было
        if (alert === 'ON_WAY') {
          const asked = await this.prisma.deliveryTaskEvent.findFirst({
            where: { taskId: t.id, type: 'ASK_WHERE' },
            select: { id: true },
          });
          if (!asked) await this.remindCourier(v.tenantId, t.id, t);
        }
        sent++;
      }
      if (noCourierForAdmin.length === 1) {
        await this.notifyAdminAlert(v.tenantId, noCourierForAdmin[0].eventId);
      } else if (noCourierForAdmin.length > 1) {
        const orders = noCourierForAdmin.map(({ number }) => `№${esc(number)}`).join(', ');
        await this.telegram.notify(v.tenantId,
          `🚨 <b>Нет свободных курьеров · заказов ${noCourierForAdmin.length}</b>\n` +
          `Всё ещё ждут курьера: ${orders}.`, 'alerts',
        );
      }
    }
    return sent;
  }

  private async updateAlertMeta(id: string, previous: AlertMeta, meta: AlertMeta) {
    const changed = await this.prisma.deliveryTaskEvent.updateMany({
      where: { id, meta: { equals: previous } },
      data: { meta },
    });
    return changed.count > 0;
  }

  private async notifyAdminAlert(tenantId: string, id: string) {
    const event = await this.prisma.deliveryTaskEvent.findUnique({ where: { id }, select: { meta: true } });
    const meta = event?.meta as AlertMeta | null;
    if (!meta || meta.resolvedAt) return;
    const sent = await this.telegram.notify(tenantId, meta.text, 'alerts');
    if (!sent.sent || !sent.chatId || !sent.messageId) return;
    const message = { chatId: sent.chatId, messageId: sent.messageId };
    const current = await this.prisma.deliveryTaskEvent.findUnique({ where: { id }, select: { meta: true } });
    const latest = current?.meta as AlertMeta | null;
    if (latest?.resolvedAt && latest.outcome) {
      await this.editAlertMessage(tenantId, message, `${latest.text}\n\n${latest.outcome}`);
    } else if (latest) {
      await this.updateAlertMeta(id, latest, { ...latest, messages: [...latest.messages, message] });
    }
  }

  private async editAlertMessage(tenantId: string, message: AlertMeta['messages'][number], text: string) {
    const { error } = await this.telegram.call(tenantId, 'editMessageText', {
      chat_id: message.chatId,
      message_id: message.messageId,
      text,
      parse_mode: 'HTML',
      disable_web_page_preview: true,
    });
    if (error) this.logger.warn(`Тревога в Телеграме не обновилась: ${error}`);
  }

  /**
   * Отрезок, который курьер везёт сейчас: точка клиента и обычное время до
   * неё. Одиночный и первый в связке — от раздачи, второй — от первого
   * клиента. Ошибка справочника тревоги не останавливает: старые пороги.
   */
  async leg(tenant: { slug: string; settings: unknown }, task: LegTask): Promise<{ expectedMin: number | null; target: Point | null }> {
    const none = { expectedMin: null, target: null };
    if (!this.assignment || !this.ratings || task.status !== 'PICKED_UP' || !task.venue) return none;
    try {
      const target = await this.assignment.pointOf(tenant.slug, orderOf(task as any).address);
      if (isFollowing(task) && task.batchId) {
        const prev = await this.prisma.deliveryTask.findFirst({
          where: { batchId: task.batchId, batchSeq: { lt: task.batchSeq! } },
          orderBy: { batchSeq: 'desc' },
          select: { external: true, order: { select: { number: true, address: true } } },
        });
        const from = prev ? await this.assignment.pointOf(tenant.slug, orderOf(prev as any).address) : null;
        return { expectedMin: secondLegMin(from && target ? distanceKm(from, target) : null, courierSettings(tenant.settings)), target };
      }
      const from = await this.assignment.venuePoint(tenant.slug, task.venue);
      const norm = await this.ratings.tripNorm(task.tenantId);
      return { expectedMin: norm(from && target ? distanceKm(from, target) : null), target };
    } catch (e) {
      this.logger.warn(`Обычное время поездки не посчитано: ${e instanceof Error ? e.message : String(e)}`);
      return none;
    }
  }

  /** То же для плитки на планшете: обычное время и когда отдан первый в связке */
  async boardLeg(tenantId: string, task: Omit<LegTask, 'venue'> & { venueId: string }) {
    const [tenant, venue] = await Promise.all([
      this.prisma.tenant.findUnique({ where: { id: tenantId }, select: { slug: true, settings: true } }),
      this.prisma.venue.findUnique({ where: { id: task.venueId }, select: { address: true, lat: true, lng: true } }),
    ]);
    const expectedMin = tenant ? (await this.leg(tenant, { ...task, venue })).expectedMin : null;
    return { expectedMin, prevDoneAt: await this.prevDoneAt(task) };
  }

  /** По трансляции курьер прямо сейчас приближается к клиенту */
  private async drivingTo(courierId: string | null, target: Point | null, now: Date): Promise<boolean> {
    if (!courierId || !target) return false;
    const events = await this.prisma.deliveryTaskEvent.findMany({
      where: { courierId, type: LIVE_EVENT, at: { gte: new Date(now.getTime() - APPROACH_WINDOW_MS), lte: now } },
      orderBy: { at: 'asc' },
      select: { at: true, meta: true },
    });
    return approaching(tracePoints(events).filter((p) => p.acc == null || p.acc <= TRACE.maxAccM), target, now);
  }

  /**
   * Вопросы курьеру в чат (`courierAsk`): «где вы?» перед тревогой и
   * «ещё ждёте клиента?» после «Я на месте». Ждёт клиента вдвое дольше
   * порога — сообщение админам: кассирам это засоряет группу.
   */
  async askCouriers(now = new Date()) {
    if (!this.assignment) return 0;
    const tasks = await this.prisma.deliveryTask.findMany({
      where: {
        status: 'PICKED_UP',
        kind: { in: ['DELIVERY', 'EXTRA_TRIP'] },
        pickedUpAt: { gt: new Date(now.getTime() - 6 * 60 * 60_000) },
      },
      include: {
        order: { select: { number: true, createdAt: true, scheduledAt: true, address: true } },
        courier: { select: { fullName: true, telegramUserId: true } },
        tenant: { select: { slug: true, settings: true } },
        venue: { select: { address: true, lat: true, lng: true } },
      },
    });
    let sent = 0;
    for (const raw of tasks) {
      if (!raw.courier?.telegramUserId) continue;
      const cfg = courierSettings(raw.tenant.settings);
      const events = await this.prisma.deliveryTaskEvent.findMany({
        where: {
          taskId: raw.id,
          type: { in: ['ASK_WHERE', 'STILL_ON_WAY', 'ARRIVED', 'ASK_WAITING', 'STILL_WAITING'] },
        },
        select: { type: true, at: true },
      });
      const view = orderOf(raw);
      const leg = await this.leg(raw.tenant, raw);
      const t = {
        ...raw,
        order: { number: view.number, createdAt: view.createdAt, scheduledAt: view.scheduledAt },
        prevDoneAt: await this.prevDoneAt(raw),
        expectedMin: leg.expectedMin,
      };
      const ask = courierAsk(t, events, cfg, now);
      if (!ask) continue;
      // Едет к клиенту — не отвлекаем (Дом, 29.12.2026), но только до порога
      // тревоги: кружить и «приближаться» можно и час
      if (ask === 'WHERE') {
        const since = onWaySince(t);
        const late = !since || now.getTime() - since.getTime() >= onWayLimit(t, cfg) * 60_000;
        if (!late && (await this.drivingTo(raw.courierId, leg.target, now))) continue;
      }
      await this.prisma.deliveryTaskEvent.create({
        data: { tenantId: raw.tenantId, taskId: raw.id, type: `ASK_${ask}`, actor: 'SYSTEM' },
      });
      const n = view.number;
      const url = courierAppUrl(raw.tenant.slug);
      if (ask === 'WHERE') {
        await this.assignment.sendToCourier(
          raw.tenantId,
          raw.courier.telegramUserId,
          `⏰ <b>№${n}: вы уже у клиента?</b>\n` +
            'Ещё едете — «Ещё везу». Приехали, а клиент не выходит или не открывают — ' +
            '«Я на месте»: клиенту придёт уведомление, опоздание вам не засчитаем.',
          raw.tenant.slug,
          [
            [{ text: '🚗 Ещё везу', callback_data: `dv:w:${raw.id}` }],
            ...(url ? [[{ text: '📍 Я на месте, жду клиента', web_app: { url: `${url}&arrive=${raw.id}` } }]] : []),
            deliverRow(url, raw.id),
          ],
        );
      } else {
        const arrived = events.filter((e) => e.type === 'ARRIVED').map((e) => e.at)[0];
        const waited = arrived ? minutes(arrived, now) : null;
        await this.assignment.sendToCourier(
          raw.tenantId,
          raw.courier.telegramUserId,
          `⏳ <b>№${n}: вы всё ещё ждёте клиента?</b>\n` +
            (waited != null ? `Вы на месте ${waited} мин. ` : '') +
            'Если заказ уже отдан — нажмите «Уже отдал».',
          raw.tenant.slug,
          [
            [{ text: '⏳ Ещё жду', callback_data: `dv:x:${raw.id}` }],
            deliverRow(url, raw.id),
          ],
        );
        // Клиент долго не выходит — решают кассиры (Дом, 28.11.2026):
        // им в группу. Админам — только если до кассиров не дошло
        if (waited != null && waited >= 2 * cfg.askWaitingMin) {
          const who = raw.courier.fullName ? ` ${esc(shortName(raw.courier.fullName))}` : '';
          const text =
            `⏳ <b>№${n}: клиент не выходит уже ${waited} мин</b>\n` +
            `Курьер${who} на месте с ${hm(arrived!)}. Свяжитесь с курьером и подскажите, что делать.`;
          const told = await this.telegram.notifyCashier(raw.tenantId, await this.telegram.linkOrders(raw.tenantId, text), undefined, {
            topic: 'alerts',
            links: false,
            fallbackToOwner: false,
          });
          if (!told.sent) await this.telegram.notify(raw.tenantId, text, 'alerts');
        }
      }
      sent++;
    }
    return sent;
  }

  /**
   * После закрытия связки сообщаем админам и кассирам об отклонениях.
   * Повторную отправку гасит событие на первом заказе связки.
   */
  async batchDone(batchId: string | null | undefined) {
    if (!batchId) return;
    try {
      const tasks = await this.prisma.deliveryTask.findMany({
        where: { batchId },
        include: {
          order: { select: { number: true, createdAt: true, scheduledAt: true } },
          courier: { select: { fullName: true } },
          tenant: { select: { settings: true } },
        },
      });
      const legs: BatchLeg[] = tasks.map((t) => {
        const o = orderOf(t);
        return {
          number: o.number,
          status: t.status,
          batchSeq: t.batchSeq,
          orderAt: o.createdAt,
          scheduledAt: o.scheduledAt,
          pickedUpAt: t.pickedUpAt,
          deliveredAt: t.deliveredAt,
          failedReason: t.failedReason,
        };
      });
      const text = batchReportText(legs, tasks.find((t) => t.courier)?.courier?.fullName ?? null, courierSettings(tasks[0]?.tenant?.settings).batchReportMin);
      if (!text) return;
      const first = [...tasks].sort((a, b) => (a.batchSeq ?? 0) - (b.batchSeq ?? 0))[0];
      const already = await this.prisma.deliveryTaskEvent.findFirst({
        where: { taskId: first.id, type: 'BATCH_REPORT' },
        select: { id: true },
      });
      if (already) return;
      await this.prisma.deliveryTaskEvent.create({
        data: { tenantId: first.tenantId, taskId: first.id, type: 'BATCH_REPORT', actor: 'SYSTEM' },
      });
      await Promise.all([
        this.telegram.notify(first.tenantId, text, 'couriers'),
        this.telegram.notifyCashier(first.tenantId, text, undefined, { topic: 'alerts' }),
      ]);
    } catch (e) {
      this.logger.warn(`Отчёт о связке не ушёл: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /**
   * Когда закрыт предыдущий заказ связки: null — он ещё в пути. Закрытым
   * считаем и отменённый, и «не доставлен»: дальше курьер везёт этот.
   */
  private async prevDoneAt(task: {
    status: string;
    batchId?: string | null;
    batchSeq?: number | null;
  }): Promise<Date | null | undefined> {
    if (task.status !== 'PICKED_UP' || !task.batchId || (task.batchSeq ?? 0) < 2) return undefined;
    const before = await this.prisma.deliveryTask.findMany({
      where: { batchId: task.batchId, batchSeq: { lt: task.batchSeq! } },
      select: { status: true, deliveredAt: true, updatedAt: true },
    });
    if (before.length === 0) return undefined;
    if (before.some((b) => ['NEW', 'READY', 'ASSIGNED', 'PICKED_UP'].includes(b.status))) return null;
    const done = before.map((b) => (b.deliveredAt ?? b.updatedAt).getTime());
    return new Date(Math.max(...done));
  }

  /**
   * «Долго в пути» часто значит, что заказ давно у клиента, а курьер не
   * протянул «Заказ доставлен» (Дом, 26.11.2026). Напоминаем ему самому —
   * кнопка открывает приложение.
   */
  private async remindCourier(
    tenantId: string,
    taskId: string,
    t: { order: { number: number | string }; courier?: { telegramUserId: string } | null },
  ) {
    if (!t.courier?.telegramUserId || !this.assignment) return;
    try {
      const tenant = await this.prisma.tenant.findUnique({ where: { id: tenantId }, select: { slug: true } });
      const url = tenant ? courierAppUrl(tenant.slug) : null;
      // Нет ответа — значит, ещё везёт (Дом, 26.11.2026)
      await this.assignment.sendToCourier(
        tenantId,
        t.courier.telegramUserId,
        `⏰ <b>№${t.order.number}: вы уже долго в пути</b>\n` +
          'Если заказ уже у клиента, нажмите «Уже отдал». Пока не отметите, касса считает, что вы его везёте.',
        undefined,
        [
          [{ text: '🚗 Ещё везу', callback_data: `dv:w:${taskId}` }],
          deliverRow(url, taskId),
        ],
      );
    } catch (e) {
      this.logger.warn(`Напоминание курьеру о №${t.order.number} не ушло: ${e}`);
    }
  }

  /**
   * Ответ курьера на напоминание — строкой под тревогой «долго в пути» в
   * группе. Строка входит в текст, поэтому итог допишется уже после неё.
   */
  async noteCourierReply(taskId: string, line: string) {
    const event = await this.prisma.deliveryTaskEvent.findFirst({
      where: { taskId, type: 'ALERT_ON_WAY' },
      orderBy: { at: 'desc' },
    });
    const meta = event?.meta as AlertMeta | null;
    if (!event || !meta?.messages?.length || meta.resolvedAt) return;
    const next: AlertMeta = { ...meta, text: `${meta.text}\n${line}` };
    if (!await this.updateAlertMeta(event.id, meta, next)) return;
    for (const m of meta.messages) {
      await this.editAlertMessage(event.tenantId, m, next.text);
    }
  }

  /**
   * Итог тревоги — в то же сообщение (Дом, 26.11.2026: «потом видеть, когда
   * по итогу забрали / доставили»). Правим, а не шлём новое: в группе
   * остаётся одно сообщение на заказ, и в нём вся история — тревога и чем
   * кончилось.
   */
  async resolve(now = new Date()) {
    const events = await this.prisma.deliveryTaskEvent.findMany({
      where: {
        type: { in: ALERT_TYPES },
        at: { gt: new Date(now.getTime() - 12 * 60 * 60_000) },
        taskId: { not: null },
      },
      include: {
        task: {
          include: {
            order: { select: { number: true, createdAt: true, scheduledAt: true } },
            courier: { select: { fullName: true } },
          },
        },
      },
    });
    let done = 0;
    for (const e of events) {
      const meta = e.meta as AlertMeta | null;
      if (!meta?.messages?.length || meta.resolvedAt || !e.task) continue;
      const view = orderOf(e.task);
      const line = alertOutcome(e.type.replace('ALERT_', '') as TaskAlert, {
        ...e.task,
        order: { createdAt: view.createdAt, scheduledAt: view.scheduledAt },
      });
      if (!line) continue;
      // Помечаем и при ошибке Telegram: иначе правка повторялась бы каждую минуту.
      const next: AlertMeta = { ...meta, adminPending: false, resolvedAt: now.toISOString(), outcome: line };
      if (!await this.updateAlertMeta(e.id, meta, next)) continue;
      for (const m of meta.messages) {
        await this.editAlertMessage(e.tenantId, m, `${meta.text}\n\n${line}`);
      }
      done++;
    }
    return done;
  }
}

const ALERT_TYPES = ['ALERT_NO_COURIER', 'ALERT_NOT_READY', 'ALERT_ON_WAY'];

/** Что запомнили о тревоге: текст и куда ушла — чтобы дописать итог */
type AlertMeta = {
  text: string;
  messages: { chatId: string; messageId: number }[];
  /** В старых тревогах поля нет: их уже отправили в оба чата. */
  adminPending?: boolean;
  resolvedAt?: string;
  outcome?: string;
};

export const hm = (d: Date) =>
  d.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Almaty' });
const minutes = (from: Date, to: Date) => Math.max(0, Math.round((to.getTime() - from.getTime()) / 60_000));

/**
 * Чем кончилась тревога. null — ещё не кончилась.
 * «Нет курьера» — когда курьер забрал; «курьер ждёт» — когда заказ готов;
 * «долго в пути» — когда доставлен.
 */
export function alertOutcome(
  alert: TaskAlert,
  t: {
    status: DeliveryTaskStatus;
    readyAt: Date | null;
    pickedUpAt: Date | null;
    deliveredAt: Date | null;
    failedReason?: string | null;
    order: { createdAt: Date; scheduledAt: Date | null };
    courier?: { fullName: string } | null;
  },
): string | null {
  if (t.status === 'CANCELLED') return '✖️ Заказ отменён';
  if (t.status === 'FAILED') {
    return `❌ Не доставлен${t.failedReason ? `: ${esc(t.failedReason)}` : ''}`;
  }
  // «Всего N мин» кассиры не понимали (Дом, 27.11.2026): пишем, от чего
  // считаем. У предзаказа от оформления считать бессмысленно — время клиента
  const since = (to: Date) =>
    t.order.scheduledAt
      ? `предзаказ к ${hm(t.order.scheduledAt)}`
      : `с оформления ${minutes(t.order.createdAt, to)} мин`;
  const delivered = () =>
    t.deliveredAt
      ? `✅ Доставлен в ${hm(t.deliveredAt)}` +
        (t.pickedUpAt ? `, в пути ${minutes(t.pickedUpAt, t.deliveredAt)} мин` : '') +
        `, ${since(t.deliveredAt)}`
      : null;
  switch (alert) {
    case 'NO_COURIER':
      if (t.pickedUpAt) {
        const who = t.courier ? esc(shortName(t.courier.fullName)) : 'Курьер';
        return `✅ ${who} забрал в ${hm(t.pickedUpAt)}, ${since(t.pickedUpAt)}`;
      }
      return t.status === 'DELIVERED' ? delivered() : null;
    case 'NOT_READY':
      if (t.readyAt) return `✅ Готов в ${hm(t.readyAt)}, ${since(t.readyAt)}`;
      return t.status === 'NEW' ? null : '✅ Готов';
    case 'ON_WAY':
      return t.status === 'DELIVERED' ? delivered() : null;
  }
}

export function alertText(
  alert: TaskAlert,
  t: AlertTask & {
    order: { number: number | string; createdAt: Date; scheduledAt: Date | null };
    courier?: { fullName: string; phone: string | null } | null;
  },
  now = new Date(),
  waitingNames: string[] = [],
): string {
  const n = t.order.number;
  switch (alert) {
    case 'NO_COURIER': {
      const ready = Math.floor((now.getTime() - readySince(t).getTime()) / 60_000);
      return (
        `🚨 <b>№${n} готов уже ${ready} мин, а свободных курьеров нет</b>\n` +
        'Доставка может опоздать. Позовите курьера.'
      );
    }
    case 'NOT_READY': {
      // Кто ждёт (Дом, 30.11.2026): первый в очереди, остальные — числом
      const who = waitingNames.length
        ? `курьер ${esc(waitingNames[0])}` + (waitingNames.length > 1 ? ` (и ещё ${waitingNames.length - 1})` : '')
        : 'курьер';
      const pre = t.order.scheduledAt ? `, предзаказ к ${hm(t.order.scheduledAt)}` : '';
      return (
        `⏳ <b>№${n}: ${who} ждёт, а заказ всё ещё в «Новом»</b>${pre}\n` +
        'Кухня не успевает или раздача не нажала «Готов» на планшете.'
      );
    }
    case 'ON_WAY': {
      const since = onWaySince(t);
      const on = since ? Math.floor((now.getTime() - since.getTime()) / 60_000) : 0;
      const who = t.courier
        ? `${esc(shortName(t.courier.fullName))}${t.courier.phone ? `, ${t.courier.phone}` : ''}`
        : 'курьер';
      const second = isFollowing(t) ? ' после доставки первого в связке' : '';
      return `🐢 <b>№${n} в пути уже ${on} мин</b>${second}\n${who}`;
    }
  }
}

/** Заказ связки для отчёта о поездке */
export type BatchLeg = {
  number: number | string;
  status: DeliveryTaskStatus;
  batchSeq: number | null;
  orderAt: Date;
  scheduledAt: Date | null;
  pickedUpAt: Date | null;
  deliveredAt: Date | null;
  failedReason?: string | null;
};

/**
 * Отчёт после закрытия связки: хотя бы один этап занял 0 минут либо
 * вся поездка — дольше `batchReportMin`. Сравниваем те же минуты, что в сообщении.
 */
export function batchReportText(
  legs: BatchLeg[],
  courierName: string | null,
  maxTripMin = COURIER_DEFAULTS.batchReportMin,
): string | null {
  if (legs.length < 2) return null;
  if (legs.some((l) => ['NEW', 'READY', 'ASSIGNED', 'PICKED_UP'].includes(l.status))) return null;
  const sorted = [...legs].sort(
    (a, b) => (a.batchSeq ?? 0) - (b.batchSeq ?? 0) || (a.deliveredAt?.getTime() ?? 0) - (b.deliveredAt?.getTime() ?? 0),
  );
  const picked = sorted
    .map((l) => l.pickedUpAt)
    .filter((d): d is Date => !!d)
    .sort((a, b) => a.getTime() - b.getTime())[0];
  const lines: string[] = [];
  let hasZeroLeg = false;
  let prev: Date | null = picked ?? null;
  sorted.forEach((l, i) => {
    if (l.status !== 'DELIVERED' || !l.deliveredAt) {
      lines.push(
        `№${l.number} — ${l.status === 'CANCELLED' ? 'отменён' : `не доставлен${l.failedReason ? `: ${esc(l.failedReason)}` : ''}`}`,
      );
      return;
    }
    const legMinutes = prev ? minutes(prev, l.deliveredAt) : null;
    if (legMinutes === 0) hasZeroLeg = true;
    const leg = legMinutes === null ? null : `${legMinutes} мин ${i === 0 ? 'в пути' : 'после первого'}`;
    const since = l.scheduledAt
      ? `предзаказ к ${hm(l.scheduledAt)}`
      : `с оформления ${minutes(l.orderAt, l.deliveredAt)} мин`;
    lines.push(`№${l.number} — отдан в ${hm(l.deliveredAt)}: ${[leg, since].filter(Boolean).join(', ')}`);
    prev = l.deliveredAt;
  });
  const lastDone = sorted
    .map((l) => l.deliveredAt)
    .filter((d): d is Date => !!d)
    .sort((a, b) => b.getTime() - a.getTime())[0];
  const tripMinutes = picked && lastDone ? minutes(picked, lastDone) : null;
  if (!hasZeroLeg && (tripMinutes === null || tripMinutes <= maxTripMin)) return null;
  const who = courierName ? ` · ${esc(shortName(courierName))}` : '';
  return (
    `🚗 <b>Связка ${sorted.map((l) => `№${l.number}`).join(' + ')}</b>${who}\n` +
    (picked ? `Забрал в ${hm(picked)}\n` : '') +
    lines.join('\n') +
    (tripMinutes === null ? '' : `\n<b>Вся поездка: ${tripMinutes} мин</b>`)
  );
}

/** О чём спросить курьера в чате: «где вы?» в дороге или «ещё ждёте?» у клиента */
export type CourierAsk = 'WHERE' | 'WAITING';

/** Что нужно от задачи, чтобы посчитать её отрезок */
type LegTask = {
  tenantId: string;
  status: string;
  batchId?: string | null;
  batchSeq?: number | null;
  venue?: { address: string; lat: number | null; lng: number | null } | null;
  order?: unknown;
  external?: unknown;
};

/** События задачи, по которым видно, что спрашивали и что ответил курьер */
export type AskEvent = { type: string; at: Date };

/**
 * Вопрос курьеру (Дом, 28.11.2026). Идеальный путь — без лишних кнопок:
 * забрал, отдал, «Доставлен». Едет заметно дольше обычного для такого
 * расстояния (`askAfterMin`; Дом, 29.12.2026, раньше — всегда на 18-й
 * минуте) — бот спрашивает: ещё везёте, на месте или уже отдали.
 * «Ещё везу» — спросим снова через `askAgainOnWayMin`. «На месте» —
 * через `askWaitingMin` спросим, ждёт ли ещё (вдруг забыл «Доставлен»).
 * Один вопрос на каждый ответ: молчание не превращаем в спам.
 */
export function courierAsk(
  task: AlertTask & { status: DeliveryTaskStatus },
  events: AskEvent[],
  cfg: Pick<CourierSettings, 'alertOnWayMin' | 'alertOnWaySecondMin' | 'askBeforeAlertMin' | 'askAgainOnWayMin' | 'askWaitingMin'>,
  now = new Date(),
): CourierAsk | null {
  if (task.kind === 'PICKUP' || task.status !== 'PICKED_UP') return null;
  const last = (type: string) =>
    events
      .filter((e) => e.type === type)
      .reduce<Date | null>((acc, e) => (!acc || e.at > acc ? e.at : acc), null);
  const mins = (from: Date) => (now.getTime() - from.getTime()) / 60_000;
  const askedSince = (type: string, from: Date) =>
    events.some((e) => e.type === type && e.at >= from);

  const arrived = last('ARRIVED');
  if (arrived) {
    const from = [arrived, last('STILL_WAITING')].filter((d): d is Date => !!d).sort((a, b) => b.getTime() - a.getTime())[0];
    if (mins(from) < cfg.askWaitingMin || askedSince('ASK_WAITING', from)) return null;
    return 'WAITING';
  }
  const since = onWaySince(task);
  if (!since) return null; // второй в связке, первый ещё везут
  const still = last('STILL_ON_WAY');
  if (still && still >= since) {
    if (mins(still) < cfg.askAgainOnWayMin || askedSince('ASK_WHERE', still)) return null;
    return 'WHERE';
  }
  const at =
    task.expectedMin != null && !(isFollowing(task) && task.prevDoneAt === undefined)
      ? askAfterMin(task.expectedMin)
      : Math.max(0, onWayLimit(task, cfg) - cfg.askBeforeAlertMin);
  if (mins(since) < at || askedSince('ASK_WHERE', since)) return null;
  return 'WHERE';
}

/**
 * «Уже отдал» в чате открывает приложение (Дом, 07.12.2026): «Доставлен»
 * засчитывается только с геолокацией у адреса, а из чата её не передать.
 */
export function deliverRow(url: string | null, taskId: string) {
  return url
    ? [{ text: '✅ Уже отдал — отметить', web_app: { url: `${url}&deliver=${taskId}` } }]
    : [{ text: '✅ Уже отдал клиенту', callback_data: `dv:d:${taskId}` }];
}
