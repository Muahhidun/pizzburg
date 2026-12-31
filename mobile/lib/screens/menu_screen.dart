import 'dart:async';
import 'dart:math' as math;
import 'package:flutter/material.dart';
import 'package:flutter/foundation.dart'
    show SynchronousFuture, ValueListenable;
import 'package:flutter/rendering.dart';
import 'package:provider/provider.dart';
import '../api/api_client.dart';
import '../services/analytics.dart';
import '../api/models.dart';
import '../state/cart.dart';
import '../state/favorites.dart';
import '../state/auth.dart';
import '../theme/app_theme.dart';
import '../theme/tokens.dart';
import '../utils/haptics.dart';
import '../widgets/app_promo.dart';
import '../widgets/motion.dart';
import '../widgets/repeat_order_card.dart';
import 'cart_screen.dart';
import 'catalog_header.dart';
import 'catalog_parts.dart';
import 'order_screen.dart';
import 'review_screen.dart';
import 'add_address_screen.dart';
import 'login_screen.dart';
import 'product_screen.dart';
import '../i18n/strings.dart';
import '../widgets/app_route.dart';

/// Каталог — главный экран.
///
/// Категории работают якорями непрерывного скролла, а не фильтром: так
/// человек видит всё меню и может листать, а чипсы лишь подсказывают, где
/// он сейчас. Хендофф прямо рекомендует этот вариант.
class MenuScreen extends StatefulWidget {
  /// Прокрутка каталога. Владелец — оболочка приложения: ей нужно уметь
  /// вернуть список наверх по тапу на активную вкладку и по статус-бару.
  final ScrollController? controller;

  const MenuScreen({super.key, this.controller});

  @override
  State<MenuScreen> createState() => _MenuScreenState();
}

/// Всё, что нужно каталогу за один заход
class _CatalogData {
  final MenuResponse menu;
  final Availability availability;
  final LastOrder? lastOrder;
  final List<SavedAddress> addresses;

  /// Заказ, который прямо сейчас готовится или едет
  final Map<String, dynamic>? activeOrder;

  const _CatalogData({
    required this.menu,
    required this.availability,
    this.lastOrder,
    this.addresses = const [],
    this.activeOrder,
  });
}

const _activeStatuses = {'NEW', 'ACCEPTED', 'COOKING', 'READY', 'ON_WAY'};

Map<String, String> get _stageLabels => {
  // NEW означает, что Poster ещё не подтвердил заказ. Называть
  // его «отправленным на кухню» рано: клиент читает это как
  // подтверждение. Карточка в каталоге и экран заказа должны говорить
  // одно и то же.
  'NEW': S.statusNew,
  'ACCEPTED': S.statusAccepted,
  'COOKING': S.statusCooking,
  'READY': S.statusReady,
  'ON_WAY': S.statusOnWay,
};

sealed class _Row {
  const _Row();
}

class _HeaderRow extends _Row {
  final String categoryId;
  final String title;
  const _HeaderRow(this.categoryId, this.title);
}

/// Первая позиция категории во всю ширину (DECISIONS §12.27)
class _HeroRow extends _Row {
  final String categoryId;
  final Product product;
  const _HeroRow(this.categoryId, this.product);
}

/// Ряд сетки: от двух карточек на телефоне до четырёх на компьютере.
/// В последнем ряду их может быть меньше — тогда остаются пустые ячейки.
class _PairRow extends _Row {
  final String categoryId;
  final List<Product> items;
  const _PairRow(this.categoryId, this.items);
}

/// Сколько карточек в ряду при данной ширине контента. Карточка держит
/// примерно телефонный размер: на планшете их три, на компьютере четыре,
/// а не две растянутые на весь монитор.
int menuColumns(double width) => width < 600
    ? 2
    : width < 900
    ? 3
    : 4;

/// Высота закреплённой строки категорий: поля по 12 вокруг тап-зоны 44.
const _chipsExtent = Hit.min + Gap.md * 2;
const _categoryTitleHeight = 58.0;

/// Высота строки в результатах поиска — там список остался списком
const _productRowHeight = 101.0;

/// Промежуток между рядами сетки
const _gridGap = Gap.md;

/// Колонки компьютерной раскладки по бокам меню
const _sidebarWidth = 210.0;
const _cartPanelWidth = 370.0;

class _MenuScreenState extends State<MenuScreen> {
  late Future<_CatalogData> _future;

  /// Контроллер приходит от оболочки, чтобы она умела возвращать каталог
  /// наверх по тапу на вкладку и по статус-бару. Свой заводим только когда
  /// экран открыт сам по себе — например в тестах.
  ScrollController? _ownedController;
  ScrollController get _listController =>
      widget.controller ?? (_ownedController ??= ScrollController());

  /// На сколько список оттянут вниз за свой верх, px.
  ///
  /// При оттягивании CustomScrollView открывает то, что под ним, а под ним
  /// белый Scaffold — и из-под чёрного хедера выезжает белая полоса.
  /// Закрываем ровно образовавшуюся щель: её высота и есть перетяг.
  /// Прямоугольник фиксированной высоты тут не годится — прокрученный
  /// список прозрачен, и чёрное просвечивало бы между строк.
  final _overscroll = ValueNotifier<double>(0);

  /// Кнопка «наверх» на компьютере: у мыши нет жеста статус-бара
  final _showTop = ValueNotifier<bool>(false);

  /// Компьютерная раскладка (см. [WideLayout]); запоминаем в build, чтобы
  /// знать её и в обработчике прокрутки
  bool _desktop = false;
  final _chipsController = ScrollController();

  /// Маркер начала списка товаров и его позиция в прокрутке.
  ///
  /// Смещения категорий копятся от нуля, а сам список начинается ниже
  /// шапки, режима и поиска. Высота этого блока не константа — она зависит
  /// от блока повтора и карточки активного заказа, — поэтому измеряем её
  /// по факту, а не считаем.
  final _listAnchorKey = GlobalKey();
  double _listTop = 0;

  /// Строка категорий в потоке и её позиция: как только она уходит под верх
  /// экрана, её подхватывает плавающий островок.
  final _chipsAnchorKey = GlobalKey();
  double _chipsTop = 0;
  bool _chipsFloating = false;

