import 'dart:async';
import 'package:flutter/foundation.dart' show kIsWeb;
import 'package:flutter/material.dart';
import 'package:geolocator/geolocator.dart';
import 'package:provider/provider.dart';
import '../api/api_client.dart';
import '../api/models.dart';
import '../theme/app_theme.dart';
import '../theme/tokens.dart';
import 'package:flutter/services.dart';
import '../utils/haptics.dart';
import '../utils/input_validation.dart';
import '../widgets/motion.dart';
import '../i18n/strings.dart';

/// Выбор адреса из справочника города.
///
/// Свободный ввод улицы убран намеренно: курьер поедет по тому, что
/// написал клиент, и «Сатпаево 38» вместо «Сатпаева, 38А» стоит рейса.
/// Сначала выбирается улица, потом дом из домов этой улицы — на улице
/// Беркимбаева 217 домов, и показывать их до выбора улицы бессмысленно.
///
/// Справочник закрытый, но не глухой: у него есть «моего адреса нет».
/// Без этой лазейки новый дом или переименованная улица однажды просто не
/// дадут человеку заказать, и мы узнаем об этом только по выручке.
class AddressPicker extends StatefulWidget {
  final TextEditingController street;
  final TextEditingController house;

  const AddressPicker({super.key, required this.street, required this.house});

  @override
  State<AddressPicker> createState() => AddressPickerState();
}

class AddressPickerState extends State<AddressPicker> {
  List<AddressSuggestion> _streets = const [];
  List<AddressSuggestion> _houses = const [];
  bool _streetPicked = false;
  bool _manual = false;
  bool _requestSent = false;
  Timer? _debounce;

  /// «Определить автоматически»: идёт поиск, текст ошибки, соседние дома
  bool _detecting = false;
  String? _detectError;
  bool _detectNeedsSettings = false;
  List<AddressSuggestion> _nearby = const [];

  /// Для какого текста улицы пришли подсказки `_streets`: подставлять
  /// единственный вариант можно, только если он про то, что сейчас в поле
  String? _streetsFor;
  final _streetFocus = FocusNode();

  @override
  void initState() {
    super.initState();
    // Поле уже заполнено (адрес из своих данных) — он выбран, не набран
    _streetPicked = widget.street.text.trim().isNotEmpty;
    _streetFocus.addListener(() {
      if (!_streetFocus.hasFocus) _pickOnlyChoice();
    });
  }

  @override
  void dispose() {
    _debounce?.cancel();
    _streetFocus.dispose();
    super.dispose();
  }

  /// Единственная подсказка под набранным текстом (Дом, 20.12.2026).
  ///
  /// Не каждый догадается нажать на подсказку: набрал «московская 67»,
  /// под полем остался один адрес — его и подставляем, когда человек ушёл
  /// из поля или нажал «Заказать». Два и больше — выбирает сам.
  AddressSuggestion? _onlyChoice() {
    if (_manual || _streetPicked || _streets.length != 1) return null;
    if (_streetsFor != widget.street.text) return null;
    return _streets.first;
  }

  bool _pickOnlyChoice() {
    final only = _onlyChoice();
    if (only == null) return false;
    _pickStreet(only);
    return true;
  }

  /// Для экранов без формы (новый адрес в профиле): null — адрес выбран
  String? checkPicked() => _validateStreet(widget.street.text);

  /// Улица — только из справочника. Свободный ввод — через «Моего адреса
  /// нет в списке»: иначе курьер едет по «Беркембаева 113», которой нет.
  String? _validateStreet(String? value) {
    final basic = validateStreet(value);
    if (basic != null) return basic;
    if (_manual || _streetPicked) return null;
    if (_pickOnlyChoice()) return null;
    return S.pickAddressFromList;
  }

  void _onStreetChanged(String value) {
    _streetPicked = false;
    setState(() {
      _houses = const [];
      _nearby = const [];
    });
    _debounce?.cancel();
    // Запрос на каждую букву мигает списком под пальцем
    _debounce = Timer(const Duration(milliseconds: 250), () async {
      if (value.trim().length < 3) {
        if (mounted) setState(() => _streets = const []);
        return;
      }
      try {
        final items = await context.read<ApiClient>().suggestAddress(value);
        if (mounted) {
          setState(() {
            _streets = items;
            _streetsFor = value;
          });
        }
      } catch (_) {
        if (mounted) setState(() => _streets = const []);
      }
    });
  }

