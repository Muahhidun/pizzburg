'use client';

import { useEffect, useState } from 'react';
import { CouriersTab } from '../kassa/couriers-tab';
import { ScheduleTab } from '../kassa/schedule-tab';
import { DeliveriesView } from './deliveries';
import { ForecastView } from './forecast';
import { RulesView } from './rules';
import { TaxiView } from './taxi';
import { TripsView } from './trips';

/**
 * «Курьеры» (Дом, 20.12.2026): всё про курьеров на одной странице. Раньше
 * было в пяти местах — «Касса → Курьеры», «Касса → График», «Отчёты →
 * Доставки», «Отчёты → Прогноз», «Настройки → Wolt Drive», а выключатели
 * владельца лежали в экране кассира.
 */
const TABS = [
  { id: 'now', label: 'Сейчас', hint: 'Кто на смене, заявки, долги, все курьеры' },
  { id: 'schedule', label: 'График и вызовы', hint: 'Кто записан по дням, вызвать курьеров' },
  { id: 'rules', label: 'Правила', hint: 'Трансляция, автоотметки, уведомления клиентам, гарантия' },
  { id: 'forecast', label: 'Прогноз', hint: 'Сколько курьеров нужно по часам' },
  { id: 'deliveries', label: 'Отчёт доставок', hint: 'Где уходит время, по дням, по курьерам, Wolt' },
  { id: 'trips', label: 'Маршруты', hint: 'Крюки, стоянки и долгий возврат по геопозиции' },
  { id: 'taxi', label: 'Такси и Wolt', hint: 'Поездки на такси и резервный курьер Wolt Drive' },
] as const;
type Tab = (typeof TABS)[number]['id'];

export default function CouriersPage() {
  const [tab, setTab] = useState<Tab>('now');

  useEffect(() => {
    const asked = new URLSearchParams(window.location.search).get('tab');
    if (TABS.some((t) => t.id === asked)) setTab(asked as Tab);
  }, []);

  const pick = (t: Tab) => {
    setTab(t);
    window.history.replaceState(null, '', t === 'now' ? '/couriers' : `/couriers?tab=${t}`);
  };
  const current = TABS.find((t) => t.id === tab)!;

  return (
    <div className="space-y-4">
      <div>
        <h1 className="text-2xl font-bold">Курьеры</h1>
        <p className="text-sm text-neutral-500">{current.hint}</p>
      </div>
      <nav className="flex flex-wrap gap-1 rounded-xl bg-black/5 p-1 dark:bg-white/10">
        {TABS.map((t) => (
          <button
            key={t.id}
            onClick={() => pick(t.id)}
            className={`rounded-lg px-3 py-1.5 text-sm font-medium ${
              tab === t.id ? 'bg-white shadow-sm dark:bg-neutral-800' : 'text-neutral-500'
            }`}
          >
            {t.label}
          </button>
        ))}
      </nav>
      {tab === 'now' && <CouriersTab ownerTools />}
      {tab === 'schedule' && <ScheduleTab />}
      {tab === 'rules' && <RulesView />}
      {tab === 'forecast' && <ForecastView />}
      {tab === 'deliveries' && <DeliveriesView />}
      {tab === 'trips' && <TripsView />}
      {tab === 'taxi' && <TaxiView />}
    </div>
  );
}
