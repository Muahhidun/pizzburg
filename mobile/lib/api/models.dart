// Модели данных приложения. Зеркалят ответы нашего API.

import '../i18n/lang.dart';
import '../i18n/strings.dart';

class MenuResponse {
  final String tenantName;
  final List<MenuCategory> categories;

  MenuResponse({required this.tenantName, required this.categories});

  factory MenuResponse.fromJson(Map<String, dynamic> json) => MenuResponse(
    tenantName: json['tenant']?['name'] ?? '',
    categories: (json['categories'] as List)
        .map((c) => MenuCategory.fromJson(c))
        .toList(),
  );
}

class MenuCategory {
  final String id;
  final String nameRu;
  final String? nameKk;
  final List<Product> products;

  /// Имя на языке приложения. Меню приходит сразу на двух языках, чтобы
  /// переключение было мгновенным и работало по кэшу, без сети.
  String get name => L.pick(nameRu, nameKk);

  MenuCategory({
    required this.id,
    required this.nameRu,
    this.nameKk,
    required this.products,
  });

  factory MenuCategory.fromJson(Map<String, dynamic> json) => MenuCategory(
    id: json['id'],
    nameRu: json['name'],
    nameKk: json['nameKk'],
    products: (json['products'] as List)
        .map((p) => Product.fromJson(p))
        .toList(),
  );
}

class Product {
  final String id;
  final String nameRu;
  final String? nameKk;
  final String descriptionRu;
  final String? descriptionKk;
  final String? photoUrl;
  final String weightLabelRu;
  final String? weightLabelKk;

  String get name => L.pick(nameRu, nameKk);
  String get description => L.pick(descriptionRu, descriptionKk);
  String get weightLabel => L.pick(weightLabelRu, weightLabelKk);
  final bool isHit;
  final bool isSpicy;
  final bool isNew;
  final int price;
  final List<ModifierGroup> modifierGroups;

  /// Позиция временно снята с продажи (DECISIONS §12.3).
  ///
  /// Из каталога она при этом не исчезает: исчезновение постоянный клиент
  /// читает как «блюда больше нет в меню». Показываем её приглушённой с
  /// подписью и не даём положить в корзину.
  final bool isAvailable;

  Product({
    required this.id,
    required this.nameRu,
    this.nameKk,
    required this.descriptionRu,
    this.descriptionKk,
    this.photoUrl,
    this.weightLabelRu = '',
    this.weightLabelKk,
    this.isHit = false,
    this.isSpicy = false,
    this.isNew = false,
    required this.price,
    required this.modifierGroups,
    this.isAvailable = true,
  });

  factory Product.fromJson(Map<String, dynamic> json) => Product(
    id: json['id'],
    nameRu: json['name'],
    nameKk: json['nameKk'],
    descriptionRu: json['description'] ?? '',
    descriptionKk: json['descriptionKk'],
    photoUrl: json['photoUrl'],
    weightLabelRu: json['weightLabel'] ?? '',
    weightLabelKk: json['weightLabelKk'],
    isHit: json['isHit'] ?? false,
    isSpicy: json['isSpicy'] ?? false,
    isNew: json['isNew'] ?? false,
    price: json['price'],
    modifierGroups: ((json['modifierGroups'] ?? []) as List)
        .map((g) => ModifierGroup.fromJson(g))
        .toList(),
    // Старые сборки поля не знают: без него позиция считается доступной,
    // и сервер всё равно не даст оформить заказ
    isAvailable: json['isAvailable'] ?? true,
  );

  bool get hasChoices => modifierGroups.isNotEmpty;
}

/// Набор модификаторов из тех.карты Poster («Напиток к сету», «Фри»)
class ModifierGroup {
  final String id;
  final String name;
  final int min;
  final int max;
  final List<ModifierOption> options;

  ModifierGroup({
    required this.id,
    required this.name,
    required this.min,
    required this.max,
    required this.options,
  });

  factory ModifierGroup.fromJson(Map<String, dynamic> json) => ModifierGroup(
    id: json['id'],
    name: json['name'],
    min: json['min'] ?? 0,
    max: json['max'] ?? 1,
    options: (json['options'] as List)
        .map((o) => ModifierOption.fromJson(o))
        .toList(),
  );
}

class ModifierOption {
  final String id;
  final String name;
  final int price;

  ModifierOption({required this.id, required this.name, required this.price});

