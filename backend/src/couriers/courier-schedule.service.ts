import { BadRequestException, Injectable, Logger, NotFoundException, OnModuleInit } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { Prisma } from '@prisma/client';
import { AvailabilityService } from '../availability/availability.service';
import { PrismaService } from '../prisma/prisma.service';
import { esc, TelegramService } from '../telegram/telegram.service';
import { TelegramUpdatesService } from '../telegram/telegram-updates.service';
import { TgCallbackQuery, TgUpdate } from '../telegram/telegram.types';
import { AssignmentService, courierAppUrl } from './assignment.service';
import { CourierActorValue } from './courier-auth.guard';
import { DeliveryForecastService, localDayStartUtc, localYmd } from './delivery-forecast.service';
import { addDaysYmd, courierHours } from './forecast';
import { Candidate, gapSpans, hoursList, LOW_RELIABILITY, planDay, reliabilityScore } from './auto-schedule';
import { shortName } from './names';
import { cashierAppUrl } from '../cashiers/cashier-registration.service';

/**
 * График курьеров (Дом, 28.11.2026).
 *
 * Курьер в своём приложении отмечает на неделю вперёд, в какие дни и с
 * какого по какой час выйдет. Записывается вслепую: чужих записей не видит,
 * чтобы не решать «там уже трое, не пойду». Кассир в «Кассе» видит по
 * часам «нужно / записались», переводит в график или в запас и, если не
 * хватает, жмёт «Вызвать курьеров»: курьерам уходит предложение, их ответы
 * видны в «Кассе», кассир принимает или отклоняет.
 *
 * Курьер из графика при «Я на месте» встаёт в очереди впереди тех, кто
 * пришёл без записи.
 */

const DEFAULT_TIMEZONE = 'Asia/Almaty';
const HORIZON_DAYS = 7;
const ACTIVE = ['SIGNED', 'CONFIRMED'];
/** Кто решает в автографике и чьи вызовы система принимает сама */
export const AUTO_WHO = 'Система';
/** Срочный вызов днём (задержки): отклики принимаются сразу, без прогноза */
/**
 * Не на паузе (Дом, 13.12.2026): курьер разбил машину или занят — его не
 * зовём, не напоминаем и не ставим в график, пока пауза не кончится.
 */
export function notPaused(now = new Date()): Prisma.CourierWhereInput {
  return { OR: [{ pausedUntil: null }, { pausedUntil: { lte: now } }] };
}

export const LIVE_WHO = 'Система: задержки';
/** Курьеру ушло мягкое предупреждение о надёжности */
export const RELIABILITY_EVENT = 'RELIABILITY_WARN';
/** Был в графике и за весь день не вышел */
export const MISSED_EVENT = 'NO_SHOW_DAY';
/** Админам ушло «основной пропускает смены» */
export const CORE_ALERT_EVENT = 'CORE_MISSED_ALERT';
/** Сколько пропусков за 14 дней — повод спросить админов про основного */
export const CORE_MISSED_LIMIT = 2;
/** Курьеру ушло «через полчаса смена» */
export const SOON_EVENT = 'SHIFT_SOON';
/** За сколько минут до начала часов напоминаем о смене */
export const SOON_MIN = 30;
const CB_YES = 'sc:y:';
const CB_NO = 'sc:n:';
const CB_DAY_YES = 'sd:y:';
const CB_DAY_NO = 'sd:n:';
const CB_SOON_GO = 'ss:y:';
const CB_SOON_NO = 'ss:n:';
const CB_LATE_GO = 'sl:y:';
const CB_LATE_NO = 'sl:n:';
const CB_CORE_YES = 'cs:y:';
const CB_CORE_NO = 'cs:n:';
/** Основные ставят себе график сами — на месяц вперёд (Дом, 11.12.2026) */
const CORE_HORIZON_DAYS = 31;
/** График кончается через столько дней — напоминаем поставить следующий */
const CORE_REMIND_DAYS = 2;
export const CORE_REMIND_EVENT = 'SCHEDULE_REMIND';
/** Пометка записи основного: отправлена админам, ждёт решения */
const SENT_TO_ADMINS = 'отправлено админам';
const WEEKDAY_KEYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const;
export type WeekTemplate = Partial<Record<(typeof WEEKDAY_KEYS)[number], [number, number]>>;

/** Обычная неделя из настроек: только корректные дни, от двух часов */
export function parseTemplate(raw: unknown): WeekTemplate {
  const out: WeekTemplate = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const k of WEEKDAY_KEYS) {
    const v = (raw as any)[k];
    if (Array.isArray(v) && v.length === 2) {
      const [a, b] = v.map(Number);
      if (Number.isInteger(a) && Number.isInteger(b) && a >= 0 && b <= 24 && b - a >= 2) out[k] = [a, b];
    }
  }
  return out;
}

export const weekdayKey = (ymd: string) => WEEKDAY_KEYS[new Date(`${ymd}T00:00:00Z`).getUTCDay()];

/**
 * Смены по кругу (Дом, 07.12.2026): «2 через 2» и подобные — дни недели
 * у такого курьера каждую неделю сдвигаются. `from` — первый рабочий день.
 */
export type CycleTemplate = { from: string; on: number; off: number; start: number; end: number };

export function parseCycle(raw: unknown): CycleTemplate | null {
  const c = (raw as any)?.cycle;
  if (!c || typeof c !== 'object') return null;
  const from = String(c.from ?? '');
  const [on, off, start, end] = [c.on, c.off, c.start, c.end].map(Number);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from)) return null;
  if (![on, off].every((n) => Number.isInteger(n) && n >= 1 && n <= 14)) return null;
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end > 24 || end - start < 2) return null;
  return { from, on, off, start, end };
}

const daysBetween = (a: string, b: string) =>
  Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);

/** Часы основного курьера на дату по его шаблону: смены по кругу или дни недели */
export function templateHours(raw: unknown, ymd: string): [number, number] | null {
  const cycle = parseCycle(raw);
  if (cycle) {
    const period = cycle.on + cycle.off;
    const k = ((daysBetween(cycle.from, ymd) % period) + period) % period;
    return k < cycle.on ? [cycle.start, cycle.end] : null;
  }
  return parseTemplate(raw)[weekdayKey(ymd)] ?? null;
}
const WD = ['вс', 'пн', 'вт', 'ср', 'чт', 'пт', 'сб'];

export const dayLabel = (ymd: string) =>
  `${WD[new Date(`${ymd}T00:00:00Z`).getUTCDay()]} ${ymd.slice(8, 10)}.${ymd.slice(5, 7)}`;
export const hoursLabel = (start: number, end: number) => `${start}:00–${end}:00`;

/** Через сколько минут после начала записи курьер без смены — «не пришёл» */
export const NO_SHOW_MIN = 30;

/**
 * Пришёл ли курьер из графика (Дом, 07.12.2026): «на смене с 11:01»,
 * «был с 11:01» или «не пришёл» — через `NO_SHOW_MIN` после начала его часов.
 */
export function attendance(
  e: { courierId: string; date: string; startHour: number; status: string; dayAnswer: string | null },
  shifts: { courierId: string; startedAt: Date; endedAt: Date | null }[],
  today: string,
  dayStart: Date,
  now: Date,
): { onShiftSince: string | null; workedSince: string | null; noShow: boolean } {
  if (e.date !== today) return { onShiftSince: null, workedSince: null, noShow: false };
  const mine = shifts.filter((s) => s.courierId === e.courierId);
  const open = mine.find((s) => !s.endedAt);
  const first = mine[0];
  const startAt = dayStart.getTime() + e.startHour * 3_600_000;
  return {
    onShiftSince: open ? open.startedAt.toISOString() : null,
    workedSince: !open && first ? first.startedAt.toISOString() : null,
    noShow:
      !first &&
      e.status === 'CONFIRMED' &&
      e.dayAnswer !== 'NO' &&
      now.getTime() >= startAt + NO_SHOW_MIN * 60_000,
  };
}

/**
 * Часы с `from` по `to`, где без не пришедших курьеров меньше прогноза.
 * Считаем тех, кто на смене, и тех, чьи часы ещё не начались (или начались
 * меньше получаса назад): они ещё могут приехать.
 */
export function noShowGap(
  need: number[],
  entries: { courierId: string; date: string; startHour: number; endHour: number; status: string; dayAnswer: string | null }[],
  shifts: { courierId: string; startedAt: Date; endedAt: Date | null }[],
  today: string,
  dayStart: Date,
  now: Date,
  from: number,
  to: number,
): { startHour: number; endHour: number; needed: number } | null {
  const open = new Set(shifts.filter((s) => !s.endedAt).map((s) => s.courierId));
  const cov = new Array(24).fill(0);
  const counted = new Set<string>();
  for (const e of entries) {
    if (e.status !== 'CONFIRMED' || e.dayAnswer === 'NO') continue;
    if (attendance(e, shifts, today, dayStart, now).noShow) continue;
    // Был и ушёл — на оставшиеся часы его не считаем
    const came = shifts.some((s) => s.courierId === e.courierId);
    if (came && !open.has(e.courierId)) continue;
    counted.add(e.courierId);
    for (let h = e.startHour; h < e.endHour; h++) cov[h]++;
  }
  // На смене без записи в графике — тоже курьер, до закрытия
  for (const id of open) if (!counted.has(id)) for (let h = from; h < 24; h++) cov[h]++;
  let a = -1;
  let b = -1;
  let needed = 0;
  for (let h = from; h < to; h++) {
    if (cov[h] < (need[h] ?? 0)) {
      if (a < 0) a = h;
      b = h + 1;
      needed = Math.max(needed, need[h] - cov[h]);
    }
  }
  // Час без одного курьера терпим, как в автографике («пусть чуть не
  // хватает», Дом, 11.12.2026), — и ради часа никто не поедет
  if (a < 0 || b - a < 2) return null;
  return { startHour: a, endHour: b, needed };
}

/**
 * Что показывать в «Графике» (Дом, 16.12.2026: Марлен в архиве, а в списке
 * стоит «отменён»). Архивных не показываем совсем, отменённые дни обычной
 * недели — тоже: их ставила система, а не курьер. Отказ накануне и записи,
 * которые убрал кассир, остаются — по ним видно, кто не выйдет.
 */
export function shownInWeek(e: { status: string; source: string; dayAnswer: string | null; courier: { status: string } }) {
  if (e.courier.status !== 'ACTIVE') return false;
  return !(e.status === 'CANCELLED' && e.source === 'TEMPLATE' && e.dayAnswer !== 'NO');
}

export function noShowText(name: string, phone: string | null, startHour: number, confirmed: boolean): string {
  const late = `${startHour}:${String(NO_SHOW_MIN).padStart(2, '0')}`;
  return (
    `⚠️ <b>${esc(name)} ещё не на смене</b>\n` +
    `В графике с ${startHour}:00${confirmed ? ' (вчера подтвердил выход)' : ''}, а к ${late} не отметился у раздачи.` +
    (phone ? `\nТелефон: ${esc(phone)}` : '')
  );
}

type EntryLike = { courierId: string; startHour: number; endHour: number; status: string };

/** По часам: сколько записались (в графике + ждут кассира), сколько подтверждено, сколько в запасе */
export function coverage(entries: EntryLike[]) {
  const signed = new Array(24).fill(0);
  const confirmed = new Array(24).fill(0);
  const reserve = new Array(24).fill(0);
  for (const e of entries) {
    for (let h = e.startHour; h < e.endHour && h < 24; h++) {
      if (ACTIVE.includes(e.status)) signed[h]++;
      if (e.status === 'CONFIRMED') confirmed[h]++;
      if (e.status === 'RESERVE') reserve[h]++;
    }
  }
  return { signed, confirmed, reserve };
}

/**
 * Цвет часа для кассира: red — не хватает двух и больше, orange — одного,
 * green — ровно, blue — есть лишние или запасные.
 */
