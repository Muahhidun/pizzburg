import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_svg/flutter_svg.dart';
import 'package:provider/provider.dart';
import '../api/api_client.dart';
import '../api/models.dart';
import '../services/analytics.dart';
import '../state/auth.dart';
import '../state/cart.dart';
import 'cart_screen.dart' show deliveryHint;
import 'login_screen.dart';
import '../widgets/address_picker.dart';
import '../theme/app_theme.dart';
import '../theme/tokens.dart';
import '../utils/haptics.dart';
import '../utils/input_validation.dart';
import '../widgets/motion.dart';
import 'legal_screen.dart';
import 'app_shell.dart';
import 'order_screen.dart';
import 'kaspi_payment_screen.dart';
import '../i18n/strings.dart';
import '../widgets/app_route.dart';

/// Оформление заказа по прототипу «Сигнал».
///
/// Кнопка «Заказать» — единственная маджентовая кнопка в приложении.
/// Это финал пути, и он окрашен цветом выгоды намеренно: человек не
/// «отправляет форму», а получает то, ради чего пришёл.
class CheckoutScreen extends StatefulWidget {
  final CartPreview preview;

  /// Сколько баллов клиент выбрал в корзине — оформление их не переспрашивает
  final int initialPoints;

  /// Доставка или самовывоз — выбрано в корзине
  final String initialType;

  /// Клиент в корзине отказался от акции ради баллов
  final bool skipPromotions;

  /// Промокод из корзины: без него заказ посчитают по полной цене
  final String? promoCode;

  const CheckoutScreen({
    super.key,
    required this.preview,
    this.initialPoints = 0,
    this.initialType = 'DELIVERY',
    this.skipPromotions = false,
    this.promoCode,
  });

  @override
  State<CheckoutScreen> createState() => _CheckoutScreenState();
}

class _CheckoutScreenState extends State<CheckoutScreen> {
  final _formKey = GlobalKey<FormState>();
  String _type = 'DELIVERY';
  String _chosenPayment = 'CASH';

  /// Крупный заказ — только предоплата Kaspi: наличные и карту курьеру
  /// прячем, а выбор клиента запоминаем — уберёт позиции, и он вернётся.
  bool get _prepayOnly =>
      _availability.kaspiOnlineEnabled &&
      kKaspiBrandAssetsReady &&
      (_zone?.prepayOnly == true ||
          (_availability.prepayFrom > 0 &&
              _total >= _availability.prepayFrom));

  /// Расчёт под то, что выбрано здесь. Корзина считает без адреса, а в
  /// некоторых районах доставка стоит иначе; акции зависят от способа
  /// получения и от того, кто заказывает, — гость входит уже здесь.
  CartPreview? _quote;

  /// Для каких условий посчитан [_quote]
  String _quotedFor = '';
  Timer? _quoteTimer;

  /// Акцию меняем на баллы, только пока баллы действительно списываются
  bool get _skipPromotions => widget.skipPromotions && _points > 0;

  String get _quoteKey => [
    _type,
    if (_type == 'DELIVERY') ...[_street.text.trim(), _house.text.trim()],
    context.read<AuthState>().isAuthenticated,
    _skipPromotions,
  ].join('|');

  /// Пока новые условия не посчитаны, прошлый расчёт не показываем
  CartPreview? get _currentQuote => _quotedFor == _quoteKey ? _quote : null;

  CartPreview get _sums => _currentQuote ?? widget.preview;

  DeliveryZone? get _zone => _type == 'DELIVERY' ? _currentQuote?.zone : null;

  int get _deliveryFee => _type == 'DELIVERY' ? _sums.deliveryFee : 0;

  void _addressChanged() {
    _quoteTimer?.cancel();
    if (_quotedFor == _quoteKey) return;
    // Улицу печатают по буквам — ждём паузу, а не шлём запрос на каждую
    _quoteTimer = Timer(const Duration(milliseconds: 400), _loadQuote);
  }

  Future<void> _loadQuote() async {
    _quoteTimer?.cancel();
    if (!mounted) return;
    final key = _quoteKey;
    if (_quotedFor == key) return;
    try {
      final quote = await context.read<ApiClient>().previewCart(
        context.read<Cart>().toApiItems(),
        promoCode: widget.promoCode,
        skipPromotions: _skipPromotions,
        type: _type,
        street: _type == 'DELIVERY' ? _street.text.trim() : null,
        house: _type == 'DELIVERY' ? _house.text.trim() : null,
      );
      // Пока ждали ответ, адрес могли поменять — его посчитает свой запрос
      if (!mounted || key != _quoteKey) return;
      setState(() {
        _quote = quote;
        // Сработала акция, с которой баллы не складываются: сервер такой
        // заказ не примет, а ползунок остался на прошлом экране
        _points = quote.pointsAllowed
            ? _points.clamp(0, quote.subtotal - quote.moneyDiscount)
            : 0;
        _quotedFor = _quoteKey;
      });
    } catch (_) {
      // Нет связи — цену проверит сервер при оформлении: без согласия с
      // ценой района он заказ не примет
    }
  }

  String get _payment => _prepayOnly ? 'KASPI_ONLINE' : _chosenPayment;

  final _name = TextEditingController();
  final _phone = TextEditingController(text: '+7 ');
  final _street = TextEditingController();
  final _house = TextEditingController();
  final _flat = TextEditingController();
  final _entrance = TextEditingController();
  final _floor = TextEditingController();
  final _comment = TextEditingController();

  List<SavedAddress> _addresses = const [];
  String? _selectedAddressId;
  bool _newAddress = false;

  int _points = 0;
  int? _changeFrom;
  bool _sending = false;
  String? _error;