  /// У островка свой контроллер горизонтальной прокрутки: тот же самый
  /// нельзя — один ScrollController не обслуживает два живых списка.
  final _floatingChipsController = ScrollController();

  final List<_Row> _rows = [];
  final Map<String, double> _offsets = {};
  List<MenuCategory> _categories = [];
  String? _activeCategory;
  bool _programmaticScroll = false;

  /// Доставка или самовывоз — выбирают в корзине (OrderMode), шапка
  /// только показывает: «Доставим на …» или «Заберёте из …». Пока не
  /// выбирали — адрес доставки, как раньше.
  String get _mode =>
      _deliveryOff ? 'PICKUP' : (OrderMode.value.value ?? 'DELIVERY');
  bool _deliveryOff = false;
  int _attempt = 1;
  MenuResponse? _menu;
  final _search = TextEditingController();
  String _query = '';

  /// Поиск пишем не на каждую букву, а когда человек остановился: иначе
  /// «пицца» превратится в пять событий, из которых четыре — обрывки.
  Timer? _searchLog;

  /// Активный заказ держим отдельно от загрузки каталога.
  ///
  /// Каталог живёт в IndexedStack и грузится один раз, а заказ появляется
  /// и меняется уже после: оформили — должна возникнуть карточка, кассир
  /// отметила нехватку — на ней должно появиться «Нужен ваш ответ».
  /// Внутри FutureBuilder этого не видно, потому что запрос не повторяется.
  Map<String, dynamic>? _activeOrder;
  Timer? _activeOrderTimer;

  /// Заказ, по которому ждём отзыв (DECISIONS §12.23). Пуш можно
  /// смахнуть, и тогда анкета исчезнет навсегда, — поэтому просьба живёт
  /// ещё и здесь, в том месте, куда человек и так заходит.
  Map<String, dynamic>? _pendingReview;

  /// Есть ли заказ, о котором стоит спросить впечатления
  Future<void> _refreshPendingReview(ApiClient api) async {
    try {
      final pending = await api.pendingReview();
      if (!mounted) return;
      if (pending?['id'] != _pendingReview?['id']) {
        setState(() => _pendingReview = pending);
      }
    } catch (_) {
      // Не критично: блок просто не появится до следующего круга
    }
  }

  /// id адреса, выбранного человеком; null — берём первый сохранённый
  String? _selectedAddressId;

  /// Когда каталог последний раз пришёл с сервера
  DateTime? _loadedAt;
  late final AppLifecycleListener _lifecycle;

  void _onOrderMode() {
    if (mounted) setState(() {});
  }

  @override
  void initState() {
    super.initState();
    _future = _load();
    // Приложение может провисеть в памяти всю ночь: утром без этого
    // главный экран показал бы ночное «Сейчас закрыто» и вчерашний
    // стоп-лист. Вернулись спустя пару минут — тихо перечитываем.
    _lifecycle = AppLifecycleListener(onResume: _refreshIfStale);
    _listController.addListener(_onScroll);
    LastPlacedOrder.revision.addListener(_refreshActiveOrder);
    SelectedAddress.revision.addListener(_reloadSelectedAddress);
    OrderMode.value.addListener(_onOrderMode);
    _reloadSelectedAddress();
    // Вопрос о нехватке появляется, пока человек уже на главном, и ждать
    // его пять минут молча нельзя — карточка должна успеть измениться.
    _activeOrderTimer = Timer.periodic(
      const Duration(seconds: 30),
      (_) => _refreshActiveOrder(),
    );
  }

  Future<void> _reloadSelectedAddress() async {
    final id = await SelectedAddress.get();
    if (mounted && id != _selectedAddressId) {
      setState(() => _selectedAddressId = id);
    }
  }

  /// Перечитывает активный заказ, не трогая каталог
  Future<void> _refreshActiveOrder() async {
    // Клиента берём до первого await: после него виджет мог уйти с экрана
    final api = context.read<ApiClient>();
    unawaited(_refreshPendingReview(api));
    final remembered = await LastPlacedOrder.restore();
    if (remembered == null) {
      if (mounted && _activeOrder != null) setState(() => _activeOrder = null);
      return;
    }
    try {
      final status = await api.orderStatus(remembered.$1);
      if (!mounted) return;
      if (_activeStatuses.contains(status['status']?.toString())) {
        setState(() => _activeOrder = status);
      } else {
        await LastPlacedOrder.forget();
        if (mounted) setState(() => _activeOrder = null);
      }
    } catch (_) {
      // заказ мог быть удалён — оставляем как есть до следующего круга
    }
  }

  Future<void> _refreshIfStale() async {
    final at = _loadedAt;
    if (at == null ||
        DateTime.now().difference(at) < const Duration(minutes: 2)) {
      return;
    }
    try {
      final data = await _load();
      if (!mounted) return;
      // Готовое значение без «ожидания»: FutureBuilder не мигнёт
      // скелетоном, а просто перерисует каталог с новыми данными
      setState(() {
        _rows.clear();
        _offsets.clear();
        _future = SynchronousFuture(data);
      });
    } catch (_) {
      // Нет сети — остаёмся на том, что уже показано
    }
  }

  @override
  void dispose() {
    _lifecycle.dispose();
    LastPlacedOrder.revision.removeListener(_refreshActiveOrder);
    SelectedAddress.revision.removeListener(_reloadSelectedAddress);
    OrderMode.value.removeListener(_onOrderMode);
    _activeOrderTimer?.cancel();
    _overscroll.dispose();
    _showTop.dispose();
    // Чужой контроллер не наш, его закроет оболочка
    _listController.removeListener(_onScroll);
    _ownedController?.dispose();
    _chipsController.dispose();
    _floatingChipsController.dispose();
    _searchLog?.cancel();
    _search.dispose();
    super.dispose();
  }

  /// Записать поиск через паузу после последней буквы.
  ///
  /// Нас интересует не набор, а результат — и особенно результат пустой:
  /// «искал и не нашёл» видно только отсюда, в заказах этого нет.
  void _logSearchLater(MenuResponse menu) {
    _searchLog?.cancel();
    _searchLog = Timer(const Duration(milliseconds: 900), () {
      final q = _query.trim();
      if (q.length < 2 || !mounted) return;
      context.read<Analytics>().log(Ev.search, {
        'query': q,
        'results': _found(menu).length,
      });
    });
  }

