/**
 * Прогноз курьеров по часам (Дом, 28.11.2026). Обычная статистика, без ИИ.
 *
 * 1. Объём дня — медиана последних 6 таких же дней недели (медиана, а не
 *    среднее: один праздник не раздувает обычную пятницу).
 * 2. Поправка на сезон — как менялся этот же период год назад: декабрь
 *    тяжелее ноября, апрель легче марта.
 * 3. Дни зарплаты (по умолчанию 10-е) — множитель из собственной истории,
 *    особые дни (праздники, Рамадан) — множитель из настроек.
 * 4. Деление по часам — доли часов за последние 6 недель, наполовину по
 *    этому дню недели, наполовину по всем дням: шесть пятниц — мало, чтобы
 *    верить каждой цифре.
 * 5. Курьеры — на «нагруженный» час: ожидание плюс запас на разброс
 *    (≈ 4 из 5 таких часов не тяжелее), делённое на доставки курьера в час.
 */

export type DayHours = number[]; // 24 значения, местные часы 0–23

export interface ForecastConfig {
  /** Доставок в час на курьера */
  capacityPerHour: number;
  /** Числа месяца с зарплатой */
  paydays: number[];
  /** Особые дни: { '2026-12-31': 1.4 } */
  specialDays: Record<string, number>;
}

export const FORECAST_DEFAULTS: ForecastConfig = {
  // На средний час, без запаса: пусть курьера чуть не хватает — связка по
  // два заказа почти не замедляет доставку, а курьеры не сидят без работы
  // (Дом, 11.12.2026: «лучше 2 курьера и 3 заказа, чем 3 и 2»)
  capacityPerHour: 2,
  paydays: [10],
  specialDays: {},
};

export function forecastConfig(settings: unknown): ForecastConfig {
  const raw = ((settings as Record<string, any>) ?? {}).forecast ?? {};
  const cap = Number(raw.capacityPerHour);
  return {
    capacityPerHour: Number.isFinite(cap) && cap > 0.5 && cap < 10 ? cap : FORECAST_DEFAULTS.capacityPerHour,
    paydays: Array.isArray(raw.paydays)
      ? raw.paydays.map(Number).filter((d: number) => d >= 1 && d <= 31)
      : FORECAST_DEFAULTS.paydays,
    specialDays:
      raw.specialDays && typeof raw.specialDays === 'object' ? (raw.specialDays as Record<string, number>) : {},
  };
}

export interface ForecastHour {
  hour: number;
  /** Ожидаемо доставок */
  expected: number;
  /** Нагруженный вариант */
  busy: number;
  couriers: number;
}

export interface BuildOptions {
  /** Поправка на сезон по прошлому году (по умолчанию да) */
  season?: boolean;
  /**
   * Множители чисел месяца (индекс — число 1–31) вместо одного «дня
   * зарплаты»: начало месяца тихое, с 10-го зарплаты, конец месяца — свой.
   */
  dom?: number[] | null;
}

export interface ForecastDay {
  date: string;
  weekday: number; // 0 — вс
  expectedTotal: number;
  factors: { season: number; payday: number; special: number };
  /** Сколько похожих дней легло в основу */
  basedOn: number;
  hours: ForecastHour[];
}

const DAY = 86_400_000;

export const ymdOf = (d: Date) => d.toISOString().slice(0, 10);
export const addDaysYmd = (ymd: string, n: number) => ymdOf(new Date(Date.parse(`${ymd}T00:00:00Z`) + n * DAY));
const weekdayOf = (ymd: string) => new Date(`${ymd}T00:00:00Z`).getUTCDay();
const total = (h: DayHours) => h.reduce((s, x) => s + x, 0);
const mean = (a: number[]) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : 0);
const median = (a: number[]) => {
  if (!a.length) return 0;
  const v = [...a].sort((x, y) => x - y);
  const m = Math.floor(v.length / 2);
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
};
const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));
const round1 = (x: number) => Math.round(x * 10) / 10;
const round2 = (x: number) => Math.round(x * 100) / 100;

