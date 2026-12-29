import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pizzburg/api/api_client.dart';
import 'package:pizzburg/api/models.dart';
import 'package:pizzburg/screens/login_screen.dart';
import 'package:pizzburg/screens/orders_screen.dart';
import 'package:pizzburg/state/auth.dart';
import 'package:pizzburg/state/cart.dart';
import 'package:pizzburg/theme/app_theme.dart';
import 'package:provider/provider.dart';

/// Два «падения» из Crashlytics за 27.12.2026 (iOS 1.0.5): ответ сервера
/// приходил на закрытый экран входа, а жест «потянуть вниз» в «Заказах»
/// отправлял запрос профиля от гостя.
class _FakeApi extends ApiClient {
  /// Создаётся внутри теста: ошибка из чужой зоны не дошла бы до `catch`
  late Completer<Map<String, dynamic>> otp;
  Object? meError;
  int meCalls = 0;

  @override
  Future<Map<String, dynamic>> requestOtp(
    String phone, {
    String channel = 'auto',
  }) => otp.future;

  @override
  Future<Map<String, dynamic>> me() async {
    meCalls++;
    // Как сервер: без токена — всегда отказ
    if (token == null) throw ApiException('Нужна авторизация');
    if (meError != null) throw meError!;
    return {
      'customer': {'phone': '+77000000000', 'name': 'Тест'},
    };
  }

  @override
  Future<MenuResponse> fetchMenu() async => throw ApiException('нет меню');
}

void main() {
  late _FakeApi api;
  late AuthState auth;

  setUp(() {
    api = _FakeApi();
    auth = AuthState(api);
  });

  Future<void> pump(WidgetTester tester, Widget home) => tester.pumpWidget(
    MultiProvider(
      providers: [
        Provider<ApiClient>.value(value: api),
        ChangeNotifierProvider<AuthState>.value(value: auth),
        ChangeNotifierProvider(create: (_) => Cart()),
      ],
      child: MaterialApp(theme: AppTheme.build(), home: home),
    ),
  );

  group('вход закрыт до ответа сервера', () {
    Future<void> sendAndLeave(WidgetTester tester) async {
      api.otp = Completer();
      await pump(
        tester,
        Builder(
          builder: (context) => TextButton(
            onPressed: () => Navigator.push(
              context,
              MaterialPageRoute<void>(
                builder: (_) => const LoginScreen(initialPhone: '77000000000'),
              ),
            ),
            child: const Text('открыть'),
          ),
        ),
      );
      await tester.tap(find.text('открыть'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('Получить код'));
      await tester.pump();
      await tester.pageBack();
      await tester.pumpAndSettle();
      expect(find.byType(LoginScreen), findsNothing);
    }

    testWidgets('код отправлен', (tester) async {
      await sendAndLeave(tester);
      api.otp.complete({'channel': 'telegram'});
      await tester.pumpAndSettle();
      expect(tester.takeException(), isNull);
    });

    testWidgets('сервер отказал', (tester) async {
      await sendAndLeave(tester);
      api.otp.completeError(ApiException('Слишком часто'));
      await tester.pumpAndSettle();
      expect(tester.takeException(), isNull);
    });
  });

  group('«потянуть вниз» в заказах', () {
    Future<void> pull(WidgetTester tester) async {
      await tester.fling(find.byType(ListView), const Offset(0, 400), 1000);
      await tester.pumpAndSettle();
    }

    testWidgets('гость: запрос не уходит, ошибки нет', (tester) async {
      await pump(tester, const OrdersScreen());
      await pull(tester);
      expect(tester.takeException(), isNull);
      expect(api.meCalls, 0);
      expect(find.byType(SnackBar), findsNothing);
    });

    testWidgets('вошёл, сессия истекла: показываем причину', (tester) async {
      api.token = 't';
      await auth.refresh();
      api.meError = ApiException('Сессия истекла, войдите заново');
      await pump(tester, const OrdersScreen());
      await pull(tester);
      expect(tester.takeException(), isNull);
      expect(find.text('Сессия истекла, войдите заново'), findsOneWidget);
    });

    testWidgets('вошёл, всё хорошо: профиль обновлён', (tester) async {
      api.token = 't';
      await auth.refresh();
      await pump(tester, const OrdersScreen());
      await pull(tester);
      expect(api.meCalls, 2);
      expect(find.byType(SnackBar), findsNothing);
    });
  });
}
