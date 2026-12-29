import 'dart:async';

import 'dart:ui';

import 'package:firebase_core/firebase_core.dart';
import 'package:firebase_crashlytics/firebase_crashlytics.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:http/http.dart' as http;
import 'package:provider/provider.dart';
import 'api/api_client.dart';
import 'state/cart.dart';
import 'state/favorites.dart';
import 'screens/app_shell.dart';
import 'state/auth.dart';
import 'services/analytics.dart';
import 'services/app_config.dart';
import 'screens/update_required_screen.dart';
import 'services/push_notifications.dart';
import 'screens/messages_screen.dart';
import 'screens/order_screen.dart';
import 'screens/review_screen.dart';
import 'screens/splash_screen.dart';
import 'api/models.dart';
import 'state/theme.dart';
import 'i18n/lang.dart';
import 'theme/themes.dart';
import 'theme/app_theme.dart';
import 'utils/haptics.dart';
import 'utils/page_chrome.dart';
import 'theme/tokens.dart';
import 'widgets/app_route.dart';

final _navigatorKey = GlobalKey<NavigatorState>();
final _messengerKey = GlobalKey<ScaffoldMessengerState>();

Future<void> main() async {
  WidgetsFlutterBinding.ensureInitialized();

  // Сборка для магазина без адреса сервера — это мёртвое приложение с
  // пустыми экранами. Лучше не запуститься здесь, чем пройти ревью и
  // получить отзывы «ничего не работает».
  if (kReleaseMode && ApiClient.looksLocal) {
    runApp(const _MisconfiguredApp());
    return;
  }

  await _startCrashReports();

  // Версия — в каждом запросе: по ней сервер отказывает в заказе тем,
  // кто застрял на старой сборке. Выбор «доставка / самовывоз» — до
  // первого кадра, чтобы шапка не мигнула не тем способом.
  await Future.wait([ApiClient.loadAppVersion(), OrderMode.load()]);

  final api = ApiClient();
  final appConfig = AppConfig(api);
  // Не ждём: проверка версии не должна задерживать старт. Если версия
  // устарела, экран обновления закроет приложение через долю секунды.
  unawaited(appConfig.refresh());
  // Приложение месяцами живёт в памяти — проверяем и при возврате из фона
  // Push объявлен ниже, поэтому слушатель — после его создания
  final auth = AuthState(api);
  final push = PushNotificationsService(api);
  AppLifecycleListener(
    onResume: () {
      unawaited(appConfig.refresh());
      // Открывали без сети — вернулись, когда она появилась
      unawaited(auth.resumeSession());
      // Человек мог включить уведомления в настройках телефона
      unawaited(push.recheck());
    },
  );
  final favorites = Favorites(api);
  // Избранное живёт на сервере и привязано к клиенту: при входе подтягиваем,
  // при выходе гасим — иначе следующий человек на этом телефоне увидит
  // чужие сердечки.
  auth.afterLogin = () async {
    await push.syncAfterLogin();
    await favorites.restore();
  };
  auth.beforeLogout = () async {
    await push.unregisterBeforeLogout();
    favorites.clear();
  };
  await Haptics.restore();
  final analytics = Analytics(api);
  await analytics.restore();
  analytics.log(Ev.appOpen);
  final lang = LangStore();
  // Сервер узнаёт язык устройства при регистрации токена — значит после
  // переключения токен надо зарегистрировать заново.
  lang.onChanged = () async {
    if (auth.isAuthenticated) await push.syncAfterLogin();
  };
  // До первого кадра, как и тема: иначе казахоязычный человек видит
  // вспышку русского интерфейса на старте.
  await lang.restore();
  final theme = ThemeStore();
  // До первого кадра: иначе приложение стартует в чужой теме и
  // перекрашивается на глазах.
  await theme.restore();
  await auth.restore();
  if (auth.isAuthenticated) unawaited(favorites.restore());
  push.onForegroundMessage = (title, body) {
    _messengerKey.currentState
      ?..hideCurrentSnackBar()
      ..showSnackBar(
        SnackBar(content: Text(body.isEmpty ? title : '$title: $body')),
      );
  };
  push.onNotificationOpened = (data) {
    // Пуш рассылки ведёт в ленту: клиент должен найти сообщение, а не
    // гадать, к чему было уведомление
    if (data['type'] == 'message') {
      _navigatorKey.currentState?.push(
        AppRoute(builder: (_) => const MessagesScreen()),
      );
      return;
    }
    // Пуш анкеты ведёт в анкету, а не на шкалу статусов: заказ уже
    // доставлен, и смотреть там нечего (DECISIONS §12.23).
    if (data['type'] == 'review') {
      final reviewId = data['orderId']?.toString();
      final reviewNumber = int.tryParse(data['orderNumber']?.toString() ?? '');
      if (reviewId == null || reviewNumber == null) return;
      _navigatorKey.currentState?.push(
        AppRoute(
          builder: (_) =>
              ReviewScreen(orderId: reviewId, orderNumber: reviewNumber),
        ),
      );
      return;
    }
    // Любой пуш о заказе (статус, неоплата, возврат, нехватка) ведёт на
    // экран заказа: там и ответ, и нужные кнопки.
    if (!(data['type']?.toString() ?? '').startsWith('order_')) return;
    final id = data['orderId']?.toString();
    final number = int.tryParse(data['orderNumber']?.toString() ?? '');
    final total = int.tryParse(data['total']?.toString() ?? '');
    if (id == null || number == null || total == null) return;
    // Пуш «оплачен» нажимают прямо из Kaspi, а под ним в приложении ещё
    // висит экран оплаты. Убираем его, чтобы «назад» не вёл на оплату.
    if (data['type'] == 'order_paid') {
      _navigatorKey.currentState?.popUntil((route) => route.isFirst);
      AppShell.showMenu();
    }
    _navigatorKey.currentState?.push(
      AppRoute(
        builder: (_) => OrderScreen(
          order: CreatedOrder(
            id: id,
            number: number,
            total: total,
            pointsSpent: 0,
          ),
        ),
      ),
    );
  };
  runApp(
    PizzBurgApp(
      appConfig: appConfig,
      api: api,
      auth: auth,
      push: push,
      favorites: favorites,
      themes: theme,
      lang: lang,
      analytics: analytics,
    ),
  );
  unawaited(push.initialize());
}

