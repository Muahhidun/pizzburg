import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';

/**
 * Телеграм как канал руководства (DECISIONS §12.7).
 *
 * Бот меняет роль, а не исчезает: из рабочего инструмента кассира — она
 * заходила туда на каждый заказ — он становится каналом владельца.
 * Стоп-листы, отключение доставки, нехватка позиций: то, о чём иначе
 * узнаёшь, только если сам откроешь админку.
 *
 * Настройки лежат в `Tenant.settings.telegram`, а не в переменных
 * окружения: владелец меняет их из админки без деплоя. Тем же способом
 * в базе уже живут токены Poster, так что это не новая практика.
 *
 * Отправка — побочный канал: ошибка телеграма логируется, но никогда не
 * ломает то действие, о котором сообщала.
 */

export interface TelegramSettings {
  enabled: boolean;
  botToken: string;
  /// Чат руководства: стоп-листы, нехватка, перезаказы
  chatId: string;
  /**
   * Чат кассы — отдельный, и это не удобство, а необходимость.
   *
   * Аудитории разные: в чат руководства идут сигналы наблюдения за
   * кассиром, и класть их перед тем, за кем наблюдают, бессмысленно. А
   * кассира нельзя заваливать тем, что не требует её действия, иначе
   * канал станет фоном и важное в нём потеряется.
   */
  cashierChatId: string;
  /**
   * Темы групп (Дом, 13.12.2026): id темы по чату и разделу —
   * { "-100…": { "orders": 12, "money": 15 } }. Нет темы — в «General».
   */
  topics: Record<string, Partial<Record<TgTopic, number>>>;
}

/**
 * Разделы для тем в группах: кассиру одним взглядом видно своё, и
 * сообщение не теряется среди сотни других. Каждое сообщение в группу
 * помечено разделом (`topic`), бот сам кладёт его в нужную тему.
 */
export type TgTopic = 'orders' | 'customers' | 'alerts' | 'money' | 'couriers' | 'menu' | 'reports';

/**
 * Названия без эмодзи: значок темы ставим из набора Telegram
 * (getForumTopicIconStickers), иначе эмодзи стоит дважды — в значке
 * и в названии (Дом, 13.12.2026). `icons` — по порядку предпочтения.
 * `adminName` — если у руководства в этой теме лежит другое, чем у кассы:
 * из обращений туда идут только плохие отзывы, а к расчётам добавлены
 * траты — такси, Wolt, довоз (Дом, 25.12.2026).
 */
export const TOPICS: { key: TgTopic; name: string; adminName?: string; icons: string[]; color: number; cashier: boolean; admin: boolean }[] = [
  { key: 'orders', name: 'Заказы', icons: ['🛒', '🛍', '📦', '📝'], color: 0x6fb9f0, cashier: true, admin: false },
  { key: 'customers', name: 'Обращения клиентов', adminName: 'Плохие отзывы', icons: ['🗣', '💬', '❓', '📣'], color: 0xcb86db, cashier: true, admin: true },
  { key: 'alerts', name: 'Тревоги', icons: ['❗', '‼', '🔥', '⚡'], color: 0xfb6f5f, cashier: true, admin: true },
  { key: 'money', name: 'Взаиморасчёты', adminName: 'Деньги, такси и довозы', icons: ['💰', '💸', '🪙', '💵'], color: 0x8eee98, cashier: true, admin: true },
  { key: 'couriers', name: 'Курьеры и график', icons: ['🚗', '🚚', '📆', '🗓'], color: 0xffd67e, cashier: true, admin: true },
  { key: 'menu', name: 'Стоп-лист и приём заказов', icons: ['📝', '🗂', '📋', '🛑'], color: 0xff93b2, cashier: true, admin: true },
  { key: 'reports', name: 'Отчёты и действия кассиров', icons: ['📈', '📊', '🧮', '📰'], color: 0x6fb9f0, cashier: false, admin: true },
];

