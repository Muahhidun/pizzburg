import { BadRequestException, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { Courier } from '@prisma/client';
import { Cron } from '@nestjs/schedule';
import { PrismaService } from '../prisma/prisma.service';
import { esc, TelegramService } from '../telegram/telegram.service';
import { TelegramUpdatesService } from '../telegram/telegram-updates.service';
import { TgCallbackQuery, TgUpdate } from '../telegram/telegram.types';
import { CourierRosterService } from './courier-roster.service';
import { CourierScheduleService } from './courier-schedule.service';
import { localDayStartUtc, localYmd } from './delivery-forecast.service';
import { addDaysYmd } from './forecast';

/**
 * «Вы ещё ездите?» (Дом, 13.12.2026; правила 16.12.2026).
 *
 * Курьеру, который неделю не выходил на смену (или ни разу после
 * одобрения), бот спрашивает, работает ли он ещё, — до трёх раз через
 * 3 дня. «Больше не работаю» или заблокированный бот — сразу в архив.
 * «Да» или молчание — ждём и спрашиваем снова. После третьего вопроса
 * не вышел на смену за 3 дня — в архив при любом ответе. Вышел на смену —
 * счёт с нуля. В группу админов — строка и кнопка «Вернуть»; курьер из
 * архива видит «обратитесь к кассиру».
 */

export type ActivityCfg = { on: boolean; idleDays: number; gapDays: number; rounds: number };

export const ACTIVITY_DEFAULTS: ActivityCfg = { on: true, idleDays: 7, gapDays: 3, rounds: 3 };

export function activityCfg(settings: unknown): ActivityCfg {
  const raw = (((settings ?? {}) as Record<string, any>).couriers ?? {}).activityCheck ?? {};
  const num = (v: unknown, d: number) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : d);
  return {
    on: raw.on !== false,
    idleDays: num(raw.idleDays, ACTIVITY_DEFAULTS.idleDays),
    gapDays: num(raw.gapDays ?? raw.silentDays, ACTIVITY_DEFAULTS.gapDays),
    rounds: num(raw.rounds, ACTIVITY_DEFAULTS.rounds),
  };
}

const DAY = 86_400_000;

/** 2026-12-27 → 27.12 */
const dmy = (ymd: string) => `${ymd.slice(8, 10)}.${ymd.slice(5, 7)}`;

export type IdleCandidate = {
  id: string;
  approvedAt: Date | null;
  createdAt: Date;
  lastShiftAt: Date | null;
  pausedUntil: Date | null;
  activityAskedAt: Date | null;
  activityAnswer?: string | null;
  activityAnsweredAt?: Date | null;
  activityRound?: number;
  /** Сам записался на ближайшие дни (обычная неделя основного — не в счёт) */
  hasPlans: boolean;
};

/**
 * Кого спросить сейчас. Не выходил `idleDays` (новичок — с одобрения), не
 * на паузе (и неделю после паузы — дать выйти), сам не записан на
 * ближайшие дни. Первый вопрос — сразу, следующие — через `gapDays`, всего
 * `rounds`. «Оставить» от админа — месяц не трогаем.
 */
export function shouldAsk(c: IdleCandidate, cfg: ActivityCfg, now: Date): boolean {
  const since = (d: Date | null | undefined) => (d ? (now.getTime() - d.getTime()) / DAY : Infinity);
  const lastSeen = c.lastShiftAt ?? c.approvedAt ?? c.createdAt;
  if (since(lastSeen) < cfg.idleDays) return false;
  if (c.pausedUntil && since(c.pausedUntil) < cfg.idleDays) return false;
  if (c.hasPlans) return false;
  if (c.activityAnswer === 'KEEP' && since(c.activityAnsweredAt) < 30) return false;
  const round = c.activityRound ?? 0;
  if (round >= cfg.rounds) return false;
  if (round === 0) return true;
  if (c.activityAnswer === 'NO') return false;
  return since(c.activityAskedAt) >= cfg.gapDays;
}

/**
 * После вопросов: вышел на смену после вопроса — счёт с нуля; задали все
 * `rounds` вопросов и `gapDays` после последнего смены не было — в архив.
 */
