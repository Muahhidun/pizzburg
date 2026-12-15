import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pizzburg/api/models.dart';
import 'package:pizzburg/screens/cart_screen.dart';
import 'package:pizzburg/theme/app_theme.dart';

/// Окно перед «Списать баллы» вместо подарка (Дом, 15.12.2026)
void main() {
  String plain(String s) => s.replaceAll(RegExp('[\u00A0\u202F]'), ' ');
  Finder text(String t) => find.byWidgetPredicate(
    (w) => w is Text && plain(w.data ?? '').contains(t),
  );

  Future<List<bool>> open(WidgetTester tester, {required bool isGift, int promo = 550, int points = 400}) async {
    final results = <bool>[];
    await tester.pumpWidget(
      MaterialApp(
        theme: AppTheme.build(),
        home: Builder(
          builder: (context) => Scaffold(
            body: Center(
              child: TextButton(
                onPressed: () async {
                  results.add(await confirmPointsInsteadOfPromo(
                    context,
                    isGift: isGift,
                    gifts: isGift
                        ? [CartGift(name: 'Пепси 1 л', qty: 1, fullPrice: 550, promotion: 'Сет')]
                        : const [],
                    promoValue: promo,
                    points: points,
                  ));
                },
                child: const Text('go'),
              ),
            ),
          ),
        ),
      ),
    );
    await tester.tap(find.text('go'));
    await tester.pumpAndSettle();
    return results;
  }

  testWidgets('подарок: называет, что пропадёт, и что оставить выгоднее', (tester) async {
    await open(tester, isGift: true);
    expect(text('Подарок уберём из заказа'), findsOneWidget);
    expect(text('«Пепси 1 л» в заказе не будет'), findsOneWidget);
    expect(text('Подарок стоит 550 ₸'), findsOneWidget);
    expect(text('выгоднее на 150 ₸'), findsOneWidget);
    expect(find.text('Оставить подарок'), findsOneWidget);
  });

  testWidgets('«Оставить подарок» — нет, «Всё равно списать» — да', (tester) async {
    var results = await open(tester, isGift: true);
    await tester.tap(find.text('Оставить подарок'));
    await tester.pumpAndSettle();
    expect(find.text('Подарок уберём из заказа'), findsNothing);
    expect(results, [false]);

    results = await open(tester, isGift: true);
    await tester.tap(find.text('Всё равно списать баллы'));
    await tester.pumpAndSettle();
    expect(results, [true]);
  });

  testWidgets('скидка по акции: своя формулировка, без «выгоднее», если баллы больше', (tester) async {
    await open(tester, isGift: false, promo: 300, points: 900);
    expect(text('Скидку по акции уберём'), findsOneWidget);
    expect(text('скидки 300 ₸ по акции не будет'), findsOneWidget);
    expect(text('выгоднее'), findsNothing);
    expect(find.text('Оставить акцию'), findsOneWidget);
  });
}
