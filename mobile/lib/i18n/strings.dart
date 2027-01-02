import '../api/models.dart' show formatTenge;
import 'lang.dart';

/// Тексты интерфейса.
///
/// Одна таблица вместо файлов .arb и кодогенерации: языка два, строки
/// правит тот же человек, что пишет экраны, и лишний шаг сборки здесь
/// стоил бы дороже, чем экономил. Русский и казахский стоят рядом в
/// одной строке — так видно, что перевод отстал, прямо в diff.
///
/// Названия блюд сюда не попадают: они приходят с сервера и правятся в
/// админке (DECISIONS §12.30).
class S {
  static String t(String ru, String kk) => L.pick(ru, kk);

  // ── Общее ──
  static String get language => t('Язык', 'Тіл');
  static String get retry => t('Попробовать снова', 'Қайталап көру');
  static String get cancel => t('Отмена', 'Болдырмау');
  static String get close => t('Закрыть', 'Жабу');
  static String get save => t('Сохранить', 'Сақтау');
  static String get loading => t('Загружаем…', 'Жүктелуде…');

  // ── Вкладки ──
  static String get tabMenu => t('Меню', 'Мәзір');
  static String get tabFavorites => t('Избранное', 'Таңдаулы');
  static String get tabCart => t('Корзина', 'Себет');
  static String get tabOrders => t('Заказы', 'Тапсырыстар');
  static String get tabProfile => t('Профиль', 'Профиль');

  // ── Пустые состояния корзины ──
  static String get cartEmpty => t('Пока пусто', 'Әзірге бос');
  static String get cartEmptyHint => t(
    'Можно повторить прошлый заказ — это быстрее всего',
    'Өткен тапсырысты қайталауға болады — бұл ең жылдам жол',
  );
  static String get cartPanelEmpty => t(
    'Нажмите «+» у блюда — оно появится здесь',
    'Тағамдағы «+» батырмасын басыңыз — ол осында пайда болады',
  );
  static String get openMenu => t('Открыть меню', 'Мәзірді ашу');

  // ── Вход ──
  static String get signIn => t('Вход', 'Кіру');
  static String get signInAction => t('Войти', 'Кіру');
  static String get enterFullPhone =>
      t('Введите номер полностью', 'Нөмірді толық енгізіңіз');
  static String get enterSmsCode =>
      t('Введите код из смс', 'СМС-тегі кодты енгізіңіз');
  static String get tryAgainShort =>
      t('Не получилось. Попробуйте ещё раз', 'Болмады. Тағы бір рет көріңіз');
  static String get smsCodeTitle => t('Код из смс', 'СМС-тегі код');
  static String get telegramCodeTitle => t('Код в Telegram', 'Код Telegram-да');
  static String telegramSentTo(String phone) => t(
    'Отправили в Telegram на $phone. Не дойдёт за 15 секунд — пришлём смс',
    '$phone нөміріне Telegram-ға жібердік. 15 секундта келмесе — СМС жібереміз',
  );
  static String get sendBySms => t('Отправить по смс', 'СМС-пен жіберу');
  static String sendBySmsIn(int seconds) =>
      t('Отправить по смс через $seconds с', 'СМС-пен жіберу: $seconds с');
  static String pasteCode(String code) =>
      t('Вставить код $code', '$code кодын қою');
  static String get yourPhone => t('Ваш номер', 'Сіздің нөміріңіз');
  static String sentTo(String phone) =>
      t('Отправили на $phone', 'Жіберілді: $phone');
  static String get smsInsteadOfPassword => t(
    'Пришлём код в Telegram или смс — он заменяет пароль',
    'Кодты Telegram-ға немесе СМС-пен жібереміз — ол құпиясөзді алмастырады',
  );
  static String get codeHint => t('Код', 'Код');
  static String get pleaseWait => t('Подождите…', 'Күте тұрыңыз…');
  static String get getCode => t('Получить код', 'Код алу');
  static String get changePhone => t('Изменить номер', 'Нөмірді өзгерту');

  // ── Заказы ──
  static String get statusNew => t('Ждём подтверждения', 'Растауды күтудеміз');
  static String get statusAccepted => t('Заказ принят', 'Тапсырыс қабылданды');
  static String get statusCooking =>
      t('Готовим ваш заказ', 'Тапсырысыңызды дайындап жатырмыз');
  static String get statusReady => t('Готов', 'Дайын');
  static String get statusOnWay => t('Курьер в пути', 'Курьер жолда');
  static String get statusDelivered =>
      t('Заказ доставлен', 'Тапсырыс жеткізілді');
  static String get statusCancelled => t('Отменён', 'Бас тартылды');
  static String get orders => t('Заказы', 'Тапсырыстар');
  static String get signInToSeeOrders => t(
    'Войдите, чтобы видеть свои заказы',
    'Тапсырыстарыңызды көру үшін кіріңіз',
  );
  static String get noOrdersYet =>
      t('Заказов ещё не было', 'Әзірге тапсырыс болған жоқ');
  static String get repeat => t('Повтор', 'Қайталау');
  static String get finished => t('Завершён', 'Аяқталды');

  // ── Время заказа ──
  static String placedIn(String time) => t('Оформлен в $time', 'Рәсімделді: $time');
  static String placedAt(String time) => t('Оформлен $time', 'Рәсімделді $time');
  static String deliveredAt(String time) => t('Доставлен $time', 'Жеткізілді $time');
  static String preorderFor(String time) => t('Предзаказ на $time', 'Алдын ала тапсырыс: $time');
  static String agoMinutes(int min) {
    if (min < 1) return t('только что', 'жаңа ғана');
    if (min < 60) return t('$min мин назад', '$min мин бұрын');
    final h = min ~/ 60, m = min % 60;
    return m == 0 ? t('$h ч назад', '$h сағ бұрын') : t('$h ч $m мин назад', '$h сағ $m мин бұрын');
  }
  static String activeOrder(String number) =>
      t('Активный · № $number', 'Белсенді · № $number');
  static String get nothingFromThatOrder =>
      t('Из того заказа сегодня ничего нет', 'Ол тапсырыстан бүгін ештеңе жоқ');
  static String get orderMovedToCart =>
      t('Заказ перенесён в корзину', 'Тапсырыс себетке көшірілді');
  static String notMoved(String names) =>
      t('Не перенеслось: $names', 'Көшірілмеді: $names');