/** Значок для каждой темы из набора Telegram, без повторов */
export function pickTopicIcons(stickers: { emoji?: string; custom_emoji_id?: string }[]) {
  const norm = (e?: string) => (e ?? '').replace(/\uFE0F/g, '');
  const used = new Set<string>();
  const out: Partial<Record<TgTopic, string>> = {};
  for (const t of TOPICS) {
    for (const want of t.icons) {
      const hit = stickers.find((x) => x.custom_emoji_id && !used.has(x.custom_emoji_id) && norm(x.emoji) === norm(want));
      if (hit) {
        out[t.key] = hit.custom_emoji_id!;
        used.add(hit.custom_emoji_id!);
        break;
      }
    }
  }
  return out;
}

/** Тема удалена или закрыта — отправить в «General», чем потерять */
const THREAD_GONE = /thread not found|TOPIC_DELETED|TOPIC_CLOSED|topic.*(closed|deleted)/i;

const API = 'https://api.telegram.org';

@Injectable()
export class TelegramService {
  private readonly logger = new Logger(TelegramService.name);

  constructor(private readonly prisma: PrismaService) {}

  private async settings(tenantId: string): Promise<TelegramSettings & { tenantId: string }> {
    const tenant = await this.prisma.tenant.findUnique({
      where: { id: tenantId },
      select: { settings: true },
    });
    const raw = ((tenant?.settings as Record<string, any>) ?? {}).telegram ?? {};
    return {
      tenantId,
      enabled: raw.enabled === true,
      botToken: String(raw.botToken ?? ''),
      chatId: String(raw.chatId ?? ''),
      cashierChatId: String(raw.cashierChatId ?? ''),
      topics: raw.topics && typeof raw.topics === 'object' ? raw.topics : {},
    };
  }

  /** Настройки для админки — токен наружу не отдаём */
  async publicSettings(tenantId: string) {
    const s = await this.settings(tenantId);
    return {
      enabled: s.enabled,
      chatId: s.chatId,
      cashierChatId: s.cashierChatId,
      // Показываем только факт наличия и хвост: сверить, что вставлен
      // нужный токен, можно и так, а светить его в браузере незачем.
      botTokenSet: s.botToken.length > 0,
      botTokenHint: s.botToken ? `…${s.botToken.slice(-6)}` : '',
      topics: {
        owner: Object.keys(s.topics[s.chatId] ?? {}).length,
        cashier: Object.keys(s.topics[s.cashierChatId] ?? {}).length,
      },
    };
  }

  async saveSettings(
    tenantId: string,
    patch: Partial<TelegramSettings>,
  ): Promise<void> {
    const current = await this.settings(tenantId);
    const tenant = await this.prisma.tenant.findUniqueOrThrow({
      where: { id: tenantId },
      select: { settings: true },
    });
    const settings = (tenant.settings as Record<string, unknown>) ?? {};
    await this.prisma.tenant.update({
      where: { id: tenantId },
      data: {
        settings: {
          ...settings,
          telegram: {
            enabled: patch.enabled ?? current.enabled,
            // Пустая строка означает «не меняли»: форма не присылает токен
            // обратно, потому что мы его ей и не показывали.
            botToken: patch.botToken?.trim() || current.botToken,
            chatId: patch.chatId?.trim() ?? current.chatId,
            cashierChatId: patch.cashierChatId?.trim() ?? current.cashierChatId,
            topics: patch.topics ?? current.topics,
          },
        } as object,
      },
    });
  }

  /**
   * Кому писать, если id чата ещё не задан.
   *
   * Владельцу не нужно искать свой chat id по инструкциям из интернета:
   * он пишет боту любое сообщение, жмёт кнопку в админке — и мы читаем
   * последние апдейты сами.
   */
  async detectChat(tenantId: string) {
    const { botToken } = await this.settings(tenantId);
    if (!botToken) throw new BadRequestException('Сначала сохраните токен бота');

    // При подключённом вебхуке getUpdates Телеграм не отдаёт — тогда
    // берём чат, из которого боту писали последним (его запомнил вебхук).
    const seen = this.lastChats.get(tenantId);
    if (seen) return seen;

    const res = await fetch(`${API}/bot${botToken}/getUpdates?limit=10`);
    const json = (await res.json()) as {
      ok: boolean;
      description?: string;
      result?: { message?: { chat?: { id: number; title?: string; username?: string } } }[];
    };
    if (!json.ok) {
      throw new BadRequestException(
        `Телеграм отказал: ${json.description ?? 'неизвестная ошибка'}`,
      );
    }
    const chats = (json.result ?? [])
      .map((u) => u.message?.chat)
      .filter((c): c is { id: number; title?: string; username?: string } => !!c);
    if (chats.length === 0) {
      throw new BadRequestException(
        'Напишите боту любое сообщение и нажмите ещё раз',
      );
    }
    const chat = chats[chats.length - 1];
    return { chatId: String(chat.id), title: chat.title ?? chat.username ?? '' };
  }