  Future<void> _pickStreet(AddressSuggestion s) async {
    Haptics.selection();
    widget.street.text = s.street;
    // Человек мог ввести «абая 38» одной строкой — тогда дом уже известен
    if (s.house.isNotEmpty) widget.house.text = s.house;
    setState(() {
      _streets = const [];
      _streetPicked = true;
      _houses = const [];
    });
    if (s.house.isEmpty) await _loadHouses('');
  }

  Future<void> _loadHouses(String query) async {
    final street = widget.street.text.trim();
    if (street.isEmpty) return;
    try {
      final items = await context.read<ApiClient>().fetchHouses(street, query);
      if (mounted) setState(() => _houses = items);
    } catch (_) {
      if (mounted) setState(() => _houses = const []);
    }
  }

  void _onHouseChanged(String value) {
    if (!_streetPicked) return;
    _debounce?.cancel();
    _debounce = Timer(
      const Duration(milliseconds: 200),
      () => _loadHouses(value),
    );
  }

  void _pickHouse(AddressSuggestion s) {
    Haptics.selection();
    setState(() {
      widget.house.text = s.house;
      _houses = const [];
    });
    FocusScope.of(context).nextFocus();
  }

  /// Адрес по геолокации телефона.
  ///
  /// Клиент пишет улицу на слух — Беркимбаева, Беркембаева, Беркинбаева, —
  /// а телефон знает, где он стоит. Берём дом из справочника, у которого
  /// есть точка: курьер едет сразу туда. Заказывают и родителям, из
  /// другого места — поэтому это кнопка, а не автозаполнение при входе.
  Future<void> _detect() async {
    Haptics.tap();
    final api = context.read<ApiClient>();
    setState(() {
      _detecting = true;
      _detectError = null;
      _detectNeedsSettings = false;
      _nearby = const [];
      _streets = const [];
      _houses = const [];
    });
    String? error;
    var needsSettings = false;
    try {
      if (!await Geolocator.isLocationServiceEnabled()) {
        error = S.detectOff;
      } else {
        var permission = await Geolocator.checkPermission();
        if (permission == LocationPermission.denied) {
          permission = await Geolocator.requestPermission();
        }
        if (permission == LocationPermission.denied ||
            permission == LocationPermission.deniedForever ||
            permission == LocationPermission.unableToDetermine) {
          error = S.detectDenied;
          needsSettings =
              !kIsWeb && permission == LocationPermission.deniedForever;
        } else {
          final pos = await Geolocator.getCurrentPosition(
            locationSettings: const LocationSettings(
              accuracy: LocationAccuracy.high,
              timeLimit: Duration(seconds: 15),
            ),
          );
          final items = await api.nearestAddress(pos.latitude, pos.longitude);
          if (!mounted) return;
          if (items.isEmpty) {
            error = S.detectNoHouse;
          } else {
            Haptics.success();
            widget.street.text = items.first.street;
            widget.house.text = items.first.house;
            setState(() {
              _streetPicked = true;
              _nearby = items;
            });
          }
        }
      }
    } catch (_) {
      error = S.detectFailed;
    }
    if (!mounted) return;
    setState(() {
      _detecting = false;
      _detectError = error;
      _detectNeedsSettings = needsSettings;
    });
  }

  void _pickNearby(AddressSuggestion s) {
    Haptics.selection();
    widget.street.text = s.street;
    widget.house.text = s.house;
    setState(() => _streetPicked = true);
  }

  /// Заявка уходит оператору, а поля открываются на свободный ввод: заказ
  /// при этом не блокируется.
  Future<void> _switchToManual() async {
    Haptics.tap();
    setState(() {
      _manual = true;
      _streets = const [];
      _houses = const [];
    });
    final typed = widget.street.text.trim();
    if (typed.isEmpty) return;
    try {
      await context.read<ApiClient>().requestAddress(typed);
      if (mounted) setState(() => _requestSent = true);
    } catch (_) {
      // Заявка — удобство для нас, а не условие заказа
    }
  }