  /// «Когда» (Дом, 28.11.2026): по умолчанию «Как можно скорее»;
  /// «Предзаказ» — только сегодня или завтра, и день человек выбирает
  /// сам: сами мы день не подставляем, чтобы «завтра» не случилось
  /// нечаянно. Кнопка внизу повторяет выбор словами.
  bool _preorder = false;
  String? _day;
  PreorderSlot? _slot;
  PreorderSlots? _slots;

  /// Нажали «Заказать», не выбрав день и время предзаказа
  bool _whenError = false;

  static const _changeOptions = [2000, 5000, 10000, 20000];

  Availability get _availability => widget.preview.availability;

  @override
  void initState() {
    super.initState();
    // Дошёл до оформления. Заказ следом или нет — видно по заказам:
    // так считается доля брошенных корзин.
    context.read<Analytics>().log(Ev.checkoutOpen, {
      'subtotal': widget.preview.subtotal,
      'gifts': widget.preview.gifts.length,
    });
    _type = widget.preview.deliveryAvailable ? widget.initialType : 'PICKUP';
    // Сейчас закрыто — «как можно скорее» нет, остаётся только предзаказ
    if (!_availability.asapAvailable) _preorder = true;
    _chosenPayment = _firstEnabledPayment();
    _points = widget.initialPoints;
    // Корзина посчитана для этих же условий, только без адреса
    _quote = widget.preview;
    _quotedFor = _quoteKey;
    if (widget.skipPromotions && !_skipPromotions) _quotedFor = '';
    _loadSlots();
    _street.addListener(_addressChanged);
    _house.addListener(_addressChanged);
    WidgetsBinding.instance.addPostFrameCallback((_) => _prefillProfile());
  }

  @override
  void dispose() {
    _quoteTimer?.cancel();
    for (final c in [
      _name,
      _phone,
      _street,
      _house,
      _flat,
      _entrance,
      _floor,
      _comment,
    ]) {
      c.dispose();
    }
    super.dispose();
  }

  String _firstEnabledPayment() {
    // Kaspi — первым и по умолчанию (Дом, 29.11.2026): меньше наличных и
    // терминалов — меньше работы кассирам и курьерам
    if (_availability.kaspiOnlineEnabled && kKaspiBrandAssetsReady) {
      return 'KASPI_ONLINE';
    }
    if (_availability.cashEnabled) return 'CASH';
    if (_availability.cardOnDeliveryEnabled) return 'CARD_ON_DELIVERY';
    // Нормальная конфигурация всегда оставляет хотя бы один способ.
    // Без официальных материалов Kaspi принудительно не выбираем скрытый
    // вариант: сервер всё равно перепроверит настройку при отправке.
    return 'CASH';
  }

  Future<void> _loadSlots() async {
    try {
      final slots = await context.read<ApiClient>().preorderSlots(_type);
      if (!mounted) return;
      setState(() {
        _slots = slots;
        // Время у доставки и самовывоза разное — выбранное могло пропасть
        if (_slot != null && !slots.slots.any((s) => s.at == _slot!.at)) {
          _slot = null;
        }
        if (_day != null && slots.on(_day!).isEmpty) _day = null;
        _pickOnlyDay();
      });
    } catch (_) {}
  }

  /// Дни, на которые есть время: сегодня и завтра
  List<String> get _days => [
    if (_slots case final s?) ...[
      if (s.on(s.today).isNotEmpty) s.today,
      if (s.on(s.tomorrow).isNotEmpty) s.tomorrow,
    ],
  ];

  /// Выбирать не из чего — день один (вечером сегодня уже поздно): тогда
  /// подставляем его, подпись всё равно говорит «Завтра, вс 29 ноября».
  void _pickOnlyDay() {
    if (_preorder && _day == null && _days.length == 1) _day = _days.first;
  }

  /// «сегодня» / «завтра» для выбранного слота
  String _dayWord(String day) =>
      day == _slots?.today ? S.todayWord : S.tomorrowWord;

  Future<void> _pickTime() async {
    final day = _day;
    final slots = _slots;
    if (day == null || slots == null) return;
    final list = slots.on(day);
    final picked = await showModalBottomSheet<PreorderSlot>(
      context: context,
      backgroundColor: context.colors.page,
      isScrollControlled: true,
      shape: const RoundedRectangleBorder(
        borderRadius: BorderRadius.vertical(top: Radius.circular(24)),
      ),
      builder: (context) => _TimeSheet(
        title: day == slots.today
            ? S.todayChip(S.shortDate(day))
            : S.tomorrowChip(S.shortDate(day)),
        slots: list,
        selected: _slot,
      ),
    );
    if (picked != null && mounted) {
      Haptics.selection();
      setState(() {
        _slot = picked;
        _whenError = false;
      });
    }
  }

  /// `keepAddress` — не трогать то, что человек набрал руками.
  ///
  /// Гость вводит адрес, жмёт «Заказать», входит по коду — и его адрес
  /// не должен подмениться сохранённым. Он ввёл его минуту назад, везти
  /// надо туда. Сохранённые адреса просто становятся доступны на
  /// будущее.
  void _prefillProfile({bool keepAddress = false}) {
    final auth = context.read<AuthState>();
    if (!auth.isAuthenticated) return;
    setState(() {
      _phone.text = formatKzPhone(auth.phone);
      if (_name.text.isEmpty && auth.name.isNotEmpty) _name.text = auth.name;
    });
    _loadAddresses(keepChosen: keepAddress);
  }

  Future<void> _loadAddresses({bool keepChosen = false}) async {
    try {
      final list = await context.read<ApiClient>().fetchAddresses();
      if (!mounted || list.isEmpty) return;
      // Адрес, выбранный на главном, должен доехать сюда: иначе человек
      // выбирает его дважды и во второй раз может выбрать не тот.
      final chosenId = await SelectedAddress.get();
      if (!mounted) return;
      setState(() {
        _addresses = list;
        // Список пополняем всегда, а выбор подменяем только когда его
        // делать было некому
        if (!keepChosen) {
          _applyAddress(
            list.firstWhere((a) => a.id == chosenId, orElse: () => list.first),
          );
        }
      });
    } catch (_) {}
  }