  private readonly lastChats = new Map<string, { chatId: string; title: string }>();

  /** Чат, из которого пришло последнее сообщение боту (для detectChat) */
  rememberChat(tenantId: string, chat: { id: number; title?: string; username?: string }) {
    this.lastChats.set(tenantId, {
      chatId: String(chat.id),
      title: chat.title ?? chat.username ?? '',
    });
  }

  /** Проверка связи из админки — здесь ошибку показываем, а не глотаем */
  async sendTest(tenantId: string, target: 'OWNER' | 'CASHIER' = 'OWNER') {
    const s = await this.settings(tenantId);
    if (!s.botToken) throw new BadRequestException('Не задан токен бота');
    const chatId = target === 'CASHIER' ? s.cashierChatId : s.chatId;
    if (!chatId) throw new BadRequestException('Не задан чат');
    const { error } = await this.deliver(
      { ...s, chatId },
      target === 'CASHIER'
        ? 'Проверка связи: сюда будут приходить сообщения для кассы.'
        : 'Проверка связи: бот подключён.',
    );
    if (error) throw new BadRequestException(error);
    return { sent: true };
  }

  /**
   * Сообщение руководству. Ошибку не поднимаем: стоп-лист должен
   * поставиться, даже если телеграм лежит.
   *
   * `silent` — без звука: полезно знать, но делать ничего не надо
   * (DECISIONS §12.11).
   */
  async notify(
    tenantId: string,
    text: string,
    topic?: TgTopic,
    opts: { silent?: boolean } = {},
  ): Promise<{ sent: boolean; chatId?: string; messageId?: number }> {
    const s = await this.settings(tenantId);
    if (!s.enabled || !s.botToken || !s.chatId) return { sent: false };
    const { error, messageId } = await this.deliver(s, await this.linkOrders(tenantId, text), {
      ...(topic ? { topic } : {}),
      ...(opts.silent ? { disable_notification: true } : {}),
    });
    if (error) {
      this.logger.warn(`Телеграм не принял сообщение: ${error}`);
      return { sent: false };
    }
    return { sent: true, chatId: s.chatId, messageId };
  }

  /**
   * Сообщение кассиру. Отправляем только то, что требует действия **на
   * планшете** и о чём принтер сказать не может: о новом заказе и об
   * исправленном составе он печатает сам, а вот о смерти заказа у Poster
   * механизма нет. Всё остальное сюда не идёт — иначе вернём привычку
   * жить в телеграме, от которой ушли (DECISIONS §12.1).
   *
   * `keyboard` — кнопки под сообщением (быстрые ответы клиенту).
   * Возвращаем id сообщения: по нему потом ловим нажатие и ответ.
   */
  async notifyCashier(
    tenantId: string,
    text: string,
    keyboard?: InlineButton[][],
    opts: { links?: boolean; silent?: boolean; fallbackToOwner?: boolean; topic?: TgTopic } = {},
  ): Promise<{ sent: boolean; chatId?: string; messageId?: number }> {
    const s = await this.settings(tenantId);
    if (!s.enabled || !s.botToken || !s.cashierChatId) return { sent: false };
    // Сообщение о самом заказе на себя не ссылается
    if (opts.links !== false) text = await this.linkOrders(tenantId, text);
    const { error, messageId } = await this.deliver(
      { ...s, chatId: s.cashierChatId },
      text,
      {
        ...(keyboard ? { reply_markup: { inline_keyboard: keyboard } } : {}),
        ...(opts.silent ? { disable_notification: true } : {}),
        ...(opts.topic ? { topic: opts.topic } : {}),
      },
    );
    if (error) {
      this.logger.warn(`Телеграм кассы не принял сообщение: ${error}`);
      // Касса не узнала — пусть узнает руководство. №103 так и потерялся:
      // один сбой сети, и о заказе в группе кассиров не было ни слова.
      if (opts.fallbackToOwner !== false && s.chatId && s.chatId !== s.cashierChatId) {
        await this.deliver(
          s,
          `⚠️ <b>Не дошло до группы кассиров</b> (${esc(error)}):\n\n${text}`,
          { topic: 'alerts' },
        );
      }
      return { sent: false };
    }
    return { sent: true, chatId: s.cashierChatId, messageId };
  }

