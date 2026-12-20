'use client';

import { useEffect, useState } from 'react';
import { Settings, api } from '@/lib/api';

/**
 * Правила кэшбэка приложения — переехали сюда из «Настроек» к уровням
 * (Дом, 20.12.2026: всё про кэшбэк — в одном месте)
 */
export function CashbackRules() {
  const [flatPct, setFlatPct] = useState<number | null>(null);
  const [earnWhenPointsSpent, setEarnWhenPointsSpent] = useState(false);
  const [allowPointsWithPromotions, setAllowPointsWithPromotions] = useState(false);
  const [earnOnPromotionalOrders, setEarnOnPromotionalOrders] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    api.get<Settings>('/admin/settings').then((d) => {
      setFlatPct(d.settings.loyalty?.cashbackPct ?? null);
      setEarnWhenPointsSpent(d.settings.loyalty?.earnWhenPointsSpent === true);
      setAllowPointsWithPromotions(d.settings.loyalty?.allowPointsWithPromotions === true);
      setEarnOnPromotionalOrders(d.settings.loyalty?.earnOnPromotionalOrders === true);
      setLoaded(true);
    }).catch(() => undefined);
  }, []);

  // Процент кэшбэка здесь больше не задаётся (15.12.2026): поле «Кэшбэк, %»
  // по умолчанию 3 сохранялось той же кнопкой, что и правила ниже, и
  // единым процентом перекрывало уровни — клиент видел 6%, получал 3%.
  // Проценты — только на странице «Уровни кэшбэка».
  async function saveLoyalty() {
    await api.patch('/admin/settings', {
      earnWhenPointsSpent,
      allowPointsWithPromotions,
      earnOnPromotionalOrders,
    });
    setSaved(true);
    setTimeout(() => setSaved(false), 2000);
  }

  if (!loaded) return null;

  return (
      <section className="mt-6 rounded-2xl bg-white p-5 shadow-sm dark:bg-neutral-900">
        <h2 className="mb-1 font-semibold">Кэшбэк приложения</h2>
        <p className="mb-4 text-sm text-neutral-500">
          Начисляется после статуса «Доставлен». Бонусы Poster, включая их 7%, здесь не
          используются.
        </p>
        <p className="mb-2 text-sm">
          Процент зависит от уровня клиента — настраивается ниже, в уровнях кэшбэка.
        </p>
        {flatPct != null && (
          <p className="mb-2 text-sm text-red-600">
            Сейчас задан единый кэшбэк {flatPct}% для всех — он перекрывает уровни. Чтобы
            работали уровни, сохраните их на странице «Уровни кэшбэка».
          </p>
        )}
        <div className="mt-5 space-y-3">
          <PolicyToggle
            checked={earnWhenPointsSpent}
            onChange={setEarnWhenPointsSpent}
            title="Начислять кэшбэк, если заказ частично оплачен баллами"
            description="Выключено: любое списание баллов отменяет начисление кэшбэка за этот заказ."
          />
          <PolicyToggle
            checked={allowPointsWithPromotions}
            onChange={setAllowPointsWithPromotions}
            title="Разрешать использовать баллы вместе с акциями"
            description="Выключено: клиент выбирает либо подарок/скидку по акции, либо оплату баллами."
          />
          <PolicyToggle
            checked={earnOnPromotionalOrders}
            onChange={setEarnOnPromotionalOrders}
            title="Начислять кэшбэк за заказы с акциями"
            description="Выключено: за заказ с подарком или скидкой новый кэшбэк не начисляется."
          />
        </div>
        <button
          onClick={saveLoyalty}
          className="mt-4 rounded-xl bg-black px-4 py-2 text-sm font-medium text-white dark:bg-white dark:text-black"
        >
          Сохранить правила
        </button>
        {saved && <span className="ml-3 text-sm text-emerald-600">Сохранено</span>}
      </section>
  );
}

function PolicyToggle({
  checked,
  onChange,
  title,
  description,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  title: string;
  description: string;
}) {
  return (
    <label className="flex cursor-pointer items-start gap-3 rounded-xl border border-black/10 p-3 dark:border-white/15">
      <input
        type="checkbox"
        checked={checked}
        onChange={(event) => onChange(event.target.checked)}
        className="mt-1 h-4 w-4 accent-black dark:accent-white"
      />
      <span>
        <span className="block text-sm font-medium">{title}</span>
        <span className="mt-0.5 block text-xs text-neutral-500">{description}</span>
      </span>
    </label>
  );
}
