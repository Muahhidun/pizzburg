/**
 * Параметры курьерского модуля (docs/COURIER_SYSTEM_SPEC.md §16).
 *
 * Лежат в `Tenant.settings.couriers`, как и прочие настройки тенанта, чтобы
 * их можно было менять без деплоя. Пока админки для них нет — действуют
 * значения по умолчанию.
 */
export interface CourierSettings {
  /// Оплата курьеру за доставку, ₸ (этап 1: как сейчас, 800)
  deliveryPay: number;
  /// Через сколько назначенный и не забранный заказ уходит следующему
  pickupTimeoutMin: number;
  /// За сколько после «Доставлен» курьер должен снова отметиться
  returnWindowMin: number;
  /// Сколько первых смен курьер считается новичком: сдаёт наличку при каждой отметке
  newbieShifts: number;
  /// С какой суммы на руках остальным напоминаем сдать наличку при отметке
  cashRemindThreshold: number;
  /// Через сколько минут напомнить о неподтверждённой сдаче
  cashConfirmRemindMin: number;
  /// Местный час подведения итогов, если на день нет расписания заведения
  dailyReportHour: number;
  /// Пауза курьера: длительность и сколько раз за смену
  pauseMin: number;
  pauseMaxPerShift: number;
  /// Тревога «нет курьера»: заказ столько минут стоит в «Готово», а
  /// курьеров в очереди нет. Готовящиеся заказы не считаем (Дом, 18.12.2026)
  alertReadyNoCourierMin: number;
  /// Тревога «не готов»: курьер ждёт, а заказ столько минут в «Новом»
  alertNotReadyMin: number;
  /// Тревога «не готов» у предзаказа: курьер ждёт, а до времени клиента
  /// осталось столько минут, а заказ всё в «Новом»
  alertNotReadyPreorderMin: number;
  /// Тревога «долго в пути»: от «Забрал» прошло столько минут. С 29.12.2026 —
  /// запасной порог: обычно считаем от расстояния (trip-norm.ts)
  alertOnWayMin: number;
  /// Второй заказ связки: минут после «Доставлен» по первому
  alertOnWaySecondMin: number;
  /// Те же тревоги руководству — позже, если кассиры не решили (Дом,
  /// 25.12.2026): курьер ждёт, а заказ не готов; «в пути» один заказ; второй
  /// связки после первого; предзаказ — минут до времени клиента
  adminNotReadyMin: number;
  adminNotReadyPreorderMin: number;
  adminOnWayMin: number;
  adminOnWaySecondMin: number;
  /// Отчёт о связке — если вся поездка дольше стольких минут
  batchReportMin: number;
  /// Связка по 2 заказа: максимальный лишний путь, км по прямой (0 — связок нет совсем)
  batchMaxDetourKm: number;
  /// Связка в любую сторону: второй заказ даётся, даже если адреса в разные
  /// стороны или без координат (крюк тогда только выбирает лучшего курьера)
  batchAnyDirection: boolean;
  /// Цель: довезти за столько минут от оформления (предзаказ — ко времени клиента)
  deliveryTargetMin: number;
  /// Оценки для решения «вторым сейчас или ждать следующего курьера», мин:
  /// сборы у раздачи (галочки, скан), поездка к клиенту, переезд ко второму
  /// клиенту связки, дорога назад после «Доставлен»
  etaPickupMin: number;
  etaTripMin: number;
  etaSecondLegMin: number;
  etaReturnMin: number;
  /// Порядок связки: минут езды на километр по прямой и остановка у клиента
  /// (парковка, подъезд, этаж, расчёт), мин
  driveMinPerKm: number;
  stopMin: number;
  /// Час (время сервера), когда незакрытые смены закрываются сами (−1 — не закрывать)
  shiftAutoCloseHour: number;
  /// Местный час конца дня (Дом, 18.12.2026): все расчёты за день считаются
  /// закрытыми, долг на другой день не переходит (−1 — не закрывать)
  dayCloseHour: number;
  /// Заказы старого приложения из Poster: берём принятые не раньше стольких минут назад (0 — не брать)
  posterImportWindowMin: number;
  /// «Я на месте»: на каком расстоянии от адреса засчитываем, м
  arrivedRadiusM: number;
  /// «Доставлен» не раньше стольких минут после «Забрал» (0 — без запрета)
  deliverAfterMin: number;
  /// Ждал клиента дольше стольких минут — сообщение админам (0 — не слать)
  arrivedWaitNotifyMin: number;
  /// За сколько минут до тревоги «долго в пути» спросить курьера «вы на месте?»
  /// (только с запасным порогом)
  askBeforeAlertMin: number;
  /// Ответил «ещё везу» — через сколько минут спросить снова
  askAgainOnWayMin: number;
  /// «Я на месте» — через сколько минут спросить «ещё ждёте или отдали?»
  askWaitingMin: number;
  /// Второй заказ связки закрыт через столько минут после первого или
  /// быстрее — похоже, везли не по порядку: предупреждаем курьера (0 — нет)
  batchOrderWarnMin: number;
  /// Курьеры из графика (в т. ч. основные) встают в очереди впереди
  /// пришедших без записи. Дом, 01.12.2026: пока выключено — очередь только
  /// по времени скана; включим, когда график начнёт набираться
  queueScheduledFirst: boolean;
}

