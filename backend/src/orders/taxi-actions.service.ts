import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { esc, InlineButton, TelegramService } from '../telegram/telegram.service';
import { handTaskToTaxi, parseTaxiPrice, releaseTaskFromTaxi } from '../couriers/taxi-handoff';

const tenge = (n: number) => `${n.toLocaleString('ru-RU')} ₸`;

const PAYMENT_LABEL: Record<string, string> = {
  CASH: 'наличные',
  CARD_ON_DELIVERY: 'картой курьеру',
  KASPI_ONLINE: 'Kaspi',
};

/** Оплачен онлайн — таксисту не нужно брать деньги */
export function paidOnline(order: { paymentMethod: string; paymentStatus: string }) {
  return order.paymentMethod === 'KASPI_ONLINE' && ['PAID', 'PARTIALLY_REFUNDED'].includes(order.paymentStatus);
}

/** Строка меню «Действия»: отправить на такси или вернуть нашим */
export function taxiMenuRow(
  orderId: string,
  order: { type: string; status: string },
  trip: { cancelledAt: Date | null; pickedUpAt: Date | null } | null,
): InlineButton[][] {
  if (order.type !== 'DELIVERY' || !['ACCEPTED', 'COOKING', 'READY'].includes(order.status)) return [];
  const active = trip && !trip.cancelledAt;
  if (!active) return [[{ text: '🚕 Отправить на такси', callback_data: `o:t:${orderId}` }]];
  if (trip.pickedUpAt) return [];
  return [[{ text: '↩️ Не на такси — вернуть нашим курьерам', callback_data: `o:tr:${orderId}` }]];
}

export function taxiConfirmKeyboard(orderId: string): InlineButton[][] {
  return [
    [{ text: '🚕 Да, отправляю на такси', callback_data: `o:ty:${orderId}` }],
    [{ text: '◂ Назад', callback_data: `o:m:${orderId}` }],
  ];
}

interface TaxiOrder {
  id: string;
  tenantId: string;
  number: number;
  type: string;
  status: string;
  paymentMethod: string;
  paymentStatus: string;
  address: unknown;
}

/**
 * «Отправить на такси» под заказом в группе кассиров (Дом, 20.12.2026).
 *
 * Своих курьеров не хватило — кассир вызывает InDrive и отмечает это
 * здесь. Заказ уходит из очереди наших курьеров (taxi-handoff.ts), бот
 * спрашивает цену поездки, руководство получает сообщение, как при
 * вызове Wolt, а цена попадает в расходы на доставку в итоге дня.
 *
 * Таксист денег не берёт: на такси отправляют оплаченные заказы. Заказ
 * за наличные тоже можно — кассир перед этим выставляет клиенту счёт
 * Kaspi; в сообщении руководству такой заказ помечен.
 */
@Injectable()
export class TaxiActionsService {
  private readonly logger = new Logger(TaxiActionsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly telegram: TelegramService,
  ) {}

