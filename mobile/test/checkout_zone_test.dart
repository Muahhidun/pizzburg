import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pizzburg/api/api_client.dart';
import 'package:pizzburg/api/models.dart';
import 'package:pizzburg/screens/checkout_screen.dart';
import 'package:pizzburg/services/analytics.dart';
import 'package:pizzburg/state/auth.dart';
import 'package:pizzburg/state/cart.dart';
import 'package:pizzburg/theme/app_theme.dart';
import 'package:provider/provider.dart';
import 'package:shared_preferences/shared_preferences.dart';

/// Особый район доставки (02.01.2027): цену и условия человек видит сразу
/// после выбора адреса, а не отказом после «Заказать».
///
/// Запуск: flutter test --dart-define=KASPI_BRAND_ASSETS_READY=true —
/// без материалов Kaspi приложение этот способ прячет.
const _kaspi = bool.fromEnvironment('KASPI_BRAND_ASSETS_READY');

class _Api extends ApiClient {
  final orders = <Map<String, dynamic>>[];
  final asked = <String>[];

  /// Ответ на адрес задерживаем, чтобы нажать «Заказать» раньше него
  Duration delay = Duration.zero;
  bool offline = false;

  static CartPreview preview(String? street) {
    final far = street == '207 квартал';
    return CartPreview.fromJson({
      'subtotal': 6000,
      'delivery': {
        'fee': far ? 1000 : 0,
        'minOrder': 2000,
        'freeFrom': far ? null : 5000,
        'available': true,
        'zone': far
            ? {
                'name': 'За железной дорогой',
                'fee': 1000,
                'prepayOnly': true,
                'unavailable': null,
              }
            : null,
      },
      'availability': {
        'mode': 'ALL',
        'isOpenNow': true,
        'deliveryAvailable': true,
        'pickupAvailable': true,
        'asapAvailable': true,
        'payments': {'cash': true, 'cardOnDelivery': true, 'kaspiOnline': true},
      },
    });
  }

  @override
  Future<CartPreview> previewCart(
    List<Map<String, dynamic>> items, {
    String? promoCode,
    bool skipPromotions = false,
    String? street,
    String? house,
  }) async {
    asked.add('$street $house');
    await Future<void>.delayed(delay);
    if (offline) throw Exception('нет связи');
    return preview(street);
  }

  @override
  Future<PreorderSlots> preorderSlots(String type) async =>
      const PreorderSlots(today: '2027-01-02', slots: []);

  @override
  Future<List<SavedAddress>> fetchAddresses() async => [];

  /// Справочник знает ровно ту улицу, которую набрали
  @override
  Future<List<AddressSuggestion>> suggestAddress(String query) async => [
    AddressSuggestion(street: query, house: '', label: query),
  ];

  @override
  Future<List<AddressSuggestion>> fetchHouses(
    String street,
    String query,
  ) async => [];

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

  Future<_Api> open(WidgetTester tester) async {
    SharedPreferences.setMockInitialValues({});
    // Вибрация: без ответа «телефона» экран ждал бы её вечно
    tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(
      SystemChannels.platform,
      (_) async => null,
    );
    tester.view.physicalSize = const Size(500, 2600);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.reset);
    final api = _Api();
    await tester.pumpWidget(
      MultiProvider(
        providers: [
          Provider<ApiClient>.value(value: api),
          ChangeNotifierProvider<AuthState>.value(value: _Auth(api)),
          ChangeNotifierProvider(create: (_) => Cart()),
          Provider.value(value: Analytics(api)),
        ],
        child: MaterialApp(
          theme: AppTheme.build(),
          home: CheckoutScreen(
            preview: _Api.preview(null),
            initialType: 'DELIVERY',
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();
    return api;
  }

  Finder controllerField(int i) => find.byType(TextFormField).at(i);

  Future<void> address(WidgetTester tester, String street, String house) async {
    await tester.enterText(controllerField(0), street);
    await tester.pump(const Duration(milliseconds: 260));
    await tester.enterText(controllerField(1), house);
  }

  Future<void> order(WidgetTester tester) async {
    await tester.tap(find.text('Заказать'));
    // Ответ сервера кадров не просит — ждём его явно
    await tester.pump(const Duration(seconds: 2));
    // Ошибка появляется после двух толчков вибрации с паузой между ними
    await tester.pump(const Duration(milliseconds: 200));
    await tester.pumpAndSettle();
  }

  testWidgets('за железной дорогой: 1000 ₸, условия на экране, только Kaspi', (
    tester,
  ) async {
    final api = await open(tester);
    expect(shows('Наличными'), isTrue);
    await address(tester, '207 квартал', '5');
    await tester.pumpAndSettle(const Duration(milliseconds: 500));
    expect(
      shows('За железной дорогой: доставка 1 000 ₸ при любой сумме заказа'),
      isTrue,
    );
    expect(shows('7 000'), isTrue);
    expect(shows('Наличными'), isFalse);
    await order(tester);
    expect(api.orders.single['shownDeliveryFee'], 1000);
    expect(api.orders.single['paymentMethod'], 'KASPI_ONLINE');

    // Передумал и ввёл городской адрес — всё как обычно
    await address(tester, 'улица Абая', '5');
    await tester.pumpAndSettle(const Duration(milliseconds: 500));
    expect(shows('За железной дорогой'), isFalse);
    expect(shows('Наличными'), isTrue);
    expect(shows('6 000'), isTrue);
  }, skip: !_kaspi);

  testWidgets('нажал раньше ответа: сначала новая сумма, потом заказ', (
    tester,
  ) async {
    final api = await open(tester);
    api.delay = const Duration(seconds: 1);
    await address(tester, '207 квартал', '5');
    await order(tester);
    expect(api.orders, isEmpty);
    expect(shows('Стоимость доставки по этому адресу другая'), isTrue);
    await order(tester);
    expect(api.orders.single['shownDeliveryFee'], 1000);
  });

  testWidgets('город: заказ с первого нажатия', (tester) async {
    final api = await open(tester);
    await address(tester, 'улица Абая', '5');
    await order(tester);
    expect(api.orders.single['shownDeliveryFee'], 0);
  });

  testWidgets('нет ответа о цене — заказ уходит, решает сервер', (tester) async {
    final api = await open(tester);
    api.offline = true;
    await address(tester, '207 квартал', '5');
    await order(tester);
    expect(api.orders.single['shownDeliveryFee'], 0);
  });
}