/// Отчёты о сбоях (Firebase Crashlytics).
///
/// Без них о падении у клиента мы узнаём, только если он позвонит, — а
/// обновления выходят редко, и сбой мог бы жить месяцами. В отладке
/// отчёты не шлём: там падения — часть работы.
Future<void> _startCrashReports() async {
  if (kIsWeb) return;
  try {
    if (Firebase.apps.isEmpty) await Firebase.initializeApp();
    final crashlytics = FirebaseCrashlytics.instance;
    await crashlytics.setCrashlyticsCollectionEnabled(kReleaseMode);
    FlutterError.onError = (details) {
      // Картинка не скачалась из-за сети — это не падение: на экране
      // заглушка, приложение работает. Пишем как нефатальную, иначе
      // каждый обрыв связи в лифте выглядит в отчётах как вылет.
      if (details.library == 'image resource service') {
        crashlytics.recordFlutterError(details);
        return;
      }
      crashlytics.recordFlutterFatalError(details);
    };
    PlatformDispatcher.instance.onError = (error, stack) {
      // Нет сети или сервер не ответил вовремя — тоже не падение.
      final network =
          error is http.ClientException || error is TimeoutException;
      crashlytics.recordError(error, stack, fatal: !network);
      return true;
    };
  } catch (e) {
    debugPrint('Отчёты о сбоях не запущены: $e');
  }
}

