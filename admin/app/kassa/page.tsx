'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { api, getToken, setTelegramAuth } from '@/lib/api';
import { CashierOrders, CashierTools } from '../cashier/console';

/**
 * «Касса» — рабочее место кассира (Дом, 28.11.2026).
 *
 * Один экран для двух входов: кнопка «Касса» в Telegram-боте (без пароля,
 * по подписанному Telegram id) и браузер по логину роли «Кассир». Права и
 * данные одни и те же — сервер видит в обоих случаях роль «Кассир».
 *
 * Вкладки: Заказы · Управление · График · Курьеры.
 */

type Tab = 'orders' | 'control' | 'schedule' | 'couriers';
const TABS: { id: Tab; label: string }[] = [
  { id: 'orders', label: 'Заказы' },
  { id: 'control', label: 'Управление' },
  { id: 'schedule', label: 'График' },
  { id: 'couriers', label: 'Курьеры' },
];
const TAB_KEY = 'pizzburg_kassa_tab';

function tg(): any {
  return typeof window !== 'undefined' ? (window as any).Telegram?.WebApp : undefined;
}

export default function KassaPage() {
  const [ready, setReady] = useState(false);
  const [me, setMe] = useState<{ displayName: string; role: string } | null>(null);
  const [fatal, setFatal] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab>('orders');

  useEffect(() => {
    try {
      const saved = localStorage.getItem(TAB_KEY) as Tab | null;
      if (saved && TABS.some((t) => t.id === saved)) setTab(saved);
    } catch {
      /* без памяти вкладки тоже работаем */
    }
  }, []);
  const pick = (t: Tab) => {
    setTab(t);
    try {
      localStorage.setItem(TAB_KEY, t);
    } catch {
      /* ignore */
    }
  };

  // Вход: логин в админке или Telegram. SDK Telegram подключаем сами
  useEffect(() => {
    const done = () => {
      const app = tg();
      if (!getToken() && app?.initData) {
        const tenant = new URLSearchParams(window.location.search).get('t') ?? 'pizzburg';
        setTelegramAuth({ tenant, initData: app.initData });
        app.ready();
        app.expand();
      }
      setReady(true);
    };
    if (getToken() || tg()) return done();
    const s = document.createElement('script');
    s.src = 'https://telegram.org/js/telegram-web-app.js';
    s.onload = done;
    s.onerror = done;
    document.head.appendChild(s);
  }, []);

  useEffect(() => {
    if (!ready) return;
    if (!getToken() && !tg()?.initData) {
      setFatal('Откройте «Кассу» кнопкой в боте или войдите в админку как кассир');
      return;
    }
    api
      .get<{ displayName: string; role: string }>('/admin/auth/me')
      .then(setMe)
      .catch((e) => setFatal(e instanceof Error ? e.message : String(e)));
  }, [ready]);

  if (fatal) {
    return (
      <Frame>
        <p className="mt-20 text-center text-lg">{fatal}</p>
      </Frame>
    );
  }
  if (!me) {
    return (
      <Frame>
        <p className="mt-20 text-center text-neutral-500">Загружаем…</p>
      </Frame>
    );
  }

  return (
    <Frame>
      <header className="sticky top-0 z-10 -mx-4 mb-4 bg-[var(--kassa-bg)] px-4 pb-2 pt-3">
        <div className="flex items-center justify-between">
          <h1 className="text-xl font-bold">Касса</h1>
          <span className="text-sm text-neutral-500">
            {me.displayName}
            {me.role === 'OWNER' && (
              <a href="/" className="ml-2 underline">
                админка
              </a>
            )}
          </span>
        </div>
        <nav className="mt-2 grid grid-cols-4 gap-1 rounded-xl bg-black/5 p-1 dark:bg-white/10">
          {TABS.map((t) => (
            <button
              key={t.id}
              onClick={() => pick(t.id)}
              className={`rounded-lg py-2 text-sm font-medium ${
                tab === t.id ? 'bg-white shadow-sm dark:bg-neutral-800' : 'text-neutral-500'
              }`}
            >
              {t.label}
            </button>
          ))}
        </nav>
      </header>

      {tab === 'orders' && <CashierOrders withTools={false} title={false} />}
      {tab === 'control' && <CashierTools />}
      {tab === 'schedule' && <ScheduleTab />}
      {tab === 'couriers' && (
        <p className="rounded-2xl bg-white p-6 text-center text-neutral-500 dark:bg-neutral-900">
          Скоро: курьеры на смене, доставки, наличные и расчёт, заявки новых курьеров.
        </p>
      )}
    </Frame>
  );
}