  /// Ищем и по названию, и по составу: человек чаще помнит «с халапеньо»,
  /// чем точное имя блюда.
  List<Product> _found(MenuResponse menu) {
    final q = _query.trim().toLowerCase();
    if (q.isEmpty) return const [];
    return [
      for (final category in menu.categories)
        for (final product in category.products)
          if (product.name.toLowerCase().contains(q) ||
              product.description.toLowerCase().contains(q))
            product,
    ];
  }

  Future<_CatalogData> _load() async {
    final api = context.read<ApiClient>();
    final auth = context.read<AuthState>();

    // Меню и режим — обязательные; повтор и адреса нужны только вошедшим
    // и не должны ронять экран, если не пришли.
    final menu = await api.fetchMenu();
    final availability = await api.fetchAvailability();
    // Меню пришло — значит, сеть есть: если запускались без неё, сейчас
    // самое время вернуть вход, иначе адреса и повтор не загрузятся.
    await auth.resumeSession();
    final authed = auth.isAuthenticated;
    LastOrder? last;
    List<SavedAddress> addresses = const [];
    if (authed) {
      try {
        last = await api.fetchLastOrder();
        addresses = await api.fetchAddresses();
      } catch (_) {
        // блок повтора просто не покажем
      }
    }
    // Активный заказ ищем и для гостя: id последнего заказа сохранён на
    // устройстве, иначе после оформления вернуться к статусу было бы нельзя.
    Map<String, dynamic>? active;
    final remembered = await LastPlacedOrder.restore();
    if (remembered != null) {
      try {
        final status = await api.orderStatus(remembered.$1);
        if (_activeStatuses.contains(status['status']?.toString())) {
          active = status;
        } else {
          await LastPlacedOrder.forget();
        }
      } catch (_) {
        // заказ мог быть удалён — блок просто не покажем
      }
    }

    _menu = menu;
    _activeOrder = active;
    _deliveryOff = !availability.deliveryAvailable;
    _loadedAt = DateTime.now();
    return _CatalogData(
      menu: menu,
      availability: availability,
      lastOrder: last,
      addresses: addresses,
      activeOrder: active,
    );
  }

  void _retry() {
    setState(() {
      _attempt++;
      _rows.clear();
      _offsets.clear();
      _future = _load();
    });
  }

  /// Высоты рядов сетки: считаются один раз при построении и хранятся,
  /// потому что по ним же список ищет начало категории. Меряй ряд по
  /// содержимому — и переход по чипсу начнёт промахиваться.
  double _cardHeight = 0;
  double _heroHeight = 0;

  /// Ширина, под которую посчитаны ряды. Окно браузера меняет размер на
  /// ходу, телефон поворачивается — тогда ряды строятся заново.
  double _rowsWidth = 0;
  int _columns = 2;

  void _openProduct(Product product) {
    if (_desktop) {
      showProductDialog(context, product);
      return;
    }
    Navigator.push(
      context,
      AppRoute(
        builder: (_) =>
            ProductScreen(product: product, inStopList: !product.isAvailable),
      ),
    );
  }

  /// Товар с выбором нельзя добавить одним тапом: сначала нужно собрать
  /// состав, иначе в кассу уедет заказ без обязательного модификатора.
  void _addToCart(Product product) {
    if (product.hasChoices) {
      _openProduct(product);
      return;
    }
    context.read<Cart>().add(product);
  }

  /// Ширина колонки меню. На компьютере это середина между категориями
  /// и корзиной, а не всё окно: по окну ряды выходили вдвое выше карточек.
  double _viewWidth(BuildContext context) {
    final window = MediaQuery.sizeOf(context).width;
    if (!WideLayout.of(context)) return window;
    return math.min(window, kAppMaxWidth) - _sidebarWidth - _cartPanelWidth;
  }

  /// Ширина карточки в сетке при текущей ширине экрана
  double _cardWidth(BuildContext context) {
    final content = _viewWidth(context) - Gap.screen * 2;
    return (content - _gridGap * (_columns - 1)) / _columns;
  }

  /// Высоты рядов зависят от ширины экрана, поэтому строим их с контекстом
  /// на руках, а не при загрузке меню.
  void _buildRows(BuildContext context, MenuResponse menu) {
    final width = _viewWidth(context);
    if (_rows.isNotEmpty && width == _rowsWidth) return;
    _rows.clear();
    _offsets.clear();
    _rowsWidth = width;
    _columns = menuColumns(width - Gap.screen * 2);
    _categories = menu.categories;

    final card = _cardWidth(context);
    // Внутренние поля карточки по 8 с каждой стороны — фото уже их
    final photo = (card - Gap.sm * 2) / kCardPhotoRatio;
    final cardHeight = photo + kCardTextHeight;
    _cardHeight = cardHeight;
    final heroPhoto =
        (_viewWidth(context) - Gap.screen * 2 - Gap.sm * 2) / kHeroPhotoRatio;
    final heroHeight = heroPhoto + kHeroTextHeight;
    _heroHeight = heroHeight;

    var offset = 0.0;
    for (final category in menu.categories) {
      _offsets[category.id] = offset;
      _rows.add(_HeaderRow(category.id, category.name));
      offset += _categoryTitleHeight;

      final products = [...category.products];
      // Крупной делаем первый хит категории. Нет хита — нет и крупной
      // карточки: назначать её первой попавшейся значит обещать людям
      // особенное там, где его нет.
      //
      // Крупная карточка — телефонный приём: на широком экране она
      // растянулась бы на весь монитор, там хит просто стоит в сетке
      // со своей плашкой.
      final heroAt = _columns == 2 && !_desktop
          ? products.indexWhere((p) => p.isHit)
          : -1;
      if (heroAt >= 0) {
        _rows.add(_HeroRow(category.id, products.removeAt(heroAt)));
        offset += heroHeight + _gridGap;
      }
      for (var i = 0; i < products.length; i += _columns) {
        _rows.add(
          _PairRow(
            category.id,
            products.sublist(i, (i + _columns).clamp(0, products.length)),
          ),
        );
        offset += cardHeight + _gridGap;
      }
    }
    _activeCategory ??= menu.categories.isEmpty
        ? null
        : menu.categories.first.id;
  }

