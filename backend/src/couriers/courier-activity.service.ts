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
 * «Вы ещё работаете?» (Дом, 13.12.2026).
 *
 * Курьеру, который больше недели не выходил на смену, бот один раз
 * спрашивает: работает ли он ещё. «Больше не работаю» — владельцу приходит
 * «можно в архив» с кнопкой. «Сейчас не могу» — пауза, звать не будем.
 * Не ответил за три дня или заблокировал бота — тоже сообщаем владельцу.
 * Сами никого не удаляем: решает человек, и из архива можно вернуть.
 * Спрашиваем не чаще раза в 30 дней — чтобы не спамить.
 */

export type ActivityCfg = { on: boolean; idleDays: number; repeatDays: number; silentDays: number };

export const ACTIVITY_DEFAULTS: ActivityCfg = { on: true, idleDays: 7, repeatDays: 30, silentDays: 3 };

export function activityCfg(settings: unknown): ActivityCfg {
  const raw = (((settings ?? {}) as Record<string, any>).couriers ?? {}).activityCheck ?? {};
  const num = (v: unknown, d: number) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : d);
  return {
    on: raw.on !== false,
    idleDays: num(raw.idleDays, ACTIVITY_DEFAULTS.idleDays),
    repeatDays: num(raw.repeatDays, ACTIVITY_DEFAULTS.repeatDays),
    silentDays: num(raw.silentDays, ACTIVITY_DEFAULTS.silentDays),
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
  hasPlans: boolean;
};

/**
 * Кого спросить. Не выходил `idleDays` (новичок — с одобрения), не на паузе
 * (и неделя после паузы — дать выйти), не записан на ближайшие дни, не
 * спрашивали `repeatDays`.
 */