export function hourTone(needed: number, signed: number, reserve: number): 'none' | 'red' | 'orange' | 'green' | 'blue' {
  if (needed === 0 && signed === 0) return 'none';
  const gap = needed - signed;
  if (gap >= 2) return 'red';
  if (gap === 1) return 'orange';
  if (gap === 0) return reserve > 0 ? 'blue' : 'green';
  return 'blue';
}

/** Часы подряд, где записано меньше, чем нужно: «17:00–21:00, ещё 2» */
export function shortageRanges(
  hours: { hour: number; needed: number; signed: number }[],
  fromHour = 0,
): { start: number; end: number; missing: number }[] {
  const out: { start: number; end: number; missing: number }[] = [];
  for (const h of [...hours].sort((a, b) => a.hour - b.hour)) {
    if (h.hour < fromHour) continue;
    const gap = h.needed - h.signed;
    const last = out[out.length - 1];
    if (gap <= 0) continue;
    if (last && last.end === h.hour) {
      last.end = h.hour + 1;
      last.missing = Math.max(last.missing, gap);
    } else out.push({ start: h.hour, end: h.hour + 1, missing: gap });
  }
  return out;
}

type CashierDay = {
  date: string;
  label: string;
  hours: { hour: number; needed: number; signed: number }[];
  entries: { name: string; startHour: number; endHour: number; status: string }[];
  calls: { responses: { answer: string; status: string }[] }[];
};

/**
 * Личные сообщения кассирам о графике (Дом, 30.11.2026): утром — кого
 * подтвердить и где дыры на сегодня, днём — нехватка на вечер, в 18:00 —
 * укомплектовать завтра. null — делать нечего, не пишем.
 */
export function cashierScheduleText(kind: 'morning' | 'day' | 'tomorrow', d: CashierDay, fromHour = 0): string | null {
  const gaps = shortageRanges(d.hours, fromHour);
  const waiting = kind === 'day' ? [] : d.entries.filter((e) => e.status === 'SIGNED');
  const answers = d.calls.reduce(
    (n, c) => n + c.responses.filter((r) => r.answer === 'CAN' && r.status === 'PENDING').length,
    0,
  );
  if (!gaps.length && !waiting.length && !answers) return null;
  const where = kind === 'tomorrow' ? `«Касса» → «График» → «${d.label}»` : '«Касса» → «График» → «Сегодня»';
  const title =
    kind === 'morning'
      ? `☀️ <b>График на сегодня, ${d.label}</b>`
      : kind === 'day'
        ? gaps.length
          ? '⚠️ <b>Сегодня вечером не хватает курьеров</b>'
          : '🛵 <b>Курьеры ответили на вызов</b>'
        : `📅 <b>Завтра ${d.label} — укомплектуйте день</b>\nЕсли завтра ваша смена, посмотрите график.`;
  const lines = [title];
  if (waiting.length) {
    lines.push(
      'Курьеры записались — подтвердите или отклоните:\n' +
        waiting.map((e) => `• ${esc(shortName(e.name))}, ${hoursLabel(e.startHour, e.endHour)}`).join('\n'),
    );
  }
  if (answers) lines.push(`Ответы курьеров на вызов ждут решения: ${answers}. Примите или отклоните.`);
  if (gaps.length) {
    lines.push(
      'Не хватает курьеров:\n' +
        gaps.map((g) => `• ${hoursLabel(g.start, g.end)} — ещё ${g.missing}`).join('\n') +
        '\nНажмите «Вызвать курьеров» — курьерам уйдёт предложение выйти.',
    );
  }
  lines.push(`Где: ${where}.`);
  return lines.join('\n\n');
}

@Injectable()
export class CourierScheduleService implements OnModuleInit {
  private readonly logger = new Logger(CourierScheduleService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly telegram: TelegramService,
    private readonly updates: TelegramUpdatesService,
    private readonly assignment: AssignmentService,
    private readonly availability: AvailabilityService,
    private readonly forecast: DeliveryForecastService,
  ) {}

  onModuleInit() {
    this.updates.register((tenantId, update) => this.onTelegram(tenantId, update));
  }

  async timezoneOf(tenantId: string) {
    return (await this.tz(tenantId)).timezone;
  }

  private async tz(tenantId: string) {
    const t = await this.prisma.tenant.findUnique({ where: { id: tenantId }, select: { settings: true, slug: true } });
    return { settings: t?.settings, slug: t?.slug ?? '', timezone: ((t?.settings as any)?.timezone as string) ?? DEFAULT_TIMEZONE };
  }

  /** Часы, когда в этот день нужны курьеры (по расписанию заведения) */
  private openHours(settings: unknown, timezone: string, ymd: string): number[] {
    const noon = new Date(localDayStartUtc(ymd, timezone).getTime() + 12 * 3_600_000);
    const open = courierHours(this.availability.hoursOn(settings, noon));
    return open ? open.map((x, h) => (x ? h : -1)).filter((h) => h >= 0) : [];
  }

  // ─── Курьер ──────────────────────────────────────────────────────

  /** Неделя курьера: свои записи и открытые вызовы — чужих записей не видно */
  async myWeek(actor: CourierActorValue) {
    const { settings, timezone } = await this.tz(actor.tenantId);
    const today = localYmd(new Date(), timezone);
    const core = !!actor.courier.isCore;
    const dates = Array.from({ length: core ? CORE_HORIZON_DAYS : HORIZON_DAYS }, (_, i) => addDaysYmd(today, i));
    const [entries, calls] = await Promise.all([
      this.prisma.courierScheduleEntry.findMany({
        where: { courierId: actor.courier.id, date: { in: dates } },
      }),
      this.openCallsFor(actor.tenantId, actor.courier.id, today),
    ]);
    return {
      today,
      days: dates.map((date) => {
        const e = entries.find((x) => x.date === date && x.status !== 'CANCELLED');
        return {
          date,
          label: dayLabel(date),
          hours: this.openHours(settings, timezone, date),
          entry: e
            ? { startHour: e.startHour, endHour: e.endHour, status: e.status, sent: e.decidedBy === SENT_TO_ADMINS }
            : null,
        };
      }),
      calls,
      core,
      // Основной: сколько дней ждут подтверждения админа
      pending: core
        ? entries.filter((e) => e.status === 'SIGNED' && e.date >= today && e.decidedBy !== SENT_TO_ADMINS).length
        : 0,
    };
  }