  /// Сколько сверху занято закреплёнными слоями: под ними список не виден,
  /// поэтому и заголовок категории должен вставать ровно под ними.
  /// Низ плавающего островка: под ним список не виден, поэтому заголовок
  /// категории при переходе должен вставать ровно под ним.
  double _pinnedTop() {
    // На компьютере над списком ничего не плавает: категории слева
    if (_desktop) return Gap.md;
    final top = MediaQuery.paddingOf(context).top + Gap.sm;
    if (_query.trim().isNotEmpty) return top;
    return top + Hit.min + Gap.sm * 2 + Gap.md;
  }

  double? _offsetOf(GlobalKey key) {
    final box = key.currentContext?.findRenderObject();
    if (box is! RenderBox || !box.hasSize) return null;
    final viewport = RenderAbstractViewport.maybeOf(box);
    if (viewport == null) return null;
    final top = viewport.getOffsetToReveal(box, 0).offset;
    return top.isFinite ? top : null;
  }

  void _measureListTop() {
    final top = _offsetOf(_listAnchorKey);
    if (top != null && (top - _listTop).abs() > 0.5) _listTop = top;
    final chips = _offsetOf(_chipsAnchorKey);
    if (chips != null && (chips - _chipsTop).abs() > 0.5) _chipsTop = chips;
  }

  void _onScroll() {
    _overscroll.value = math.max(0, -_listController.offset);
    _showTop.value = _listController.offset > 900;
    if (_programmaticScroll || _categories.isEmpty) return;
    _measureListTop();
    final offset = _listController.offset - _listTop + _pinnedTop() + 1;
    var current = _categories.first.id;
    for (final category in _categories) {
      if ((_offsets[category.id] ?? 0) <= offset) {
        current = category.id;
      } else {
        break;
      }
    }
    // Островок поднимается ровно тогда, когда строка из потока уходит под
    // его собственное место — иначе на экране было бы две одинаковых строки.
    final floating =
        _chipsTop > 0 &&
        _listController.offset > _chipsTop - MediaQuery.paddingOf(context).top;
    if (floating != _chipsFloating) setState(() => _chipsFloating = floating);

    if (current != _activeCategory) {
      setState(() => _activeCategory = current);
      _scrollChipsTo(current);
    }
  }

  void _scrollChipsTo(String categoryId) {
    final index = _categories.indexWhere((c) => c.id == categoryId);
    if (index < 0) return;
    // Обе строки — в потоке и в островке — держим на одной позиции: между
    // ними переключаются прокруткой, и разъехавшиеся якоря сбивали бы.
    for (final controller in [_chipsController, _floatingChipsController]) {
      if (!controller.hasClients) continue;
      controller.animateTo(
        (index * 110.0 - 60).clamp(0.0, controller.position.maxScrollExtent),
        duration: Motion.base,
        curve: Motion.change,
      );
    }
  }

  Future<void> _jumpToCategory(String categoryId) async {
    final offset = _offsets[categoryId];
    if (offset == null || !_listController.hasClients) return;
    setState(() {
      _activeCategory = categoryId;
      _programmaticScroll = true;
    });
    _scrollChipsTo(categoryId);
    _measureListTop();
    await _listController.animateTo(
      (_listTop + offset - _pinnedTop()).clamp(
        0.0,
        _listController.position.maxScrollExtent,
      ),
      duration: Motion.page,
      curve: Motion.enter,
    );
    _programmaticScroll = false;
  }

  /// Подпись справа в шапке.
  ///
  /// Времени доставки бэкенд пока не считает, а выдуманные «35 мин» — прямой
  /// путь к скандалу: человек оформит предзаказ на через час и предъявит
  /// цифру из шапки. Поэтому показываем то, что знаем точно, — режим
  /// получения и часы работы, а не обещание срока.
  /// Значок справа от адреса — это **состояние заведения**, а не режим.
  ///
  /// Раньше он подменялся словами «доставка» и «самовывоз», когда сказать
  /// было нечего, и дублировал переключатель под ним: выбран самовывоз —
  /// и в кнопке «Самовывоз», и в значке «самовывоз». Пустая строка значит
  /// «сказать нечего» — тогда значок не рисуем вовсе, а не занимаем место
  /// повтором того, что уже видно.
  String _eta(Availability a) {
    if (!a.isOpenNow) return S.closedShort;
    if (_mode == 'DELIVERY' && !a.deliveryAvailable) return S.pickupOnlyShort;
    final hours = a.todayHours;
    if (hours.isNotEmpty && hours.first.length == 2) {
      return S.until(hours.first[1]);
    }
    return '';
  }

  String _addressLabel(_CatalogData data) {
    if (_mode == 'PICKUP') return S.pickupPointShort;
    if (data.addresses.isEmpty) return S.specifyAddress;
    final chosen = data.addresses.firstWhere(
      (a) => a.id == _selectedAddressId,
      orElse: () => data.addresses.first,
    );
    return '${chosen.street}, ${chosen.house}';
  }