/** Множитель зарплатного дня из истории: средний объём в это число к среднему дню */
export function paydayFactor(history: Map<string, DayHours>, day: number): number {
  const all: number[] = [];
  const on: number[] = [];
  for (const [ymd, h] of history) {
    const t = total(h);
    all.push(t);
    if (Number(ymd.slice(8, 10)) === day) on.push(t);
  }
  if (on.length < 4 || !all.length) return 1;
  return round2(clamp(mean(on) / mean(all), 1, 2)) || 1;
}

/**
 * Прогноз на `days` дней начиная с `from`. `history` — доставки по дням
 * (местная дата → 24 часа), только до `from`.
 */
export function buildForecast(
  history: Map<string, DayHours>,
  from: string,
  days: number,
  cfg: ForecastConfig = FORECAST_DEFAULTS,
  /** Часы, когда курьеры нужны (по расписанию заведения); null — все */
  openHours: (ymd: string) => boolean[] | null = () => null,
  opts: BuildOptions = {},
): ForecastDay[] {
  const out: ForecastDay[] = [];
  const paydays = new Map(cfg.paydays.map((d) => [d, paydayFactor(history, d)]));

  for (let i = 0; i < days; i++) {
    const date = addDaysYmd(from, i);
    const wd = weekdayOf(date);

    // 1. Последние 6 таких же дней недели, у которых есть история
    const same: string[] = [];
    for (let k = 1; k <= 16 && same.length < 6; k++) {
      const d = addDaysYmd(date, -7 * k);
      if (d < from && history.has(d)) same.push(d);
    }
    // Зарплатные и особые дни в основу не берём — у них свои множители
    const plain = same.filter(
      (d) => !paydays.has(Number(d.slice(8, 10))) && !(d in cfg.specialDays),
    );
    const dom = opts.dom ?? null;
    const domOf = (ymd: string) => (dom ? dom[Number(ymd.slice(8, 10))] || 1 : 1);
    // С числами месяца опорные дни приводим к «обычному» числу: иначе
    // вторник, выпавший на 10-е, раздул бы все вторники
    const base = dom
      ? median(same.map((d) => total(history.get(d)!) / domOf(d)))
      : median((plain.length >= 3 ? plain : same).map((d) => total(history.get(d)!)));

    // 2. Сезон: ±3 дня вокруг той же даты год назад против тех же «опорных» дней год назад
    const around = (ymd: string) =>
      [-3, -2, -1, 0, 1, 2, 3]
        .map((n) => history.get(addDaysYmd(ymd, n - 364)))
        .filter((h): h is DayHours => !!h)
        .map(total);
    const thenTarget = around(date);
    const thenBase = same.flatMap((d) => around(d));
    const season =
      opts.season !== false &&
      thenTarget.length >= 5 && thenBase.length >= 10 && mean(thenBase) > 0
        ? round2(clamp(mean(thenTarget) / mean(thenBase), 0.7, 1.5))
        : 1;

    const payday = dom ? round2(domOf(date)) : (paydays.get(Number(date.slice(8, 10))) ?? 1);
    const special = Number(cfg.specialDays[date]) > 0 ? Number(cfg.specialDays[date]) : 1;
    const expectedTotal = base * season * payday * special;

    // 4. Доли часов: последние 6 недель, наполовину этот день недели
    const recent: DayHours[] = [];
    const recentSame: DayHours[] = [];
    for (let k = 1; k <= 42; k++) {
      const d = addDaysYmd(from, -k);
      const h = history.get(d);
      if (!h) continue;
      recent.push(h);
      if (weekdayOf(d) === wd) recentSame.push(h);
    }
    const shares = (list: DayHours[]) => {
      const sum = list.reduce((acc, h) => acc.map((x, j) => x + h[j]), new Array(24).fill(0));
      const t = total(sum);
      return t > 0 ? sum.map((x) => x / t) : null;
    };
    const all = shares(recent);
    const mine = shares(recentSame);
    let shape = all && mine ? all.map((x, j) => (x + mine[j]) / 2) : (all ?? mine ?? new Array(24).fill(0));
    // Вне часов работы курьеры не нужны (Дом: в 9:00 заведение закрыто).
    // Доли закрытых часов раздаём открытым, чтобы объём дня не потерялся
    const open = openHours(date);
    if (open) {
      const kept = shape.reduce((sum, x, j) => sum + (open[j] ? x : 0), 0);
      shape = shape.map((x, j) => (open[j] && kept > 0 ? x / kept : 0));
    }

    const hours: ForecastHour[] = shape.map((share, hour) => {
      const expected = expectedTotal * share;
      // Запас на разброс: ≈ 4 из 5 таких часов не тяжелее (пуассоновский разброс)
      const busy = expected + 0.84 * Math.sqrt(expected);
      // На средний час и с округлением: на неделе 03–09.12 запас «вверх»
      // давал лишнего курьера в тихие часы — по 1–1,5 ч без заказов
      const couriers = expected < 0.3 ? 0 : Math.max(1, Math.round(expected / cfg.capacityPerHour));
      return { hour, expected: round1(expected), busy: round1(busy), couriers };
    });

    out.push({
      date,
      weekday: wd,
      expectedTotal: Math.round(expectedTotal),
      factors: { season, payday, special },
      basedOn: same.length,
      hours,
    });
  }
  return out;
}

