import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { PrismaService } from '../prisma/prisma.service';
import { esc, TelegramService } from '../telegram/telegram.service';
import { TelegramUpdatesService } from '../telegram/telegram-updates.service';
import { TgCallbackQuery, TgUpdate } from '../telegram/telegram.types';
import { AUTO_WHO, CourierScheduleService, hoursLabel, LIVE_WHO } from './courier-schedule.service';
import { shortName } from './names';
import { readySince } from './courier-alerts.service';
import { orderOf } from './task-order';
import { notHandedToWolt } from './wolt-handoff';


/**
 * Вызов курьеров днём по живым признакам (Дом, 13.12.2026).
 *
 * Система сама видит, что готовые заказы ждут курьера, а свободных у раздачи нет,
 * и спрашивает группу админов: «Вызвать курьера? Да / Нет». На «Да» зовёт
 * курьеров и сама принимает первых откликнувшихся — кто раньше ответил,
 * тот быстрее приедет. Задержки продолжаются — через 45 минут спрашивает
 * снова. Пока решает человек: автоматом без «Да» никого не зовём.
 *
 * Тот же вопрос — в группу кассиров, тема «Тревоги», с теми же кнопками
 * (Дом, 14.12.2026): чаще всего решает кассир — она видит, хватает ли
 * курьеров. Решает тот, кто нажал первым, ответ виден в обеих группах.
 *
 * Считаем только заказы в «Готово» (Дом, 18.12.2026): готовящийся заказ
 * курьера ещё не ждёт. Вопрос — когда готовый стоит 15 минут и никто
 * не забирает.
 */

/** Вопрос админам — событие без заказа, в meta всё состояние */
export const LIVE_ASK_EVENT = 'LIVE_CALL_ASK';

export type LiveCallCfg = {
  /** Готовый заказ столько минут никто не забирает — задержка */
  readyMin: number;
  /** Через сколько минут спросить снова, если задержки не прошли */
  repeatMin: number;
  /** Через сколько минут сказать «никто не откликнулся» */
  quietMin: number;
  /**
   * Позже этого времени (минуты от полуночи, местное) не спрашиваем
   * (Дом, 20.12.2026): пока курьер откликнется и доедет — минимум полчаса,
   * а поработать ему надо хотя бы полтора часа до закрытия.
   */
  lastAskMin: number;
};

export const LIVE_CALL_DEFAULTS: LiveCallCfg = {
  readyMin: 15,
  repeatMin: 45,
  quietMin: 15,
  lastAskMin: 19 * 60 + 30,
};

export function liveCallCfg(settings: unknown): LiveCallCfg & { on: boolean } {
  const raw = (((settings ?? {}) as Record<string, any>).couriers ?? {}).liveCall ?? {};
  const num = (v: unknown, d: number) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : d);
  return {
    on: raw.on !== false,
    readyMin: num(raw.readyMin, LIVE_CALL_DEFAULTS.readyMin),
    repeatMin: num(raw.repeatMin, LIVE_CALL_DEFAULTS.repeatMin),
    quietMin: num(raw.quietMin, LIVE_CALL_DEFAULTS.quietMin),
    lastAskMin: num(raw.lastAskMin, LIVE_CALL_DEFAULTS.lastAskMin),
  };
}

/** Минуты от местной полуночи */
export function localMinutes(now: Date, timezone: string): number {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: timezone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    .formatToParts(now);
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? 0);
  return get('hour') * 60 + get('minute');
}

/** Поздно звать: после `lastAskMin` курьер не успеет поработать до закрытия */
export function tooLateToCall(now: Date, timezone: string, cfg: LiveCallCfg): boolean {
  return localMinutes(now, timezone) >= cfg.lastAskMin;
}

/** Готовый заказ: `ageMin` — сколько минут стоит в «Готово» */
export type WaitingOrder = { number: string; ageMin: number };
export type Delay = { late: WaitingOrder[]; oldest: WaitingOrder; waiting: number };

/**
 * Есть ли задержка из-за нехватки курьеров. Курьер ждёт у раздачи — значит,
 * дело не в курьерах (кухня не успевает), звать некого.
 */
