'use client';

import { useCallback, useEffect, useState } from 'react';
import { api } from '@/lib/api';

/**
 * Прогноз курьеров по часам на неделю (Дом, 28.11.2026).
 *
 * Объём дня — по последним шести таким же дням недели с поправкой на сезон
 * и дни зарплаты, по часам — по долям последних шести недель. Курьеров — на
 * «нагруженный» час. С 11.12.2026 история — наши доставки (раньше запуска —
 * Poster в нашем масштабе), а вариант расчёта система выбирает сама: каждый
 * день сверяет прогноз с фактом за 14 дней (блок «Точность»).
 */

type Hour = { hour: number; expected: number; busy: number; couriers: number };
type Day = {
  date: string;
  weekday: number;
  expectedTotal: number;
  factors: { season: number; payday: number; special: number };
  basedOn: number;
  hours: Hour[];
};
type Forecast = {
  today: string;
  config: { capacityPerHour: number; paydays: number[]; specialDays: Record<string, number> };
  history: { days: number; from: string | null; to: string | null };
  backfill: { running: boolean; done: number; total: number; errors: number; finishedAt?: string } | null;
  hasPoster: boolean;
  accuracy?: Accuracy;
  days: Day[];
};
type Accuracy = {
  chosen: string;
  chosenTitle: string;
  ourFrom: string | null;
  posterScale: number;
  variants: { name: string; title: string; days: number; dayErr: number; hourErr: number }[];
  days: { date: string; actual: number; forecast: number; hourErr: number }[];
};

const WD = ['вс', 'пн', 'вт', 'ср', 'чт', 'пт', 'сб'];
const dm = (ymd: string) => `${ymd.slice(8, 10)}.${ymd.slice(5, 7)}`;

/** Насколько тяжёлый час — цвет ячейки */
function tone(couriers: number, max: number) {
  if (couriers === 0) return 'text-neutral-300 dark:text-neutral-600';
  const r = couriers / Math.max(1, max);
  if (r > 0.75) return 'bg-rose-500/80 text-white';
  if (r > 0.5) return 'bg-orange-400/70 text-neutral-900';
  if (r > 0.3) return 'bg-amber-300/60 text-neutral-900';
  return 'bg-emerald-300/40 text-neutral-900 dark:text-neutral-100';
}

