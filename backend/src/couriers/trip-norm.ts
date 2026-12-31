import { distanceKm, Point } from './batching';

/**
 * Обычное время поездки и когда курьер из него заметно вышел (Дом,
 * 29.12.2026: «все ещё везёте?» приходило раньше, чем заказ можно довезти).
 *
 * Обычное время — от «Забрал» до «Доставлен» на такое расстояние по прямой:
 * середина (медиана) одиночных поездок за 4 недели. Медиана, а не среднее:
 * несколько очень долгих поездок её не сдвигают. Формула — по поездкам
 * 25–29.12: до 1 км — 12 мин, 1–2 — 15, 2–3 — 18; минут 6 из них курьер
 * выходит из ТРЦ и садится в машину.
 *
 * Чтобы задержки сами не стали нормой, время полосы не уходит от формулы
 * дальше `MAX_DRIFT`, и поправки «сегодня все едут долго» нет намеренно.
 */
const BASE_MIN = 10.5;
const PER_KM_MIN = 3;
const MAX_DRIFT = 0.25;
/** Полосы по километру; меньше поездок — берём формулу */
const MIN_SAMPLES = 20;
/** Адрес без точки на карте: обычная поездка в среднем по городу */
const UNKNOWN_KM = 1.5;

export type TripNorm = (km: number | null) => number;

const formula = (km: number) => BASE_MIN + PER_KM_MIN * km;
const band = (km: number) => Math.min(Math.floor(Math.max(km, 0)), 5);

export function buildTripNorm(history: { km: number; minutes: number }[] = []): TripNorm {
  const bands = new Map<number, number[]>();
  for (const t of history) {
    // Меньше 2 минут и больше полутора часов — ошибка отметки, не поездка
    if (t.minutes < 2 || t.minutes > 90) continue;
    bands.set(band(t.km), [...(bands.get(band(t.km)) ?? []), t.minutes / formula(t.km)]);
  }
  const factor = new Map<number, number>();
  for (const [b, xs] of bands) {
    if (xs.length < MIN_SAMPLES) continue;
    xs.sort((a, z) => a - z);
    const mid = xs.length >> 1;
    const median = xs.length % 2 ? xs[mid] : (xs[mid - 1] + xs[mid]) / 2;
    factor.set(b, Math.min(1 + MAX_DRIFT, Math.max(1 - MAX_DRIFT, median)));
  }
  return (km) => {
    const d = km ?? UNKNOWN_KM;
    return formula(d) * (factor.get(band(d)) ?? 1);
  };
}

/** Второй в связке: переезд от первого клиента и остановка у второго */
export function secondLegMin(km: number | null, cfg: { driveMinPerKm: number; stopMin: number }): number {
  return cfg.stopMin + cfg.driveMinPerKm * (km ?? UNKNOWN_KM);
}

/** Спросить курьера: на 30% дольше обычного и минимум на 5 минут */
export const askAfterMin = (expected: number) => Math.ceil(Math.max(expected * 1.3, expected + 5));

/**
 * Тревога кассирам: в полтора раза дольше и минимум на 8 минут — та же
 * мерка, что в недельном «Кто часто возит долго» (slow-trips.ts).
 */
export const alertAfterMin = (expected: number) => Math.ceil(Math.max(expected * 1.5, expected + 8));

/** За сколько смотрим движение и сколько надо приблизиться, чтобы «едет» */
export const APPROACH_WINDOW_MS = 3 * 60_000;
const APPROACH_KM = 0.2;
/** Свежая точка: стоя Телеграм молчит, а в движении шлёт раз в несколько секунд */
const FRESH_MS = 90_000;

/**
 * Едет ли курьер к клиенту прямо сейчас — тогда вопрос не нужен. Точки по
 * времени; нет свежей точки (стоит, выключил трансляцию) — считаем, что нет.
 */
export function approaching(points: (Point & { at: Date })[], target: Point, now: Date): boolean {
  const recent = points.filter((p) => now.getTime() - p.at.getTime() <= APPROACH_WINDOW_MS);
  if (recent.length < 2) return false;
  const last = recent[recent.length - 1];
  if (now.getTime() - last.at.getTime() > FRESH_MS) return false;
  return distanceKm(recent[0], target) - distanceKm(last, target) >= APPROACH_KM;
}