  /// Выбор адреса с главного экрана.
  ///
  /// Здесь и выбор из сохранённых, и добавление нового. Точка входа
  /// вторая — та же есть в оформлении, — и это осознанно: человек,
  /// который первым делом хочет сменить адрес, не должен для этого
  /// набирать корзину. Ввод при этом один и тот же виджет, двух
  /// реализаций нет.
  Future<void> _pickAddress(List<SavedAddress> addresses) async {
    // Адреса хранятся в профиле. Гость раньше заполнял всю форму и только
    // на «Сохранить» узнавал, что нужен вход, — набранное пропадало.
    // Теперь сначала вход, потом сразу его сохранённые адреса или форма.
    if (!context.read<AuthState>().isAuthenticated) {
      final signedIn = await Navigator.push<bool>(
        context,
        AppRoute(builder: (_) => const LoginScreen()),
      );
      if (!mounted || signedIn != true) return;
      final fresh = _future = _load();
      setState(() {
        _attempt++;
        _rows.clear();
        _offsets.clear();
      });
      final _CatalogData data;
      try {
        data = await fresh;
      } catch (_) {
        // Каталог сам покажет экран «нет связи» с кнопкой повтора
        return;
      }
      if (!mounted) return;
      addresses = data.addresses;
      if (addresses.isEmpty) {
        final added = await Navigator.push<bool>(
          context,
          AppRoute(builder: (_) => const AddAddressScreen()),
        );
        if (added == true) _retry();
        return;
      }
    }
    if (!mounted) return;
    final picked = await showModalBottomSheet<String>(
      context: context,
      backgroundColor: Colors.transparent,
      builder: (_) => _AddressSheet(
        addresses: addresses,
        selectedId:
            _selectedAddressId ??
            (addresses.isNotEmpty ? addresses.first.id : ''),
      ),
    );
    if (!mounted || picked == null) return;
    if (picked == _addNewAddress) {
      final added = await Navigator.push<bool>(
        context,
        AppRoute(builder: (_) => const AddAddressScreen()),
      );
      if (added == true) _retry(); // перечитываем список адресов
      return;
    }
    await SelectedAddress.set(picked);
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    // Сердечки показываем только вошедшим: избранное хранится на сервере,
    // и гостю кнопка обещала бы сохранение, которого не будет.
    final favorites = context.watch<Favorites>();
    final authed = context.watch<AuthState>().isAuthenticated;
    final desktop = _desktop = WideLayout.of(context);
    return Scaffold(
      backgroundColor: colors.page,
      body: FutureBuilder<_CatalogData>(
        future: _future,
        builder: (context, snapshot) {
          if (snapshot.connectionState != ConnectionState.done) {
            return const SafeArea(top: false, child: CatalogSkeleton());
          }
          if (snapshot.hasError) {
            return SafeArea(
              child: CatalogError(
                message: snapshot.error.toString(),
                attempt: _attempt,
                onRetry: _retry,
              ),
            );
          }

          final data = snapshot.data!;
          _buildRows(context, data.menu);

          // top: false — хедер сам заходит под статус-бар и красит его
          final catalog = SafeArea(
            top: false,
            bottom: false,
            child: Stack(
              children: [
                // Чёрное «дно» под хедером: видно только когда список
                // оттянут вниз. Иначе из-под хедера выезжает белый Scaffold.
                ValueListenableBuilder<double>(
                  valueListenable: _overscroll,
                  builder: (context, gap, _) => Positioned(
                    top: 0,
                    left: 0,
                    right: 0,
                    height: gap,
                    child: ColoredBox(color: colors.accent),
                  ),
                ),
                CustomScrollView(
                  controller: _listController,
                  slivers: [
                    SliverToBoxAdapter(
                      child: CatalogHeader(
                        addressLabel: _addressLabel(data),
                        onAddressTap: _mode == 'PICKUP'
                            ? null
                            : () => _pickAddress(data.addresses),
                        etaLabel: _eta(data.availability),
                        mode: _mode,
                        availability: data.availability,
                        compact: desktop,
                        activeOrderBlock: _activeOrder == null
                            ? null
                            : _ActiveOrderCard(
                                order: _activeOrder!,
                                onTap: () => Navigator.push(
                                  context,
                                  AppRoute(
                                    builder: (_) => OrderScreen(
                                      order: CreatedOrder(
                                        id: _activeOrder!['id'].toString(),
                                        number: (_activeOrder!['number'] as num)
                                            .toInt(),
                                        total:
                                            (_activeOrder!['total'] as num?)
                                                ?.toInt() ??
                                            0,
                                        pointsSpent: 0,
                                      ),
                                    ),
                                  ),
                                ),
                              ),
                        reviewBlock: _pendingReview == null
                            ? null
                            : _ReviewPrompt(
                                onTap: () async {
                                  // Клиента берём до перехода: после
                                  // возврата контекст уже не наш
                                  final api = context.read<ApiClient>();
                                  await Navigator.push(
                                    context,
                                    AppRoute(
                                      builder: (_) => ReviewScreen(
                                        orderId: _pendingReview!['id']
                                            .toString(),
                                        orderNumber:
                                            (_pendingReview!['number'] as num)
                                                .toInt(),
                                      ),
                                    ),
                                  );
                                  await _refreshPendingReview(api);
                                },
                              ),
                        // Блок повтора прячем, когда заведение закрыто:
                        // предлагать действие, которое сейчас не выполнить,
                        // хуже, чем не предлагать.
                        repeatBlock:
                            data.lastOrder != null &&
                                data.availability.isOpenNow
                            ? RepeatOrderCard(
                                order: data.lastOrder!,
                                menu: _menu,
                                onDark: !desktop,
                                onRepeated: _openCart,
                              )
                            : null,
                      ),
                    ),
                    // Переключатель на белом фоне, как в прототипе: внутри
                    // тёмного хедера выбранная половина сливалась с фоном.
                    // Пара кнопок «Доставка / Самовывоз» убрана: она занимала
                    // целую строку и дублировала значок в шапке, где способ
                    // получения теперь и переключается.
                    SliverToBoxAdapter(
                      child: Padding(
                        padding: const EdgeInsets.fromLTRB(
                          Gap.screen,
                          Gap.md,
                          Gap.screen,
                          0,
                        ),
                        child: MenuSearch(
                          controller: _search,
                          onChanged: (v) {
                            setState(() => _query = v);
                            _logSearchLater(data.menu);
                          },
                          onClear: () => setState(() {
                            _search.clear();
                            _query = '';
                          }),
                        ),
                      ),
                    ),
                    // Пока идёт поиск, категории не нужны: они относятся
                    // к полному меню, а не к результатам.
                    // На компьютере категории стоят колонкой слева
                    if (_query.trim().isEmpty && !desktop)
                      SliverToBoxAdapter(
                        child: SizedBox(
                          key: _chipsAnchorKey,
                          height: _chipsExtent,
                          child: Center(
                            child: CategoryChips(
                              categories: _categories,
                              activeId: _activeCategory,
                              controller: _chipsController,
                              onTap: _jumpToCategory,
                            ),
                          ),
                        ),
                      ),
                    // Нулевой маркер начала списка: от него считаются якоря.
                    // Высоту шапки заранее знать нельзя — она зависит от
                    // блока повтора и активного заказа.
                    SliverToBoxAdapter(
                      child: SizedBox(key: _listAnchorKey, height: 0),
                    ),
                    if (_query.trim().isNotEmpty)
                      SliverPadding(
                        padding: EdgeInsets.fromLTRB(
                          Gap.screen,
                          Gap.md,
                          Gap.screen,
                          _bottomSpace(context),
                        ),
                        sliver: Builder(
                          builder: (context) {
                            final found = _found(data.menu);
                            if (found.isEmpty) {
                              return SliverToBoxAdapter(
                                child: SearchEmpty(
                                  query: _query.trim(),
                                  onClear: () => setState(() {
                                    _search.clear();
                                    _query = '';
                                  }),
                                ),
                              );
                            }
                            return SliverList.builder(
                              itemCount: found.length,
                              itemBuilder: (context, index) {
                                final product = found[index];
                                return SizedBox(
                                  height: _productRowHeight,
                                  child: Consumer<Cart>(
                                    builder: (context, cart, _) => ProductRow(
                                      product: product,
                                      inStopList: !product.isAvailable,
                                      favorite: authed
                                          ? favorites.contains(product.id)
                                          : null,
                                      onToggleFavorite: () =>
                                          _toggleFavorite(product.id),
                                      inCart: cart.qtyOf(product),
                                      onRemove: () =>
                                          cart.decrementProduct(product),
                                      onTap: () => _openProduct(product),
                                      onAdd: () => _addToCart(product),
                                    ),
                                  ),
                                );
                              },
                            );
                          },
                        ),
                      )
                    else
                      SliverPadding(
                        padding: EdgeInsets.fromLTRB(
                          Gap.screen,
                          Gap.sm,
                          Gap.screen,
                          _bottomSpace(context),
                        ),
                        sliver: SliverList.builder(
                          itemCount: _rows.length,
                          itemBuilder: (context, index) {
                            final row = _rows[index];
                            if (row is _HeaderRow) {
                              return SizedBox(
                                height: _categoryTitleHeight,
                                child: Align(
                                  alignment: Alignment.bottomLeft,
                                  child: Padding(
                                    padding: const EdgeInsets.only(
                                      bottom: Gap.md,
                                    ),
                                    child: Text(
                                      row.title,
                                      style: Theme.of(
                                        context,
                                      ).textTheme.headlineMedium,
                                    ),
                                  ),
                                ),
                              );
                            }
                            final authedNow = authed;
                            Widget tile(Product product) => Consumer<Cart>(
                              builder: (context, cart, _) => ProductCard(
                                product: product,
                                inStopList: !product.isAvailable,
                                favorite: authedNow
                                    ? favorites.contains(product.id)
                                    : null,
                                onToggleFavorite: () =>
                                    _toggleFavorite(product.id),
                                inCart: cart.qtyOf(product),
                                onRemove: () => cart.decrementProduct(product),
                                onTap: () => _openProduct(product),
                                onAdd: () => _addToCart(product),
                              ),
                            );

                            if (row is _HeroRow) {
                              return StaggeredEntrance(
                                index: index,
                                child: Padding(
                                  padding: const EdgeInsets.only(
                                    bottom: _gridGap,
                                  ),
                                  child: SizedBox(
                                    height: _heroHeight,
                                    child: Consumer<Cart>(
                                      builder: (context, cart, _) =>
                                          ProductHero(
                                            product: row.product,
                                            inStopList:
                                                !row.product.isAvailable,
                                            favorite: authedNow
                                                ? favorites.contains(
                                                    row.product.id,
                                                  )
                                                : null,
                                            onToggleFavorite: () =>
                                                _toggleFavorite(row.product.id),
                                            inCart: cart.qtyOf(row.product),
                                            onRemove: () => cart
                                                .decrementProduct(row.product),
                                            onTap: () =>
                                                _openProduct(row.product),
                                            onAdd: () =>
                                                _addToCart(row.product),
                                          ),
                                    ),
                                  ),
                                ),
                              );
                            }

                            final pair = row as _PairRow;
                            return StaggeredEntrance(
                              index: index,
                              child: Padding(
                                padding: const EdgeInsets.only(
                                  bottom: _gridGap,
                                ),
                                child: SizedBox(
                                  height: _cardHeight,
                                  child: Row(
                                    crossAxisAlignment:
                                        CrossAxisAlignment.stretch,
                                    children: [
                                      // Пустые ячейки вместо растянутых
                                      // карточек: последняя позиция не должна
                                      // становиться шире соседей
                                      for (var c = 0; c < _columns; c++) ...[
                                        if (c > 0)
                                          const SizedBox(width: _gridGap),
                                        Expanded(
                                          child: c < pair.items.length
                                              ? tile(pair.items[c])
                                              : const SizedBox.shrink(),
                                        ),
                                      ],
                                    ],
                                  ),
                                ),
                              ),
                            );
                          },
                        ),
                      ),
                  ],
                ),
                Positioned(
                  top: MediaQuery.paddingOf(context).top + Gap.sm,
                  left: Gap.lg,
                  right: Gap.lg,
                  child: GlassChipsBar(
                    visible: _chipsFloating && !desktop,
                    child: CategoryChips(
                      categories: _categories,
                      activeId: _activeCategory,
                      controller: _floatingChipsController,
                      onTap: _jumpToCategory,
                    ),
                  ),
                ),
                if (desktop)
                  Positioned(
                    right: Gap.screen,
                    bottom: Gap.blockWide,
                    child: _ScrollTopButton(
                      visible: _showTop,
                      onTap: () => _listController.animateTo(
                        0,
                        duration: Motion.page,
                        curve: Motion.enter,
                      ),
                    ),
                  ),
              ],
            ),
          );
          if (!desktop) return catalog;
          return _DesktopFrame(
            sidebar: _CategorySidebar(
              categories: _categories,
              activeId: _activeCategory,
              onTap: _jumpToCategory,
            ),
            catalog: catalog,
          );
        },
      ),
    );
  }

