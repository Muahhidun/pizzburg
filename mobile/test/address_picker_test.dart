import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:provider/provider.dart';
import 'package:pizzburg/api/api_client.dart';
import 'package:pizzburg/api/models.dart';
import 'package:pizzburg/theme/app_theme.dart';
import 'package:pizzburg/widgets/address_picker.dart';

/// Подсказки по заранее заданным ответам: запрос → список
class _FakeApi extends ApiClient {
  final Map<String, List<AddressSuggestion>> answers;
  _FakeApi(this.answers);

  @override
  Future<List<AddressSuggestion>> suggestAddress(String query) async =>
      answers[query] ?? const [];

  @override
  Future<List<AddressSuggestion>> fetchHouses(String street, String q) async =>
      const [];
}

const _s67 = AddressSuggestion(
  label: 'улица Маншук Маметовой, 67',
  street: 'улица Маншук Маметовой',
  house: '67',
);
const _s69 = AddressSuggestion(
  label: 'улица Маншук Маметовой, 69',
  street: 'улица Маншук Маметовой',
  house: '69',
);

Future<(GlobalKey<FormState>, TextEditingController, TextEditingController)>
_pump(WidgetTester tester) async {
  final form = GlobalKey<FormState>();
  final street = TextEditingController();
  final house = TextEditingController();
  await tester.pumpWidget(
    Provider<ApiClient>.value(
      value: _FakeApi({
        'Московская 6': [_s67, _s69],
        'Московская 67': [_s67],
      }),
      child: MaterialApp(
        theme: AppTheme.build(),
        home: Scaffold(
          body: SingleChildScrollView(
            child: Form(
              key: form,
              child: AddressPicker(street: street, house: house),
            ),
          ),
        ),
      ),
    ),
  );
  return (form, street, house);
}

Future<void> _type(WidgetTester tester, String text) async {
  await tester.enterText(find.byType(TextFormField).first, text);
  await tester.pump(const Duration(milliseconds: 300));
  await tester.pump();
}

void main() {
  testWidgets('одна подсказка подставляется сама при «Заказать» (Дом, 20.12.2026)', (
    tester,
  ) async {
    final (form, street, house) = await _pump(tester);
    await _type(tester, 'Московская 67');
    expect(form.currentState!.validate(), isTrue);
    expect(street.text, 'улица Маншук Маметовой');
    expect(house.text, '67');
  });

  testWidgets('две подсказки — адрес не подставляется, просим выбрать', (
    tester,
  ) async {
    final (form, street, house) = await _pump(tester);
    await _type(tester, 'Московская 6');
    expect(form.currentState!.validate(), isFalse);
    await tester.pump();
    expect(street.text, 'Московская 6');
    expect(find.text('Выберите адрес из списка под полем'), findsOneWidget);
    // Нажали подсказку — адрес выбран, дом заполнился сам
    await tester.tap(find.text('улица Маншук Маметовой, 69'));
    await tester.pump();
    expect(house.text, '69');
    expect(form.currentState!.validate(), isTrue);
  });

  testWidgets('ушёл из поля — единственная подсказка тоже подставляется', (
    tester,
  ) async {
    final (_, street, house) = await _pump(tester);
    await _type(tester, 'Московская 67');
    FocusManager.instance.primaryFocus?.unfocus();
    await tester.pump();
    expect(street.text, 'улица Маншук Маметовой');
    expect(house.text, '67');
  });
}