class PizzBurgApp extends StatelessWidget {
  final AppConfig appConfig;
  final ApiClient api;
  final AuthState auth;
  final PushNotificationsService push;
  final Favorites favorites;
  final ThemeStore themes;
  final LangStore lang;
  final Analytics analytics;
  const PizzBurgApp({
    super.key,
    required this.appConfig,
    required this.api,
    required this.auth,
    required this.push,
    required this.favorites,
    required this.themes,
    required this.lang,
    required this.analytics,
  });

  @override
  Widget build(BuildContext context) {
    return MultiProvider(
      providers: [
        Provider.value(value: api),
        ChangeNotifierProvider.value(value: appConfig),
        ChangeNotifierProvider.value(value: auth),
        ChangeNotifierProvider.value(value: push),
        ChangeNotifierProvider.value(value: favorites),
        ChangeNotifierProvider(create: (_) => Cart()),
        ChangeNotifierProvider.value(value: themes),
        ChangeNotifierProvider.value(value: lang),
        Provider.value(value: analytics),
      ],
      // Язык тоже слушаем здесь: переключение перерисовывает всё дерево,
      // и человек видит смену сразу, без перезапуска приложения.
      child: Consumer2<ThemeStore, LangStore>(
        builder: (context, themes, _, _) => _app(context, themes.current),
      ),
    );
  }

  Widget _app(BuildContext context, AppThemeVariant variant) {
    final page = variant.page ?? variant.surface;
    // Сайт: статус-бар и нижнюю полосу Safari красит фоном страницы
    setPageColor(page);
    return MaterialApp(
      navigatorKey: _navigatorKey,
      scaffoldMessengerKey: _messengerKey,
      // На сайте — заголовок из index.html (с городом, для поиска)
      title: pageTitle('PizzBurg'),
      // В браузере отсюда берётся theme-color — цвет полос Safari до iOS 26
      color: page,
      debugShowCheckedModeBanner: false,
      // Направление «Сигнал» из design_handoff_pizzburg_app.
      // accent и benefit — параметры темы: платформа мультитенантная,
      // следующее заведение придёт со своими цветами.
      theme: AppTheme.build(
        ink: variant.ink,
        accent: variant.accent,
        benefit: variant.benefit,
        surface: variant.surface,
        page: variant.page,
        panel: variant.panel,
        onSurface: variant.onSurface,
        danger: variant.danger ?? const Color(0xFFD92D20),
        brightness: variant.brightness,
      ),
      // Макет мобильный (390 pt по хендоффу). «Адаптивный» не означает
      // «растянуть телефонный экран на 1600 px»: миниатюра 76 px рядом
      // со строкой во всю ширину монитора выглядит сломанной. На широком
      // экране прижимаем контент к телефонной колонке по центру.
      builder: (context, child) => AnnotatedRegion<SystemUiOverlayStyle>(
        // Значения по умолчанию — тёмные иконки статус-бара: в светлых
        // темах почти все экраны белые. Без этой аннотации система просто
        // оставляет последний применённый стиль, и светлые иконки чёрного
        // хедера каталога уезжают на белые экраны, где их не видно.
        //
        // В тёмной теме всё наоборот: там страница тёмная, и умолчанием
        // должны быть светлые иконки.
        value: variant.brightness == Brightness.dark
            ? const SystemUiOverlayStyle(
                statusBarBrightness: Brightness.dark,
                statusBarIconBrightness: Brightness.light,
                statusBarColor: Colors.transparent,
              )
            : const SystemUiOverlayStyle(
                statusBarBrightness: Brightness.light,
                statusBarIconBrightness: Brightness.dark,
                statusBarColor: Colors.transparent,
              ),
        // Заставка лежит выше телефонной колонки, а не внутри неё:
        // ограничение в 460 pt прижимает контент к центру, а чёрный фон
        // заставки должен закрывать окно целиком.
        child: _ColdStart(
          child: ColoredBox(
            // Поля вокруг телефонной колонки на широком экране: в тёмной
            // теме светлая рамка вокруг тёмного приложения била бы в глаза.
            color: variant.brightness == Brightness.dark
                ? const Color(0xFF0B0D12)
                : const Color(0xFFF2F2F3),
            child: Center(
              // Телефон и планшет — во всю ширину, меню раскладывает
              // карточки в 2–3 колонки. Компьютер — своя раскладка с шапкой
              // (AppShell), её ширину до 1280 px держит сама оболочка.
              // Остальные экраны встают узкой колонкой (AppRoute).
              child: WideLayout(
                desktop: MediaQuery.sizeOf(context).width >= kDesktopMinWidth,
                // Тап мимо поля закрывает клавиатуру. Без этого её нечем
                // убрать: «Имя» стоит посреди списка оформления, кнопка
                // «Заказать» уходит под клавиатуру, и человек остаётся с
                // наполовину закрытым экраном. Обработчик стоит выше всех
                // экранов, а не в оформлении: поля есть ещё в корзине,
                // адресах, отзыве и входе, и чинить их поодиночке значит
                // забыть следующее.
                child: GestureDetector(
                  behavior: HitTestBehavior.translucent,
                  onTap: () => FocusManager.instance.primaryFocus?.unfocus(),
                  // Устаревшая версия закрывается экраном обновления
                  // поверх всего, включая открытые экраны и шторки
                  child: Consumer<AppConfig>(
                    builder: (context, config, _) =>
                        config.updateRequired && config.storeUrl != null
                        ? UpdateRequiredScreen(storeUrl: config.storeUrl!)
                        : (child ?? const SizedBox.shrink()),
                  ),
                ),
              ),
            ),
          ),
        ),
      ),
      home: const AppShell(),
    );
  }
}

