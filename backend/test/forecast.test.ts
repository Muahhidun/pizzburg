import assert from 'node:assert/strict';
import test from 'node:test';
import { addDaysYmd, buildForecast, courierHours, DayHours, forecastConfig, paydayFactor } from '../src/couriers/forecast';
import { bucketByHour, localDayStartUtc } from '../src/couriers/delivery-forecast.service';

/** День: N доставок, половина в 18:00, остальное ровно 10–21 */
const day = (n: number): DayHours => {
  const h = new Array(24).fill(0);
  h[18] = Math.round(n / 2);
  let rest = n - h[18];
  for (let x = 10; rest > 0; x = x === 21 ? 10 : x + 1) {
    if (x === 18) continue;
    h[x]++;
    rest--;
  }
  return h;
};

function history(from: string, days: number, n: (ymd: string, wd: number) => number) {
  const m = new Map<string, DayHours>();
  for (let i = 1; i <= days; i++) {
    const d = addDaysYmd(from, -i);
    m.set(d, day(n(d, new Date(`${d}T00:00:00Z`).getUTCDay())));
  }
  return m;
}

test('пятница тяжелее вторника — по своей истории дня недели', () => {
  const h = history('2026-11-30', 60, (_d, wd) => (wd === 5 ? 80 : 40));
  const f = buildForecast(h, '2026-11-30', 7);
  const fri = f.find((d) => d.weekday === 5)!;
  const tue = f.find((d) => d.weekday === 2)!;
  assert.equal(fri.expectedTotal, 80);
  assert.equal(tue.expectedTotal, 40);
  // Пик 18:00: 40 доставок в нагруженный час → 40+0.84√40 ≈ 45 / 2.2 → 21 курьер
  assert.ok(fri.hours[18].couriers > tue.hours[18].couriers);
  assert.equal(fri.hours[3].couriers, 0, 'ночью курьеры не нужны');
});

test('один праздник не раздувает обычный день: медиана', () => {
  const h = history('2026-11-30', 60, (d) => (d === '2026-11-20' ? 200 : 50));
  const fri = buildForecast(h, '2026-11-30', 7).find((d) => d.weekday === 5)!;
  assert.equal(fri.expectedTotal, 50);
});

test('день зарплаты: множитель из истории', () => {
  const h = history('2026-12-01', 200, (d) => (d.endsWith('-10') ? 80 : 50));
  assert.ok(paydayFactor(h, 10) > 1.4);
  const f = buildForecast(h, '2026-12-08', 4);
  const tenth = f.find((d) => d.date === '2026-12-10')!;
  assert.ok(tenth.factors.payday > 1.4);
  assert.ok(tenth.expectedTotal > 65);
});

test('особый день из настроек', () => {
  const h = history('2026-12-30', 60, () => 50);
  const cfg = forecastConfig({ forecast: { specialDays: { '2026-12-31': 1.5 } } });
  const d = buildForecast(h, '2026-12-30', 2, cfg)[1];
  assert.equal(d.date, '2026-12-31');
  assert.equal(d.expectedTotal, 75);
});

test('сезон: год назад эта неделя была на 20% тяжелее опорных дней', () => {
  // Год назад: всё 50, а с 2025-12-01 — 60; сейчас всё 50
  const h = history('2026-11-30', 420, (d) => (d >= '2025-12-01' && d < '2025-12-20' ? 60 : 50));
  const f = buildForecast(h, '2026-11-30', 1);
  assert.ok(f[0].factors.season > 1.1, `season ${f[0].factors.season}`);
});

test('нет истории — нули, а не ошибка', () => {
  const f = buildForecast(new Map(), '2026-11-30', 2);
  assert.equal(f[0].expectedTotal, 0);
  assert.equal(f[0].hours.every((h) => h.couriers === 0), true);
});

test('чеки Poster → часы местного дня; удалённые не считаем', () => {
  const start = localDayStartUtc('2026-11-27', 'Asia/Almaty');
  assert.equal(start.toISOString(), '2026-11-26T19:00:00.000Z');
  const at = (hh: number, mm = 0) => String(start.getTime() + (hh * 60 + mm) * 60_000);
  const hours = bucketByHour(
    [
      { date_start: at(18, 5), status: '2' },
      { date_start: at(18, 59), status: '2' },
      { date_start: at(19), status: '1' },
      { date_start: at(12), status: '3' },
    ],
    start,
  );
  assert.equal(hours[18], 2);
  assert.equal(hours[19], 1);
  assert.equal(hours[12], 0);
});

test('часы курьеров: 10:00–21:20 плюс 40 минут хвоста → 10–21, без 9:00 и 22:00', () => {
  const open = courierHours([['10:00', '21:20']])!;
  assert.deepEqual(open.map((x, h) => (x ? h : -1)).filter((h) => h >= 0), [10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21]);
  assert.equal(courierHours([]), null);
});

