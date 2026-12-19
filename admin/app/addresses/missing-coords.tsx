'use client';

import { useCallback, useEffect, useState } from 'react';
import { api, MissingCoordsItem, MissingCoordsResponse } from '@/lib/api';

/**
 * Адреса заказов без точки (Дом, 12.12.2026).
 *
 * Без координат раздача не видит, в одну ли сторону два заказа, и отдаёт
 * второй вслепую — курьер едет в разные концы. Оператора, который разбирал
 * бы такие адреса, нет, поэтому подсказку точки берём из отметок
 * «Доставлен» курьеров: человеку остаётся проверить и нажать «Сохранить».
 */
export function MissingCoords({
  onPick,
  onItems,
  reloadKey = 0,
  current,
}: {
  onPick: (item: MissingCoordsItem) => void;
  onItems?: (items: MissingCoordsItem[]) => void;
  reloadKey?: number;
  current?: string;
}) {
  const [data, setData] = useState<MissingCoordsResponse | null>(null);
  const [days, setDays] = useState(30);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    const r = await api.get<MissingCoordsResponse>(`/admin/addresses/missing-coords?days=${days}`);
    setData(r);
    onItems?.(r.items.filter((i) => i.house));
  }, [days, onItems]);

  useEffect(() => {
    load().catch((e) => setError(e instanceof Error ? e.message : String(e)));
  }, [load, reloadKey]);

  return (
    <section className="mt-6 rounded-2xl border border-black/10 p-4 dark:border-white/15">
      <div className="flex flex-wrap items-baseline gap-3">
        <h2 className="text-lg font-semibold">Дома без точки на карте</h2>
        <select
          value={days}
          onChange={(e) => setDays(Number(e.target.value))}
          className="rounded-lg border border-black/10 px-2 py-1 text-sm dark:border-white/15 dark:bg-neutral-800"
        >
          <option value={7}>за 7 дней</option>
          <option value={30}>за 30 дней</option>
          <option value={90}>за 90 дней</option>
        </select>
      </div>
      <p className="mt-1 max-w-3xl text-sm text-neutral-500">
        Без точки «Доставлен» не проверяется, а связки собираются вслепую. Сверху — дома с большим
        числом заказов. Нажмите «На карте», поставьте точку на дом и «Сохранить» — затем «Дальше».
      </p>

      {error && <p className="mt-3 text-sm text-red-600">{error}</p>}

      {data === null ? (
        <p className="mt-3 text-sm text-neutral-500">Считаем дома… (до 30 секунд)</p>
      ) : (
        <>
          <p className="mt-3 text-sm">
            Доставок за {data.days} дн.: {data.deliveries} · без точки:{' '}
            <b>{data.missingOrders}</b> ({data.items.length} домов)
            {data.noAddress > 0 && ` · без адреса: ${data.noAddress}`}
          </p>
          {data.items.length === 0 ? (
            <p className="mt-3 text-sm text-green-700 dark:text-green-400">Все адреса с точками</p>
          ) : (
            <div className="mt-3 overflow-hidden rounded-xl border border-black/10 dark:border-white/15">
              {data.items.map((item) => (
                <div
                  key={item.key}
                  className={`flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-black/5 px-4 py-2.5 text-sm last:border-0 dark:border-white/10 ${
                    current === item.key ? 'bg-blue-50 dark:bg-blue-950' : ''
                  }`}
                >
                  <span className="font-medium">
                    {item.street}
                    {item.house ? `, ${item.house}` : ''}
                  </span>
                  <span className="text-neutral-500">
                    заказов: {item.orders} · №{item.lastNumber}, {new Date(item.lastAt).toLocaleDateString('ru-RU')}
                  </span>
                  {item.house ? (
                    <button
                      onClick={() => onPick(item)}
                      className="ml-auto rounded-lg bg-blue-600 px-3 py-1.5 text-sm font-semibold text-white"
                    >
                      На карте
                    </button>
                  ) : (
                    <span className="ml-auto text-xs text-neutral-500">без номера дома</span>
                  )}
                </div>
              ))}
            </div>
          )}
        </>
      )}
    </section>
  );
}