  void _applyAddress(SavedAddress a) {
    _selectedAddressId = a.id;
    _newAddress = false;
    _street.text = a.street;
    _house.text = a.house;
    _flat.text = a.flat;
    _entrance.text = a.entrance;
    _floor.text = a.floor;
  }

  int get _total =>
      _sums.subtotal -
      _sums.moneyDiscount +
      _deliveryFee -
      _points.clamp(0, _sums.subtotal - _sums.moneyDiscount);

  static String _digits10(String raw) {
    final d = raw.replaceAll(RegExp(r'\D'), '');
    return d.length > 10 ? d.substring(d.length - 10) : d;
  }

  /// Баллы принадлежат номеру аккаунта, и сервер списывает их только
  /// при заказе на этот номер. Сменили телефон в форме — говорим об этом
  /// сразу у поля, а не отказом после «Заказать».
  bool get _pointsPhoneMismatch {
    if (_points <= 0) return false;
    final auth = context.read<AuthState>();
    if (!auth.isAuthenticated || auth.phone.isEmpty) return false;
    return _digits10(_phone.text) != _digits10(auth.phone);
  }

  Future<void> _submit() async {
    // Что человек видел, нажимая кнопку, — до входа и пересчёта
    final shown = (_total, _payment);
    if (_pointsPhoneMismatch) {
      await Haptics.warning();
      return;
    }
    // Предзаказ без дня или времени не отправляем: молча заказать «на
    // ближайшее» вместо выбранного дня — та самая ошибка, от которой
    // защищаемся
    if (_preorder && _slot == null) {
      await Haptics.warning();
      setState(() => _whenError = true);
      return;
    }
    // Сначала проверяем уже заполненную форму. Иначе гость с опечаткой в
    // адресе или телефоне попадал на вход, а ошибку видел только после SMS.
    if (!_formKey.currentState!.validate()) {
      await Haptics.warning();
      return;
    }

    // Заказ только для вошедших (DECISIONS §12.22): подтверждённый по SMS
    // номер — защита от ложных заказов. Отправляем на вход отсюда, а не
    // получаем отказ сервера после нажатия «Заказать».
    if (!context.read<AuthState>().isAuthenticated) {
      await Haptics.warning();
      if (!mounted) return;
      final entered = await Navigator.push<bool>(
        context,
        AppRoute(builder: (_) => LoginScreen(initialPhone: _phone.text.trim())),
      );
      if (entered != true || !mounted) return;
      // Подставляем телефон, который человек только что подтвердил, но
      // не трогаем адрес: он набрал его минуту назад, и везти надо туда.
      // Дальше метод идёт своим чередом и оформляет заказ — второй раз
      // жать «Заказать» не нужно.
      _prefillProfile(keepAddress: true);
    }
    setState(() {
      _sending = true;
      _error = null;
    });

    // Нажали раньше, чем пришла цена по адресу, или вошли только что и
    // акция оказалась другой. Если сумма не та, что была на экране, заказ
    // не отправляем: человек должен увидеть её до того, как согласится.
    await _loadQuote();
    if (!mounted) return;
    if ((_total, _payment) != shown) {
      await Haptics.warning();
      if (!mounted) return;
      setState(() {
        _sending = false;
        _error = S.totalChanged;
      });
      return;
    }

    final cart = context.read<Cart>();
    try {
      final order = await context.read<ApiClient>().createOrder({
        'type': _type,
        'phone': _phone.text.trim(),
        if (_name.text.trim().isNotEmpty) 'name': _name.text.trim(),
        'paymentMethod': _payment,
        if (_preorder && _slot != null)
          'scheduledAt': _slot!.at.toUtc().toIso8601String(),
        if (_payment == 'CASH' && (_changeFrom ?? 0) > 0)
          'changeFrom': _changeFrom,
        // Какую цену доставки видел клиент: для района с особой ценой
        // это и есть его согласие
        if (_type == 'DELIVERY') 'shownDeliveryFee': _deliveryFee,
        if (_points > 0) 'pointsToSpend': _points,
        if (_skipPromotions) 'skipPromotions': true,
        'promoCode': ?widget.promoCode,
        if (_comment.text.trim().isNotEmpty) 'comment': _comment.text.trim(),
        if (_type == 'DELIVERY')
          'address': {
            'street': _street.text.trim(),
            'house': _house.text.trim(),
            if (_flat.text.trim().isNotEmpty) 'flat': _flat.text.trim(),
            if (_entrance.text.trim().isNotEmpty)
              'entrance': _entrance.text.trim(),
            if (_floor.text.trim().isNotEmpty) 'floor': _floor.text.trim(),
          },
        'items': cart.toApiItems(),
      });
      // Запоминаем заказ на устройстве: гость не входит в профиль, и без
      // этого вернуться к статусу после закрытия приложения было бы нельзя.
      await LastPlacedOrder.remember(order.id, order.number, order.total);
      if (!mounted) return;

      if (_payment == 'KASPI_ONLINE') {
        Haptics.success();
        cart.clear();
        Navigator.pushAndRemoveUntil(
          context,
          AppRoute(builder: (_) => KaspiPaymentScreen(order: order)),
          (route) => route.isFirst,
        );
        return;
      }

      // Разрешение на уведомления спрашиваем здесь, а не на первом
      // запуске.
      //
      // На старте человек ещё не понимает, о чём его просят, и отказывает
      // — а второй раз система окно не покажет, только через настройки
      // телефона. Сразу после оформления вопрос «сообщать ли о заказе»
      // отвечает сам себе: человек как раз хочет знать, когда всё готово.
      //
      // Не ждём ответа: диалог всплывёт поверх экрана заказа, а переход
      // туда задерживать незачем.
      // Разрешение спрашивает экран заказа — с пояснением (PushPrompt)

      Haptics.success();
      final auth = context.read<AuthState>();
      // Заказ уже создан. Сбой обновления профиля не должен показать
      // ошибку и оставить корзину — человек нажмёт ещё раз и получит дубль.
      if (auth.isAuthenticated) {
        try {
          await auth.refresh();
        } catch (_) {}
      }
      if (!mounted) return;
      cart.clear();
      AppShell.showMenu();
      Navigator.pushAndRemoveUntil(
        context,
        AppRoute(builder: (_) => OrderScreen(order: order)),
        (route) => route.isFirst,
      );
    } catch (e) {
      await Haptics.warning();
      if (mounted) {
        setState(() {
          _error = e.toString();
          _sending = false;
        });
      }
    }
  }

