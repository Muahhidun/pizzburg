import { esc } from '../telegram/telegram.service';

/**
 * Кто часто возит долго (Дом, 25.12.2026).
 *
 * Курьер может по пути таксовать или везти чужой заказ. Прямо система
 * этого не видит, но видит время: сравниваем каждую поездку с обычной для
 * такого расстояния. Одна долгая поездка — случайность, каждая третья —
 * повод спросить. Это признак, а не доказательство, так и пишем.
 */

export type Trip = {
  courierId: string;
  /** Один заказ, связка целиком или дорога назад до скана у раздачи */
  kind: 'ONE' | 'PAIR' | 'RETURN';
  minutes: number;
  /** Обычное время для такого расстояния */
  expected: number;
};

/** Долгая: в полтора раза дольше обычного и минимум на 8 минут */
export const isSlow = (t: Pick<Trip, 'minutes' | 'expected'>) =>
  t.minutes >= t.expected * 1.5 && t.minutes - t.expected >= 8;

const MIN_SLOW = 3;
const MIN_SHARE = 0.25;

export type SlowRow = {
  courierId: string;
  slow: number;
  trips: number;
  one: [number, number];
  pair: [number, number];
  returns: [number, number];
  /** На сколько минут в среднем дольше обычного — по долгим поездкам */
  extra: number;
};

/** Только те, у кого долгие поездки повторяются; самые частые — первыми */
export function slowCouriers(trips: Trip[]): SlowRow[] {
  const rows: SlowRow[] = [];
  for (const courierId of new Set(trips.map((t) => t.courierId))) {
    const mine = trips.filter((t) => t.courierId === courierId);
    const of = (kind: Trip['kind']): [number, number] => {
      const list = mine.filter((t) => t.kind === kind);
      return [list.filter(isSlow).length, list.length];
    };
    const [one, pair, returns] = [of('ONE'), of('PAIR'), of('RETURN')];
    const slow = one[0] + pair[0];
    const total = one[1] + pair[1];
    if (slow < MIN_SLOW || slow / total < MIN_SHARE) continue;
    const late = mine.filter((t) => t.kind !== 'RETURN' && isSlow(t));
    const extra = Math.round(late.reduce((s, t) => s + t.minutes - t.expected, 0) / late.length);
    rows.push({ courierId, slow, trips: total, one, pair, returns, extra });
  }
  return rows.sort((a, b) => b.slow / b.trips - a.slow / a.trips);
}

export function slowText(rows: SlowRow[], name: (courierId: string) => string): string {
  if (rows.length === 0) return '🐢 Часто возит долго: никто';
  return (
    '🐢 <b>Часто возит долго</b>\n' +
    rows
      .map((r) => {
        const parts = [
          r.one[1] ? `по одному заказу ${r.one[0]} из ${r.one[1]}` : '',
          r.pair[1] ? `по два ${r.pair[0]} из ${r.pair[1]}` : '',
        ].filter(Boolean);
        return (
          `• <b>${esc(name(r.courierId))}</b> — ${r.slow} из ${r.trips} поездок намного дольше обычного ` +
          `(${parts.join(', ')}), в среднем на ${r.extra} мин` +
          (r.returns[0] ? `; долго возвращался ${r.returns[0]} из ${r.returns[1]}` : '')
        );
      })
      .join('\n') +
    '\nСравниваем с обычным временем на такое же расстояние. Это повод спросить, а не доказательство.'
  );
}