  async setMine(actor: CourierActorValue, date: string, startHour: number, endHour: number) {
    const { settings, timezone } = await this.tz(actor.tenantId);
    const today = localYmd(new Date(), timezone);
    const horizon = actor.courier.isCore ? CORE_HORIZON_DAYS : HORIZON_DAYS;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date < today || date > addDaysYmd(today, horizon - 1)) {
      throw new BadRequestException(actor.courier.isCore ? 'Записаться можно на месяц вперёд' : 'Записаться можно на неделю вперёд');
    }
    const hours = this.openHours(settings, timezone, date);
    this.assertHours(hours, startHour, endHour);
    const existing = await this.prisma.courierScheduleEntry.findUnique({
      where: { courierId_date: { courierId: actor.courier.id, date } },
    });
    // Изменил часы — кассир смотрит заново; те же часы — статус не трогаем
    const same = existing && existing.status !== 'CANCELLED' && existing.startHour === startHour && existing.endHour === endHour;
    await this.prisma.courierScheduleEntry.upsert({
      where: { courierId_date: { courierId: actor.courier.id, date } },
      create: { tenantId: actor.tenantId, courierId: actor.courier.id, date, startHour, endHour },
      update: same ? {} : { startHour, endHour, status: 'SIGNED', source: 'COURIER', decidedBy: null },
    });
    return this.myWeek(actor);
  }

  async cancelMine(actor: CourierActorValue, date: string) {
    const was = await this.prisma.courierScheduleEntry.findFirst({
      where: { courierId: actor.courier.id, date, status: 'CONFIRMED' },
    });
    await this.prisma.courierScheduleEntry.updateMany({
      where: { courierId: actor.courier.id, date, status: { not: 'CANCELLED' } },
      data: { status: 'CANCELLED', source: 'COURIER' },
    });
    // Снял подтверждённый день — админам, чтобы знали заранее
    if (was) {
      await this.telegram.notify(
        actor.tenantId,
        `⚠️ <b>${esc(shortName(actor.courier.fullName))} снял выход: ${dayLabel(date)}, ${hoursLabel(was.startHour, was.endHour)}</b>\n` +
          'День был в графике. Если людей не хватит, система позовёт других.', 'couriers',
      );
    }
    return this.myWeek(actor);
  }

  // ─── Основные: свой график на месяц (Дом, 11.12.2026) ───────────────

  /**
   * «Отправить на подтверждение»: дни, которые основной отметил, — одним
   * сообщением в группу админов с кнопками. Подтвердили — дни в графике.
   */
  async submitCore(actor: CourierActorValue) {
    if (!actor.courier.isCore) throw new BadRequestException('Это для основных курьеров');
    const { timezone } = await this.tz(actor.tenantId);
    const today = localYmd(new Date(), timezone);
    const entries = await this.prisma.courierScheduleEntry.findMany({
      where: { courierId: actor.courier.id, date: { gte: today }, status: 'SIGNED' },
      orderBy: { date: 'asc' },
    });
    if (!entries.some((e) => e.decidedBy !== SENT_TO_ADMINS)) {
      throw new BadRequestException('Новых дней нет — отметьте, когда выйдете');
    }
    const chat = await this.telegram.adminChatId(actor.tenantId);
    if (!chat) throw new BadRequestException('Не задана группа админов — сообщите администратору');
    const { error } = await this.telegram.call(actor.tenantId, 'sendMessage', {
      chat_id: chat,
      topic: 'couriers',
      parse_mode: 'HTML',
      text: coreSubmitText(actor.courier.fullName, entries),
      reply_markup: {
        inline_keyboard: [
          [
            { text: '✅ Подтвердить', callback_data: `${CB_CORE_YES}${actor.courier.id}` },
            { text: '✖ Не подтверждать', callback_data: `${CB_CORE_NO}${actor.courier.id}` },
          ],
        ],
      },
    });
    if (error) throw new BadRequestException('Не получилось отправить — попробуйте ещё раз');
    await this.prisma.courierScheduleEntry.updateMany({
      where: { id: { in: entries.map((e) => e.id) }, status: 'SIGNED' },
      data: { decidedBy: SENT_TO_ADMINS },
    });
    return this.myWeek(actor);
  }

  /** Кнопка в группе админов под графиком основного */
  private async onCoreButton(tenantId: string, cb: TgCallbackQuery, yes: boolean, courierId: string) {
    const answer = (text: string, alert = false) =>
      this.telegram.call(tenantId, 'answerCallbackQuery', { callback_query_id: cb.id, text, show_alert: alert });
    const chat = await this.telegram.adminChatId(tenantId);
    if (!chat || String(cb.message?.chat.id) !== String(chat)) return answer('Подтверждает группа админов', true);
    const courier = await this.prisma.courier.findFirst({ where: { id: courierId, tenantId } });
    if (!courier) return answer('Курьер не найден', true);
    const { timezone } = await this.tz(tenantId);
    const today = localYmd(new Date(), timezone);
    const who = [cb.from.first_name, cb.from.last_name].filter(Boolean).join(' ') || 'админ';
    const changed = await this.prisma.courierScheduleEntry.updateMany({
      where: { courierId, date: { gte: today }, status: 'SIGNED' },
      data: yes ? { status: 'CONFIRMED', decidedBy: who } : { status: 'CANCELLED', decidedBy: who },
    });
    if (changed.count === 0) return answer('Уже решено', true);
    await this.telegram.call(tenantId, 'sendMessage', {
      chat_id: courier.telegramUserId,
      parse_mode: 'HTML',
      text: yes
        ? `✅ <b>График подтверждён</b> — ${changed.count} дн. Накануне вечером спросим, всё ли в силе.`
        : '✖ <b>График не подтвердили.</b> Свяжитесь с администратором и поставьте дни заново.',
    });
    if (cb.message) {
      await this.telegram.call(tenantId, 'editMessageText', {
        chat_id: cb.message.chat.id,
        message_id: cb.message.message_id,
        parse_mode: 'HTML',
        text: `${esc(cb.message.text ?? '')}\n\n${yes ? '✅ Подтвердил' : '✖ Не подтвердил'}: ${esc(who)}`,
      });
    }
    return answer(yes ? 'Подтверждено' : 'Отклонено');
  }

  /**
   * Основному — «поставьте график», когда он кончается через
   * `CORE_REMIND_DAYS` дня или его нет; и если отметил, но не отправил.
   * Раз в день (11:00 и повтор в 17:00 тем, кто не сделал).
   */
  @Cron('0 0 6 * * *', { timeZone: 'UTC' }) // 11:00 по Экибастузу
  async coreRemindMorning() {
    await this.remindCore();
  }

  @Cron('0 0 12 * * *', { timeZone: 'UTC' }) // 17:00
  async coreRemindEvening() {
    await this.remindCore();
  }

  async remindCore(now = new Date()) {
    const couriers = await this.prisma.courier.findMany({
      where: { isCore: true, status: 'ACTIVE', ...notPaused(now) },
      select: { id: true, tenantId: true, telegramUserId: true, tenant: { select: { slug: true } } },
    });
    let sent = 0;
    for (const c of couriers) {
      try {
        const { timezone } = await this.tz(c.tenantId);
        const today = localYmd(now, timezone);
        const entries = await this.prisma.courierScheduleEntry.findMany({
          where: { courierId: c.id, date: { gte: today }, status: { in: ['SIGNED', 'CONFIRMED'] } },
          select: { date: true, status: true, decidedBy: true },
        });
        const text = coreRemindText(entries, today);
        if (!text) continue;
        const already = await this.prisma.deliveryTaskEvent.findFirst({
          where: { courierId: c.id, type: CORE_REMIND_EVENT, at: { gte: localDayStartUtc(today, timezone) } },
          select: { meta: true },
        });
        if (already && (already.meta as { text?: string } | null)?.text === text) continue;
        const url = courierAppUrl(c.tenant.slug);
        const { error } = await this.telegram.call(c.tenantId, 'sendMessage', {
          chat_id: c.telegramUserId,
          parse_mode: 'HTML',
          text,
          ...(url ? { reply_markup: { inline_keyboard: [[{ text: '📅 Мой график', web_app: { url: `${url}&schedule=1` } }]] } } : {}),
        });
        if (error) continue;
        await this.prisma.deliveryTaskEvent.create({
          data: { tenantId: c.tenantId, courierId: c.id, type: CORE_REMIND_EVENT, actor: 'SYSTEM', meta: { text } },
        });
        sent++;
      } catch (e) {
        this.logger.warn(`Напоминание основному о графике: ${e instanceof Error ? e.message : e}`);
      }
    }
    return sent;
  }

  private assertHours(hours: number[], start: number, end: number) {
    if (!hours.length) throw new BadRequestException('В этот день заведение не работает');
    const first = hours[0];
    const last = hours[hours.length - 1] + 1;
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < first || end > last || end - start < 2) {
      throw new BadRequestException(`Выберите время с ${first}:00 до ${last}:00, не меньше двух часов`);
    }
  }

  /** Курьер в графике прямо сейчас — встаёт в очереди впереди */
  async isScheduledNow(tenantId: string, courierId: string, now = new Date()) {
    const { timezone } = await this.tz(tenantId);
    const date = localYmd(now, timezone);
    const hour = Math.floor((now.getTime() - localDayStartUtc(date, timezone).getTime()) / 3_600_000);
    const e = await this.prisma.courierScheduleEntry.findFirst({
      where: { courierId, date, status: 'CONFIRMED', startHour: { lte: hour + 1 }, endHour: { gt: hour } },
      select: { id: true },
    });
    return !!e;
  }

  // ─── Касса ───────────────────────────────────────────────────────

  /** Неделя для кассира: по часам нужно / записались / в запасе, записи, вызовы */
  async week(tenantId: string, now = new Date()) {
    const f = await this.forecast.forecast(tenantId, HORIZON_DAYS);
    const dates = f.days.map((d) => d.date);
    const { timezone } = await this.tz(tenantId);
    const dayStart = localDayStartUtc(f.today, timezone);
    // Кто сегодня выходил на смену: «на смене с 11:01» вместо «не ответил»
    const shifts = await this.prisma.courierShift.findMany({
      where: { tenantId, startedAt: { gte: dayStart } },
      select: { courierId: true, startedAt: true, endedAt: true },
      orderBy: { startedAt: 'asc' },
    });
    const [entries, calls] = await Promise.all([
      this.prisma.courierScheduleEntry.findMany({
        where: { tenantId, date: { in: dates } },
        include: { courier: { select: { id: true, fullName: true, phone: true, isCore: true, status: true } } },
        orderBy: [{ startHour: 'asc' }, { createdAt: 'asc' }],
      }),
      this.prisma.courierCall.findMany({
        where: { tenantId, date: { in: dates } },
        include: {
          responses: {
            include: { courier: { select: { fullName: true, phone: true } } },
            orderBy: { createdAt: 'asc' },
          },
        },
        orderBy: { createdAt: 'desc' },
      }),
    ]);
    return {
      today: f.today,
      days: f.days.map((d) => {
        const mine = entries.filter((e) => e.date === d.date && shownInWeek(e));
        const cov = coverage(mine);
        return {
          date: d.date,
          label: dayLabel(d.date),
          expectedTotal: d.expectedTotal,
          hours: d.hours
            .filter((h) => h.couriers > 0 || cov.signed[h.hour] > 0)
            .map((h) => ({
              hour: h.hour,
              needed: h.couriers,
              signed: cov.signed[h.hour],
              confirmed: cov.confirmed[h.hour],
              reserve: cov.reserve[h.hour],
              tone: hourTone(h.couriers, cov.signed[h.hour], cov.reserve[h.hour]),
            })),
          entries: mine.map((e) => ({
            id: e.id,
            courierId: e.courierId,
            name: e.courier.fullName,
            phone: e.courier.phone,
            startHour: e.startHour,
            endHour: e.endHour,
            status: e.status,
            source: e.source,
            isCore: e.courier.isCore,
            /// Накануне: YES — выйдет, NO — отказался, null — не спрашивали или молчит
            dayAnswer: e.dayAnswer,
            asked: !!e.askedAt,
            ...attendance(e, shifts, f.today, dayStart, now),
          })),
          calls: calls
            .filter((c) => c.date === d.date)
            .map((c) => ({
              id: c.id,
              startHour: c.startHour,
              endHour: c.endHour,
              needed: c.needed,
              createdBy: c.createdBy,
              createdAt: c.createdAt.toISOString(),
              responses: c.responses.map((r) => ({
                id: r.id,
                // Уже в графике на эти часы (принят по другому вызову) — кнопки не нужны
                inSchedule: mine.some(
                  (e) =>
                    e.courierId === r.courierId &&
                    ACTIVE.includes(e.status) &&
                    e.startHour <= (r.startHour ?? c.startHour) &&
                    e.endHour >= (r.endHour ?? c.endHour),
                ),
                name: r.courier.fullName,
                phone: r.courier.phone,
                answer: r.answer,
                startHour: r.startHour,
                endHour: r.endHour,
                status: r.status,
              })),
            })),
        };
      }),
    };
  }

  /** В график / в запас / убрать — курьеру сообщение */
  async setStatus(tenantId: string, entryId: string, status: 'CONFIRMED' | 'RESERVE' | 'CANCELLED', who: string) {
    const e = await this.prisma.courierScheduleEntry.findFirst({
      where: { id: entryId, tenantId },
      include: { courier: true },
    });
    if (!e) throw new NotFoundException('Запись не найдена');
    if (e.status === status) return { ok: true };
    await this.prisma.courierScheduleEntry.update({ where: { id: e.id }, data: { status, decidedBy: who } });
    await this.tell(tenantId, e.courier.telegramUserId, statusText(status, e.date, e.startHour, e.endHour));
    return { ok: true };
  }

  /** «Подтвердить день»: все, кто записался и ждёт, — в график */
  async confirmDay(tenantId: string, date: string, who: string) {
    const waiting = await this.prisma.courierScheduleEntry.findMany({
      where: { tenantId, date, status: 'SIGNED' },
      include: { courier: true },
    });
    for (const e of waiting) {
      await this.prisma.courierScheduleEntry.update({ where: { id: e.id }, data: { status: 'CONFIRMED', decidedBy: who } });
      await this.tell(tenantId, e.courier.telegramUserId, statusText('CONFIRMED', e.date, e.startHour, e.endHour));
    }
    return { confirmed: waiting.length };
  }

  /**
   * «Вызвать курьеров»: предложение всем активным курьерам, кто на этот
   * день ещё не в графике (запасным — тоже). Ответы — в «Кассе».
   */
  async call(
    tenantId: string,
    date: string,
    startHour: number,
    endHour: number,
    needed: number,
    who: string,
    opts: { skip?: Set<string>; scores?: Map<string, number>; minScore?: number } = {},
  ) {
    const { settings, timezone, slug } = await this.tz(tenantId);
    this.assertHours(this.openHours(settings, timezone, date), startHour, endHour);
    const call = await this.prisma.courierCall.create({
      data: { tenantId, date, startHour, endHour, needed: Math.max(1, needed), createdBy: who },
    });
    const [busy, onShift] = await Promise.all([
      this.prisma.courierScheduleEntry.findMany({
        where: { tenantId, date, status: { in: ACTIVE } },
        select: { courierId: true },
      }),
      // Кто уже на смене, тот и так работает: вызов на сегодня ему не шлём
      // (Дом, 14.12.2026 — Никита на смене получил два вызова кассира)
      date === localYmd(new Date(), timezone)
        ? this.prisma.courierShift.findMany({ where: { tenantId, endedAt: null }, select: { courierId: true } })
        : Promise.resolve([] as { courierId: string }[]),
    ]);
    const skip = new Set([...busy.map((b) => b.courierId), ...onShift.map((s) => s.courierId), ...(opts.skip ?? [])]);
    const all = await this.prisma.courier.findMany({
      where: { tenantId, status: 'ACTIVE', ...notPaused() },
      select: { id: true, telegramUserId: true },
    });
    // Автовызов: первыми — надёжные; подводящих в первую волну не зовём
    const score = (id: string) => opts.scores?.get(id) ?? 2 / 3;
    const couriers = opts.scores
      ? all.filter((c) => score(c.id) >= (opts.minScore ?? 0)).sort((a, b) => score(b.id) - score(a.id))
      : all;
    const auto = who === AUTO_WHO;
    const live = who === LIVE_WHO;
    const url = courierAppUrl(slug);
    let sent = 0;
    for (const c of couriers) {
      if (skip.has(c.id)) continue;
      const { error } = await this.telegram.call(tenantId, 'sendMessage', {
        chat_id: c.telegramUserId,
        parse_mode: 'HTML',
        text: live
          ? `🛵 <b>Срочно нужен курьер: сегодня, ${hoursLabel(startHour, endHour)}</b>\n` +
            'Заказы ждут курьера. Сможете приехать сейчас? Кто первым ответит «смогу» — сразу в графике. ' +
            'Если только на часть времени — нажмите «Смогу часть».'
          : `🛵 <b>Нужен курьер: ${dayLabel(date)}, ${hoursLabel(startHour, endHour)}</b>\n` +
            'Сможете выйти? Если только на часть времени — нажмите «Смогу часть» и выберите часы.' +
            (auto ? ' Ответ придёт в течение 15 минут.' : ''),
        reply_markup: {
          inline_keyboard: [
            [{ text: '✅ Смогу всё время', callback_data: `${CB_YES}${call.id}` }],
            ...(url ? [[{ text: '🕐 Смогу часть', web_app: { url: `${url}&call=${call.id}` } }]] : []),
            [{ text: '✖ Не смогу', callback_data: `${CB_NO}${call.id}` }],
          ],
        },
      });
      if (!error) sent++;
    }
    return { id: call.id, sent };
  }

  /** Ответ курьера на вызов — из чата или из приложения */
  async respond(tenantId: string, courierId: string, callId: string, can: boolean, startHour?: number, endHour?: number) {
    const call = await this.prisma.courierCall.findFirst({ where: { id: callId, tenantId } });
    if (!call) throw new NotFoundException('Вызов не найден');
    if (call.closedAt) {
      throw new BadRequestException(call.createdBy === LIVE_WHO ? 'Спасибо! Курьер уже нашёлся' : 'Этот вызов уже закрыт');
    }
    if (can && (await this.onShiftToday(tenantId, courierId, call.date))) {
      throw new BadRequestException('Вы уже на смене — этот вызов для тех, кто сейчас не работает');
    }
    const start = can ? startHour ?? call.startHour : null;
    const end = can ? endHour ?? call.endHour : null;
    if (can && (start! < call.startHour || end! > call.endHour || end! - start! < 1)) {
      throw new BadRequestException(`Выберите часы внутри ${hoursLabel(call.startHour, call.endHour)}`);
    }
    await this.prisma.courierCallResponse.upsert({
      where: { callId_courierId: { callId, courierId } },
      create: { callId, courierId, answer: can ? 'CAN' : 'CANNOT', startHour: start, endHour: end },
      update: { answer: can ? 'CAN' : 'CANNOT', startHour: start, endHour: end, status: 'PENDING', decidedBy: null },
    });
    // Вызов «прямо сейчас» (задержки): кто первым ответил — тот и едет
    const accepted = can && call.createdBy === LIVE_WHO ? await this.liveAccept(call, courierId, start!, end!) : false;
    return { ok: true, call, accepted };
  }

  /**
   * Срочный вызов днём (Дом, 13.12.2026): первые откликнувшиеся сразу в
   * графике, без кассира — кто раньше ответил, тот раньше приедет. Набрали
   * сколько нужно — вызов закрываем. Админам — отчёт в группу.
   */
  private async liveAccept(
    call: { id: string; tenantId: string; date: string; needed: number },
    courierId: string,
    start: number,
    end: number,
  ) {
    const taken = await this.prisma.courierCallResponse.count({ where: { callId: call.id, status: 'ACCEPTED' } });
    if (taken >= call.needed) return false;
    await this.prisma.courierCallResponse.update({
      where: { callId_courierId: { callId: call.id, courierId } },
      data: { status: 'ACCEPTED', decidedBy: LIVE_WHO },
    });
    const existing = await this.prisma.courierScheduleEntry.findUnique({
      where: { courierId_date: { courierId, date: call.date } },
    });
    const keep = existing && existing.status !== 'CANCELLED';
    const s = keep ? Math.min(existing!.startHour, start) : start;
    const e = keep ? Math.max(existing!.endHour, end) : end;
    await this.prisma.courierScheduleEntry.upsert({
      where: { courierId_date: { courierId, date: call.date } },
      create: { tenantId: call.tenantId, courierId, date: call.date, startHour: s, endHour: e, status: 'CONFIRMED', source: 'CALL', decidedBy: LIVE_WHO },
      update: { startHour: s, endHour: e, status: 'CONFIRMED', source: 'CALL', decidedBy: LIVE_WHO },
    });
    const full = taken + 1 >= call.needed;
    if (full) await this.closeCall(call.tenantId, call.id);
    const courier = await this.prisma.courier.findUnique({ where: { id: courierId }, select: { fullName: true, telegramUserId: true } });
    if (courier) {
      await this.tell(
        call.tenantId,
        courier.telegramUserId,
        `✅ <b>Ждём вас как можно скорее!</b> Вы в графике: сегодня, ${hoursLabel(s, e)}. Отметьтесь «Я на месте» у раздачи.`,
      );
    }
    const accepted = liveAcceptText(courier?.fullName ?? 'Курьер', start, end, full ? 0 : call.needed - taken - 1);
    await this.telegram.notify(call.tenantId, accepted, 'alerts', { silent: true });
    // Касса видела вопрос о вызове — пусть знает, что курьер едет (Дом, 14.12.2026)
    if (await this.cashierChatOwn(call.tenantId)) {
      await this.telegram.notifyCashier(call.tenantId, accepted, undefined, { topic: 'alerts', fallbackToOwner: false });
    }
    return true;
  }

  /** У кассы своя группа, а не та же, что у админов — иначе сообщение задвоится */
  private async cashierChatOwn(tenantId: string): Promise<boolean> {
    const [cashier, admin] = await Promise.all([
      this.telegram.cashierTargetChat(tenantId),
      this.telegram.adminChatId(tenantId),
    ]);
    return !!cashier && String(cashier) !== String(admin);
  }

  /**
   * Часы для вызова «прямо сейчас»: с текущего часа до закрытия. null —
   * заведение закрыто или до закрытия меньше двух часов (звать поздно).
   */
  async hoursLeftToday(tenantId: string, now = new Date()) {
    const { settings, timezone } = await this.tz(tenantId);
    const date = localYmd(now, timezone);
    const hours = this.openHours(settings, timezone, date);
    const hourNow = Math.floor((now.getTime() - localDayStartUtc(date, timezone).getTime()) / 3_600_000);
    if (!hours.includes(hourNow)) return null;
    const endHour = hours[hours.length - 1] + 1;
    if (endHour - hourNow < 2) return null;
    return { date, startHour: hourNow, endHour };
  }

  /**
   * «Позвать курьеров записаться» (Дом, 30.11.2026): всем активным курьерам
   * сообщение с кнопкой, которая открывает «Мой график». Кто уже записан
   * на все 7 дней, не тревожим.
   */
  async inviteSignup(tenantId: string) {
    const { slug, timezone } = await this.tz(tenantId);
    const url = courierAppUrl(slug);
    if (!url) throw new BadRequestException('Не задан адрес приложения курьера');
    const today = localYmd(new Date(), timezone);
    const dates = Array.from({ length: HORIZON_DAYS }, (_, i) => addDaysYmd(today, i));
    const couriers = await this.prisma.courier.findMany({
      where: { tenantId, status: 'ACTIVE', ...notPaused() },
      select: { id: true, telegramUserId: true },
    });
    const filled = await this.prisma.courierScheduleEntry.groupBy({
      by: ['courierId'],
      where: { tenantId, date: { in: dates } },
      _count: { _all: true },
    });
    const full = new Set(filled.filter((f) => f._count._all >= HORIZON_DAYS).map((f) => f.courierId));
    let sent = 0;
    for (const c of couriers) {
      if (full.has(c.id)) continue;
      const { error } = await this.telegram.call(tenantId, 'sendMessage', {
        chat_id: c.telegramUserId,
        parse_mode: 'HTML',
        text:
          '📅 <b>Запишитесь в график на неделю</b>\n' +
          'Отметьте, в какие дни и с какого по какой час выйдете. Накануне в 16:00 система поставит в график, ' +
          'сколько нужно по заказам, — придёт «Вы в графике».',
        reply_markup: { inline_keyboard: [[{ text: '📅 Мой график', web_app: { url: `${url}&schedule=1` } }]] },
      });
      if (!error) sent++;
    }
    return { sent };
  }

  /** Кассир: принять отклик — запись в график; отклонить — «спасибо, не нужно» */
  async decideResponse(tenantId: string, responseId: string, accept: boolean, who: string) {
    const r = await this.prisma.courierCallResponse.findFirst({
      where: { id: responseId, call: { tenantId } },
      include: { call: true, courier: true },
    });
    if (!r) throw new NotFoundException('Ответ не найден');
    if (r.answer !== 'CAN') throw new BadRequestException('Курьер ответил «не смогу»');
    await this.prisma.courierCallResponse.update({
      where: { id: r.id },
      data: { status: accept ? 'ACCEPTED' : 'REJECTED', decidedBy: who },
    });
    const start = r.startHour ?? r.call.startHour;
    const end = r.endHour ?? r.call.endHour;
    if (accept) {
      // Уже записан на этот день — расширяем запись на часы вызова
      const existing = await this.prisma.courierScheduleEntry.findUnique({
        where: { courierId_date: { courierId: r.courierId, date: r.call.date } },
      });
      const keep = existing && existing.status !== 'CANCELLED';
      const s = keep ? Math.min(existing!.startHour, start) : start;
      const e = keep ? Math.max(existing!.endHour, end) : end;
      await this.prisma.courierScheduleEntry.upsert({
        where: { courierId_date: { courierId: r.courierId, date: r.call.date } },
        create: { tenantId, courierId: r.courierId, date: r.call.date, startHour: s, endHour: e, status: 'CONFIRMED', source: 'CALL', decidedBy: who },
        update: { startHour: s, endHour: e, status: 'CONFIRMED', source: 'CALL', decidedBy: who },
      });
      await this.tell(tenantId, r.courier.telegramUserId, statusText('CONFIRMED', r.call.date, s, e));
    } else {
      await this.tell(
        tenantId,
        r.courier.telegramUserId,
        `Спасибо, что откликнулись! На ${dayLabel(r.call.date)} ${hoursLabel(start, end)} в этот раз курьер уже нашёлся.`,
      );
    }
    return { ok: true };
  }

  /** Вызов на сегодня, а курьер уже на смене — его «смогу» не новый курьер */
  private async onShiftToday(tenantId: string, courierId: string, date: string) {
    const { timezone } = await this.tz(tenantId);
    if (date !== localYmd(new Date(), timezone)) return false;
    return (await this.prisma.courierShift.count({ where: { tenantId, courierId, endedAt: null } })) > 0;
  }

  async closeCall(tenantId: string, callId: string) {
    await this.prisma.courierCall.updateMany({ where: { id: callId, tenantId, closedAt: null }, data: { closedAt: new Date() } });
    return { ok: true };
  }

  /** Открытые вызовы, на которые курьер ещё не ответил — для его приложения */
  private async openCallsFor(tenantId: string, courierId: string, today: string) {
    const [calls, onShift] = await Promise.all([
      this.prisma.courierCall.findMany({
        where: { tenantId, closedAt: null, date: { gte: today } },
        include: { responses: { where: { courierId } } },
        orderBy: { date: 'asc' },
      }),
      this.prisma.courierShift.count({ where: { courierId, endedAt: null } }),
    ]);
    // На смене вызов на сегодня не показываем: он для тех, кто не работает
    // (Дом, 16.12.2026 — Никита на смене нажал «смогу», и вызов закрылся)
    return calls.filter((c) => !(onShift && c.date === today)).map((c) => ({
      id: c.id,
      date: c.date,
      label: dayLabel(c.date),
      startHour: c.startHour,
      endHour: c.endHour,
      answer: c.responses[0]?.answer ?? null,
      status: c.responses[0]?.status ?? null,
    }));
  }

  // ─── Основные курьеры: обычная неделя ────────────────────────────

  /**
   * «Основной» и его обычная неделя (Дом, 29.11.2026). Неделя сама
   * ставится в график — сразу и потом каждую ночь на неделю вперёд.
   */
  async setCore(tenantId: string, courierId: string, isCore: boolean, template: unknown) {
    const courier = await this.prisma.courier.findFirst({ where: { id: courierId, tenantId } });
    if (!courier) throw new NotFoundException('Курьер не найден');
    const cycle = parseCycle(template);
    const saved = cycle ? { cycle } : parseTemplate(template);
    await this.prisma.courier.update({
      where: { id: courierId },
      data: { isCore, weeklyTemplate: isCore ? (saved as Prisma.InputJsonValue) : Prisma.DbNull },
    });
    // Прежний шаблон расставил дни на неделю вперёд — убираем их с завтрашнего
    // дня, если курьер ещё не отвечал и кассир их не менял, и ставим заново
    const { timezone } = await this.tz(tenantId);
    const today = localYmd(new Date(), timezone);
    const removed = await this.prisma.courierScheduleEntry.deleteMany({
      where: {
        courierId,
        date: { gt: today },
        source: 'TEMPLATE',
        status: 'CONFIRMED',
        decidedBy: 'обычная неделя',
        dayAnswer: null,
        askedAt: null,
      },
    });
    let dropped = 0;
    if (!isCore) {
      // Сняли «основной» (Дом, 16.12.2026): дни из обычной недели убираем
      // и сегодня, и те, где курьера уже спрашивали, — кроме «да, выйду».
      // Иначе пропавший курьер ещё неделю числится в графике
      const left = await this.prisma.courierScheduleEntry.deleteMany({
        where: {
          courierId,
          date: { gte: today },
          source: 'TEMPLATE',
          OR: [{ dayAnswer: null }, { dayAnswer: { not: 'YES' } }],
        },
      });
      dropped = left.count;
    }
    const added = isCore ? await this.applyTemplates(tenantId, courierId) : 0;
    return { ok: true, added, removed: removed.count + dropped };
  }

  /**
   * Обычная неделя → записи «в графике» на 7 дней вперёд. Записи, которые
   * уже есть (сам записался, кассир поменял, отказался накануне), не трогаем.
   */
  async applyTemplates(tenantId: string, courierId?: string) {
    const { settings, timezone } = await this.tz(tenantId);
    const today = localYmd(new Date(), timezone);
    const couriers = await this.prisma.courier.findMany({
      where: { tenantId, status: 'ACTIVE', isCore: true, ...(courierId ? { id: courierId } : {}) },
      select: { id: true, weeklyTemplate: true, pausedUntil: true },
    });
    let added = 0;
    for (const c of couriers) {
      for (let i = 0; i < HORIZON_DAYS; i++) {
        const date = addDaysYmd(today, i);
        // На паузе — дни паузы не ставим, после неё неделя вернётся сама
        if (c.pausedUntil && localDayStartUtc(date, timezone) < c.pausedUntil) continue;
        const day = templateHours(c.weeklyTemplate, date);
        if (!day) continue;
        const open = this.openHours(settings, timezone, date);
        if (!open.length) continue;
        const start = Math.max(day[0], open[0]);
        const end = Math.min(day[1], open[open.length - 1] + 1);
        if (end - start < 2) continue;
        try {
          await this.prisma.courierScheduleEntry.create({
            data: { tenantId, courierId: c.id, date, startHour: start, endHour: end, status: 'CONFIRMED', source: 'TEMPLATE', decidedBy: 'обычная неделя' },
          });
          added++;
        } catch (e) {
          // Запись на этот день уже есть — её решение важнее обычной недели
          if (!(e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002')) throw e;
        }
      }
    }
    return added;
  }

  @Cron('0 0 22 * * *', { timeZone: 'UTC' }) // 03:00 по Экибастузу
  async nightlyTemplates() {
    const tenants = await this.prisma.courier.findMany({ where: { isCore: true }, distinct: ['tenantId'], select: { tenantId: true } });
    for (const t of tenants) {
      try {
        await this.applyTemplates(t.tenantId);
      } catch (e) {
        this.logger.warn(`Обычная неделя не поставилась: ${e instanceof Error ? e.message : e}`);
      }
    }
  }

  // ─── Через полчаса смена (Дом, 12.12.2026) ─────────────────────────

  /**
   * Каждому в графике за полчаса до его часов: «Через полчаса смена» с
   * «Еду» / «Сегодня не смогу». Кто уже на смене — не пишем.
   */
  @Cron('0 */5 * * * *')
  async shiftSoon(now = new Date()) {
    const tenants = await this.prisma.courierScheduleEntry.findMany({
      where: { status: 'CONFIRMED', date: { gte: localYmd(new Date(now.getTime() - 86_400_000), 'UTC') } },
      distinct: ['tenantId'],
      select: { tenantId: true },
    });
    let sent = 0;
    for (const { tenantId } of tenants) {
      try {
        const { timezone } = await this.tz(tenantId);
        const today = localYmd(now, timezone);
        const dayStart = localDayStartUtc(today, timezone);
        const entries = await this.prisma.courierScheduleEntry.findMany({
          where: { tenantId, date: today, status: 'CONFIRMED', dayAnswer: { not: 'NO' } },
          include: { courier: { select: { telegramUserId: true } } },
        });
        for (const e of entries) {
          const startAt = dayStart.getTime() + e.startHour * 3_600_000;
          if (now.getTime() < startAt - SOON_MIN * 60_000 || now.getTime() >= startAt) continue;
          const [seen, open] = await Promise.all([
            this.prisma.deliveryTaskEvent.findFirst({
              where: { tenantId, courierId: e.courierId, type: SOON_EVENT, at: { gte: dayStart } },
              select: { id: true },
            }),
            this.prisma.courierShift.findFirst({ where: { courierId: e.courierId, endedAt: null }, select: { id: true } }),
          ]);
          if (seen || open) continue;
          const { error } = await this.telegram.call(tenantId, 'sendMessage', {
            chat_id: e.courier.telegramUserId,
            parse_mode: 'HTML',
            text: soonText(e.startHour, e.endHour),
            reply_markup: {
              inline_keyboard: [
                [{ text: '🛵 Еду', callback_data: `${CB_SOON_GO}${e.id}` }],
                [{ text: '✖ Сегодня не смогу', callback_data: `${CB_SOON_NO}${e.id}` }],
              ],
            },
          });
          if (error) continue;
          await this.prisma.deliveryTaskEvent.create({
            data: { tenantId, courierId: e.courierId, type: SOON_EVENT, actor: 'SYSTEM', meta: { entryId: e.id } },
          });
          sent++;
        }
      } catch (err) {
        this.logger.warn(`«Через полчаса смена»: ${err instanceof Error ? err.message : err}`);
      }
    }
    return sent;
  }

  // ─── Не пришёл ───────────────────────────────────────────────────

  /**
   * Курьер в графике, а через полчаса после начала его часов так и не
   * отметился — сообщение админам, один раз на запись (Дом, 07.12.2026).
   */
  @Cron('0 */5 * * * *')
  async noShows(now = new Date()) {
    const tenants = await this.prisma.courierScheduleEntry.findMany({
      where: { status: 'CONFIRMED', date: { gte: localYmd(new Date(now.getTime() - 86_400_000), 'UTC') } },
      distinct: ['tenantId'],
      select: { tenantId: true },
    });
    let sent = 0;
    for (const { tenantId } of tenants) {
      try {
        const { timezone } = await this.tz(tenantId);
        const today = localYmd(now, timezone);
        const dayStart = localDayStartUtc(today, timezone);
        const entries = await this.prisma.courierScheduleEntry.findMany({
          where: { tenantId, date: today, status: 'CONFIRMED', dayAnswer: { not: 'NO' } },
          include: { courier: { select: { fullName: true, phone: true, telegramUserId: true } } },
        });
        if (!entries.length) continue;
        const shifts = await this.prisma.courierShift.findMany({
          where: { tenantId, startedAt: { gte: dayStart } },
          select: { courierId: true, startedAt: true, endedAt: true },
          orderBy: { startedAt: 'asc' },
        });
        for (const e of entries) {
          const endAt = dayStart.getTime() + e.endHour * 3_600_000;
          const noShow = attendance(e, shifts, today, dayStart, now).noShow;
          // Часы прошли, а курьера так и не было — вот теперь «не вышел»:
          // баллы и мягкое сообщение (за опоздание на полчаса — нет)
          if (now.getTime() >= endAt) {
            if (noShow) await this.dayMissed(tenantId, e.courierId, e.id, dayStart, now);
            continue;
          }
          if (!noShow) continue;
          const seen = await this.prisma.deliveryTaskEvent.findFirst({
            where: { tenantId, courierId: e.courierId, type: 'NO_SHOW', at: { gte: dayStart } },
            select: { id: true },
          });
          if (seen) continue;
          await this.prisma.deliveryTaskEvent.create({
            data: { tenantId, courierId: e.courierId, type: 'NO_SHOW', actor: 'SYSTEM', meta: { entryId: e.id } },
          });
          const replaced = await this.replaceNoShow(tenantId, e, entries, shifts, today, dayStart, now).catch((err) => {
            this.logger.warn(`Замена «не пришёл» не ушла: ${err instanceof Error ? err.message : err}`);
            return null;
          });
          await this.telegram.notify(
            tenantId,
            noShowText(e.courier.fullName, e.courier.phone, e.startHour, e.dayAnswer === 'YES') +
              (replaced ? `\n${replaced}` : ''),
            'alerts',
          );
          // И самому курьеру: «вы едете?» (Дом, 12.12.2026)
          await this.telegram.call(tenantId, 'sendMessage', {
            chat_id: e.courier.telegramUserId,
            parse_mode: 'HTML',
            text: lateAskText(e.startHour, e.endHour),
            reply_markup: {
              inline_keyboard: [
                [{ text: '🛵 Еду, скоро буду', callback_data: `${CB_LATE_GO}${e.id}` }],
                [{ text: '✖ Сегодня не смогу', callback_data: `${CB_LATE_NO}${e.id}` }],
              ],
            },
          });
          sent++;
        }
      } catch (err) {
        this.logger.warn(`Проверка «не пришёл»: ${err instanceof Error ? err.message : err}`);
      }
    }
    return sent;
  }

  /**
   * Курьер из графика молчит и не пришёл (Дом, 16.12.2026): сразу зовём
   * замену на оставшиеся часы — но только если без него курьеров меньше
   * прогноза. Шаблоны могли поставить лишних, тогда звать некого и незачем.
   * Возвращает строку для тревоги в группу.
   */
  async replaceNoShow(
    tenantId: string,
    missing: { courierId: string; endHour: number },
    entries: { courierId: string; date: string; startHour: number; endHour: number; status: string; dayAnswer: string | null }[],
    shifts: { courierId: string; startedAt: Date; endedAt: Date | null }[],
    today: string,
    dayStart: Date,
    now: Date,
  ): Promise<string | null> {
    const hourNow = Math.floor((now.getTime() - dayStart.getTime()) / 3_600_000);
    const from = hourNow + 1;
    if (missing.endHour - from < 2) return null;
    const f = await this.forecast.forecast(tenantId, 1);
    const need = new Array(24).fill(0);
    for (const h of f.days.find((d) => d.date === today)?.hours ?? []) need[h.hour] = h.couriers;
    const gap = noShowGap(need, entries, shifts, today, dayStart, now, from, missing.endHour);
    if (!gap) return 'Без него курьеров по прогнозу хватает — замену не зову.';
    // Замену на эти часы уже звали недавно (другой молчун) — второй раз не шлём
    const recent = await this.prisma.courierCall.findFirst({
      where: { tenantId, date: today, closedAt: null, createdBy: AUTO_WHO, createdAt: { gte: new Date(now.getTime() - 45 * 60_000) } },
      select: { id: true },
    });
    if (recent) return 'Вызов на сегодня уже открыт — ответы придут туда.';
    const scores = await this.reliability(tenantId, now);
    const { sent } = await this.call(tenantId, today, gap.startHour, gap.endHour, gap.needed, AUTO_WHO, { scores });
    return `Зову замену на ${hoursLabel(gap.startHour, gap.endHour)} — вызов ушёл ${sent} курьерам.`;
  }

  // ─── Накануне: «выходите завтра?» ────────────────────────────────

  @Cron('0 0 14 * * *', { timeZone: 'UTC' }) // 19:00 по Экибастузу
  async eveningAsk() {
    await this.askTomorrow(false);
  }

  // Повтор в 21:00 убран (Дом, 12.12.2026): через два часа после вопроса
  // он мало что даёт — вместо него «через полчаса смена» в сам день

  /**
   * Всем в графике на завтра — «выходите?» с «Да / Нет, планы изменились»
   * (Дом, 29.11.2026). `remind` — повтор тем, кто молчит.
   */
  async askTomorrow(remind: boolean, now = new Date()) {
    const tenants = await this.prisma.courierScheduleEntry.findMany({
      where: { status: 'CONFIRMED' },
      distinct: ['tenantId'],
      select: { tenantId: true },
    });
    let sent = 0;
    for (const { tenantId } of tenants) {
      const { timezone } = await this.tz(tenantId);
      const tomorrow = addDaysYmd(localYmd(now, timezone), 1);
      const entries = await this.prisma.courierScheduleEntry.findMany({
        // В 21:00 — и тем, кого система поставила после 19:00: их ещё не спрашивали
        where: remind
          ? {
              tenantId,
              date: tomorrow,
              status: 'CONFIRMED',
              OR: [{ dayAnswer: null, askedAt: { not: null }, remindedAt: null }, { askedAt: null }],
            }
          : { tenantId, date: tomorrow, status: 'CONFIRMED', askedAt: null },
        include: { courier: { select: { telegramUserId: true } } },
      });
      for (const e of entries) {
        const again = remind && !!e.askedAt;
        const { error } = await this.telegram.call(tenantId, 'sendMessage', {
          chat_id: e.courier.telegramUserId,
          parse_mode: 'HTML',
          text:
            `📅 <b>Завтра ${dayLabel(e.date)}, ${hoursLabel(e.startHour, e.endHour)} — выходите?</b>\n` +
            (again ? 'Ответьте, пожалуйста: без ответа кассе сложно планировать смену.' : 'Если планы изменились — скажите сейчас, мы найдём замену.'),
          reply_markup: {
            inline_keyboard: [
              [{ text: '✅ Да, выйду', callback_data: `${CB_DAY_YES}${e.id}` }],
              [{ text: '✖ Нет, планы изменились', callback_data: `${CB_DAY_NO}${e.id}` }],
            ],
          },
        });
        if (error) continue;
        await this.prisma.courierScheduleEntry.update({
          where: { id: e.id },
          // Спросили впервые в 21:00 — повтора уже не будет
          data: again ? { remindedAt: now } : remind ? { askedAt: now, remindedAt: now } : { askedAt: now },
        });
        sent++;
      }
    }
    return sent;
  }

  /**
   * Ответ накануне. «Нет» — запись снимается, кассирам одно сообщение, а
   * курьерам (запасным и всем, кто не в графике) сразу уходит вызов на
   * освободившиеся часы.
   */
  async answerDay(tenantId: string, entryId: string, courierId: string, yes: boolean) {
    const e = await this.prisma.courierScheduleEntry.findFirst({
      where: { id: entryId, tenantId, courierId },
      include: { courier: { select: { fullName: true } } },
    });
    if (!e) throw new NotFoundException('Запись не найдена');
    if (e.status !== 'CONFIRMED') throw new BadRequestException('Эта запись уже не в графике');
    if (yes) {
      await this.prisma.courierScheduleEntry.update({ where: { id: e.id }, data: { dayAnswer: 'YES' } });
      return { entry: e, called: false };
    }
    await this.prisma.courierScheduleEntry.update({
      where: { id: e.id },
      data: { dayAnswer: 'NO', status: 'CANCELLED', decidedBy: 'курьер накануне' },
    });
    const when = `${dayLabel(e.date)}, ${hoursLabel(e.startHour, e.endHour)}`;
    await this.softWarn(tenantId, courierId, 'LATE_NO');
    let called = false;
    try {
      // Сегодня («не смогу» после опоздания) — зовём только на оставшиеся часы
      const { timezone } = await this.tz(tenantId);
      const now = new Date();
      const today = localYmd(now, timezone);
      const hourNow = Math.floor((now.getTime() - localDayStartUtc(today, timezone).getTime()) / 3_600_000);
      const from = e.date === today ? Math.max(e.startHour, hourNow + 1) : e.startHour;
      if (e.endHour - from >= 2) {
        await this.call(tenantId, e.date, from, e.endHour, 1, AUTO_WHO);
        called = true;
      }
    } catch (err) {
      this.logger.warn(`Вызов на замену не ушёл: ${err instanceof Error ? err.message : err}`);
    }
    await this.telegram.notifyCashier(
      tenantId,
      `⚠️ <b>${esc(shortName(e.courier.fullName))} не выйдет: ${when}</b>\n` +
        (called
          ? 'Курьерам отправлен вызов на эти часы — ответы в «Кассе» → «График».'
          : 'Найдите замену в «Кассе» → «График» → «Вызвать курьеров».'),
      undefined,
      { topic: 'alerts', links: false },
    );
    return { entry: e, called };
  }

  private async onDayButton(tenantId: string, cb: TgCallbackQuery, yes: boolean, entryId: string) {
    const answer = (text: string, alert = false) =>
      this.telegram.call(tenantId, 'answerCallbackQuery', { callback_query_id: cb.id, text, show_alert: alert });
    const courier = await this.prisma.courier.findUnique({
      where: { tenantId_telegramUserId: { tenantId, telegramUserId: String(cb.from.id) } },
    });
    if (!courier || courier.status !== 'ACTIVE') return answer('Нет доступа', true);
    try {
      const { entry } = await this.answerDay(tenantId, entryId, courier.id, yes);
      await answer(yes ? 'Ждём вас!' : 'Понятно, найдём замену');
      if (cb.message) {
        await this.telegram.call(tenantId, 'editMessageText', {
          chat_id: cb.message.chat.id,
          message_id: cb.message.message_id,
          parse_mode: 'HTML',
          text: yes
            ? `✅ <b>Ждём вас: ${dayLabel(entry.date)}, ${hoursLabel(entry.startHour, entry.endHour)}</b>`
            : `✖ Вы не выходите ${dayLabel(entry.date)}. Спасибо, что предупредили.`,
        });
      }
    } catch (e) {
      const text = (e as any)?.response?.message ?? (e as Error)?.message ?? String(e);
      await answer(String(text), true);
    }
  }

  // ─── Кассирам: напоминания о графике ─────────────────────────────

  @Cron('0 5 5 * * *', { timeZone: 'UTC' }) // 10:05 по Экибастузу
  async cashierMorning() {
    await this.remindCashiers('morning');
  }

  @Cron('0 0 9 * * *', { timeZone: 'UTC' }) // 14:00 — нехватка на вечер
  async cashierDay() {
    await this.remindCashiers('day');
  }

  // «Укомплектовать завтра» в 18:00 убрано: завтрашний график собирает
  // система, кассирам пишем в 20:00, только если собрать не вышло

  /**
   * Личное сообщение каждому активному кассиру с кнопкой, которая сразу
   * открывает «График» на нужном дне. Делать нечего — не пишем.
   */
  async remindCashiers(kind: 'morning' | 'day' | 'tomorrow', now = new Date(), onlyTenant?: string) {
    const tenants = await this.prisma.cashier.findMany({
      where: { status: 'ACTIVE', ...(onlyTenant ? { tenantId: onlyTenant } : {}) },
      distinct: ['tenantId'],
      select: { tenantId: true },
    });
    let sent = 0;
    for (const { tenantId } of tenants) {
      try {
        const { timezone, slug } = await this.tz(tenantId);
        const today = localYmd(now, timezone);
        const date = kind === 'tomorrow' ? addDaysYmd(today, 1) : today;
        const week = await this.week(tenantId);
        const day = week.days.find((d) => d.date === date);
        if (!day) continue;
        // Днём — только часы, на которые ещё успеем позвать: со следующего
        const hourNow = Number(
          new Intl.DateTimeFormat('en-GB', { hour: '2-digit', hourCycle: 'h23', timeZone: timezone }).format(now),
        );
        const text = cashierScheduleText(kind, day, kind === 'day' ? hourNow + 1 : 0);
        if (!text) continue;
        const base = cashierAppUrl(slug);
        const cashiers = await this.prisma.cashier.findMany({
          where: { tenantId, status: 'ACTIVE' },
          select: { telegramUserId: true },
        });
        for (const c of cashiers) {
          const { error } = await this.telegram.call(tenantId, 'sendMessage', {
            chat_id: c.telegramUserId,
            parse_mode: 'HTML',
            text,
            ...(base
              ? {
                  reply_markup: {
                    inline_keyboard: [[{ text: '📅 Открыть график', web_app: { url: `${base}&tab=schedule&day=${date}` } }]],
                  },
                }
              : {}),
          });
          if (!error) sent++;
        }
      } catch (e) {
        this.logger.warn(`Напоминание кассирам о графике не ушло: ${e instanceof Error ? e.message : e}`);
      }
    }
    return sent;
  }

  // ─── Автографик (Дом, 11.12.2026) ──────────────────────────────────

  /**
   * Невидимые баллы надёжности за 60 дней: вышел по графику, не пришёл,
   * отказался накануне. Курьерам не показываем.
   */
  async reliability(tenantId: string, now = new Date()) {
    const { timezone } = await this.tz(tenantId);
    const today = localYmd(now, timezone);
    const from = addDaysYmd(today, -60);
    const since = localDayStartUtc(from, timezone);
    const [couriers, entries, shifts, noShows] = await Promise.all([
      this.prisma.courier.findMany({ where: { tenantId }, select: { id: true } }),
      this.prisma.courierScheduleEntry.findMany({
        // До завтра включительно: отказ накануне — это запись на завтра
        where: { tenantId, date: { gte: from, lte: addDaysYmd(today, 1) }, OR: [{ status: 'CONFIRMED' }, { dayAnswer: 'NO' }] },
        select: { courierId: true, date: true, endHour: true, status: true, dayAnswer: true },
      }),
      this.prisma.courierShift.findMany({
        where: { tenantId, startedAt: { gte: since } },
        select: { courierId: true, startedAt: true },
      }),
      this.prisma.deliveryTaskEvent.findMany({
        where: { tenantId, type: 'NO_SHOW', at: { gte: since } },
        select: { courierId: true, at: true },
      }),
    ]);
    const came = new Set(shifts.map((s) => `${s.courierId}:${localYmd(s.startedAt, timezone)}`));
    const hourNow = Math.floor((now.getTime() - localDayStartUtc(today, timezone).getTime()) / 3_600_000);
    const over = (e: { date: string; endHour: number }) => e.date < today || (e.date === today && e.endHour <= hourNow);
    const map = new Map<string, number>();
    for (const c of couriers) {
      const mine = entries.filter((e) => e.courierId === c.id);
      const done = mine.filter((e) => e.status === 'CONFIRMED' && e.dayAnswer !== 'NO' && over(e));
      // Опоздал на полчаса и больше, но пришёл — как отказ накануне
      const late = noShows.filter((n) => n.courierId === c.id && came.has(`${c.id}:${localYmd(n.at, timezone)}`)).length;
      map.set(
        c.id,
        reliabilityScore({
          worked: done.filter((e) => came.has(`${c.id}:${e.date}`)).length,
          noShows: done.filter((e) => !came.has(`${c.id}:${e.date}`)).length,
          lateNo: mine.filter((e) => e.dayAnswer === 'NO').length + late,
        }),
      );
    }
    return map;
  }

  /** Был в графике и за весь свой отрезок так и не вышел — один раз за день */
  private async dayMissed(tenantId: string, courierId: string, entryId: string, dayStart: Date, now: Date) {
    const seen = await this.prisma.deliveryTaskEvent.findFirst({
      where: { tenantId, courierId, type: MISSED_EVENT, at: { gte: dayStart } },
      select: { id: true },
    });
    if (seen) return;
    await this.prisma.deliveryTaskEvent.create({
      data: { tenantId, courierId, type: MISSED_EVENT, actor: 'SYSTEM', meta: { entryId } },
    });
    await this.softWarn(tenantId, courierId, 'NO_SHOW', now);
    await this.coreMissedAlert(tenantId, courierId, now).catch((e) =>
      this.logger.warn(`Тревога по основному не ушла: ${e instanceof Error ? e.message : e}`),
    );
  }

  /**
   * «Основной», который пропускает свои смены (Дом, 16.12.2026): два
   * пропуска за 14 дней — в группу админов с кнопками «В архив», «Снять
   * основного», «Оставить». Не чаще раза в неделю на курьера.
   */
  async coreMissedAlert(tenantId: string, courierId: string, now = new Date()) {
    const courier = await this.prisma.courier.findFirst({
      where: { id: courierId, tenantId, status: 'ACTIVE', isCore: true },
      select: { id: true, fullName: true, phone: true },
    });
    if (!courier) return false;
    const missed = await this.prisma.deliveryTaskEvent.findMany({
      where: { tenantId, courierId, type: MISSED_EVENT, at: { gte: new Date(now.getTime() - 14 * 86_400_000) } },
      select: { at: true },
      orderBy: { at: 'asc' },
    });
    if (missed.length < CORE_MISSED_LIMIT) return false;
    const told = await this.prisma.deliveryTaskEvent.findFirst({
      where: { tenantId, courierId, type: CORE_ALERT_EVENT, at: { gte: new Date(now.getTime() - 7 * 86_400_000) } },
      select: { id: true },
    });
    if (told) return false;
    const chat = await this.telegram.adminChatId(tenantId);
    if (!chat) return false;
    const { timezone } = await this.tz(tenantId);
    const last = await this.prisma.courierShift.findFirst({ where: { courierId }, orderBy: { startedAt: 'desc' }, select: { startedAt: true } });
    const d = (x: Date) => x.toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit', timeZone: timezone });
    await this.prisma.deliveryTaskEvent.create({ data: { tenantId, courierId, type: CORE_ALERT_EVENT, actor: 'SYSTEM' } });
    await this.telegram.call(tenantId, 'sendMessage', {
      chat_id: chat,
      topic: 'couriers',
      parse_mode: 'HTML',
      text:
        `⚠️ <b>${esc(courier.fullName)}</b> отмечен основным, но пропустил смены по графику: ` +
        `${missed.length} за 14 дней (${missed.map((m) => d(m.at)).join(', ')}). ` +
        `Последняя смена: ${last ? d(last.startedAt) : 'не было'}.` +
        (courier.phone ? `\nТелефон: ${esc(courier.phone)}` : '') +
        '\nЕго обычная неделя ставит его в график — и система думает, что курьер есть.',
      reply_markup: {
        inline_keyboard: [
          [
            { text: '🗄 В архив', callback_data: `act:arc:${courier.id}` },
            { text: 'Снять «основной»', callback_data: `act:unc:${courier.id}` },
          ],
          [{ text: 'Оставить', callback_data: `act:keep:${courier.id}` }],
        ],
      },
    });
    return true;
  }

  /** «Еду» / «Сегодня не смогу» на вопрос после опоздания */
  private async onLateButton(tenantId: string, cb: TgCallbackQuery, going: boolean, entryId: string, soon = false) {
    const answer = (text: string, alert = false) =>
      this.telegram.call(tenantId, 'answerCallbackQuery', { callback_query_id: cb.id, text, show_alert: alert });
    const courier = await this.prisma.courier.findUnique({
      where: { tenantId_telegramUserId: { tenantId, telegramUserId: String(cb.from.id) } },
    });
    if (!courier || courier.status !== 'ACTIVE') return answer('Нет доступа', true);
    const edit = (text: string) =>
      cb.message
        ? this.telegram.call(tenantId, 'editMessageText', {
            chat_id: cb.message.chat.id,
            message_id: cb.message.message_id,
            parse_mode: 'HTML',
            text,
          })
        : null;
    try {
      if (going) {
        const e = await this.prisma.courierScheduleEntry.findFirst({ where: { id: entryId, tenantId, courierId: courier.id } });
        if (!e || e.status !== 'CONFIRMED') return answer('Эта запись уже не в графике', true);
        if (soon) {
          // До начала смены «еду» — норма, админов не дёргаем
          if (!e.dayAnswer) await this.prisma.courierScheduleEntry.update({ where: { id: e.id }, data: { dayAnswer: 'YES' } });
          await answer('Ждём вас!');
          await edit(`🛵 <b>Ждём вас с ${e.startHour}:00!</b> Отметьтесь «Я на месте» у раздачи, как приедете.`);
          return;
        }
        await this.telegram.notify(tenantId, `🛵 <b>${esc(shortName(courier.fullName))} едет</b> — ответил, что скоро будет.`, 'alerts', { silent: true });
        await answer('Ждём вас!');
        await edit('🛵 <b>Ждём вас!</b> Отметьтесь «Я на месте» у раздачи, как приедете.');
        return;
      }
      await this.answerDay(tenantId, entryId, courier.id, false);
      await answer('Понятно, найдём замену');
      await edit('✖ Сегодня вы не выходите. Спасибо, что ответили.');
    } catch (e) {
      const text = (e as any)?.response?.message ?? (e as Error)?.message ?? String(e);
      await answer(String(text), true);
    }
  }

  /**
   * Мягко предупредить курьера, что подводить — значит реже получать смены
   * (Дом, 11.12.2026). Баллов не показываем, штрафов нет. «Не пришёл» —
   * сразу; отказ накануне — только если такое уже не первый раз. Не чаще
   * раза в сутки.
   */
  async softWarn(tenantId: string, courierId: string, why: 'NO_SHOW' | 'LATE_NO', now = new Date()) {
    try {
      const recent = await this.prisma.deliveryTaskEvent.findFirst({
        where: { tenantId, courierId, type: RELIABILITY_EVENT, at: { gte: new Date(now.getTime() - 86_400_000) } },
        select: { id: true },
      });
      if (recent) return false;
      const score = (await this.reliability(tenantId, now)).get(courierId) ?? 1;
      const text = softWarnText(why, score);
      if (!text) return false;
      const courier = await this.prisma.courier.findFirst({ where: { id: courierId, tenantId }, select: { telegramUserId: true } });
      if (!courier) return false;
      await this.tell(tenantId, courier.telegramUserId, text);
      await this.prisma.deliveryTaskEvent.create({
        data: { tenantId, courierId, type: RELIABILITY_EVENT, actor: 'SYSTEM', meta: { why, score: Math.round(score * 100) / 100 } },
      });
      return true;
    } catch (e) {
      this.logger.warn(`Предупреждение о надёжности: ${e instanceof Error ? e.message : e}`);
      return false;
    }
  }

  @Cron('0 0 11 * * *', { timeZone: 'UTC' }) // 16:00 — первая попытка на завтра
  async autoFirst() {
    await this.autoAll('first');
  }

  @Cron('0 0 13 * * *', { timeZone: 'UTC' }) // 18:00 — вторая, зовём всех
  async autoSecond() {
    await this.autoAll('second');
  }

  @Cron('0 0 15 * * *', { timeZone: 'UTC' }) // 20:00 — итог в группу админов
  async autoFinal() {
    await this.autoAll('final');
  }

  /** Каждые 15 минут: отклики на вызовы системы — принять или ждать */
  @Cron('0 7,22,37,52 * * * *')
  async autoSettle(now = new Date()) {
    const open = await this.prisma.courierCall.findMany({
      where: { createdBy: AUTO_WHO, closedAt: null, date: { gte: localYmd(new Date(now.getTime() - 86_400_000), 'UTC') } },
      distinct: ['tenantId', 'date'],
      select: { tenantId: true, date: true },
    });
    for (const o of open) {
      try {
        await this.autoDay(o.tenantId, o.date, null, now);
      } catch (e) {
        this.logger.warn(`Автоприём откликов: ${e instanceof Error ? e.message : e}`);
      }
    }
  }

  private async autoAll(attempt: 'first' | 'second' | 'final', now = new Date()) {
    const tenants = await this.prisma.courier.findMany({
      where: { status: 'ACTIVE' },
      distinct: ['tenantId'],
      select: { tenantId: true },
    });
    for (const { tenantId } of tenants) {
      try {
        const { timezone } = await this.tz(tenantId);
        await this.autoDay(tenantId, addDaysYmd(localYmd(now, timezone), 1), attempt, now);
      } catch (e) {
        this.logger.warn(`Автографик (${attempt}): ${e instanceof Error ? e.message : e}`);
      }
    }
  }

  /**
   * Собрать день по прогнозу: кто записался или откликнулся — по
   * надёжности на часы, где не хватает; остальные записи — в запас. На
   * попытках зовём на дыры от двух часов; в итоге пишем админам.
   */
  async autoDay(tenantId: string, date: string, attempt: 'first' | 'second' | 'final' | null, now = new Date()) {
    const { settings, timezone } = await this.tz(tenantId);
    const today = localYmd(now, timezone);
    if (date < today) return null;
    const f = await this.forecast.forecast(tenantId, 2);
    const day = f.days.find((d) => d.date === date);
    const need = Array.from({ length: 24 }, () => 0);
    for (const h of day?.hours ?? []) need[h.hour] = h.couriers;
    const open = new Set(this.openHours(settings, timezone, date));
    // Сегодня — только часы впереди: прошедшие уже не закрыть
    const hourNow = Math.floor((now.getTime() - localDayStartUtc(today, timezone).getTime()) / 3_600_000);
    for (let h = 0; h < 24; h++) if (!open.has(h) || (date === today && h <= hourNow)) need[h] = 0;
    // Прогноза нет (новое заведение, выходной) — ничего не решаем сами,
    // иначе все записавшиеся ушли бы в запас
    if (need.every((n) => n === 0)) return null;

    const scores = await this.reliability(tenantId, now);
    const score = (id: string) => scores.get(id) ?? 2 / 3;
    const entries = await this.prisma.courierScheduleEntry.findMany({
      where: { tenantId, date, status: { in: ['SIGNED', 'CONFIRMED', 'RESERVE'] } },
      include: { courier: { select: { isCore: true, telegramUserId: true, fullName: true, status: true } } },
    });
    const calls = await this.prisma.courierCall.findMany({
      where: { tenantId, date, closedAt: null, createdBy: AUTO_WHO },
      include: {
        responses: {
          where: { answer: 'CAN', status: 'PENDING' },
          include: { courier: { select: { telegramUserId: true, status: true } } },
        },
      },
    });
    const fixed = entries.filter((e) => e.status === 'CONFIRMED');
    const candidates: Candidate[] = [
      // Основной ждёт решения админа — его дни решает админ, не система
      ...entries
        .filter((e) => e.status !== 'CONFIRMED' && e.courier.status === 'ACTIVE' && !(e.courier.isCore && e.status === 'SIGNED'))
        .map((e) => ({ kind: 'ENTRY' as const, id: e.id, courierId: e.courierId, startHour: e.startHour, endHour: e.endHour, score: score(e.courierId), status: e.status })),
      ...calls.flatMap((c) =>
        c.responses
          .filter((r) => r.courier.status === 'ACTIVE')
          .map((r) => ({
            kind: 'RESPONSE' as const,
            id: r.id,
            courierId: r.courierId,
            startHour: r.startHour ?? c.startHour,
            endHour: r.endHour ?? c.endHour,
            score: score(r.courierId),
          })),
      ),
    ];
    const { decisions, gap } = planDay(need, fixed, candidates);
    const chatOf = new Map<string, string>([
      ...entries.map((e) => [e.courierId, e.courier.telegramUserId] as [string, string]),
      ...calls.flatMap((c) => c.responses.map((r) => [r.courierId, r.courier.telegramUserId] as [string, string])),
    ]);
    let confirmed = 0;
    for (const d of decisions) {
      const chat = chatOf.get(d.c.courierId);
      if (d.action === 'CONFIRM') {
        if (d.c.kind === 'RESPONSE') {
          await this.prisma.courierCallResponse.update({ where: { id: d.c.id }, data: { status: 'ACCEPTED', decidedBy: AUTO_WHO } });
        }
        await this.prisma.courierScheduleEntry.upsert({
          where: { courierId_date: { courierId: d.c.courierId, date } },
          create: { tenantId, courierId: d.c.courierId, date, startHour: d.startHour, endHour: d.endHour, status: 'CONFIRMED', source: d.c.kind === 'RESPONSE' ? 'CALL' : 'COURIER', decidedBy: AUTO_WHO },
          update: { startHour: d.startHour, endHour: d.endHour, status: 'CONFIRMED', decidedBy: AUTO_WHO, ...(d.c.kind === 'RESPONSE' ? { source: 'CALL' } : {}) },
        });
        if (chat) await this.tell(tenantId, chat, autoConfirmText(date, d.c, d.startHour, d.endHour));
        confirmed++;
      } else if (d.action === 'RESERVE' && d.c.status !== 'RESERVE') {
        await this.prisma.courierScheduleEntry.update({ where: { id: d.c.id }, data: { status: 'RESERVE', decidedBy: AUTO_WHO } });
        if (chat) await this.tell(tenantId, chat, statusText('RESERVE', date, d.c.startHour, d.c.endHour));
      }
    }

    const spans = gapSpans(gap);
    if (!spans.length) {
      // Всё закрыто — вызовы закрываем, кто откликнулся зря — спасибо
      const placed = new Set(decisions.filter((d) => d.action === 'CONFIRM').map((d) => d.c.courierId));
      for (const d of decisions) {
        if (d.action !== 'WAIT' || d.c.kind !== 'RESPONSE') continue;
        await this.prisma.courierCallResponse.update({ where: { id: d.c.id }, data: { status: 'REJECTED', decidedBy: AUTO_WHO } });
        const chat = chatOf.get(d.c.courierId);
        if (chat && !placed.has(d.c.courierId)) {
          await this.tell(
            tenantId,
            chat,
            `Спасибо, что откликнулись! На ${dayLabel(date)} ${hoursLabel(d.c.startHour, d.c.endHour)} курьеров уже хватает.`,
          );
        }
      }
      if (calls.length) {
        await this.prisma.courierCall.updateMany({ where: { id: { in: calls.map((c) => c.id) } }, data: { closedAt: now } });
      }
    } else if (attempt === 'first' || attempt === 'second') {
      // Кто уже ответил на вызов системы на этот день — второй раз не зовём
      const answered = await this.prisma.courierCallResponse.findMany({
        where: { call: { tenantId, date, createdBy: AUTO_WHO } },
        select: { courierId: true },
      });
      const skip = new Set(answered.map((a) => a.courierId));
      for (const sp of spans) {
        await this.call(tenantId, date, sp.startHour, sp.endHour, sp.needed, AUTO_WHO, {
          skip,
          scores,
          minScore: attempt === 'first' ? LOW_RELIABILITY : 0,
        });
      }
    }

    if (attempt === 'final') {
      const team = await this.prisma.courierScheduleEntry.findMany({
        where: { tenantId, date, status: 'CONFIRMED' },
        include: { courier: { select: { fullName: true } } },
        orderBy: { startHour: 'asc' },
      });
      const list = team.map((e) => `• ${esc(shortName(e.courier.fullName))} ${hoursLabel(e.startHour, e.endHour)}`).join('\n');
      if (spans.length) {
        await this.telegram.notify(
          tenantId,
          `⚠️ <b>График на ${dayLabel(date)} собрать не получилось</b>\n` +
            `Не хватает: ${hoursList(spans)}.\n${list ? `В графике:\n${list}\n` : ''}` +
            'Вызовы курьерам открыты — отклики примите в «Кассе» → «График» или позовите курьеров сами.', 'couriers',
        );
        await this.remindCashiers('tomorrow', now, tenantId);
      } else if (team.length) {
        await this.telegram.notify(tenantId, `📅 <b>График на ${dayLabel(date)} собран</b>\n${list}`, 'couriers', { silent: true });
      }
    }
    return { date, confirmed, spans };
  }

  // ─── Кнопки в чате курьера ───────────────────────────────────────

  private async onTelegram(tenantId: string, update: TgUpdate): Promise<boolean> {
    const cb = update.callback_query;
    const data = cb?.data ?? '';
    if (!cb) return false;
    if (data.startsWith(CB_SOON_GO) || data.startsWith(CB_SOON_NO)) {
      await this.onLateButton(tenantId, cb, data.startsWith(CB_SOON_GO), data.slice(CB_SOON_GO.length), true);
      return true;
    }
    if (data.startsWith(CB_LATE_GO) || data.startsWith(CB_LATE_NO)) {
      await this.onLateButton(tenantId, cb, data.startsWith(CB_LATE_GO), data.slice(CB_LATE_GO.length));
      return true;
    }
    if (data.startsWith(CB_CORE_YES) || data.startsWith(CB_CORE_NO)) {
      await this.onCoreButton(tenantId, cb, data.startsWith(CB_CORE_YES), data.slice(CB_CORE_YES.length));
      return true;
    }
    if (data.startsWith(CB_DAY_YES) || data.startsWith(CB_DAY_NO)) {
      await this.onDayButton(tenantId, cb, data.startsWith(CB_DAY_YES), data.slice(CB_DAY_YES.length));
      return true;
    }
    if (!data.startsWith(CB_YES) && !data.startsWith(CB_NO)) return false;
    await this.onCallButton(tenantId, cb, data.startsWith(CB_YES), data.slice(CB_YES.length));
    return true;
  }

  private async onCallButton(tenantId: string, cb: TgCallbackQuery, can: boolean, callId: string) {
    const answer = (text: string, alert = false) =>
      this.telegram.call(tenantId, 'answerCallbackQuery', { callback_query_id: cb.id, text, show_alert: alert });
    const courier = await this.prisma.courier.findUnique({
      where: { tenantId_telegramUserId: { tenantId, telegramUserId: String(cb.from.id) } },
    });
    if (!courier || courier.status !== 'ACTIVE') return answer('Нет доступа', true);
    try {
      const { call, accepted } = await this.respond(tenantId, courier.id, callId, can);
      const auto = call.createdBy === AUTO_WHO;
      const live = call.createdBy === LIVE_WHO;
      await answer(
        can
          ? live
            ? accepted ? 'Ждём вас!' : 'Спасибо! Курьер уже нашёлся'
            : auto ? 'Спасибо! Ответ — в течение 15 минут' : 'Спасибо! Кассир подтвердит'
          : 'Понятно, спасибо',
      );
      if (cb.message) {
        await this.telegram.call(tenantId, 'editMessageText', {
          chat_id: cb.message.chat.id,
          message_id: cb.message.message_id,
          parse_mode: 'HTML',
          text:
            `🛵 <b>${dayLabel(call.date)}, ${hoursLabel(call.startHour, call.endHour)}</b>\n` +
            (can
              ? live
                ? accepted
                  ? '✅ Вы ответили: смогу. Вы в графике — ждём вас!'
                  : 'Спасибо, что откликнулись! Курьер уже нашёлся.'
                : auto
                ? '✅ Вы ответили: смогу. Ответ придёт в течение 15 минут.'
                : '✅ Вы ответили: смогу. Ждите подтверждения кассира.'
              : '✖ Вы ответили: не смогу.'),
        });
      }
    } catch (e) {
      const text = (e as any)?.response?.message ?? (e as Error)?.message ?? String(e);
      await answer(String(text), true);
    }
  }

  private async tell(tenantId: string, chatId: string, text: string) {
    try {
      await this.assignment.sendToCourier(tenantId, chatId, text);
    } catch (e) {
      this.logger.warn(`Курьеру ${chatId} не ушло про график: ${e instanceof Error ? e.message : e}`);
    }
  }
}

/** Группе админов: курьер откликнулся на срочный вызов */
export function liveAcceptText(fullName: string, start: number, end: number, left: number): string {
  return (
    `🛵 <b>${esc(shortName(fullName))} едет на вызов</b> — в графике сегодня ${hoursLabel(start, end)}.\n` +
    (left > 0 ? `Нужен ещё ${left}, вызов открыт.` : 'Курьеров хватает, вызов закрыт.')
  );
}

function statusText(status: string, date: string, start: number, end: number) {
  const when = `${dayLabel(date)}, ${hoursLabel(start, end)}`;
  if (status === 'CONFIRMED') return `📅 Вы в графике: ${when}. Ждём вас — отметьтесь «Я на месте» у раздачи.`;
  if (status === 'RESERVE') return `📅 Вы в запасе: ${when}. Если понадобитесь — напишем заранее.`;
  return `📅 Запись на ${when} снята кассой. Если это ошибка — напишите кассиру.`;
}


/** Сообщение админам: основной поставил себе график */
export function coreSubmitText(fullName: string, entries: { date: string; startHour: number; endHour: number }[]): string {
  const lines = entries.map((e) => `• ${dayLabel(e.date)}, ${hoursLabel(e.startHour, e.endHour)}`);
  return (
    `⭐ <b>${esc(shortName(fullName))} поставил(а) себе график</b> — ${entries.length} дн.\n` +
    `${lines.join('\n')}\n\nПодтвердите — дни встанут в график. Накануне вечером курьера спросим, всё ли в силе.`
  );
}

/**
 * Что напомнить основному: график кончается или его нет; отметил дни, но
 * не отправил на подтверждение. null — всё в порядке.
 */
export function coreRemindText(
  entries: { date: string; status: string; decidedBy?: string | null }[],
  today: string,
): string | null {
  const signed = entries.filter((e) => e.status === 'SIGNED' && e.decidedBy !== SENT_TO_ADMINS).length;
  const last = entries.map((e) => e.date).sort().pop() ?? null;
  if (!last || last <= addDaysYmd(today, CORE_REMIND_DAYS)) {
    return (
      '📅 <b>' + (last ? `Ваш график заканчивается ${dayLabel(last)}` : 'Ваш график не заполнен') + '</b>\n' +
      'Отметьте, когда выйдете в ближайшие 1–4 недели, и нажмите «Отправить на подтверждение». ' +
      'Так система заранее знает, кто будет, и не зовёт лишних.'
    );
  }
  if (signed > 0) {
    return `📅 <b>${signed} дн. не отправлены на подтверждение</b>\nОткройте «Мой график» и нажмите «Отправить на подтверждение».`;
  }
  return null;
}

/** «Вы в графике» от системы; поставили не на все часы — объясняем почему */
export function autoConfirmText(date: string, c: { startHour: number; endHour: number; kind: string }, start: number, end: number) {
  const base = statusText('CONFIRMED', date, start, end);
  if (c.startHour === start && c.endHour === end) return base;
  const what = c.kind === 'RESPONSE' ? 'Вы откликнулись' : 'Вы записались';
  return `${base}\n${what} на ${hoursLabel(c.startHour, c.endHour)} — в остальные часы курьеров хватает.`;
}

/**
 * Мягкое предупреждение: без цифр и угроз — что система замечает и что
 * будет реже звать. null — не пишем (первый отказ накануне — бывает).
 */
export function softWarnText(why: 'NO_SHOW' | 'LATE_NO', score: number): string | null {
  if (why === 'LATE_NO' && score >= LOW_RELIABILITY) return null;
  const head =
    why === 'NO_SHOW'
      ? 'Сегодня вы были в графике, но не вышли на смену.'
      : 'В последнее время вы несколько раз отменяли выход накануне.';
  return (
    `🙏 ${head} Бывает, всё понимаем.\n` +
    'Графики теперь собирает система: в первую очередь она ставит и зовёт тех, кто выходит, как записался. ' +
    'Если планы меняются — снимите день в «Мой график» заранее, тогда это не считается.'
  );
}

/** Курьеру через полчаса после начала его часов, если не отметился */
export function lateAskText(start: number, end: number) {
  return (
    `⏰ <b>Вы в графике сегодня с ${start}:00 до ${end}:00</b>, а отметки у раздачи пока нет.\n` +
    'Вы едете? Если сегодня не получится — скажите, мы найдём замену.'
  );
}

/** За полчаса до часов курьера */
export function soonText(start: number, end: number) {
  return (
    `⏰ <b>Через полчаса смена: сегодня с ${start}:00 до ${end}:00</b>\n` +
    'Ждём у раздачи. Если не получается — нажмите «Сегодня не смогу», мы найдём замену.'
  );
}