  factory ModifierOption.fromJson(Map<String, dynamic> json) => ModifierOption(
    id: json['id'],
    name: json['name'],
    price: json['price'] ?? 0,
  );
}

/// Ответ /cart/preview — суммы и подарки по акциям
/// Что стало с введённым промокодом. Причину отказа считает сервер.
class PromoCodeStatus {
  final bool applied;
  final String? reason;
  final int? minSum;
  const PromoCodeStatus({required this.applied, this.reason, this.minSum});

  factory PromoCodeStatus.fromJson(Map<String, dynamic> json) =>
      PromoCodeStatus(
        applied: json['applied'] == true,
        reason: json['reason']?.toString(),
        minSum: (json['minSum'] as num?)?.toInt(),
      );
}

class CartPreview {
  final int subtotal;

  /// Стоимость подарков: сумму к оплате не меняет
  final int promoDiscount;

  /// Скидка деньгами: на неё клиент платит меньше
  final int moneyDiscount;

  /// null — код не вводили
  final PromoCodeStatus? promoCode;
  final List<CartGift> gifts;
  final List<String> appliedPromotions;

  /// От каких акций клиент отказался ради баллов (Дом, 29.11.2026)
  final List<String> skippedPromotions;
  final int deliveryFee;

  /// Особая зона адреса; null — обычный город или адрес ещё не передан
  final DeliveryZone? zone;
  final int minOrder;
  final int? freeFrom;
  final bool deliveryAvailable;
  final int cashbackPct;
  final bool earnWhenPointsSpent;
  final bool allowPointsWithPromotions;
  final bool earnOnPromotionalOrders;

  /// Можно ли списать баллы в этой корзине — решает сервер.
  ///
  /// Раньше приложение выводило это само по стоимости подарков, и
  /// условие разъехалось с серверным: сервер отказывает при любой
  /// сработавшей акции. Человек выставлял ползунок и получал отказ через
  /// два экрана, на оформлении.
  final bool pointsAllowed;

  /// Сколько ₸ этой корзины можно закрыть баллами — правило заведения.
  /// Пересекается с балансом уже на клиенте: баланс сервер не знает.
  final int maxPointsSpend;
  final Availability availability;

  /// «Добавьте ещё на N ₸ — подарок». Порог считает сервер.
  final NextGift? nextGift;

  /// Что предложить добавить. Подбирает сервер: приложение не знает
  /// правил и не должно решать, уместен ли соус к десерту.
  final List<UpsellOffer> upsell;

  CartPreview({
    required this.subtotal,
    required this.promoDiscount,
    this.moneyDiscount = 0,
    this.promoCode,
    required this.gifts,
    required this.appliedPromotions,
    this.skippedPromotions = const [],
    required this.deliveryFee,
    this.zone,
    required this.minOrder,
    this.freeFrom,
    required this.deliveryAvailable,
    required this.cashbackPct,
    required this.earnWhenPointsSpent,
    required this.allowPointsWithPromotions,
    required this.earnOnPromotionalOrders,
    this.pointsAllowed = true,
    this.maxPointsSpend = 0,
    required this.availability,
    this.nextGift,
    this.upsell = const [],
  });

  factory CartPreview.fromJson(Map<String, dynamic> json) {
    final d = json['delivery'] ?? {};
    return CartPreview(
      subtotal: json['subtotal'] ?? 0,
      promoDiscount: json['promoDiscount'] ?? 0,
      moneyDiscount: (json['moneyDiscount'] as num?)?.toInt() ?? 0,
      promoCode: json['promoCode'] is Map<String, dynamic>
          ? PromoCodeStatus.fromJson(json['promoCode'])
          : null,
      gifts: ((json['gifts'] ?? []) as List)
          .map((g) => CartGift.fromJson(g))
          .toList(),
      appliedPromotions: ((json['appliedPromotions'] ?? []) as List)
          .cast<String>(),
      skippedPromotions: ((json['skippedPromotions'] ?? []) as List)
          .cast<String>(),
      // Старые сборки поля не знают; отсутствие трактуем как «можно»,
      // окончательное слово всё равно за сервером при оформлении
      pointsAllowed: (json['loyalty'] ?? {})['pointsAllowed'] ?? true,
      // Старые сборки поля не знают; 0 трактуем как «ограничения нет»,
      // и клиент упрётся в стоимость товаров, как раньше
      maxPointsSpend: (json['loyalty'] ?? {})['maxPointsSpend'] ?? 0,
      deliveryFee: d['fee'] ?? 0,
      zone: d['zone'] == null ? null : DeliveryZone.fromJson(d['zone']),
      minOrder: d['minOrder'] ?? 0,
      freeFrom: d['freeFrom'],
      deliveryAvailable: d['available'] ?? true,
      cashbackPct: json['loyalty']?['cashbackPct'] ?? 3,
      earnWhenPointsSpent: json['loyalty']?['earnWhenPointsSpent'] == true,
      allowPointsWithPromotions:
          json['loyalty']?['allowPointsWithPromotions'] == true,
      earnOnPromotionalOrders:
          json['loyalty']?['earnOnPromotionalOrders'] == true,
      availability: Availability.fromJson(json['availability']),
      nextGift: json['nextGift'] == null
          ? null
          : NextGift.fromJson(json['nextGift']),
      // Старые сборки сервера поля не знают — тогда блока просто нет
      upsell: ((json['upsell'] ?? []) as List)
          .map((u) => UpsellOffer.fromJson(u))
          .toList(),
    );
  }
}