  /** Вызов Bot API от имени бота заведения; ошибку возвращаем строкой */
  async call(
    tenantId: string,
    method: string,
    payload: Record<string, unknown>,
  ): Promise<{ error: string | null; result?: any }> {
    const s = await this.settings(tenantId);
    if (!s.botToken) return { error: 'Не задан токен бота' };
    return this.routed(s, method, payload);
  }

  /**
   * `topic` в запросе → `message_thread_id` темы этого чата. Тема пропала
   * (удалили, закрыли) — повторяем без неё: сообщение уйдёт в «General».
   */
  private async routed(
    s: TelegramSettings & { tenantId: string },
    method: string,
    payload: Record<string, unknown>,
  ): Promise<{ error: string | null; result?: any }> {
    const { topic, ...rest } = payload as Record<string, unknown> & { topic?: TgTopic };
    const thread = topic ? s.topics[String(rest.chat_id)]?.[topic] : undefined;
    const first = await this.request(s.botToken, method, thread ? { ...rest, message_thread_id: thread } : rest);
    if (first.migratedTo) {
      await this.migrateChat(s.tenantId, String(rest.chat_id), first.migratedTo);
      return this.request(s.botToken, method, { ...rest, chat_id: first.migratedTo });
    }
    if (!thread) return first;
    if (first.error && THREAD_GONE.test(first.error)) {
      this.logger.warn(`Тема «${topic}» в чате ${rest.chat_id} недоступна (${first.error}) — шлём в General`);
      return this.request(s.botToken, method, rest);
    }
    return first;
  }

  /**
   * Группа стала супергруппой (включили «Темы») — Телеграм меняет ей id.
   * Без замены в настройках бот писал бы в старую, и группа молча
   * перестала бы получать сообщения. Зовут вебхук и ошибка отправки.
   */
  async migrateChat(tenantId: string, from: string, to: string) {
    const s = await this.settings(tenantId);
    if (!from || !to || from === to || (s.chatId !== from && s.cashierChatId !== from)) return false;
    const { [from]: _old, ...topics } = s.topics;
    await this.saveSettings(tenantId, {
      topics,
      ...(s.chatId === from ? { chatId: to } : {}),
      ...(s.cashierChatId === from ? { cashierChatId: to } : {}),
    });
    this.logger.log(`Группа Телеграма стала супергруппой: ${from} → ${to}`);
    return true;
  }

