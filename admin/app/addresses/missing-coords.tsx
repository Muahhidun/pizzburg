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
export function MissingCoords() {
  const [data, setData] = useState<MissingCoordsResponse | null>(null);
  const [days, setDays] = useState(30);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    setData(await api.get<MissingCoordsResponse>(`/admin/addresses/missing-coords?days=${days}`));
  }, [days]);

  useEffect(() => {
    load().catch((e) => setError(e instanceof Error ? e.message : String(e)));
  }, [load]);

  return (
    <section className="mt-6 rounded-2xl border border-black/10 p-4 dark:border-white/15">
      <div className="flex flex-wrap items-baseline gap-3">
        <h2 className="text-lg font-semibold">Адреса заказов без координат</h2>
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
        По этим домам раздача не может проверить, в одну ли сторону два заказа, и связка собирается
        вслепую. Подсказка — середина точек, где курьеры нажимали «Доставлен». Проверьте дом на карте
        и сохраните: точка сразу начнёт работать для связок и маршрута курьера.
      </p>

      {error && <p className="mt-3 text-sm text-red-600">{error}</p>}

      {data === null ? (
        <p className="mt-3 text-sm text-neutral-500">Загружаем…</p>
      ) : (
        <>
          <p className="mt-3 text-sm">
            Доставок за {data.days} дн.: {data.deliveries} · без точки:{' '}
            <b>{data.missingOrders}</b> ({data.items.length} домов)
            {data.noAddress > 0 && ` · без адреса: ${data.noAddress}`}
            {data.directoryWithoutCoords > 0 &&
              ` · в справочнике без координат: ${data.directoryWithoutCoords}`}
          </p>
          {data.items.length === 0 ? (
            <p className="mt-3 text-sm text-green-700 dark:text-green-400">Все адреса с точками</p>
          ) : (
            <div className="mt-3 overflow-hidden rounded-xl border border-black/10 dark:border-white/15">
              {data.items.map((item) => (
                <Row key={item.key} item={item} onSaved={() => load().catch(() => undefined)} />
              ))}
            </div>
          )}
        </>
      )}
    </section>
  );
}

function Row({ item, onSaved }: { item: MissingCoordsItem; onSaved: () => void }) {
  const [point, setPoint] = useState(
    item.suggestion ? `${item.suggestion.lat}, ${item.suggestion.lng}` : '',
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function save() {
    setBusy(true);
    setError('');
    try {
      await api.post('/admin/addresses/point', { street: item.street, house: item.house, point });
      onSaved();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="border-b border-black/5 px-4 py-3 text-sm last:border-0 dark:border-white/10">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <span className="font-medium">
          {item.street}
          {item.house ? `, ${item.house}` : ''}
        </span>
        <span className="text-neutral-500">
          заказов: {item.orders} · последний №{item.lastNumber},{' '}
          {new Date(item.lastAt).toLocaleDateString('ru-RU')}
        </span>
        {item.checkUrl && (
          <a href={item.checkUrl} target="_blank" rel="noreferrer" className="text-blue-600 underline">
            {item.suggestion ? 'Точка на карте' : 'Найти в 2ГИС'}
          </a>
        )}
      </div>
      {!item.house ? (
        <p className="mt-1 text-xs text-neutral-500">Без номера дома — точку не сохранить</p>
      ) : (
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <input
            value={point}
            onChange={(e) => setPoint(e.target.value)}
            placeholder="51.7298, 75.3221 или ссылка 2ГИС"
            className="min-w-72 flex-1 rounded-lg border border-black/10 px-3 py-1.5 text-sm dark:border-white/15 dark:bg-neutral-800"
          />
          <button
            onClick={save}
            disabled={busy || point.trim().length < 3}
            className="rounded-lg bg-black px-3 py-1.5 text-sm font-semibold text-white disabled:opacity-40 dark:bg-white dark:text-black"
          >
            Сохранить
          </button>
          {item.suggestion && (
            <span className="text-xs text-neutral-500">
              по {item.suggestion.used} из {item.suggestion.total} отметок «Доставлен»
            </span>
          )}
        </div>
      )}
      {error && <p className="mt-1 text-xs text-red-600">{error}</p>}
    </div>
  );
}
