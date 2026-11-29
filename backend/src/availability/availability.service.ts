import { BadRequestException, Injectable } from '@nestjs/common';

/**
 * Единая точка ответа на вопрос «можно ли принять этот заказ сейчас».
 *
 * Здесь живут: аварийный режим приёма, расписание с профилями
 * (обычное, Рамадан, конец года), правила предзаказа и включённые
 * способы оплаты. Всё лежит в `Tenant.settings`, чтобы каждый арендатор
 * настраивал себя сам — платформа мультитенантная.
 *
 * ВАЖНО ПРО ВРЕМЯ: заведение живёт в своём часовом поясе, а сервер на
 * Railway — в UTC. Все проверки расписания считаются в поясе арендатора
 * (`settings.timezone`, по умолчанию Asia/Almaty), иначе ночные заказы
 * и время закрытия разъезжаются на пять часов.
 */

export type OrderingMode = 'ALL' | 'PICKUP_ONLY' | 'CLOSED';

/** Интервал работы в пределах одних суток: "10:00"–"22:00" */
export type HoursInterval = [string, string];

export interface ScheduleProfile {
  id: string;
  name: string;
  /** Профиль с датами перекрывает базовый на своём периоде */
  activeFrom?: string | null;
  activeTo?: string | null;
  /** mon..sun → интервалы; пустой массив = выходной */
  hours: Partial<Record<WeekdayKey, HoursInterval[]>>;
}

export type WeekdayKey = 'mon' | 'tue' | 'wed' | 'thu' | 'fri' | 'sat' | 'sun';

const WEEKDAYS: WeekdayKey[] = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

export interface PreorderSettings {
  enabled: boolean;
  /** Минимальный срок до доставки, минут */
  deliveryLeadMinutes: number;
  /** Минимальный срок до самовывоза, минут */
  pickupLeadMinutes: number;
  /** Шаг слотов, минут */
  slotStepMinutes: number;
  /** Показывать клиенту интервал «выбранное время + N минут» */
  displayPaddingMinutes: number;
  /** За сколько минут до закрытия убирать «Как можно быстрее» */
  closeAsapBeforeMinutes: number;
  /**
   * На сколько календарных дней вперёд можно заказать: 0 — только
   * сегодня, 1 — сегодня и завтра. Считаем днями по часам заведения, а не
   * сутками от «сейчас»: «на завтра» — это весь завтрашний день, а не
   * «до этого же часа завтра» (Дом, 28.11.2026: предзаказ только на
   * день вперёд).
   */
  maxDaysAhead: number;
  /**
   * Первый заказ после открытия, минут (Дом, 29.11.2026): в 10:00 кухня
   * только открывается — плиты греются, первые блюда к 10:15–10:20.
   * Самовывоз не раньше 10:30, доставка не раньше 10:50.
   */
  firstPickupAfterOpenMinutes: number;
  firstDeliveryAfterOpenMinutes: number;
}

export interface PaymentSettings {
  cash: boolean;
  cardOnDelivery: boolean;
  kaspiOnline: boolean;
  /** Спрашивать, с какой суммы готовить сдачу */
  askChangeFrom: boolean;
  /**
   * С какой суммы заказ принимается только с предоплатой Kaspi онлайн
   * (₸, включительно). 0 — без ограничения. Крупный заказ за наличные —
   * это риск: приготовили, привезли, клиент не берёт трубку.
   */
  prepayFrom: number;
}

export interface MessageSettings {
  /**
   * Через сколько минут после заказа клиент может спросить «Где мой
   * заказ?». Раньше это вопрос без ответа: заказ везут 40–60 минут, а
   * кнопка в первые же минуты только засыпала кассу сообщениями.
   */
  whereAfterMinutes: number;
}

export const DEFAULT_MESSAGES: MessageSettings = { whereAfterMinutes: 60 };

/** Настройки обращений клиента из Tenant.settings */
export function messageSettingsOf(tenantSettings: unknown): MessageSettings {
  const raw = ((tenantSettings ?? {}) as Record<string, any>).messages ?? {};
  const n = Number(raw.whereAfterMinutes);
  return {
    whereAfterMinutes: Number.isFinite(n) && n >= 0 ? n : DEFAULT_MESSAGES.whereAfterMinutes,
  };
}

