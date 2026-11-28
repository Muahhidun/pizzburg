'use client';

import { useCallback, useEffect, useState } from 'react';
import { api, authHeaders, formatTenge } from '@/lib/api';

/**
 * «Касса» → «Курьеры» (Дом, 28.11.2026): кто сегодня на смене и кто уже
 * отработал, сколько доставок, наличные — сдал или нет, расчёт смены.
 * Ниже — остальные курьеры и новые заявки. Кнопки делают то же, что
 * кнопки карточек в Telegram.
 */

type Courier = {
  id: string;
  name: string;
  phone: string | null;
  hasPhoto: boolean;
  onShift: boolean;
  state: string | null;
  startedAt: string | null;
  endedAt: string | null;
  deliveriesToday: number;
  earnedToday: number;
  cashOnHand: number;
  handover: { entryId: string; amount: number; createdAt: string } | null;
  settlement: {
    id: string;
    earned: number;
    cashHeld: number;
    courierPays: number;
    venuePays: number;
    deliveries: number;
  } | null;
  lastShiftAt: string | null;
};

type Roster = {
  debts: Courier[];
  onShift: Courier[];
  finished: Courier[];
  others: Courier[];
  applications: { id: string; name: string; phone: string | null; hasPhoto: boolean; createdAt: string }[];
  summary: {
    onShift: number;
    worked: number;
    deliveries: number;
    cashOnHand: number;
    open: { id: string; name: string; cashOnHand: number; waiting: boolean }[];
  };
};

const STATE: Record<string, string> = {
  WAITING: 'в очереди',
  ASSIGNED: 'назначен заказ',
  ON_DELIVERY: 'в пути',
  RETURNING: 'едет обратно',
  ON_PAUSE: 'пауза',
  AWAY: 'отошёл',
};

const hm = (iso: string | null) =>
  iso ? new Date(iso).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' }) : '';
const dm = (iso: string | null) =>
  iso ? new Date(iso).toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit' }) : '—';