  @override
  Widget build(BuildContext context) {
    final c = context.colors;
    final delivery = _type == 'DELIVERY';

    return Scaffold(
      backgroundColor: c.page,
      body: SafeArea(
        bottom: false,
        child: Form(
          key: _formKey,
          autovalidateMode: AutovalidateMode.onUserInteraction,
          child: ListView(
            keyboardDismissBehavior: ScrollViewKeyboardDismissBehavior.onDrag,
            padding: const EdgeInsets.fromLTRB(
              Gap.screen,
              Gap.md,
              Gap.screen,
              Gap.blockWide,
            ),
            children: [
              Row(
                children: [
                  PressScale(
                    onTap: () => Navigator.pop(context),
                    child: Container(
                      width: 36,
                      height: 36,
                      alignment: Alignment.center,
                      decoration: BoxDecoration(
                        color: c.fillSoft,
                        shape: BoxShape.circle,
                      ),
                      child: Icon(Icons.arrow_back, size: 18, color: c.ink),
                    ),
                  ),
                  const SizedBox(width: Gap.md),
                  Text(
                    S.checkoutTitle,
                    style: Theme.of(context).textTheme.headlineMedium,
                  ),
                ],
              ),
              const SizedBox(height: Gap.block),

              if (_availability.message != null) ...[
                Container(
                  padding: const EdgeInsets.all(Gap.lg),
                  decoration: BoxDecoration(
                    color: c.warnSoft,
                    borderRadius: R.field,
                  ),
                  child: Text(
                    _availability.message!,
                    style: TextStyle(
                      fontSize: 13,
                      height: 1.4,
                      color: c.warnText,
                    ),
                  ),
                ),
                const SizedBox(height: Gap.lg),
              ],

              // ─── Способ получения ────────────────────────────────
              //
              // Выбран в корзине: второй такой же переключатель здесь
              // путал бы. Показываем выбор строкой и даём сменить — если
              // человек передумал на адресе, назад идти не нужно.
              Row(
                children: [
                  Icon(
                    delivery
                        ? Icons.delivery_dining_outlined
                        : Icons.storefront_outlined,
                    size: 20,
                    color: c.ink,
                  ),
                  const SizedBox(width: Gap.sm),
                  Text(
                    delivery ? S.delivery : S.pickup,
                    style: const TextStyle(
                      fontSize: 15,
                      fontWeight: FontWeight.w600,
                    ),
                  ),
                  const Spacer(),
                  if (!delivery && !widget.preview.deliveryAvailable)
                    const SizedBox.shrink()
                  else
                    PressScale(
                      onTap: () {
                        final m = delivery ? 'PICKUP' : 'DELIVERY';
                        Haptics.selection();
                        setState(() => _type = m);
                        _addressChanged();
                        OrderMode.set(m);
                        // Слоты предзаказа у доставки и самовывоза разные:
                        // готовят по-разному, и время не совпадает.
                        _loadSlots();
                      },
                      child: Padding(
                        padding: const EdgeInsets.symmetric(vertical: Gap.sm),
                        child: Text(
                          S.switchTo(delivery ? 'PICKUP' : 'DELIVERY'),
                          style: TextStyle(
                            fontSize: 13,
                            fontWeight: FontWeight.w600,
                            color: c.accent,
                          ),
                        ),
                      ),
                    ),
                ],
              ),
              // Серая «Доставка» без объяснения выглядела как поломка.
              // Говорим прямо: не хватает суммы или доставка закрыта.
              if (deliveryHint(widget.preview) case final hint?) ...[
                const SizedBox(height: Gap.sm),
                Text(
                  hint,
                  style: TextStyle(fontSize: 12.5, height: 1.4, color: c.muted),
                ),
              ],
              const SizedBox(height: Gap.lg),

              // ─── Адрес ───────────────────────────────────────────
              if (delivery)
                _Bordered(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(
                        S.whereToBring,
                        style: TextStyle(
                          fontSize: 13,
                          fontWeight: FontWeight.w600,
                          color: c.muted,
                        ),
                      ),
                      const SizedBox(height: Gap.md),
                      for (final a in _addresses)
                        Padding(
                          padding: const EdgeInsets.only(bottom: Gap.sm),
                          child: _AddressRow(
                            address: a,
                            selected:
                                !_newAddress && _selectedAddressId == a.id,
                            onTap: () => setState(() => _applyAddress(a)),
                          ),
                        ),
                      if (_newAddress || _addresses.isEmpty)
                        _AddressForm(
                          street: _street,
                          house: _house,
                          flat: _flat,
                          entrance: _entrance,
                          floor: _floor,
                        )
                      else
                        PressScale(
                          onTap: () => setState(() {
                            _newAddress = true;
                            _selectedAddressId = null;
                            for (final f in [
                              _street,
                              _house,
                              _flat,
                              _entrance,
                              _floor,
                            ]) {
                              f.clear();
                            }
                          }),
                          child: Padding(
                            padding: const EdgeInsets.symmetric(
                              vertical: Gap.sm,
                            ),
                            child: Text(
                              S.newAddress,
                              style: TextStyle(
                                fontSize: 13.5,
                                fontWeight: FontWeight.w600,
                                color: c.accent,
                              ),
                            ),
                          ),
                        ),
                    ],
                  ),
                )
              else
                _Bordered(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(
                        S.whereToPickUp,
                        style: TextStyle(
                          fontSize: 13,
                          fontWeight: FontWeight.w600,
                          color: c.muted,
                        ),
                      ),
                      const SizedBox(height: Gap.sm),
                      Text(
                        S.pickupPointFull,
                        style: const TextStyle(
                          fontSize: 13.5,
                          fontWeight: FontWeight.w600,
                        ),
                      ),
                    ],
                  ),
                ),

              // Особый район: цену и условия говорим у адреса, а не
              // отказом после «Заказать»
              if (_zone case final zone?) ...[
                const SizedBox(height: Gap.md),
                Container(
                  width: double.infinity,
                  padding: const EdgeInsets.all(Gap.lg),
                  decoration: BoxDecoration(
                    color: c.warnSoft,
                    borderRadius: R.field,
                  ),
                  child: Text(
                    zone.unavailable ??
                        S.zoneTerms(
                          zone.name,
                          formatTenge(zone.fee),
                          prepay: zone.prepayOnly,
                        ),
                    style: TextStyle(
                      fontSize: 13.5,
                      height: 1.4,
                      fontWeight: FontWeight.w600,
                      color: c.warnText,
                    ),
                  ),
                ),
              ],

              const SizedBox(height: Gap.md),

              // ─── Имя и телефон ───────────────────────────────────
              Row(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Expanded(
                    child: FieldCard(
                      label: S.name,
                      controller: _name,
                      formatters: nameInputFormatters,
                      validator: validateRequiredName,
                      capitalize: true,
                    ),
                  ),
                  const SizedBox(width: Gap.sm),
                  Expanded(
                    child: FieldCard(
                      label: S.phone,
                      controller: _phone,
                      formatters: [KzPhoneInputFormatter()],
                      keyboard: TextInputType.phone,
                      validator: validateKzPhone,
                    ),
                  ),
                ],
              ),
              ValueListenableBuilder<TextEditingValue>(
                valueListenable: _phone,
                builder: (context, _, _) {
                  if (!_pointsPhoneMismatch) return const SizedBox.shrink();
                  final own = formatKzPhone(context.read<AuthState>().phone);
                  return Container(
                    margin: const EdgeInsets.only(top: Gap.md),
                    padding: const EdgeInsets.all(Gap.lg),
                    decoration: BoxDecoration(
                      color: c.accentSoft,
                      borderRadius: R.field,
                    ),
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Text(
                          S.pointsPhoneMismatch(own),
                          style: TextStyle(
                            fontSize: 13.5,
                            height: 1.4,
                            color: c.onSurface,
                          ),
                        ),
                        const SizedBox(height: Gap.md),
                        Wrap(
                          spacing: Gap.sm,
                          runSpacing: Gap.sm,
                          children: [
                            _Chip(
                              label: S.useMyPhone,
                              selected: true,
                              onTap: () => setState(() => _phone.text = own),
                            ),
                            _Chip(
                              label: S.orderWithoutPoints,
                              selected: false,
                              onTap: () => setState(() => _points = 0),
                            ),
                          ],
                        ),
                      ],
                    ),
                  );
                },
              ),

              // ─── Когда ───────────────────────────────────────────
              const SizedBox(height: Gap.blockWide),
              _Label(S.when),
              const SizedBox(height: Gap.md),
              if (!_availability.asapAvailable) ...[
                Text(
                  S.closedPreorderOnly,
                  style: TextStyle(fontSize: 13, height: 1.4, color: c.muted),
                ),
                const SizedBox(height: Gap.md),
              ],
              Wrap(
                spacing: 7,
                runSpacing: 7,
                children: [
                  if (_availability.asapAvailable)
                    _Chip(
                      label: S.asapNow,
                      selected: !_preorder,
                      onTap: () => setState(() {
                        _preorder = false;
                        _whenError = false;
                      }),
                    ),
                  _Chip(
                    label: S.preorder,
                    selected: _preorder,
                    onTap: () => setState(() {
                      _preorder = true;
                      _pickOnlyDay();
                    }),
                  ),
                ],
              ),
              if (_preorder) ...[
                const SizedBox(height: Gap.md),
                if (_slots != null && _days.isEmpty)
                  Text(
                    S.noSlotsLeft,
                    style: TextStyle(fontSize: 13, color: c.warnText),
                  )
                else ...[
                  Wrap(
                    spacing: 7,
                    runSpacing: 7,
                    children: [
                      for (final day in _days)
                        _Chip(
                          label: day == _slots!.today
                              ? S.todayChip(S.shortDate(day))
                              : S.tomorrowChip(S.shortDate(day)),
                          selected: _day == day,
                          onTap: () => setState(() {
                            if (_day != day) _slot = null;
                            _day = day;
                          }),
                        ),
                    ],
                  ),
                  const SizedBox(height: Gap.md),
                  if (_day == null)
                    Text(
                      S.chooseDay,
                      style: TextStyle(
                        fontSize: 13,
                        color: _whenError ? c.accent : c.muted,
                      ),
                    )
                  else
                    PressScale(
                      onTap: _pickTime,
                      scale: 0.98,
                      child: Container(
                        padding: const EdgeInsets.symmetric(
                          horizontal: Gap.lg,
                          vertical: 14,
                        ),
                        decoration: BoxDecoration(
                          borderRadius: R.field,
                          border: Border.all(
                            color: _whenError && _slot == null
                                ? c.accent
                                : c.border,
                            width: 1.5,
                          ),
                        ),
                        child: Row(
                          children: [
                            Icon(Icons.schedule, size: 18, color: c.ink),
                            const SizedBox(width: Gap.sm),
                            Expanded(
                              child: Text(
                                _slot?.label ?? S.chooseTime,
                                style: TextStyle(
                                  fontSize: 14.5,
                                  fontWeight: FontWeight.w600,
                                  color: _slot == null ? c.muted : c.ink,
                                ),
                              ),
                            ),
                            Icon(
                              Icons.keyboard_arrow_down,
                              size: 20,
                              color: c.ink,
                            ),
                          ],
                        ),
                      ),
                    ),
                ],
                if (_whenError && _slot == null) ...[
                  const SizedBox(height: Gap.sm),
                  Text(
                    S.preorderMissing,
                    style: TextStyle(fontSize: 13, color: c.accent),
                  ),
                ],
              ],

              // ─── Оплата ──────────────────────────────────────────
              const SizedBox(height: Gap.blockWide),
              _Label(S.payment),
              const SizedBox(height: Gap.md),
              Wrap(
                spacing: 7,
                runSpacing: 7,
                children: [
                  if (_availability.kaspiOnlineEnabled &&
                      kKaspiBrandAssetsReady)
                    _Chip(
                      label: S.kaspiOnline,
                      selected: _payment == 'KASPI_ONLINE',
                      onTap: () => setState(() => _chosenPayment = 'KASPI_ONLINE'),
                      // Гайд Kaspi: если название написано текстом —
                      // сокращённый логотип, рядом способы оплаты. Только
                      // официальные SVG, размеры не меньше макета. Red
                      // (рассрочку) не принимаем — значок вводил клиентов
                      // в заблуждение (Дом, 01.12.2026), оставляем Gold
                      leading: SvgPicture.asset(
                        'assets/kaspi/logo-kaspi-circle.svg',
                        height: 28,
                      ),
                      trailing: SvgPicture.asset(
                        'assets/kaspi/logo-gold.svg',
                        height: 28,
                      ),
                    ),
                  if (_availability.cashEnabled && !_prepayOnly)
                    _Chip(
                      label: S.cash,
                      selected: _payment == 'CASH',
                      onTap: () => setState(() => _chosenPayment = 'CASH'),
                    ),
                  if (_availability.cardOnDeliveryEnabled && !_prepayOnly)
                    _Chip(
                      // Курьера при самовывозе нет: карту там подают
                      // кассиру. Способ оплаты тот же, меняется подпись.
                      label: delivery ? S.cardToCourier : S.cardOnSite,
                      selected: _payment == 'CARD_ON_DELIVERY',
                      onTap: () =>
                          setState(() => _chosenPayment = 'CARD_ON_DELIVERY'),
                    ),
                ],
              ),

              if (_prepayOnly && _zone?.prepayOnly != true) ...[
                const SizedBox(height: Gap.sm),
                Text(
                  S.prepayOnly(
                    AnimatedMoney.format(_availability.prepayFrom),
                  ),
                  style: TextStyle(fontSize: 13, color: c.muted),
                ),
              ],

              if (_payment == 'CASH' && _availability.askChangeFrom) ...[
                const SizedBox(height: Gap.md),
                Container(
                  padding: const EdgeInsets.all(Gap.lg),
                  decoration: BoxDecoration(
                    color: c.fillSoft,
                    borderRadius: R.field,
                  ),
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(
                        S.prepareChangeFrom,
                        style: TextStyle(fontSize: 13, color: c.muted),
                      ),
                      const SizedBox(height: Gap.md),
                      // Купюра меньше суммы заказа сдачи не даёт — предлагать
                      // её значит просить кассира готовить размен с 5 000 на
                      // заказ в 9 297. Оставляем только те, что реально
                      // больше чека.
                      Wrap(
                        spacing: 7,
                        children: [
                          for (final amount in _changeOptions.where(
                            (a) => a > _total,
                          ))
                            _Chip(
                              label: formatTenge(amount, withCurrency: false),
                              selected: _changeFrom == amount,
                              // Повторный тап снимает выбор: человек мог
                              // передумать и заплатить без сдачи.
                              onTap: () => setState(
                                () => _changeFrom = _changeFrom == amount
                                    ? null
                                    : amount,
                              ),
                            ),
                          if (_changeOptions.every((a) => a <= _total))
                            Text(
                              delivery ? S.bigBillHint : S.bigBillHintPickup,
                              style: TextStyle(fontSize: 12.5, color: c.muted),
                            ),
                        ],
                      ),
                    ],
                  ),
                ),
              ],

              // ─── Комментарий ─────────────────────────────────────
              const SizedBox(height: Gap.blockWide),
              FieldCard(
                label: delivery ? S.commentToCourier : S.orderComment,
                controller: _comment,
                maxLines: 2,
              ),

              if (_error != null) ...[
                const SizedBox(height: Gap.lg),
                Text(_error!, style: TextStyle(fontSize: 13, color: c.accent)),
              ],

              // Про наплыв говорим здесь, у самой кнопки.
              //
              // Не на витрине: там это отпугивало бы человека до того, как
              // он посмотрел меню, а наплыв — не закрытие, заказ мы берём.
              // И не в начале оформления: решение «готов ли я ждать»
              // принимается в момент нажатия, и предупреждение должно
              // стоять там же, где кнопка.
              if (_availability.rushNotice != null) ...[
                const SizedBox(height: Gap.lg),
                Container(
                  padding: const EdgeInsets.all(Gap.lg),
                  decoration: BoxDecoration(
                    color: c.warnSoft,
                    borderRadius: R.field,
                  ),
                  child: Row(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Icon(Icons.schedule, size: 16, color: c.warnText),
                      const SizedBox(width: Gap.sm),
                      Expanded(
                        child: Text(
                          _availability.rushNotice!,
                          style: TextStyle(
                            fontSize: 13,
                            height: 1.4,
                            color: c.warnText,
                          ),
                        ),
                      ),
                    ],
                  ),
                ),
              ],

              const SizedBox(height: Gap.block),
              _ConsentText(),
            ],
          ),
        ),
      ),
      bottomNavigationBar: SafeArea(
        child: Padding(
          padding: EdgeInsets.fromLTRB(
            Gap.screen,
            0,
            Gap.screen,
            Gap.md + MediaQuery.viewInsetsOf(context).bottom,
          ),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              // Предзаказ — повторяем день и время прямо над кнопкой:
              // перепутать «сегодня» и «завтра» и не заметить нельзя
              if (_preorder && _slot != null && _day != null)
                Container(
                  width: double.infinity,
                  margin: const EdgeInsets.only(bottom: Gap.sm),
                  padding: const EdgeInsets.symmetric(
                    horizontal: Gap.lg,
                    vertical: 10,
                  ),
                  decoration: BoxDecoration(
                    color: c.warnSoft,
                    borderRadius: R.field,
                  ),
                  child: Row(
                    children: [
                      Icon(Icons.event, size: 16, color: c.warnText),
                      const SizedBox(width: Gap.sm),
                      Expanded(
                        child: Text(
                          S.preorderSummary(
                            _dayWord(_day!),
                            S.shortDate(_day!),
                            _slot!.label,
                          ),
                          style: TextStyle(
                            fontSize: 13,
                            fontWeight: FontWeight.w600,
                            color: c.warnText,
                          ),
                        ),
                      ),
                    ],
                  ),
                ),
              PressScale(
                onTap: _sending ? null : _submit,
                child: Container(
                  padding: const EdgeInsets.fromLTRB(22, 12, 12, 12),
                  decoration: BoxDecoration(
                    color: c.accent,
                    borderRadius: R.pill,
                  ),
                  child: Row(
                    mainAxisAlignment: MainAxisAlignment.spaceBetween,
                    children: [
                      AnimatedMoney(
                        _total,
                        style: Theme.of(
                          context,
                        ).textTheme.titleLarge?.copyWith(color: c.surface),
                      ),
                      Container(
                        padding: const EdgeInsets.symmetric(
                          horizontal: 22,
                          vertical: 15,
                        ),
                        decoration: BoxDecoration(
                          // Единственная маджентовая кнопка в приложении:
                          // это финал пути, а не очередная отправка формы.
                          color: _sending ? c.muted : c.benefit,
                          borderRadius: R.pill,
                        ),
                        child: Text(
                          _sending
                              ? S.sending
                              : _preorder && _slot != null && _day != null
                              ? S.placeOrderFor(
                                  _dayWord(_day!),
                                  _slot!.label.split('–').first,
                                )
                              : S.placeOrder,
                          style: TextStyle(
                            fontSize: 14.5,
                            fontWeight: FontWeight.w600,
                            color: c.onBenefit,
                          ),
                        ),
                      ),
                    ],
                  ),
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }
}

/// Список времени на выбранный день — снизу экрана.
///
/// Слотов на день до шестидесяти: кнопками они растянули бы оформление на
/// несколько экранов, а список листается и показывает выбранное.
class _TimeSheet extends StatelessWidget {
  final String title;
  final List<PreorderSlot> slots;
  final PreorderSlot? selected;

  const _TimeSheet({required this.title, required this.slots, this.selected});

  @override
  Widget build(BuildContext context) {
    final c = context.colors;
    final index = selected == null
        ? 0
        : slots.indexWhere((s) => s.at == selected!.at).clamp(0, slots.length);
    return SafeArea(
      child: ConstrainedBox(
        constraints: BoxConstraints(
          maxHeight: MediaQuery.sizeOf(context).height * 0.6,
        ),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Padding(
              padding: const EdgeInsets.fromLTRB(
                Gap.screen,
                Gap.lg,
                Gap.screen,
                Gap.sm,
              ),
              child: Text(title, style: Theme.of(context).textTheme.titleLarge),
            ),
            Flexible(
              child: ListView.builder(
                controller: ScrollController(
                  initialScrollOffset: (index - 2).clamp(0, 1 << 20) * 52.0,
                ),
                itemCount: slots.length,
                itemExtent: 52,
                itemBuilder: (context, i) {
                  final slot = slots[i];
                  final on = selected?.at == slot.at;
                  return PressScale(
                    onTap: () => Navigator.pop(context, slot),
                    scale: 0.99,
                    child: Container(
                      padding: const EdgeInsets.symmetric(
                        horizontal: Gap.screen,
                      ),
                      alignment: Alignment.centerLeft,
                      color: on ? c.accentSoft : Colors.transparent,
                      child: Row(
                        children: [
                          Expanded(
                            child: Text(
                              slot.label,
                              style: TextStyle(
                                fontSize: 15.5,
                                fontWeight: on
                                    ? FontWeight.w700
                                    : FontWeight.w500,
                                color: on ? c.accent : c.ink,
                              ),
                            ),
                          ),
                          if (on) Icon(Icons.check, size: 18, color: c.accent),
                        ],
                      ),
                    ),
                  );
                },
              ),
            ),
          ],
        ),
      ),
    );
  }
}