function Frame({ children }: { children: React.ReactNode }) {
  return (
    <div
      className="fixed inset-0 z-50 overflow-y-auto px-4 pb-10 [--kassa-bg:#f4f4f5] dark:[--kassa-bg:#0a0a0a]"
      style={{ background: 'var(--kassa-bg)' }}
    >
      <div className="mx-auto max-w-3xl">{children}</div>
    </div>
  );
}

// ─── График ──────────────────────────────────────────────────────

type Hour = { hour: number; expected: number; couriers: number };
type Day = { date: string; weekday: number; expectedTotal: number; hours: Hour[] };
type Forecast = { today: string; history: { days: number }; days: Day[] };

const WD = ['вс', 'пн', 'вт', 'ср', 'чт', 'пт', 'сб'];
const WD_FULL = ['воскресенье', 'понедельник', 'вторник', 'среда', 'четверг', 'пятница', 'суббота'];

function ScheduleTab() {
  const [data, setData] = useState<Forecast | null>(null);
  const [error, setError] = useState('');
  const [open, setOpen] = useState<string | null>(null);
  const loaded = useRef(false);

  const load = useCallback(async () => {
    try {
      const f = await api.get<Forecast>('/admin/forecast?days=7');
      setData(f);
      if (!loaded.current) {
        loaded.current = true;
        setOpen(f.today);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  if (error) return <p className="text-sm text-red-600">{error}</p>;
  if (!data) return <p className="text-neutral-500">Загрузка…</p>;
  if (data.history.days === 0) return <p className="text-neutral-500">Прогноз появится после загрузки истории.</p>;

  return (
    <div className="space-y-2">
      <p className="text-sm text-neutral-500">
        Сколько курьеров нужно в каждый час — прогноз по истории доставок. Скоро здесь же: кто записался,
        где не хватает, «Вызвать курьеров».
      </p>
      {data.days.map((d) => {
        const hours = d.hours.filter((h) => h.couriers > 0);
        const max = Math.max(...hours.map((h) => h.couriers), 1);
        const expanded = open === d.date;
        return (
          <section key={d.date} className="rounded-2xl bg-white p-3 dark:bg-neutral-900">
            <button onClick={() => setOpen(expanded ? null : d.date)} className="flex w-full items-center gap-3 text-left">
              <span className="w-28 shrink-0 font-semibold">
                {d.date === data.today ? 'Сегодня' : `${WD[d.weekday]} ${d.date.slice(8, 10)}.${d.date.slice(5, 7)}`}
              </span>
              {/* Полоска часов: цвет — сколько курьеров нужно */}
              <span className="flex flex-1 gap-0.5">
                {hours.map((h) => (
                  <span key={h.hour} className={`h-3 flex-1 rounded-sm ${tone(h.couriers, max)}`} />
                ))}
              </span>
              <span className="w-14 shrink-0 text-right text-sm text-neutral-500">≈{d.expectedTotal}</span>
            </button>
            {expanded && (
              <div className="mt-3">
                <div className="mb-2 text-sm text-neutral-500">
                  {WD_FULL[d.weekday]}, ждём ≈{d.expectedTotal} доставок. Цифра — сколько курьеров нужно в этот час.
                </div>
                <div className="grid grid-cols-6 gap-1.5 text-center sm:grid-cols-12">
                  {hours.map((h) => (
                    <div key={h.hour} className={`rounded-lg py-1.5 ${tone(h.couriers, max)}`}>
                      <div className="text-[11px] opacity-70">{h.hour}:00</div>
                      <div className="text-lg font-bold leading-5">{h.couriers}</div>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </section>
        );
      })}
    </div>
  );
}

function tone(couriers: number, max: number) {
  const r = couriers / Math.max(1, max);
  if (r > 0.75) return 'bg-rose-500 text-white';
  if (r > 0.5) return 'bg-orange-400 text-neutral-900';
  if (r > 0.3) return 'bg-amber-300 text-neutral-900';
  return 'bg-emerald-200 text-neutral-900';
}
