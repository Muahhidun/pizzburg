'use client';

import { useCallback, useEffect, useState } from 'react';
import { api, formatTenge } from '@/lib/api';

/**
 * Зоны доставки с особой ценой (Дом, 02.01.2027). Город живёт по общим
 * ценам выше; зона — список улиц, где доставка всегда платная, а курьеру
 * за поездку больше.
 */
type Zone = {
  id: string;
  name: string;
  streets: string[];
  fee: number;
  courierPay: number;
  prepayOnly: boolean;
  isActive: boolean;
  /** Сколько домов справочника на каждой улице: 0 — написана не так */
  houses?: Record<string, number>;
};

type Data = { zones: Zone[]; courierPay: number; kaspiOnline: boolean };

type Stats = {
  days: number;
  rows: {
    zoneId: string | null;
    orders: number;
    failed: number;
    avgTotal: number;
    streets: { street: string; orders: number }[];
  }[];
};

type Draft = Omit<Zone, 'streets' | 'fee' | 'courierPay' | 'houses'> & { streets: string; fee: string; courierPay: string };

const field = 'w-full rounded-xl border border-black/10 bg-transparent px-3 py-2 dark:border-white/15';
const money = (v: string) => /^\d{1,6}$/.test(v) && Number(v) <= 100_000;
const lines = (v: string) => v.split(/[\n,;]/).map((s) => s.trim()).filter(Boolean);