/// Держит заставку поверх приложения на холодном старте и гасит её.
///
/// Приложение под ней уже живое: к моменту первого кадра `main` дождался
/// восстановления сессии и настроек, поэтому заставка ничего не ждёт — она
/// доигрывает анимацию и уходит. Состояние живёт в дереве `builder`, куда
/// навигация не достаёт, так что на переходах между экранами заставка не
/// возвращается.
class _ColdStart extends StatefulWidget {
  final Widget child;
  const _ColdStart({required this.child});

  @override
  State<_ColdStart> createState() => _ColdStartState();
}

enum _SplashStage { playing, fading, gone }

class _ColdStartState extends State<_ColdStart> {
  var _stage = _SplashStage.playing;

  @override
  Widget build(BuildContext context) {
    return Stack(
      fit: StackFit.expand,
      children: [
        widget.child,
        if (_stage != _SplashStage.gone)
          Positioned.fill(
            child: IgnorePointer(
              ignoring: _stage == _SplashStage.fading,
              child: AnimatedOpacity(
                opacity: _stage == _SplashStage.playing ? 1 : 0,
                duration: const Duration(milliseconds: 260),
                curve: Curves.easeOut,
                onEnd: () => setState(() => _stage = _SplashStage.gone),
                child: SplashScreen(
                  onDone: () => setState(() => _stage = _SplashStage.fading),
                ),
              ),
            ),
          ),
      ],
    );
  }
}

/// Заглушка на случай релизной сборки без `--dart-define=API_URL`.
class _MisconfiguredApp extends StatelessWidget {
  const _MisconfiguredApp();

  @override
  Widget build(BuildContext context) {
    return const MaterialApp(
      debugShowCheckedModeBanner: false,
      home: Scaffold(
        backgroundColor: Color(0xFF7F1D1D),
        body: Center(
          child: Padding(
            padding: EdgeInsets.all(28),
            child: Text(
              'Сборка собрана без API_URL.\n'
              'Пересоберите с --dart-define=API_URL=<адрес сервера>.',
              textAlign: TextAlign.center,
              style: TextStyle(color: Colors.white, fontSize: 16, height: 1.5),
            ),
          ),
        ),
      ),
    );
  }
}
