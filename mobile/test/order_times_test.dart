import 'package:flutter_test/flutter_test.dart';
import 'package:pizzburg/utils/order_times.dart';

void main() {
  final now = DateTime(2026, 12, 19, 14, 40);
  String iso(int h, int m, {int day = 19}) => DateTime(2026, 12, day, h, m).toUtc().toIso8601String();

  test('активный — оформлен и сколько минут назад', () {
    expect(orderTimesLine({'status': 'COOKING', 'createdAt': iso(14, 2)}, now: now), 'Оформлен в 14:02 · 38 мин назад');
  });
  test('предзаказ — на какое время', () {
    expect(orderTimesLine({'status': 'ACCEPTED', 'createdAt': iso(12, 0), 'scheduledAt': iso(19, 0)}, now: now), 'Предзаказ на 19:00');
  });
  test('доставлен — оформлен и доставлен', () {
    expect(
      orderTimesLine({'status': 'DELIVERED', 'createdAt': iso(14, 2), 'deliveredAt': iso(14, 48)}, now: now),
      'Оформлен 14:02 · Доставлен 14:48',
    );
  });
  test('больше часа — часы и минуты', () {
    expect(orderTimesLine({'status': 'ON_WAY', 'createdAt': iso(13, 15)}, now: now), 'Оформлен в 13:15 · 1 ч 25 мин назад');
  });
}