class _Label extends StatelessWidget {
  final String text;
  const _Label(this.text);

  @override
  Widget build(BuildContext context) => Text(
    text,
    style: const TextStyle(fontSize: 14.5, fontWeight: FontWeight.w600),
  );
}

class _Bordered extends StatelessWidget {
  final Widget child;
  const _Bordered({required this.child});

  @override
  Widget build(BuildContext context) => Container(
    width: double.infinity,
    padding: const EdgeInsets.all(Gap.lg),
    decoration: BoxDecoration(
      borderRadius: R.block,
      border: Border.all(color: context.colors.border, width: 1.5),
    ),
    child: child,
  );
}

class _Chip extends StatelessWidget {
  final String label;
  final bool selected;
  final VoidCallback onTap;
  final Widget? leading;
  final Widget? trailing;

  const _Chip({
    required this.label,
    required this.selected,
    required this.onTap,
    this.leading,
    this.trailing,
  });

  @override
  Widget build(BuildContext context) {
    final c = context.colors;
    return PressScale.selection(
      onTap: onTap,
      child: AnimatedContainer(
        duration: Motion.base,
        curve: Motion.change,
        // Высота и рамка одинаковые в обоих состояниях: без рамки
        // выбранная кнопка становилась меньше соседних, а кнопка Kaspi с
        // логотипами — выше остальных, и ряд оплаты прыгал по размерам.
        height: 48,
        padding: const EdgeInsets.symmetric(horizontal: 16),
        decoration: BoxDecoration(
          color: selected ? c.panel : c.page,
          borderRadius: R.pill,
          border: Border.all(color: selected ? c.panel : c.border, width: 1.5),
        ),
        child: Row(
          mainAxisSize: MainAxisSize.min,
          children: [
            if (leading != null) ...[leading!, const SizedBox(width: 8)],
            Text(
              label,
              style: TextStyle(
                fontSize: 13.5,
                fontWeight: FontWeight.w600,
                color: selected ? c.surface : c.ink,
              ),
            ),
            if (trailing != null) ...[const SizedBox(width: 8), trailing!],
          ],
        ),
      ),
    );
  }
}

