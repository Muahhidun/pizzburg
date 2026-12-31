'use client';

import { useEffect, useState } from 'react';
import { api } from '@/lib/api';

/**
 * «Курьеры → Маршруты» (Дом, 29.12.2026): те же находки, что приходят в
 * группу, списком — видно, у кого они повторяются.
 */
type Row = { taskId: string; at: string; courier: string; numbers: string[]; lines: string[] };
type Res = { rows: Row[]; trips: Record<string, number> };

const when = (iso: string) =>
  new Date(iso).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Almaty' });

export function TripsView() {
  const [days, setDays] = useState(7);
  const [rows, setRows] = useState<Row[] | null>(null);
  const [trips, setTrips] = useState<Record<string, number>>({});
  const [who, setWho] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    setRows(null);
    api
      .get<Res>(`/admin/couriers/trips?days=${days}`)
      .then((r) => {
        setTrips(r.trips);
        setRows(r.rows);
      })
      .catch((e) => setError(e instanceof Error ? e.message : String(e)));
  }, [days]);

  const names = [...new Set((rows ?? []).map((r) => r.courier))]
    .map((n) => [n, rows!.filter((r) => r.courier === n).length] as const)
    .sort((a, b) => b[1] - a[1]);
  const list = (rows ?? []).filter((r) => !who || r.courier === who);

  return (
    <div className="space-y-3">
      <p className="text-sm text-neutral-500">
        Только явное: на возврате потеряно от 20 минут или проехано от 5 лишних км. Это повод посмотреть карту, а не доказательство: заправка и объезд выглядят так же. Попутчика, которому по дороге,
        трек не покажет.
      </p>
      <div className="flex flex-wrap gap-2">
        {[7, 30].map((d) => (
          <button
            key={d}
            onClick={() => setDays(d)}
            className={`rounded-lg px-3 py-1.5 text-sm ${days === d ? 'bg-black text-white dark:bg-white dark:text-black' : 'border border-black/10 dark:border-white/15'}`}
          >
            {d} дней
          </button>
        ))}
        {names.map(([n, count]) => (
          <button
            key={n}
            onClick={() => setWho(who === n ? '' : n)}
            className={`rounded-lg px-3 py-1.5 text-sm ${who === n ? 'bg-blue-600 text-white' : 'border border-black/10 dark:border-white/15'}`}
          >
            {n} · {count} из {trips[n] ?? count}
          </button>
        ))}
      </div>
      {error && <p className="text-sm text-red-600">{error}</p>}
      {!rows && !error && <p className="text-sm text-neutral-500">Загружаем…</p>}
      {rows && list.length === 0 && <p className="text-sm text-neutral-500">Находок нет.</p>}
      {list.map((r) => (
        <a key={r.taskId} href={`/couriers/trip?task=${r.taskId}`} className="block rounded-2xl bg-white p-4 dark:bg-neutral-900">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <span className="font-semibold">
              {r.courier} · {r.numbers.map((n) => `№${n}`).join(' + ')}
            </span>
            <span className="text-sm tabular-nums text-neutral-500">{when(r.at)}</span>
          </div>
          <ul className="mt-1 text-sm text-neutral-600 dark:text-neutral-400">
            {r.lines.map((l) => (
              <li key={l}>• {l}</li>
            ))}
          </ul>
        </a>
      ))}
    </div>
  );
}
