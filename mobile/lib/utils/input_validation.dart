import 'package:flutter/services.dart';
import '../i18n/strings.dart';

const _letters = r"A-Za-zА-Яа-яЁёӘәҒғҚқҢңӨөҰұҮүҺһІі";

/// Форматирует любой допустимый ввод как +7 (707) 123-45-67
/// и физически не даёт ввести больше десяти цифр после +7.
class KzPhoneInputFormatter extends TextInputFormatter {
  @override
  TextEditingValue formatEditUpdate(
    TextEditingValue oldValue,
    TextEditingValue newValue,
  ) {
    if (newValue.text.isEmpty) return newValue;

    var digits = _significantDigits(newValue.text);

    // Удаление символа форматирования не должно быть холостым.
    //
    // На «+7 (708)» backspace стирает скобку, форматтер тут же дорисовывает
    // её обратно — текст не меняется, и номер становится невозможно
    // исправить. Поэтому если после удаления набор цифр не изменился,
    // убираем последнюю цифру: пользователь хотел стереть именно её.
    final deleting = newValue.text.length < oldValue.text.length;
    if (deleting && digits == _significantDigits(oldValue.text)) {
      if (digits.isEmpty) return newValue;
      digits = digits.substring(0, digits.length - 1);
    }

    final out = StringBuffer('+7');
    if (digits.isNotEmpty) {
      out.write(' (');
      out.write(digits.substring(0, digits.length < 3 ? digits.length : 3));
    }
    if (digits.length >= 3) out.write(')');
    if (digits.length > 3) {
      out.write(
        ' ${digits.substring(3, digits.length < 6 ? digits.length : 6)}',
      );
    }
    if (digits.length > 6) {
      out.write(
        '-${digits.substring(6, digits.length < 8 ? digits.length : 8)}',
      );
    }
    if (digits.length > 8) {
      out.write(
        '-${digits.substring(8, digits.length < 10 ? digits.length : 10)}',
      );
    }

    final text = out.toString();
    return TextEditingValue(
      text: text,
      selection: TextSelection.collapsed(offset: text.length),
    );
  }

  /// Цифры номера без кода страны: «+7 (708) 12» → «70812»
  static String _significantDigits(String raw) {
    var digits = raw.replaceAll(RegExp(r'\D'), '');
    final hasFormattedPrefix = raw.trimLeft().startsWith('+7');
    if (hasFormattedPrefix && digits.startsWith('7')) {
      digits = digits.substring(1);
    } else if (digits.length > 10 &&
        (digits.startsWith('7') || digits.startsWith('8'))) {
      digits = digits.substring(1);
    }
    return digits.length > 10 ? digits.substring(0, 10) : digits;
  }
}

/// Приводит номер из API или другого экрана к той же маске, что и поле ввода.
String formatKzPhone(String raw) {
  if (raw.trim().isEmpty) return '';
  return KzPhoneInputFormatter()
      .formatEditUpdate(TextEditingValue.empty, TextEditingValue(text: raw))
      .text;
}

final nameInputFormatters = <TextInputFormatter>[
  FilteringTextInputFormatter.allow(RegExp("[$_letters '’-]")),
  LengthLimitingTextInputFormatter(60),
];

final streetInputFormatters = <TextInputFormatter>[
  FilteringTextInputFormatter.allow(RegExp("[${_letters}0-9 .,'’№/()\\-]")),
  LengthLimitingTextInputFormatter(100),
];

final houseInputFormatters = <TextInputFormatter>[
  FilteringTextInputFormatter.allow(RegExp("[${_letters}0-9 ./\\-]")),
  LengthLimitingTextInputFormatter(20),
];

final flatInputFormatters = <TextInputFormatter>[
  FilteringTextInputFormatter.allow(RegExp("[${_letters}0-9/\\-]")),
  LengthLimitingTextInputFormatter(12),
];

final entranceInputFormatters = <TextInputFormatter>[
  FilteringTextInputFormatter.digitsOnly,
  LengthLimitingTextInputFormatter(3),
];

// Минус убран: на цифровой клавиатуре iOS его всё равно нет, а этаж «−1»
// пишут как «0» или «цоколь» в комментарии.
final floorInputFormatters = <TextInputFormatter>[
  FilteringTextInputFormatter.digitsOnly,
  LengthLimitingTextInputFormatter(3),
];

final commentInputFormatters = <TextInputFormatter>[
  LengthLimitingTextInputFormatter(300),
];

String? validateKzPhone(String? value) {
  final digits = (value ?? '').replaceAll(RegExp(r'\D'), '');
  return RegExp(r'^7\d{10}$').hasMatch(digits) ? null : S.enterFullPhone;
}

String? validateName(String? value) {
  final text = (value ?? '').trim();
  if (text.isEmpty) return null;
  if (text.length < 2) return S.nameTooShort;
  return RegExp("^[$_letters]+(?:[ '’-][$_letters]+)*\$").hasMatch(text)
      ? null
      : S.lettersOnly;
}

/// Имя в заказе обязательно (Дом, 29.11.2026): клиентов узнают по имени
String? validateRequiredName(String? value) {
  if ((value ?? '').trim().isEmpty) return S.enterName;
  return validateName(value);
}

String? validateStreet(String? value) {
  final text = (value ?? '').trim();
  if (text.length < 2) return S.specifyStreet;
  return RegExp("^[${_letters}0-9 .,'’№/()\\-]+\$").hasMatch(text)
      ? null
      : S.checkStreetName;
}

String? validateHouse(String? value) {
  final text = (value ?? '').trim();
  if (text.isEmpty) return S.specifyHouse;
  return RegExp("^(?=.*[0-9])[${_letters}0-9 ./\\-]{1,20}\$").hasMatch(text)
      ? null
      : S.houseExample;
}

String? validateFlat(String? value) {
  final text = (value ?? '').trim();
  if (text.isEmpty) return null;
  return RegExp(
        "^[0-9]{1,5}[$_letters]?(?:[/\\-][0-9]{1,5}[$_letters]?)?\$",
      ).hasMatch(text)
      ? null
      : S.flatExample;
}

String? validateEntrance(String? value) {
  final text = (value ?? '').trim();
  if (text.isEmpty) return null;
  return RegExp(r'^\d{1,3}$').hasMatch(text) ? null : S.numberOnly;
}

String? validateFloor(String? value) {
  final text = (value ?? '').trim();
  if (text.isEmpty) return null;
  return RegExp(r'^-?\d{1,2}$').hasMatch(text) ? null : S.floorExample;
}

String? validateComment(String? value) {
  return (value ?? '').length <= 300 ? null : S.max300Chars;
}
