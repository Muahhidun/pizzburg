import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { Cashier, Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { adminBaseUrl, esc, TelegramService } from '../telegram/telegram.service';
import { TelegramUpdatesService } from '../telegram/telegram-updates.service';
import { TgCallbackQuery, TgMessage, TgUpdate } from '../telegram/telegram.types';

/**
 * Регистрация кассира в боте (Дом, 28.11.2026).
 *
 * Ссылка t.me/<бот>?start=cashier → имя → телефон кнопкой «Поделиться
 * номером» → заявка в группу админов с «Принять / Отклонить». Только в
 * группу админов: в группе кассиров кассир подтвердил бы сам себя.
 * После «Принять» у кассира в меню бота кнопка «Касса» — его Mini App.
 *
 * Состояние диалога — в строке кассира, а не в памяти: перезапуск
 * сервера не теряет наполовину заполненную анкету.
 */
export const CASHIER_START_PAYLOAD = 'cashier';
const CB_APPROVE = 'cs:a:';
const CB_REJECT = 'cs:r:';

export function cashierAppUrl(tenantSlug: string): string | null {
  const base = adminBaseUrl();
  return base ? `${base}/kassa?t=${encodeURIComponent(tenantSlug)}` : null;
}

const TEXT = {
  askName: 'Регистрация кассира. Напишите имя и фамилию — так вас увидят админы и курьеры.',
  askPhone: 'Нажмите кнопку ниже, чтобы поделиться номером телефона.',
  phoneButton: '📱 Поделиться номером',
  needContact: 'Нужен номер этого аккаунта Telegram — нажмите кнопку «Поделиться номером».',
  badName: 'Напишите имя и фамилию буквами, например: Алия Серикова.',
  pending: 'Заявка отправлена админам. Как только её подтвердят, здесь появится кнопка «Касса».',
  active: 'Вы кассир. Нажмите «Касса», чтобы открыть свою страницу.',
  rejected: 'Заявку отклонили. Если это ошибка, обратитесь к администратору.',
  disabled: 'Доступ кассира отключён. Если это ошибка, обратитесь к администратору.',
  approved: 'Доступ кассира открыт. Кнопка «Касса» — в меню бота внизу слева.',
};

@Injectable()
export class CashierRegistrationService implements OnModuleInit {
  private readonly logger = new Logger(CashierRegistrationService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly telegram: TelegramService,
    private readonly updates: TelegramUpdatesService,
  ) {}

  onModuleInit() {
    this.updates.register((tenantId, update) => this.handle(tenantId, update));
  }

  async handle(tenantId: string, update: TgUpdate): Promise<boolean> {
    if (update.callback_query) return this.onCallback(tenantId, update.callback_query);
    const msg = update.message;
    if (!msg?.from || msg.chat.type !== 'private') return false;
    const tgId = String(msg.from.id);
    const text = msg.text?.trim() ?? '';
    const cashier = await this.find(tenantId, tgId);

    if (text.startsWith('/start')) {
      const payload = text.split(/\s+/)[1] ?? '';
      if (cashier) {
        await this.showStatus(tenantId, cashier);
        return true;
      }
      if (payload !== CASHIER_START_PAYLOAD) return false;
      try {
        await this.prisma.cashier.create({
          data: { tenantId, telegramUserId: tgId, status: 'DRAFT', registrationStep: 'NAME' },
        });
      } catch (e) {
        if (!(e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002')) throw e;
      }
      await this.send(tenantId, tgId, TEXT.askName);
      return true;
    }

    if (!cashier || cashier.status !== 'DRAFT') return false;
    if (cashier.registrationStep === 'NAME') await this.onName(tenantId, cashier, text);
    else await this.onPhone(tenantId, cashier, msg);
    return true;
  }

  private async onName(tenantId: string, cashier: Cashier, raw: string) {
    const name = raw.replace(/\s+/g, ' ').trim();
    if (name.length < 2 || name.length > 60 || !/\p{L}/u.test(name) || name.startsWith('/')) {
      await this.send(tenantId, cashier.telegramUserId, TEXT.badName);
      return;
    }
    await this.prisma.cashier.update({
      where: { id: cashier.id },
      data: { fullName: name, registrationStep: 'PHONE' },
    });
    await this.askPhone(tenantId, cashier.telegramUserId);
  }

  private async askPhone(tenantId: string, chat: string, text = TEXT.askPhone) {
    await this.send(tenantId, chat, text, {
      keyboard: [[{ text: TEXT.phoneButton, request_contact: true }]],
      resize_keyboard: true,
      one_time_keyboard: true,
    });
  }

  private async onPhone(tenantId: string, cashier: Cashier, msg: TgMessage) {
    const contact = (msg as any).contact as { phone_number?: string; user_id?: number } | undefined;
    // Только свой номер: контакт чужого человека не подходит
    if (!contact?.phone_number || String(contact.user_id) !== cashier.telegramUserId) {
      await this.askPhone(tenantId, cashier.telegramUserId, TEXT.needContact);
      return;
    }
    const phone = contact.phone_number.startsWith('+') ? contact.phone_number : `+${contact.phone_number}`;
    const updated = await this.prisma.cashier.update({
      where: { id: cashier.id },
      data: { phone, status: 'PENDING', registrationStep: null },
    });
    await this.send(tenantId, cashier.telegramUserId, TEXT.pending, { remove_keyboard: true });
    await this.sendApprovalCard(tenantId, updated);
  }

  /** Заявка — только в группу админов */
  async sendApprovalCard(tenantId: string, cashier: Cashier) {
    const chat = await this.telegram.adminChatId(tenantId);
    if (!chat) {
      this.logger.warn(`Кассир ${cashier.id} ждёт одобрения, но чат админов не задан`);
      return;
    }
    await this.telegram.call(tenantId, 'sendMessage', {
      chat_id: chat,
      topic: 'reports',
      parse_mode: 'HTML',
      text:
        '🧾 <b>Новый кассир просит доступ</b>\n' +
        `${esc(cashier.fullName)}\n${esc(cashier.phone ?? '')}\n\n` +
        'Примите, если это ваш кассир: он увидит прогноз и график курьеров.',
      reply_markup: {
        inline_keyboard: [
          [
            { text: '✅ Принять', callback_data: `${CB_APPROVE}${cashier.id}` },
            { text: '✖ Отклонить', callback_data: `${CB_REJECT}${cashier.id}` },
          ],
        ],
      },
    });
  }

  private async onCallback(tenantId: string, cb: TgCallbackQuery): Promise<boolean> {
    const data = cb.data ?? '';
    const approve = data.startsWith(CB_APPROVE);
    if (!approve && !data.startsWith(CB_REJECT)) return false;
    const id = data.slice(CB_APPROVE.length);
    const answer = (text: string, alert = false) =>
      this.telegram.call(tenantId, 'answerCallbackQuery', { callback_query_id: cb.id, text, show_alert: alert });

    // Кнопка работает только в группе админов — даже если карточку переслали
    const adminChat = await this.telegram.adminChatId(tenantId);
    if (!adminChat || String(cb.message?.chat.id ?? '') !== adminChat) {
      await answer('Решать могут только админы — в своей группе', true);
      return true;
    }
    const who = [cb.from.first_name, cb.from.last_name].filter(Boolean).join(' ') || 'админ';
    const changed = await this.prisma.cashier.updateMany({
      where: { id, tenantId, status: 'PENDING' },
      data: { status: approve ? 'ACTIVE' : 'REJECTED', decidedBy: who, decidedAt: new Date() },
    });
    const cashier = await this.prisma.cashier.findUnique({ where: { id } });
    if (!cashier) {
      await answer('Заявка не найдена', true);
      return true;
    }
    if (changed.count === 0) {
      await answer(`Уже решено: ${cashier.status === 'ACTIVE' ? 'принят' : 'отклонён'}`);
      return true;
    }
    await answer(approve ? 'Кассир принят' : 'Заявка отклонена');
    if (cb.message) {
      await this.telegram.call(tenantId, 'editMessageText', {
        chat_id: cb.message.chat.id,
        message_id: cb.message.message_id,
        parse_mode: 'HTML',
        text:
          `🧾 <b>Кассир ${esc(cashier.fullName)}</b>\n${esc(cashier.phone ?? '')}\n\n` +
          (approve ? `✅ Принят — ${esc(who)}` : `✖ Отклонён — ${esc(who)}`),
      });
    }
    if (approve) {
      await this.setMenuButton(tenantId, cashier.telegramUserId);
      await this.send(tenantId, cashier.telegramUserId, TEXT.approved, await this.appButton(tenantId));
    } else {
      await this.send(tenantId, cashier.telegramUserId, TEXT.rejected);
    }
    return true;
  }

  /** Отключение из админки: меню бота возвращаем к обычному */
  async disable(tenantId: string, id: string) {
    const cashier = await this.prisma.cashier.findFirst({ where: { id, tenantId } });
    if (!cashier) return null;
    await this.prisma.cashier.update({
      where: { id },
      data: { status: 'DISABLED', decidedAt: new Date(), decidedBy: 'админка' },
    });
    await this.telegram.call(tenantId, 'setChatMenuButton', {
      chat_id: cashier.telegramUserId,
      menu_button: { type: 'default' },
    });
    await this.send(tenantId, cashier.telegramUserId, TEXT.disabled).catch(() => undefined);
    return { status: 'DISABLED' };
  }

  private async showStatus(tenantId: string, cashier: Cashier) {
    const chat = cashier.telegramUserId;
    switch (cashier.status) {
      case 'DRAFT':
        return cashier.registrationStep === 'PHONE'
          ? this.askPhone(tenantId, chat)
          : this.send(tenantId, chat, TEXT.askName);
      case 'PENDING':
        return this.send(tenantId, chat, TEXT.pending);
      case 'ACTIVE':
        await this.setMenuButton(tenantId, chat);
        return this.send(tenantId, chat, TEXT.active, await this.appButton(tenantId));
      case 'REJECTED':
        return this.send(tenantId, chat, TEXT.rejected);
      default:
        return this.send(tenantId, chat, TEXT.disabled);
    }
  }

  private async appUrl(tenantId: string) {
    const tenant = await this.prisma.tenant.findUnique({ where: { id: tenantId }, select: { slug: true } });
    return tenant ? cashierAppUrl(tenant.slug) : null;
  }

  private async appButton(tenantId: string) {
    const url = await this.appUrl(tenantId);
    return url ? { inline_keyboard: [[{ text: 'Касса', web_app: { url } }]] } : undefined;
  }

  private async setMenuButton(tenantId: string, chatId: string) {
    const url = await this.appUrl(tenantId);
    if (!url) return;
    await this.telegram.call(tenantId, 'setChatMenuButton', {
      chat_id: chatId,
      menu_button: { type: 'web_app', text: 'Касса', web_app: { url } },
    });
  }

  find(tenantId: string, telegramUserId: string) {
    return this.prisma.cashier.findUnique({
      where: { tenantId_telegramUserId: { tenantId, telegramUserId } },
    });
  }

  private async send(tenantId: string, chatId: string, text: string, reply_markup?: Record<string, unknown>) {
    const { error } = await this.telegram.call(tenantId, 'sendMessage', {
      chat_id: chatId,
      text,
      ...(reply_markup ? { reply_markup } : {}),
    });
    if (error) this.logger.warn(`Кассиру ${chatId} не дошло: ${error}`);
  }
}
