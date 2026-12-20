'use client';

import { useEffect, useState } from 'react';
import { api, formatTenge } from '@/lib/api';
import { WoltDriveSection } from './wolt-drive';

/**
 * «Курьеры → Такси и Wolt» (Дом, 20.12.2026): поездки на такси из кнопки
 * «🚕 Отправить на такси» и настройки резервного курьера Wolt Drive.
 */
type Trip = {
  id: string;
  price: number | null;
  sentBy: string;
  createdAt: string;
  pickedUpAt: string | null;
  deliveredAt: string | null;
  cancelledAt: string | null;
  order: { id: string; number: number; total: number } | null;
};
type TaxiReport = { days: number; trips: Trip[]; total: number; count: number; withoutPrice: number };

const when = (iso: string) =>
  new Date(iso).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });

export function TaxiView() {
  const [days, setDays] = useState(7);
  const [data, setData] = useState<TaxiReport | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    api
      .get<TaxiReport>(`/admin/couriers/taxi?days=${days}`)
      .then((r) => {
        setData(r);
        setError('');
      })
      .catch((e) => setError(e instanceof Error ? e.message : String(e)));
  }, [days]);

  return (
    <div className="space-y-4">
      <section className="rounded-2xl bg-white p-5 shadow-sm dark:bg-neutral-900">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="mr-auto font-semibold">🚕 Такси</h2>
          {[7, 30, 90].map((d) => (
            <button
              key={d}
              onClick={() => setDays(d)}
              className={`rounded-lg px-2.5 py-1 text-sm ${
                days === d ? 'bg-black text-white dark:bg-white dark:text-black' : 'border border-black/10 dark:border-white/15'
              }`}
            >
              {d} дн.
            </button>
          ))}
        </div>
        <p className="mt-1 text-sm text-neutral-500">
          Кассир отправляет заказ в «⋯ Действия» → «🚕 Отправить на такси» и отвечает боту ценой. Сумма попадает в итог
          дня.
        </p>
        {error && <p className="mt-2 text-sm text-red-600">{error}</p>}
        {data && (
          <>
            <p className="mt-3 text-sm">
              Поездок: <b>{data.count}</b> · на сумму <b>{formatTenge(data.total)}</b>
              {data.count > 0 && data.count > data.withoutPrice && (
                <> · в среднем {formatTenge(Math.round(data.total / (data.count - data.withoutPrice)))}</>
              )}
              {data.withoutPrice > 0 && <span className="text-amber-600"> · без цены: {data.withoutPrice}</span>}
            </p>
            {data.trips.length === 0 ? (
              <p className="mt-3 text-sm text-neutral-500">За этот период на такси не отправляли.</p>
            ) : (
              <ul className="mt-3 divide-y divide-black/5 text-sm dark:divide-white/10">
                {data.trips.map((t) => (
                  <li key={t.id} className={`flex flex-wrap items-center gap-x-3 py-2 ${t.cancelledAt ? 'opacity-50' : ''}`}>
                    <span className="w-24 text-neutral-500">{when(t.createdAt)}</span>
                    <span className="font-medium">№{t.order?.number ?? '—'}</span>
                    <span>{t.price != null ? formatTenge(t.price) : <span className="text-amber-600">цена не указана</span>}</span>
                    <span className="text-neutral-500">
                      {t.cancelledAt ? 'вернули нашим' : t.deliveredAt ? 'доставлен' : t.pickedUpAt ? 'таксист забрал' : 'ждёт таксиста'}
                    </span>
                    <span className="ml-auto text-xs text-neutral-400">{t.sentBy}</span>
                  </li>
                ))}
              </ul>
            )}
          </>
        )}
      </section>
      <WoltDriveSection />
    </div>
  );
}
