'use client';

import { createContext, useCallback, useContext, useEffect, useState } from 'react';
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
  /** Ставки за доставки были разные (особая зона) — из чего сумма */
  breakdownToday?: string | null;
  cashOnHand: number;
  /** Оплаты картой: не сданы и ждут сверки (Дом, 13.12.2026) */
  card: {
    orders: { taskId: string; number: string; amount: number }[];
    amount: number;
    pending: { id: string; amount: number; orders: { taskId: string; number: string; amount: number }[]; createdAt: string } | null;
  };
  handover: { entryId: string; amount: number; createdAt: string } | null;
  settlement: {
    id: string;
    earned: number;
    cashHeld: number;
    courierPays: number;
    venuePays: number;
    deliveries: number;
    breakdown?: string | null;
  } | null;
  lastShiftAt: string | null;
  isCore: boolean;
  /** Дни недели { mon: [10, 22] } или смены по кругу { cycle: {...} } */
  weeklyTemplate: Template | null;
  /** Пауза: не зовём до этого времени */
  pausedUntil: string | null;
  activityAnswer: string | null;
};

type Roster = {
  debts: Courier[];
  onShift: Courier[];
  finished: Courier[];
  others: Courier[];
  applications: { id: string; name: string; phone: string | null; hasPhoto: boolean; createdAt: string }[];
  /** Отклонённые за 30 дней: можно принять, если отклонили по ошибке */
  rejected?: {
    id: string;
    name: string;
    phone: string | null;
    hasPhoto: boolean;
    rejectedAt: string | null;
    rejectedBy: string | null;
  }[];
  summary: {
    onShift: number;
    worked: number;
    deliveries: number;
    cashOnHand: number;
    open: { id: string; name: string; cashOnHand: number; card?: number; waiting: boolean }[];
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

/** Гарантия за смену (Дом, 16.12.2026): выключена по умолчанию */
export type GuaranteeCfg = { mode: 'OFF' | 'CORE' | 'ALL'; rate: number; maxMissed: number; couriers: string[] };
const GuaranteeCtx = createContext<{ cfg: GuaranteeCfg | null; reload: () => void }>({ cfg: null, reload: () => {} });

/**
 * Кнопки владельца в карточках (пауза, архив, основной, гарантия) — только в
 * «Курьеры → Сейчас». В «Кассе» владелец видит то же, что кассир (Дом,
 * 20.12.2026: выключатели владельца в экране кассира не находились).
 */
const OwnerToolsCtx = createContext(false);

export function CouriersTab({ ownerTools = false }: { ownerTools?: boolean }) {
  const [data, setData] = useState<Roster | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('');
  const isOwner = useOwnerRole() && ownerTools;
  const [guarantee, setGuarantee] = useState<GuaranteeCfg | null>(null);
  const loadGuarantee = useCallback(() => {
    api.get<GuaranteeCfg>('/admin/couriers/guarantee').then(setGuarantee).catch(() => {});
  }, []);
  useEffect(() => {
    if (isOwner) loadGuarantee();
  }, [isOwner, loadGuarantee]);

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
    <OwnerToolsCtx.Provider value={ownerTools}>
    <GuaranteeCtx.Provider value={{ cfg: guarantee, reload: loadGuarantee }}>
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

        {!!data.rejected?.length && (
          <details>
            <summary className="mb-2 cursor-pointer font-semibold">Отклонённые заявки · {data.rejected.length}</summary>
            <ul className="space-y-2">
              {data.rejected.map((a) => (
                <li key={a.id} className="flex items-center gap-3 rounded-2xl bg-white p-3 dark:bg-neutral-900">
                  <Photo id={a.id} has={a.hasPhoto} size={48} />
                  <div className="flex-1">
                    <div className="font-medium">{a.name || 'Без имени'}</div>
                    <div className="text-xs text-neutral-500">
                      {a.phone ?? '—'} · отклонили {dm(a.rejectedAt)} {hm(a.rejectedAt)}
                      {a.rejectedBy && ` · ${a.rejectedBy}`}
                    </div>
                  </div>
                  <button
                    disabled={!!busy}
                    onClick={() => {
                      if (confirm(`Принять ${a.name}? Сверьте удостоверение: ФИО должно совпасть.`))
                        act(`u${a.id}`, `/admin/couriers/${a.id}/unreject`);
                    }}
                    className="rounded-lg bg-emerald-600 px-3 py-1.5 text-sm font-medium text-white"
                  >
                    Принять
                  </button>
                </li>
              ))}
            </ul>
          </details>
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
                .map(
                  (o) =>
                    `${o.name}${o.cashOnHand > 0 ? ` — ${formatTenge(o.cashOnHand)}` : ''}` +
                    `${o.card ? ` · картой ${formatTenge(o.card)}` : ''}${o.waiting ? ' (ждёт вас)' : ''}`,
                )
                .join(', ')}
            </p>
          )}
        </section>

        {data.debts.length > 0 && (
          <Group title={`⚠️ Не рассчитаны с прошлых смен · ${data.debts.length}`}>
            {data.debts.map((c) => (
              <CourierCard key={c.id} c={c} busy={busy} act={act} reload={load} />
            ))}
          </Group>
        )}

        <Group title={`На смене · ${data.onShift.length}`} empty="Сейчас никого на смене">
          {data.onShift.map((c) => (
            <CourierCard key={c.id} c={c} busy={busy} act={act} reload={load} />
          ))}
        </Group>

        {data.finished.length > 0 && (
          <Group title={`Отработали сегодня · ${data.finished.length}`}>
            {data.finished.map((c) => (
              <CourierCard key={c.id} c={c} busy={busy} act={act} reload={load} />
            ))}
          </Group>
        )}

        {data.others.length > 0 && (
          <Group title={`Остальные курьеры · ${data.others.length}`}>
            {data.others.map((c) => (
              <li key={c.id} className="flex items-center gap-3 rounded-2xl bg-white p-3 dark:bg-neutral-900">
                <Photo id={c.id} has={c.hasPhoto} size={40} />
                <div className="flex-1">
                  <div className="font-medium">
                    {c.isCore && '⭐ '}
                    {c.name}
                  </div>
                  <div className="text-xs text-neutral-500">
                    {c.phone ?? '—'} · последняя смена {dm(c.lastShiftAt)}
                  </div>
                  <CoreRow c={c} onSaved={load} />
                  <OwnerTools c={c} onDone={load} />
                </div>
                {c.cashOnHand > 0 && (
                  <span className="text-sm text-amber-700 dark:text-amber-400">на руках {formatTenge(c.cashOnHand)}</span>
                )}
              </li>
            ))}
          </Group>
        )}

        <ArchiveSection onChanged={load} />
      </div>
    </GuaranteeCtx.Provider>
    </OwnerToolsCtx.Provider>
  );
}