export const COURIER_DEFAULTS: CourierSettings = {
  deliveryPay: 800,
  pickupTimeoutMin: 10,
  returnWindowMin: 30,
  newbieShifts: 5,
  cashRemindThreshold: 10_000,
  cashConfirmRemindMin: 15,
  dailyReportHour: 23,
  pauseMin: 15,
  pauseMaxPerShift: 2,
  alertReadyNoCourierMin: 15,
  alertNotReadyMin: 25,
  // Дом, 30.11.2026: за 15 минут курьер уже должен уезжать — тревога за 20,
  // чтобы кухня успела отдать за 5 минут
  alertNotReadyPreorderMin: 20,
  alertOnWayMin: 20,
  // Дом, 28.11.2026: второй в связке — 15 минут с момента, как отдан
  // первый (до этого его не везут: адрес курьеру ещё не показан)
  alertOnWaySecondMin: 15,
  adminNotReadyMin: 40,
  adminNotReadyPreorderMin: 10,
  adminOnWayMin: 35,
  adminOnWaySecondMin: 25,
  batchReportMin: 45,
  batchMaxDetourKm: 1.5,
  // Дом, 25.11.2026: за день ни одной связки — включили «в любую сторону».
  // 28.11.2026: связок не было из-за ошибки (точка раздачи не находилась,
  // «в одну сторону» не мерилось вовсе), а в любую сторону курьеры ехали
  // в разные концы города. Ошибку исправили — снова только в одну сторону
  batchAnyDirection: false,
  // Дом, 26.11.2026: срок 60 минут от оформления; оценки — для начала,
  // уточнить по отчёту «Доставки»
  deliveryTargetMin: 60,
  etaPickupMin: 4,
  etaTripMin: 15,
  etaSecondLegMin: 8,
  etaReturnMin: 10,
  // Дом, 29.11.2026: у клиента курьер теряет 6–7 минут. Езда — ~2,5 мин на
  // км по прямой (город, ~30 км/ч с поворотами); уточнить по «Доставкам»
  driveMinPerKm: 2.5,
  stopMin: 7,
  // Работаем до 21:30, последний заказ довозят до ~23:00
  shiftAutoCloseHour: 0,
  dayCloseHour: 2,
  // Старше полутора часов заказ уже точно увезли по-старому
  posterImportWindowMin: 90,
  // Дом, 28.11.2026: телефон у многоэтажек ошибается на десятки метров, а
  // точка адреса — середина дома, не подъезд
  arrivedRadiusM: 150,
  // Дом, 07.12.2026: курьеры жали «Доставлен» сразу после скана QR
  deliverAfterMin: 4,
  arrivedWaitNotifyMin: 5,
  // Дом, 28.11.2026: «Я на месте» — запасная кнопка, не обязательный шаг.
  // На 18-й минуте бот сам спрашивает: ещё везёте, на месте или отдали
  askBeforeAlertMin: 2,
  askAgainOnWayMin: 7,
  askWaitingMin: 10,
  // Дом, 30.11.2026: курьер везёт по чеку, а не по приложению, и потом
  // закрывает оба разом — у второго 0–3 минуты после первого
  batchOrderWarnMin: 3,
  queueScheduledFirst: false,
};

