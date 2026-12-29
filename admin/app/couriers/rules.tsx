'use client';

import { useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { GuaranteeCfg, GuaranteePanel } from '../kassa/couriers-tab';

/**
 * «Курьеры → Правила» (Дом, 20.12.2026): все выключатели работы курьеров в
 * одном месте. Раньше трансляция и гарантия были в экране кассира, а
 * автоотметки и уведомления клиентам — только в базе.
 */
type Rules = { liveAll: boolean; traceAuto: boolean; customerNotices: boolean; routeAlerts: boolean };

const RULES: { key: keyof Rules; title: string; on: string; off: string; confirmOn?: string; confirmOff?: string }[] = [
  {
    key: 'liveAll',
    title: '📍 Трансляция геопозиции обязательна',
    on: 'Без трансляции в Telegram курьер не встанет в очередь на раздаче. «Доставлен» проверяется по треку.',
    off: 'Трансляция не обязательна: курьеры ездят без неё и отмечают «Доставлен» по GPS телефона.',
    confirmOn: 'Включить всем? Без трансляции курьер не получит заказ на раздаче. Инструкция по шагам у курьера в приложении.',
  },
  {
    key: 'traceAuto',
    title: '🤖 «Я на месте» и «Доставлен» по треку сами',
    on: 'Курьер забыл нажать — система отмечает сама, когда он был у клиента и уехал или вернулся на раздачу.',
    off: 'Отмечает только сам курьер кнопками.',
  },
  {
    key: 'customerNotices',
    title: '🔔 Уведомления клиентам о курьере',
    on: 'Клиент получает «курьер в пути» и «курьер у вас» в приложении.',
    off: 'Клиенту про курьера не пишем.',
    confirmOff: 'Выключить уведомления клиентам? Они перестанут получать «курьер в пути».',
  },
  {
    key: 'routeAlerts',
    title: '🧭 Крюки и долгий возврат — в группу руководства',
    on: 'После поездки сверяем трек с адресами. Возвращался на 20 минут дольше обычного, проехал 5 лишних км или ехал без геопозиции — сообщение без звука со ссылкой на карту. Курьеру не пишем.',
    off: 'Маршруты не проверяем и в группу не пишем. Карту поездки можно открыть в «Отчёте доставок».',
  },
];

export function RulesView() {
  const [rules, setRules] = useState<Rules | null>(null);
  const [guarantee, setGuarantee] = useState<GuaranteeCfg | null>(null);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    api.get<Rules>('/admin/couriers/rules').then(setRules).catch((e) => setError(String(e?.message ?? e)));
    api.get<GuaranteeCfg>('/admin/couriers/guarantee').then(setGuarantee).catch(() => undefined);
  }, []);

  const toggle = async (r: (typeof RULES)[number]) => {
    if (!rules) return;
    const next = !rules[r.key];
    const ask = next ? r.confirmOn : r.confirmOff;
    if (ask && !confirm(ask)) return;
    setBusy(r.key);
    try {
      setRules(await api.post<Rules>('/admin/couriers/rules', { key: r.key, on: next }));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy('');
    }
  };

  return (
    <div className="space-y-3">
      {error && <p className="text-sm text-red-600">{error}</p>}
      {rules &&
        RULES.map((r) => (
          <section key={r.key} className="rounded-2xl bg-white p-4 dark:bg-neutral-900">
            <div className="flex items-center justify-between gap-3">
              <span className="font-semibold">{r.title}</span>
              <button
                disabled={busy === r.key}
                onClick={() => toggle(r)}
                className={`shrink-0 rounded-full px-3 py-1 text-sm font-medium ${
                  rules[r.key] ? 'bg-emerald-600 text-white' : 'border border-black/10 text-neutral-500 dark:border-white/15'
                }`}
              >
                {rules[r.key] ? 'Включено' : 'Выключено'}
              </button>
            </div>
            <p className="mt-1 text-sm text-neutral-500">{rules[r.key] ? r.on : r.off}</p>
          </section>
        ))}
      {guarantee && <GuaranteePanel cfg={guarantee} onSaved={setGuarantee} />}
      <p className="text-xs text-neutral-500">
        Основной курьер, его обычная неделя, пауза, архив и гарантия отдельному курьеру — в карточке курьера на вкладке
        «Сейчас».
      </p>
    </div>
  );
}
