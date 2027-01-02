import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { Order, OrderFulfillmentChange, Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { esc, TelegramService } from '../telegram/telegram.service';
import { actionsButton, isAccepted } from './order-keyboards';
import { newOrderMessage } from './orders.service';
import { deliveryPrice } from '../delivery/delivery-zones';

const CHANGEABLE = ['ACCEPTED', 'COOKING', 'READY'] as const;
const REQUEST_LIFETIME_MS = 10 * 60_000;

type Address = { street: string; house: string; comment: string };

export function changeAddress(text: string): Address | null {
  const [street = '', house = '', ...extra] = text.split(',').map((part) => part.trim());
  const comment = extra.join(', ');
  return street.length >= 2 && street.length <= 140 && /\d/.test(house) && house.length <= 25 && comment.length <= 250
    ? { street, house, comment }
    : null;
}

export function fulfillmentQuote(
  order: Pick<Order, 'type' | 'deliveryFee' | 'subtotal' | 'total' | 'paymentMethod' | 'paidAt' | 'paymentStatus'>,
  settings: unknown,
  /** Куда везти, когда кассир его уже ввёл: в особой зоне своя цена */
  address?: unknown,
) {
  const type = order.type === 'PICKUP' ? 'DELIVERY' : 'PICKUP';
  const price = deliveryPrice(settings, order.subtotal, address);
  if (type === 'DELIVERY' && order.subtotal < price.minOrder) {
    throw new BadRequestException(`Минимальная сумма доставки — ${price.minOrder} ₸`);
  }
  // Оплаченный самовывоз тоже не подходит: за доставку нужно доплатить, а
  // доплату к оплаченному заказу Kaspi взять нельзя
  if (type === 'DELIVERY' && price.zone?.prepayOnly) {
    throw new BadRequestException(
      `«${price.zone.name}»: доставка ${price.zone.fee} ₸ и только с оплатой Kaspi онлайн. ` +
        'Отмените этот заказ, и пусть клиент оформит доставку в приложении или на сайте',
    );
  }
  const deliveryFee = type === 'DELIVERY' ? price.fee : 0;
  const total = order.total - order.deliveryFee + deliveryFee;
  if (order.paymentMethod === 'KASPI_ONLINE') {
    if (!order.paidAt || !['PAID', 'PARTIALLY_REFUNDED'].includes(order.paymentStatus)) {
      throw new BadRequestException('Дождитесь подтверждения оплаты Kaspi');
    }
    if (total !== order.total) {
      throw new BadRequestException('Заказ оплачен через Kaspi. Для изменения суммы нужна отдельная доплата или возврат');
    }
  }
  return { type, deliveryFee, total } as const;
}

const fulfillmentOrder = {
  tenant: { select: { settings: true } },
  dispatches: { select: { status: true, posterAccount: { select: { kind: true } } } },
  deliveryTasks: {
    where: { kind: { in: ['DELIVERY', 'PICKUP'] } },
    select: { id: true, status: true },
  },
  woltDriveDelivery: { select: { id: true } },
} satisfies Prisma.OrderInclude;
type CurrentOrder = Prisma.OrderGetPayload<{ include: typeof fulfillmentOrder }>;

@Injectable()
export class OrderFulfillmentService {
  private readonly logger = new Logger(OrderFulfillmentService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly telegram: TelegramService,
  ) {}

  async start(tenantId: string, orderId: string, chatId: string, userId: string, who: string) {
    const order = await this.prisma.order.findFirst({
      where: { id: orderId, tenantId, cashierChatId: chatId },
      include: fulfillmentOrder,
    });
    if (!order) throw new BadRequestException('Откройте карточку заказа в группе кассиров');
    this.assertChangeable(order);
    const { type, total, deliveryFee } = fulfillmentQuote(order, order.tenant.settings);
    await this.prisma.orderFulfillmentChange.deleteMany({ where: { expiresAt: { lte: new Date() } } });
    const change = await this.prisma.orderFulfillmentChange.create({
      data: { orderId, fromType: order.type, chatId, userId, total, deliveryFee, expiresAt: new Date(Date.now() + REQUEST_LIFETIME_MS) },
    });
    if (type === 'PICKUP') {
      await this.sendConfirmation(tenantId, change, order);
      return 'Проверьте сумму и подтвердите изменение';
    }
    const mention = `<a href="tg://user?id=${userId}">${esc(who)}</a>`;
    const { result, error } = await this.telegram.call(tenantId, 'sendMessage', {
      chat_id: chatId,
      topic: 'orders',
      parse_mode: 'HTML',
      text: `${mention}, напишите адрес для доставки №${order.number} ответом на это сообщение. Формат: улица, дом, квартира и подъезд.`,
      reply_markup: { force_reply: true, selective: true },
    });
    if (!result?.message_id) throw new BadRequestException(error ?? 'Подсказка для адреса не отправилась');
    await this.prisma.orderFulfillmentChange.update({
      where: { id: change.id },
      data: { promptMessageId: result.message_id },
    });
    return 'Напишите адрес ответом боту';
  }

  async addressReply(tenantId: string, chatId: string, userId: string, promptMessageId: number, text: string) {
    const change = await this.prisma.orderFulfillmentChange.findFirst({
      where: { chatId, userId, promptMessageId, address: { equals: Prisma.DbNull }, order: { tenantId } },
      include: { order: { include: fulfillmentOrder } },
    });
    if (!change) return false;
    const reply = (text: string) => this.telegram.call(tenantId, 'sendMessage', {
      chat_id: chatId, text, reply_to_message_id: promptMessageId,
    });
    if (change.expiresAt <= new Date()) {
      await reply('Время ввода адреса вышло. Откройте «Действия» под заказом ещё раз');
      return true;
    }
    const address = changeAddress(text);
    if (!address) {
      await reply('Укажите улицу и дом через запятую. Ответьте на исходное сообщение бота');
      return true;
    }
    try {
      this.assertChangeable(change.order);
      if (change.order.type !== 'PICKUP') throw new BadRequestException('Способ получения уже изменился');
      // Цена могла измениться: первую считали ещё без адреса
      const { total, deliveryFee } = fulfillmentQuote(change.order, change.order.tenant.settings, address);
      const updated = await this.prisma.orderFulfillmentChange.updateMany({
        where: { id: change.id, address: { equals: Prisma.DbNull } },
        data: { address, total, deliveryFee },
      });
      if (updated.count) await this.sendConfirmation(tenantId, { ...change, address, total, deliveryFee }, change.order);
    } catch (e) {
      if (!(e instanceof BadRequestException)) throw e;
      await reply(e.message);
    }
    return true;
  }

  async confirm(tenantId: string, orderId: string, id: string, chatId: string, userId: string, messageId: number, who: string) {
    const order = await this.prisma.$transaction(async (tx) => {
      // Раздача берёт ту же блокировку при создании плитки.
      await tx.$queryRaw`SELECT id FROM "Order" WHERE id = ${orderId} AND "tenantId" = ${tenantId} FOR UPDATE`;
      const change = await tx.orderFulfillmentChange.findFirst({
        where: { id, orderId, chatId, userId, confirmMessageId: messageId, expiresAt: { gt: new Date() }, order: { tenantId } },
        include: { order: { include: fulfillmentOrder } },
      });
      if (!change) throw new BadRequestException('Запрос уже закрыт, просрочен или открыт другим кассиром');
      const order = change.order;
      this.assertChangeable(order);
      const quote = fulfillmentQuote(order, order.tenant.settings, change.address);
      if (order.type !== change.fromType || quote.total !== change.total || quote.deliveryFee !== change.deliveryFee) {
        throw new BadRequestException('Данные заказа изменились. Откройте «Действия» и проверьте сумму заново');
      }
      if (quote.type === 'DELIVERY' && !change.address) throw new BadRequestException('Укажите адрес доставки');

      const task = order.deliveryTasks[0];
      if (task) {
        const changed = await tx.deliveryTask.updateMany({
          where: { id: task.id, status: task.status, courierId: null, kind: order.type },
          data: {
            kind: quote.type,
            cashToCollect: quote.type === 'DELIVERY' && order.paymentMethod === 'CASH' ? quote.total : 0,
            needsTerminal: quote.type === 'DELIVERY' && order.paymentMethod === 'CARD_ON_DELIVERY',
          },
        });
        if (!changed.count) throw new BadRequestException('Раздача уже изменила заказ. Проверьте его статус');
      }
      const changed = await tx.order.updateMany({
        where: { id: order.id, updatedAt: order.updatedAt, type: change.fromType },
        data: {
          ...quote,
          address: quote.type === 'DELIVERY' ? change.address as Prisma.InputJsonValue : Prisma.DbNull,
          changeFrom: order.changeFrom && order.changeFrom >= quote.total ? order.changeFrom : null,
          ...(task?.status === 'READY' ? { status: 'READY' } : {}),
        },
      });
      if (!changed.count) throw new BadRequestException('Заказ уже изменился. Проверьте его статус');
      await tx.orderFulfillmentChange.deleteMany({ where: { orderId: order.id } });
      return tx.order.findUniqueOrThrow({
        where: { id: order.id },
        include: { items: { where: { isUnavailable: false }, orderBy: { id: 'asc' } }, customer: true, tenant: { select: { settings: true } } },
      });
    });

    const label = order.type === 'DELIVERY' ? 'Доставка' : 'Самовывоз';
    const banner = `✅ Способ получения изменён на «${label}» · ${esc(who)}`;
    this.logger.log(`№${order.number}: способ получения изменён на ${label}, сумма ${order.total} ₸ · ${who}`);
    if (order.cashierMessageId) {
      await this.telegram.call(tenantId, 'editMessageText', {
        chat_id: chatId,
        message_id: order.cashierMessageId,
        parse_mode: 'HTML',
        text: `${banner}\n\n${newOrderMessage(order, order.items)}`,
        reply_markup: { inline_keyboard: actionsButton(order.id, isAccepted(order.status)) },
      });
    }
    await this.telegram.call(tenantId, 'editMessageReplyMarkup', {
      chat_id: chatId, message_id: messageId, reply_markup: { inline_keyboard: [] },
    });
    return `№${order.number} · ${label} · ${order.total} ₸`;
  }

  private assertChangeable(order: CurrentOrder) {
    if (!CHANGEABLE.some((status) => status === order.status) || order.shortageState === 'AWAITING_CUSTOMER') {
      throw new BadRequestException('Сменить способ получения можно после принятия заказа и до назначения курьера');
    }
    if (order.woltDriveDelivery || order.deliveryTasks.some((task) => !['NEW', 'READY'].includes(task.status))) {
      throw new BadRequestException('Заказ уже назначен курьеру или выдан. Согласуйте изменение с раздачей');
    }
  }

  private async sendConfirmation(tenantId: string, change: OrderFulfillmentChange, order: CurrentOrder) {
    const delivery = change.fromType === 'PICKUP';
    const address = change.address as Address | null;
    const poster = order.dispatches.some((d) => d.posterAccount.kind !== 'WDRINK' && d.status !== 'VOID');
    const text = [
      `Заказ №${order.number} → <b>${delivery ? 'Доставка' : 'Самовывоз'}</b>`,
      ...(address ? [`Адрес: ${esc([address.street, address.house, address.comment].filter(Boolean).join(', '))}`] : []),
      `Сумма: <b>${change.total} ₸</b> · доставка ${change.deliveryFee} ₸`,
      ...(poster ? ['В открытом чеке Poster измените тип заказа, проверьте адрес и сумму. Затем подтвердите здесь. Если чек уже закрыт, обратитесь к администратору.'] : []),
    ].join('\n');
    const { result, error } = await this.telegram.call(tenantId, 'sendMessage', {
      chat_id: change.chatId,
      topic: 'orders',
      parse_mode: 'HTML',
      text,
      reply_markup: { inline_keyboard: [[{ text: poster ? '✅ Подтвердить правку' : '✅ Сменить способ получения', callback_data: `o:fc:${order.id}:${change.id}` }]] },
    });
    if (!result?.message_id) throw new BadRequestException(error ?? 'Подтверждение не отправилось');
    await this.prisma.orderFulfillmentChange.update({
      where: { id: change.id },
      data: { confirmMessageId: result.message_id },
    });
  }
}
