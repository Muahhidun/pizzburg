import '../i18n/strings.dart';

/// Время заказа для клиента (Дом, 19.12.2026): только когда оформил и когда
/// получил. Внутренние этапы (готов, забрал курьер) клиенту не показываем.
///
/// - активный: «Оформлен в 14:02 · 38 мин назад»;
/// - предзаказ, ещё не доставлен: «Предзаказ на 19:00»;
/// - доставлен: «Оформлен 14:02 · Доставлен 14:48»;
/// - отменён: «Оформлен 14:02».
String? orderTimesLine(Map data, {DateTime? now}) {
  final created = _at(data['createdAt']);
  if (created == null) return null;
  final status = data['status']?.toString() ?? 'NEW';
  final at = now ?? DateTime.now();
  if (status == 'DELIVERED') {
    final delivered = _at(data['deliveredAt']);
    return delivered == null
        ? S.placedAt(hhmm(created))
        : '${S.placedAt(hhmm(created))} · ${S.deliveredAt(hhmm(delivered))}';
  }
  if (status == 'CANCELLED') return S.placedAt(hhmm(created));
  final scheduled = _at(data['scheduledAt']);
  if (scheduled != null) {
    final sameDay = scheduled.year == at.year && scheduled.month == at.month && scheduled.day == at.day;
    return S.preorderFor(
      sameDay ? hhmm(scheduled) : '${scheduled.day} ${S.months[scheduled.month - 1]}, ${hhmm(scheduled)}',
    );
  }
  return '${S.placedIn(hhmm(created))} · ${S.agoMinutes(at.difference(created).inMinutes)}';
}

String hhmm(DateTime at) {
  final l = at.toLocal();
  return '${l.hour.toString().padLeft(2, '0')}:${l.minute.toString().padLeft(2, '0')}';
}

DateTime? _at(dynamic v) => v == null ? null : DateTime.tryParse(v.toString())?.toLocal();
