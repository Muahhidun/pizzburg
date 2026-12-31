import { BadRequestException, Injectable, Logger, OnModuleInit, Optional } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { TelegramUpdatesService } from '../telegram/telegram-updates.service';
import { TelegramService } from '../telegram/telegram.service';
import { TgUpdate } from '../telegram/telegram.types';

/**
 * Трансляция геопозиции курьера в чате с ботом — проба (Дом, 07.12.2026).
 *
 * Курьер включает «Геопозиция → Транслировать → Пока не выключу». Телеграм
 * присылает первую точку сообщением, а дальше правит его — каждая правка
 * приходит боту как `edited_message`. Выключение тоже видно: последняя правка
 * приходит без `live_period` (проба 08.12). По точкам смены курьеру сами
 * отмечаются «Я на месте» и «Доставлен» (courier-trace.ts, Дом, 09.12.2026).
 * Принимаем от курьеров из `settings.couriers.livePilot`, а с
 * `settings.couriers.liveAll` — от всех (Дом, 19.12.2026: трансляция
 * обязательна всем, без неё скан QR не выдаёт заказ).
 */
export const LIVE_EVENT = 'LIVE_LOCATION';

/** Выключатели в «Курьеры → Правила» */
export const COURIER_RULES = ['liveAll', 'traceAuto', 'customerNotices', 'routeAlerts'] as const;

type TgLocation = {
  latitude: number;
  longitude: number;
  horizontal_accuracy?: number;
  live_period?: number;
  heading?: number;
};

type LocMessage = {
  message_id: number;
  date: number;
  edit_date?: number;
  chat: { id: number };
  from?: { id: number };
  location?: TgLocation;
};

/** `until` — когда трансляция выключится сама; null — «пока не выключу» или не идёт */
export type LiveStatus = { on: boolean; lastAt: string | null; startedAt: string | null; until?: string | null };

type LiveEvent = { at: Date; meta: unknown };

/** Сколько последних событий смотреть: разовые точки поверх трансляции пропускаем */
export const LIVE_LOOKBACK = 20;

@Injectable()
export class CourierLiveService implements OnModuleInit {
  private readonly logger = new Logger(CourierLiveService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly telegram: TelegramService,
    @Optional() private readonly updates?: TelegramUpdatesService,
  ) {}

  onModuleInit() {
    this.updates?.register((tenantId, update) => this.onTelegram(tenantId, update));
  }

  async onTelegram(tenantId: string, update: TgUpdate): Promise<boolean> {
    const raw = update as TgUpdate & { edited_message?: LocMessage };
    const edited = !!raw.edited_message;
    const msg = (raw.edited_message ?? raw.message) as LocMessage | undefined;
    if (!msg?.location || !msg.from) return false;
    const courier = await this.prisma.courier.findUnique({
      where: { tenantId_telegramUserId: { tenantId, telegramUserId: String(msg.from.id) } },
      select: { id: true, tenant: { select: { settings: true } } },
    });
    if (!courier || !liveCourier(courier.tenant.settings, courier.id)) return false;

    const loc = msg.location;
    const shift = await this.prisma.courierShift.findFirst({
      where: { courierId: courier.id, endedAt: null },
      select: { id: true },
    });
    const live = loc.live_period ?? null;
    // Телеграм присылает правку без live_period, когда курьер выключил трансляцию
    const stopped = edited && !live;
    // Разовая точка, а трансляция уже идёт — так и скажем (20.12.2026:
    // курьер жала синюю «Отправить выбранную» поверх трансляции)
    const runningBefore = !edited && !live ? await this.status(courier.id) : null;
    const reply = () => startText(live, runningBefore);
    const session = { live, start: msg.date, msg: msg.message_id, edited };

    if (!shift) {
      // Вне смены координаты не храним (Дом, 09.12.2026). Пишем только начало
      // и конец трансляции — по ним видно, включена ли она к началу смены —
      // и одну отметку сразу после конца смены, чтобы напомнить выключить.
      const prev = await this.prisma.deliveryTaskEvent.findFirst({
        where: { courierId: courier.id, type: LIVE_EVENT },
        orderBy: { at: 'desc' },
        select: { shiftId: true },
      });
      const justEnded = !!prev?.shiftId && !stopped;
      if (edited && !stopped && !justEnded) return true;
      await this.prisma.deliveryTaskEvent.create({
        data: {
          tenantId,
          courierId: courier.id,
          type: LIVE_EVENT,
          actor: `COURIER:${courier.id}`,
          meta: { ...session, offShift: true } as Prisma.InputJsonValue,
        },
      });
      if (justEnded) await this.say(tenantId, msg.chat.id, SHIFT_OVER_TEXT);
      else if (!edited) await this.say(tenantId, msg.chat.id, reply());
      return true;
    }

    await this.prisma.deliveryTaskEvent.create({
      data: {
        tenantId,
        courierId: courier.id,
        shiftId: shift.id,
        type: LIVE_EVENT,
        actor: `COURIER:${courier.id}`,
        meta: {
          lat: loc.latitude,
          lng: loc.longitude,
          acc: loc.horizontal_accuracy ?? null,
          heading: loc.heading ?? null,
          ...session,
        } as Prisma.InputJsonValue,
      },
    });
    if (stopped) await this.say(tenantId, msg.chat.id, STOPPED_TEXT);
    else if (!edited) await this.say(tenantId, msg.chat.id, reply());
    return true;
  }