  /**
   * Создать темы в группах (Дом, 13.12.2026). В группе должны быть включены
   * «Темы», бот — админ с правом «Управление темами». Уже созданные не
   * трогаем; `force` — создать заново (если темы удалили руками).
   */
  async setupTopics(tenantId: string, force = false) {
    let s = await this.settings(tenantId);
    if (!s.botToken) throw new BadRequestException('Не задан токен бота');
    // Включение «Тем» могло сменить id группы, а мы об этом ещё не узнали
    for (const id of new Set([s.cashierChatId, s.chatId].filter(Boolean))) {
      const { migratedTo } = await this.request(s.botToken, 'getChat', { chat_id: id });
      if (migratedTo && (await this.migrateChat(tenantId, id, migratedTo))) s = await this.settings(tenantId);
    }
    const chats = [
      { chatId: s.cashierChatId, label: 'Группа кассы', pick: (t: (typeof TOPICS)[number]) => t.cashier },
      { chatId: s.chatId, label: 'Группа руководства', pick: (t: (typeof TOPICS)[number]) => t.admin },
    ].filter((c, i, all) => c.chatId && all.findIndex((x) => x.chatId === c.chatId) === i);
    const topics = { ...s.topics };
    const report: { chat: string; ok: boolean; created: string[]; kept: string[]; error?: string }[] = [];
    const stickers = await this.request(s.botToken, 'getForumTopicIconStickers', {});
    const icons = pickTopicIcons(Array.isArray(stickers.result) ? stickers.result : []);
    for (const c of chats) {
      // Один чат на обе роли — все темы в нём
      const both = s.chatId === s.cashierChatId;
      const info = await this.request(s.botToken, 'getChat', { chat_id: c.chatId });
      if (info.error || !info.result?.is_forum) {
        report.push({
          chat: c.label,
          ok: false,
          created: [],
          kept: [],
          error: info.error ?? 'В группе не включены «Темы» (Настройки группы → Темы)',
        });
        continue;
      }
      const mine: Partial<Record<TgTopic, number>> = force ? {} : { ...(topics[c.chatId] ?? {}) };
      const created: string[] = [];
      const kept: string[] = [];
      let error: string | undefined;
      for (const t of TOPICS.filter((t) => both || c.pick(t))) {
        const name = !both && c.chatId === s.chatId ? (t.adminName ?? t.name) : t.name;
        const icon = icons[t.key] ? { icon_custom_emoji_id: icons[t.key] } : {};
        if (mine[t.key]) {
          // Уже есть — приводим название и значок к нынешним
          const e = await this.request(s.botToken, 'editForumTopic', {
            chat_id: c.chatId,
            message_thread_id: mine[t.key],
            name,
            ...icon,
          });
          if (e.error && THREAD_GONE.test(e.error)) delete mine[t.key];
          else {
            if (e.error && !/NOT_MODIFIED/i.test(e.error)) this.logger.warn(`Тема «${name}» не обновлена: ${e.error}`);
            kept.push(name);
            continue;
          }
        }
        const r = await this.request(s.botToken, 'createForumTopic', { chat_id: c.chatId, name, icon_color: t.color, ...icon });
        if (r.error || !r.result?.message_thread_id) {
          error = r.error ?? 'Телеграм не вернул id темы';
          break;
        }
        mine[t.key] = r.result.message_thread_id;
        created.push(name);
      }
      topics[c.chatId] = mine;
      report.push({
        chat: c.label,
        ok: !error,
        created,
        kept,
        ...(error ? { error: /not enough rights|CHAT_ADMIN_REQUIRED|RIGHT_FORBIDDEN/i.test(error) ? 'У бота нет права «Управление темами» — сделайте его админом с этим правом' : error } : {}),
      });
    }
    await this.saveSettings(tenantId, { topics });
    return report;
  }

  /**
   * Скачать файл, присланный боту (селфи курьера). Ссылка на файл в
   * Телеграме содержит токен бота, поэтому наружу отдаём только байты.
   */
  async downloadFile(
    tenantId: string,
    fileId: string,
  ): Promise<{ data: Buffer; type: string } | null> {
    const s = await this.settings(tenantId);
    if (!s.botToken) return null;
    const { error, result } = await this.request(s.botToken, 'getFile', { file_id: fileId });
    if (error || typeof result?.file_path !== 'string') return null;
    try {
      const res = await this.fetchImpl(`${API}/file/bot${s.botToken}/${result.file_path}`);
      if (!res.ok) return null;
      return {
        data: Buffer.from(await res.arrayBuffer()),
        type: res.headers.get('content-type') || 'image/jpeg',
      };
    } catch {
      return null;
    }
  }

  /** Чаты, кнопки из которых считаются действиями кассы и руководства */
  async staffChatIds(tenantId: string): Promise<string[]> {
    const s = await this.settings(tenantId);
    return [s.cashierChatId, s.chatId].filter((id) => id.length > 0);
  }

