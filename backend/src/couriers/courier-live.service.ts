import { Injectable, Logger, OnModuleInit, Optional } from '@nestjs/common';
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
 * приходит боту как `edited_message`. Пока только записываем точки, чтобы
 * понять, как часто они приходят (в движении и стоя) и видно ли выключение.
 * Принимаем только от курьеров из `settings.couriers.livePilot`.
 */
export const LIVE_EVENT = 'LIVE_LOCATION';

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

export type LiveStatus = { on: boolean; lastAt: string | null; startedAt: string | null };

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
    if (!courier || !livePilot(courier.tenant.settings).includes(courier.id)) return false;

    const loc = msg.location;
    const shift = await this.prisma.courierShift.findFirst({
      where: { courierId: courier.id, endedAt: null },
      select: { id: true },
    });
    await this.prisma.deliveryTaskEvent.create({
      data: {
        tenantId,
        courierId: courier.id,
        shiftId: shift?.id ?? null,
        type: LIVE_EVENT,
        actor: `COURIER:${courier.id}`,
        meta: {
          lat: loc.latitude,
          lng: loc.longitude,
          acc: loc.horizontal_accuracy ?? null,
          heading: loc.heading ?? null,
          live: loc.live_period ?? null,
          start: msg.date,
          msg: msg.message_id,
          edited,
        } as Prisma.InputJsonValue,
      },
    });
    if (!edited) {
      const text = loc.live_period
        ? '📡 Трансляция геопозиции идёт. Спасибо! Не выключайте её до конца смены.'
        : 'Это разовая точка. Нужна трансляция: 📎 → Геопозиция → «Транслировать геопозицию» → «Пока не выключу».';
      const { error } = await this.telegram.call(tenantId, 'sendMessage', { chat_id: msg.chat.id, text });
      if (error) this.logger.warn(`Ответ на геопозицию не ушёл: ${error}`);
    }
    return true;
  }

  /** Идёт ли трансляция: последняя точка — живая и её срок не вышел */
  async status(courierId: string, now = new Date()): Promise<LiveStatus> {
    const last = await this.prisma.deliveryTaskEvent.findFirst({
      where: { courierId, type: LIVE_EVENT },
      orderBy: { at: 'desc' },
      select: { at: true, meta: true },
    });
    return liveStatus(last, now);
  }

  /** Точки курьера за период — для разбора пробы */
  points(tenantId: string, courierId: string, from: Date, to: Date) {
    return this.prisma.deliveryTaskEvent.findMany({
      where: { tenantId, courierId, type: LIVE_EVENT, at: { gte: from, lt: to } },
      orderBy: { at: 'asc' },
      select: { at: true, meta: true, shiftId: true },
    });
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

export function livePilot(settings: unknown): string[] {
  const v = (settings as any)?.couriers?.livePilot;
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
}

/**
 * Трансляция идёт, если последняя точка пришла из живой трансляции и её
 * срок (`start + live_period`) не вышел. `live_period` 0x7FFFFFFF — «пока не
 * выключу». Выключение вручную Телеграм боту не сообщает явно — это и
 * проверяем пробой (по тому, как часто приходят точки).
 */
export function liveStatus(last: { at: Date; meta: unknown } | null, now: Date): LiveStatus {
  if (!last) return { on: false, lastAt: null, startedAt: null };
  const m = (last.meta ?? {}) as { live?: number | null; start?: number };
  const startedAt = m.start ? new Date(m.start * 1000) : null;
  const until = m.live && startedAt ? startedAt.getTime() + m.live * 1000 : 0;
  return {
    on: !!m.live && until > now.getTime(),
    lastAt: last.at.toISOString(),
    startedAt: startedAt?.toISOString() ?? null,
  };
}