  async send(order: TaxiOrder, chatId: string, userId: string, who: string): Promise<string> {
    const tenantId = order.tenantId;
    if (order.type !== 'DELIVERY') throw new BadRequestException('Это самовывоз — такси не нужно');
    const result = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Order" WHERE id = ${order.id} FOR UPDATE`;
      const trip = await tx.taxiTrip.findUnique({ where: { orderId: order.id } });
      if (trip && !trip.cancelledAt) return { already: true as const };
      const handoff = await handTaskToTaxi(tx, order.id, `TG:${userId}`);
      if (handoff.error) throw new BadRequestException(handoff.error);
      const data = {
        price: null,
        sentBy: who,
        sentByTgId: userId,
        chatId,
        promptMessageId: null,
        pickedUpAt: null,
        deliveredAt: null,
        cancelledAt: null,
        createdAt: new Date(),
      };
      const saved = trip
        ? await tx.taxiTrip.update({ where: { id: trip.id }, data })
        : await tx.taxiTrip.create({ data: { ...data, tenantId, orderId: order.id } });
      return { already: false as const, trip: saved, unassigned: handoff.unassigned };
    });
    if (result.already) return `Заказ №${order.number} уже отправлен на такси`;

    this.logger.log(`Заказ №${order.number} отправлен на такси: ${who}`);
    if (result.unassigned) {
      await this.telegram.call(tenantId, 'sendMessage', {
        chat_id: result.unassigned.telegramUserId,
        text:
          `🚕 Отбой: №${order.number} отправили на такси, забирать не нужно. ` +
          (result.unassigned.inBatch ? 'Второй заказ по-прежнему ваш.' : 'Вы остаётесь в очереди на своём месте.'),
      });
    }

    const mention = `<a href="tg://user?id=${userId}">${esc(who)}</a>`;
    const { result: prompt } = await this.telegram.call(tenantId, 'sendMessage', {
      chat_id: chatId,
      topic: 'orders',
      parse_mode: 'HTML',
      text:
        `🚕 №${order.number} — на такси, нашим курьерам не показываем.\n` +
        `${mention}, сколько стоит поездка? Ответьте суммой на это сообщение, например 1200.`,
      reply_markup: { force_reply: true, selective: true },
    });
    if (prompt?.message_id) {
      await this.prisma.taxiTrip.update({ where: { id: result.trip.id }, data: { promptMessageId: prompt.message_id } });
    }

    const addr = (order.address ?? {}) as { street?: string; house?: string };
    const where = [addr.street, addr.house].filter(Boolean).join(', ');
    const pay = paidOnline(order)
      ? '✅ оплачен Kaspi'
      : `⚠️ ${PAYMENT_LABEL[order.paymentMethod] ?? order.paymentMethod} — таксист деньги не берёт, нужен счёт Kaspi`;
    await this.telegram.notify(
      tenantId,
      `🚕 <b>№${order.number} отправлен на такси</b> · ${esc(who)}\n` +
        `${where ? `${esc(where)}\n` : ''}Оплата: ${pay}`,
      'reports',
    );
    return paidOnline(order)
      ? 'Отправлен на такси. Напишите цену поездки ответом боту'
      : 'Отправлен на такси. Не забудьте счёт Kaspi клиенту и цену поездки ответом боту';
  }

  async release(order: TaxiOrder, who: string, userId: string): Promise<string> {
    const done = await this.prisma.$transaction(async (tx) => {
      const trip = await tx.taxiTrip.findUnique({ where: { orderId: order.id } });
      if (!trip || trip.cancelledAt) return 'none' as const;
      if (trip.pickedUpAt) return 'gone' as const;
      const released = await releaseTaskFromTaxi(tx, order.id, `TG:${userId}`);
      if (!released) return 'gone' as const;
      await tx.taxiTrip.update({ where: { id: trip.id }, data: { cancelledAt: new Date() } });
      return 'ok' as const;
    });
    if (done === 'none') return `Заказ №${order.number} не на такси`;
    if (done === 'gone') throw new BadRequestException('Таксист уже забрал заказ — вернуть нельзя');
    this.logger.log(`Заказ №${order.number} снят с такси: ${who}`);
    await this.telegram.notify(
      order.tenantId,
      `↩️ №${order.number}: такси отменили (${esc(who)}), заказ снова у наших курьеров`,
      'reports',
    );
    return `№${order.number} снова в очереди наших курьеров`;
  }

  /** Ответ кассира на «сколько стоит поездка?». false — это не такой ответ */
  async priceReply(tenantId: string, chatId: string, promptMessageId: number, text: string, messageId: number, who: string) {
    const trip = await this.prisma.taxiTrip.findFirst({
      where: { tenantId, chatId, promptMessageId },
      include: { order: { select: { number: true } } },
    });
    if (!trip) return false;
    const price = parseTaxiPrice(text);
    if (price === null) {
      await this.telegram.call(tenantId, 'sendMessage', {
        chat_id: chatId,
        topic: 'orders',
        reply_to_message_id: messageId,
        text: 'Напишите цену поездки числом, например 1200 — ответом на сообщение бота',
      });
      return true;
    }
    const before = trip.price;
    await this.prisma.taxiTrip.update({ where: { id: trip.id }, data: { price } });
    await this.telegram.call(tenantId, 'setMessageReaction', {
      chat_id: chatId,
      message_id: messageId,
      reaction: [{ type: 'emoji', emoji: '👍' }],
    });
    await this.telegram.notify(
      tenantId,
      before === null
        ? `🚕 №${trip.order.number}: такси ${tenge(price)} · ${esc(who)}`
        : `🚕 №${trip.order.number}: цена такси исправлена ${tenge(before)} → ${tenge(price)} · ${esc(who)}`,
      'reports',
    );
    return true;
  }
}