/// Район со своей ценой доставки (02.01.2027): она не зависит от суммы
/// заказа, а платят, если так решило заведение, только заранее.
class DeliveryZone {
  final String name;
  final int fee;
  final bool prepayOnly;

  /// Почему сейчас туда не везём (Kaspi выключен); null — везём
  final String? unavailable;

  const DeliveryZone({
    required this.name,
    required this.fee,
    required this.prepayOnly,
    this.unavailable,
  });

  factory DeliveryZone.fromJson(Map<String, dynamic> json) => DeliveryZone(
    name: json['name']?.toString() ?? '',
    fee: (json['fee'] as num?)?.toInt() ?? 0,
    prepayOnly: json['prepayOnly'] == true,
    unavailable: json['unavailable']?.toString(),
  );
}

/// Предложение добавить к заказу (DECISIONS §12.20)
class UpsellOffer {
  final String productId;
  final String nameRu;
  final String? nameKk;
  final int price;
  final String? photoUrl;
  final String? weightLabelRu;
  final String? weightLabelKk;

  String get name => L.pick(nameRu, nameKk);
  String? get weightLabel =>
      weightLabelRu == null ? null : L.pick(weightLabelRu!, weightLabelKk);

  const UpsellOffer({
    required this.productId,
    required this.nameRu,
    this.nameKk,
    required this.price,
    this.photoUrl,
    this.weightLabelRu,
    this.weightLabelKk,
  });

  factory UpsellOffer.fromJson(Map<String, dynamic> json) => UpsellOffer(
    productId: json['productId']?.toString() ?? '',
    nameRu: json['name']?.toString() ?? '',
    nameKk: json['nameKk']?.toString(),
    price: (json['price'] as num?)?.toInt() ?? 0,
    photoUrl: json['photoUrl'],
    weightLabelRu: json['weightLabel'],
    weightLabelKk: json['weightLabelKk']?.toString(),
  );

  /// Строка корзины из предложения.
  ///
  /// Каталога на экране корзины нет, а класть в корзину надо. Полей
  /// хватает: сервер предлагает только позиции без выбора — с
  /// модификаторами и комбо в допродажи не попадают, — поэтому пустых
  /// групп здесь достаточно.
  Product toProduct() => Product(
    id: productId,
    nameRu: nameRu,
    nameKk: nameKk,
    descriptionRu: '',
    photoUrl: photoUrl,
    weightLabelRu: weightLabelRu ?? '',
    weightLabelKk: weightLabelKk,
    price: price,
    modifierGroups: const [],
  );
}

/// Ближайшая невыполненная акция на сумму
class NextGift {
  final String giftName;
  final int missing;

  const NextGift({required this.giftName, required this.missing});

  factory NextGift.fromJson(Map<String, dynamic> json) => NextGift(
    giftName: json['giftName']?.toString() ?? '',
    missing: (json['missing'] as num?)?.toInt() ?? 0,
  );
}

/// Режим приёма заказов: что сейчас можно предложить клиенту.
/// Считает сервер — приложение только показывает.
class Availability {
  final String mode; // ALL | PICKUP_ONLY | CLOSED
  final bool isOpenNow;
  final bool deliveryAvailable;
  final bool pickupAvailable;
  final bool asapAvailable;
  final String? message;
  final bool preorderEnabled;
  final List<List<String>> todayHours;
  final bool cashEnabled;
  final bool cardOnDeliveryEnabled;
  final bool kaspiOnlineEnabled;
  final bool askChangeFrom;

