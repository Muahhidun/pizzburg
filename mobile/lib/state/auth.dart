import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:shared_preferences/shared_preferences.dart';
import '../api/api_client.dart';

class AuthState extends ChangeNotifier {
  static const _tokenKey = 'pizzburg_customer_token';
  final ApiClient api;
  Map<String, dynamic>? _profile;
  Future<void> Function()? afterLogin;
  Future<void> Function()? beforeLogout;

  AuthState(this.api);

  bool get isAuthenticated =>
      api.token != null && _profile?['customer'] != null;
  Map<String, dynamic>? get customer => _profile?['customer'];
  int get pointsBalance => (customer?['pointsBalance'] as num?)?.toInt() ?? 0;
  Map<String, dynamic> get _loyalty =>
      (_profile?['loyalty'] as Map?)?.cast<String, dynamic>() ?? const {};

  int get cashbackPct => (_loyalty['cashbackPct'] as num?)?.toInt() ?? 3;
  int get loyaltyLevel => (_loyalty['level'] as num?)?.toInt() ?? 1;
  String get levelName => _loyalty['levelName']?.toString() ?? '';
  int get levelsTotal => (_loyalty['levelsTotal'] as num?)?.toInt() ?? 1;

  /// Сколько ₸ оборота осталось до следующего уровня; 0 — уровень последний
  int get toNextLevel => (_loyalty['toNextLevel'] as num?)?.toInt() ?? 0;
  int? get nextCashbackPct => (_loyalty['nextCashbackPct'] as num?)?.toInt();
  String get phone => customer?['phone']?.toString() ?? '';
  String get name => customer?['name']?.toString() ?? '';
  List<dynamic> get transactions =>
      (_profile?['loyaltyTransactions'] as List?) ?? const [];
  List<dynamic> get orders => (_profile?['orders'] as List?) ?? const [];

  /// Типы документов, которых клиент ещё не принял. Список считает сервер:
  /// приложение не должно само сравнивать номера версий, иначе новая
  /// редакция оферты тихо разойдётся со старой сборкой.
  List<String> get pendingLegal =>
      ((_profile?['legal']?['pending'] as List?) ?? const [])
          .map((d) => d['type']?.toString() ?? '')
          .where((t) => t.isNotEmpty)
          .toList();

  /// Экрана согласия при запуске больше нет (DECISIONS §12.36): согласие
  /// даётся оформлением заказа, под кнопкой которого стоит прямая
  /// подпись и ссылки на документы. `pendingLegal` остаётся — по нему
  /// видно, что человек ещё не соглашался ни с одной редакцией.

  Future<void> acceptLegal() async {
    await api.acceptLegal();
    await refresh();
  }

  Future<void> restore() async {
    final prefs = await SharedPreferences.getInstance();
    final token = prefs.getString(_tokenKey);
    if (token == null) return;
    api.token = token;
    await _resume();
  }

  /// Вход сохранён, но профиль ещё не пришёл: приложение открыли без сети
  /// или сервер не ответил.
  bool get sessionPending => api.token != null && _profile == null;

  Future<void>? _resuming;
  Timer? _retry;
  int _failures = 0;

  /// Дотянуть профиль, если при запуске не получилось.
  ///
  /// Зовут таймер, возврат в приложение и загрузка меню; когда дотягивать
  /// нечего, не делает ничего.
  Future<void> resumeSession() {
    if (!sessionPending) return Future.value();
    return _resuming ??= _resume(late: true).whenComplete(() {
      _resuming = null;
    });
  }

  /// Из аккаунта выводит только ответ 401 — сервер сам не признал сессию.
  /// Раньше выводила любая ошибка: открыл приложение в лифте — и снова
  /// вход по коду.
  Future<void> _resume({bool late = false}) async {
    _retry?.cancel();
    final token = api.token;
    try {
      final profile = await api.me();
      // Пока ждали, человек мог войти заново: чужой ответ не подставляем
      if (api.token != token) return;
      _profile = profile;
      _failures = 0;
      notifyListeners();
      // При обычном запуске push и избранное поднимает `main`
      if (late) unawaited(afterLogin?.call());
    } catch (e) {
      if (api.token != token) return;
      if (e is ApiException && e.statusCode == 401) {
        await _dropSession();
        return;
      }
      _failures++;
      final seconds = switch (_failures) {
        1 => 3,
        2 => 6,
        _ => 15,
      };
      _retry = Timer(Duration(seconds: seconds), resumeSession);
    }
  }

  /// Сервер отозвал сессию. Сначала чистим своё: пока отключаются
  /// уведомления, человек уже может входить заново.
  Future<void> _dropSession() async {
    api.token = null;
    _profile = null;
    final prefs = await SharedPreferences.getInstance();
    await prefs.remove(_tokenKey);
    notifyListeners();
    await beforeLogout?.call();
  }

  Future<Map<String, dynamic>> requestOtp(
    String phone, {
    String channel = 'auto',
  }) => api.requestOtp(phone, channel: channel);

  Future<void> verifyOtp(String phone, String code) async {
    final result = await api.verifyOtp(phone, code);
    final prefs = await SharedPreferences.getInstance();
    await prefs.setString(_tokenKey, result['token'].toString());
    api.token = result['token'].toString();
    await refresh();
    await afterLogin?.call();
  }

  Future<void> refresh() async {
    _profile = await api.me();
    notifyListeners();
  }

  /// Удалить аккаунт и выйти.
  ///
  /// Сервер может отказать, пока есть заказ в работе, — тогда исключение
  /// уходит наверх и экран покажет причину. Локальное состояние чистим
  /// только после успеха, иначе человек окажется разлогинен с живым
  /// аккаунтом и решит, что удаление прошло.
  Future<void> deleteAccount() async {
    await api.deleteAccount();
    await logout();
  }

  Future<void> logout() async {
    _retry?.cancel();
    await beforeLogout?.call();
    api.token = null;
    _profile = null;
    final prefs = await SharedPreferences.getInstance();
    await prefs.remove(_tokenKey);
    notifyListeners();
  }

  @override
  void dispose() {
    _retry?.cancel();
    super.dispose();
  }
}