  /// Ошибку показываем, но состояние не откатываем руками: этим занимается
  /// сам `Favorites`, иначе сердце дважды дёрнется.
  Future<void> _toggleFavorite(String productId) async {
    try {
      await context.read<Favorites>().toggle(productId);
    } catch (_) {
      if (!mounted) return;
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(S.saveFailed)));
    }
  }

  /// Низ каталога занят стеклянным баром. Отдельной кнопки корзины над ним
  /// больше нет — сумма живёт внутри самого бара, — поэтому запас снизу
  /// стал ровно на её высоту меньше.
  double _bottomSpace(BuildContext context) => Gap.navBarSpace(context);

  void _openCart() {
    Haptics.tap();
    Navigator.push(context, AppRoute(builder: (_) => const CartScreen()));
  }
}

/// Активный заказ в шапке каталога: статус, номер и сумма одним тапом.
class _ActiveOrderCard extends StatelessWidget {
  final Map<String, dynamic> order;
  final VoidCallback onTap;

  const _ActiveOrderCard({required this.order, required this.onTap});

  @override
  Widget build(BuildContext context) {
    final c = context.colors;
    final status = order['deliveryReady'] == true
        ? 'READY'
        : order['status']?.toString() ?? 'NEW';
    // Нехватка позиции ждать не может: у человека пять минут на ответ, а
    // пуши на iOS у нас не работают вовсе. Карточка на главном — самый
    // надёжный способ, которым он об этом узнает.
    final needsAnswer = order['shortageState'] == 'AWAITING_CUSTOMER';
    return PressScale(
      onTap: onTap,
      scale: 0.985,
      child: Container(
        padding: const EdgeInsets.all(Gap.lg),
        decoration: BoxDecoration(
          // Фон страницы, а не «светлое»: карточка лежит на акцентной
          // шапке, но текст в ней берётся из темы. Оставь тут светлое — в
          // тёмной теме получится светлый текст на светлой карточке.
          color: c.page,
          borderRadius: const BorderRadius.all(Radius.circular(24)),
          border: needsAnswer ? Border.all(color: c.accent, width: 2) : null,
        ),
        child: Row(
          children: [
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                mainAxisSize: MainAxisSize.min,
                children: [
                  Text(
                    needsAnswer
                        ? S.needYourAnswer
                        : (_stageLabels[status] ?? status),
                    style: Theme.of(context).textTheme.bodyLarge?.copyWith(
                      color: needsAnswer ? c.accent : null,
                    ),
                  ),
                  const SizedBox(height: 2),
                  Text(
                    '№ ${order['number']} · ${formatTenge((order['total'] as num?)?.toInt() ?? 0)}',
                    style: Theme.of(context).textTheme.labelMedium,
                  ),
                ],
              ),
            ),
            Icon(Icons.chevron_right, size: 20, color: c.muted),
          ],
        ),
      ),
    );
  }
}

