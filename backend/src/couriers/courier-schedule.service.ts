import { BadRequestException, Injectable, Logger, NotFoundException, OnModuleInit } from '@nestjs/common';
import { AvailabilityService } from '../availability/availability.service';
import { PrismaService } from '../prisma/prisma.service';
import { TelegramService } from '../telegram/telegram.service';
import { TelegramUpdatesService } from '../telegram/telegram-updates.service';
import { TgCallbackQuery, TgUpdate } from '../telegram/telegram.types';
import { AssignmentService, courierAppUrl } from './assignment.service';
import { CourierActorValue } from './courier-auth.guard';
import { DeliveryForecastService, localDayStartUtc, localYmd } from './delivery-forecast.service';
import { addDaysYmd, courierHours } from './forecast';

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
const CB_YES = 'sc:y:';
const CB_NO = 'sc:n:';
const WD = ['вс', 'пн', 'вт', 'ср', 'чт', 'пт', 'сб'];

export const dayLabel = (ymd: string) =>
  `${WD[new Date(`${ymd}T00:00:00Z`).getUTCDay()]} ${ymd.slice(8, 10)}.${ymd.slice(5, 7)}`;
export const hoursLabel = (start: number, end: number) => `${start}:00–${end}:00`;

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
    const dates = Array.from({ length: HORIZON_DAYS }, (_, i) => addDaysYmd(today, i));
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
          entry: e ? { startHour: e.startHour, endHour: e.endHour, status: e.status } : null,
        };
      }),
      calls,
    };
  }

  async setMine(actor: CourierActorValue, date: string, startHour: number, endHour: number) {
    const { settings, timezone } = await this.tz(actor.tenantId);
    const today = localYmd(new Date(), timezone);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date < today || date > addDaysYmd(today, HORIZON_DAYS - 1)) {
      throw new BadRequestException('Записаться можно на неделю вперёд');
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
    await this.prisma.courierScheduleEntry.updateMany({
      where: { courierId: actor.courier.id, date, status: { not: 'CANCELLED' } },
      data: { status: 'CANCELLED', source: 'COURIER' },
    });
    return this.myWeek(actor);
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
  async week(tenantId: string) {
    const f = await this.forecast.forecast(tenantId, HORIZON_DAYS);
    const dates = f.days.map((d) => d.date);
    const [entries, calls] = await Promise.all([
      this.prisma.courierScheduleEntry.findMany({
        where: { tenantId, date: { in: dates } },
        include: { courier: { select: { id: true, fullName: true, phone: true } } },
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
        const mine = entries.filter((e) => e.date === d.date);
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
  async call(tenantId: string, date: string, startHour: number, endHour: number, needed: number, who: string) {
    const { settings, timezone, slug } = await this.tz(tenantId);
    this.assertHours(this.openHours(settings, timezone, date), startHour, endHour);
    const call = await this.prisma.courierCall.create({
      data: { tenantId, date, startHour, endHour, needed: Math.max(1, needed), createdBy: who },
    });
    const busy = await this.prisma.courierScheduleEntry.findMany({
      where: { tenantId, date, status: { in: ACTIVE } },
      select: { courierId: true },
    });
    const skip = new Set(busy.map((b) => b.courierId));
    const couriers = await this.prisma.courier.findMany({
      where: { tenantId, status: 'ACTIVE' },
      select: { id: true, telegramUserId: true },
    });
    const url = courierAppUrl(slug);
    let sent = 0;
    for (const c of couriers) {
      if (skip.has(c.id)) continue;
      const { error } = await this.telegram.call(tenantId, 'sendMessage', {
        chat_id: c.telegramUserId,
        parse_mode: 'HTML',
        text:
          `🛵 <b>Нужен курьер: ${dayLabel(date)}, ${hoursLabel(startHour, endHour)}</b>\n` +
          'Сможете выйти? Если только на часть времени — нажмите «Смогу часть» и выберите часы.',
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
    if (call.closedAt) throw new BadRequestException('Этот вызов уже закрыт');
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
    return { ok: true, call };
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

  async closeCall(tenantId: string, callId: string) {
    await this.prisma.courierCall.updateMany({ where: { id: callId, tenantId, closedAt: null }, data: { closedAt: new Date() } });
    return { ok: true };
  }

  /** Открытые вызовы, на которые курьер ещё не ответил — для его приложения */
  private async openCallsFor(tenantId: string, courierId: string, today: string) {
    const calls = await this.prisma.courierCall.findMany({
      where: { tenantId, closedAt: null, date: { gte: today } },
      include: { responses: { where: { courierId } } },
      orderBy: { date: 'asc' },
    });
    return calls.map((c) => ({
      id: c.id,
      date: c.date,
      label: dayLabel(c.date),
      startHour: c.startHour,
      endHour: c.endHour,
      answer: c.responses[0]?.answer ?? null,
      status: c.responses[0]?.status ?? null,
    }));
  }

  // ─── Кнопки в чате курьера ───────────────────────────────────────

  private async onTelegram(tenantId: string, update: TgUpdate): Promise<boolean> {
    const cb = update.callback_query;
    const data = cb?.data ?? '';
    if (!cb || (!data.startsWith(CB_YES) && !data.startsWith(CB_NO))) return false;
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
      const { call } = await this.respond(tenantId, courier.id, callId, can);
      await answer(can ? 'Спасибо! Кассир подтвердит' : 'Понятно, спасибо');
      if (cb.message) {
        await this.telegram.call(tenantId, 'editMessageText', {
          chat_id: cb.message.chat.id,
          message_id: cb.message.message_id,
          parse_mode: 'HTML',
          text:
            `🛵 <b>${dayLabel(call.date)}, ${hoursLabel(call.startHour, call.endHour)}</b>\n` +
            (can ? '✅ Вы ответили: смогу. Ждите подтверждения кассира.' : '✖ Вы ответили: не смогу.'),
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

function statusText(status: string, date: string, start: number, end: number) {
  const when = `${dayLabel(date)}, ${hoursLabel(start, end)}`;
  if (status === 'CONFIRMED') return `📅 Вы в графике: ${when}. Ждём вас — отметьтесь «Я на месте» у раздачи.`;
  if (status === 'RESERVE') return `📅 Вы в запасе: ${when}. Если понадобитесь — напишем заранее.`;
  return `📅 Запись на ${when} снята кассой. Если это ошибка — напишите кассиру.`;
}