  /** Куда слать карточки для кассы: чат кассы, иначе чат руководства */
  async cashierTargetChat(tenantId: string): Promise<string | null> {
    const s = await this.settings(tenantId);
    return s.cashierChatId || s.chatId || null;
  }

  private readonly botUsernames = new Map<string, string>();

  /** Чат руководства (админов): заявки кассиров одобряют только здесь */
  async adminChatId(tenantId: string): Promise<string | null> {
    const s = await this.settings(tenantId);
    return s.chatId || null;
  }

  /** Ссылка регистрации кассира: t.me/<бот>?start=cashier */
  async cashierLink(tenantId: string): Promise<string> {
    return (await this.courierLink(tenantId)).replace(/\?start=courier$/, '?start=cashier');
  }

  /** Ссылка регистрации курьера: t.me/<бот>?start=courier */
  async courierLink(tenantId: string): Promise<string> {
    const { botToken } = await this.settings(tenantId);
    if (!botToken) throw new BadRequestException('Не задан токен бота');
    let username = this.botUsernames.get(botToken);
    if (!username) {
      const { error, result } = await this.request(botToken, 'getMe', {});
      if (error || !result?.username) {
        throw new BadRequestException(`Телеграм не ответил: ${error ?? 'нет имени бота'}`);
      }
      username = String(result.username);
      this.botUsernames.set(botToken, username);
    }
    return `https://t.me/${username}?start=courier`;
  }

  /**
   * Подключить приём нажатий кнопок и ответов кассира.
   *
   * Вебхук, а не опрос getUpdates: один бот у боевого сервера и у теста,
   * и опрос с двух мест крал бы нажатия друг у друга. Секрет в заголовке
   * отличает настоящий Телеграм от любого, кто узнал адрес.
   */
  async connectWebhook(tenantId: string, url: string, secret: string) {
    return this.call(tenantId, 'setWebhook', {
      url,
      secret_token: secret,
      // edited_message — трансляция геопозиции курьера (каждая новая точка)
      allowed_updates: ['callback_query', 'message', 'edited_message'],
      drop_pending_updates: false,
    });
  }

  /**
   * Номера заказов в тексте — ссылками на сообщение о заказе в группе
   * кассиров: нажал «№118» — и Телеграм прокрутил к самому заказу, листать
   * чат не нужно. Если сообщения нет (старый заказ, не дошло) — ссылка
   * на заказ в админке.
   */
  async linkOrders(tenantId: string, text: string): Promise<string> {
    const numbers = [...text.matchAll(/№(\d+)/g)].map((m) => Number(m[1]));
    if (numbers.length === 0) return text;
    const orders = await this.prisma.order.findMany({
      where: { tenantId, number: { in: numbers } },
      select: { number: true, cashierChatId: true, cashierMessageId: true },
    });
    const byNumber = new Map(
      orders.map((o) => [o.number, telegramMessageUrl(o.cashierChatId, o.cashierMessageId)]),
    );
    return linkOrderNumbers(text, adminBaseUrl(), (n) => byNumber.get(n) ?? null);
  }

  private async deliver(
    s: TelegramSettings & { tenantId: string },
    text: string,
    extra?: Record<string, unknown>,
  ): Promise<{ error: string | null; messageId?: number }> {
    const { error, result } = await this.routed(s, 'sendMessage', {
      chat_id: s.chatId,
      text,
      parse_mode: 'HTML',
      disable_web_page_preview: true,
      ...extra,
    });
    return { error, messageId: result?.message_id };
  }