  private async say(tenantId: string, chatId: number, text: string) {
    const { error } = await this.telegram.call(tenantId, 'sendMessage', { chat_id: chatId, text });
    if (error) this.logger.warn(`Ответ на геопозицию не ушёл: ${error}`);
  }

  /** Идёт ли трансляция: последняя точка — живая и её срок не вышел */
  async status(courierId: string, now = new Date()): Promise<LiveStatus> {
    const recent = await this.prisma.deliveryTaskEvent.findMany({
      where: { courierId, type: LIVE_EVENT },
      orderBy: { at: 'desc' },
      take: LIVE_LOOKBACK,
      select: { at: true, meta: true },
    });
    return liveStatus(recent, now);
  }

  /** Точки курьера за период — для разбора пробы */
  points(tenantId: string, courierId: string, from: Date, to: Date) {
    return this.prisma.deliveryTaskEvent.findMany({
      where: { tenantId, courierId, type: LIVE_EVENT, at: { gte: from, lt: to } },
      orderBy: { at: 'asc' },
      select: { at: true, meta: true, shiftId: true },
    });
  }

  /** Включена ли обязательная трансляция и у скольких курьеров она сейчас идёт */
  async liveAllConfig(tenantId: string) {
    const tenant = await this.prisma.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { settings: true } });
    return { liveAll: liveAll(tenant.settings) };
  }

  /**
   * Правила курьеров одним списком — для «Курьеры → Правила» (Дом, 20.12.2026:
   * выключатели были в экране кассира или только в базе)
   */
  async rules(tenantId: string) {
    const tenant = await this.prisma.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { settings: true } });
    const c = ((tenant.settings ?? {}) as Record<string, any>).couriers ?? {};
    return {
      liveAll: c.liveAll === true,
      traceAuto: c.traceAuto !== false,
      customerNotices: c.customerNotices !== false,
      routeAlerts: c.routeAlerts !== false,
    };
  }

  async setRule(tenantId: string, key: string, on: boolean) {
    if (!(COURIER_RULES as readonly string[]).includes(key)) throw new BadRequestException('Нет такого правила');
    const tenant = await this.prisma.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { settings: true } });
    const settings = (tenant.settings ?? {}) as Record<string, any>;
    const couriers = { ...(settings.couriers ?? {}), [key]: on };
    await this.prisma.tenant.update({
      where: { id: tenantId },
      data: { settings: { ...settings, couriers } as Prisma.InputJsonValue },
    });
    return this.rules(tenantId);
  }

  /** Трансляция обязательна всем — включить или выключить (только владелец) */
  async setLiveAll(tenantId: string, on: boolean) {
    const tenant = await this.prisma.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { settings: true } });
    const settings = (tenant.settings ?? {}) as Record<string, any>;
    const couriers = { ...(settings.couriers ?? {}), liveAll: on };
    await this.prisma.tenant.update({
      where: { id: tenantId },
      data: { settings: { ...settings, couriers } as Prisma.InputJsonValue },
    });
    return { liveAll: on };
  }

  /** Включить или выключить пробу курьеру */
  async setPilot(tenantId: string, courierId: string, on: boolean) {
    const tenant = await this.prisma.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { settings: true } });
    const settings = (tenant.settings ?? {}) as Record<string, any>;
    const couriers = { ...(settings.couriers ?? {}) };
    const list = new Set(livePilot(settings));
    if (on) list.add(courierId);
    else list.delete(courierId);
    couriers.livePilot = [...list];
    await this.prisma.tenant.update({
      where: { id: tenantId },
      data: { settings: { ...settings, couriers } as Prisma.InputJsonValue },
    });
    return { livePilot: couriers.livePilot };
  }
}

/** «Пока не выключу» */
export const LIVE_FOREVER = 0x7fffffff;

