import { distanceKm, Point } from './batching';
import { findVisit, TRACE, TracePoint } from './courier-trace';

/**
 * Разбор поездки по трансляции (Дом, 29.12.2026): сразу ли курьер поехал к
 * клиенту и сразу ли вернулся в ТРЦ. Ищем крюк, долгую стоянку не у
 * клиента, не тот порядок адресов и долгий возврат.
 *
 * Это повод посмотреть карту, а не доказательство: заправка, объезд и
 * закрытый двор выглядят так же, а попутчик по дороге не виден вовсе.
 * Пороги — по 188 поездкам 25–29.12: обычный путь в 1,3–1,8 раза длиннее
 * прямой, возврат — около 9 минут.
 *
 * С 02.01.2027 пройденное сверяем с путём по дорогам (road-graph.ts): за
 * железную дорогу прямая 3 км, а ехать 7,5. Прямая — если дорог города нет.
 */
export const ROUTE = {
  /** Крюк: путь во столько раз длиннее прямой и минимум на столько км */
  detourRatio: 2.5,
  detourKm: 2,
  /** То же от пути по дорогам: 2,5 прямых ≈ 1,8 обычного пути (streetRatio) */
  roadRatio: 1.8,
  /** Стоянка не у клиента и не у раздачи */
  stopMin: 7,
  /** Дальше от раздачи и клиента — уже «не там» */
  awayKm: 0.25,
  /** Возврат: вдвое дольше обычного и минимум на столько минут */
  backRatio: 2,
  backExtraMin: 10,
  /** Без точек, а за это время уехал: трансляцию выключали */
  gapMin: 10,
  gapKm: 0.5,
  /**
   * В группу — только явное: потерял на возврате столько минут сверх
   * обычного или проехал столько км сверх нормального пути по улицам
   * (по дорогам, а без них — прямая × streetRatio). Остальное видно на карте поездки.
   * 25–29.12 из 234 поездок: у самого дисциплинированного 1 из 42, у
   * того, кто правда задерживается, 11 из 39 (было 13 и 23).
   */
  loudBackMin: 20,
  loudKm: 5,
  streetRatio: 1.4,
} as const;

/** Шаг пути: мельче — дрожание GPS на месте */
const STEP_KM = 0.04;
const STAY_KM = 0.1;

export type Stop = Point & { from: Date; minutes: number };
export type RouteLeg = {
  km: number;
  straightKm: number;
  /** Обычный путь по дорогам; null — дорог города нет */
  roadKm: number | null;
  minutes: number;
  stops: Stop[];
  gapMin: number;
};
export type RouteIssue =
  | { kind: 'DETOUR' | 'BACK_DETOUR'; km: number; straightKm: number; roadKm?: number | null }
  | { kind: 'STOP' | 'BACK_STOP'; minutes: number; at: string }
  | { kind: 'ORDER' }
  | { kind: 'BACK_LONG'; minutes: number; usual: number; returned: boolean }
  | { kind: 'GAP'; minutes: number };

const minutesBetween = (a: Date, b: Date) => (b.getTime() - a.getTime()) / 60_000;

/** Точки грубее 100 м путь только портят */
export const clean = (points: TracePoint[]) => points.filter((p) => p.acc == null || p.acc <= TRACE.maxAccM);

/** Путь по точкам, км */
export function pathKm(points: Point[]): number {
  let sum = 0;
  let last = points[0];
  for (const p of points) {
    const d = distanceKm(last, p);
    if (d < STEP_KM) continue;
    sum += d;
    last = p;
  }
  return sum;
}

/**
 * Стоянки от `minMin` минут. Стоя Телеграм молчит, поэтому длина стоянки —
 * до первой точки, уже отъехавшей от неё. `near` — где стоять нормально.
 */
export function stopsOf(points: TracePoint[], end: Date, near: Point[], minMin: number = ROUTE.stopMin): Stop[] {
  const out: Stop[] = [];
  let i = 0;
  while (i < points.length) {
    let j = i;
    while (j + 1 < points.length && distanceKm(points[i], points[j + 1]) < STAY_KM) j++;
    const until = j + 1 < points.length ? points[j + 1].at : end;
    // Молчал и оказался далеко — это выключенная трансляция, не стоянка
    const jumped = j + 1 < points.length && distanceKm(points[j], points[j + 1]) >= ROUTE.gapKm;
    const minutes = minutesBetween(points[i].at, jumped ? points[j].at : until);
    if (minutes >= minMin && near.every((n) => distanceKm(points[i], n) > ROUTE.awayKm)) {
      out.push({ lat: points[i].lat, lng: points[i].lng, from: points[i].at, minutes });
    }
    i = j + 1;
  }
  return out;
}

