'use client';

import { useEffect, useState } from 'react';
import { api, getToken, setTelegramAuth } from '@/lib/api';
import { CashierOrders, CashierTools } from '../cashier/console';
import { CouriersTab } from './couriers-tab';
import { ScheduleTab } from './schedule-tab';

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
      // Кнопка «Открыть график» из напоминания кассиру: ?tab=schedule&day=…
      const asked = new URLSearchParams(window.location.search).get('tab') as Tab | null;
      const saved = localStorage.getItem(TAB_KEY) as Tab | null;
      const pickTab = asked && TABS.some((t) => t.id === asked) ? asked : saved;
      if (pickTab && TABS.some((t) => t.id === pickTab)) setTab(pickTab);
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
      {tab === 'couriers' && <CouriersTab />}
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