class _AddressRow extends StatelessWidget {
  final SavedAddress address;
  final bool selected;
  final VoidCallback onTap;

  const _AddressRow({
    required this.address,
    required this.selected,
    required this.onTap,
  });

  @override
  Widget build(BuildContext context) {
    final c = context.colors;
    final details = [
      if (address.flat.isNotEmpty) S.flat(address.flat),
      if (address.entrance.isNotEmpty) S.entrance(address.entrance),
      if (address.floor.isNotEmpty) S.floor(address.floor),
    ].join(' · ');

    return PressScale.selection(
      onTap: onTap,
      child: AnimatedContainer(
        duration: Motion.base,
        padding: const EdgeInsets.all(Gap.md),
        decoration: BoxDecoration(
          color: selected ? c.accentSoft : const Color(0x0A0E0D10),
          borderRadius: R.field,
        ),
        child: Row(
          children: [
            Container(
              width: 16,
              height: 16,
              decoration: BoxDecoration(
                shape: BoxShape.circle,
                border: Border.all(
                  color: selected ? c.accent : c.border,
                  width: selected ? 5 : 1.5,
                ),
              ),
            ),
            const SizedBox(width: Gap.md),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(
                    '${address.street}, ${address.house}',
                    style: const TextStyle(
                      fontSize: 13.5,
                      height: 1.2,
                      fontWeight: FontWeight.w600,
                    ),
                  ),
                  if (details.isNotEmpty)
                    Text(
                      details,
                      style: TextStyle(
                        fontSize: 11.5,
                        height: 1.35,
                        color: c.muted,
                      ),
                    ),
                ],
              ),
            ),
          ],
        ),
      ),
    );
  }
}