export function delayNow(waiting: WaitingOrder[], freeCouriers: number, cfg: LiveCallCfg): Delay | null {
  if (freeCouriers > 0 || waiting.length === 0) return null;
  const sorted = [...waiting].sort((a, b) => b.ageMin - a.ageMin);
  const late = sorted.filter((w) => w.ageMin >= cfg.readyMin);
  if (late.length === 0) return null;
  return { late, oldest: sorted[0], waiting: waiting.length };
}

/** Сколько курьеров звать: на каждые три ждущих заказа — одного, не больше двух */
export function neededFor(d: Delay): number {
  return Math.min(2, Math.max(1, Math.ceil(d.waiting / 3)));
}

export function liveAskText(d: Delay, onShift: number, startHour: number, endHour: number, needed: number): string {
  const orders =
    d.waiting === 1
      ? '1 заказ готов, его никто не забирает'
      : `${d.waiting} ${plural(d.waiting, 'заказ готов', 'заказа готовы', 'заказов готовы')}, их никто не забирает`;
  const oldest =
    d.waiting === 1
      ? `№${esc(d.oldest.number)} стоит готовым ${Math.floor(d.oldest.ageMin)} мин.`
      : `Дольше всех №${esc(d.oldest.number)} — ${Math.floor(d.oldest.ageMin)} мин в «Готово».`;
  return (
    `⏱ <b>${orders}</b>\n` +
    `${oldest} На смене ${onShift}, у раздачи 0.\n\n` +
    `Вызвать ${needed === 1 ? 'курьера' : `${needed} курьеров`} на сегодня с ${startHour}:00 до ${endHour}:00?`
  );
}

function plural(n: number, one: string, few: string, many: string) {
  const m10 = n % 10;
  const m100 = n % 100;
  if (m10 === 1 && m100 !== 11) return one;
  if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return few;
  return many;
}

/** Состояние вопроса в meta события */
export type LiveAskMeta = {
  chatId: string;
  messageId: number;
  text: string;
  startHour: number;
  endHour: number;
  needed: number;
  /** MANUAL — кассир уже вызвал, второй вызов не шлём */
  answer?: 'YES' | 'NO' | 'EXPIRED' | 'MANUAL';
  by?: string;
  callId?: string;
  sent?: number;
  quietReported?: boolean;
  /** Копия для кассы: без кнопок, правится вместе с вопросом */
  copy?: { chatId: string; messageId: number };
};

function askKeyboard(eventId: string, needed: number) {
  return {
    inline_keyboard: [
      [
        { text: needed === 1 ? '✅ Да, вызвать' : `✅ Да, вызвать ${needed}`, callback_data: `${CB_LIVE_YES}${eventId}` },
        { text: '✖ Нет', callback_data: `${CB_LIVE_NO}${eventId}` },
      ],
    ],
  };
}

// ─── Сервис ────────────────────────────────────────────────────────

const CB_LIVE_YES = 'lc:y:';
const CB_LIVE_NO = 'lc:n:';
/** Срочный вызов старше — закрываем: курьер через 3 часа уже не «сейчас» */
const LIVE_CALL_TTL_MS = 3 * 60 * 60_000;

@Injectable()
export class CourierLiveCallService implements OnModuleInit {
  private readonly logger = new Logger(CourierLiveCallService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly telegram: TelegramService,
    private readonly updates: TelegramUpdatesService,
    private readonly schedule: CourierScheduleService,
  ) {}

  onModuleInit() {
    this.updates.register((tenantId, update) => this.onTelegram(tenantId, update));
  }

