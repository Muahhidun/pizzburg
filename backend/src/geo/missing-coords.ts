/**
 * Адреса заказов без координат (Дом, 12.12.2026).
 *
 * Без точки адреса раздача не может проверить, в одну ли сторону два
 * заказа связки, и отдаёт второй заказ вслепую: 11.12 курьеру достались
 * два адреса в разные концы города. Оператора, который разбирал бы
 * заявки «моего адреса нет», нет, поэтому точки берём из того, что уже
 * есть: где курьеры нажимали «Доставлен» по этому адресу. Подсказку
 * проверяет и сохраняет человек в админке.
 */

import { distanceKm, Point } from '../couriers/batching';
import { normalize, streetKey, streetTokens } from './address-search';

/** Один и тот же дом под разным написанием — один ключ */
export function houseKey(street: string, house: string): string {
  return `${streetKey(street)}|${normalize(house).replace(/\s+/g, '')}`;
}

/**
 * Номер дома, вписанный в улицу (Дом, 19.12.2026): клиент, не нашедший дом
 * в подсказках, пишет «улица Мухтара Ауэзова 32/3» в улицу и ещё раз «32/3»
 * (или подъезд «2», или «абая 72») в дом. Такой адрес не находился в
 * справочнике, на карте показывался «32/3, 32/3», а сохранённая точка
 * завела бы в справочник улицу «…Ауэзова 32/3». Номер в конце улицы —
 * и есть дом: в поле «дом» тогда чаще подъезд или квартира.
 *
 * Не трогаем, если без номера от улицы остаётся только тип («мкр 6»: 6 —
 * это микрорайон, не дом) или короткий обрывок.
 */
const TAIL_NUMBER = /^(.*?[^\d\s,./-])[\s,]+(?:д\.?|дом)?\s*(\d+\s*[а-яёa-z]?(?:\s*[/-]\s*\d+\s*[а-яёa-z]?)?)\s*$/i;

export function tidyAddress(street: string, house: string): { street: string; house: string } {
  const s = street.trim().replace(/[\s,]+$/, '');
  const h = house.trim();
  const m = s.match(TAIL_NUMBER);
  if (m) {
    const base = m[1].trim();
    if (streetTokens(base).some((w) => w.length >= 3 && /[a-zа-я]/.test(w))) {
      return { street: base, house: m[2].replace(/\s+/g, '') };
    }
  }
  // Улица записана ещё раз в поле дома: «Абая» + «абая 72»
  const hm = h.match(TAIL_NUMBER);
  if (hm && s && streetKey(hm[1]) === streetKey(s)) return { street: s, house: hm[2].replace(/\s+/g, '') };
  return { street: s, house: h };
}

const inRange = (p: Point) =>
  Number.isFinite(p.lat) && Number.isFinite(p.lng) && Math.abs(p.lat) <= 90 && Math.abs(p.lng) <= 180 && !(p.lat === 0 && p.lng === 0);

/**
 * Точка из того, что вставили в поле:
 * - «51.7298, 75.3221» — широта, долгота (так копирует Google и 2ГИС «Координаты»);
 * - ссылка 2ГИС: `?m=75.32,51.72/16`, `/geo/75.32,51.72`, `points/|75.32,51.72` — у 2ГИС долгота первой;
 * - ссылка Google Maps: `@51.72,75.32,17z` или `?q=51.72,75.32`.
 */
export function parsePoint(text: string): Point | null {
  const s = decodeSafe(text.trim());
  if (!s) return null;
  const num = '(-?\\d{1,3}(?:\\.\\d+)?)';
  const pick = (re: RegExp, lngFirst: boolean): Point | null => {
    const m = s.match(re);
    if (!m) return null;
    const a = Number(m[1]);
    const b = Number(m[2]);
    const p = lngFirst ? { lat: b, lng: a } : { lat: a, lng: b };
    return inRange(p) ? p : null;
  };
  if (/2gis\./i.test(s)) {
    return (
      pick(new RegExp(`[?&]m=${num},${num}`), true) ??
      pick(new RegExp(`/geo/${num},${num}`), true) ??
      pick(new RegExp(`\\|${num},${num}`), true) ??
      pick(new RegExp(`/${num},${num}(?:/|$|\\?)`), true)
    );
  }
  if (/google\.|goo\.gl/i.test(s)) {
    return pick(new RegExp(`@${num},${num}`), false) ?? pick(new RegExp(`[?&](?:q|query|ll)=${num},${num}`), false);
  }
  return pick(new RegExp(`^${num}\\s*[,; ]\\s*${num}$`), false);
}

function decodeSafe(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/** Ближе стольких метров к заведению «Доставлен» нажали у раздачи — не в счёт */
const AT_VENUE_M = 250;
/** Отметки дальше стольких метров от середины — промах, не в счёт */
const SPREAD_M = 300;

function median(values: number[]): number {
  const v = [...values].sort((a, b) => a - b);
  const mid = Math.floor(v.length / 2);
  return v.length % 2 ? v[mid] : (v[mid - 1] + v[mid]) / 2;
}

/**
 * Подсказка точки по отметкам «Доставлен»: середина (медиана) отметок,
 * без нажатых у раздачи и без промахов. Одна отметка — тоже подсказка,
 * но слабая: число отметок показываем рядом.
 */
export function handoffSuggestion(
  marks: Point[],
  venues: Point[],
): { point: Point; used: number; total: number } | null {
  const away = marks.filter(
    (m) => inRange(m) && venues.every((v) => distanceKm(m, v) * 1000 > AT_VENUE_M),
  );
  if (away.length === 0) return null;
  const mid = { lat: median(away.map((m) => m.lat)), lng: median(away.map((m) => m.lng)) };
  const near = away.filter((m) => distanceKm(m, mid) * 1000 <= SPREAD_M);
  if (near.length === 0) return null;
  const point = {
    lat: round6(near.reduce((s, m) => s + m.lat, 0) / near.length),
    lng: round6(near.reduce((s, m) => s + m.lng, 0) / near.length),
  };
  return { point, used: near.length, total: marks.length };
}

const round6 = (n: number) => Math.round(n * 1e6) / 1e6;

export type MissingTask = {
  street: string;
  house: string;
  number: string;
  at: Date;
  handoff: Point | null;
};

export type MissingAddress = {
  key: string;
  street: string;
  house: string;
  orders: number;
  lastAt: Date;
  lastNumber: string;
  suggestion: { lat: number; lng: number; used: number; total: number } | null;
};

/** Сгруппировать заказы по дому, самые частые — первыми */
export function groupMissing(tasks: MissingTask[], venues: Point[]): MissingAddress[] {
  const groups = new Map<string, MissingTask[]>();
  for (const t of tasks) {
    // Заглушка, которую мы сами шлём в Poster вместо адреса — это не дом
    if (/^адрес\s*—\s*в приложении/i.test(t.street.trim())) continue;
    const key = houseKey(t.street, t.house);
    groups.set(key, [...(groups.get(key) ?? []), t]);
  }
  return [...groups.entries()]
    .map(([key, rows]) => {
      const last = rows.reduce((a, b) => (b.at > a.at ? b : a));
      const s = handoffSuggestion(
        rows.flatMap((r) => (r.handoff ? [r.handoff] : [])),
        venues,
      );
      return {
        key,
        street: last.street,
        house: last.house,
        orders: rows.length,
        lastAt: last.at,
        lastNumber: last.number,
        suggestion: s ? { ...s.point, used: s.used, total: s.total } : null,
      };
    })
    .sort((a, b) => b.orders - a.orders || b.lastAt.getTime() - a.lastAt.getTime());
}
