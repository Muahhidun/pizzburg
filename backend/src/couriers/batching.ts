/**
 * Связки по два заказа (docs/COURIER_SYSTEM_SPEC.md §6.4) — чистая геометрия.
 *
 * Два заказа связываются, только если оба адреса лежат в одну сторону от
 * раздачи. Меряем это «крюком»: насколько круг раздача → A → B → раздача
 * длиннее простой поездки к дальнему адресу и обратно. Адреса в одной
 * стороне дают крюк около нуля, по разные стороны от раздачи — огромный.
 * Круг симметричен, поэтому порядок развоза на крюк не влияет — порядок
 * выбирает `routeOrder` по времени, когда каждый клиент получит заказ.
 *
 * Расстояния по прямой. Для небольшого города этого достаточно: правило
 * отсекает «в разные концы», а не выбирает маршрут.
 */

export type Point = { lat: number; lng: number };

const EARTH_KM = 6371;

export function distanceKm(a: Point, b: Point): number {
  const rad = (d: number) => (d * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const h =
    Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_KM * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Лишний путь связки против одиночной поездки к дальнему адресу, км */
export function detourKm(venue: Point, a: Point, b: Point): number {
  const loop = distanceKm(venue, a) + distanceKm(a, b) + distanceKm(b, venue);
  const single = 2 * Math.max(distanceKm(venue, a), distanceKm(venue, b));
  return Math.max(0, loop - single);
}

/**
 * Лучший напарник для заказа: в одну сторону и с наименьшим крюком.
 * Кандидаты без координат не рассматриваются.
 */
export function bestPartner<T extends { point: Point | null }>(
  venue: Point,
  base: Point,
  candidates: T[],
  maxDetourKm: number,
): { item: T; detourKm: number } | null {
  let best: { item: T; detourKm: number } | null = null;
  for (const c of candidates) {
    if (!c.point) continue;
    const d = detourKm(venue, base, c.point);
    if (d <= maxDetourKm && (!best || d < best.detourKm)) best = { item: c, detourKm: d };
  }
  return best;
}

/**
 * Кому добавить заказ вторым.
 *
 * В одну сторону (`anyDirection` выключен, по умолчанию с 28.11.2026):
 * когда оба адреса известны — только с крюком в пределах лимита, в разные
 * концы города связку не собираем. Если направление неизвестно (адрес не
 * нашёлся в справочнике — так бывает у заказов старого приложения), —
 * как раньше: вторым тому, кто дольше ждёт; иначе такие заказы не
 * связывались бы никогда.
 *
 * В любую сторону — подходит любой курьер у раздачи: сначала с наименьшим
 * крюком, кандидаты без координат — следом, в том порядке, в каком пришли.
 */
export function pickHolder<T extends { point: Point | null }>(
  venue: Point | null,
  base: Point | null,
  candidates: T[],
  maxDetourKm: number,
  anyDirection: boolean,
): { item: T; detourKm: number | null } | null {
  if (candidates.length === 0) return null;
  const measured = candidates.filter((c) => c.point);
  if (!anyDirection) {
    if (!venue || !base) return { item: candidates[0], detourKm: null };
    const best = bestPartner(venue, base, measured, maxDetourKm);
    if (best) return best;
    const unknown = candidates.find((c) => !c.point);
    return unknown ? { item: unknown, detourKm: null } : null;
  }
  if (venue && base && measured.length) {
    const best = bestPartner(venue, base, measured, Number.POSITIVE_INFINITY);
    if (best) return best;
  }
  return { item: candidates.find((c) => !c.point) ?? candidates[0], detourKm: null };
}

/**
 * Вторым сейчас или ждать следующего курьера (Дом, 26.11.2026).
 *
 * Считаем, когда клиент получит заказ в каждом варианте:
 * - вторым у курьера у раздачи: сборы + поездка к первому + переезд ко второму;
 * - следующим курьером: когда он будет у раздачи + сборы + поездка.
 * Следующий успевает к сроку — ждём его: вовремя в обоих вариантах, работа
 * достаётся всем. Не успевает — отдаём вторым, если так успеваем; не
 * успевают оба — тот вариант, что раньше (при равенстве — сейчас).
 * Курьеры, которые ещё везут заказ, «следующими» не считаются: когда они
 * вернутся — слишком неточно.
 */
export type EtaMin = { etaPickupMin: number; etaTripMin: number; etaSecondLegMin: number };

export function secondNow(
  now: number,
  deadline: number,
  nextCourierAt: number | null,
  eta: EtaMin,
): { give: boolean; viaHolder: number; viaNext: number | null } {
  const min = 60_000;
  const viaHolder = now + (eta.etaPickupMin + eta.etaTripMin + eta.etaSecondLegMin) * min;
  const viaNext =
    nextCourierAt == null ? null : Math.max(now, nextCourierAt) + (eta.etaPickupMin + eta.etaTripMin) * min;
  let give: boolean;
  if (viaNext != null && viaNext <= deadline) give = false;
  else if (viaHolder <= deadline || viaNext == null) give = true;
  else give = viaHolder <= viaNext;
  return { give, viaHolder, viaNext };
}

/**
 * Улица и дом из адреса точки: «Экибастуз, Ауэзова 47б, ТРЦ …» →
 * { street: «Ауэзова», house: «47б» }. Первая часть, где после слов
 * идёт номер. Нужно, когда у точки не заданы свои координаты.
 */
export function streetHouseOf(address: string): { street: string; house: string } | null {
  for (const part of address.split(',')) {
    const m = part.trim().match(/^(.*\D)\s+(\d+[\p{L}\d/-]*)$/u);
    if (m && m[1].trim()) return { street: m[1].trim(), house: m[2] };
  }
  return null;
}

/**
 * Порядок развоза связки (Дом, 29.11.2026).
 *
 * Не «как удобнее курьеру» и не просто «старый первым», а так, чтобы
 * худший из двух заказов приехал как можно раньше относительно своего
 * срока (60 минут от оформления, у предзаказа — время клиента). Лучше оба
 * за 50 минут, чем 40 и 65; если опаздывают оба — лучше 65 и 70, чем 65 и 80.
 *
 * Считаем оба варианта: поездка от раздачи к первому, остановка у первого
 * (припарковаться, подняться, отдать, рассчитаться — `stopMin`) и переезд
 * ко второму. Ближний первым выгоден, когда дальний не горит: он почти по
 * пути и дальнему стоит только остановки. Если дальний уже на сроке, а у
 * ближнего запас — сначала дальний, ближний на обратном пути.
 *
 * Худшие опоздания различаются меньше минуты — меньшее суммарное, потом
 * раньше срок. Без координат хоть у одной точки — как раньше, по сроку.
 */
export type RouteStop = { point: Point | null; deadline: number };
export type RouteEta = { driveMinPerKm: number; stopMin: number };
export type RoutePlan = { aFirst: boolean; measured: boolean; arriveA?: number; arriveB?: number };

export function routeOrder(start: number, venue: Point | null, a: RouteStop, b: RouteStop, eta: RouteEta): RoutePlan {
  const byDeadline = a.deadline <= b.deadline;
  if (!venue || !a.point || !b.point) return { aFirst: byDeadline, measured: false };
  const min = 60_000;
  const leg = (p: Point, q: Point) => distanceKm(p, q) * eta.driveMinPerKm * min;
  const plan = (x: RouteStop, y: RouteStop) => {
    const tx = start + leg(venue, x.point!);
    const ty = tx + eta.stopMin * min + leg(x.point!, y.point!);
    const lx = tx - x.deadline;
    const ly = ty - y.deadline;
    return { tx, ty, worst: Math.max(lx, ly), sum: lx + ly };
  };
  const ab = plan(a, b);
  const ba = plan(b, a);
  let aFirst: boolean;
  if (Math.abs(ab.worst - ba.worst) >= min) aFirst = ab.worst < ba.worst;
  else if (Math.abs(ab.sum - ba.sum) >= min) aFirst = ab.sum < ba.sum;
  else aFirst = byDeadline;
  return aFirst
    ? { aFirst, measured: true, arriveA: ab.tx, arriveB: ab.ty }
    : { aFirst, measured: true, arriveA: ba.ty, arriveB: ba.tx };
}
