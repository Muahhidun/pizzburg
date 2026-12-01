import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pizzburg/screens/cart_screen.dart';
import 'package:pizzburg/theme/app_theme.dart';

/// Баллы в корзине — одна строка с переключателем (Дом, 28.11.2026)
void main() {
  Future<List<int>> pump(
    WidgetTester tester, {
    int value = 0,
    int max = 975,
    int balance = 1480,
    bool blocked = false,
  }) async {
    final toggled = <int>[];
    await tester.pumpWidget(
      MaterialApp(
        theme: AppTheme.build(),
        home: Scaffold(
          body: PointsRow(
            value: value,
            max: max,
            balance: balance,
            blockedByPromo: blocked,
            onSlide: (_) {},
            onToggle: toggled.add,
          ),
        ),
      ),
    );
    return toggled;
  }

  String plain(String s) => s.replaceAll(RegExp('[  ]'), ' ');
  bool shows(String text) => find
      .byWidgetPredicate((w) => w is Text && plain(w.data ?? '') == text)
      .evaluate()
      .isNotEmpty;

  testWidgets(
    'выключено: баланс и сколько можно списать; включение — максимум',
    (tester) async {
      final toggled = await pump(tester);
      expect(shows('Баллы: 1 480'), isTrue);
      expect(shows('можно списать 975 ₸'), isTrue);
      await tester.tap(find.byType(Switch));
      expect(toggled, [975]);
    },
  );

  testWidgets('включено: «спишем», выключение — ноль', (tester) async {
    final toggled = await pump(tester, value: 975);
    expect(shows('спишем 975 ₸'), isTrue);
    await tester.tap(find.byType(Switch));
    expect(toggled, [0]);
  });

  testWidgets('«Списать часть» раскрывает ползунок', (tester) async {
    await pump(tester, value: 975);
    expect(find.byType(Slider), findsNothing);
    await tester.tap(find.text('Списать часть'));
    await tester.pump();
    expect(find.byType(Slider), findsOneWidget);
  });

  testWidgets('акция в заказе — переключатель неактивен и объяснение', (
    tester,
  ) async {
    final toggled = await pump(tester, blocked: true);
    expect(shows('Не суммируются с акцией в заказе'), isTrue);
    await tester.tap(find.byType(Switch));
    expect(toggled, isEmpty);
  });

  testWidgets('баллов нет — «начислим за этот заказ»', (tester) async {
    await pump(tester, max: 0, balance: 0);
    expect(shows('Баллов пока нет — начислим за этот заказ'), isTrue);
  });

  testWidgets('подарок к сету и баллы — выбор двумя плашками с ценами (01.12)', (tester) async {
    var used = 0;
    await tester.pumpWidget(
      MaterialApp(
        theme: AppTheme.build(),
        home: Scaffold(
          body: PointsRow(
            value: 0,
            max: 0,
            balance: 1480,
            blockedByPromo: true,
            promoValue: 550,
            promoIsGift: true,
            pointsIfChosen: 1480,
            onSlide: (_) {},
            onToggle: (_) {},
            onUsePointsInstead: () => used++,
          ),
        ),
      ),
    );
    expect(find.text('Подарок и баллы не складываются — выберите одно'), findsOneWidget);
    expect(find.text('🎁 Подарок'), findsOneWidget);
    expect(find.textContaining('выгоднее'), findsOneWidget);
    // Пока выбран подарок, строки «Баллы: …» нет — выбор её заменяет
    expect(find.textContaining('Баллы:'), findsNothing);
    await tester.tap(find.text('Списать баллы'));
    expect(used, 1);
  });

  testWidgets('выбрал баллы — плашка «Подарок» возвращает акцию, баллы под выбором', (tester) async {
    var restored = 0;
    await tester.pumpWidget(
      MaterialApp(
        theme: AppTheme.build(),
        home: Scaffold(
          body: PointsRow(
            value: 975,
            max: 975,
            balance: 1480,
            skippedPromo: '2+1',
            promoValue: 550,
            promoIsGift: true,
            pointsIfChosen: 975,
            onSlide: (_) {},
            onToggle: (_) {},
            onRestorePromo: () => restored++,
          ),
        ),
      ),
    );
    expect(find.textContaining('Баллы:'), findsOneWidget);
    await tester.tap(find.text('🎁 Подарок'));
    expect(restored, 1);
  });
}