/**
 * Часы, в которые нужны курьеры: от открытия до закрытия плюс хвост на
 * последние доставки (Дом: работаем 10:00–21:20, последний заказ везут до
 * ~22:00). Час `h` нужен, если [h, h+1) пересекается с этим окном.
 */
export function courierHours(intervals: [string, string][], tailMin = 40): boolean[] | null {
  if (!intervals.length) return null;
  const toMin = (t: string) => {
    const [h, m] = t.split(':').map(Number);
    return h * 60 + (m || 0);
  };
  const out = new Array(24).fill(false);
  for (const [from, to] of intervals) {
    const start = toMin(from);
    const end = Math.min(24 * 60, toMin(to) + tailMin);
    for (let h = 0; h < 24; h++) if (h * 60 < end && (h + 1) * 60 > start) out[h] = true;
  }
  return out;
}

// ─── Наши доставки вместо Poster и выбор варианта по точности ────────

/**
 * История для прогноза (Дом, 11.12.2026): с тех пор как заказы возят наши
 * курьеры — их доставки; раньше — чеки доставки Poster, приведённые к нашему
 * объёму множителем `k` (наши / Poster за общие дни). В Poster есть заказы,
 * которых курьеры не возят, — 10.12 прогноз по нему ждал 80 вместо 53.
 */
export function mergeHistory(
  poster: Map<string, DayHours>,
  ours: Map<string, DayHours>,
  /** Первый полный день наших доставок; null — своих ещё нет */
  ourFrom: string | null,
  today: string,
): { history: Map<string, DayHours>; k: number; overlap: number } {
  if (!ourFrom) return { history: new Map(poster), k: 1, overlap: 0 };
  let sumOurs = 0;
  let sumPoster = 0;
  let overlap = 0;
  for (let d = ourFrom; d < today; d = addDaysYmd(d, 1)) {
    const p = poster.get(d);
    if (!p) continue;
    sumPoster += total(p);
    sumOurs += total(ours.get(d) ?? new Array(24).fill(0));
    overlap++;
  }
  const k = overlap >= 7 && sumPoster > 0 ? round2(clamp(sumOurs / sumPoster, 0.2, 3)) : 1;
  const history = new Map<string, DayHours>();
  for (const [d, h] of poster) if (d < ourFrom) history.set(d, h.map((x) => x * k));
  for (let d = ourFrom; d < today; d = addDaysYmd(d, 1)) history.set(d, ours.get(d) ?? new Array(24).fill(0));
  return { history, k, overlap };
}