export default function ForecastPage() {
  const [data, setData] = useState<Forecast | null>(null);
  const [error, setError] = useState('');

  // Кассир с логином видит прогноз, но историю обновляет только владелец
  const [owner, setOwner] = useState(false);
  useEffect(() => {
    api
      .get<{ role: string }>('/admin/auth/me')
      .then((me) => setOwner(me.role === 'OWNER'))
      .catch(() => undefined);
  }, []);

  const load = useCallback(async () => {
    try {
      setData(await api.get<Forecast>('/admin/forecast?days=7'));
      setError('');
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  // Пока грузится история — обновляем прогресс
  useEffect(() => {
    if (!data?.backfill?.running) return;
    const t = setInterval(load, 5000);
    return () => clearInterval(t);
  }, [data?.backfill?.running, load]);

  const startBackfill = async () => {
    try {
      await api.post('/admin/forecast/backfill');
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  // Часы, в которые хоть раз нужен курьер
  const hours = data
    ? Array.from({ length: 24 }, (_, h) => h).filter((h) => data.days.some((d) => d.hours[h].couriers > 0))
    : [];
  const max = data ? Math.max(1, ...data.days.flatMap((d) => d.hours.map((h) => h.couriers))) : 1;
  const b = data?.backfill;

  return (
    <main className="mx-auto max-w-6xl px-4 py-6">
      <h1 className="text-2xl font-bold">Прогноз курьеров</h1>
      <p className="mt-1 text-sm text-neutral-500">
        Сколько курьеров нужно в каждый час на неделю вперёд. Считается по доставкам наших курьеров (до
        их запуска — по Poster): последние 6 таких же дней недели, числа месяца (зарплаты, начало и конец месяца) и
        сезон. Курьеров — на средний час, {data?.config.capacityPerHour ?? 2} доставки в час на курьера: пусть курьера
        чуть не хватает — связка по два заказа нормальна, а без работы никто не сидит.
      </p>

      {error && <p className="mt-4 rounded-lg bg-rose-500/10 p-3 text-sm text-rose-600">{error}</p>}

      {data && (
        <section className="mt-4 flex flex-wrap items-center gap-3 text-sm">
          <span className="rounded-lg bg-black/5 px-3 py-1.5 dark:bg-white/10">
            История: {data.history.days} дн.
            {data.history.from && ` (${dm(data.history.from)}.${data.history.from.slice(2, 4)} — ${dm(data.history.to!)})`}
          </span>
          {b?.running ? (
            <span className="rounded-lg bg-amber-400/20 px-3 py-1.5">
              Загружаем из Poster: {b.done} из {b.total} дней…
            </span>
          ) : (
            data.hasPoster && owner && (
              <button onClick={startBackfill} className="rounded-lg bg-black/5 px-3 py-1.5 dark:bg-white/10">
                Обновить историю из Poster
              </button>
            )
          )}
          {b && !b.running && b.errors > 0 && (
            <span className="text-amber-600">Не загрузилось дней: {b.errors}</span>
          )}
        </section>
      )}

      {data && data.history.days === 0 && !b?.running && (
        <p className="mt-6 text-neutral-500">Истории пока нет — прогноз появится после загрузки из Poster.</p>
      )}

      {data && data.history.days > 0 && (
        <section className="mt-5 overflow-x-auto rounded-xl border border-black/10 dark:border-white/10">
          <table className="w-full min-w-[720px] text-center text-sm">
            <thead>
              <tr className="text-xs text-neutral-500">
                <th className="px-3 py-2 text-left font-normal">День</th>
                <th className="px-2 py-2 font-normal">Доставок</th>
                {hours.map((h) => (
                  <th key={h} className="px-1 py-2 font-normal tabular-nums">
                    {h}:00
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {data.days.map((d) => (
                <tr key={d.date} className="border-t border-black/5 dark:border-white/10">
                  <td className="whitespace-nowrap px-3 py-2 text-left">
                    <span className="font-medium">
                      {WD[d.weekday]} {dm(d.date)}
                    </span>
                    {d.date === data.today && <span className="ml-1 text-xs text-neutral-400">сегодня</span>}
                    {(d.factors.payday > 1 || d.factors.special !== 1 || d.factors.season !== 1) && (
                      <div className="text-[11px] text-neutral-400">
                        {[
                          d.factors.payday > 1 && `зарплата ×${d.factors.payday.toFixed(2)}`,
                          d.factors.special !== 1 && `особый день ×${d.factors.special}`,
                          d.factors.season !== 1 && `сезон ×${d.factors.season.toFixed(2)}`,
                        ]
                          .filter(Boolean)
                          .join(' · ')}
                      </div>
                    )}
                  </td>
                  <td className="px-2 py-2 font-semibold tabular-nums">≈{d.expectedTotal}</td>
                  {hours.map((h) => {
                    const x = d.hours[h];
                    return (
                      <td key={h} className="p-0.5">
                        <div
                          className={`rounded-md px-1 py-1 tabular-nums ${tone(x.couriers, max)}`}
                          title={`${h}:00 — ожидаем ${x.expected} доставок, в нагруженный день до ${x.busy}`}
                        >
                          <div className="text-base font-bold leading-5">{x.couriers || '·'}</div>
                          <div className="text-[10px] leading-3 opacity-70">{x.expected > 0 ? x.expected : ''}</div>
                        </div>
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}

      {data?.accuracy && data.accuracy.days.length > 0 && <AccuracyBlock a={data.accuracy} />}

      {data && data.history.days > 0 && (
        <p className="mt-3 text-xs text-neutral-500">
          Крупная цифра — сколько курьеров нужно в этот час, мелкая — сколько доставок ждём в среднем. Цвет —
          насколько час тяжёлый относительно самого загруженного на этой неделе. Праздники пока не
          учитываются автоматически — в такие дни ставьте курьеров с запасом.
        </p>
      )}
    </main>
  );
}

/** Прогноз против факта за 14 дней: система берёт самый точный вариант */
function AccuracyBlock({ a }: { a: Accuracy }) {
  const best = a.variants.find((v) => v.name === a.chosen);
  const days = a.days.slice(-28);
  return (
    <section className="mt-6">
      <h2 className="text-lg font-semibold">Точность прогноза</h2>
      <p className="mt-1 text-sm text-neutral-500">
        Каждый день система строит прогноз на прошедшие 8 недель — только по тому, что было известно до каждого
        дня, — и сравнивает с фактом. Берёт вариант с меньшей ошибкой по часам. Ниже — последние 4 недели.
        {best && (
          <>
            {' '}
            Сейчас: <b>{a.chosenTitle}</b> — ошибается в среднем на {best.dayErr} заказа в день и на{' '}
            {best.hourErr} заказа в час.
          </>
        )}
      </p>
      <div className="mt-2 flex flex-wrap gap-2 text-sm">
        {a.variants.map((v) => (
          <span
            key={v.name}
            className={`rounded-lg px-3 py-1.5 ${v.name === a.chosen ? 'bg-emerald-500/15' : 'bg-black/5 dark:bg-white/10'}`}
          >
            {v.title}: ±{v.dayErr} в день, ±{v.hourErr} в час{v.days < 5 ? ' (мало дней)' : ''}
          </span>
        ))}
      </div>
      <div className="mt-3 overflow-x-auto rounded-xl border border-black/10 dark:border-white/10">
        <table className="w-full min-w-[480px] text-center text-sm">
          <thead>
            <tr className="text-neutral-500">
              <th className="px-2 py-1.5 text-left font-medium">День</th>
              {days.map((d) => (
                <th key={d.date} className="px-1 py-1.5 font-medium">
                  {WD[new Date(`${d.date}T00:00:00Z`).getUTCDay()]} {dm(d.date)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            <tr>
              <td className="px-2 py-1 text-left text-neutral-500">Прогноз</td>
              {days.map((d) => (
                <td key={d.date} className="px-1 py-1">{d.forecast}</td>
              ))}
            </tr>
            <tr>
              <td className="px-2 py-1 text-left text-neutral-500">Факт</td>
              {days.map((d) => {
                const off = d.actual > 0 ? Math.abs(d.forecast - d.actual) / d.actual : 0;
                return (
                  <td key={d.date} className={`px-1 py-1 font-semibold ${off > 0.25 ? 'text-rose-600' : ''}`}>
                    {d.actual}
                  </td>
                );
              })}
            </tr>
          </tbody>
        </table>
      </div>
    </section>
  );
}
