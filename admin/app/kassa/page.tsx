'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '@/lib/api';

/**
 * Mini App кассира (Дом, 28.11.2026). Открывается кнопкой «Касса» в боте;
 * вход — по подписанному Telegram id, без логина и пароля.
 *
 * Сейчас здесь прогноз курьеров на сегодня и завтра. Дальше сюда переедут
 * график курьеров и кнопки управления приёмом из группы кассиров.
 */

type Hour = { hour: number; expected: number; couriers: number };
type Day = { date: string; weekday: number; expectedTotal: number; hours: Hour[] };
type Forecast = { today: string; history: { days: number }; days: Day[] };

const WD = ['воскресенье', 'понедельник', 'вторник', 'среда', 'четверг', 'пятница', 'суббота'];

function tg(): any {
  return typeof window !== 'undefined' ? (window as any).Telegram?.WebApp : undefined;
}

export default function KassaPage() {
  const [ready, setReady] = useState(false);
  const [name, setName] = useState<string | null>(null);
  const [forecast, setForecast] = useState<Forecast | null>(null);
  const [fatal, setFatal] = useState<string | null>(null);
  const tenant = useRef('');

  // SDK Telegram подключаем сами: страница живёт в общей админке
  useEffect(() => {
    tenant.current = new URLSearchParams(window.location.search).get('t') ?? '';
    const done = () => {
      tg()?.ready();
      tg()?.expand();
      setReady(true);
    };
    if (tg()) return done();
    const s = document.createElement('script');
    s.src = 'https://telegram.org/js/telegram-web-app.js';
    s.onload = done;
    s.onerror = done;
    document.head.appendChild(s);
  }, []);

  const request = useCallback(async <T,>(path: string): Promise<T> => {
    const res = await fetch(`${api.raw}/cashier${path}`, {
      headers: { 'X-Tenant': tenant.current, 'X-Telegram-Init-Data': tg()?.initData ?? '' },
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(json.message ?? `Ошибка ${res.status}`);
    return json as T;
  }, []);

  useEffect(() => {
    if (!ready) return;
    if (!tg()?.initData) {
      setFatal('Откройте эту страницу кнопкой «Касса» в боте');
      return;
    }
    request<{ name: string }>('/me')
      .then((me) => {
        setName(me.name);
        return request<Forecast>('/forecast').then(setForecast);
      })
      .catch((e) => setFatal(e instanceof Error ? e.message : String(e)));
  }, [ready, request]);

  return (
    <div
      className="fixed inset-0 z-50 overflow-y-auto p-4"
      style={{
        background: 'var(--tg-theme-secondary-bg-color, #f4f4f5)',
        color: 'var(--tg-theme-text-color, #111)',
      }}
    >
      <div className="mx-auto max-w-md">
        {fatal ? (
          <p className="mt-20 text-center text-lg">{fatal}</p>
        ) : !name ? (
          <p className="mt-20 text-center opacity-60">Загружаем…</p>
        ) : (
          <>
            <h1 className="text-xl font-bold">Касса</h1>
            <p className="text-sm opacity-60">{name}</p>
            {forecast && forecast.history.days === 0 && (
              <p className="mt-6 opacity-70">Прогноз появится, когда загрузится история доставок.</p>
            )}
            {forecast?.days.map((d) => (
              <DayCard key={d.date} day={d} isToday={d.date === forecast.today} />
            ))}
            <p className="mt-4 text-xs opacity-50">
              Сколько курьеров нужно в каждый час — по истории доставок, с запасом на нагруженный час.
              Скоро здесь будет график: кто из курьеров записался на эти часы.
            </p>
          </>
        )}
      </div>
    </div>
  );
}

function DayCard({ day, isToday }: { day: Day; isToday: boolean }) {
  const hours = day.hours.filter((h) => h.couriers > 0);
  const max = Math.max(1, ...hours.map((h) => h.couriers));
  return (
    <section
      className="mt-4 rounded-2xl p-4"
      style={{ background: 'var(--tg-theme-bg-color, #fff)' }}
    >
      <div className="flex items-baseline justify-between">
        <h2 className="font-semibold">
          {isToday ? 'Сегодня' : 'Завтра'}, {WD[day.weekday]}
        </h2>
        <span className="text-sm opacity-60">≈{day.expectedTotal} доставок</span>
      </div>
      <div className="mt-3 grid grid-cols-6 gap-1.5 text-center">
        {hours.map((h) => {
          const r = h.couriers / max;
          const bg =
            r > 0.75
              ? 'bg-rose-500 text-white'
              : `${r > 0.5 ? 'bg-orange-400' : r > 0.3 ? 'bg-amber-300' : 'bg-emerald-200'} text-neutral-900`;
          return (
            <div key={h.hour} className={`rounded-lg py-1.5 ${bg}`}>
              <div className="text-[11px] opacity-70">{h.hour}:00</div>
              <div className="text-lg font-bold leading-5">{h.couriers}</div>
            </div>
          );
        })}
      </div>
      <p className="mt-2 text-xs opacity-50">Цифра — сколько курьеров нужно в этот час</p>
    </section>
  );
}