  @override
  Widget build(BuildContext context) {
    final c = context.colors;

    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        if (!_manual) ...[
          PressScale(
            onTap: _detecting ? null : _detect,
            child: Container(
              width: double.infinity,
              padding: const EdgeInsets.symmetric(
                horizontal: Gap.lg,
                vertical: Gap.md,
              ),
              decoration: BoxDecoration(
                color: c.fillSoft,
                borderRadius: R.field,
              ),
              child: Row(
                children: [
                  _detecting
                      ? SizedBox(
                          width: 16,
                          height: 16,
                          child: CircularProgressIndicator(
                            strokeWidth: 2,
                            color: c.accent,
                          ),
                        )
                      : Icon(Icons.my_location, size: 18, color: c.accent),
                  const SizedBox(width: Gap.sm),
                  Text(
                    _detecting ? S.detectingAddress : S.detectAddress,
                    style: TextStyle(
                      fontSize: 14,
                      fontWeight: FontWeight.w700,
                      color: c.accent,
                    ),
                  ),
                ],
              ),
            ),
          ),
          if (_detectError != null)
            Padding(
              padding: const EdgeInsets.only(top: Gap.sm, left: Gap.xs),
              child: Text(
                _detectError!,
                style: TextStyle(fontSize: 12, color: c.warnText),
              ),
            ),
          if (_detectNeedsSettings)
            PressScale(
              onTap: () => Geolocator.openAppSettings(),
              child: Padding(
                padding: const EdgeInsets.all(Gap.xs),
                child: Text(
                  S.openSettings,
                  style: TextStyle(
                    fontSize: 12.5,
                    fontWeight: FontWeight.w600,
                    color: c.accent,
                    decoration: TextDecoration.underline,
                    decorationColor: c.accent,
                  ),
                ),
              ),
            ),
          if (_nearby.length > 1) ...[
            Padding(
              padding: const EdgeInsets.only(top: Gap.sm, left: Gap.xs),
              child: Text(
                S.detectCheckHouse,
                style: TextStyle(fontSize: 12, color: c.muted),
              ),
            ),
            const SizedBox(height: 6),
            Wrap(
              spacing: Gap.sm,
              runSpacing: Gap.sm,
              children: [
                for (final n in _nearby)
                  PressScale(
                    onTap: () => _pickNearby(n),
                    child: Container(
                      padding: const EdgeInsets.symmetric(
                        horizontal: Gap.md,
                        vertical: 8,
                      ),
                      decoration: BoxDecoration(
                        color:
                            widget.street.text == n.street &&
                                widget.house.text == n.house
                            ? c.accent
                            : c.fillSoft,
                        borderRadius: R.pill,
                      ),
                      child: Text(
                        n.label,
                        style: TextStyle(
                          fontSize: 12.5,
                          fontWeight: FontWeight.w600,
                          color:
                              widget.street.text == n.street &&
                                  widget.house.text == n.house
                              ? c.surface
                              : c.ink,
                        ),
                      ),
                    ),
                  ),
              ],
            ),
          ],
          const SizedBox(height: Gap.sm),
        ],
        FieldCard(
          label: S.street,
          controller: widget.street,
          formatters: streetInputFormatters,
          validator: _validateStreet,
          focusNode: _streetFocus,
          capitalize: true,
          onChanged: _manual ? null : _onStreetChanged,
        ),
        if (_streets.isNotEmpty)
          _SuggestList(
            items: _streets,
            icon: Icons.place_outlined,
            onTap: _pickStreet,
          ),

        const SizedBox(height: Gap.sm),
        FieldCard(
          label: S.house,
          controller: widget.house,
          formatters: houseInputFormatters,
          validator: validateHouse,
          onChanged: _manual ? null : _onHouseChanged,
        ),
        if (_houses.isNotEmpty)
          _SuggestList(
            items: _houses,
            icon: Icons.home_outlined,
            labelOf: (s) => s.house,
            onTap: _pickHouse,
          ),

        if (_manual)
          Padding(
            padding: const EdgeInsets.only(top: Gap.sm, left: Gap.xs),
            child: Text(
              _requestSent ? S.savedOperatorWillCheck : S.operatorWillCheck,
              style: TextStyle(fontSize: 11.5, color: c.warnText),
            ),
          )
        else if (_streetPicked)
          Padding(
            padding: const EdgeInsets.only(top: Gap.sm, left: Gap.xs),
            child: Text(
              // Пока дом не выбран, проверена только улица — обещать
              // «адрес есть» рано, это разные утверждения.
              widget.house.text.trim().isEmpty
                  ? S.streetInDirectory
                  : S.addressInDirectory,
              style: TextStyle(fontSize: 11.5, color: c.accent),
            ),
          )
        else
          Padding(
            padding: const EdgeInsets.only(top: Gap.sm),
            child: PressScale(
              onTap: _switchToManual,
              child: Padding(
                padding: const EdgeInsets.symmetric(
                  horizontal: Gap.xs,
                  vertical: Gap.xs,
                ),
                child: Text(
                  S.myAddressNotListed,
                  style: TextStyle(
                    fontSize: 12.5,
                    fontWeight: FontWeight.w600,
                    color: c.muted,
                    decoration: TextDecoration.underline,
                    decorationColor: c.muted,
                  ),
                ),
              ),
            ),
          ),
      ],
    );
  }
}