export function afterAsking(c: IdleCandidate, cfg: ActivityCfg, now: Date): 'RESET' | 'ARCHIVE' | null {
  const round = c.activityRound ?? 0;
  if (!round || !c.activityAskedAt) return null;
  if (c.lastShiftAt && c.lastShiftAt > c.activityAskedAt) return 'RESET';
  if (c.activityAnswer === 'KEEP' && (now.getTime() - (c.activityAnsweredAt ?? now).getTime()) / DAY < 30) return null;
  if (round >= cfg.rounds && (now.getTime() - c.activityAskedAt.getTime()) / DAY >= cfg.gapDays) return 'ARCHIVE';
  return null;
}

/** Текст вопроса: второй — напоминание, третий — последний */
export function askText(round: number, rounds: number, name: string): string {
  const where = name ? ` в ${esc(name)}` : '';
  if (round >= rounds) {
    return (
      `Здравствуйте! Последний раз спрашиваем: <b>вы ещё ездите курьером${where}?</b>\n` +
      'Если в ближайшие 3 дня не выйдете на смену, уберём вас из списка курьеров. ' +
      'Захотите вернуться — подойдите к кассиру, восстановим.'
    );
  }
  if (round > 1) {
    return `Здравствуйте! Напоминаем: вы давно не выходили на смену${where}.\n<b>Вы ещё ездите курьером?</b> Ответьте кнопкой.`;
  }
  return (
    `Здравствуйте! Вы давно не выходили на смену${where}.\n` +
    '<b>Вы ещё ездите курьером?</b> Ответьте кнопкой — так мы поймём, звать ли вас на смены.'
  );
}

/** Telegram не доставит никогда: бот заблокирован, аккаунт удалён */
export function isBlocked(error: string | null): boolean {
  return !!error && /blocked|deactivated|chat not found|user is deactivated|403/i.test(error);
}

const CB = {
  yes: 'act:y',
  pause: 'act:p', // act:p — спросить срок, act:p:14 — пауза на 14 дней
  no: 'act:n',
  archive: 'act:arc:',
  keep: 'act:keep:',
  /** Снять «основной» — из тревоги «основной пропускает смены» */
  uncore: 'act:unc:',
  /** Вернуть из архива */
  restore: 'act:ret:',
};

/** Курьер из архива стучался в приложение */
export const KNOCK_EVENT = 'ARCHIVED_KNOCK';

const PAUSES: [string, number][] = [
  ['2 недели', 14],
  ['Месяц', 30],
  ['2 месяца', 60],
];

export function ago(d: Date | null, now: Date): string {
  if (!d) return 'смен не было';
  const days = Math.floor((now.getTime() - d.getTime()) / DAY);
  return `последняя смена ${d.toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit', timeZone: 'Asia/Almaty' })} (${days} дн. назад)`;
}

@Injectable()
export class CourierActivityService implements OnModuleInit {
  private readonly logger = new Logger(CourierActivityService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly telegram: TelegramService,
    private readonly updates: TelegramUpdatesService,
    private readonly roster: CourierRosterService,
    private readonly schedule: CourierScheduleService,
  ) {}

  onModuleInit() {
    this.updates.register((tenantId, update) => this.onTelegram(tenantId, update));
  }

  /** Днём, в 12:00 по Экибастузу: не будим и не пишем ночью */
  @Cron('0 0 7 * * *', { timeZone: 'UTC' })
  async daily() {
    const tenants = await this.prisma.courier.findMany({ where: { status: 'ACTIVE' }, distinct: ['tenantId'], select: { tenantId: true } });
    for (const { tenantId } of tenants) {
      try {
        await this.sweep(tenantId);
        await this.askIdle(tenantId);
      } catch (e) {
        this.logger.warn(`Опрос курьеров не прошёл: ${e instanceof Error ? e.message : e}`);
      }
    }
  }

  private async cfg(tenantId: string) {
    const t = await this.prisma.tenant.findUnique({ where: { id: tenantId }, select: { settings: true, name: true } });
    const settings = (t?.settings ?? {}) as Record<string, any>;
    return { cfg: activityCfg(settings), timezone: (settings.timezone as string) ?? 'Asia/Almaty', name: t?.name ?? '' };
  }