  /// С какой суммы заказ только с предоплатой Kaspi, ₸; 0 — без порога
  final int prepayFrom;
  final int cancelWindowMinutes;

  /// Что сказать про наплыв: сервер отдаёт готовую фразу, а не число.
  /// «Плюс сорок минут» звучит как обещание с точностью до минуты,
  /// которого кухня в завале дать не может.
  final String? rushNoticeRu;
  final String? rushNoticeKk;

  /// Предупреждение о задержке на языке приложения.
  String? get rushNotice =>
      rushNoticeRu == null ? null : L.pick(rushNoticeRu!, rushNoticeKk);

  const Availability({
    required this.mode,
    required this.isOpenNow,
    required this.deliveryAvailable,
    required this.pickupAvailable,
    required this.asapAvailable,
    this.message,
    required this.preorderEnabled,
    required this.todayHours,
    required this.cashEnabled,
    required this.cardOnDeliveryEnabled,
    required this.kaspiOnlineEnabled,
    required this.askChangeFrom,
    this.prepayFrom = 0,
    required this.cancelWindowMinutes,
    this.rushNoticeRu,
    this.rushNoticeKk,
  });

  /// Отсутствие блока в ответе не должно ломать приложение:
  /// считаем, что всё доступно, а сервер всё равно перепроверит.
  factory Availability.fromJson(Map<String, dynamic>? json) {
    final j = json ?? const <String, dynamic>{};
    final payments =
        (j['payments'] as Map?)?.cast<String, dynamic>() ??
        const <String, dynamic>{};
    return Availability(
      mode: j['mode'] ?? 'ALL',
      isOpenNow: j['isOpenNow'] ?? true,
      deliveryAvailable: j['deliveryAvailable'] ?? true,
      pickupAvailable: j['pickupAvailable'] ?? true,
      asapAvailable: j['asapAvailable'] ?? true,
      message: j['message'],
      preorderEnabled: j['preorderEnabled'] ?? true,
      todayHours: ((j['todayHours'] ?? const []) as List)
          .map<List<String>>((i) => (i as List).cast<String>())
          .toList(),
      cashEnabled: payments['cash'] ?? true,
      cardOnDeliveryEnabled: payments['cardOnDelivery'] ?? true,
      kaspiOnlineEnabled: payments['kaspiOnline'] ?? false,
      askChangeFrom: payments['askChangeFrom'] ?? true,
      prepayFrom: (payments['prepayFrom'] as num?)?.round() ?? 0,
      // Окно приходит в двух формах: /menu/:slug/availability отдаёт
      // состояние целиком, вложенным блоком `cancellation`, а корзина —
      // уже разложенным полем. Модель одна на оба ответа, поэтому читаем
      // обе: раньше понимали только вложенную, и в ответе корзины окно
      // всегда было нулём — кнопка отмены не появлялась.
      cancelWindowMinutes:
          j['cancelWindowMinutes'] ??
          (j['cancellation'] ?? const {})['customerWindowMinutes'] ??
          0,
      rushNoticeRu: j['rushNotice'],
      rushNoticeKk: j['rushNoticeKk'],
    );
  }
}

/// Слот предзаказа из /menu/:slug/preorder-slots
class PreorderSlot {
  final DateTime at;
  final String label;

  /// Местный день заведения «ГГГГ-ММ-ДД»; по нему слоты делятся на
  /// «Сегодня» и «Завтра»
  final String date;

  const PreorderSlot({required this.at, required this.label, this.date = ''});

  factory PreorderSlot.fromJson(Map<String, dynamic> json) => PreorderSlot(
    at: DateTime.parse(json['at']),
    label: json['label'] ?? '',
    date: json['date'] ?? '',
  );
}

/// Слоты предзаказа и «сегодня» по часам заведения
class PreorderSlots {
  final String today;
  final List<PreorderSlot> slots;
  const PreorderSlots({required this.today, required this.slots});