/// Список подсказок под полем
class _SuggestList extends StatelessWidget {
  final List<AddressSuggestion> items;
  final IconData icon;
  final String Function(AddressSuggestion)? labelOf;
  final void Function(AddressSuggestion) onTap;

  const _SuggestList({
    required this.items,
    required this.icon,
    required this.onTap,
    this.labelOf,
  });

  @override
  Widget build(BuildContext context) {
    final c = context.colors;
    return Container(
      margin: const EdgeInsets.only(top: 6),
      // Ограничиваем высоту: домов на улице бывает две сотни, и список
      // не должен выталкивать кнопку оформления за экран.
      constraints: const BoxConstraints(maxHeight: 220),
      decoration: BoxDecoration(color: c.fillSoft, borderRadius: R.field),
      child: ListView.builder(
        shrinkWrap: true,
        padding: EdgeInsets.zero,
        itemCount: items.length,
        itemBuilder: (context, i) {
          final item = items[i];
          return PressScale(
            onTap: () => onTap(item),
            child: Container(
              width: double.infinity,
              padding: const EdgeInsets.symmetric(
                horizontal: Gap.lg,
                vertical: Gap.md,
              ),
              child: Row(
                children: [
                  Icon(icon, size: 16, color: c.muted),
                  const SizedBox(width: Gap.sm),
                  Expanded(
                    child: Text(
                      labelOf?.call(item) ?? item.label,
                      style: const TextStyle(fontSize: 13.5),
                    ),
                  ),
                ],
              ),
            ),
          );
        },
      ),
    );
  }
}

class FieldCard extends StatelessWidget {
  final String label;
  final TextEditingController controller;
  final List<TextInputFormatter>? formatters;
  final TextInputType? keyboard;
  final String? Function(String?)? validator;
  final int maxLines;
  final bool capitalize;
  final ValueChanged<String>? onChanged;
  final FocusNode? focusNode;

  const FieldCard({
    super.key,
    required this.label,
    required this.controller,
    this.formatters,
    this.keyboard,
    this.validator,
    this.maxLines = 1,
    this.capitalize = false,
    this.onChanged,
    this.focusNode,
  });

  @override
  Widget build(BuildContext context) {
    final c = context.colors;
    return TextFormField(
      controller: controller,
      focusNode: focusNode,
      inputFormatters: formatters,
      keyboardType: keyboard,
      maxLines: maxLines,
      validator: validator,
      onChanged: onChanged,
      textCapitalization: capitalize
          ? TextCapitalization.words
          : TextCapitalization.none,
      style: const TextStyle(fontSize: 14.5, fontWeight: FontWeight.w600),
      decoration: InputDecoration(
        labelText: label,
        labelStyle: TextStyle(fontSize: 13, color: c.muted),
        floatingLabelBehavior: FloatingLabelBehavior.always,
        filled: true,
        // Фон страницы, а не «светлое»: поле должно быть цветом того, на
        // чём лежит, — рамка и так его очерчивает. Иначе в тёмной теме
        // получается белый прямоугольник со светлым текстом внутри.
        fillColor: c.page,
        contentPadding: const EdgeInsets.symmetric(
          horizontal: Gap.lg,
          vertical: Gap.md,
        ),
        border: OutlineInputBorder(
          borderRadius: R.field,
          borderSide: BorderSide(color: c.border, width: 1.5),
        ),
        enabledBorder: OutlineInputBorder(
          borderRadius: R.field,
          borderSide: BorderSide(color: c.border, width: 1.5),
        ),
        focusedBorder: OutlineInputBorder(
          borderRadius: R.field,
          borderSide: BorderSide(color: c.accent, width: 1.5),
        ),
      ),
    );
  }
}