  /// «1 позиция / 2 позиции / 5 позиций». В казахском числительное не
  /// склоняет существительное — форма одна.
  static String positions(int n) {
    if (L.isKk) return 'позиция';
    if (n % 10 == 1 && n % 100 != 11) return 'позиция';
    if (n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 10 || n % 100 >= 20)) {
      return 'позиции';
    }
    return 'позиций';
  }

  static const _monthsRu = [
    'янв',
    'фев',
    'мар',
    'апр',
    'мая',
    'июн',
    'июл',
    'авг',
    'сен',
    'окт',
    'ноя',
    'дек',
  ];
  static const _monthsKk = [
    'қаң',
    'ақп',
    'нау',
    'сәу',
    'мам',
    'мау',
    'шіл',
    'там',
    'қыр',
    'қаз',
    'қар',
    'жел',
  ];
  static List<String> get months => L.isKk ? _monthsKk : _monthsRu;

  // ── Избранное ──
  static String get favorites => t('Избранное', 'Таңдаулы');
  static String get signInToSave =>
      t('Войдите, чтобы сохранять', 'Сақтау үшін кіріңіз');
  static String get favoritesTiedToPhone => t(
    'Избранное привязано к номеру телефона — оно останется с вами на любом устройстве',
    'Таңдаулы телефон нөміріне байланған — ол кез келген құрылғыда сізбен бірге қалады',
  );
  static String get loadFailed =>
      t('Не удалось загрузить', 'Жүктеу мүмкін болмады');
  static String get repeatAction => t('Повторить', 'Қайталау');
  static String get nothingYet => t('Пока пусто', 'Әзірге бос');
  static String get tapHeartHint => t(
    'Нажмите на сердечко у блюда в меню — оно окажется здесь',
    'Мәзірдегі тағамның жүрекшесін басыңыз — ол осында пайда болады',
  );

  // ── Каталог ──
  static String get deliveryTo => t('Доставим на', 'Жеткіземіз');
  static String get pickupFrom => t('Заберёте из', 'Өзіңіз аласыз');
  static String get delivery => t('Доставка', 'Жеткізу');
  static String get pickup => t('Самовывоз', 'Өзі алып кету');
  static String get deliveryLower => t('доставка', 'жеткізу');
  static String get pickupLower => t('самовывоз', 'өзі алып кету');
  static String get deliveryClosed => t('Доставка закрыта', 'Жеткізу жабық');
  static String get closedNow => t('Сейчас закрыто', 'Қазір жабық');
  static String get yourOrder => t('Ваш заказ', 'Сіздің тапсырысыңыз');
  static String get howWasIt => t('Как всё прошло?', 'Бәрі қалай өтті?');
  static String get sameOrderAgain => t('Тот же заказ?', 'Сол тапсырыс па?');
  static String get menuFailed => t('Меню не загрузилось', 'Мәзір жүктелмеді');
  static String get noServerHint => t(
    'Не получается связаться с сервером. Проверьте интернет — корзина сохранена.',
    'Серверге қосыла алмай тұрмыз. Интернетті тексеріңіз — себет сақталды.',
  );
  static String attemptLine(int attempt, String message) =>
      t('Попытка $attempt · $message', '$attempt-әрекет · $message');
  static String get temporarilyUnavailable =>
      t('Временно недоступно', 'Уақытша қолжетімсіз');
  static String get hit => t('хит', 'хит');
  static String get none => t('нет', 'жоқ');
  static String cartWithCount(int count) =>
      t('Корзина · $count', 'Себет · $count');
  static String get findDish => t('Найти блюдо', 'Тағам іздеу');
  static String get nothingFound => t('Ничего не нашли', 'Ештеңе табылмады');
  static String noDishesFor(String query) => t(
    'По запросу «$query» блюд нет. Проверьте написание или посмотрите меню целиком.',
    '«$query» бойынша тағам жоқ. Жазылуын тексеріңіз немесе мәзірді толық қараңыз.',
  );
  static String get showWholeMenu =>
      t('Показать всё меню', 'Бүкіл мәзірді көрсету');

  // ── Карточка товара ──
  static String get addToCart => t('В корзину', 'Себетке');
  static String get saveFailed => t(
    'Не удалось сохранить — попробуйте ещё раз',
    'Сақталмады — тағы көріңіз',
  );
  static String get outToday => t('Сегодня закончилась', 'Бүгін таусылды');
  static String get outTodayHint => t(
    'Вернём в меню, когда привезут продукты. Можем написать, как только появится.',
    'Өнім жеткізілген соң мәзірге қайтарамыз. Пайда болғанда хабарлай аламыз.',
  );
  static String get willNotifyWhenBack => t(
    'Напишем, когда блюдо вернётся в меню',
    'Тағам мәзірге оралғанда хабарлаймыз',
  );
  static String get notifyMe =>
      t('Сообщить о поступлении', 'Түскенде хабарлаңыз');
  static String get similarAvailable =>
      t('Похожее в наличии', 'Ұқсас тағамдар бар');

  // ── Шкала статусов в шапке каталога ──
  static String get stageSentToKitchen =>
      t('Отправлен на кухню', 'Асханаға жіберілді');
  static String get stageAccepted => t('Принят кухней', 'Асхана қабылдады');

  // ── Шапка: режим и адрес ──
  static String get closedShort => t('закрыто', 'жабық');
  static String get pickupOnlyShort =>
      t('только самовывоз', 'тек өзі алып кету');
  static String until(String time) => t('до $time', '$time дейін');
  static String get specifyAddress =>
      t('Укажите адрес', 'Мекенжайды көрсетіңіз');
  static String get needYourAnswer => t('Нужен ваш ответ', 'Жауабыңыз қажет');
  static String get whereToDeliver => t('Куда доставить', 'Қайда жеткіземіз');
  static String flat(String value) => t('кв. $value', '$value пәтер');
  static String get addNewAddress =>
      t('+ Добавить новый адрес', '+ Жаңа мекенжай қосу');
  static String get rateLastOrder =>
      t('Оцените прошлый заказ', 'Өткен тапсырысты бағалаңыз');
  static String get rateLastOrderHint => t(
    'Пара нажатий — и мы будем знать, что чинить',
    'Бірер басу — және бізге нені түзету керегі белгілі болады',
  );

  // ── Сообщения ──
  static String get messages => t('Сообщения', 'Хабарламалар');
  static String get quietHere => t('Пока тихо', 'Әзірге тыныш');
  static String get quietHereHint => t(
    'Акции и новости заведения появятся здесь',
    'Акциялар мен жаңалықтар осында пайда болады',
  );

  static const _monthsFullRu = [
    'января',
    'февраля',
    'марта',
    'апреля',
    'мая',
    'июня',
    'июля',
    'августа',
    'сентября',
    'октября',
    'ноября',
    'декабря',
  ];
  static const _monthsFullKk = [
    'қаңтар',
    'ақпан',
    'наурыз',
    'сәуір',
    'мамыр',
    'маусым',
    'шілде',
    'тамыз',
    'қыркүйек',
    'қазан',
    'қараша',
    'желтоқсан',
  ];
  static List<String> get monthsFull => L.isKk ? _monthsFullKk : _monthsFullRu;

  // ── Анкета качества ──
  static String get thanks => t('Спасибо', 'Рақмет');
  static String get willReadAndFix => t(
    'Мы прочитаем и разберёмся, если что-то пошло не так.',
    'Оқып шығамыз, бірдеңе дұрыс болмаса — реттейміз.',
  );
  static String reviewIntro(int number) => t(
    'Заказ № $number. Отвечать на всё не обязательно.',
    '№ $number тапсырыс. Барлығына жауап беру міндетті емес.',
  );
  static String get addWords =>
      t('Хотите добавить словами?', 'Сөзбен қосқыңыз келе ме?');
  static String get sending => t('Отправляем…', 'Жіберілуде…');
  static String get send => t('Отправить', 'Жіберу');

  // ── Корзина ──
  static String get cart => t('Корзина', 'Себет');
  static String get promoMoney => t('Скидка по акции', 'Акция бойынша жеңілдік');

  /// Почему промокод не сработал — причину присылает сервер
  static String promoProblem(String? reason, String minSum) =>
      switch (reason) {
        'DELIVERY_ONLY' => t(
          'Промокод действует только на доставку',
          'Промокод тек жеткізуге жарамды',
        ),
        'PICKUP_ONLY' => t(
          'Промокод действует только на самовывоз',
          'Промокод тек өзі алып кетуге жарамды',
        ),
        'ADDRESS' => t(
          'По этому адресу бесплатная доставка не действует',
          'Бұл мекенжайға тегін жеткізу жарамайды',
        ),
        'MIN_SUM' => t(
          'Промокод действует при заказе от $minSum',
          'Промокод $minSum бастап тапсырысқа жарамды',
        ),
        'LOGIN' => t(
          'Войдите, чтобы применить этот промокод',
          'Бұл промокодты қолдану үшін кіріңіз',
        ),
        'FIRST_ORDER' => t(
          'Промокод только на первый заказ',
          'Промокод тек бірінші тапсырысқа',
        ),
        'USED' => t(
          'Этот промокод уже использован',
          'Бұл промокод қолданылып қойған',
        ),
        'CART' => t(
          'Промокод не подходит к этим блюдам',
          'Промокод бұл тағамдарға жарамайды',
        ),
        _ => noSuchPromo,
      };
  static String get noSuchPromo =>
      t('Такого промокода нет', 'Мұндай промокод жоқ');
  static String addMoreForGift(String sum, String gift) => t(
    'Добавьте ещё на $sum — $gift в подарок',
    'Тағы $sum қосыңыз — сыйлыққа $gift',
  );
  static String get checkout => t('Оформить', 'Рәсімдеу');
  static String get gift => t('Подарок', 'Сыйлық');
  static String get addToOrder => t('Добавить к заказу', 'Тапсырысқа қосу');
  static String get promoCode => t('Промокод', 'Промокод');
  static String get apply => t('Применить', 'Қолдану');
  static String promoApplied(String code) =>
      t('Промокод $code применён', '$code промокоды қолданылды');
  static String get spendPoints => t('Списать баллы', 'Ұпайларды жұмсау');
  static String get unavailableShort => t('недоступно', 'қолжетімсіз');
  static String pointsAvailable(int balance) =>
      t('$balance доступно', '$balance қолжетімді');
  static String get pointsBlockedByPromo => t(
    'В заказе есть акция — баллы к ней не добавляются. Уберите акцию, если хотите списать баллы.',
    'Тапсырыста акция бар — оған ұпай қосылмайды. Ұпай жұмсағыңыз келсе, акцияны алып тастаңыз.',
  );
  static String get dontSpend => t('Не списывать', 'Жұмсамау');
  static String pointsPhoneMismatch(String phone) => t(
    'Баллы списываются только при заказе на номер вашего аккаунта $phone. Верните его или оформите без баллов.',
    'Ұпайлар тек аккаунтыңыздың $phone нөміріне тапсырыс бергенде жұмсалады. Нөмірді қайтарыңыз немесе ұпайсыз рәсімдеңіз.',
  );
  static String get useMyPhone => t('Вернуть мой номер', 'Нөмірімді қайтару');
  static String get orderWithoutPoints => t('Без баллов', 'Ұпайсыз');
  static String get maximum => t('Максимум', 'Барынша');
  static String get goods => t('Товары', 'Тауарлар');
  static String get free => t('бесплатно', 'тегін');
  static String get promoGift => t('Подарок по акции', 'Акция бойынша сыйлық');
  static String get points => t('Баллы', 'Ұпайлар');

  // ── Корзина: способ получения и баллы (28.11.2026) ──
  static String get chooseHowToGet =>
      t('Выберите: доставка или самовывоз', 'Таңдаңыз: жеткізу не өзі алу');
  static String get chooseHowToGetHint => t(
    'Сначала выберите, как получить заказ — от этого зависит сумма',
    'Алдымен тапсырысты қалай алатыныңызды таңдаңыз — сома соған байланысты',
  );
  static String deliveryFeeHint(String fee) =>
      t('+ $fee доставка', '+ $fee жеткізу');
  static String get deliveryFreeHint =>
      t('Доставка бесплатно', 'Жеткізу тегін');
  static String pickupHint(String point) =>
      t('Заберёте сами: $point', 'Өзіңіз аласыз: $point');
  static String pointsBalance(String balance) =>
      t('Баллы: $balance', 'Ұпайлар: $balance');
  static String pointsWillSpend(String sum) =>
      t('спишем $sum', '$sum жұмсаймыз');
  static String pointsCanSpend(String sum) =>
      t('можно списать $sum', '$sum жұмсауға болады');
  static String get pointsNoneYet => t(
    'Баллов пока нет — начислим за этот заказ',
    'Әзірге ұпай жоқ — осы тапсырыс үшін есептейміз',
  );
  static String get pointsChoosePart =>
      t('Списать часть', 'Бір бөлігін жұмсау');
  static String get pointsHidePart => t('Свернуть', 'Жасыру');
  static String get pointsInsteadOfPromo =>
      t('Списать баллы вместо акции', 'Акцияның орнына ұпай жұмсау');
  static String promoSkipped(String name) => t(
    'Акция «$name» отключена — списываем баллы',
    '«$name» акциясы өшірілді — ұпай жұмсаймыз',
  );
  static String get restorePromo => t('Вернуть акцию', 'Акцияны қайтару');
  static String get giftOrPoints => t(
    'Подарок и баллы не складываются — выберите одно',
    'Сыйлық пен ұпай қосылмайды — біреуін таңдаңыз',
  );
  static String get promoOrPoints => t(
    'Акция и баллы не складываются — выберите одно',
    'Акция мен ұпай қосылмайды — біреуін таңдаңыз',
  );
  static String get choiceGift => t('🎁 Подарок', '🎁 Сыйлық');
  static String get choicePromo => t('Акция', 'Акция');
  static String get choicePoints => t('Списать баллы', 'Ұпай жұмсау');
  static String worthBetter(String sum) =>
      t('$sum · выгоднее', '$sum · тиімдірек');

  // Окно перед «Списать баллы» вместо акции (Дом, 15.12.2026): клиенты на
  // автомате жали плашку и потом спрашивали, где подарок
  static String get giftWillGo =>
      t('Подарок уберём из заказа', 'Сыйлық тапсырыстан алынады');
  static String get promoWillGo =>
      t('Скидку по акции уберём', 'Акция жеңілдігі алынады');
  static String giftLossBody(String points, String gift) => t(
    'Подарок и баллы не складываются. Если спишете $points баллами, '
        '$gift в заказе не будет.',
    'Сыйлық пен ұпай қосылмайды. $points ұпаймен төлесеңіз, '
        'тапсырыста $gift болмайды.',
  );
  static String promoLossBody(String points, String promo) => t(
    'Акция и баллы не складываются. Если спишете $points баллами, '
        'скидки $promo по акции не будет.',
    'Акция мен ұпай қосылмайды. $points ұпаймен төлесеңіз, '
        'акция бойынша $promo жеңілдік болмайды.',
  );
  static String giftWorth(String sum) =>
      t('Подарок стоит $sum.', 'Сыйлықтың құны — $sum.');
  static String keepBetterBy(String sum) =>
      t('Оставить выгоднее на $sum.', 'Қалдыру $sum тиімдірек.');
  static String get keepGift => t('Оставить подарок', 'Сыйлықты қалдыру');
  static String get keepPromo => t('Оставить акцию', 'Акцияны қалдыру');
  static String get spendPointsAnyway =>
      t('Всё равно списать баллы', 'Бәрібір ұпай жұмсау');
  static String get guestHaveAccount =>
      t('Уже заказывали у нас?', 'Бізде тапсырыс бергенсіз бе?');
  static String get guestLoginBenefit => t(
    'Войдите — спишем баллы и подставим ваш адрес',
    'Кіріңіз — ұпайды жұмсаймыз және мекенжайыңызды қоямыз',
  );
  static String get guestLogin => t('Войти', 'Кіру');
  static String get pointsBlockedShort =>
      t('Не суммируются с акцией в заказе', 'Тапсырыстағы акциямен қосылмайды');

  // ── Оформление: когда (предзаказ только на сегодня и завтра) ──
  static String get when => t('Когда', 'Қашан');
  static String get asapNow => t('Как можно скорее', 'Мүмкіндігінше тез');
  static String get preorder => t('Предзаказ', 'Алдын ала тапсырыс');
  static String get todayWord => t('сегодня', 'бүгін');
  static String get tomorrowWord => t('завтра', 'ертең');
  static String todayChip(String date) => t('Сегодня, $date', 'Бүгін, $date');
  static String tomorrowChip(String date) => t('Завтра, $date', 'Ертең, $date');
  static String get chooseDay => t('Выберите день', 'Күнді таңдаңыз');
  static String get chooseTime => t('Выберите время', 'Уақытты таңдаңыз');
  static String get preorderTime => t('Время', 'Уақыт');
  static String get preorderMissing => t(
    'Выберите день и время предзаказа или «Как можно скорее»',
    'Алдын ала тапсырыстың күні мен уақытын немесе «Мүмкіндігінше тез» таңдаңыз',
  );
  static String get closedPreorderOnly => t(
    'Сейчас закрыты — выберите, к какому времени приготовить',
    'Қазір жабықпыз — қай уақытқа дайындайтынымызды таңдаңыз',
  );
  static String get noSlotsLeft => t(
    'На сегодня и завтра свободного времени уже нет',
    'Бүгін мен ертеңге бос уақыт қалмады',
  );
  static String get noSlotsThisDay =>
      t('На этот день времени уже нет', 'Бұл күнге уақыт қалмады');

  /// Текст на кнопке: «На завтра 12:00»
  static String placeOrderFor(String day, String time) =>
      t('На $day $time', '${day[0].toUpperCase()}${day.substring(1)} $time');

  /// Строка над кнопкой: «Предзаказ на завтра, вс 29 ноября, 12:00–12:15»
  static String preorderSummary(String day, String date, String slot) => t(
    'Предзаказ на $day, $date, $slot',
    'Алдын ала тапсырыс: $day, $date, $slot',
  );
  static String switchTo(String mode) => t(
    mode == 'PICKUP' ? 'Сменить на самовывоз' : 'Сменить на доставку',
    mode == 'PICKUP' ? 'Өзі алып кетуге ауысу' : 'Жеткізуге ауысу',
  );

  /// «сб 28 ноября» по местной дате «ГГГГ-ММ-ДД»
  static String shortDate(String ymd) {
    final p = ymd.split('-').map(int.tryParse).toList();
    if (p.length != 3 || p.contains(null)) return ymd;
    final d = DateTime.utc(p[0]!, p[1]!, p[2]!);
    const ruDays = ['пн', 'вт', 'ср', 'чт', 'пт', 'сб', 'вс'];
    const kkDays = ['дс', 'сс', 'ср', 'бс', 'жм', 'сб', 'жс'];
    const ruMonths = [
      'января',
      'февраля',
      'марта',
      'апреля',
      'мая',
      'июня',
      'июля',
      'августа',
      'сентября',
      'октября',
      'ноября',
      'декабря',
    ];
    const kkMonths = [
      'қаңтар',
      'ақпан',
      'наурыз',
      'сәуір',
      'мамыр',
      'маусым',
      'шілде',
      'тамыз',
      'қыркүйек',
      'қазан',
      'қараша',
      'желтоқсан',
    ];
    return t(
      '${ruDays[d.weekday - 1]} ${d.day} ${ruMonths[d.month - 1]}',
      '${kkDays[d.weekday - 1]} ${d.day} ${kkMonths[d.month - 1]}',
    );
  }

  // ── Оформление ──
  static String get checkoutTitle => t('Оформление', 'Рәсімдеу');
  static String get whereToBring => t('Куда привезти', 'Қайда әкелеміз');
  static String get newAddress => t('+ Новый адрес', '+ Жаңа мекенжай');
  static String get whereToPickUp => t('Откуда забрать', 'Қайдан аласыз');
  static String get name => t('Имя', 'Аты');
  static String get enterName => t('Укажите имя', 'Атыңызды жазыңыз');
  static String get phone => t('Телефон', 'Телефон');
  static String get time => t('Время', 'Уақыт');
  static String get asap => t('Ближайшее', 'Ең жақын');
  static String get payment => t('Оплата', 'Төлем');
  static String get cash => t('Наличными', 'Қолма-қол');
  static String get cardToCourier => t('Картой курьеру', 'Курьерге картамен');
  static String get cardOnSite => t('Картой на месте', 'Орнында картамен');
  static String get online => t('Онлайн', 'Онлайн');
  static String get kaspiOnline => t('Kaspi.kz онлайн', 'Kaspi.kz онлайн');
  static String prepayOnly(String sum) => t(
    'Заказ от $sum оплачивается заранее через Kaspi.kz',
    '$sum бастап тапсырыс Kaspi.kz арқылы алдын ала төленеді',
  );
  /// Особая зона доставки: цена всегда одна, и платят заранее
  static String zoneTerms(String name, String fee, {required bool prepay}) => t(
    '$name: доставка $fee при любой сумме заказа'
        '${prepay ? '. Оплата только заранее через Kaspi.kz' : ''}',
    '$name: кез келген сомаға жеткізу $fee'
        '${prepay ? '. Төлем тек алдын ала Kaspi.kz арқылы' : ''}',
  );
  static String get totalChanged => t(
    'Сумма заказа изменилась. Проверьте её и нажмите ещё раз',
    'Тапсырыс сомасы өзгерді. Тексеріп, қайта басыңыз',
  );
  static String get orderUnpaid => t('Не оплачен', 'Төленбеді');
  static String get orderUnpaidHint => t(
    'Заказ не отправлен на кухню, пока нет оплаты. Оплатите в Kaspi.kz или отмените — списанные баллы вернутся.',
    'Төлем болмайынша тапсырыс асханаға жіберілмейді. Kaspi.kz арқылы төлеңіз немесе бас тартыңыз — жұмсалған ұпайлар қайтарылады.',
  );
  static String get payOrder =>
      t('Оплатить в Kaspi.kz', 'Kaspi.kz арқылы төлеу');
  static String get kaspiPaymentTitle => t('Оплата заказа', 'Тапсырысты төлеу');
  static String get kaspiOpen => t('Открыть Kaspi.kz', 'Kaspi.kz ашу');
  static String get kaspiOpening => t('Открываем Kaspi.kz', 'Kaspi.kz ашылуда');
  static String get kaspiPayHint => t(
    'Нажмите кнопку ниже — откроется Kaspi.kz для подтверждения.',
    'Төмендегі батырманы басыңыз — растау үшін Kaspi.kz ашылады.',
  );
  static String get kaspiScanTitle =>
      t('Отсканируйте QR в Kaspi.kz', 'QR-ды Kaspi.kz арқылы сканерлеңіз');
  static String get kaspiScanHint => t(
    'Откройте Kaspi.kz на телефоне, нажмите «Kaspi QR» и наведите камеру на код. Статус обновится сам.',
    'Телефонда Kaspi.kz ашып, «Kaspi QR» батырмасын басыңыз да, камераны кодқа бағыттаңыз. Күй өзі жаңарады.',
  );
  static String get kaspiWaiting =>
      t('Подтвердите оплату в Kaspi.kz', 'Kaspi.kz ішінде төлемді растаңыз');
  static String get kaspiWaitingHint => t(
    'Вернитесь сюда после подтверждения — статус обновится автоматически.',
    'Растағаннан кейін осында оралыңыз — күй автоматты түрде жаңарады.',
  );
  static String get kaspiSuccess => t('Оплата прошла', 'Төлем сәтті өтті');
  static String get kaspiSuccessHint => t(
    'Теперь можно проверить заказ. До отправки на кухню у вас останется минута на отмену.',
    'Енді тапсырысты тексеруге болады. Асханаға жіберілгенге дейін бас тартуға бір минут қалады.',
  );
  static String get kaspiFailed => t('Оплата не прошла', 'Төлем өтпеді');
  static String get kaspiFailedHint => t(
    'Деньги не списаны. Можно создать новую ссылку и попробовать ещё раз.',
    'Ақша алынбады. Жаңа сілтеме жасап, тағы қайталап көруге болады.',
  );
  static String get kaspiOfficialAssetsMissing => t(
    'Ждём официальную кнопку Kaspi.kz. Онлайн-оплата останется скрытой до согласования дизайна.',
    'Kaspi.kz ресми түймесін күтіп отырмыз. Дизайн келісілгенге дейін онлайн төлем жасырын болады.',
  );
  static String get openOrder => t('Перейти к заказу', 'Тапсырысқа өту');
  static String openOrderIn(int seconds) =>
      t('Перейти к заказу · $seconds', 'Тапсырысқа өту · $seconds');
  static String get prepareChangeFrom =>
      t('Подготовить сдачу с', 'Қайырымды дайындау');
  static String get bigBillHint => t(
    'Сумма заказа больше обычных купюр — скажите курьеру, с чего готовить сдачу',
    'Тапсырыс сомасы кәдімгі купюралардан үлкен — курьерге қайырымды неден дайындау керегін айтыңыз',
  );
  static String get bigBillHintPickup => t(
    'Сумма заказа больше обычных купюр — скажите кассиру, с чего готовить сдачу',
    'Тапсырыс сомасы кәдімгі купюралардан үлкен — кассирге қайырымды неден дайындау керегін айтыңыз',
  );
  static String get commentToCourier =>
      t('Комментарий курьеру', 'Курьерге түсініктеме');
  static String get orderComment =>
      t('Комментарий к заказу', 'Тапсырысқа түсініктеме');
  static String get placeOrder => t('Заказать', 'Тапсырыс беру');
  static String entrance(String value) =>
      t('подъезд $value', '$value кіреберіс');
  static String floor(String value) => t('этаж $value', '$value қабат');
  static String get flatLabel => t('Квартира', 'Пәтер');
  static String get entranceLabel => t('Подъезд', 'Кіреберіс');
  static String get floorLabel => t('Этаж', 'Қабат');
  static String get byTappingYouAgree =>
      t('Нажимая кнопку, вы соглашаетесь с ', 'Түймені басу арқылы сіз ');
  static String get publicOffer => t('Публичная оферта', 'Жария оферта');
  static String get offerLink => t('офертой', 'офертамен');
  static String get and => t(' и ', ' және ');
  static String get privacyPolicy =>
      t('Политика конфиденциальности', 'Құпиялылық саясаты');
  static String get privacyLink =>
      t('политикой обработки данных', 'деректерді өңдеу саясатымен келісесіз');

  /// Адрес точки самовывоза. Пока зашит: точка одна, и настройка ради
  /// одной строки была бы дороже строки.
  static String get pickupPointShort =>
      t('Ауэзова 47б, MaxiMall', 'Әуезов 47б, MaxiMall');
  static String get pickupPointFull => t(
    'Ауэзова 47б, ТРЦ «MaxiMall», 3 этаж',
    'Әуезов 47б, «MaxiMall» СОО, 3-қабат',
  );

  // ── Экран заказа ──
  static String get statusReadyDelivery => t('Заказ готов', 'Тапсырыс дайын');
  static String get statusReadyPickup => t('Готов к выдаче', 'Беруге дайын');
  static String get readyDeliveryHint => t(
    'Статус обновится, когда курьер поедет к вам.',
    'Курьер сізге жолға шыққанда, тапсырыс күйі жаңартылады.',
  );
  static String get onWayDeliveryHint => t(
    'Курьер забрал ваш заказ и едет к вам.',
    'Курьер тапсырысыңызды алып, сізге келе жатыр.',
  );
  static String get statusCancelledOrder =>
      t('Заказ отменён', 'Тапсырыс тоқтатылды');
  static String get passedToCashier => t(
    'Передали кассиру — скоро ответим',
    'Кассирге жеткіздік — жақында жауап береміз',
  );
  static String orderNo(int number) =>
      t('Заказ № $number', '№ $number тапсырыс');
  static String get onePositionMissing =>
      t('Одной позиции не оказалось', 'Бір позиция табылмады');
  static String get canStillCancel =>
      t('Ещё можно отменить', 'Әлі болдырмауға болады');
  static String cancelWindowLeft(int seconds) => t(
    'Отменить без последствий можно ещё $seconds с — заведение о заказе пока не знает.',
    'Салдарсыз болдырмауға тағы $seconds с бар — мекеме тапсырыс туралы әлі білмейді.',
  );
  static String get cancelling => t('Отменяем…', 'Тоқтатудамыз…');
  static String get cancelOrder => t('Отменить заказ', 'Тапсырысты тоқтату');
  static String get deliveredLower => t('доставлен', 'жеткізілді');
  static String get inProgressLower => t('в работе', 'орындалуда');
  static String get acceptedPickupHint => t(
    'Заказ приняли и готовят. Мы позвоним, когда его можно будет забрать.',
    'Тапсырыс қабылданды, дайындалып жатыр. Дайын болғанда қоңырау шаламыз.',
  );
  static String get acceptedDeliveryHint => t(
    'Заказ приняли и готовят. Как только он будет готов, курьер привезёт его и занесёт до двери.',
    'Тапсырыс қабылданды, дайындалып жатыр. Дайын болған соң курьер есікке дейін жеткізеді.',
  );
  static String get outOfStockLower => t('нет в наличии', 'қоймада жоқ');
  static String get giftLower => t('подарок', 'сыйлық');
  static String get cancelUnavailableCourier => t(
    'Отмена недоступна — заказ уже у курьера',
    'Болдырмау мүмкін емес — тапсырыс курьерде',
  );
  static String get positionsMissing =>
      t('Позиции нет в наличии', 'Позиция қоймада жоқ');
  static String missingList(String names) => t('Нет: $names', 'Жоқ: $names');
  static String get shortageQuestion => t(
    'Остальное уже готовится. Везём без этой позиции — или отменяем заказ целиком?',
    'Қалғаны дайындалып жатыр. Осы позициясыз әкелейік пе — әлде тапсырысты толық тоқтатайық па?',
  );
  static String get shortageTimeUp => t(
    'Время вышло — сейчас оформим доставку остального',
    'Уақыт бітті — қалғанын жеткізуге рәсімдейміз',
  );
  static String shortageCountdown(int minutes, String seconds) => t(
    'Если не ответите за $minutes:$seconds, привезём остальное',
    '$minutes:$seconds ішінде жауап бермесеңіз, қалғанын әкелеміз',
  );
  static String get oneSecond => t('Секунду…', 'Бір секунд…');
  static String get bringWithoutIt => t('Везите без неё', 'Онсыз әкеліңіз');
  static String get cancelWholeOrder =>
      t('Отменить заказ целиком', 'Тапсырысты толық тоқтату');
  static String positionsShort(int count, String type) =>
      t('$count поз. · $type', '$count поз. · $type');
  static String get weGotYourMessages =>
      t('Мы получили ваши сообщения', 'Хабарламаларыңызды алдық');
  static String writeAgainIn(String left) =>
      t('Написать снова можно через $left', 'Қайта жазуға $left кейін болады');
  static String get writeMore => t('Написать ещё', 'Тағы жазу');
  static String get writeToUs => t('Написать нам', 'Бізге жазу');
  static String get cashierSeesThem =>
      t('Кассир их видит и разбирается', 'Кассир оларды көріп, реттеп жатыр');
  static String sentOf(int sent, int limit) =>
      t('Отправлено $sent из $limit', '$limit-тен $sent жіберілді');
  static String secondsShort(int seconds) => t('$seconds с', '$seconds с');

  // ── Написать нам: темы ──
  static String get topicWhere => t('Где мой заказ?', 'Тапсырысым қайда?');
  static String whereNotYet(String time) => t(
    'Заказ в работе — обычно он у вас до $time. Если к этому времени заказа нет, напишите здесь, и кассир ответит.',
    'Тапсырыс дайындалуда — әдетте ол $time дейін сізде болады. Осы уақытқа дейін болмаса, осында жазыңыз, кассир жауап береді.',
  );
  // ─── Обязательное обновление ───────────────────────────────────
  static String get updateTitle =>
      t('Обновите приложение', 'Қосымшаны жаңартыңыз');
  static String get updateBody => t(
    'Вышла новая версия PizzBurg. Эта больше не принимает заказы — обновление займёт минуту, корзина и баллы сохранятся.',
    'PizzBurg-тың жаңа нұсқасы шықты. Бұл нұсқа енді тапсырыс қабылдамайды — жаңарту бір минут алады, себет пен ұпайлар сақталады.',
  );
  static String get updateButton => t('Обновить', 'Жаңарту');
  static String get updateAvailableTitle =>
      t('Вышла новая версия', 'Жаңа нұсқа шықты');
  static String get updateAvailableBody => t(
    'Обновите PizzBurg — в новой версии удобнее оформлять заказ. Заказывать можно и в этой версии.',
    'PizzBurg-ті жаңартыңыз — жаңа нұсқада тапсырыс беру ыңғайлырақ. Бұл нұсқада да тапсырыс бере аласыз.',
  );
  static String get later => t('Позже', 'Кейінірек');

  // ─── Доставка недоступна: почему ───────────────────────────────
  static String deliveryFrom(String sum) => t('от $sum', '$sum бастап');
  static String get deliveryOff => t('недоступна', 'қолжетімсіз');
  static String deliveryMinHint(String min, String left) => t(
    'Доставка — от $min. Добавьте ещё на $left или заберите заказ сами.',
    'Жеткізу — $min бастап. Тағы $left қосыңыз немесе тапсырысты өзіңіз алып кетіңіз.',
  );
  static String deliveryMinShort(String min, String left) => t(
    'Доставка от $min — добавьте ещё на $left',
    'Жеткізу $min бастап — тағы $left қосыңыз',
  );
  static String get deliveryClosedHint => t(
    'Доставка сейчас недоступна — только самовывоз.',
    'Жеткізу қазір қолжетімсіз — тек өзі алып кету.',
  );

  // ─── Почему заказ отменён ──────────────────────────────────────
  static String cancelledUnpaid(int minutes) => t(
    'Оплата в Kaspi не пришла за $minutes минут, поэтому заказ отменили. Деньги не списаны.',
    'Kaspi арқылы төлем $minutes минут ішінде түспеді, сондықтан тапсырыс тоқтатылды. Ақша алынған жоқ.',
  );
  static String get cancelledByYou =>
      t('Вы отменили заказ.', 'Тапсырысты өзіңіз тоқтаттыңыз.');
  static String cancelledByCafe(String reason) => reason.isEmpty
      ? t('Заказ отменило заведение.', 'Тапсырысты мекеме тоқтатты.')
      : t(
          'Заказ отменило заведение: $reason.',
          'Тапсырысты мекеме тоқтатты: $reason.',
        );
  static String get cancelledNotAccepted => t(
    'Заказ не приняли вовремя, поэтому его отменили.',
    'Тапсырыс уақытында қабылданбады, сондықтан тоқтатылды.',
  );
  static String moneyReturned(String sum) =>
      t('$sum вернули на Kaspi.kz.', '$sum Kaspi.kz-ке қайтарылды.');
  static String get moneyPartlyReturned => t(
    'Часть денег вернули на Kaspi.kz.',
    'Ақшаның бір бөлігі Kaspi.kz-ке қайтарылды.',
  );
  static String get moneyReturning => t(
    'Возврат оформлен — деньги придут на Kaspi.kz.',
    'Қайтару рәсімделді — ақша Kaspi.kz-ке түседі.',
  );
  static String get pointsReturned =>
      t('Списанные баллы вернулись.', 'Жұмсалған ұпайлар қайтарылды.');

  static String get ourMessages => t('Переписка', 'Хат алмасу');
  static String get waitingReply =>
      t('Кассир скоро ответит', 'Кассир жақында жауап береді');
  static String get cafeReply => t('Ответ заведения', 'Мекеменің жауабы');
  static String get topicAddress => t('Поменять адрес', 'Мекенжайды өзгерту');
  static String get topicMissing =>
      t('Забыли позицию', 'Позицияны ұмытыпсыздар');
  static String get topicOther => t('Другое', 'Басқа');
  static String get whatHappened => t('Что случилось?', 'Не болды?');
  static String get willPassWithOrderNumber => t(
    'Передадим кассиру вместе с номером заказа',
    'Тапсырыс нөмірімен бірге кассирге жеткіземіз',
  );
  static String get tellWhatIsWrong =>
      t('Расскажите, что не так', 'Не дұрыс емес екенін айтыңыз');
  static String get fewWordsIfNeeded =>
      t('Пара слов, если нужно', 'Қажет болса, бірер сөз');
  static String get whyCancelling =>
      t('Почему отменяете?', 'Неге тоқтатып жатырсыз?');
  static String get keepOrder => t('Оставить заказ', 'Тапсырысты қалдыру');

  // ── Профиль ──
  static String get signInByPhone =>
      t('Войдите по телефону', 'Телефон арқылы кіріңіз');
  static String get signInByPhoneAction =>
      t('Войти по телефону', 'Телефон арқылы кіру');
  static String get afterSignInHint => t(
    'Баллы, история заказов и сохранённые адреса — после входа',
    'Ұпайлар, тапсырыс тарихы және сақталған мекенжайлар — кіргеннен кейін',
  );
  static String get promosAndNews =>
      t('Акции и новости', 'Акциялар мен жаңалықтар');
  static String get profile => t('Профиль', 'Профиль');
  static String toNextLevel(String sum, int pct) => t(
    'Ещё $sum заказов — и кэшбэк станет $pct%',
    'Тағы $sum тапсырыс — кэшбэк $pct% болады',
  );
  static String get pointsHistory => t('История баллов', 'Ұпай тарихы');
  static String get noOperationsYet =>
      t('Операций ещё не было', 'Әзірге операция болған жоқ');
  static String get signOut => t('Выйти', 'Шығу');
  static String get pointEqualsTenge => t(
    '1 балл = 1 ₸, оплатите до 30% заказа',
    '1 ұпай = 1 ₸, тапсырыстың 30%-ына дейін төлеңіз',
  );
  static String cashbackPercent(int pct) => t('Кэшбэк $pct%', 'Кэшбэк $pct%');
  static String levelOf(int level, int total) =>
      t('Уровень $level из $total', '$total деңгейдің $level-сі');
  static String levelNamed(String name, int level, int total) =>
      t('$name · $level из $total', '$name · $total-тен $level');
  static String get earned => t('Начислено', 'Есептелді');
  static String get spent => t('Списано', 'Жұмсалды');
  static String get requisites => t('Реквизиты', 'Деректемелер');
  static String get osmCredit => t(
    'Адреса города — данные © участников OpenStreetMap, ODbL',
    'Қала мекенжайлары — © OpenStreetMap қатысушыларының деректері, ODbL',
  );
  static String get appSettings =>
      t('Настройки приложения', 'Қосымша баптаулары');
  static String get appearance => t('Оформление', 'Безендіру');

  // ── Настройки ──
  static String get settings => t('Настройки', 'Баптаулар');
  static String get vibration => t('Вибрация', 'Дірілдеу');
  static String get vibrationHint => t(
    'Отклик при выборе и подтверждении',
    'Таңдау мен растау кезіндегі жауап',
  );
  static String get pushQuietTitle =>
      t('Уведомления приходят тихо', 'Хабарламалар үнсіз келеді');
  static String get pushQuietHint => t(
    'Без баннера и звука. Включить их: Настройки телефона → PizzBurg',
    'Баннерсіз және дыбыссыз. Қосу: телефон баптаулары → PizzBurg',
  );
  static String get pushOnTitle =>
      t('Уведомления включены', 'Хабарламалар қосулы');
  static String get pushOrderHint => t(
    'Сообщим, когда заказ будет готов',
    'Тапсырыс дайын болғанда хабарлаймыз',
  );
  static String get pushOffTitle =>
      t('Уведомления выключены', 'Хабарламалар өшірулі');
  static String get pushOffHint => t(
    'Включить можно в Настройках телефона → PizzBurg → Уведомления',
    'Қосу: телефон баптаулары → PizzBurg → Хабарламалар',
  );
  static String get asking => t('Спрашиваем…', 'Сұрап жатырмыз…');
  static String get justASecond => t('Секунду', 'Бір секунд');
  static String get orderNotifications =>
      t('Уведомления о заказе', 'Тапсырыс туралы хабарламалар');
  static String get turnOn => t('Включить', 'Қосу');

  // ─── Пояснение перед запросом уведомлений ────────────────────────
  static String get pushIntroTitle =>
      t('Включите уведомления', 'Хабарламаларды қосыңыз');
  static String get pushIntroLead => t(
    'Без них вы не узнаете, что происходит с заказом, пока сами не откроете приложение.',
    'Оларсыз тапсырыспен не болып жатқанын қосымшаны ашпайынша білмейсіз.',
  );
  static String get pushIntroStatus => t(
    'Статус заказа — приняли, готовим, курьер в пути',
    'Тапсырыс күйі — қабылданды, дайындалуда, курьер жолда',
  );
  static String get pushIntroReplies => t(
    'Ответы заведения на ваши сообщения',
    'Мекеменің сіздің хабарламаларыңызға жауабы',
  );
  static String get pushIntroMoney => t(
    'Оплата и возврат денег на Kaspi',
    'Kaspi арқылы төлем және ақшаны қайтару',
  );
  static String get pushIntroNoSpam => t(
    'Рекламу присылаем редко и только по делу.',
    'Жарнаманы сирек және тек қажет болғанда жібереміз.',
  );
  static String get notNow => t('Не сейчас', 'Қазір емес');
  static String get pushOffOrderTitle =>
      t('Уведомления выключены', 'Хабарламалар өшірулі');
  static String get pushOffOrderHint => t(
    'Вы не узнаете, когда заказ будет готов и что ответило заведение.',
    'Тапсырыс қашан дайын болатынын және мекеме не жауап бергенін білмейсіз.',
  );
  static String get openSettings =>
      t('Включить в настройках', 'Баптаулардан қосу');

  // ── Адрес ──
  static String get pickStreetFromHints => t(
    'Выберите улицу и дом из подсказок',
    'Көше мен үйді ұсыныстардан таңдаңыз',
  );
  static String get newAddressTitle => t('Новый адрес', 'Жаңа мекенжай');
  static String get saving => t('Сохраняем…', 'Сақталуда…');
  static String get saveAddress => t('Сохранить адрес', 'Мекенжайды сақтау');
  static String get street => t('Улица', 'Көше');
  static String get house => t('Дом', 'Үй');
  static String get savedOperatorWillCheck => t(
    'Записали. Оператор проверит адрес перед доставкой',
    'Жазып алдық. Оператор жеткізу алдында мекенжайды тексереді',
  );
  static String get operatorWillCheck => t(
    'Оператор проверит адрес перед доставкой',
    'Оператор жеткізу алдында мекенжайды тексереді',
  );
  static String get streetInDirectory =>
      t('Улица есть в справочнике города', 'Көше қала анықтамалығында бар');
  static String get addressInDirectory =>
      t('Адрес есть в справочнике города', 'Мекенжай қала анықтамалығында бар');
  static String get myAddressNotListed =>
      t('Моего адреса нет в списке', 'Менің мекенжайым тізімде жоқ');
  static String get detectAddress =>
      t('Определить автоматически', 'Автоматты түрде анықтау');
  static String get detectingAddress =>
      t('Ищем ваш дом…', 'Үйіңізді іздеп жатырмыз…');
  static String get detectNoHouse => t(
    'Рядом не нашли дом из справочника — введите адрес',
    'Жақын маңнан анықтамалықтағы үй табылмады — мекенжайды енгізіңіз',
  );
  static String get detectDenied => t(
    'Нет доступа к геолокации — разрешите её в настройках или введите адрес',
    'Геолокацияға рұқсат жоқ — баптауларда рұқсат беріңіз немесе мекенжайды енгізіңіз',
  );
  static String get detectOff => t(
    'Геолокация выключена — включите её или введите адрес',
    'Геолокация өшірулі — қосыңыз немесе мекенжайды енгізіңіз',
  );
  static String get detectFailed => t(
    'Не получилось определить — введите адрес',
    'Анықтау мүмкін болмады — мекенжайды енгізіңіз',
  );
  static String get detectCheckHouse => t(
    'Проверьте дом. Не тот? Выберите рядом:',
    'Үйді тексеріңіз. Басқа ма? Жақыннан таңдаңыз:',
  );

  // ── Документы ──
  static String get document => t('Документ', 'Құжат');
  static String edition(int version) =>
      t('Редакция $version', '$version редакциясы');
  static String get termsTitle =>
      t('Условия использования', 'Пайдалану шарттары');
  static String get acceptDocsHint => t(
    'Чтобы пользоваться приложением и оформлять заказы, примите документы:',
    'Қосымшаны пайдалану және тапсырыс беру үшін құжаттарды қабылдаңыз:',
  );
  static String get iAcceptTerms =>
      t('Я прочитал и принимаю условия', 'Оқыдым және шарттарды қабылдаймын');
  static String get acceptAndContinue =>
      t('Принять и продолжить', 'Қабылдап, жалғастыру');

  static String httpError(int code) => t('Ошибка $code', '$code қатесі');

  // ── Названия тем ──
  static String themeName(String id) => switch (id) {
    'ember' => t('Оранжевая', 'Қызғылт сары'),
    'olive' => t('Оливковая', 'Зәйтүн'),
    'night' => t('Тёмная', 'Қараңғы'),
    _ => t('Базовая', 'Негізгі'),
  };
  static String themeHint(String id) => switch (id) {
    'ember' => t('Оранжевый, как на вывеске', 'Маңдайшадағыдай қызғылт сары'),
    'olive' => t('Приглушённая, без ярких пятен', 'Басыңқы, ашық дақсыз'),
    'night' => t('Для вечера и тёмного экрана', 'Кешке және қараңғы экранға'),
    _ => t('Чернила, кобальт, лайм', 'Сия, кобальт, лайм'),
  };

  // ── Метки товара ──
  static String get badgeHit => t('Хит', 'Хит');
  static String get badgeSpicy => t('Острое', 'Ащы');
  static String get badgeNew => t('Новинка', 'Жаңалық');

  // ── Проверка полей ──
  static String get nameTooShort => t('Имя слишком короткое', 'Аты тым қысқа');
  static String get lettersOnly => t(
    'Только буквы, пробел, дефис или апостроф',
    'Тек әріптер, бос орын, дефис немесе апостроф',
  );
  static String get specifyStreet => t('Укажите улицу', 'Көшені көрсетіңіз');
  /// Адрес набран, но не выбран из подсказок (Дом, 20.12.2026)
  static String get pickAddressFromList => t(
    'Выберите адрес из списка под полем',
    'Өріс астындағы тізімнен мекенжайды таңдаңыз',
  );
  static String get checkStreetName =>
      t('Проверьте название улицы', 'Көше атауын тексеріңіз');
  static String get specifyHouse => t('Укажите дом', 'Үйді көрсетіңіз');
  static String get houseExample =>
      t('Например: 47Б или 12/1', 'Мысалы: 47Б немесе 12/1');
  static String get flatExample =>
      t('Например: 69 или 6А', 'Мысалы: 69 немесе 6А');
  static String get numberOnly => t('Только номер', 'Тек нөмір');
  static String get floorExample =>
      t('Например: 9 или -1', 'Мысалы: 9 немесе -1');
  static String get max300Chars =>
      t('Не больше 300 символов', '300 таңбадан аспауы керек');

  // ── Удаление аккаунта ──
  static String get deleteAccount => t('Удалить аккаунт', 'Аккаунтты жою');
  static String get deleteAccountTitle =>
      t('Удалить аккаунт?', 'Аккаунтты жоямыз ба?');
  static String get deleteAccountWhatGoes => t(
    'Пропадут баллы, сохранённые адреса, избранное и вход по этому номеру. Восстановить нельзя.',
    'Ұпайлар, сақталған мекенжайлар, таңдаулылар және осы нөмірмен кіру жойылады. Қалпына келтіру мүмкін емес.',
  );
  static String get deleteAccountWhatStays => t(
    'Заказы останутся у заведения без вашего адреса — они нужны для отчётности.',
    'Тапсырыстар мекенжайсыз мекемеде қалады — олар есеп үшін қажет.',
  );
  static String get deleteAccountConfirm => t('Да, удалить', 'Иә, жою');
  static String get deleting => t('Удаляем…', 'Жойылуда…');
  static String get accountDeleted => t('Аккаунт удалён', 'Аккаунт жойылды');

  // ── Сайт зовёт в приложение ──
  // Казахский текст этого блока — черновик, проверить носителю языка
  static String _n(int n) => formatTenge(n, withCurrency: false);
  static String get promoTitle => t(
    'Заказывайте в приложении PizzBurg',
    'PizzBurg қосымшасында тапсырыс беріңіз',
  );
  static String promoTitleGift(int n) => t(
    '${_n(n)} баллов за вход в приложение',
    'Қосымшаға кіргені үшін ${_n(n)} балл',
  );
  static String get promoLead => t(
    'Заказать можно и на сайте, а в приложении мы всегда на связи с вами.',
    'Сайтта да тапсырыс беруге болады, ал қосымшада біз сізбен әрдайым байланыстамыз.',
  );
  static String promoWelcome(int n) =>
      t('${_n(n)} баллов за вход', 'Кіргені үшін ${_n(n)} балл');
  static String? promoGiftDates(String? until, String? spendUntil) {
    if (until != null && spendUntil != null) {
      return t(
        'Получите до $until, потратьте до $spendUntil',
        '$until дейін алыңыз, $spendUntil дейін жұмсаңыз',
      );
    }
    if (until != null) return t('Акция до $until', 'Акция $until дейін');
    return null;
  }

  static String get promoStatus =>
      t('Статус заказа — уведомлением', 'Тапсырыс күйі — хабарламамен');
  static String get promoChat => t(
    'Ответы на сообщения — сразу на телефон',
    'Хабарламаларға жауап — бірден телефонға',
  );
  static String get promoOffers =>
      t('Акции и новинки — первыми', 'Акциялар мен жаңалықтар — бірінші болып');
  static String get promoScan => t(
    'Наведите камеру телефона на QR — откроется App Store или Google Play. Войдите по своему номеру.',
    'Телефон камерасын QR-ға бағыттаңыз — App Store немесе Google Play ашылады. Өз нөміріңізбен кіріңіз.',
  );
  static String get promoDownload =>
      t('Скачать приложение', 'Қосымшаны жүктеу');
  static String get promoStay => t('Остаться на сайте', 'Сайтта қалу');
  static String promoBarGift(int n) => promoTitleGift(n);
  static String get promoBar => t(
    'Уведомления о заказе — в приложении',
    'Тапсырыс туралы хабарламалар — қосымшада',
  );
  static String get promoBarAction => t('Скачать', 'Жүктеу');
  static String promoQrTitleGift(int n) => promoTitleGift(n);
  static String get promoQrTitle =>
      t('Приложение PizzBurg', 'PizzBurg қосымшасы');
  static String get promoQrHint => t(
    'Статус заказа и ответы — уведомлением. Наведите камеру на QR.',
    'Тапсырыс күйі мен жауаптар — хабарламамен. Камераны QR-ға бағыттаңыз.',
  );
  static String promoProfileGift(int n) => t(
    '${_n(n)} баллов ждут вас в приложении',
    '${_n(n)} балл сізді қосымшада күтіп тұр',
  );
}