  @Cron('40 * * * * *', { waitForCompletion: true })
  async tick() {
    try {
      await this.check();
      await this.followUp();
    } catch (e) {
      this.logger.error(`Вызов курьеров днём: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /** Задержка по заведению: готовые заказы ждут курьера, свободных у раздачи нет */
  async delayOf(tenantId: string, cfg: LiveCallCfg, now = new Date()): Promise<{ delay: Delay; onShift: number } | null> {
    const venues = await this.prisma.dispatchDevice.findMany({
      where: { tenantId, isActive: true },
      select: { venueId: true },
      distinct: ['venueId'],
    });
    for (const { venueId } of venues) {
      const [free, onShift, tasks] = await Promise.all([
        this.prisma.courierShift.count({ where: { venueId, endedAt: null, state: 'WAITING' } }),
        this.prisma.courierShift.count({ where: { venueId, endedAt: null } }),
        this.prisma.deliveryTask.findMany({
          where: {
            venueId,
            kind: { in: ['DELIVERY', 'EXTRA_TRIP'] },
            // Готовящиеся не считаем: им курьер ещё не нужен
            status: 'READY',
            createdAt: { gt: new Date(now.getTime() - 12 * 60 * 60_000) },
            // Отдан Wolt — нашего курьера ради него не зовём
            ...notHandedToWolt,
          },
          include: { order: { select: { number: true, createdAt: true, scheduledAt: true } } },
        }),
      ]);
      const waiting = tasks
        .map((t) => {
          const view = orderOf(t);
          const since = readySince({ createdAt: t.createdAt, readyAt: t.readyAt, order: { createdAt: view.createdAt, scheduledAt: view.scheduledAt } });
          return { number: view.number, ageMin: (now.getTime() - since.getTime()) / 60_000 };
        })
        .filter((w) => w.ageMin >= 0);
      const delay = delayNow(waiting, free, cfg);
      if (delay) return { delay, onShift };
    }
    return null;
  }

  async check(now = new Date()) {
    const tenants = await this.prisma.dispatchDevice.findMany({
      where: { isActive: true },
      distinct: ['tenantId'],
      select: { tenantId: true, tenant: { select: { settings: true } } },
    });
    let asked = 0;
    for (const { tenantId, tenant } of tenants) {
      try {
        const cfg = liveCallCfg(tenant.settings);
        if (!cfg.on) continue;
        if (tooLateToCall(now, await this.schedule.timezoneOf(tenantId), cfg)) continue;
        // Спрашиваем не чаще раза в `repeatMin`, что бы ни ответили
        const recent = await this.prisma.deliveryTaskEvent.findFirst({
          where: { tenantId, type: LIVE_ASK_EVENT, at: { gt: new Date(now.getTime() - cfg.repeatMin * 60_000) } },
          select: { id: true },
        });
        if (recent) continue;
        const found = await this.delayOf(tenantId, cfg, now);
        if (!found) continue;
        const hours = await this.schedule.hoursLeftToday(tenantId, now);
        if (!hours) continue;
        // Кассир уже позвал курьеров — не дублируем (Дом, 14.12.2026)
        const manual = await this.freshManualCall(tenantId, hours.date, cfg, now);
        if (manual) {
          await this.noteManual(tenantId, found.delay, found.onShift, manual, now);
          continue;
        }
        if (await this.ask(tenantId, found.delay, found.onShift, hours, now)) asked++;
      } catch (e) {
        this.logger.warn(`Вопрос о вызове курьера: ${e instanceof Error ? e.message : e}`);
      }
    }
    return asked;
  }

  private async ask(
    tenantId: string,
    delay: Delay,
    onShift: number,
    hours: { startHour: number; endHour: number },
    now: Date,
  ) {
    const chatId = await this.telegram.adminChatId(tenantId);
    if (!chatId) return false;
    await this.expireOld(tenantId);
    const needed = neededFor(delay);
    const text = liveAskText(delay, onShift, hours.startHour, hours.endHour, needed);
    const event = await this.prisma.deliveryTaskEvent.create({
      data: { tenantId, type: LIVE_ASK_EVENT, actor: 'SYSTEM', at: now },
    });
    // У кассиров тот же вопрос с кнопками и со звуком — решают обычно они
    const cashier = await this.telegram.cashierTargetChat(tenantId);
    const { error, result } = await this.telegram.call(tenantId, 'sendMessage', {
      chat_id: chatId,
      topic: 'alerts',
      parse_mode: 'HTML',
      ...(cashier && String(cashier) !== String(chatId) ? { disable_notification: true } : {}),
      text,
      reply_markup: askKeyboard(event.id, needed),
    });
    if (error || !result?.message_id) {
      // Не ушло — событие убираем, чтобы спросить на следующей минуте
      await this.prisma.deliveryTaskEvent.delete({ where: { id: event.id } });
      this.logger.warn(`Вопрос о вызове курьера не ушёл: ${error}`);
      return false;
    }
    const copy = await this.copyToCashiers(tenantId, String(chatId), text, askKeyboard(event.id, needed));
    const meta: LiveAskMeta = {
      chatId: String(chatId),
      messageId: result.message_id,
      text,
      startHour: hours.startHour,
      endHour: hours.endHour,
      needed,
      ...(copy ? { copy } : {}),
    };
    await this.prisma.deliveryTaskEvent.update({ where: { id: event.id }, data: { meta } });
    return true;
  }

  /** Вызов кассира на сегодня за последние `repeatMin` минут */
  private async freshManualCall(tenantId: string, date: string, cfg: LiveCallCfg, now: Date) {
    return this.prisma.courierCall.findFirst({
      where: {
        tenantId,
        date,
        closedAt: null,
        createdBy: { notIn: [LIVE_WHO, AUTO_WHO] },
        createdAt: { gt: new Date(now.getTime() - cfg.repeatMin * 60_000) },
      },
      orderBy: { createdAt: 'desc' },
      include: {
        responses: { where: { answer: 'CAN' }, select: { courier: { select: { fullName: true } } } },
      },
    });
  }

  /**
   * Задержки есть, но кассир уже вызвал: пишем в группу без кнопок, что
   * второй вызов не шлём. Событие считается вопросом — следующий не раньше
   * чем через `repeatMin`.
   */
  private async noteManual(
    tenantId: string,
    delay: Delay,
    onShift: number,
    call: { createdBy: string; createdAt: Date; startHour: number; endHour: number; responses: { courier: { fullName: string } }[] },
    now: Date,
  ) {
    const chatId = await this.telegram.adminChatId(tenantId);
    if (!chatId) return;
    await this.expireOld(tenantId);
    const tz = await this.schedule.timezoneOf(tenantId);
    const at = call.createdAt.toLocaleTimeString('ru-RU', { timeZone: tz, hour: '2-digit', minute: '2-digit' });
    const names = call.responses.map((r) => shortName(r.courier.fullName));
    const head = liveAskText(delay, onShift, call.startHour, call.endHour, 1).split('\n\n')[0];
    const text =
      `${head}\n\n` +
      `${esc(call.createdBy)} уже вызвал(а) курьеров в ${at} на ${hoursLabel(call.startHour, call.endHour)}. ` +
      (names.length ? `Откликнулись: ${esc(names.join(', '))}. ` : 'Пока никто не откликнулся. ') +
      'Второй вызов не шлю — если задержки останутся, спрошу снова позже.';
    const { result } = await this.telegram.call(tenantId, 'sendMessage', {
      chat_id: chatId,
      topic: 'alerts',
      parse_mode: 'HTML',
      disable_notification: true,
      text,
    });
    const meta: LiveAskMeta = {
      chatId: String(chatId),
      messageId: result?.message_id ?? 0,
      text,
      startHour: call.startHour,
      endHour: call.endHour,
      needed: 0,
      answer: 'MANUAL',
    };
    await this.prisma.deliveryTaskEvent.create({ data: { tenantId, type: LIVE_ASK_EVENT, actor: 'SYSTEM', at: now, meta } });
  }

  /** Тот же вопрос в группу кассиров, если она своя, а не та же группа админов */
  private async copyToCashiers(tenantId: string, adminChat: string, text: string, keyboard: unknown) {
    const chat = await this.telegram.cashierTargetChat(tenantId);
    if (!chat || String(chat) === adminChat) return null;
    const { error, result } = await this.telegram.call(tenantId, 'sendMessage', {
      chat_id: chat,
      topic: 'alerts',
      parse_mode: 'HTML',
      text,
      reply_markup: keyboard,
    });
    if (error || !result?.message_id) {
      this.logger.warn(`Копия вопроса о вызове кассирам не ушла: ${error}`);
      return null;
    }
    return { chatId: String(chat), messageId: result.message_id as number };
  }

  /** Прошлый вопрос без ответа — кнопки убираем, решение уже не про «сейчас» */
  private async expireOld(tenantId: string) {
    const open = await this.prisma.deliveryTaskEvent.findMany({
      where: { tenantId, type: LIVE_ASK_EVENT },
      orderBy: { at: 'desc' },
      take: 3,
    });
    for (const e of open) {
      const meta = e.meta as LiveAskMeta | null;
      if (!meta || meta.answer) continue;
      await this.prisma.deliveryTaskEvent.update({ where: { id: e.id }, data: { meta: { ...meta, answer: 'EXPIRED' } } });
      await this.edit(tenantId, meta, `${meta.text}\n\n⌛ Без ответа — курьера не вызывали.`);
    }
  }

  /**
   * Отчёты после «Да»: никто не откликнулся за `quietMin` — говорим; старые
   * срочные вызовы закрываем, чтобы не висели у курьеров в приложении.
   */
  async followUp(now = new Date()) {
    const stale = await this.prisma.courierCall.findMany({
      where: { createdBy: LIVE_WHO, closedAt: null, createdAt: { lt: new Date(now.getTime() - LIVE_CALL_TTL_MS) } },
      select: { id: true },
    });
    if (stale.length) {
      await this.prisma.courierCall.updateMany({ where: { id: { in: stale.map((c) => c.id) } }, data: { closedAt: now } });
    }
    const asks = await this.prisma.deliveryTaskEvent.findMany({
      where: { type: LIVE_ASK_EVENT, at: { gt: new Date(now.getTime() - LIVE_CALL_TTL_MS) } },
    });
    for (const e of asks) {
      const meta = e.meta as LiveAskMeta | null;
      if (!meta || meta.answer !== 'YES' || !meta.callId || meta.quietReported) continue;
      const cfg = liveCallCfg(
        (await this.prisma.tenant.findUnique({ where: { id: e.tenantId }, select: { settings: true } }))?.settings,
      );
      const call = await this.prisma.courierCall.findUnique({
        where: { id: meta.callId },
        include: { responses: { select: { answer: true, status: true } } },
      });
      if (!call || !call.createdAt || now.getTime() - call.createdAt.getTime() < cfg.quietMin * 60_000) continue;
      const accepted = call.responses.filter((r) => r.status === 'ACCEPTED').length;
      await this.prisma.deliveryTaskEvent.update({ where: { id: e.id }, data: { meta: { ...meta, quietReported: true } } });
      if (accepted > 0) continue;
      const no = call.responses.filter((r) => r.answer === 'CANNOT').length;
      const quiet =
        `⚠️ <b>На вызов за ${cfg.quietMin} мин никто не откликнулся</b>\n` +
        `Сообщение ушло ${meta.sent ?? 0} курьерам${no ? `, «не смогу» — ${no}` : ''}. Вызов открыт ещё ` +
        `${Math.round(LIVE_CALL_TTL_MS / 3_600_000)} ч. Если задержки останутся — через ${cfg.repeatMin} мин спрошу снова.`;
      await this.telegram.notify(e.tenantId, quiet, 'alerts');
      if (meta.copy) {
        await this.telegram.call(e.tenantId, 'sendMessage', {
          chat_id: meta.copy.chatId,
          topic: 'alerts',
          parse_mode: 'HTML',
          text: quiet,
        });
      }
    }
  }

  // ─── Кнопки в группах админов и кассиров ─────────────────────────

  private async onTelegram(tenantId: string, update: TgUpdate): Promise<boolean> {
    const cb = update.callback_query;
    const data = cb?.data ?? '';
    if (!cb || !(data.startsWith(CB_LIVE_YES) || data.startsWith(CB_LIVE_NO))) return false;
    await this.onButton(tenantId, cb, data.startsWith(CB_LIVE_YES), data.slice(CB_LIVE_YES.length));
    return true;
  }

  async onButton(tenantId: string, cb: TgCallbackQuery, yes: boolean, eventId: string, now = new Date()) {
    const answer = (text: string, alert = false) =>
      this.telegram.call(tenantId, 'answerCallbackQuery', { callback_query_id: cb.id, text, show_alert: alert });
    const chat = await this.telegram.adminChatId(tenantId);
    const cashier = await this.telegram.cashierTargetChat(tenantId);
    const from = String(cb.message?.chat.id ?? '');
    if (!from || ![chat, cashier].some((c) => c && String(c) === from)) {
      return answer('Решают админы и кассиры в своих группах', true);
    }
    const event = await this.prisma.deliveryTaskEvent.findFirst({ where: { id: eventId, tenantId, type: LIVE_ASK_EVENT } });
    const meta = event?.meta as LiveAskMeta | null;
    if (!event || !meta) return answer('Вопрос не найден', true);
    if (meta.answer) return answer('Уже решено', true);
    const who = [cb.from.first_name, cb.from.last_name].filter(Boolean).join(' ') || 'сотрудник';
    const cfg = liveCallCfg((await this.prisma.tenant.findUnique({ where: { id: tenantId }, select: { settings: true } }))?.settings);
    // Ответ фиксируем сразу: второй нажавший увидит «Уже решено»
    const claimed = await this.prisma.deliveryTaskEvent.updateMany({
      where: { id: event.id, meta: { equals: meta } },
      data: { meta: { ...meta, answer: yes ? 'YES' : 'NO', by: who } },
    });
    if (claimed.count === 0) return answer('Уже решено', true);
    if (!yes) {
      await this.edit(tenantId, meta, `${meta.text}\n\n✖ Не вызываем — ${esc(who)}. Если задержки останутся, спрошу через ${cfg.repeatMin} мин.`);
      return answer('Хорошо, не вызываем');
    }
    try {
      // Часы пересчитываем: с вопроса мог пройти час
      const hours = (await this.schedule.hoursLeftToday(tenantId, now)) ?? null;
      if (!hours) throw new Error('До закрытия меньше двух часов — звать поздно');
      // Предыдущие срочные вызовы закрываем: этот их заменяет
      await this.prisma.courierCall.updateMany({
        where: { tenantId, createdBy: LIVE_WHO, closedAt: null },
        data: { closedAt: now },
      });
      const onShift = await this.prisma.courierShift.findMany({
        where: { tenantId, endedAt: null },
        select: { courierId: true },
      });
      const scores = await this.schedule.reliability(tenantId, now);
      const { id, sent } = await this.schedule.call(
        tenantId,
        hours.date,
        hours.startHour,
        hours.endHour,
        meta.needed,
        LIVE_WHO,
        { skip: new Set(onShift.map((s) => s.courierId)), scores },
      );
      const done: LiveAskMeta = { ...meta, answer: 'YES', by: who, callId: id, sent, startHour: hours.startHour, endHour: hours.endHour };
      await this.prisma.deliveryTaskEvent.update({ where: { id: event.id }, data: { meta: done } });
      await this.edit(
        tenantId,
        meta,
        `${meta.text}\n\n✅ Вызываем — ${esc(who)}. Сообщение ушло ${sent} курьерам на сегодня ${hoursLabel(hours.startHour, hours.endHour)}. ` +
          'Кто первым ответит «смогу» — сразу в графике, отпишусь здесь.',
      );
      return answer(sent ? `Вызов ушёл ${sent} курьерам` : 'Свободных курьеров нет', !sent);
    } catch (e) {
      const text = (e as any)?.response?.message ?? (e as Error)?.message ?? String(e);
      // Не получилось — вопрос снова открыт
      await this.prisma.deliveryTaskEvent.update({ where: { id: event.id }, data: { meta } });
      return answer(String(text), true);
    }
  }

  private async edit(tenantId: string, meta: LiveAskMeta, text: string) {
    const { error } = await this.telegram.call(tenantId, 'editMessageText', {
      chat_id: meta.chatId,
      message_id: meta.messageId,
      parse_mode: 'HTML',
      text,
    });
    if (error) this.logger.warn(`Вопрос о вызове не обновился: ${error}`);
    if (!meta.copy) return;
    const copied = await this.telegram.call(tenantId, 'editMessageText', {
      chat_id: meta.copy.chatId,
      message_id: meta.copy.messageId,
      parse_mode: 'HTML',
      text,
    });
    if (copied.error) this.logger.warn(`Копия вопроса у кассиров не обновилась: ${copied.error}`);
  }
}