/// Форма нового адреса: улица, дом, квартира, подъезд, этаж — отдельными
/// полями, как требует хендофф.
class _AddressForm extends StatelessWidget {
  final TextEditingController street;
  final TextEditingController house;
  final TextEditingController flat;
  final TextEditingController entrance;
  final TextEditingController floor;

  const _AddressForm({
    required this.street,
    required this.house,
    required this.flat,
    required this.entrance,
    required this.floor,
  });

  @override
  Widget build(BuildContext context) {
    return Column(
      children: [
        AddressPicker(street: street, house: house),
        const SizedBox(height: Gap.sm),
        FieldCard(
          label: S.flatLabel,
          controller: flat,
          formatters: flatInputFormatters,
          validator: validateFlat,
        ),
        const SizedBox(height: Gap.sm),
        Row(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Expanded(
              child: FieldCard(
                label: S.entranceLabel,
                controller: entrance,
                keyboard: TextInputType.number,
                formatters: entranceInputFormatters,
                validator: validateEntrance,
              ),
            ),
            const SizedBox(width: Gap.sm),
            Expanded(
              child: FieldCard(
                label: S.floorLabel,
                controller: floor,
                // Именно number, без signed: на iOS «signed» открывает
                // клавиатуру с буквами, а фильтр их не пропускает —
                // поле выглядит сломанным.
                keyboard: TextInputType.number,
                formatters: floorInputFormatters,
                validator: validateFloor,
              ),
            ),
          ],
        ),
      ],
    );
  }
}

/// Поле-карточка с подписью сверху: видно, что это ввод, а не текст.

class _ConsentText extends StatelessWidget {
  @override
  Widget build(BuildContext context) {
    final c = context.colors;
    final link = TextStyle(fontSize: 9.5, height: 1.45, color: c.accent);

    return Wrap(
      children: [
        Text(
          S.byTappingYouAgree,
          style: TextStyle(fontSize: 9.5, height: 1.45, color: c.muted),
        ),
        GestureDetector(
          onTap: () => Navigator.push(
            context,
            AppRoute(
              builder: (_) =>
                  LegalDocumentScreen(type: 'OFFER', title: S.publicOffer),
            ),
          ),
          child: Text(S.offerLink, style: link),
        ),
        Text(
          S.and,
          style: TextStyle(fontSize: 9.5, height: 1.45, color: c.muted),
        ),
        GestureDetector(
          onTap: () => Navigator.push(
            context,
            AppRoute(
              builder: (_) =>
                  LegalDocumentScreen(type: 'PRIVACY', title: S.privacyPolicy),
            ),
          ),
          child: Text(S.privacyLink, style: link),
        ),
      ],
    );
  }
}