  /** Кого спросили бы сейчас — для проверки перед выкладкой и в отчёт */
  async candidates(tenantId: string, now = new Date()) {
    const { cfg, timezone } = await this.cfg(tenantId);
    const today = localYmd(now, timezone);
    const couriers = await this.prisma.courier.findMany({
      where: { tenantId, status: 'ACTIVE' },
      select: {
        id: true,
        fullName: true,
        telegramUserId: true,
        approvedAt: true,
        createdAt: true,
        pausedUntil: true,
        activityAskedAt: true,
        activityAnswer: true,
        activityAnsweredAt: true,
        activityRound: true,
      },
    });
    const ids = couriers.map((c) => c.id);
    const [last, plans, open] = await Promise.all([
      this.prisma.courierShift.groupBy({ by: ['courierId'], where: { courierId: { in: ids } }, _max: { startedAt: true } }),
      this.prisma.courierScheduleEntry.findMany({
        // Обычная неделя основного — не план: её ставит система, а не курьер
        // (Аллаберген с 29.11 не ездил, а шаблон держал его «в графике»)
        where: {
          courierId: { in: ids },
          date: { gte: today, lte: addDaysYmd(today, 7) },
          status: { in: ['SIGNED', 'CONFIRMED'] },
          source: { not: 'TEMPLATE' },
        },
        select: { courierId: true },
      }),
      this.prisma.courierShift.findMany({ where: { courierId: { in: ids }, endedAt: null }, select: { courierId: true } }),
    ]);
    const planned = new Set([...plans, ...open].map((p) => p.courierId));
    return couriers
      .map((c) => ({ ...c, lastShiftAt: last.find((l) => l.courierId === c.id)?._max.startedAt ?? null, hasPlans: planned.has(c.id) }))
      .filter((c) => shouldAsk(c, cfg, now));
  }

  async askIdle(tenantId: string, now = new Date()) {
    const { cfg, name } = await this.cfg(tenantId);
    if (!cfg.on) return { asked: 0, blocked: 0 };
    let asked = 0;
    let blocked = 0;
    for (const c of await this.candidates(tenantId, now)) {
      const round = (c.activityRound ?? 0) + 1;
      const { error } = await this.telegram.call(tenantId, 'sendMessage', {
        chat_id: c.telegramUserId,
        parse_mode: 'HTML',
        text: askText(round, cfg.rounds, name),
        reply_markup: {
          inline_keyboard: [
            [{ text: '✅ Да, езжу', callback_data: CB.yes }],
            [{ text: '⏸ Сейчас не могу, вернусь позже', callback_data: CB.pause }],
            [{ text: '✖ Больше не езжу', callback_data: CB.no }],
          ],
        },
      });
      if (error && !isBlocked(error)) {
        this.logger.warn(`Курьеру ${c.id} вопрос не ушёл: ${error}`);
        continue;
      }
      await this.prisma.courier.update({
        where: { id: c.id },
        data: {
          activityAskedAt: now,
          activityRound: round,
          activityAnswer: error ? 'BLOCKED' : null,
          activityAnsweredAt: error ? now : null,
        },
      });
      if (error) {
        blocked++;
        await this.archive(tenantId, c.id, `заблокировал бота или удалил Telegram — ${ago(c.lastShiftAt, now)}`, false);
      } else asked++;
    }
    return { asked, blocked };
  }

  /**
   * Каждый день перед вопросами: кто вышел на смену после вопроса — счёт с
   * нуля; кому задали все вопросы и он так и не вышел — в архив.
   */
  async sweep(tenantId: string, now = new Date()) {
    const { cfg } = await this.cfg(tenantId);
    if (!cfg.on) return { reset: 0, archived: 0 };
    const asked = await this.prisma.courier.findMany({
      where: { tenantId, status: 'ACTIVE', activityRound: { gt: 0 } },
      select: {
        id: true,
        approvedAt: true,
        createdAt: true,
        pausedUntil: true,
        activityAskedAt: true,
        activityAnswer: true,
        activityAnsweredAt: true,
        activityRound: true,
      },
    });
    let reset = 0;
    let archived = 0;
    for (const c of asked) {
      const last = await this.prisma.courierShift.findFirst({ where: { courierId: c.id }, orderBy: { startedAt: 'desc' }, select: { startedAt: true } });
      const what = afterAsking({ ...c, lastShiftAt: last?.startedAt ?? null, hasPlans: false }, cfg, now);
      if (what === 'RESET') {
        await this.prisma.courier.update({
          where: { id: c.id },
          data: { activityRound: 0, activityAnswer: 'YES', activityAnsweredAt: last!.startedAt },
        });
        reset++;
      } else if (what === 'ARCHIVE') {
        const said = c.activityAnswer === 'YES' ? 'отвечал «езжу», но' : 'не отвечал и';
        if (await this.archive(tenantId, c.id, `${cfg.rounds} раза спросили «вы ещё ездите?» — ${said} не вышел на смену; ${ago(last?.startedAt ?? null, now)}`, true)) {
          archived++;
        }
      }
    }
    return { reset, archived };
  }

