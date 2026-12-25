/**
 * Оценка дня доставки (Дом, 25.12.2026). Главная мера службы — сколько
 * заказов доехало за час от оформления; остальное объясняет, почему она
 * просела. Предзаказы сюда не входят: у них своё время.
 */

export type GradedOrder = {
  number: string | number;
  createdAt: Date;
  readyAt: Date | null;
  pickedUpAt: Date | null;
  deliveredAt: Date;
};

export type Grade = 'отлично' | 'хорошо' | 'удовлетворительно' | 'плохо';
/** На чём заказ потерял больше всего времени сверх обычного */
export type LateCause = 'KITCHEN' | 'COURIER' | 'ROAD';

/** Дольше стольких минут — уже плохо, а не просто опоздание */
export const VERY_LATE_MIN = 80;
/** Обычное время этапа, мин: сверх него — потеря */
const USUAL = { KITCHEN: 25, COURIER: 10, ROAD: 20 } as const;
const ICON: Record<Grade, string> = { отлично: '🟢', хорошо: '🟢', удовлетворительно: '🟡', плохо: '🔴' };

const min = (a: Date, b: Date) => (b.getTime() - a.getTime()) / 60_000;

export function gradeOf(total: number, inTime: number, veryLate: number): Grade {
  const ok = inTime / total;
  const bad = veryLate / total;
  if (ok >= 0.9 && veryLate === 0) return 'отлично';
  if (ok >= 0.8 && bad <= 0.05) return 'хорошо';
  if (ok >= 0.7 && bad <= 0.1) return 'удовлетворительно';
  return 'плохо';
}

export function lateCause(o: GradedOrder): LateCause | null {
  if (!o.readyAt || !o.pickedUpAt) return null;
  const over: [LateCause, number][] = [
    ['KITCHEN', min(o.createdAt, o.readyAt) - USUAL.KITCHEN],
    ['COURIER', min(o.readyAt, o.pickedUpAt) - USUAL.COURIER],
    ['ROAD', min(o.pickedUpAt, o.deliveredAt) - USUAL.ROAD],
  ];
  const worst = over.sort((a, b) => b[1] - a[1])[0];
  return worst[1] > 0 ? worst[0] : null;
}

/** Строки для итога дня; пусто — оценивать нечего */
export function gradeText(orders: GradedOrder[], targetMin: number): string {
  if (orders.length === 0) return '';
  const took = (o: GradedOrder) => min(o.createdAt, o.deliveredAt);
  const late = orders.filter((o) => took(o) > targetMin);
  const veryLate = late.filter((o) => took(o) > VERY_LATE_MIN).sort((a, b) => took(b) - took(a));
  const inTime = orders.length - late.length;
  const grade = gradeOf(orders.length, inTime, veryLate.length);
  const count = (c: LateCause | null) => late.filter((o) => lateCause(o) === c).length;
  const causes = [
    [count('COURIER'), 'ждали курьера'],
    [count('KITCHEN'), 'долго готовились'],
    [count('ROAD'), 'долго ехали'],
    [count(null), 'причина не видна'],
  ].filter(([n]) => n) as [number, string][];
  return (
    `\n\n${ICON[grade]} <b>Доставка за день: ${grade}</b>\n` +
    `До ${targetMin} мин — ${inTime} из ${orders.length} (${Math.round((inTime / orders.length) * 100)}%)` +
    (late.length ? `, дольше — ${late.length}` : '') +
    (causes.length ? `: ${causes.map(([n, label]) => `${label} ${n}`).join(', ')}` : '') +
    (veryLate.length
      ? `\nДольше ${VERY_LATE_MIN} мин: ${veryLate.map((o) => `№${o.number} (${Math.round(took(o))} мин)`).join(', ')}`
      : '')
  );
}