export interface CancellationSettings {
  /** Сколько минут клиент может отменить заказ сам; 0 — нельзя */
  customerWindowMinutes: number;
}

/**
 * Режим повышенного спроса (DECISIONS §12.17).
 *
 * Срок обязателен по той же причине, что и у стоп-листа: включённое
 * «плюс сорок минут» никто не снимет, если о нём не напомнить, и во
 * вторник мы будем обещать задержку, которой нет.
 */
export interface RushSettings {
  /** Насколько дольше готовим и везём, минут; 0 — обычный режим */
  extraMinutes: number;
  /** До какого момента держится; после — снимается само */
  until: string | null;
}

export interface AvailabilityState {
  timezone: string;
  mode: OrderingMode;
  /** Когда временное ограничение снимется само */
  orderingUntil: string | null;
  /** Открыто ли заведение прямо сейчас по расписанию */
  isOpenNow: boolean;
  /** Можно ли оформить доставку/самовывоз с учётом режима и расписания */
  deliveryAvailable: boolean;
  pickupAvailable: boolean;
  /** Доступна ли кнопка «Как можно быстрее» (закрывается перед закрытием) */
  asapAvailable: boolean;
  /** Причина недоступности для показа клиенту */
  message: string | null;
  /** Имя активного профиля расписания — для админки */
  scheduleProfile: string | null;
  todayHours: HoursInterval[];
  preorder: PreorderSettings;
  payments: PaymentSettings;
  cancellation: CancellationSettings;
  messages: MessageSettings;
  /** Сколько минут добавлено к сроку из-за наплыва; 0 — обычный режим */
  rushExtraMinutes: number;
  /** До какого момента держится добавка — для админки */
  rushUntil: string | null;
  /**
   * Что об этом сказать клиенту.
   *
   * Словами, а не числом: «плюс сорок минут» звучит как обещание с
   * точностью до минуты, которого мы дать не можем.
   */
  rushNotice: string | null;
  rushNoticeKk: string | null;
}

const DEFAULT_TIMEZONE = 'Asia/Almaty';

const DEFAULT_RUSH: RushSettings = { extraMinutes: 0, until: null };

/** Заранее написанные формулировки для кнопок админки */
const RUSH_NOTICES: Record<number, string> = {
  20: 'Сейчас много заказов — привезём на 15–20 минут позже обычного',
  40: 'Большая нагрузка на кухню — задержка примерно 35–40 минут',
  60: 'Очень много заказов — задержка может доходить до часа',
};

/// Обе версии уезжают в приложение, как и в меню: язык выбирает клиент
/// на телефоне, а состояние доступности читают ещё и админка с кассой,
/// которым язык клиента ни к чему (DECISIONS §12.30).
const RUSH_NOTICES_KK: Record<number, string> = {
  20: 'Қазір тапсырыс көп — әдеттегіден 15–20 минут кешігеміз',
  40: 'Асханаға жүктеме үлкен — шамамен 35–40 минут кешігу',
  60: 'Тапсырыс өте көп — кешігу бір сағатқа жетуі мүмкін',
};

const DEFAULT_PREORDER: PreorderSettings = {
  enabled: true,
  deliveryLeadMinutes: 90,
  pickupLeadMinutes: 20,
  slotStepMinutes: 15,
  displayPaddingMinutes: 15,
  closeAsapBeforeMinutes: 3,
  maxDaysAhead: 1,
  firstPickupAfterOpenMinutes: 30,
  firstDeliveryAfterOpenMinutes: 50,
};

const DEFAULT_PAYMENTS: PaymentSettings = {
  cash: true,
  cardOnDelivery: true,
  kaspiOnline: false,
  askChangeFrom: true,
  prepayFrom: 0,
};

const DEFAULT_CANCELLATION: CancellationSettings = {
  customerWindowMinutes: 0,
};

@Injectable()
export class AvailabilityService {
  /**
   * Нужна ли предоплата для заказа на эту сумму. Порог действует, только
   * пока включён Kaspi онлайн: без него крупный заказ стал бы невозможен
   * вовсе, а это хуже риска.
   */
  static prepaymentRequired(payments: PaymentSettings, total: number): boolean {
    const from = Number(payments.prepayFrom);
    return (
      payments.kaspiOnline &&
      Number.isFinite(from) &&
      from > 0 &&
      total >= from
    );
  }

