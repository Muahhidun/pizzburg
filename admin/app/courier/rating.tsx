'use client';

import { useEffect, useState } from 'react';

/**
 * Рейтинг скорости в приложении курьера (Дом, 06.12.2026). Места и
 * проценты к норме — без числа доставок у других, чтобы не было видно, кто
 * сколько заработал. Итог прошлой недели раз в неделю всплывает окном.
 */

type Row = { place: number | null; name: string; percent: number; me: boolean };
type WeekView = {
  label: string;
  key: string;
  top: Row[];
  me: { place: number | null; percent: number | null; trips: number; days: number; needed: number; neededDays: number };
};
type Rating = { minTrips: number; minDays: number; current: WeekView; last: WeekView };
type Request = <T>(path: string, body?: unknown) => Promise<T>;

const SEEN_KEY = 'pizzburg_rating_seen';
const medal = (p: number | null) => (p === 1 ? '🥇' : p === 2 ? '🥈' : p === 3 ? '🥉' : `${p}.`);
/** Индекс скорости: 100 — как все на таких расстояниях, выше — быстрее */
const idx = (p: number) => `${100 + p}`;

export function SpeedRating({ request }: { request: Request }) {
  const [data, setData] = useState<Rating | null>(null);
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<'current' | 'last'>('current');
  const [popup, setPopup] = useState(false);

  useEffect(() => {
    request<Rating>('/rating')
      .then((r) => {
        setData(r);
        // Итог прошлой недели — один раз, при первом входе на неделе
        try {
          if (r.last.top.length && localStorage.getItem(SEEN_KEY) !== r.last.key) setPopup(true);
        } catch {
          /* без памяти просто не показываем окно */
        }
      })
      .catch(() => undefined);
  }, [request]);

  if (!data) return null;
  const closePopup = () => {
    setPopup(false);
    try {
      localStorage.setItem(SEEN_KEY, data.last.key);
    } catch {
      /* ignore */
    }
  };
  const week = tab === 'current' ? data.current : data.last;

  return (
    <>
      <div className="mt-4 rounded-2xl p-4" style={{ background: 'var(--tg-theme-bg-color, #fff)' }}>
        <button onClick={() => setOpen(!open)} className="flex w-full items-center justify-between">
          <span className="text-lg font-semibold">🏁 Рейтинг скорости</span>
          <span className="text-sm opacity-60">
            {data.current.me.place ? `${data.current.me.place} место` : 'без места'} {open ? '▲' : '▼'}
          </span>
        </button>
        {open && (
          <div className="mt-3">
            <div className="mb-3 flex gap-2 text-sm">
              {(['current', 'last'] as const).map((t) => (
                <button
                  key={t}
                  onClick={() => setTab(t)}
                  className={`flex-1 rounded-lg py-1.5 ${tab === t ? 'bg-black text-white' : 'opacity-60'}`}
                  style={tab === t ? {} : { background: 'var(--tg-theme-secondary-bg-color, #f4f4f5)' }}
                >
                  {t === 'current' ? 'Эта неделя' : 'Прошлая'}
                </button>
              ))}
            </div>
            <WeekTable week={week} minTrips={data.minTrips} />
            <p className="mt-3 text-xs opacity-60">
              Индекс скорости: 100 — так в среднем едут все курьеры на такие же расстояния от раздачи до клиента, выше —
              быстрее. Дальние адреса не мешают: сравнение по расстоянию. Считаются поездки с одним заказом; место —
              от {data.minTrips} поездок минимум за {data.minDays} дня недели.
            </p>
          </div>
        )}
      </div>

      {popup && (
        <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/40 p-4 sm:items-center" onClick={closePopup}>
          <div
            className="w-full max-w-md rounded-2xl p-5"
            style={{ background: 'var(--tg-theme-bg-color, #fff)' }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="text-lg font-semibold">🏁 Итоги недели · {data.last.label}</div>
            <div className="mt-3">
              <WeekTable week={data.last} minTrips={data.minTrips} />
            </div>
            <button onClick={closePopup} className="btn-primary mt-4 w-full !py-2.5 !text-base">
              Понятно
            </button>
          </div>
        </div>
      )}
    </>
  );
}

function WeekTable({ week, minTrips }: { week: WeekView; minTrips: number }) {
  return (
    <div>
      <div className="mb-2 text-sm opacity-60">{week.label}</div>
      {week.top.length === 0 ? (
        <p className="text-sm opacity-60">Пока никто не набрал {minTrips} поездок.</p>
      ) : (
        <ol className="space-y-1">
          {week.top.map((r) => (
            <li
              key={`${r.place}-${r.name}`}
              className={`flex items-center justify-between rounded-lg px-2 py-1.5 ${r.me ? 'font-semibold' : ''}`}
              style={r.me ? { background: 'var(--tg-theme-secondary-bg-color, #f4f4f5)' } : {}}
            >
              <span>
                {medal(r.place)} {r.name}
                {r.me ? ' (вы)' : ''}
              </span>
              <span className="font-semibold tabular-nums">{idx(r.percent)}</span>
            </li>
          ))}
        </ol>
      )}
      <div className="mt-2 text-sm">
        {week.me.place
          ? `Вы — ${week.me.place} место, индекс ${idx(week.me.percent ?? 0)}, поездок: ${week.me.trips}`
          : week.me.trips > 0
            ? `До места в рейтинге: ${[
                week.me.needed ? `ещё ${week.me.needed} поездок` : '',
                week.me.neededDays ? `ещё ${week.me.neededDays} дн. работы` : '',
              ]
                .filter(Boolean)
                .join(' и ')} (сейчас ${week.me.trips} за ${week.me.days} дн.)`
            : 'На этой неделе у вас ещё нет поездок в рейтинге'}
      </div>
    </div>
  );
}
