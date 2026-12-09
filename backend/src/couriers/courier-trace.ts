import { distanceKm } from './batching';

/**
 * Визит курьера к адресу по трансляции геопозиции (Дом, 09.12.2026).
 *
 * Разбор пробы 08.12: точки приходят раз в 4 с в движении, а стоя Телеграм
 * может молчать минутами. Поэтому «простоял у дома» считаем от первой точки
 * рядом с адресом до первой точки, уже отъехавшей от него (а не по числу
 * точек): машина, проезжающая мимо, пробывает рядом меньше минуты, а курьер,
 * отдающий заказ, — от полутора минут.
 */
export type TracePoint = { at: Date; lat: number; lng: number; acc: number | null };

export type Visit = {
  /** Первая точка ближе `nearM` */
  arrivedAt: Date;
  /** Когда отошёл дальше `nearM` (последний раз), null — ещё рядом */
  exitAt: Date | null;
  /** Первая точка дальше `leaveM` — уехал; null — ещё не уехал */
  leftAt: Date | null;
  /** Ближайшая точка к адресу, м */
  distanceM: number;
  /** Где стоял (ближайшая точка) — в задачу как место выдачи */
  lat: number;
  lng: number;
};

export const TRACE = {
  /** Рядом с домом — как у ручной проверки «Я на месте» */
  nearM: 150,
  /** Дальше — уехал. Между nearM и leaveM — прыжки GPS у дома, не отъезд */
  leaveM: 300,
  /** Сколько надо пробыть у дома, чтобы это был визит, а не проезд */
  minStayMs: 90_000,
  /** Точки грубее — не верим (в подъезде, в лифте) */
  maxAccM: 100,
};

export type TraceOpts = typeof TRACE;

/** Точки из событий LIVE_LOCATION (без координат — точки вне смены, пропускаем) */
export function tracePoints(events: { at: Date; meta: unknown }[]): TracePoint[] {
  const out: TracePoint[] = [];
  for (const e of events) {
    const m = (e.meta ?? {}) as { lat?: unknown; lng?: unknown; acc?: unknown };
    if (typeof m.lat !== 'number' || typeof m.lng !== 'number') continue;
    out.push({ at: e.at, lat: m.lat, lng: m.lng, acc: typeof m.acc === 'number' ? m.acc : null });
  }
  return out;
}

/**
 * Первый визит к адресу в точках (по времени): пробыл рядом не меньше
 * `minStayMs`. Время «рядом» — от первой точки ближе `nearM` до момента, когда
 * отошёл дальше `nearM` (если так и не отошёл — до `now`: стоя Телеграм молчит).
 */
export function findVisit(
  points: TracePoint[],
  target: { lat: number; lng: number },
  now: Date,
  opts: TraceOpts = TRACE,
): Visit | null {
  let start: TracePoint | null = null;
  let exitAt: Date | null = null;
  let best = Infinity;
  let bestP: TracePoint | null = null;

  const visit = (leftAt: Date | null): Visit => ({
    arrivedAt: start!.at,
    exitAt,
    leftAt,
    distanceM: Math.round(best),
    lat: bestP!.lat,
    lng: bestP!.lng,
  });
  const stayed = (until: Date) => until.getTime() - start!.at.getTime() >= opts.minStayMs;

  for (const p of points) {
    if (p.acc != null && p.acc > opts.maxAccM) continue;
    const d = distanceKm(p, target) * 1000;
    if (!start) {
      if (d <= opts.nearM) {
        start = p;
        exitAt = null;
        best = d;
        bestP = p;
      }
      continue;
    }
    if (d <= opts.nearM) {
      exitAt = null;
      if (d < best) {
        best = d;
        bestP = p;
      }
      continue;
    }
    if (!exitAt) exitAt = p.at;
    if (d <= opts.leaveM) continue;
    // Уехал: был ли это визит или проезд мимо
    if (stayed(exitAt)) return visit(p.at);
    start = null;
    exitAt = null;
    best = Infinity;
    bestP = null;
  }
  if (start && stayed(exitAt ?? now)) return visit(null);
  return null;
}

/** Когда считать заказ отданным: ушёл от дома, а если ещё у дома — сейчас */
export function handoffAt(v: Visit, now: Date): Date {
  return v.exitAt ?? v.leftAt ?? now;
}