/// Служебное значение: в шите выбран пункт «Добавить новый адрес»
const _addNewAddress = '__add__';

/// Выбор адреса доставки с главного экрана.
///
/// Только переключение между сохранёнными: добавление нового живёт в
/// оформлении, где уже есть поиск улицы с подсказками. Две копии одного
/// ввода означали бы две точки отказа и два места, где чинить.
class _AddressSheet extends StatelessWidget {
  final List<SavedAddress> addresses;
  final String selectedId;

  const _AddressSheet({required this.addresses, required this.selectedId});

  @override
  Widget build(BuildContext context) {
    final c = context.colors;
    return Container(
      padding: const EdgeInsets.fromLTRB(
        Gap.screen,
        Gap.blockWide,
        Gap.screen,
        Gap.blockWide,
      ),
      decoration: BoxDecoration(color: c.page, borderRadius: R.sheetTop),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(
            S.whereToDeliver,
            style: Theme.of(
              context,
            ).textTheme.titleLarge?.copyWith(fontSize: 21),
          ),
          const SizedBox(height: Gap.lg),
          for (final a in addresses)
            Padding(
              padding: const EdgeInsets.only(bottom: Gap.sm),
              child: PressScale.selection(
                onTap: () => Navigator.pop(context, a.id),
                child: AnimatedContainer(
                  duration: Motion.base,
                  width: double.infinity,
                  padding: const EdgeInsets.symmetric(
                    horizontal: Gap.lg,
                    vertical: 14,
                  ),
                  decoration: BoxDecoration(
                    color: a.id == selectedId ? c.panel : c.fillSoft,
                    borderRadius: R.field,
                  ),
                  child: Text(
                    [
                      '${a.street}, ${a.house}',
                      if (a.flat.isNotEmpty) S.flat(a.flat),
                    ].join(' · '),
                    style: TextStyle(
                      fontSize: 13.5,
                      fontWeight: FontWeight.w600,
                      color: a.id == selectedId ? c.surface : c.ink,
                    ),
                  ),
                ),
              ),
            ),
          const SizedBox(height: Gap.sm),
          PressScale(
            onTap: () => Navigator.pop(context, _addNewAddress),
            child: Container(
              width: double.infinity,
              padding: const EdgeInsets.symmetric(vertical: 15),
              alignment: Alignment.center,
              decoration: BoxDecoration(
                borderRadius: R.field,
                border: Border.all(color: c.line),
              ),
              child: Text(
                S.addNewAddress,
                style: TextStyle(
                  fontSize: 13.5,
                  fontWeight: FontWeight.w600,
                  color: c.ink,
                ),
              ),
            ),
          ),
        ],
      ),
    );
  }
}

/// Просьба оценить заказ на главной.
///
/// Светлая карточка на акцентной шапке, как и блок повтора: место одно и
/// то же, меняется только повод.
class _ReviewPrompt extends StatelessWidget {
  final VoidCallback onTap;
  const _ReviewPrompt({required this.onTap});

  @override
  Widget build(BuildContext context) {
    final c = context.colors;
    return PressScale(
      onTap: onTap,
      child: Container(
        padding: const EdgeInsets.all(Gap.lg),
        decoration: BoxDecoration(
          color: c.page,
          borderRadius: const BorderRadius.all(Radius.circular(24)),
        ),
        child: Row(
          children: [
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                mainAxisSize: MainAxisSize.min,
                children: [
                  Text(
                    S.rateLastOrder,
                    style: Theme.of(context).textTheme.bodyLarge,
                  ),
                  const SizedBox(height: 2),
                  Text(
                    S.rateLastOrderHint,
                    style: Theme.of(context).textTheme.labelMedium,
                  ),
                ],
              ),
            ),
            Icon(Icons.chevron_right, size: 20, color: c.muted),
          ],
        ),
      ),
    );
  }
}