  /**
   * Запрос к Bot API с повтором.
   *
   * Сеть между Railway и Телеграмом иногда рвётся на секунду («fetch
   * failed»), и без повтора сообщение просто терялось. Повторяем только
   * то, что могло пройти со второго раза: сбой сети, 429 и 5xx. Ошибку
   * в самом сообщении (неверный чат, разметка) повтор не исправит.
   */
  private async request(
    token: string,
    method: string,
    payload: Record<string, unknown>,
  ): Promise<{ error: string | null; result?: any; migratedTo?: string }> {
    let last = '';
    let retryAfterSec: number | undefined;
    for (let attempt = 0; attempt < this.retryDelaysMs.length + 1; attempt++) {
      if (attempt > 0) await sleep(this.retryDelay(attempt, retryAfterSec));
      try {
        const res = await this.fetchImpl(`${API}/bot${token}/${method}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        const json = (await res.json()) as {
          ok: boolean;
          description?: string;
          result?: unknown;
          parameters?: { retry_after?: number; migrate_to_chat_id?: number };
        };
        if (json.ok) return { error: null, result: json.result };
        last = json.description ?? `HTTP ${res.status}`;
        retryAfterSec = json.parameters?.retry_after;
        const migrated = json.parameters?.migrate_to_chat_id;
        if (migrated) return { error: last, migratedTo: String(migrated) };
        if (res.status !== 429 && res.status < 500) return { error: last };
      } catch (e) {
        last = e instanceof Error ? e.message : String(e);
        retryAfterSec = undefined;
      }
    }
    return { error: last };
  }

  private retryDelay(attempt: number, retryAfterSec?: number) {
    const fromTelegram = retryAfterSec ? retryAfterSec * 1000 : 0;
    return Math.min(Math.max(this.retryDelaysMs[attempt - 1], fromTelegram), 30_000);
  }

  /** Подменяются в тестах */
  retryDelaysMs = RETRY_DELAYS_MS;
  fetchImpl: typeof fetch = (...args) => fetch(...args);
}

export interface InlineButton {
  text: string;
  callback_data: string;
}

/** Паузы перед повторами: сбой сети обычно проходит за секунды */
export const RETRY_DELAYS_MS = [2_000, 5_000];

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export const esc = (v: string) =>
  v.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

/**
 * Адрес админки для ссылок из Телеграма. Railway сам кладёт адрес
 * соседнего сервиса в RAILWAY_SERVICE_ADMIN_URL; ADMIN_PUBLIC_URL —
 * если админка переедет на свой домен.
 */
export function adminBaseUrl(): string {
  const explicit = process.env.ADMIN_PUBLIC_URL?.trim();
  if (explicit) return explicit.replace(/\/$/, '');
  const railway = process.env.RAILWAY_SERVICE_ADMIN_URL?.trim();
  return railway ? `https://${railway.replace(/\/$/, '')}` : '';
}

/**
 * Номера заказов в сообщениях — ссылками на заказ в админке.
 *
 * Нажал на №114 в «похоже на перезаказ» — и видишь, что это за заказ.
 * Номер чека Poster («чек №105509») ссылкой не делаем: это другой
 * номер, и ссылка вела бы на чужой заказ. Уже оформленные ссылки не
 * трогаем.
 */
/**
 * Ссылка на сообщение в группе. Работает только для супергрупп (id
 * начинается с -100): у них есть внутренние ссылки t.me/c/…, открывающие
 * чат на нужном сообщении. Видят её только участники группы.
 */
export function telegramMessageUrl(
  chatId: string | null | undefined,
  messageId: number | null | undefined,
): string | null {
  if (!chatId || !messageId || !/^-100\d+$/.test(chatId)) return null;
  return `https://t.me/c/${chatId.slice(4)}/${messageId}`;
}

export function linkOrderNumbers(
  text: string,
  base = adminBaseUrl(),
  messageUrl: (n: number) => string | null = () => null,
): string {
  if (!text.includes('№')) return text;
  return text
    .split(/(<a\b[^>]*>.*?<\/a>)/is)
    .map((chunk) =>
      chunk.startsWith('<a')
        ? chunk
        : chunk.replace(
            /(^|[^\p{L}])(?<!чек\s)(?<!ЧЕК\s)(?<!Чек\s)№(\d+)(?![\d\/-])/gu,
            (m: string, pre: string, n: string) => {
              const url = messageUrl(Number(n)) ?? (base ? `${base}/orders?n=${n}` : null);
              return url ? `${pre}<a href="${url}">№${n}</a>` : m;
            },
          ),
    )
    .join('');
}