  /**
   * В архив без вопросов админам (Дом, 16.12.2026). Курьеру — как вернуться,
   * в группу — строка и «Вернуть». Не вышло (наличные, открытая смена) —
   * спрашиваем админов, как раньше.
   */
  async archive(tenantId: string, courierId: string, why: string, tellCourier: boolean) {
    const c = await this.prisma.courier.findFirst({ where: { id: courierId, tenantId }, select: { fullName: true, telegramUserId: true, status: true } });
    if (!c || c.status !== 'ACTIVE') return false;
    try {
      await this.roster.remove(tenantId, courierId, 'система: не ездит');
    } catch (e) {
      const reason = String((e as any)?.response?.message ?? (e as Error)?.message ?? e);
      await this.suggestArchive(tenantId, courierId, `❔ <b>${esc(c.fullName)}</b> — ${esc(why)}. Сам в архив не убрал: ${esc(reason)}.`);
      return false;
    }
    if (tellCourier) {
      await this.telegram.call(tenantId, 'sendMessage', {
        chat_id: c.telegramUserId,
        parse_mode: 'HTML',
        text: 'Мы убрали вас из списка курьеров: вы давно не выходили на смены. Захотите вернуться — подойдите к кассиру или напишите администратору, восстановим.',
      });
    }
    const chat = await this.telegram.adminChatId(tenantId);
    if (chat) {
      await this.telegram.call(tenantId, 'sendMessage', {
        chat_id: chat,
        topic: 'couriers',
        parse_mode: 'HTML',
        disable_notification: true,
        text: `🗄 <b>${esc(c.fullName)}</b> — в архиве: ${esc(why)}.`,
        reply_markup: { inline_keyboard: [[{ text: '↩️ Вернуть', callback_data: `${CB.restore}${courierId}` }]] },
      });
    }
    return true;
  }

  private async suggestArchive(tenantId: string, courierId: string, text: string) {
    const chat = await this.telegram.adminChatId(tenantId);
    if (!chat) return;
    await this.telegram.call(tenantId, 'sendMessage', {
      chat_id: chat,
      topic: 'couriers',
      parse_mode: 'HTML',
      disable_notification: true,
      text: `${text}\nМожно убрать в архив — вернуть оттуда можно в «Кассе» → «Курьеры».`,
      reply_markup: {
        inline_keyboard: [
          [
            { text: '🗄 В архив', callback_data: `${CB.archive}${courierId}` },
            { text: 'Оставить', callback_data: `${CB.keep}${courierId}` },
          ],
        ],
      },
    });
  }

  /**
   * Курьер из архива открыл приложение или отсканировал QR (Дом, 16.12.2026):
   * в группу админов «вернуть?» с кнопкой. Не чаще раза в 6 часов.
   */
  async archivedKnock(tenantId: string, courierId: string, now = new Date()) {
    const c = await this.prisma.courier.findFirst({ where: { id: courierId, tenantId, status: 'DISABLED' }, select: { fullName: true, phone: true } });
    if (!c) return false;
    const seen = await this.prisma.deliveryTaskEvent.findFirst({
      where: { tenantId, courierId, type: KNOCK_EVENT, at: { gte: new Date(now.getTime() - 6 * 3_600_000) } },
      select: { id: true },
    });
    if (seen) return false;
    await this.prisma.deliveryTaskEvent.create({ data: { tenantId, courierId, type: KNOCK_EVENT, actor: 'SYSTEM' } });
    const chat = await this.telegram.adminChatId(tenantId);
    if (!chat) return false;
    await this.telegram.call(tenantId, 'sendMessage', {
      chat_id: chat,
      topic: 'couriers',
      parse_mode: 'HTML',
      text:
        `🔒 <b>${esc(c.fullName)}</b> в архиве, но открыл приложение курьера — видимо, хочет выйти на смену.` +
        (c.phone ? `\nТелефон: ${esc(c.phone)}` : ''),
      reply_markup: { inline_keyboard: [[{ text: '↩️ Вернуть', callback_data: `${CB.restore}${courierId}` }]] },
    });
    return true;
  }

  // ─── Кнопки ──────────────────────────────────────────────────────