  factory PreorderSlots.fromJson(Map<String, dynamic> json) {
    final slots = ((json['slots'] ?? []) as List)
        .map((s) => PreorderSlot.fromJson(s as Map<String, dynamic>))
        .toList();
    // Старый сервер не присылал ни `today`, ни дат слотов: день берём по
    // часам телефона — в Казахстане один пояс
    String ymd(DateTime d) =>
        '${d.year.toString().padLeft(4, '0')}-${d.month.toString().padLeft(2, '0')}-${d.day.toString().padLeft(2, '0')}';
    return PreorderSlots(
      today: (json['today'] as String?) ?? ymd(DateTime.now()),
      slots: [
        for (final s in slots)
          s.date.isNotEmpty
              ? s
              : PreorderSlot(
                  at: s.at,
                  label: s.label,
                  date: ymd(s.at.toLocal()),
                ),
      ],
    );
  }

  /// День после `today`
  String get tomorrow {
    final p = today.split('-').map(int.parse).toList();
    final d = DateTime.utc(p[0], p[1], p[2] + 1);
    return '${d.year.toString().padLeft(4, '0')}-${d.month.toString().padLeft(2, '0')}-${d.day.toString().padLeft(2, '0')}';
  }

  List<PreorderSlot> on(String day) =>
      slots.where((s) => s.date == day).toList();
}

class CartGift {
  final String name;
  final int qty;
  final int fullPrice;
  final String promotion;

  CartGift({
    required this.name,
    required this.qty,
    required this.fullPrice,
    required this.promotion,
  });

  factory CartGift.fromJson(Map<String, dynamic> json) => CartGift(
    name: json['name'],
    qty: json['qty'],
    fullPrice: json['fullPrice'] ?? 0,
    promotion: json['promotion'] ?? '',
  );
}

class CreatedOrder {
  final String id;
  final int number;
  final int total;
  final int pointsSpent;

  CreatedOrder({
    required this.id,
    required this.number,
    required this.total,
    required this.pointsSpent,
  });

  factory CreatedOrder.fromJson(Map<String, dynamic> json) => CreatedOrder(
    id: json['id'],
    number: json['number'],
    total: json['total'],
    pointsSpent: json['pointsSpent'] ?? 0,
  );
}

/// Безопасная проекция попытки Kaspi: сертификат, DeviceToken и запросы к
/// банку остаются только на сервере.
class KaspiPayment {
  final String id;
  final String orderId;
  final String status;
  final int amount;
  final String? paymentLink;

  /// Код для QR на сайте с компьютера (канал WEB_QR); на телефоне его нет
  final String? qrToken;
  final int pollingIntervalSeconds;
  final int activationTimeoutSeconds;
  final int confirmationTimeoutSeconds;
  final String? errorMessage;

  const KaspiPayment({
    required this.id,
    required this.orderId,
    required this.status,
    required this.amount,
    this.paymentLink,
    this.qrToken,
    required this.pollingIntervalSeconds,
    required this.activationTimeoutSeconds,
    required this.confirmationTimeoutSeconds,
    this.errorMessage,
  });

  bool get isProcessed => status == 'PROCESSED';
  bool get isError => status == 'ERROR' || status == 'EXPIRED';

  factory KaspiPayment.fromJson(Map<String, dynamic> json) => KaspiPayment(
    id: json['id']?.toString() ?? '',
    orderId: json['orderId']?.toString() ?? '',
    status: json['status']?.toString() ?? 'CREATED',
    amount: (json['amount'] as num?)?.toInt() ?? 0,
    paymentLink: json['paymentLink']?.toString(),
    qrToken: json['qrToken']?.toString(),
    pollingIntervalSeconds:
        (json['statusPollingIntervalSec'] as num?)?.toInt() ?? 5,
    activationTimeoutSeconds:
        (json['activationTimeoutSec'] as num?)?.toInt() ?? 65,
    confirmationTimeoutSeconds:
        (json['confirmationTimeoutSec'] as num?)?.toInt() ?? 180,
    errorMessage: json['errorMessage']?.toString(),
  );
}

/// Прошлый заказ для блока повтора на главном экране.
class LastOrder {
  final String id;
  final int number;
  final int total;
  final int positions;

  /// Состав одной строкой: «Маргарита, Комбо Хот-Дог»
  final String summary;
  final String? photoUrl;

  const LastOrder({
    required this.id,
    required this.number,
    required this.total,
    required this.positions,
    required this.summary,
    this.photoUrl,
  });

