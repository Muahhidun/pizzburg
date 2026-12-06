/**
 * Рейтинг скорости курьеров (Дом, 06.12.2026).
 *
 * Голое «среднее время доставки» нечестно: кому достались дальние адреса,
 * у того время больше, хоть он и едет быстро. Поэтому у каждого заказа есть
 * норма — сколько в среднем едут на такое расстояние (среднее по всем
 * курьерам за 4 недели, полосами по полкилометра). Рейтинг — индекс
 * скорости: 100 — как все, 114 — на 14% быстрее. Норма — среднее, а не
 * медиана (Дом, 06.12.2026): с медианой долгие поездки тянули почти всех
 * ниже нормы, а курьеру неприятно видеть минус, когда он едет как все.
 *
 * Считаются только одиночные поездки с отметками курьера: «Забрал» сканом
 * или вручную и «Доставлен» им самим. В связке второе время включает
 * первый адрес, а отметки раздачи не говорят, сколько ехал курьер.
 */

/** day — день по времени заведения (ГГГГ-ММ-ДД): место только тем, кто ездил минимум в 2 разных дня */
export type SpeedTrip = { courierId: string; km: number; minutes: number; day?: string };

/** Полоса расстояния: по 0,5 км, всё дальше 6 км — одна полоса */
export const bandOf = (km: number) => Math.min(Math.floor(Math.max(km, 0) / 0.5), 12);

/** Явные ошибки отметок в норму и рейтинг не берём */
export const plausible = (t: { minutes: number }) => t.minutes >= 2 && t.minutes <= 90;

/**
 * Норма по расстоянию. Полоса, где поездок меньше `minSamples`, берёт
 * формулу: `base` минут на подъезд и отметку плюс `perKm` на километр.
 */
export function buildNorm(
  history: { km: number; minutes: number }[],
  opts: { minSamples?: number; base?: number; perKm?: number } = {},
): (km: number) => number {
  const { minSamples = 8, base = 4, perKm = 2.5 } = opts;
  const bands = new Map<number, number[]>();
  for (const t of history.filter(plausible)) {
    const b = bandOf(t.km);
    bands.set(b, [...(bands.get(b) ?? []), t.minutes]);
  }
  const byBand = new Map<number, number>();
  for (const [b, xs] of bands) if (xs.length >= minSamples) byBand.set(b, xs.reduce((a, x) => a + x, 0) / xs.length);
  return (km) => byBand.get(bandOf(km)) ?? base + perKm * km;
}

export type SpeedRow = { courierId: string; trips: number; days: number; percent: number; place: number | null };

/**
 * Места — только тем, у кого за неделю не меньше `minTrips` поездок и они
 * были минимум в `minDays` разных дня (Дом, 06.12.2026): по одному дню или
 * нескольким заказам скорость случайна.
 */
export function rankSpeed(
  trips: SpeedTrip[],
  norm: (km: number) => number,
  opts: { minTrips?: number; minDays?: number } = {},
): SpeedRow[] {
  const { minTrips = 10, minDays = 2 } = opts;
  const by = new Map<string, { expected: number; actual: number; trips: number; days: Set<string> }>();
  for (const t of trips.filter(plausible)) {
    const r = by.get(t.courierId) ?? { expected: 0, actual: 0, trips: 0, days: new Set<string>() };
    r.expected += norm(t.km);
    r.actual += t.minutes;
    r.trips++;
    if (t.day) r.days.add(t.day);
    by.set(t.courierId, r);
  }
  const rows: SpeedRow[] = [...by].map(([courierId, r]) => ({
    courierId,
    trips: r.trips,
    days: r.days.size,
    percent: Math.round((r.expected / r.actual - 1) * 100),
    place: null,
  }));
  const counts = (r: SpeedRow) => r.trips >= minTrips && r.days >= minDays;
  const ranked = rows.filter(counts).sort((a, b) => b.percent - a.percent || b.trips - a.trips);
  ranked.forEach((r, i) => (r.place = i + 1));
  return [...ranked, ...rows.filter((r) => !counts(r)).sort((a, b) => b.trips - a.trips)];
}

/** Индекс скорости: 100 — как все на таких расстояниях, 114 — на 14% быстрее */
export const speedIndex = (percent: number) => 100 + percent;
export const indexText = (percent: number) => `индекс ${speedIndex(percent)}`;