/** Самый долгий разрыв, за который курьер успел уехать, мин */
export function gapOf(points: TracePoint[]): number {
  let max = 0;
  for (let i = 1; i < points.length; i++) {
    if (distanceKm(points[i - 1], points[i]) < ROUTE.gapKm) continue;
    max = Math.max(max, minutesBetween(points[i - 1].at, points[i].at));
  }
  return max;
}

function legOf(points: TracePoint[], from: Date, to: Date, straightKm: number, roadKm: number | null, near: Point[]): RouteLeg {
  return {
    km: pathKm(points),
    straightKm,
    roadKm,
    minutes: minutesBetween(from, to),
    stops: stopsOf(points, to, near),
    gapMin: gapOf(points),
  };
}

/** Сколько км до адреса обычно едут */
const normalKm = (l: Pick<RouteLeg, 'straightKm' | 'roadKm'>) =>
  l.roadKm == null ? l.straightKm * ROUTE.streetRatio : Math.max(l.roadKm, l.straightKm);

function isDetour(l: RouteLeg): boolean {
  if (l.roadKm == null) {
    return l.km >= Math.max(l.straightKm, 0.3) * ROUTE.detourRatio && l.km - l.straightKm >= ROUTE.detourKm;
  }
  // В дальней поездке 5 лишних км — крюк, даже если это не «в 1,8 раза»
  return extraKm(l) >= ROUTE.detourKm && (l.km >= normalKm(l) * ROUTE.roadRatio || extraKm(l) >= ROUTE.loudKm);
}

/** Обычный возврат: подъезд, парковка и дорога (25–29.12: ~2 км — 9 мин) */
export const usualBackMin = (km: number) => 4 + 2.5 * km;

/** Когда курьер снова у раздачи: первая точка рядом с ней, но после того, как от неё отъезжал */
export function backAt(points: TracePoint[], venue: Point): Date | null {
  return points.find((p) => distanceKm(p, venue) <= ROUTE.awayKm)?.at ?? null;
}

export type TripInput = {
  venue: Point;
  /** Клиенты в порядке «Доставлен» */
  drops: { point: Point; seq: number; deliveredAt: Date }[];
  /**
   * У дома нет точки, вместо неё — где нажали «Доставлен». Нажать могли и
   * по дороге назад, поэтому километры не судим, только время возврата.
   */
  approx?: boolean;
  pickedUpAt: Date;
  /** Точки от «Забрал» до `until` по времени, уже через `clean` */
  points: TracePoint[];
  /** Обычный путь по дорогам: к клиентам по порядку и от последнего назад */
  road?: { outKm: number | null; backKm: number | null };
  /** Докуда смотрим возврат: скан QR, следующий «Забрал» или сейчас */
  until: Date;
  /** Скан у раздачи: вернулся, даже если точек рядом нет */
  scannedAt?: Date | null;
  /** Смену закрыл или взял паузу по дороге — возврата не ждём */
  skipBack?: boolean;
};

export type TripRoute = {
  out: RouteLeg;
  back: (RouteLeg & { returned: boolean; from: string; to: string }) | null;
  issues: RouteIssue[];
  /** Стоит ли писать руководству: см. ROUTE.loud* */
  loud: boolean;
};

/** Лишние км сверх обычной дороги по улицам */
export const extraKm = (l: RouteLeg) => l.km - normalKm(l);

