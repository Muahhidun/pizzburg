import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pizzburg/api/api_client.dart';
import 'package:pizzburg/api/models.dart';
import 'package:pizzburg/screens/cart_screen.dart';
import 'package:pizzburg/services/analytics.dart';
import 'package:pizzburg/state/auth.dart';
import 'package:pizzburg/state/cart.dart';
import 'package:pizzburg/theme/app_theme.dart';
import 'package:provider/provider.dart';
import 'package:shared_preferences/shared_preferences.dart';

/// Промокод доходит от корзины до заказа, и сумма везде одна (03.01.2027)
class _Api extends ApiClient {
  final orders = <Map<String, dynamic>>[];

  @override
  Future<CartPreview> previewCart(
    List<Map<String, dynamic>> items, {
    String? promoCode,
    bool skipPromotions = false,
    String? type,
    String? street,
    String? house,
  }) async {
    final subtotal = 1000 * (items.first['qty'] as int);
    final status = switch (promoCode) {
      null => null,
      'TEN' => {'applied': true},
      'BIG' when subtotal >= 5000 => {'applied': true},
      'BIG' => {'applied': false, 'reason': 'MIN_SUM', 'minSum': 5000},
      // На самовывозе не действует — проверяем пересчёт в оформлении
      'DELIVERY' =>
        type == 'PICKUP'
            ? {'applied': false, 'reason': 'DELIVERY_ONLY'}
            : {'applied': true},
      _ => {'applied': false, 'reason': 'NOT_FOUND'},
    };
    return CartPreview.fromJson({
      'subtotal': subtotal,
      'moneyDiscount': status?['applied'] == true ? subtotal ~/ 10 : 0,
      'promoCode': status,
      'delivery': {'fee': 0, 'minOrder': 0, 'available': true},
      'availability': {
        'mode': 'ALL',
        'isOpenNow': true,
        'deliveryAvailable': true,
        'pickupAvailable': true,
        'asapAvailable': true,
        'payments': {'cash': true, 'cardOnDelivery': true},
      },
    });
  }

  @override
  Future<PreorderSlots> preorderSlots(String type) async =>
      const PreorderSlots(today: '2027-01-03', slots: []);

  @override
  Future<List<SavedAddress>> fetchAddresses() async => [
    const SavedAddress(id: 'a', street: 'улица Абая', house: '5'),
  ];

  @override
  Future<CreatedOrder> createOrder(Map<String, dynamic> order) async {
    orders.add(order);
    throw Exception('дальше не идём');
  }
}

class _Auth extends AuthState {
  _Auth(super.api);
  @override
  bool get isAuthenticated => true;
  @override
  String get phone => '+77010000000';
  @override
  String get name => 'Алия';
}

void main() {
  String plain(String s) => s.replaceAll(RegExp('[\u00a0\u202f]'), ' ');
  bool shows(String text) => find
      .byWidgetPredicate((w) => w is Text && plain(w.data ?? '').contains(text))
      .evaluate()
      .isNotEmpty;

  late Cart cart;
  Future<_Api> open(WidgetTester tester, {String mode = 'DELIVERY'}) async {
    SharedPreferences.setMockInitialValues({});
    tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(
      SystemChannels.platform,
      (_) async => null,
    );
    tester.view.physicalSize = const Size(500, 2600);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.reset);
    OrderMode.value.value = mode;
    final api = _Api();
    cart = Cart();
    final product = Product.fromJson({
      'id': 'p1',
      'name': 'Пепперони',
      'price': 1000,
    });
    for (var i = 0; i < 4; i++) {
      cart.add(product);
    }
    await tester.pumpWidget(
      MultiProvider(
        providers: [
          Provider<ApiClient>.value(value: api),
          ChangeNotifierProvider<AuthState>.value(value: _Auth(api)),
          ChangeNotifierProvider.value(value: cart),
          Provider.value(value: Analytics(api)),
        ],
        child: MaterialApp(theme: AppTheme.build(), home: const CartScreen()),
      ),
    );
    await tester.pumpAndSettle();
    return api;
  }

  Future<void> settle(WidgetTester tester) async {
    for (var i = 0; i < 4; i++) {
      await tester.pump(const Duration(milliseconds: 500));
    }
    await tester.pumpAndSettle();
  }

  Future<void> apply(WidgetTester tester, String code) async {
    await tester.enterText(find.byType(TextField).first, code);
    await tester.tap(find.text('Применить'));
    await settle(tester);
  }

  testWidgets('скидка видна в корзине, код и сумма доходят до заказа', (
    tester,
  ) async {
    final api = await open(tester);
    await apply(tester, 'ten');
    expect(shows('Промокод TEN применён'), isTrue);
    expect(shows('−400 ₸'), isTrue);
    expect(shows('3 600 ₸'), isTrue);
    await tester.tap(find.text('Оформить'));
    await settle(tester);
    expect(shows('Оформление'), isTrue);
    expect(shows('3 600 ₸'), isTrue);
    await tester.tap(find.text('Заказать'));
    await settle(tester);
    expect(api.orders.single['promoCode'], 'TEN');
  });

  testWidgets('код с условием: говорим условие и применяем, когда выполнено', (
    tester,
  ) async {
    await open(tester);
    await apply(tester, 'BIG');
    expect(shows('Промокод действует при заказе от 5 000 ₸'), isTrue);
    expect(shows('применён'), isFalse);
    cart.add(cart.lines.first.product);
    await settle(tester);
    expect(shows('Промокод BIG применён'), isTrue);
    expect(shows('4 500 ₸'), isTrue);
  });

  testWidgets('выдуманный код: «такого нет», в заказ не уходит', (
    tester,
  ) async {
    final api = await open(tester);
    await apply(tester, 'НЕТ');
    expect(shows('Такого промокода нет'), isTrue);
    await tester.tap(find.text('Оформить'));
    await settle(tester);
    await tester.tap(find.text('Заказать'));
    await settle(tester);
    expect(api.orders.single.containsKey('promoCode'), isFalse);
  });

  testWidgets('сменил на самовывоз — скидка ушла из суммы до заказа', (
    tester,
  ) async {
    final api = await open(tester);
    await apply(tester, 'DELIVERY');
    await tester.tap(find.text('Оформить'));
    await settle(tester);
    expect(shows('3 600 ₸'), isTrue);
    await tester.tap(find.text('Сменить на самовывоз'));
    await settle(tester);
    expect(shows('4 000 ₸'), isTrue);
    await tester.tap(find.text('Заказать'));
    await settle(tester);
    expect(api.orders.single['type'], 'PICKUP');
  });
}