  private async onTelegram(tenantId: string, update: TgUpdate): Promise<boolean> {
    const cb = update.callback_query;
    const data = cb?.data ?? '';
    if (!cb || !data.startsWith('act:')) return false;
    const admin = (
      [
        [CB.archive, 'ARCHIVE'],
        [CB.keep, 'KEEP'],
        [CB.uncore, 'UNCORE'],
        [CB.restore, 'RESTORE'],
      ] as const
    ).find(([prefix]) => data.startsWith(prefix));
    if (admin) {
      await this.onAdminButton(tenantId, cb, admin[1], data.slice(admin[0].length));
    } else {
      await this.onCourierButton(tenantId, cb, data);
    }
    return true;
  }

  async onCourierButton(tenantId: string, cb: TgCallbackQuery, data: string, now = new Date()) {
    const answer = (text?: string) => this.telegram.call(tenantId, 'answerCallbackQuery', { callback_query_id: cb.id, ...(text ? { text } : {}) });
    const courier = await this.prisma.courier.findFirst({ where: { tenantId, telegramUserId: String(cb.from.id), status: 'ACTIVE' } });
    if (!courier) return answer('Вопрос уже не актуален');
    const edit = (text: string, keyboard?: unknown) =>
      this.telegram.call(tenantId, 'editMessageText', {
        chat_id: cb.message?.chat.id,
        message_id: cb.message?.message_id,
        parse_mode: 'HTML',
        text,
        ...(keyboard ? { reply_markup: { inline_keyboard: keyboard } } : {}),
      });
    const save = (activityAnswer: string, extra: Record<string, unknown> = {}) =>
      this.prisma.courier.update({ where: { id: courier.id }, data: { activityAnswer, activityAnsweredAt: now, ...extra } });

    if (data === CB.yes) {
      await save('YES');
      await edit('Спасибо! Ждём вас на сменах. Записаться можно в приложении — кнопка «Открыть» в сообщениях бота.');
      return answer();
    }
    if (data === CB.pause) {
      await edit('Хорошо. <b>Через сколько примерно сможете выходить?</b> До этого не будем звать на смены.', [
        PAUSES.map(([label, days]) => ({ text: label, callback_data: `${CB.pause}:${days}` })),
      ]);
      return answer();
    }
    if (data.startsWith(`${CB.pause}:`)) {
      const days = Number(data.slice(CB.pause.length + 1));
      if (!PAUSES.some(([, d]) => d === days)) return answer();
      const { timezone } = await this.cfg(tenantId);
      const until = addDaysYmd(localYmd(now, timezone), days - 1);
      await this.roster.pause(tenantId, courier.id, until, 'курьер', now);
      await save('PAUSE', { activityRound: 0 });
      const back = new Date(localDayStartUtc(addDaysYmd(until, 1), timezone)).toLocaleDateString('ru-RU', {
        day: '2-digit',
        month: '2-digit',
        timeZone: timezone,
      });
      await edit(`Договорились: до ${back} звать не будем. Сможете раньше — просто запишитесь на смену в приложении.`);
      await this.telegram.notify(tenantId, `⏸ <b>${esc(courier.fullName)}</b> сам ответил: сейчас не может, пауза до ${back}. Вызовы ему не идут.`, 'couriers', { silent: true });
      return answer();
    }
    if (data === CB.no) {
      await save('NO');
      await edit('Спасибо, что предупредили! Захотите вернуться — подойдите к кассиру или напишите администратору, восстановим.');
      const last = await this.prisma.courierShift.findFirst({ where: { courierId: courier.id }, orderBy: { startedAt: 'desc' }, select: { startedAt: true } });
      // «Больше не езжу» — сразу в архив (Дом, 16.12.2026)
      await this.archive(tenantId, courier.id, `сам ответил, что больше не ездит — ${ago(last?.startedAt ?? null, now)}`, false);
      return answer();
    }
    return answer();
  }