const GUARANTEE_MODES: { mode: GuaranteeCfg['mode']; label: string }[] = [
  { mode: 'OFF', label: 'Выключена' },
  { mode: 'CORE', label: 'Основным' },
  { mode: 'ALL', label: 'Всем' },
];

/**
 * Гарантия за смену: кому включена и ставка. Отдельным курьерам —
 * кнопкой в карточке курьера
 */
export function GuaranteePanel({ cfg, onSaved }: { cfg: GuaranteeCfg; onSaved: (c: GuaranteeCfg) => void }) {
  const [rate, setRate] = useState(String(cfg.rate));
  const [busy, setBusy] = useState(false);
  useEffect(() => setRate(String(cfg.rate)), [cfg.rate]);
  const save = async (body: Partial<GuaranteeCfg>) => {
    setBusy(true);
    try {
      onSaved(await api.post<GuaranteeCfg>('/admin/couriers/guarantee', body));
    } catch (e) {
      alert(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  const rateNum = Number(rate);
  return (
    <section className="rounded-2xl bg-white p-3 text-sm dark:bg-neutral-900">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-semibold">💰 Гарантия за смену</span>
        {GUARANTEE_MODES.map((m) => (
          <button
            key={m.mode}
            disabled={busy}
            onClick={() => cfg.mode !== m.mode && save({ mode: m.mode })}
            className={`rounded-lg px-2.5 py-1 ${
              cfg.mode === m.mode ? 'bg-emerald-600 text-white' : 'border border-black/10 dark:border-white/15'
            }`}
          >
            {m.label}
          </button>
        ))}
        <span className="ml-1">ставка</span>
        <input
          inputMode="numeric"
          value={rate}
          onChange={(e) => setRate(e.target.value.replace(/\D/g, ''))}
          className="w-20 rounded border px-1 py-0.5 dark:bg-neutral-800"
        />
        <span>₸/ч</span>
        {rateNum !== cfg.rate && rate !== '' && (
          <button disabled={busy} className="underline" onClick={() => save({ rate: rateNum })}>
            Сохранить
          </button>
        )}
      </div>
      <p className="mt-1 text-xs text-neutral-500">
        За часы графика в очереди — не меньше {formatTenge(cfg.rate)} за час, за весь день: платим большее из гарантии и
        доставок. Приехал раньше графика сам — до начала графика не считается; откликнулся на вызов — с приезда. Время вне
        очереди не считается; не забрал заказ больше {cfg.maxMissed} раз за день — гарантии нет. Доплата добавляется к
        расчёту в конце смены.
        {cfg.couriers.length > 0 && ` Отдельно включена курьерам: ${cfg.couriers.length}.`}
      </p>
    </section>
  );
}

/** Строка в карточке курьера: гарантия ему включена или нет */
function GuaranteeRow({ c }: { c: { id: string; isCore?: boolean } }) {
  const { cfg, reload } = useContext(GuaranteeCtx);
  const [busy, setBusy] = useState(false);
  if (!cfg) return null;
  const own = cfg.couriers.includes(c.id);
  const byMode = cfg.mode === 'ALL' || (cfg.mode === 'CORE' && !!c.isCore);
  const toggle = async () => {
    setBusy(true);
    try {
      await api.post(`/admin/couriers/${c.id}/guarantee`, { on: !own });
      reload();
    } catch (e) {
      alert(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="mt-1 text-xs">
      {own ? (
        <span className="text-emerald-700 dark:text-emerald-400">
          💰 Гарантия включена отдельно ·{' '}
          <button disabled={busy} className="underline" onClick={toggle}>
            выключить
          </button>
        </span>
      ) : byMode ? (
        <span className="text-emerald-700 dark:text-emerald-400">
          💰 Гарантия · {cfg.mode === 'ALL' ? 'включена всем' : 'включена основным'}
        </span>
      ) : (
        <button disabled={busy} className="text-emerald-700 underline dark:text-emerald-400" onClick={toggle}>
          💰 Включить гарантию
        </button>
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
  reload,
}: {
  c: Courier;
  busy: string;
  act: (key: string, path: string, body?: unknown) => Promise<void>;
  reload: () => void;
}) {
  const [other, setOther] = useState('');
  const h = c.handover;
  const st = c.settlement;
  return (
    <li className="rounded-2xl bg-white p-3 dark:bg-neutral-900">
      <div className="flex items-center gap-3">
        <Photo id={c.id} has={c.hasPhoto} size={44} />
        <div className="flex-1">
          <div className="font-semibold">
            {c.isCore && '⭐ '}
            {c.name}
          </div>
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
            {c.earnedToday > 0 && <> · {formatTenge(c.earnedToday)}</>}
          </div>
          {c.breakdownToday && (
            <div className="max-w-56 text-xs font-medium text-orange-700 dark:text-orange-400">{c.breakdownToday}</div>
          )}
          <div className={c.cashOnHand > 0 ? 'text-amber-700 dark:text-amber-400' : 'text-neutral-500'}>
            {c.cashOnHand > 0 ? `на руках ${formatTenge(c.cashOnHand)}` : 'наличных нет'}
          </div>
          {(c.card.amount > 0 || c.card.pending) && (
            <div className="text-sky-700 dark:text-sky-400">
              картой {formatTenge(c.card.amount + (c.card.pending?.amount ?? 0))}
            </div>
          )}
        </div>
      </div>

      <CoreRow c={c} onSaved={reload} />
      <OwnerTools c={c} onDone={reload} />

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

      <CardBlock c={c} busy={busy} act={act} />

      {st && (
        <div className="mt-3 rounded-xl bg-sky-50 p-3 text-sm dark:bg-sky-950/40">
          <div className="font-medium">Расчёт за смену · {st.deliveries} доставок</div>
          {st.breakdown && (
            <div className="mt-2 rounded-lg bg-orange-100 px-3 py-2 text-orange-900 dark:bg-orange-950 dark:text-orange-200">
              <b>Ставки разные, не умножайте на одну:</b> {st.breakdown}
            </div>
          )}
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

const DAYS: { key: string; label: string }[] = [
  { key: 'mon', label: 'Пн' },
  { key: 'tue', label: 'Вт' },
  { key: 'wed', label: 'Ср' },
  { key: 'thu', label: 'Чт' },
  { key: 'fri', label: 'Пт' },
  { key: 'sat', label: 'Сб' },
  { key: 'sun', label: 'Вс' },
];
const HOURS = Array.from({ length: 13 }, (_, i) => 10 + i); // 10..22

type Cycle = { from: string; on: number; off: number; start: number; end: number };
type Template = Record<string, [number, number]> & { cycle?: Cycle };

const WD_SHORT = ['вс', 'пн', 'вт', 'ср', 'чт', 'пт', 'сб'];
const ymdLocal = (d: Date) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const dmLabel = (ymd: string) => {
  const d = new Date(`${ymd}T00:00:00Z`);
  return `${WD_SHORT[d.getUTCDay()]} ${ymd.slice(8, 10)}.${ymd.slice(5, 7)}`;
};

/** Ближайшие рабочие дни по кругу, начиная с сегодня */
function nextCycleDays(c: Cycle, count = 4): string[] {
  const out: string[] = [];
  const period = c.on + c.off;
  const from = Date.parse(`${c.from}T00:00:00Z`);
  const today = Date.parse(`${ymdLocal(new Date())}T00:00:00Z`);
  for (let i = 0; i < 60 && out.length < count; i++) {
    const t = today + i * 86_400_000;
    const k = ((Math.round((t - from) / 86_400_000) % period) + period) % period;
    if (k < c.on) out.push(new Date(t).toISOString().slice(0, 10));
  }
  return out;
}

/**
 * «Основной» курьер и его обычная неделя (Дом, 29.11.2026): неделя сама
 * ставится в график на 7 дней вперёд, его место никто не займёт.
 */
/**
 * «Основной» меняет только владелец (Дом, 13.12.2026). Кассир нажимала
 * «Сделать основным», чтобы поставить курьера на день, а получалась
 * постоянная неделя 10–22: к 13.12 «основных» стало 17, и в воскресенье
 * с утра вышли пятеро вместо двух. Роль спрашиваем один раз на страницу.
 */
let ownerCheck: Promise<boolean> | null = null;
/** Кнопки владельца в карточке: владелец и открыт «Курьеры → Сейчас» */
function useIsOwner() {
  const tools = useContext(OwnerToolsCtx);
  return useOwnerRole() && tools;
}

function useOwnerRole() {
  const [owner, setOwner] = useState(false);
  useEffect(() => {
    ownerCheck ??= api
      .get<{ role: string }>('/admin/auth/me')
      .then((me) => me.role === 'OWNER')
      .catch(() => false);
    let alive = true;
    ownerCheck.then((v) => alive && setOwner(v));
    return () => {
      alive = false;
    };
  }, []);
  return owner;
}

export function CoreRow({
  c,
  onSaved,
}: {
  c: { id: string; isCore: boolean; weeklyTemplate: Template | null };
  onSaved: () => void;
}) {
  const [edit, setEdit] = useState(false);
  const [week, setWeek] = useState<Record<string, [number, number] | null>>({});
  // Смены по кругу (Дом, 07.12.2026): «2 через 2» сдвигается каждую неделю
  const [mode, setMode] = useState<'week' | 'cycle'>('week');
  const [cycle, setCycle] = useState<Cycle>({ from: ymdLocal(new Date()), on: 2, off: 2, start: 10, end: 22 });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const isOwner = useIsOwner();
  const saved = c.weeklyTemplate?.cycle;
  const summary = saved
    ? `${saved.on}/${saved.off}, ${saved.start}–${saved.end} · ближайшие: ${nextCycleDays(saved, 2).map(dmLabel).join(', ')}`
    : c.weeklyTemplate
      ? DAYS.filter((d) => c.weeklyTemplate![d.key])
          .map((d) => `${d.label} ${c.weeklyTemplate![d.key][0]}–${c.weeklyTemplate![d.key][1]}`)
          .join(', ')
      : '';

  const open = () => {
    setWeek(Object.fromEntries(DAYS.map((d) => [d.key, (saved ? null : c.weeklyTemplate?.[d.key]) ?? null])));
    setMode(saved ? 'cycle' : 'week');
    if (saved) setCycle(saved);
    setEdit(true);
  };
  const save = async (isCore: boolean) => {
    setBusy(true);
    setError('');
    try {
      const template =
        mode === 'cycle'
          ? { cycle }
          : (Object.fromEntries(Object.entries(week).filter(([, v]) => v)) as Record<string, [number, number]>);
      await api.post(`/admin/schedule/couriers/${c.id}/core`, { isCore, template });
      setEdit(false);
      onSaved();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  if (!isOwner) {
    return c.isCore ? (
      <div className="mt-1 text-xs text-neutral-500">⭐ Основной{summary ? ` · ${summary}` : ''}</div>
    ) : null;
  }
  if (!edit) {
    return (
      <button onClick={open} className="mt-1 text-left text-xs text-neutral-500 underline-offset-2 hover:underline">
        {c.isCore ? `⭐ Основной${summary ? ` · ${summary}` : ''}` : '☆ Сделать основным'}
      </button>
    );
  }
  return (
    <div className="mt-2 rounded-xl bg-black/[.03] p-3 text-sm dark:bg-white/5">
      <div className="font-medium">⭐ Обычный график</div>
      <p className="text-xs text-neutral-500">
        Сам ставится в график на неделю вперёд. Накануне курьер всё равно подтверждает выход.
      </p>
      <div className="mt-2 flex gap-1">
        {(
          [
            ['week', 'По дням недели'],
            ['cycle', 'Смены по кругу (2/2)'],
          ] as const
        ).map(([m, label]) => (
          <button
            key={m}
            onClick={() => setMode(m)}
            className={`rounded-lg px-2 py-1 text-xs ${mode === m ? 'bg-black text-white dark:bg-white dark:text-black' : 'border border-black/10 dark:border-white/15'}`}
          >
            {label}
          </button>
        ))}
      </div>
      {mode === 'cycle' ? (
        <div className="mt-2 space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <select
              value={cycle.on}
              onChange={(e) => setCycle({ ...cycle, on: Number(e.target.value) })}
              className="rounded border bg-transparent px-1 py-0.5"
            >
              {[1, 2, 3, 4, 5, 6].map((n) => (
                <option key={n} value={n}>
                  {n}
                </option>
              ))}
            </select>
            рабочих через
            <select
              value={cycle.off}
              onChange={(e) => setCycle({ ...cycle, off: Number(e.target.value) })}
              className="rounded border bg-transparent px-1 py-0.5"
            >
              {[1, 2, 3, 4, 5, 6].map((n) => (
                <option key={n} value={n}>
                  {n}
                </option>
              ))}
            </select>
            выходных
          </div>
          <div className="flex flex-wrap items-center gap-2">
            первый рабочий день
            <input
              type="date"
              value={cycle.from}
              onChange={(e) => e.target.value && setCycle({ ...cycle, from: e.target.value })}
              className="rounded border bg-transparent px-1 py-0.5"
            />
          </div>
          <div className="flex items-center gap-2">
            часы
            <select
              value={cycle.start}
              onChange={(e) => setCycle({ ...cycle, start: Number(e.target.value) })}
              className="rounded border bg-transparent px-1 py-0.5"
            >
              {HOURS.slice(0, -1).map((h) => (
                <option key={h} value={h}>
                  {h}:00
                </option>
              ))}
            </select>
            –
            <select
              value={cycle.end}
              onChange={(e) => setCycle({ ...cycle, end: Number(e.target.value) })}
              className="rounded border bg-transparent px-1 py-0.5"
            >
              {HOURS.slice(1).map((h) => (
                <option key={h} value={h}>
                  {h}:00
                </option>
              ))}
            </select>
          </div>
          <p className="text-xs text-neutral-500">Ближайшие смены: {nextCycleDays(cycle, 6).map(dmLabel).join(', ')}</p>
        </div>
      ) : (
      <div className="mt-2 space-y-1">
        {DAYS.map((d) => {
          const v = week[d.key];
          return (
            <div key={d.key} className="flex items-center gap-2">
              <label className="flex w-14 items-center gap-1">
                <input
                  type="checkbox"
                  checked={!!v}
                  onChange={(e) => setWeek({ ...week, [d.key]: e.target.checked ? [10, 22] : null })}
                />
                {d.label}
              </label>
              {v ? (
                <>
                  <select
                    value={v[0]}
                    onChange={(e) => setWeek({ ...week, [d.key]: [Number(e.target.value), v[1]] })}
                    className="rounded border bg-transparent px-1 py-0.5"
                  >
                    {HOURS.slice(0, -1).map((h) => (
                      <option key={h} value={h}>
                        {h}:00
                      </option>
                    ))}
                  </select>
                  –
                  <select
                    value={v[1]}
                    onChange={(e) => setWeek({ ...week, [d.key]: [v[0], Number(e.target.value)] })}
                    className="rounded border bg-transparent px-1 py-0.5"
                  >
                    {HOURS.slice(1).map((h) => (
                      <option key={h} value={h}>
                        {h}:00
                      </option>
                    ))}
                  </select>
                </>
              ) : (
                <span className="text-neutral-400">выходной</span>
              )}
            </div>
          );
        })}
      </div>
      )}
      {error && <p className="mt-1 text-xs text-red-600">{error}</p>}
      <div className="mt-2 flex flex-wrap gap-2">
        <button disabled={busy} onClick={() => save(true)} className="rounded-lg bg-emerald-600 px-3 py-1.5 font-medium text-white">
          Сохранить, основной
        </button>
        {c.isCore && (
          <button disabled={busy} onClick={() => save(false)} className="rounded-lg border border-black/10 px-3 py-1.5 dark:border-white/15">
            Убрать из основных
          </button>
        )}
        <button onClick={() => setEdit(false)} className="px-2 py-1.5 text-neutral-500">
          Отмена
        </button>
      </div>
    </div>
  );
}

/**
 * Оплаты картой — как наличные (Дом, 13.12.2026): кассир сверяет с
 * терминалом и чеками и отмечает здесь, вместо тетради.
 */
function CardBlock({
  c,
  busy,
  act,
}: {
  c: Courier;
  busy: string;
  act: (key: string, path: string, body?: unknown) => Promise<void>;
}) {
  const p = c.card.pending;
  const orders = p ? p.orders : c.card.orders;
  if (orders.length === 0) return null;
  const sum = p ? p.amount : c.card.amount;
  return (
    <div className="mt-3 rounded-xl bg-sky-50 p-3 text-sm dark:bg-sky-950/40">
      <div>
        {p ? 'Сдаёт оплаты картой' : 'Оплаты картой — не сверены'}: <b>{formatTenge(sum)}</b>
        {p && <span className="text-neutral-500"> ({hm(p.createdAt)})</span>}
      </div>
      <div className="mt-1 text-neutral-600 dark:text-neutral-300">
        {orders.map((o) => `№${o.number} — ${formatTenge(o.amount)}`).join(' · ')}
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <button
          disabled={!!busy}
          onClick={() =>
            p
              ? act(`k${p.id}`, `/admin/couriers/card/${p.id}/handover`, { approve: true })
              : act(`k${c.id}`, `/admin/couriers/${c.id}/card/accept`)
          }
          className="rounded-lg bg-emerald-600 px-3 py-1.5 font-medium text-white"
        >
          Всё сходится {formatTenge(sum)}
        </button>
        {p && (
          <button
            disabled={!!busy}
            onClick={() => {
              if (confirm('Не сходится? В чат кассы придёт карточка по каждому заказу — отметите, какого нет.'))
                act(`k${p.id}`, `/admin/couriers/card/${p.id}/handover`, { approve: false });
            }}
            className="text-neutral-500 underline"
          >
            Не сходится
          </button>
        )}
      </div>
    </div>
  );
}

/** Последний день паузы: pausedUntil — начало дня возвращения */
const pauseLastDay = (iso: string) => dm(new Date(new Date(iso).getTime() - 86_400_000).toISOString());

/**
 * Пауза, минус по наличным и «В архив» (Дом, 13.12.2026). Пауза видна
 * всем, кнопки — только владельцу. Архив: курьер пропадает из списков и
 * вызовов, войти не может; доставки и расчёты в отчётах остаются, вернуть
 * можно из «Архива» внизу. С открытой сменой или долгом сервер не даст.
 */
function OwnerTools({
  c,
  onDone,
}: {
  c: { id: string; name: string; pausedUntil?: string | null; cashOnHand?: number; isCore?: boolean };
  onDone: () => void;
}) {
  const isOwner = useIsOwner();
  const [busy, setBusy] = useState(false);
  const [pausing, setPausing] = useState(false);
  const [until, setUntil] = useState(() => ymdLocal(new Date(Date.now() + 14 * 86_400_000)));
  const run = async (path: string, body?: unknown) => {
    setBusy(true);
    try {
      await api.post(path, body);
      setPausing(false);
      onDone();
    } catch (e) {
      alert(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  const paused = c.pausedUntil ? (
    <div className="mt-1 text-xs text-sky-700 dark:text-sky-400">⏸ Пауза по {pauseLastDay(c.pausedUntil)} включительно — не зовём</div>
  ) : null;
  if (!isOwner) return paused;
  const negative = (c.cashOnHand ?? 0) < 0;
  return (
    <div className="mt-1 text-xs">
      {paused}
      <GuaranteeRow c={c} />
      {negative && (
        <div className="mt-1 text-red-600 dark:text-red-400">
          Счёт наличных в минусе: {formatTenge(-(c.cashOnHand ?? 0))} — сдал больше, чем числилось.{' '}
          <button
            disabled={busy}
            className="underline"
            onClick={() => {
              if (confirm(`Обнулить минус ${formatTenge(-(c.cashOnHand ?? 0))} у ${c.name}? Делайте, если курьеру ничего не должны.`))
                run(`/admin/couriers/${c.id}/cash/zero`);
            }}
          >
            Обнулить
          </button>
        </div>
      )}
      {pausing ? (
        <div className="mt-1 flex flex-wrap items-center gap-2">
          <span>Пауза по</span>
          <input
            type="date"
            value={until}
            min={ymdLocal(new Date())}
            onChange={(e) => setUntil(e.target.value)}
            className="rounded border px-1 py-0.5 dark:bg-neutral-800"
          />
          <button disabled={busy || !until} className="underline" onClick={() => run(`/admin/couriers/${c.id}/pause`, { until })}>
            Поставить
          </button>
          <button className="text-neutral-500 underline" onClick={() => setPausing(false)}>
            Отмена
          </button>
        </div>
      ) : (
        <div className="mt-1 flex flex-wrap gap-3">
          {c.pausedUntil ? (
            <button
              disabled={busy}
              className="text-sky-700 underline dark:text-sky-400"
              onClick={() => run(`/admin/couriers/${c.id}/pause`, { until: null })}
            >
              Снять паузу
            </button>
          ) : (
            <button disabled={busy} className="text-sky-700 underline dark:text-sky-400" onClick={() => setPausing(true)}>
              Пауза
            </button>
          )}
          <button
            disabled={busy}
            className="text-red-600 underline dark:text-red-400"
            onClick={() => {
              if (
                confirm(
                  `Убрать ${c.name} в архив? Пропадёт из списка и вызовов и не сможет войти. Доставки и расчёты останутся, вернуть можно из «Архива» внизу.`,
                )
              )
                run(`/admin/couriers/${c.id}/remove`);
            }}
          >
            В архив
          </button>
        </div>
      )}
    </div>
  );
}

type Archived = {
  id: string;
  name: string;
  isCore: boolean;
  archivedAt: string | null;
  lastShiftAt: string | null;
  deliveries: number;
  answer: string | null;
};

const ANSWER: Record<string, string> = {
  NO: 'сам сказал, что не работает',
  SILENT: 'не ответил боту',
  BLOCKED: 'заблокировал бота',
};

/** Архив курьеров (Дом, 13.12.2026): откуда можно вернуть */
function ArchiveSection({ onChanged }: { onChanged: () => void }) {
  const isOwner = useIsOwner();
  const [open, setOpen] = useState(false);
  const [list, setList] = useState<Archived[] | null>(null);
  const [busy, setBusy] = useState('');
  const load = useCallback(async () => {
    try {
      setList(await api.get<Archived[]>('/admin/couriers/archive'));
    } catch {
      setList([]);
    }
  }, []);
  useEffect(() => {
    if (isOwner) load();
  }, [isOwner, load]);
  if (!isOwner || !list) return null;
  const restore = async (a: Archived) => {
    if (!confirm(`Вернуть ${a.name} из архива? Снова сможет войти и получать вызовы${a.isCore ? ', обычная неделя встанет в график' : ''}.`)) return;
    setBusy(a.id);
    try {
      await api.post(`/admin/couriers/${a.id}/restore`);
      await load();
      onChanged();
    } catch (e) {
      alert(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy('');
    }
  };
  return (
    <section>
      <button className="mb-2 font-semibold underline" onClick={() => setOpen(!open)}>
        Архив · {list.length} {open ? '▲' : '▼'}
      </button>
      {open &&
        (list.length === 0 ? (
          <p className="rounded-2xl bg-white p-4 text-sm text-neutral-500 dark:bg-neutral-900">Пусто</p>
        ) : (
          <ul className="space-y-2">
            {list.map((a) => (
              <li key={a.id} className="flex items-center gap-3 rounded-2xl bg-white p-3 dark:bg-neutral-900">
                <div className="flex-1">
                  <div className="font-medium">
                    {a.isCore && '⭐ '}
                    {a.name}
                  </div>
                  <div className="text-xs text-neutral-500">
                    в архиве с {dm(a.archivedAt)} · последняя смена {dm(a.lastShiftAt)} · {a.deliveries} дост.
                    {a.answer && ANSWER[a.answer] ? ` · ${ANSWER[a.answer]}` : ''}
                  </div>
                </div>
                <button disabled={busy === a.id} className="btn-secondary px-3 py-1 text-sm" onClick={() => restore(a)}>
                  Вернуть
                </button>
              </li>
            ))}
          </ul>
        ))}
    </section>
  );
}