export function analyzeTrip(t: TripInput): TripRoute | null {
  if (t.drops.length === 0) return null;
  const last = t.drops[t.drops.length - 1];
  const inOut = t.points.filter((p) => p.at >= t.pickedUpAt && p.at <= last.deliveredAt);
  // По нескольким точкам путь не виден: трансляция не шла
  if (inOut.length < 8) return null;

  // «Доставлен» нажал, уже уехав, — поездка кончилась отъездом от дома
  const visit = findVisit(inOut, last.point, last.deliveredAt);
  const outEnd = visit?.exitAt ?? last.deliveredAt;
  const outPts = inOut.filter((p) => p.at <= outEnd);
  const clients = t.drops.map((d) => d.point);
  let straight = 0;
  let from = t.venue;
  for (const p of clients) {
    straight += distanceKm(from, p);
    from = p;
  }
  const out = legOf(outPts, t.pickedUpAt, outEnd, straight, t.road?.outKm ?? null, [t.venue, ...clients]);
  const issues: RouteIssue[] = [];
  if (!t.approx && isDetour(out)) issues.push({ kind: 'DETOUR', km: out.km, straightKm: out.straightKm, roadKm: out.roadKm });
  for (const s of out.stops) issues.push({ kind: 'STOP', minutes: s.minutes, at: s.from.toISOString() });

  if (t.drops.length === 2) {
    const [a, b] = [...t.drops].sort((x, y) => x.seq - y.seq);
    const va = findVisit(inOut, a.point, last.deliveredAt);
    const vb = findVisit(inOut, b.point, last.deliveredAt);
    // Соседние дома по GPS не различить
    if (va && vb && vb.arrivedAt < va.arrivedAt && distanceKm(a.point, b.point) > 0.4) issues.push({ kind: 'ORDER' });
  }

  let back: TripRoute['back'] = null;
  let loud = !t.approx && extraKm(out) >= ROUTE.loudKm;
  const km = distanceKm(last.point, t.venue);
  // Клиент у самого ТРЦ — возврата нет
  if (!t.skipBack && km > ROUTE.awayKm * 2) {
    const after = t.points.filter((p) => p.at > outEnd && p.at <= t.until);
    const seen = backAt(after, t.venue);
    const at = [seen, t.scannedAt ?? null].filter((d): d is Date => !!d).sort((x, y) => x.getTime() - y.getTime())[0] ?? null;
    const to = at ?? t.until;
    const pts = after.filter((p) => p.at <= to);
    const leg = legOf(pts, outEnd, to, km, t.road?.backKm ?? null, [t.venue, last.point]);
    back = { ...leg, returned: !!at, from: outEnd.toISOString(), to: to.toISOString() };
    // Норма — по прямой; в объезд железной дороги ехать дольше
    const usual = usualBackMin(Math.max(km, normalKm(leg) / ROUTE.streetRatio));
    if (leg.minutes >= usual * ROUTE.backRatio && leg.minutes - usual >= ROUTE.backExtraMin) {
      issues.push({ kind: 'BACK_LONG', minutes: leg.minutes, usual, returned: !!at });
    }
    if (leg.minutes - usual >= ROUTE.loudBackMin || (!t.approx && extraKm(leg) >= ROUTE.loudKm)) loud = true;
    if (!t.approx && pts.length > 1 && isDetour(leg)) issues.push({ kind: 'BACK_DETOUR', km: leg.km, straightKm: km, roadKm: leg.roadKm });
    for (const s of leg.stops) issues.push({ kind: 'BACK_STOP', minutes: s.minutes, at: s.from.toISOString() });
  }
  const gap = Math.max(out.gapMin, back?.gapMin ?? 0);
  if (gap >= ROUTE.gapMin) {
    issues.push({ kind: 'GAP', minutes: gap });
    loud = true;
  }
  return { out, back, issues, loud: loud && issues.length > 0 };
}

const km1 = (v: number) => v.toFixed(1).replace('.', ',');
const normText = (i: { straightKm: number; roadKm?: number | null }) =>
  i.roadKm == null ? `по прямой ${km1(i.straightKm)}` : `обычно ${km1(i.roadKm)}`;

/** Строки для сообщения и страницы карты */
export function issueLines(issues: RouteIssue[], hm: (d: Date) => string): string[] {
  return issues.map((i) => {
    const min = 'minutes' in i ? Math.round(i.minutes) : 0;
    switch (i.kind) {
      case 'DETOUR':
        return `Крюк по пути к клиенту: проехал ${km1(i.km)} км, ${normText(i)}`;
      case 'STOP':
        return `Стоял ${min} мин по пути к клиенту, с ${hm(new Date(i.at))}`;
      case 'ORDER':
        return 'Сначала заехал ко второму адресу связки';
      case 'BACK_LONG':
        return i.returned
          ? `Возвращался ${min} мин, обычно ${Math.round(i.usual)}`
          : `Не вернулся за ${min} мин, обычно ${Math.round(i.usual)}`;
      case 'BACK_DETOUR':
        return `Крюк на обратном пути: проехал ${km1(i.km)} км, ${normText(i)}`;
      case 'BACK_STOP':
        return `Стоял ${min} мин на обратном пути, с ${hm(new Date(i.at))}`;
      case 'GAP':
        return `${min} мин без геопозиции, хотя ехал`;
    }
  });
}