  factory LastOrder.fromJson(Map<String, dynamic> json) => LastOrder(
    id: json['id']?.toString() ?? '',
    number: (json['number'] as num?)?.toInt() ?? 0,
    total: (json['total'] as num?)?.toInt() ?? 0,
    positions: (json['positions'] as num?)?.toInt() ?? 0,
    summary: json['summary']?.toString() ?? '',
    photoUrl: json['photoUrl']?.toString(),
  );
}

/// Что удалось перенести из прошлого заказа, а что — нет.
class RepeatResult {
  final List<RepeatItem> items;
  final List<RepeatMissing> unavailable;

  const RepeatResult({required this.items, required this.unavailable});

  factory RepeatResult.fromJson(Map<String, dynamic> json) => RepeatResult(
    items: ((json['items'] ?? []) as List)
        .map((i) => RepeatItem.fromJson(i))
        .toList(),
    unavailable: ((json['unavailable'] ?? []) as List)
        .map((u) => RepeatMissing.fromJson(u))
        .toList(),
  );
}

class RepeatItem {
  final String productId;
  final int qty;

  /// Идентификаторы модификаторов Poster из прошлого заказа
  final List<String> modifierIds;

  const RepeatItem({
    required this.productId,
    required this.qty,
    this.modifierIds = const [],
  });

  factory RepeatItem.fromJson(Map<String, dynamic> json) => RepeatItem(
    productId: json['productId']?.toString() ?? '',
    qty: (json['qty'] as num?)?.toInt() ?? 1,
    modifierIds: ((json['modifiers'] ?? []) as List)
        .map((m) => (m as Map)['posterId']?.toString() ?? '')
        .where((id) => id.isNotEmpty)
        .toList(),
  );
}

class RepeatMissing {
  final String name;
  final String reason;

  const RepeatMissing({required this.name, required this.reason});

  factory RepeatMissing.fromJson(Map<String, dynamic> json) => RepeatMissing(
    name: json['name']?.toString() ?? '',
    reason: json['reason']?.toString() ?? '',
  );
}

/// Товар в избранном. Цена и стоп-лист — актуальные, а не на момент
/// добавления: иначе человек увидит цену прошлого месяца.
class FavoriteProduct {
  final String id;
  final String nameRu;
  final String? nameKk;
  final String descriptionRu;
  final String? descriptionKk;
  final String? photoUrl;
  final String weightLabelRu;
  final String? weightLabelKk;
  final int price;
  final bool inStopList;

  String get name => L.pick(nameRu, nameKk);
  String get description => L.pick(descriptionRu, descriptionKk);
  String get weightLabel => L.pick(weightLabelRu, weightLabelKk);

  const FavoriteProduct({
    required this.id,
    required this.nameRu,
    this.nameKk,
    required this.descriptionRu,
    this.descriptionKk,
    this.photoUrl,
    this.weightLabelRu = '',
    this.weightLabelKk,
    required this.price,
    this.inStopList = false,
  });

  factory FavoriteProduct.fromJson(Map<String, dynamic> json) =>
      FavoriteProduct(
        id: json['id']?.toString() ?? '',
        nameRu: json['name']?.toString() ?? '',
        nameKk: json['nameKk']?.toString(),
        descriptionRu: json['description']?.toString() ?? '',
        descriptionKk: json['descriptionKk']?.toString(),
        photoUrl: json['photoUrl']?.toString(),
        weightLabelRu: json['weightLabel']?.toString() ?? '',
        weightLabelKk: json['weightLabelKk']?.toString(),
        price: (json['price'] as num?)?.toInt() ?? 0,
        inStopList: json['inStopList'] == true,
      );

  /// Для повторного использования строки каталога
  Product toProduct() => Product(
    id: id,
    nameRu: nameRu,
    nameKk: nameKk,
    descriptionRu: descriptionRu,
    descriptionKk: descriptionKk,
    photoUrl: photoUrl,
    weightLabelRu: weightLabelRu,
    weightLabelKk: weightLabelKk,
    price: price,
    modifierGroups: const [],
  );
}

/// Сообщение ленты: акция, новость, объявление заведения
class FeedMessage {
  final String id;
  final String title;
  final String body;
  final String? imageUrl;
  final DateTime createdAt;

  const FeedMessage({
    required this.id,
    required this.title,
    required this.body,
    this.imageUrl,
    required this.createdAt,
  });