  async onAdminButton(tenantId: string, cb: TgCallbackQuery, action: 'ARCHIVE' | 'KEEP' | 'UNCORE' | 'RESTORE', courierId: string) {
    const answer = (text: string, alert = false) =>
      this.telegram.call(tenantId, 'answerCallbackQuery', { callback_query_id: cb.id, text, show_alert: alert });
    const chat = await this.telegram.adminChatId(tenantId);
    if (!chat || String(cb.message?.chat.id) !== String(chat)) return answer('Решает группа админов', true);
    const courier = await this.prisma.courier.findFirst({ where: { id: courierId, tenantId } });
    if (!courier) return answer('Курьер не найден', true);
    const who = [cb.from.first_name, cb.from.last_name].filter(Boolean).join(' ') || 'админ';
    const done = (line: string) =>
      this.telegram.call(tenantId, 'editMessageText', {
        chat_id: cb.message?.chat.id,
        message_id: cb.message?.message_id,
        parse_mode: 'HTML',
        text: `${cb.message?.text ? esc(cb.message.text.split('\nМожно убрать')[0]) : esc(courier.fullName)}\n\n${line}`,
      });
    const fail = (e: unknown) => answer(String((e as any)?.response?.message ?? (e as Error)?.message ?? e), true);
    if (action === 'KEEP') {
      if (courier.status === 'ACTIVE') {
        await this.prisma.courier.update({ where: { id: courier.id }, data: { activityAnswer: 'KEEP', activityAnsweredAt: new Date(), activityRound: 0 } });
      }
      await done(`✔ Оставили — ${esc(who)}`);
      return answer('Оставили');
    }
    if (action === 'RESTORE') {
      if (courier.status !== 'DISABLED') {
        await done('✔ Уже не в архиве');
        return answer('Уже не в архиве');
      }
      try {
        await this.restore(tenantId, courier.id);
      } catch (e) {
        return fail(e);
      }
      await this.prisma.courier.update({ where: { id: courier.id }, data: { activityRound: 0 } });
      await this.telegram.call(tenantId, 'sendMessage', {
        chat_id: courier.telegramUserId,
        parse_mode: 'HTML',
        text: 'Вас вернули в список курьеров — можно выходить на смены. Запишитесь в график в приложении.',
      });
      await done(`↩️ Вернули — ${esc(who)}`);
      return answer('Вернули');
    }
    if (action === 'UNCORE') {
      if (!courier.isCore) {
        await done('✔ Уже не основной');
        return answer('Уже не основной');
      }
      try {
        await this.schedule.setCore(tenantId, courier.id, false, null);
      } catch (e) {
        return fail(e);
      }
      await done(`✔ Больше не основной, обычная неделя снята — ${esc(who)}`);
      return answer('Сняли «основной»');
    }
    if (courier.status === 'DISABLED') {
      await done(`🗄 Уже в архиве`);
      return answer('Уже в архиве');
    }
    try {
      await this.roster.remove(tenantId, courier.id, who);
    } catch (e) {
      return fail(e);
    }
    await done(`🗄 В архиве — ${esc(who)}. Вернуть: «Касса» → «Курьеры» → «Архив».`);
    return answer('Убрали в архив');
  }

  // ─── Из приложения курьера ───────────────────────────────────────

  /**
   * Курьер сам ставит паузу на `days` дней или снимает её (`null`).
   * Админам — одна строка в группу, чтобы знали, кого не ждать.
   */
  async selfPause(tenantId: string, courier: Courier, days: number | null, now = new Date()) {
    if (days !== null) {
      const open = await this.prisma.courierShift.count({ where: { courierId: courier.id, endedAt: null } });
      if (open) throw new BadRequestException('Сначала закончите смену');
    }
    const { timezone } = await this.cfg(tenantId);
    const until = days === null ? null : addDaysYmd(localYmd(now, timezone), days - 1);
    const r = await this.pause(tenantId, courier.id, until, 'курьер');
    if (days !== null) {
      await this.prisma.courier.update({ where: { id: courier.id }, data: { activityAnswer: 'PAUSE', activityAnsweredAt: now } });
    }
    const name = esc(courier.fullName);
    await this.telegram.notify(
      tenantId,
      until
        ? `⏸ <b>${name}</b> поставил себя на паузу по ${dmy(until)} включительно — не зовём.`
        : `▶️ <b>${name}</b> снял паузу — снова может выходить.`, 'couriers', { silent: true },
    );
    return r;
  }

  async newsSeen(courierId: string, id: string) {
    await this.prisma.courier.update({ where: { id: courierId }, data: { newsSeen: id } });
    return { ok: true };
  }

  // ─── Из «Кассы» ──────────────────────────────────────────────────

  async restore(tenantId: string, courierId: string) {
    const r = await this.roster.restore(tenantId, courierId);
    if (r.isCore) await this.schedule.applyTemplates(tenantId, courierId);
    return { ok: true };
  }

  async pause(tenantId: string, courierId: string, until: string | null, who: string) {
    const r = await this.roster.pause(tenantId, courierId, until, who);
    // Пауза снята — обычная неделя основного курьера встаёт сразу
    if (until === null && r.isCore) await this.schedule.applyTemplates(tenantId, courierId);
    return { ok: true, pausedUntil: r.pausedUntil };
  }
}
