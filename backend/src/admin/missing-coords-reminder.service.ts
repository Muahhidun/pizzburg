import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { localMinutes } from '../couriers/courier-live-call';
import { localYmd } from '../couriers/delivery-forecast.service';
import { adminBaseUrl, esc, TelegramService } from '../telegram/telegram.service';
import { AdminService } from './admin.service';

/** Вторник, 12:00 по времени заведения (Дом, 25.12.2026) */
const WEEKDAY = 2;
const HOUR = 12;
const DAYS = 30;
const SHOW = 10;

export type MissingList = { missingOrders: number; items: { street: string; house: string; orders: number }[] };

export function missingCoordsText(list: MissingList, base: string | null): string | null {
  if (list.items.length === 0) return null;
  const rows = list.items
    .slice(0, SHOW)
    .map((i) => `• ${esc([i.street, i.house].filter(Boolean).join(', '))} — заказов ${i.orders}`);
  const rest = list.items.length - SHOW;
  return (
    `📍 <b>Адреса без точки на карте: ${list.items.length}</b>\n` +
    `За ${DAYS} дней на них ${list.missingOrders} заказов. Поставьте точки — курьеры и связки будут точнее.\n\n` +
    rows.join('\n') +
    (rest > 0 ? `\n…и ещё ${rest}` : '') +
    (base ? `\n\n<a href="${base}/addresses">Расставить точки</a>` : '')
  );
}

/**
 * Раз в неделю вместо сообщения по каждому заказу: точки расставляют за
 * один заход, а поток мелких сообщений прятал важное.
 */
@Injectable()
export class MissingCoordsReminderService {
  private readonly logger = new Logger(MissingCoordsReminderService.name);

  constructor(
    private readonly admin: AdminService,
    private readonly telegram: TelegramService,
  ) {}

  @Cron('0 0 * * * *')
  async tick(now = new Date()) {
    try {
      const { id, timezone } = await this.admin.tenantClock();
      const weekday = new Date(`${localYmd(now, timezone)}T00:00:00Z`).getUTCDay();
      if (weekday !== WEEKDAY || Math.floor(localMinutes(now, timezone) / 60) !== HOUR) return false;
      const text = missingCoordsText(await this.admin.missingCoords(DAYS), adminBaseUrl());
      if (!text) return false;
      await this.telegram.notify(id, text, 'couriers');
      return true;
    } catch (e) {
      this.logger.warn(`Напоминание об адресах без точки: ${e instanceof Error ? e.message : e}`);
      return false;
    }
  }
}