/// Компьютер: категории слева, меню посередине, корзина справа.
///
/// Меню получает в MediaQuery ширину своей колонки: по ней оно считает
/// число карточек в ряду и высоты рядов, а не по ширине всего окна.
class _DesktopFrame extends StatelessWidget {
  final Widget sidebar;
  final Widget catalog;

  const _DesktopFrame({required this.sidebar, required this.catalog});

  @override
  Widget build(BuildContext context) {
    final c = context.colors;
    return Center(
      child: ConstrainedBox(
        constraints: const BoxConstraints(maxWidth: kAppMaxWidth),
        child: Row(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            SizedBox(width: _sidebarWidth, child: sidebar),
            Expanded(
              child: LayoutBuilder(
                builder: (context, constraints) {
                  final media = MediaQuery.of(context);
                  return MediaQuery(
                    data: media.copyWith(
                      size: Size(constraints.maxWidth, media.size.height),
                    ),
                    child: catalog,
                  );
                },
              ),
            ),
            SizedBox(
              width: _cartPanelWidth,
              child: Padding(
                padding: const EdgeInsets.fromLTRB(
                  0,
                  Gap.lg,
                  Gap.blockWide,
                  Gap.lg,
                ),
                child: Column(
                  children: [
                    Expanded(
                      child: Container(
                        clipBehavior: Clip.antiAlias,
                        decoration: BoxDecoration(
                          color: c.page,
                          borderRadius: R.block,
                        ),
                        // Рамка поверх содержимого: под ним её углы
                        // перекрывал фон корзины, и скругления пропадали
                        foregroundDecoration: BoxDecoration(
                          borderRadius: R.block,
                          border: Border.all(color: c.border),
                        ),
                        child: LayoutBuilder(
                          builder: (context, constraints) {
                            final media = MediaQuery.of(context);
                            return MediaQuery(
                              data: media.copyWith(
                                size: Size(
                                  constraints.maxWidth,
                                  constraints.maxHeight,
                                ),
                                padding: EdgeInsets.zero,
                                viewPadding: EdgeInsets.zero,
                              ),
                              child: const CartScreen(embedded: true),
                            );
                          },
                        ),
                      ),
                    ),
                    // QR на приложение — под корзиной, всегда на месте.
                    // На низком окне корзине нужна вся высота — тогда без него
                    if (MediaQuery.sizeOf(context).height >= 720)
                      const DesktopAppQr(),
                  ],
                ),
              ),
            ),
          ],
        ),
      ),
    );
  }
}

/// Категории колонкой слева. Стоят на месте, пока меню прокручивается,
/// и подсвечивают ту, что сейчас на экране. Строка чипсов на мониторе
/// не помещалась, а мышью её не прокрутить вбок.
class _CategorySidebar extends StatelessWidget {
  final List<MenuCategory> categories;
  final String? activeId;
  final ValueChanged<String> onTap;

  const _CategorySidebar({
    required this.categories,
    required this.activeId,
    required this.onTap,
  });

  @override
  Widget build(BuildContext context) {
    final c = context.colors;
    return ListView(
      primary: false,
      padding: const EdgeInsets.fromLTRB(
        Gap.blockWide,
        Gap.blockWide,
        0,
        Gap.blockWide,
      ),
      children: [
        Padding(
          padding: const EdgeInsets.fromLTRB(14, 0, 0, Gap.md),
          child: Text(
            S.tabMenu,
            style: Theme.of(context).textTheme.headlineMedium,
          ),
        ),
        for (final category in categories)
          Padding(
            padding: const EdgeInsets.only(bottom: 2),
            child: PressScale.selection(
              scale: 0.98,
              hoverScale: 1.0,
              onTap: () => onTap(category.id),
              // Под курсором — подложка акцента и сдвиг вправо: видно,
              // куда сейчас нажмёшь
              child: HoverBuilder(
                builder: (context, hovered) {
                  final active = category.id == activeId;
                  return AnimatedContainer(
                    duration: Motion.fast,
                    curve: Motion.change,
                    width: double.infinity,
                    padding: EdgeInsets.fromLTRB(
                      hovered && !active ? 20 : 14,
                      11,
                      14,
                      11,
                    ),
                    decoration: BoxDecoration(
                      color: active
                          ? c.accent
                          : hovered
                          ? c.accentSoft
                          : Colors.transparent,
                      borderRadius: R.pill,
                    ),
                    child: Text(
                      category.name,
                      style: TextStyle(
                        fontSize: 15,
                        fontWeight: active || hovered
                            ? FontWeight.w600
                            : FontWeight.w500,
                        color: active
                            ? c.surface
                            : hovered
                            ? c.accent
                            : c.ink,
                      ),
                    ),
                  );
                },
              ),
            ),
          ),
      ],
    );
  }
}

/// «Наверх» в углу меню, когда оно прокручено далеко
class _ScrollTopButton extends StatelessWidget {
  final ValueListenable<bool> visible;
  final VoidCallback onTap;

  const _ScrollTopButton({required this.visible, required this.onTap});

  @override
  Widget build(BuildContext context) {
    final c = context.colors;
    return ValueListenableBuilder<bool>(
      valueListenable: visible,
      builder: (context, shown, _) => IgnorePointer(
        ignoring: !shown,
        child: AnimatedOpacity(
          opacity: shown ? 1 : 0,
          duration: Motion.fast,
          child: PressScale(
            onTap: onTap,
            child: MouseRegion(
              cursor: SystemMouseCursors.click,
              child: Container(
                width: 48,
                height: 48,
                decoration: BoxDecoration(
                  color: c.ink,
                  shape: BoxShape.circle,
                  boxShadow: [
                    BoxShadow(
                      color: c.ink.withValues(alpha: 0.2),
                      blurRadius: 18,
                      offset: const Offset(0, 6),
                    ),
                  ],
                ),
                child: Icon(Icons.arrow_upward, size: 20, color: c.page),
              ),
            ),
          ),
        ),
      ),
    );
  }
}