export function courierSettings(tenantSettings: unknown): CourierSettings {
  const raw = ((tenantSettings as Record<string, any>) ?? {}).couriers ?? {};
  const num = (v: unknown, fallback: number) =>
    typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : fallback;
  return {
    deliveryPay: num(raw.deliveryPay, COURIER_DEFAULTS.deliveryPay),
    pickupTimeoutMin: num(raw.pickupTimeoutMin, COURIER_DEFAULTS.pickupTimeoutMin),
    returnWindowMin: num(raw.returnWindowMin, COURIER_DEFAULTS.returnWindowMin),
    newbieShifts: num(raw.newbieShifts, COURIER_DEFAULTS.newbieShifts),
    cashRemindThreshold: num(raw.cashRemindThreshold, COURIER_DEFAULTS.cashRemindThreshold),
    cashConfirmRemindMin: num(raw.cashConfirmRemindMin, COURIER_DEFAULTS.cashConfirmRemindMin),
    dailyReportHour: num(raw.dailyReportHour, COURIER_DEFAULTS.dailyReportHour),
    pauseMin: num(raw.pauseMin, COURIER_DEFAULTS.pauseMin),
    pauseMaxPerShift: num(raw.pauseMaxPerShift, COURIER_DEFAULTS.pauseMaxPerShift),
    alertReadyNoCourierMin: num(raw.alertReadyNoCourierMin, COURIER_DEFAULTS.alertReadyNoCourierMin),
    alertNotReadyMin: num(raw.alertNotReadyMin, COURIER_DEFAULTS.alertNotReadyMin),
    alertNotReadyPreorderMin: num(raw.alertNotReadyPreorderMin, COURIER_DEFAULTS.alertNotReadyPreorderMin),
    alertOnWayMin: num(raw.alertOnWayMin, COURIER_DEFAULTS.alertOnWayMin),
    alertOnWaySecondMin: num(raw.alertOnWaySecondMin, COURIER_DEFAULTS.alertOnWaySecondMin),
    adminNotReadyMin: num(raw.adminNotReadyMin, COURIER_DEFAULTS.adminNotReadyMin),
    adminNotReadyPreorderMin: num(raw.adminNotReadyPreorderMin, COURIER_DEFAULTS.adminNotReadyPreorderMin),
    adminOnWayMin: num(raw.adminOnWayMin, COURIER_DEFAULTS.adminOnWayMin),
    adminOnWaySecondMin: num(raw.adminOnWaySecondMin, COURIER_DEFAULTS.adminOnWaySecondMin),
    batchReportMin: num(raw.batchReportMin, COURIER_DEFAULTS.batchReportMin),
    batchMaxDetourKm: num(raw.batchMaxDetourKm, COURIER_DEFAULTS.batchMaxDetourKm),
    batchAnyDirection:
      typeof raw.batchAnyDirection === 'boolean' ? raw.batchAnyDirection : COURIER_DEFAULTS.batchAnyDirection,
    deliveryTargetMin: num(raw.deliveryTargetMin, COURIER_DEFAULTS.deliveryTargetMin),
    etaPickupMin: num(raw.etaPickupMin, COURIER_DEFAULTS.etaPickupMin),
    etaTripMin: num(raw.etaTripMin, COURIER_DEFAULTS.etaTripMin),
    etaSecondLegMin: num(raw.etaSecondLegMin, COURIER_DEFAULTS.etaSecondLegMin),
    etaReturnMin: num(raw.etaReturnMin, COURIER_DEFAULTS.etaReturnMin),
    driveMinPerKm: num(raw.driveMinPerKm, COURIER_DEFAULTS.driveMinPerKm),
    stopMin: num(raw.stopMin, COURIER_DEFAULTS.stopMin),
    shiftAutoCloseHour:
      raw.shiftAutoCloseHour === -1
        ? -1
        : num(raw.shiftAutoCloseHour, COURIER_DEFAULTS.shiftAutoCloseHour),
    dayCloseHour: raw.dayCloseHour === -1 ? -1 : num(raw.dayCloseHour, COURIER_DEFAULTS.dayCloseHour),
    posterImportWindowMin: num(raw.posterImportWindowMin, COURIER_DEFAULTS.posterImportWindowMin),
    arrivedRadiusM: num(raw.arrivedRadiusM, COURIER_DEFAULTS.arrivedRadiusM),
    deliverAfterMin: num(raw.deliverAfterMin, COURIER_DEFAULTS.deliverAfterMin),
    arrivedWaitNotifyMin: num(raw.arrivedWaitNotifyMin, COURIER_DEFAULTS.arrivedWaitNotifyMin),
    askBeforeAlertMin: num(raw.askBeforeAlertMin, COURIER_DEFAULTS.askBeforeAlertMin),
    askAgainOnWayMin: num(raw.askAgainOnWayMin, COURIER_DEFAULTS.askAgainOnWayMin),
    askWaitingMin: num(raw.askWaitingMin, COURIER_DEFAULTS.askWaitingMin),
    batchOrderWarnMin: num(raw.batchOrderWarnMin, COURIER_DEFAULTS.batchOrderWarnMin),
    queueScheduledFirst:
      typeof raw.queueScheduledFirst === 'boolean' ? raw.queueScheduledFirst : COURIER_DEFAULTS.queueScheduledFirst,
  };
}

/**
 * Порядок очереди у раздачи. По умолчанию — кто раньше отсканировал QR,
 * тот первый (Дом, 01.12.2026); с `queueScheduledFirst` — сначала график.
 */
export function queueOrderBy(cfg: Pick<CourierSettings, 'queueScheduledFirst'>) {
  return cfg.queueScheduledFirst
    ? [{ scheduled: 'desc' as const }, { queuedAt: 'asc' as const }]
    : [{ queuedAt: 'asc' as const }];
}