  factory FeedMessage.fromJson(Map<String, dynamic> json) => FeedMessage(
    id: json['id']?.toString() ?? '',
    title: json['title']?.toString() ?? '',
    body: json['body']?.toString() ?? '',
    imageUrl: json['imageUrl']?.toString(),
    createdAt:
        DateTime.tryParse(json['createdAt']?.toString() ?? '')?.toLocal() ??
        DateTime.now(),
  );
}

/// Подсказка адреса из 2ГИС
class AddressSuggestion {
  final String label;
  final String street;
  final String house;

  const AddressSuggestion({
    required this.label,
    required this.street,
    required this.house,
  });

  factory AddressSuggestion.fromJson(Map<String, dynamic> json) =>
      AddressSuggestion(
        label: json['label']?.toString() ?? '',
        street: json['street']?.toString() ?? '',
        house: json['house']?.toString() ?? '',
      );
}

/// Сохранённый адрес клиента.
class SavedAddress {
  final String id;
  final String street;
  final String house;
  final String flat;
  final String entrance;
  final String floor;
  final String comment;
  final String label;

  const SavedAddress({
    required this.id,
    required this.street,
    required this.house,
    this.flat = '',
    this.entrance = '',
    this.floor = '',
    this.comment = '',
    this.label = '',
  });

  factory SavedAddress.fromJson(Map<String, dynamic> json) => SavedAddress(
    id: json['id']?.toString() ?? '',
    street: json['street']?.toString() ?? '',
    house: json['house']?.toString() ?? '',
    flat: json['flat']?.toString() ?? '',
    entrance: json['entrance']?.toString() ?? '',
    floor: json['floor']?.toString() ?? '',
    comment: json['comment']?.toString() ?? '',
    label: json['label']?.toString() ?? '',
  );

  /// Одна строка для списка выбора: «Абая 12, кв. 5, подъезд 2, этаж 3»
  String get oneLine {
    final parts = <String>[
      '$street, $house',
      if (flat.isNotEmpty) S.flat(flat),
      if (entrance.isNotEmpty) S.entrance(entrance),
      if (floor.isNotEmpty) S.floor(floor),
    ];
    return parts.join(', ');
  }
}

/// Юридический документ в действующей редакции.
///
/// Номер версии носим с собой не для красоты: согласие хранится версией, и
/// при выпуске новой редакции оферты его нужно запросить заново.
class LegalDocument {
  final String type;
  final int version;
  final String title;
  final String content;

  const LegalDocument({
    required this.type,
    required this.version,
    required this.title,
    required this.content,
  });

  factory LegalDocument.fromJson(Map<String, dynamic> json) => LegalDocument(
    type: json['type']?.toString() ?? '',
    version: (json['version'] as num?)?.toInt() ?? 0,
    title: json['title']?.toString() ?? '',
    content: json['content']?.toString() ?? '',
  );

  /// Человеческое название для заголовков и ссылок
  String get displayTitle {
    if (title.isNotEmpty) return title;
    switch (type) {
      case 'OFFER':
        return S.publicOffer;
      case 'PRIVACY':
        return S.privacyPolicy;
      case 'REQUISITES':
        return S.requisites;
      default:
        return type;
    }
  }
}

/// Причина отмены из справочника. Свободный текст кассира невозможно
/// сгруппировать в отчёт, поэтому клиент выбирает из списка.
class CancelReason {
  final String id;
  final String label;

  const CancelReason({required this.id, required this.label});

  factory CancelReason.fromJson(Map<String, dynamic> json) => CancelReason(
    id: json['id']?.toString() ?? '',
    label: json['label']?.toString() ?? '',
  );
}

/// Деньги: целые тенге, разряды разделены НЕРАЗРЫВНЫМ пробелом.
///
/// Хендофф просит «тонкий пробел», но в Unbounded — а это шрифт всех сумм
/// и баланса — нет ни U+2009, ни U+202F: вместо разделителя получился бы
/// пустой квадрат в самом заметном тексте приложения. U+00A0 есть в обоих
/// шрифтах и вдобавок не даёт «5 050» переноситься между строк.
String formatTenge(int value, {bool withCurrency = true}) {
  final digits = value.abs().toString();
  final buffer = StringBuffer(value < 0 ? '\u2212' : '');
  for (var i = 0; i < digits.length; i++) {
    if (i > 0 && (digits.length - i) % 3 == 0) buffer.write('\u00A0');
    buffer.write(digits[i]);
  }
  return withCurrency ? '${buffer.toString()}\u00A0₸' : buffer.toString();
}