test('доставки в 9:00 из истории не дают курьеров в 9:00, объём дня сохраняется', () => {
  const h = new Map<string, DayHours>();
  for (let i = 1; i <= 42; i++) {
    const d = new Array(24).fill(0);
    d[9] = 2;
    d[18] = 10;
    d[12] = 8;
    h.set(addDaysYmd('2026-11-30', -i), d);
  }
  const open = courierHours([['10:00', '21:20']]);
  const f = buildForecast(h, '2026-11-30', 1, undefined, () => open)[0];
  assert.equal(f.hours[9].couriers, 0);
  assert.equal(f.hours[9].expected, 0);
  const sum = f.hours.reduce((s, x) => s + x.expected, 0);
  assert.ok(Math.abs(sum - 20) < 0.5, `сумма ${sum}`);
});

import { domFactors, FORECAST_DEFAULTS, mergeHistory, pickVariant, scoreVariant } from '../src/couriers/forecast';

const flatDay = (perHour: number) => {
  const h = new Array(24).fill(0);
  for (let i = 10; i <= 20; i++) h[i] = perHour;
  return h;
};
const dates = (from: string, n: number) => Array.from({ length: n }, (_, i) => addDaysYmd(from, i));

test('история: до запуска — Poster в нашем масштабе, после — наши доставки', () => {
  const poster = new Map(dates('2026-10-01', 70).map((d) => [d, flatDay(6)] as [string, number[]]));
  const ours = new Map(dates('2026-11-23', 17).map((d) => [d, flatDay(4)] as [string, number[]]));
  const { history, k, overlap } = mergeHistory(poster, ours, '2026-11-23', '2026-12-10');
  assert.equal(overlap, 17);
  assert.equal(k, 0.67);
  assert.equal(history.get('2026-11-01')![12], 6 * 0.67);
  assert.equal(history.get('2026-12-01')![12], 4);
  assert.equal(history.has('2026-12-10'), false);
  // Своих мало — масштаб не трогаем
  assert.equal(mergeHistory(poster, ours, '2026-12-05', '2026-12-10').k, 1);
  // Своих нет — как раньше, Poster
  assert.equal(mergeHistory(poster, new Map(), null, '2026-12-10').history.get('2026-11-01')![12], 6);
});

test('точность: прогноз дня строится только по прошлому и сравнивается с фактом', () => {
  const ours = new Map(dates('2026-10-01', 70).map((d) => [d, flatDay(4)] as [string, number[]]));
  const poster = new Map(dates('2026-10-01', 70).map((d) => [d, flatDay(6)] as [string, number[]]));
  const actual = new Map(dates('2026-11-26', 14).map((d) => [d, flatDay(4)] as [string, number[]]));
  const cfg = { capacityPerHour: 2.2, paydays: [], specialDays: {} };
  const good = scoreVariant({ name: 'ours', title: '', history: ours, opts: {} }, actual, '2026-12-10', 14, cfg, () => null);
  const bad = scoreVariant({ name: 'poster', title: '', history: poster, opts: {} }, actual, '2026-12-10', 14, cfg, () => null);
  assert.equal(good.days, 14);
  assert.equal(good.dayErr, 0);
  assert.equal(bad.dayErr, 22);
  assert.ok(bad.hourErr > good.hourErr);
  assert.equal(pickVariant([bad, good])!.name, 'ours');
  // Меньше 5 дней сверки — не выбираем
  assert.equal(pickVariant([{ ...good, days: 3 }]), null);
});

test('курьеров — на средний час, чуть с недостатком: связка по два нормальна', () => {
  const at = (perHour: number) => {
    const history = new Map(dates('2026-10-01', 70).map((d) => [d, flatDay(perHour)] as [string, number[]]));
    return buildForecast(history, '2026-12-10', 1, FORECAST_DEFAULTS)[0].hours[12].couriers;
  };
  assert.equal(FORECAST_DEFAULTS.capacityPerHour, 2);
  assert.equal(at(2), 1);
  assert.equal(at(3), 2); // «лучше 2 курьера и 3 заказа»
  assert.equal(at(5), 3);
  assert.equal(at(9), 5);
});

test('числа месяца: 10-го больше, начало месяца тише, мало примеров — ближе к 1', () => {
  const history = new Map<string, number[]>();
  for (let i = 0; i < 300; i++) {
    const d = addDaysYmd('2026-01-01', i);
    const n = Number(d.slice(8, 10));
    history.set(d, flatDay(n === 10 ? 6 : n <= 5 ? 3 : 4));
  }
  const f = domFactors(history);
  assert.ok(f[10] > 1.3, `10-е: ${f[10]}`);
  assert.ok(f[3] < 0.85, `3-е: ${f[3]}`);
  assert.ok(Math.abs(f[20] - 1.05) < 0.1, `20-е: ${f[20]}`);
  // Прогноз на 10-е и на 3-е: опорные дни приведены к обычному числу
  const [ten] = buildForecast(history, '2026-11-10', 1, FORECAST_DEFAULTS, () => null, { dom: f, season: false });
  const [three] = buildForecast(history, '2026-11-03', 1, FORECAST_DEFAULTS, () => null, { dom: f, season: false });
  assert.ok(ten.expectedTotal > three.expectedTotal * 1.6, `${ten.expectedTotal} / ${three.expectedTotal}`);
  // Истории мало — множители 1
  assert.deepEqual(new Set(domFactors(new Map([...history].slice(0, 40)))), new Set([1]));
});