/**
 * Пошагово — курьеры не разбирались в одной строке со стрелками (Дом,
 * 20.12.2026: включали на 15 минут и жали синюю кнопку разовой точки)
 */
export const LIVE_STEPS = [
  '1. Нажмите 📎 (скрепку) внизу этого чата с ботом.',
  '2. Выберите «Геопозиция».',
  '3. Нажмите «Транслировать геопозицию». Синяя кнопка «Отправить выбранную геопозицию» — не та: она отправляет одну точку.',
  '4. Появится список времени. Выберите самый нижний пункт — «Пока не выключу» — и нажмите «Поделиться».',
  '5. Бот ответит «📡 Трансляция геопозиции идёт» — готово, больше ничего нажимать не надо.',
].join('\n');

/** Трансляция уже идёт, но с концом — сначала остановить */
export const LIVE_RESTART_STEPS =
  '0. Сначала остановите текущую: в 📎 → «Геопозиция» нажмите красную «Остановить трансляцию» (или ✕ на полоске «Трансляция» вверху чата).\n' +
  LIVE_STEPS;

export const STOPPED_TEXT =
  '⚠️ Трансляция геопозиции выключилась, а смена ещё идёт. Без неё не получится встать в очередь за следующим заказом. Включите её снова:\n' +
  LIVE_STEPS;

export const SHIFT_OVER_TEXT = '🏁 Смена закрыта — трансляцию геопозиции можно выключить. Спасибо!';

export function startText(live: number | null, running: LiveStatus | null = null): string {
  if (!live) {
    if (running?.on && !running.until) return 'Это разовая точка — она не нужна: трансляция уже идёт. Ничего больше нажимать не надо.';
    if (running?.on) {
      return (
        `Это разовая точка. Трансляция идёт, но выключится сама в ${hhmm(running.until!)}. ` +
        `Нужна на всю смену — включите заново:\n${LIVE_RESTART_STEPS}`
      );
    }
    return `Это разовая точка, а нужна трансляция на всю смену:\n${LIVE_STEPS}`;
  }
  if (live < LIVE_FOREVER) {
    return (
      `📡 Трансляция идёт, но выключится сама через ${Math.round(live / 60)} мин — выбрано не «Пока не выключу». ` +
      `Нужна на всю смену — включите заново:\n${LIVE_RESTART_STEPS}`
    );
  }
  return '📡 Трансляция геопозиции идёт. Спасибо! «Я на месте» и «Доставлен» будут отмечаться сами — выключите её, когда закроете смену.';
}

/** Время по Экибастузу (UTC+5) */
function hhmm(iso: string): string {
  return new Date(new Date(iso).getTime() + 5 * 3600_000).toISOString().slice(11, 16);
}

/** Трансляция обязательна всем курьерам (выключатель в «Курьерах») */
export function liveAll(settings: unknown): boolean {
  return (settings as any)?.couriers?.liveAll === true;
}

/** Этому курьеру нужна трансляция: всем включена или он в пробе */
export function liveCourier(settings: unknown, courierId: string): boolean {
  return liveAll(settings) || livePilot(settings).includes(courierId);
}

export function livePilot(settings: unknown): string[] {
  const v = (settings as any)?.couriers?.livePilot;
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
}

/**
 * Трансляция идёт, если последняя точка из живой трансляции и её срок
 * (`start + live_period`) не вышел. `live_period` 0x7FFFFFFF — «пока не
 * выключу». Выключил вручную — последняя правка приходит без `live_period`.
 * Разовые точки (новое сообщение без `live_period`) статус не меняют: курьер
 * мог отправить её поверх идущей трансляции (20.12.2026). Принимает события
 * от новых к старым.
 */
export function liveStatus(events: LiveEvent[] | LiveEvent | null, now: Date): LiveStatus {
  const list = Array.isArray(events) ? events : events ? [events] : [];
  if (list.length === 0) return { on: false, lastAt: null, startedAt: null, until: null };
  const lastAt = list[0].at.toISOString();
  const oneOff = (e: LiveEvent) => {
    const m = (e.meta ?? {}) as { live?: number | null; edited?: boolean };
    return !m.live && m.edited === false;
  };
  const decisive = list.find((e) => !oneOff(e));
  const m = (decisive?.meta ?? {}) as { live?: number | null; start?: number };
  const startedAt = decisive && m.start ? new Date(m.start * 1000) : null;
  const until = m.live && startedAt ? startedAt.getTime() + m.live * 1000 : 0;
  const on = !!m.live && until > now.getTime();
  return {
    on,
    lastAt,
    startedAt: startedAt?.toISOString() ?? null,
    until: on && m.live! < LIVE_FOREVER ? new Date(until).toISOString() : null,
  };
}