export function shouldAsk(c: IdleCandidate, cfg: ActivityCfg, now: Date): boolean {
  const since = (d: Date | null) => (d ? (now.getTime() - d.getTime()) / DAY : Infinity);
  const lastSeen = c.lastShiftAt ?? c.approvedAt ?? c.createdAt;
  if (since(lastSeen) < cfg.idleDays) return false;
  if (c.pausedUntil && since(c.pausedUntil) < cfg.idleDays) return false;
  if (c.hasPlans) return false;
  return since(c.activityAskedAt) >= cfg.repeatDays;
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
};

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
        await this.reportSilent(tenantId);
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
      select: { id: true, fullName: true, telegramUserId: true, approvedAt: true, createdAt: true, pausedUntil: true, activityAskedAt: true },
    });
    const ids = couriers.map((c) => c.id);
    const [last, plans, open] = await Promise.all([
      this.prisma.courierShift.groupBy({ by: ['courierId'], where: { courierId: { in: ids } }, _max: { startedAt: true } }),
      this.prisma.courierScheduleEntry.findMany({
        where: { courierId: { in: ids }, date: { gte: today, lte: addDaysYmd(today, 7) }, status: { in: ['SIGNED', 'CONFIRMED'] } },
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
      const { error } = await this.telegram.call(tenantId, 'sendMessage', {
        chat_id: c.telegramUserId,
        parse_mode: 'HTML',
        text:
          `Здравствуйте! Вы давно не выходили на смену${name ? ` в ${esc(name)}` : ''}.\n` +
          '<b>Вы ещё работаете курьером?</b> Ответьте кнопкой — так мы поймём, звать ли вас на смены.',
        reply_markup: {
          inline_keyboard: [
            [{ text: '✅ Да, работаю', callback_data: CB.yes }],
            [{ text: '⏸ Сейчас не могу, вернусь позже', callback_data: CB.pause }],
            [{ text: '✖ Больше не работаю', callback_data: CB.no }],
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
          activityAnswer: error ? 'BLOCKED' : null,
          activityAnsweredAt: error ? now : null,
        },
      });
      if (error) {
        blocked++;
        await this.suggestArchive(tenantId, c.id, `🚫 <b>${esc(c.fullName)}</b> заблокировал бота или удалил Telegram — ${ago(c.lastShiftAt, now)}. Вызовы до него не доходят.`);
      } else asked++;
    }
    return { asked, blocked };
  }

  /** Не ответил за `silentDays` — сообщаем владельцу один раз */
  async reportSilent(tenantId: string, now = new Date()) {
    const { cfg } = await this.cfg(tenantId);
    const silent = await this.prisma.courier.findMany({
      where: {
        tenantId,
        status: 'ACTIVE',
        activityAnswer: null,
        activityAskedAt: { lte: new Date(now.getTime() - cfg.silentDays * DAY) },
      },
      select: { id: true, fullName: true },
    });
    for (const c of silent) {
      // Вышел на смену после вопроса — ответ не нужен
      const last = await this.prisma.courierShift.findFirst({ where: { courierId: c.id }, orderBy: { startedAt: 'desc' }, select: { startedAt: true } });
      const asked = (await this.prisma.courier.findUnique({ where: { id: c.id }, select: { activityAskedAt: true } }))?.activityAskedAt;
      if (last && asked && last.startedAt > asked) {
        await this.prisma.courier.update({ where: { id: c.id }, data: { activityAnswer: 'YES', activityAnsweredAt: last.startedAt } });
        continue;
      }
      await this.prisma.courier.update({ where: { id: c.id }, data: { activityAnswer: 'SILENT', activityAnsweredAt: now } });
      await this.suggestArchive(
        tenantId,
        c.id,
        `❔ <b>${esc(c.fullName)}</b> ${cfg.silentDays} дня не отвечает на «Вы ещё работаете?» — ${ago(last?.startedAt ?? null, now)}. ` +
          'Возможно, сообщения не читает.',
      );
    }
  }

  private async suggestArchive(tenantId: string, courierId: string, text: string) {
    const chat = await this.telegram.adminChatId(tenantId);
    if (!chat) return;
    await this.telegram.call(tenantId, 'sendMessage', {
      chat_id: chat,
      topic: 'couriers',
      parse_mode: 'HTML',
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

  // ─── Кнопки ──────────────────────────────────────────────────────

  private async onTelegram(tenantId: string, update: TgUpdate): Promise<boolean> {
    const cb = update.callback_query;
    const data = cb?.data ?? '';
    if (!cb || !data.startsWith('act:')) return false;
    if (data.startsWith(CB.archive) || data.startsWith(CB.keep)) {
      await this.onAdminButton(tenantId, cb, data.startsWith(CB.archive), data.slice(data.lastIndexOf(':') + 1));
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
      await save('PAUSE');
      const back = new Date(localDayStartUtc(addDaysYmd(until, 1), timezone)).toLocaleDateString('ru-RU', {
        day: '2-digit',
        month: '2-digit',
        timeZone: timezone,
      });
      await edit(`Договорились: до ${back} звать не будем. Сможете раньше — просто запишитесь на смену в приложении.`);
      await this.telegram.notify(tenantId, `⏸ <b>${esc(courier.fullName)}</b> сам ответил: сейчас не может, пауза до ${back}. Вызовы ему не идут.`, 'couriers');
      return answer();
    }
    if (data === CB.no) {
      await save('NO');
      await edit('Спасибо, что предупредили! Если захотите вернуться — напишите нам, восстановим.');
      const last = await this.prisma.courierShift.findFirst({ where: { courierId: courier.id }, orderBy: { startedAt: 'desc' }, select: { startedAt: true } });
      await this.suggestArchive(tenantId, courier.id, `✖ <b>${esc(courier.fullName)}</b> ответил, что больше не работает — ${ago(last?.startedAt ?? null, now)}.`);
      return answer();
    }
    return answer();
  }

  async onAdminButton(tenantId: string, cb: TgCallbackQuery, archive: boolean, courierId: string) {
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
    if (!archive) {
      if (courier.status === 'ACTIVE') {
        await this.prisma.courier.update({ where: { id: courier.id }, data: { activityAnswer: 'KEEP', activityAnsweredAt: new Date() } });
      }
      await done(`✔ Оставили — ${esc(who)}`);
      return answer('Оставили');
    }
    if (courier.status === 'DISABLED') {
      await done(`🗄 Уже в архиве`);
      return answer('Уже в архиве');
    }
    try {
      await this.roster.remove(tenantId, courier.id, who);
    } catch (e) {
      return answer(String((e as any)?.response?.message ?? (e as Error)?.message ?? e), true);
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
        : `▶️ <b>${name}</b> снял паузу — снова может выходить.`, 'couriers',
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