export function DeliveryZones() {
  const [data, setData] = useState<Data | null>(null);
  const [stats, setStats] = useState<Stats | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      setData(await api.get<Data>('/admin/settings/delivery-zones'));
      setStats(await api.get<Stats>('/admin/settings/delivery-zones/stats'));
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Не загрузилось');
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  async function save(zones: Zone[]) {
    setBusy(true);
    setError('');
    try {
      const body = zones.map(({ id, name, streets, fee, courierPay, prepayOnly, isActive }) => ({
        id, name, streets, fee, courierPay, prepayOnly, isActive,
      }));
      setData(await api.put<Data>('/admin/settings/delivery-zones', { zones: body }));
      setDraft(null);
      setStats(await api.get<Stats>('/admin/settings/delivery-zones/stats'));
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Не сохранилось');
    } finally {
      setBusy(false);
    }
  }

  if (!data) return error ? <p className="text-sm text-red-600">{error}</p> : null;

  const valid =
    !!draft && draft.name.trim().length >= 2 && lines(draft.streets).length > 0 && money(draft.fee) && money(draft.courierPay);

  function submit() {
    if (!draft || !valid || !data) return;
    const zone: Zone = {
      ...draft,
      name: draft.name.trim(),
      streets: lines(draft.streets),
      fee: Number(draft.fee),
      courierPay: Number(draft.courierPay),
    };
    const exists = data.zones.some((z) => z.id === zone.id);
    save(exists ? data.zones.map((z) => (z.id === zone.id ? zone : z)) : [...data.zones, zone]);
  }

  const total = stats?.rows.reduce((sum, r) => sum + r.orders, 0) ?? 0;
  const share = (n: number) => (total ? `${((n / total) * 100).toFixed(1).replace('.', ',')}%` : '—');

  return (
    <section className="rounded-2xl bg-white p-5 shadow-sm dark:bg-neutral-900">
      <div className="mb-3 flex items-start justify-between gap-3">
        <div>
          <h2 className="font-semibold">Зоны с особой ценой</h2>
          <p className="text-sm text-neutral-500">
            Улицы, где доставка всегда платная и курьеру за поездку больше. Остальной город — по ценам выше, курьеру{' '}
            {formatTenge(data.courierPay)}.
          </p>
        </div>
        {!draft && (
          <button
            onClick={() =>
              setDraft({
                id: `z${Date.now().toString(36)}`,
                name: '', streets: '', fee: '', courierPay: '', prepayOnly: true, isActive: false,
              })
            }
            className="shrink-0 rounded-xl border border-black/10 px-3 py-1.5 text-sm dark:border-white/15"
          >
            + Зона
          </button>
        )}
      </div>

      {!data.kaspiOnline && data.zones.some((z) => z.isActive && z.prepayOnly) && (
        <p className="mb-3 rounded-xl bg-amber-50 px-3 py-2 text-sm text-amber-800 dark:bg-amber-950 dark:text-amber-200">
          Kaspi онлайн сейчас выключен, поэтому доставку в зоны с предоплатой не принимаем — только самовывоз.
        </p>
      )}

      <ul className="space-y-2">
        {data.zones.map((z) =>
          draft?.id === z.id ? null : (
            <li key={z.id} className="rounded-xl bg-black/[.03] px-3 py-3 dark:bg-white/5">
              <div className="flex flex-wrap items-center gap-2">
                <b>{z.name}</b>
                <span
                  className={`rounded-lg px-2 py-0.5 text-xs font-medium ${
                    z.isActive
                      ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300'
                      : 'bg-neutral-200 text-neutral-600 dark:bg-neutral-800 dark:text-neutral-400'
                  }`}
                >
                  {z.isActive ? 'работает' : 'выключена'}
                </span>
                <div className="ml-auto flex gap-2 text-sm">
                  <button
                    disabled={busy}
                    onClick={() => save(data.zones.map((x) => (x.id === z.id ? { ...x, isActive: !x.isActive } : x)))}
                    className="rounded-lg border border-black/10 px-3 py-1 dark:border-white/15"
                  >
                    {z.isActive ? 'Выключить' : 'Включить'}
                  </button>
                  <button
                    disabled={busy}
                    onClick={() =>
                      setDraft({ ...z, streets: z.streets.join('\n'), fee: String(z.fee), courierPay: String(z.courierPay) })
                    }
                    className="rounded-lg border border-black/10 px-3 py-1 dark:border-white/15"
                  >
                    Изменить
                  </button>
                </div>
              </div>
              <div className="mt-1 text-sm">
                Клиент платит <b>{formatTenge(z.fee)}</b> при любой сумме · курьеру <b>{formatTenge(z.courierPay)}</b> ·{' '}
                {z.prepayOnly ? 'только Kaspi онлайн' : 'любая оплата'}
              </div>
              <div className="mt-2 flex flex-wrap gap-1.5 text-xs">
                {z.streets.map((s) => (
                  <span
                    key={s}
                    className={`rounded-lg px-2 py-1 ${
                      z.houses?.[s]
                        ? 'bg-white dark:bg-neutral-800'
                        : 'bg-red-100 text-red-700 dark:bg-red-950 dark:text-red-300'
                    }`}
                  >
                    {s} · {z.houses?.[s] ? `${z.houses[s]} домов` : 'нет в справочнике, проверьте название'}
                  </span>
                ))}
              </div>
            </li>
          ),
        )}
      </ul>

      {draft && (
        <div className="mt-3 space-y-3 rounded-xl border border-black/10 p-4 dark:border-white/15">
          <label className="block">
            <span className="mb-1 block text-sm font-medium">Название — его видят клиент, курьер и кассир</span>
            <input
              value={draft.name}
              maxLength={40}
              placeholder="За железной дорогой"
              onChange={(e) => setDraft({ ...draft, name: e.target.value })}
              className={field}
            />
          </label>
          <label className="block">
            <span className="mb-1 block text-sm font-medium">Улицы — каждая с новой строки</span>
            <textarea
              rows={9}
              value={draft.streets}
              onChange={(e) => setDraft({ ...draft, streets: e.target.value })}
              className={field}
            />
          </label>
          <div className="grid gap-3 sm:grid-cols-2">
            <label>
              <span className="mb-1 block text-sm font-medium">Доставка для клиента, ₸</span>
              <input inputMode="numeric" value={draft.fee} onChange={(e) => setDraft({ ...draft, fee: e.target.value })} className={field} />
            </label>
            <label>
              <span className="mb-1 block text-sm font-medium">Курьеру за доставку, ₸</span>
              <input
                inputMode="numeric"
                value={draft.courierPay}
                onChange={(e) => setDraft({ ...draft, courierPay: e.target.value })}
                className={field}
              />
            </label>
          </div>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={draft.prepayOnly} onChange={(e) => setDraft({ ...draft, prepayOnly: e.target.checked })} />
            Только предоплата Kaspi: ни наличных, ни карты курьеру
          </label>
          <div className="flex gap-2">
            <button
              onClick={submit}
              disabled={!valid || busy}
              className="rounded-xl bg-black px-4 py-2 text-sm font-medium text-white disabled:opacity-40 dark:bg-white dark:text-black"
            >
              Сохранить
            </button>
            <button onClick={() => setDraft(null)} className="rounded-xl border border-black/10 px-4 py-2 text-sm dark:border-white/15">
              Отмена
            </button>
          </div>
        </div>
      )}

      {error && <p className="mt-3 text-sm text-red-600">{error}</p>}

      {stats && data.zones.length > 0 && (
        <div className="mt-4 overflow-x-auto">
          <h3 className="mb-1 text-sm font-medium">Заказы на доставку за {stats.days} дней</h3>
          <table className="w-full text-sm">
            <thead className="text-left text-xs text-neutral-500">
              <tr>
                <th className="py-1 pr-3 font-normal">Куда</th>
                <th className="py-1 pr-3 font-normal">Заказов</th>
                <th className="py-1 pr-3 font-normal">Доля</th>
                <th className="py-1 pr-3 font-normal">Сорвалось</th>
                <th className="py-1 font-normal">Средний чек</th>
              </tr>
            </thead>
            <tbody>
              {stats.rows.map((r) => (
                <tr key={r.zoneId ?? 'city'} className="border-t border-black/5 align-top dark:border-white/10">
                  <td className="py-1 pr-3">
                    {r.zoneId ? data.zones.find((z) => z.id === r.zoneId)?.name : 'Город'}
                    {r.streets.length > 0 && (
                      <div className="text-xs text-neutral-500">{r.streets.map((s) => `${s.street} — ${s.orders}`).join(', ')}</div>
                    )}
                  </td>
                  <td className="py-1 pr-3 tabular-nums">{r.orders}</td>
                  <td className="py-1 pr-3 tabular-nums">{share(r.orders)}</td>
                  <td className="py-1 pr-3 tabular-nums">{r.failed}</td>
                  <td className="py-1 tabular-nums">{r.orders ? formatTenge(r.avgTotal) : '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