export function CouriersTab() {
  const [data, setData] = useState<Roster | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('');

  const load = useCallback(async () => {
    try {
      setData(await api.get<Roster>('/admin/couriers/today'));
      setError('');
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, []);

  useEffect(() => {
    load();
    const t = setInterval(load, 15000);
    return () => clearInterval(t);
  }, [load]);

  const act = async (key: string, path: string, body?: unknown) => {
    setBusy(key);
    try {
      await api.post(path, body);
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy('');
    }
  };

  if (!data) return <p className="text-neutral-500">{error || 'Загрузка…'}</p>;
  const s = data.summary;

  return (
    <div className="space-y-5">
      {error && <p className="text-sm text-red-600">{error}</p>}

      {data.applications.length > 0 && (
        <section>
          <h2 className="mb-2 font-semibold">Новые заявки · {data.applications.length}</h2>
          <ul className="space-y-2">
            {data.applications.map((a) => (
              <li key={a.id} className="flex gap-3 rounded-2xl bg-white p-3 dark:bg-neutral-900">
                <Photo id={a.id} has={a.hasPhoto} size={72} />
                <div className="flex-1">
                  <div className="font-semibold">{a.name || 'Без имени'}</div>
                  <div className="text-sm text-neutral-500">{a.phone ?? '—'}</div>
                  <div className="text-xs text-neutral-400">заявка {dm(a.createdAt)} {hm(a.createdAt)}</div>
                  <p className="mt-1 text-xs text-neutral-500">
                    Принимайте, когда курьер приедет и покажет удостоверение: ФИО должно совпасть.
                  </p>
                  <div className="mt-2 flex gap-2">
                    <button
                      disabled={!!busy}
                      onClick={() => act(`a${a.id}`, `/admin/couriers/${a.id}/decision`, { approve: true })}
                      className="rounded-lg bg-emerald-600 px-3 py-1.5 text-sm font-medium text-white"
                    >
                      Принять
                    </button>
                    <button
                      disabled={!!busy}
                      onClick={() => {
                        if (confirm(`Отклонить заявку ${a.name}?`))
                          act(`r${a.id}`, `/admin/couriers/${a.id}/decision`, { approve: false });
                      }}
                      className="rounded-lg border border-black/10 px-3 py-1.5 text-sm dark:border-white/15"
                    >
                      Отклонить
                    </button>
                  </div>
                </div>
              </li>
            ))}
          </ul>
        </section>
      )}

      {/* Итог для конца смены */}
      <section className="rounded-2xl bg-white p-3 dark:bg-neutral-900">
        <div className="flex flex-wrap gap-x-4 gap-y-1 text-sm">
          <span>
            На смене: <b>{s.onShift}</b>
          </span>
          <span>
            Работали сегодня: <b>{s.worked}</b>
          </span>
          <span>
            Доставок: <b>{s.deliveries}</b>
          </span>
          <span>
            Наличных у курьеров: <b>{formatTenge(s.cashOnHand)}</b>
          </span>
        </div>
        {s.open.length === 0 ? (
          <p className="mt-2 text-sm text-emerald-700 dark:text-emerald-400">✓ Со всеми рассчитались</p>
        ) : (
          <p className="mt-2 text-sm text-amber-700 dark:text-amber-400">
            Не рассчитаны:{' '}
            {s.open
              .map((o) => `${o.name}${o.cashOnHand > 0 ? ` — ${formatTenge(o.cashOnHand)}` : ''}${o.waiting ? ' (ждёт вас)' : ''}`)
              .join(', ')}
          </p>
        )}
      </section>

      {data.debts.length > 0 && (
        <Group title={`⚠️ Не рассчитаны с прошлых смен · ${data.debts.length}`}>
          {data.debts.map((c) => (
            <CourierCard key={c.id} c={c} busy={busy} act={act} />
          ))}
        </Group>
      )}

      <Group title={`На смене · ${data.onShift.length}`} empty="Сейчас никого на смене">
        {data.onShift.map((c) => (
          <CourierCard key={c.id} c={c} busy={busy} act={act} />
        ))}
      </Group>

      {data.finished.length > 0 && (
        <Group title={`Отработали сегодня · ${data.finished.length}`}>
          {data.finished.map((c) => (
            <CourierCard key={c.id} c={c} busy={busy} act={act} />
          ))}
        </Group>
      )}

      {data.others.length > 0 && (
        <Group title={`Остальные курьеры · ${data.others.length}`}>
          {data.others.map((c) => (
            <li key={c.id} className="flex items-center gap-3 rounded-2xl bg-white p-3 dark:bg-neutral-900">
              <Photo id={c.id} has={c.hasPhoto} size={40} />
              <div className="flex-1">
                <div className="font-medium">{c.name}</div>
                <div className="text-xs text-neutral-500">
                  {c.phone ?? '—'} · последняя смена {dm(c.lastShiftAt)}
                </div>
              </div>
              {c.cashOnHand > 0 && (
                <span className="text-sm text-amber-700 dark:text-amber-400">на руках {formatTenge(c.cashOnHand)}</span>
              )}
            </li>
          ))}
        </Group>
      )}
    </div>
  );
}

function Group({ title, empty, children }: { title: string; empty?: string; children: React.ReactNode }) {
  const list = Array.isArray(children) ? children : [children];
  return (
    <section>
      <h2 className="mb-2 font-semibold">{title}</h2>
      {list.length === 0 && empty ? (
        <p className="rounded-2xl bg-white p-4 text-sm text-neutral-500 dark:bg-neutral-900">{empty}</p>
      ) : (
        <ul className="space-y-2">{children}</ul>
      )}
    </section>
  );
}

function CourierCard({
  c,
  busy,
  act,
}: {
  c: Courier;
  busy: string;
  act: (key: string, path: string, body?: unknown) => Promise<void>;
}) {
  const [other, setOther] = useState('');
  const h = c.handover;
  const st = c.settlement;
  return (
    <li className="rounded-2xl bg-white p-3 dark:bg-neutral-900">
      <div className="flex items-center gap-3">
        <Photo id={c.id} has={c.hasPhoto} size={44} />
        <div className="flex-1">
          <div className="font-semibold">{c.name}</div>
          <div className="text-xs text-neutral-500">
            {c.phone && (
              <a href={`tel:${c.phone}`} className="underline">
                {c.phone}
              </a>
            )}
            {' · '}
            {c.onShift
              ? `с ${hm(c.startedAt)}, ${STATE[c.state ?? ''] ?? 'на смене'}`
              : `${hm(c.startedAt)}–${hm(c.endedAt)}`}
          </div>
        </div>
        <div className="text-right text-sm">
          <div>
            <b>{c.deliveriesToday}</b> дост.
          </div>
          <div className={c.cashOnHand > 0 ? 'text-amber-700 dark:text-amber-400' : 'text-neutral-500'}>
            {c.cashOnHand > 0 ? `на руках ${formatTenge(c.cashOnHand)}` : 'наличных нет'}
          </div>
        </div>
      </div>

      {h && (
        <div className="mt-3 rounded-xl bg-amber-50 p-3 text-sm dark:bg-amber-950/40">
          <div>
            Сдаёт наличные: <b>{formatTenge(h.amount)}</b> <span className="text-neutral-500">({hm(h.createdAt)})</span>
          </div>
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <button
              disabled={!!busy}
              onClick={() => act(`h${h.entryId}`, `/admin/couriers/cash/${h.entryId}/handover`, { received: h.amount })}
              className="rounded-lg bg-emerald-600 px-3 py-1.5 font-medium text-white"
            >
              Принял {formatTenge(h.amount)}
            </button>
            <input
              value={other}
              onChange={(e) => setOther(e.target.value.replace(/\D/g, ''))}
              inputMode="numeric"
              placeholder="другая сумма"
              className="w-28 rounded-lg border border-black/10 bg-transparent px-2 py-1.5 dark:border-white/15"
            />
            {other && (
              <button
                disabled={!!busy}
                onClick={() => act(`h${h.entryId}`, `/admin/couriers/cash/${h.entryId}/handover`, { received: Number(other) })}
                className="rounded-lg border border-black/10 px-3 py-1.5 dark:border-white/15"
              >
                Принял {formatTenge(Number(other))}
              </button>
            )}
            <button
              disabled={!!busy}
              onClick={() => {
                if (confirm('Отметить, что наличные не получены?'))
                  act(`h${h.entryId}`, `/admin/couriers/cash/${h.entryId}/handover`, { received: null });
              }}
              className="text-neutral-500 underline"
            >
              Не получил
            </button>
          </div>
        </div>
      )}

      {!h && c.cashOnHand > 0 && (
        <div className="mt-3 rounded-xl bg-amber-50 p-3 text-sm dark:bg-amber-950/40">
          <div>
            На руках: <b>{formatTenge(c.cashOnHand)}</b> — заберите и отметьте
          </div>
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <button
              disabled={!!busy}
              onClick={() => act(`c${c.id}`, `/admin/couriers/${c.id}/cash/accept`, { amount: c.cashOnHand })}
              className="rounded-lg bg-emerald-600 px-3 py-1.5 font-medium text-white"
            >
              Принял {formatTenge(c.cashOnHand)}
            </button>
            <input
              value={other}
              onChange={(e) => setOther(e.target.value.replace(/\D/g, ''))}
              inputMode="numeric"
              placeholder="другая сумма"
              className="w-28 rounded-lg border border-black/10 bg-transparent px-2 py-1.5 dark:border-white/15"
            />
            {other && Number(other) > 0 && (
              <button
                disabled={!!busy}
                onClick={() => act(`c${c.id}`, `/admin/couriers/${c.id}/cash/accept`, { amount: Number(other) })}
                className="rounded-lg border border-black/10 px-3 py-1.5 dark:border-white/15"
              >
                Принял {formatTenge(Number(other))}
              </button>
            )}
          </div>
        </div>
      )}

      {st && (
        <div className="mt-3 rounded-xl bg-sky-50 p-3 text-sm dark:bg-sky-950/40">
          <div className="font-medium">Расчёт за смену · {st.deliveries} доставок</div>
          <div className="mt-1 text-neutral-600 dark:text-neutral-300">
            Заработал {formatTenge(st.earned)}, наличных у него {formatTenge(st.cashHeld)}.{' '}
            {st.courierPays > 0 ? (
              <b>Курьер отдаёт кассе {formatTenge(st.courierPays)}</b>
            ) : st.venuePays > 0 ? (
              <b>Касса платит курьеру {formatTenge(st.venuePays)}</b>
            ) : (
              <b>Ничего не должны друг другу</b>
            )}
          </div>
          <div className="mt-2 flex gap-2">
            <button
              disabled={!!busy}
              onClick={() => act(`s${st.id}`, `/admin/couriers/settlements/${st.id}/confirm`)}
              className="rounded-lg bg-emerald-600 px-3 py-1.5 font-medium text-white"
            >
              Рассчитались
            </button>
            <button
              disabled={!!busy}
              onClick={() => {
                if (confirm('Расчёт не сошёлся? Передадим руководству.'))
                  act(`s${st.id}`, `/admin/couriers/settlements/${st.id}/dispute`);
              }}
              className="rounded-lg border border-black/10 px-3 py-1.5 dark:border-white/15"
            >
              Не сошлось
            </button>
          </div>
        </div>
      )}
    </li>
  );
}

/** Фото курьера: грузим с заголовками входа, как обычный запрос */
function Photo({ id, has, size }: { id: string; has: boolean; size: number }) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!has) return;
    let alive = true;
    let made: string | null = null;
    fetch(`${api.raw}/admin/couriers/${encodeURIComponent(id)}/photo`, { headers: authHeaders() })
      .then((r) => (r.ok ? r.blob() : null))
      .then((b) => {
        if (b && alive) {
          made = URL.createObjectURL(b);
          setUrl(made);
        }
      })
      .catch(() => undefined);
    return () => {
      alive = false;
      if (made) URL.revokeObjectURL(made);
    };
  }, [id, has]);
  return (
    <div
      className="shrink-0 overflow-hidden rounded-xl bg-black/5 dark:bg-white/10"
      style={{ width: size, height: size }}
    >
      {url && <img src={url} alt="" className="h-full w-full object-cover" />}
    </div>
  );
}
