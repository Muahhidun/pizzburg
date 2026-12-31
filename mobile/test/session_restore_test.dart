import 'dart:async';

import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:pizzburg/api/api_client.dart';
import 'package:pizzburg/state/auth.dart';
import 'package:shared_preferences/shared_preferences.dart';

const _key = 'pizzburg_customer_token';

class _FakeApi extends ApiClient {
  Object? error;
  Completer<void>? gate;
  int calls = 0;

  @override
  Future<Map<String, dynamic>> me() async {
    calls++;
    final asked = token;
    await gate?.future;
    if (error != null) throw error!;
    return {
      'customer': {'phone': '+77000000000', 'name': asked},
    };
  }

  @override
  Future<Map<String, dynamic>> verifyOtp(String phone, String code) async {
    token = 'новый';
    return {'token': 'новый'};
  }
}

/// Запуск с сохранённым входом: сеть и отказ сервера — разные вещи.
void main() {
  late _FakeApi api;
  late AuthState auth;
  late int afterLogin;
  late int beforeLogout;

  setUp(() {
    SharedPreferences.setMockInitialValues({_key: 'старый'});
    afterLogin = beforeLogout = 0;
    api = _FakeApi();
    auth = AuthState(api)
      ..afterLogin = (() async => afterLogin++)
      ..beforeLogout = (() async => beforeLogout++);
  });

  Future<String?> saved() async =>
      (await SharedPreferences.getInstance()).getString(_key);

  for (final (name, error) in [
    ('нет сети', http.ClientException('offline')),
    ('сервер упал', ApiException('Ошибка 502', statusCode: 502)),
    ('чужая страница вместо ответа', const FormatException('<html>')),
  ]) {
    testWidgets('$name: вход сохранён и возвращается сам', (tester) async {
      api.error = error;
      await auth.restore();
      expect(await saved(), 'старый');
      expect(auth.isAuthenticated, isFalse);
      expect(auth.sessionPending, isTrue);
      expect(beforeLogout, 0);

      await tester.pump(const Duration(seconds: 3));
      expect(api.calls, 2);
      api.error = null;
      await tester.pump(const Duration(seconds: 6));
      expect(auth.isAuthenticated, isTrue);
      expect(afterLogin, 1);

      // Вошли — больше не спрашиваем
      await tester.pump(const Duration(minutes: 5));
      expect(api.calls, 3);
    });
  }

  testWidgets('сервер отклонил сессию: выходим', (tester) async {
    api.error = ApiException('Сессия истекла', statusCode: 401);
    await auth.restore();
    expect(await saved(), isNull);
    expect(api.token, isNull);
    expect(auth.sessionPending, isFalse);
    expect(beforeLogout, 1);
    await tester.pump(const Duration(minutes: 5));
    expect(api.calls, 1);
  });

  testWidgets('сеть вернулась, а сессию отозвали: выходим', (tester) async {
    api.error = http.ClientException('offline');
    await auth.restore();
    api.error = ApiException('Сессия истекла', statusCode: 401);
    await tester.pump(const Duration(seconds: 3));
    expect(await saved(), isNull);
    expect(auth.isAuthenticated, isFalse);
  });

  testWidgets('обычный запуск: один запрос, без повторов', (tester) async {
    await auth.restore();
    expect(auth.isAuthenticated, isTrue);
    await tester.pump(const Duration(minutes: 5));
    expect(api.calls, 1);
    expect(afterLogin, 0);
  });

  testWidgets('вошли заново, пока шёл старый запрос: ответ не подменяет', (
    tester,
  ) async {
    api.error = http.ClientException('offline');
    await auth.restore();
    api.error = null;
    final gate = api.gate = Completer<void>();
    final resume = auth.resumeSession();
    api.gate = null;
    await auth.verifyOtp('77000000000', '123456');
    expect(auth.name, 'новый');
    gate.complete();
    await resume;
    expect(auth.name, 'новый');
    expect(await saved(), 'новый');
    await tester.pump(const Duration(minutes: 1));
  });
}