export type Variant = {
  name: string;
  title: string;
  history: Map<string, DayHours>;
  opts: BuildOptions;
  /** Множители чисел месяца считать по истории до дня прогноза */
  dom?: boolean;
};

export type AccuracyDay = { date: string; actual: number; forecast: number; hourErr: number };

export type VariantScore = { name: string; title: string; days: number; dayErr: number; hourErr: number; table: AccuracyDay[] };

/**
 * Насколько вариант ошибся за последние `days` дней: для каждого дня
 * прогноз строится только по истории до него и сравнивается с нашими
 * доставками. `hourErr` — средняя ошибка по часам работы (заказов в час),
 * по ней и выбираем: курьеров ставим на часы, а не на день.
 */
export function scoreVariant(
  v: Variant,
  actual: Map<string, DayHours>,
  today: string,
  days: number,
  cfg: ForecastConfig,
  openHours: (ymd: string) => boolean[] | null,
): VariantScore {
  const table: AccuracyDay[] = [];
  for (let i = days; i >= 1; i--) {
    const date = addDaysYmd(today, -i);
    const fact = actual.get(date);
    if (!fact) continue;
    const before = new Map([...v.history].filter(([d]) => d < date));
    if (before.size < 14) continue;
    const opts = v.dom ? { ...v.opts, dom: domFactors(before) } : v.opts;
    const [f] = buildForecast(before, date, 1, cfg, openHours, opts);
    const open = openHours(date);
    const hrs = f.hours.filter((h) => (open ? open[h.hour] : h.expected > 0 || fact[h.hour] > 0));
    const hourErr = hrs.length ? mean(hrs.map((h) => Math.abs(h.expected - fact[h.hour]))) : 0;
    table.push({ date, actual: total(fact), forecast: f.expectedTotal, hourErr: round2(hourErr) });
  }
  return {
    name: v.name,
    title: v.title,
    days: table.length,
    dayErr: round1(mean(table.map((t) => Math.abs(t.forecast - t.actual)))),
    hourErr: round2(mean(table.map((t) => t.hourErr))),
    table,
  };
}

/**
 * Множители чисел месяца по истории (Дом, 11.12.2026): как день N обычно
 * отличается от средних 4 недель вокруг него. Средние 4 недель убирают
 * сезон и рост, а день недели за год выпадает на N по-разному и гасится.
 * Мало примеров — множитель тянем к 1: одна случайная пятница не правило.
 */
export function domFactors(history: Map<string, DayHours>): number[] {
  const totals = new Map([...history].map(([d, h]) => [d, total(h)]));
  const byDay: number[][] = Array.from({ length: 32 }, () => []);
  for (const [d, t] of totals) {
    const win: number[] = [];
    for (let n = -14; n <= 13; n++) {
      const v = totals.get(addDaysYmd(d, n));
      if (v !== undefined) win.push(v);
    }
    const avg = mean(win);
    if (win.length < 20 || avg <= 0) continue;
    byDay[Number(d.slice(8, 10))].push(t / avg);
  }
  return byDay.map((r, day) => {
    if (day === 0 || r.length < 3) return 1;
    const m = median(r);
    return round2(clamp(1 + ((m - 1) * r.length) / (r.length + 3), 0.7, 1.6));
  });
}

/** Лучший вариант — с меньшей ошибкой по часам; без данных — первый */
export function pickVariant(scores: VariantScore[]): VariantScore | null {
  const scored = scores.filter((s) => s.days >= 5);
  if (!scored.length) return null;
  return scored.reduce((a, b) => (b.hourErr < a.hourErr ? b : a));
}