  /** Текст отказа, если наличными или картой курьеру нельзя */
  static prepaymentRefusal(
    payments: PaymentSettings,
    total: number,
    paymentMethod: string,
  ): string | null {
    if (paymentMethod === 'KASPI_ONLINE') return null;
    if (!AvailabilityService.prepaymentRequired(payments, total)) return null;
    const sum = Math.round(Number(payments.prepayFrom))
      .toString()
      .replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
    return `Заказ от ${sum} ₸ оплачивается заранее — выберите Kaspi онлайн. Если его нет в приложении, обновите PizzBurg или закажите на сайте.`;
  }

  /** Локальные части времени арендатора без внешних зависимостей */
  private localParts(
    at: Date,
    timezone: string,
  ): { weekday: WeekdayKey; minutes: number; ymd: string } {
    const fmt = new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
      weekday: 'short',
    });
    const parts = Object.fromEntries(
      fmt.formatToParts(at).map((p) => [p.type, p.value]),
    ) as Record<string, string>;

    // en-CA даёт 24-часовой формат; полночь может прийти как "24"
    const hour = Number(parts.hour) % 24;
    const minute = Number(parts.minute);
    const weekdayIndex = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(
      parts.weekday,
    );

    return {
      weekday: WEEKDAYS[weekdayIndex < 0 ? 0 : weekdayIndex],
      minutes: hour * 60 + minute,
      ymd: `${parts.year}-${parts.month}-${parts.day}`,
    };
  }

  private toMinutes(hhmm: string): number {
    const [h, m] = hhmm.split(':').map(Number);
    return (h || 0) * 60 + (m || 0);
  }

  /**
   * Активный профиль расписания: приоритет у профиля, чей период дат
   * покрывает сегодняшний день (Рамадан важнее обычного расписания).
   */
  private activeProfile(
    profiles: ScheduleProfile[],
    ymd: string,
  ): ScheduleProfile | null {
    const dated = profiles.filter((p) => p.activeFrom || p.activeTo);
    const match = dated.find(
      (p) =>
        (!p.activeFrom || p.activeFrom <= ymd) &&
        (!p.activeTo || ymd <= p.activeTo),
    );
    if (match) return match;
    return profiles.find((p) => !p.activeFrom && !p.activeTo) ?? profiles[0] ?? null;
  }

  private settingsOf(tenantSettings: unknown): Record<string, any> {
    return (tenantSettings as Record<string, any>) ?? {};
  }

  /**
   * Локальное время арендатора. Публично, потому что сроки по расписанию
   * считает не только этот сервис: стоп-лист со сроком «до конца дня» и
   * «до следующей смены» обязан жить в той же временной зоне, что и
   * приём заказов, иначе позиция вернётся посреди ночи.
   */
  localTime(tenantSettings: unknown, at = new Date()) {
    const timezone: string =
      this.settingsOf(tenantSettings).timezone ?? DEFAULT_TIMEZONE;
    return { timezone, ...this.localParts(at, timezone) };
  }

  /** Часы работы на тот день, в который попадает `at` по местному времени */
  hoursOn(tenantSettings: unknown, at = new Date()): HoursInterval[] {
    const s = this.settingsOf(tenantSettings);
    const { weekday, ymd } = this.localTime(tenantSettings, at);
    const profiles: ScheduleProfile[] = Array.isArray(s.schedule?.profiles)
      ? s.schedule.profiles
      : [];
    const profile = this.activeProfile(profiles, ymd);
    return profile?.hours?.[weekday] ?? [];
  }

  /**
   * Открыто ли заведение в момент `at` и с какой минуты идёт текущая смена.
   * Без расписания считаем, что открыто всегда (`since: null`).
   */
  openSince(tenantSettings: unknown, at = new Date()): { open: boolean; since: Date | null } {
    const s = this.settingsOf(tenantSettings);
    const profiles: ScheduleProfile[] = Array.isArray(s.schedule?.profiles)
      ? s.schedule.profiles
      : [];
    if (profiles.length === 0) return { open: true, since: null };
    const { weekday, minutes, ymd } = this.localParts(at, s.timezone ?? DEFAULT_TIMEZONE);
    const hours: HoursInterval[] = this.activeProfile(profiles, ymd)?.hours?.[weekday] ?? [];
    const iv = hours.find(
      ([from, to]) => this.toMinutes(from) <= minutes && minutes < this.toMinutes(to),
    );
    if (!iv) return { open: false, since: null };
    const sinceMs =
      at.getTime() -
      (minutes - this.toMinutes(iv[0])) * 60_000 -
      at.getSeconds() * 1000 -
      at.getMilliseconds();
    return { open: true, since: new Date(sinceMs) };
  }

  /** Полное состояние приёма заказов на момент `now` */
  getState(tenantSettings: unknown, now = new Date()): AvailabilityState {
    const s = this.settingsOf(tenantSettings);
    const timezone: string = s.timezone ?? DEFAULT_TIMEZONE;
    const ordering = s.ordering ?? {};
    const orderingAlive =
      !ordering.until || new Date(ordering.until as string).getTime() > now.getTime();
    const mode: OrderingMode = orderingAlive ? (ordering.mode ?? 'ALL') : 'ALL';

    const preorder: PreorderSettings = { ...DEFAULT_PREORDER, ...(s.preorder ?? {}) };
    const payments: PaymentSettings = { ...DEFAULT_PAYMENTS, ...(s.payments ?? {}) };
    const cancellation: CancellationSettings = {
      ...DEFAULT_CANCELLATION,
      ...(s.cancellation ?? {}),
    };

    // Добавка живёт до `until` и после него исчезает сама, даже если
    // фоновая задача не сработала: состояние считается на каждый запрос,
    // и просроченная добавка не должна пережить свой срок ни на минуту.
    const rushRaw: RushSettings = { ...DEFAULT_RUSH, ...(s.rush ?? {}) };
    const rushAlive =
      rushRaw.extraMinutes > 0 &&
      Boolean(rushRaw.until) &&
      new Date(rushRaw.until as string).getTime() > now.getTime();
    const rushExtraMinutes = rushAlive ? rushRaw.extraMinutes : 0;

    const { weekday, minutes, ymd } = this.localParts(now, timezone);
    const profiles: ScheduleProfile[] = Array.isArray(s.schedule?.profiles)
      ? s.schedule.profiles
      : [];
    const profile = this.activeProfile(profiles, ymd);
    const todayHours: HoursInterval[] = profile?.hours?.[weekday] ?? [];

    // Нет расписания вообще — считаем, что работаем круглосуточно:
    // так новый арендатор не окажется «закрыт» из-за пустых настроек.
    const hasSchedule = profiles.length > 0;
    const openInterval = todayHours.find(
      ([from, to]) => this.toMinutes(from) <= minutes && minutes < this.toMinutes(to),
    );
    const isOpenNow = hasSchedule ? Boolean(openInterval) : true;

    // «Как можно быстрее» закрывается за N минут до конца интервала
    const asapAvailable =
      isOpenNow &&
      (!openInterval ||
        minutes < this.toMinutes(openInterval[1]) - preorder.closeAsapBeforeMinutes);

    const closed = mode === 'CLOSED';
    const pickupOnly = mode === 'PICKUP_ONLY';

    let message: string | null = null;
    if (closed) {
      message = ordering.closedMessage ?? 'Приём заказов временно приостановлен';
    } else if (!isOpenNow) {
      message = preorder.enabled
        ? 'Сейчас закрыто — можно оформить предзаказ'
        : 'Сейчас закрыто';
    } else if (pickupOnly) {
      message =
        ordering.pickupOnlyMessage ??
        'Доставка временно недоступна — можно забрать самовывозом';
    }

    // Когда закрыто, но предзаказ разрешён — приём остаётся открытым,
    // просто клиент обязан выбрать время.
    const acceptingNowOrPreorder = !closed && (isOpenNow || preorder.enabled);

    return {
      timezone,
      mode,
      orderingUntil: mode !== 'ALL' && ordering.until ? ordering.until : null,
      isOpenNow,
      deliveryAvailable: acceptingNowOrPreorder && !pickupOnly,
      pickupAvailable: acceptingNowOrPreorder,
      asapAvailable: !closed && asapAvailable,
      message,
      scheduleProfile: profile?.name ?? null,
      todayHours,
      preorder,
      payments,
      cancellation,
      messages: messageSettingsOf(tenantSettings),
      rushExtraMinutes,
      rushUntil: rushAlive ? rushRaw.until : null,
      rushNotice: rushExtraMinutes
        ? (RUSH_NOTICES[rushExtraMinutes] ??
          `Сейчас много заказов — задержка примерно ${rushExtraMinutes} минут`)
        : null,
      rushNoticeKk: rushExtraMinutes
        ? (RUSH_NOTICES_KK[rushExtraMinutes] ??
          `Қазір тапсырыс көп — шамамен ${rushExtraMinutes} минут кешігу`)
        : null,
    };
  }

  /**
   * Ближайшее время, на которое можно оформить заказ, минут от сейчас.
   *
   * Наплыв прибавляется здесь, а не в настройках предзаказа: настройки —
   * это то, что владелец задал однажды, а добавка живёт час. Смешивать их
   * значит однажды сохранить наплыв в постоянные настройки.
   */
  leadMinutes(state: AvailabilityState, type: 'DELIVERY' | 'PICKUP'): number {
    const base =
      type === 'DELIVERY'
        ? state.preorder.deliveryLeadMinutes
        : state.preorder.pickupLeadMinutes;
    return base + state.rushExtraMinutes;
  }

  /**
   * Проверка заказа перед созданием. Бросает понятную клиенту ошибку.
   * Клиент тоже прячет недоступные варианты, но защищает именно сервер.
   */
  assertOrderAllowed(
    tenantSettings: unknown,
    order: {
      type: 'DELIVERY' | 'PICKUP';
      paymentMethod: 'CASH' | 'CARD_ON_DELIVERY' | 'KASPI_ONLINE';
      scheduledAt?: string | Date | null;
    },
    now = new Date(),
  ): AvailabilityState {
    const state = this.getState(tenantSettings, now);

    if (state.mode === 'CLOSED') {
      throw new BadRequestException(state.message ?? 'Приём заказов приостановлен');
    }
    if (order.type === 'DELIVERY' && !state.deliveryAvailable) {
      throw new BadRequestException(
        state.message ?? 'Доставка сейчас недоступна, доступен самовывоз',
      );
    }

    // Способ оплаты должен быть включён арендатором
    const paymentEnabled = {
      CASH: state.payments.cash,
      CARD_ON_DELIVERY: state.payments.cardOnDelivery,
      KASPI_ONLINE: state.payments.kaspiOnline,
    }[order.paymentMethod];
    if (!paymentEnabled) {
      throw new BadRequestException('Этот способ оплаты сейчас недоступен');
    }

    const scheduledAt = order.scheduledAt ? new Date(order.scheduledAt) : null;

    if (!scheduledAt) {
      // Заказ «как можно быстрее» возможен только в рабочие часы
      if (!state.isOpenNow) {
        throw new BadRequestException(
          state.preorder.enabled
            ? 'Сейчас закрыто — выберите время предзаказа'
            : 'Сейчас закрыто',
        );
      }
      if (!state.asapAvailable) {
        throw new BadRequestException(
          'Скоро закрытие — оформите заказ на конкретное время',
        );
      }
      return state;
    }

    // Дальше — проверки предзаказа
    if (!state.preorder.enabled) {
      throw new BadRequestException('Предзаказ сейчас недоступен');
    }
    if (Number.isNaN(scheduledAt.getTime())) {
      throw new BadRequestException('Некорректное время предзаказа');
    }

    const leadMinutes = this.leadMinutes(state, order.type);
    const minAt = new Date(now.getTime() + leadMinutes * 60_000);
    if (scheduledAt < minAt) {
      throw new BadRequestException(
        `Ближайшее время ${order.type === 'DELIVERY' ? 'доставки' : 'самовывоза'} — ` +
          `через ${leadMinutes} минут`,
      );
    }

    if (!this.withinDays(state, scheduledAt, now)) {
      throw new BadRequestException(
        state.preorder.maxDaysAhead >= 1
          ? 'Предзаказ можно оформить только на сегодня или завтра'
          : 'Предзаказ можно оформить только на сегодня',
      );
    }

    // Выбранное время должно попадать в рабочие часы того дня
    const target = this.getState(tenantSettings, scheduledAt);
    if (!target.isOpenNow) {
      throw new BadRequestException(
        'В выбранное время заведение закрыто — выберите другое',
      );
    }
    const earliest = this.earliestAfterOpen(tenantSettings, state, order.type, scheduledAt);
    if (earliest) {
      throw new BadRequestException(
        `Утром первые заказы — ${order.type === 'DELIVERY' ? 'доставка' : 'самовывоз'} с ${earliest}`,
      );
    }

    return state;
  }

  /**
   * Слишком рано после открытия: вернёт «10:50» — с какого времени можно,
   * иначе null. Кухне нужно разогреться (Дом, 29.11.2026).
   */
  private earliestAfterOpen(
    tenantSettings: unknown,
    state: AvailabilityState,
    type: 'DELIVERY' | 'PICKUP',
    at: Date,
  ): string | null {
    const { open, since } = this.openSince(tenantSettings, at);
    if (!open || !since) return null;
    const min =
      type === 'DELIVERY'
        ? state.preorder.firstDeliveryAfterOpenMinutes
        : state.preorder.firstPickupAfterOpenMinutes;
    const from = new Date(since.getTime() + min * 60_000);
    if (at.getTime() >= from.getTime()) return null;
    return new Intl.DateTimeFormat('ru-RU', {
      timeZone: state.timezone,
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(from);
  }

  /** Местная дата «ГГГГ-ММ-ДД» плюс `days` календарных дней */
  static addDays(ymd: string, days: number): string {
    const [y, m, d] = ymd.split('-').map(Number);
    return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
  }

  /** Местная дата заведения для момента `at` */
  localDate(timezone: string, at: Date): string {
    return this.localParts(at, timezone).ymd;
  }

  /** `at` не дальше последнего разрешённого дня предзаказа */
  private withinDays(state: AvailabilityState, at: Date, now: Date): boolean {
    const today = this.localDate(state.timezone, now);
    const last = AvailabilityService.addDays(today, Math.max(state.preorder.maxDaysAhead, 0));
    return this.localDate(state.timezone, at) <= last;
  }

  /**
   * Слоты предзаказа — для выбора времени в приложении.
   *
   * `date` — местный день слота: приложение делит слоты на «Сегодня» и
   * «Завтра» по нему, а не по часам телефона, у которого может стоять
   * другой пояс.
   */
  slots(
    tenantSettings: unknown,
    type: 'DELIVERY' | 'PICKUP',
    now = new Date(),
  ): { at: string; label: string; date: string }[] {
    const state = this.getState(tenantSettings, now);
    if (!state.preorder.enabled) return [];

    const lead = this.leadMinutes(state, type);
    const step = state.preorder.slotStepMinutes;
    const padding = state.preorder.displayPaddingMinutes;

    const result: { at: string; label: string; date: string }[] = [];
    const start = new Date(now.getTime() + lead * 60_000);
    // округляем вверх до шага слота
    start.setSeconds(0, 0);
    const startMs = Math.ceil(start.getTime() / (step * 60_000)) * step * 60_000;

    // Двое суток по 15 минут — 192 слота; потолок — от зацикливания
    const horizonMs = now.getTime() + (Math.max(state.preorder.maxDaysAhead, 0) + 1) * 24 * 60 * 60_000;

    for (let ms = startMs; ms <= horizonMs && result.length < 400; ms += step * 60_000) {
      const at = new Date(ms);
      if (!this.withinDays(state, at, now)) break;
      if (!this.getState(tenantSettings, at).isOpenNow) continue;
      if (this.earliestAfterOpen(tenantSettings, state, type, at)) continue;
      const to = new Date(ms + padding * 60_000);
      const fmt = new Intl.DateTimeFormat('ru-RU', {
        timeZone: state.timezone,
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
      });
      result.push({
        at: at.toISOString(),
        label: `${fmt.format(at)}–${fmt.format(to)}`,
        date: this.localDate(state.timezone, at),
      });
    }
    return result;
  }
}
