'use client';

import { useCallback, useEffect, useState } from 'react';
import { CashbackRules } from './cashback-rules';
import {
  api,
  formatTenge,
  LoyaltyLevel,
  LoyaltyLevelsResponse,
  Settings,
} from '@/lib/api';

type Draft = { name: string; cashbackPct: string; minSpent: string };

const toDraft = (l: LoyaltyLevel): Draft => ({
  name: l.name,
  cashbackPct: String(l.cashbackPct),
  minSpent: String(l.minSpent),
});

/**
 * Уровни кэшбэка.
 *
 * Порог — оборот выполненных заказов за всё время; уровень никогда не
 * понижается. Первая ступень обязана начинаться с 0 ₸, иначе новый клиент
 * останется без уровня, а ступени не могут идти вниз по проценту: «трачу
 * больше — получаю меньше» читается как обман.
 *
 * Номера ступеней здесь не редактируются: сервер проставляет их заново по
 * возрастанию порога, потому что `loyaltyLevel` у клиента — это номер в
 * лестнице.
 */
export default function LoyaltyPage() {
  const [data, setData] = useState<LoyaltyLevelsResponse | null>(null);
  const [rows, setRows] = useState<Draft[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);

  const load = useCallback(async () => {
    const res = await api.get<LoyaltyLevelsResponse>(
      '/admin/settings/loyalty-levels',
    );
    setData(res);
    setRows(res.levels.map(toDraft));
  }, []);

  useEffect(() => {
    load().catch((e) => setError(e instanceof Error ? e.message : String(e)));
  }, [load]);

  function patch(i: number, field: keyof Draft, value: string) {
    setSaved(false);
    setRows((prev) =>
      prev.map((r, j) => (i === j ? { ...r, [field]: value } : r)),
    );
  }

  function addRow() {
    setSaved(false);
    const last = rows[rows.length - 1];
    setRows([
      ...rows,
      {
        name: '',
        // Предзаполняем следующим разумным шагом, а не нулями: пустая форма
        // заставляет владельца заново придумывать всю лестницу.
        cashbackPct: last ? String(Number(last.cashbackPct) + 1) : '3',
        minSpent: last ? String(Number(last.minSpent) + 50_000) : '0',
      },
    ]);
  }

  function removeRow(i: number) {
    setSaved(false);
    setRows(rows.filter((_, j) => j !== i));
  }

  async function save() {
    setBusy(true);
    setError('');
    setSaved(false);
    try {
      await api.put('/admin/settings/loyalty-levels', {
        levels: rows.map((r) => ({
          name: r.name.trim(),
          cashbackPct: Number(r.cashbackPct),
          minSpent: Number(r.minSpent),
        })),
      });
      await load();
      setSaved(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  const resetToDefaults = () => {
    if (!data) return;
    setSaved(false);
    setRows(data.defaults.map(toDraft));
  };

  const input =
    'w-full rounded-lg border border-black/10 px-3 py-2 text-sm dark:border-white/15 dark:bg-neutral-800';

  return (
    <main className="mx-auto max-w-4xl px-4 py-6">
      <h1 className="text-2xl font-bold">Кэшбэк</h1>
      <p className="mt-2 max-w-2xl text-sm text-neutral-500">
        Порог — сумма выполненных заказов клиента за всё время. Уровень не
        понижается: достигнутый процент остаётся у клиента навсегда.
      </p>

      {error && (
        <p className="mt-4 rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700 dark:bg-red-950">
          {error}
        </p>
      )}
      {saved && (
        <p className="mt-4 rounded-lg bg-green-50 px-3 py-2 text-sm text-green-700 dark:bg-green-950">
          Сохранено. Новый процент применится при следующем начислении.
        </p>
      )}

      {data?.flatCashbackPct != null && (
        <p className="mt-4 rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-800 dark:bg-amber-950 dark:text-amber-200">
          В настройках задан единый кэшбэк {data.flatCashbackPct}% для всех — он
          перекрывает лестницу, и уровни ниже сейчас не работают. Сохранение на
          этой странице уберёт единый процент и включит уровни.
        </p>
      )}

      {data === null ? (
        <p className="mt-6 text-sm text-neutral-500">Загружаем…</p>
      ) : (
        <>
          <div className="mt-6 space-y-3">
            {rows.map((row, i) => (
              <div
                key={i}
                className="grid items-end gap-3 rounded-2xl border border-black/10 p-4 dark:border-white/15 sm:grid-cols-[1fr_120px_160px_auto]"
              >
                <label className="text-sm">
                  <span className="mb-1 block text-neutral-500">Название</span>
                  <input
                    value={row.name}
                    onChange={(e) => patch(i, 'name', e.target.value)}
                    placeholder="Постоянный"
                    className={input}
                  />
                </label>
                <label className="text-sm">
                  <span className="mb-1 block text-neutral-500">Кэшбэк, %</span>
                  <input
                    type="number"
                    min={0}
                    max={20}
                    value={row.cashbackPct}
                    onChange={(e) => patch(i, 'cashbackPct', e.target.value)}
                    className={input}
                  />
                </label>
                <label className="text-sm">
                  <span className="mb-1 block text-neutral-500">
                    Оборот от, ₸
                  </span>
                  <input
                    type="number"
                    min={0}
                    step={1000}
                    value={row.minSpent}
                    onChange={(e) => patch(i, 'minSpent', e.target.value)}
                    className={input}
                  />
                </label>
                <button
                  onClick={() => removeRow(i)}
                  disabled={rows.length <= 1}
                  className="rounded-lg px-3 py-2 text-sm text-neutral-500 hover:bg-black/5 disabled:opacity-40 dark:hover:bg-white/10"
                >
                  Удалить
                </button>
              </div>
            ))}
          </div>

          <div className="mt-4 flex flex-wrap gap-2">
            <button
              onClick={addRow}
              className="rounded-lg border border-black/10 px-3 py-2 text-sm font-medium hover:bg-black/5 dark:border-white/15 dark:hover:bg-white/10"
            >
              Добавить уровень
            </button>
            <button
              onClick={resetToDefaults}
              className="rounded-lg px-3 py-2 text-sm text-neutral-500 hover:bg-black/5 dark:hover:bg-white/10"
            >
              Вернуть стандартные
            </button>
            <button
              onClick={save}
              disabled={busy}
              className="ml-auto rounded-lg bg-black px-4 py-2 text-sm font-semibold text-white disabled:opacity-50 dark:bg-white dark:text-black"
            >
              {busy ? 'Сохраняем…' : 'Сохранить'}
            </button>
          </div>

          <section className="mt-8">
            <h2 className="text-lg font-semibold">Что увидит клиент</h2>
            <div className="mt-3 overflow-hidden rounded-2xl border border-black/10 dark:border-white/15">
              {rows.map((row, i) => (
                <div
                  key={i}
                  className="flex items-center justify-between border-b border-black/5 px-4 py-3 text-sm last:border-0 dark:border-white/10"
                >
                  <span className="font-medium">
                    {row.name.trim() || `Уровень ${i + 1}`}
                  </span>
                  <span className="text-neutral-500">
                    {row.cashbackPct || 0}% ·{' '}
                    {Number(row.minSpent) === 0
                      ? 'с первого заказа'
                      : `от ${formatTenge(Number(row.minSpent) || 0)}`}
                  </span>
                </div>
              ))}
            </div>
          </section>

          <WelcomeBonusSection />
          <MaxSpendSection />
          <WebPromoSection />
        </>
      )}
      <CashbackRules />
    </main>
  );
}

/**
 * Потолок оплаты баллами (DECISIONS §4).
 *
 * Без него клиент с большим балансом закрывает баллами почти весь чек, и
 * заказ приносит заведению почти ничего живыми деньгами. Считается от
 * стоимости товаров: баллами и так нельзя платить за доставку, а если
 * включить её в базу, потолок будет расти от расстояния.
 */
function MaxSpendSection() {
  const [pct, setPct] = useState('');
  const [saved, setSaved] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    const s = await api.get<Settings>('/admin/settings');
    const value = s.settings.loyalty?.maxSpendPct ?? 100;
    setSaved(value);
    setPct(String(value));
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  async function save() {
    setBusy(true);
    setError(null);
    try {
      await api.patch('/admin/settings', { maxSpendPct: Number(pct) });
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  if (saved === null) return null;

  return (
    <section className="mt-8 rounded-2xl bg-white p-5 shadow-sm dark:bg-neutral-900">
      <h2 className="font-semibold">Сколько можно оплатить баллами</h2>
      <p className="mt-1 max-w-2xl text-sm text-neutral-500">
        Доля от стоимости товаров. Доставку баллами оплатить нельзя в любом
        случае, поэтому она в расчёт не входит. 100% — без ограничения.
      </p>

      <div className="mt-3 flex flex-wrap items-center gap-2">
        <input
          type="number"
          min={1}
          max={100}
          value={pct}
          onChange={(e) => setPct(e.target.value)}
          className="w-24 rounded-xl border border-black/10 bg-transparent px-3 py-2 dark:border-white/15"
        />
        <span className="text-sm text-neutral-500">% от суммы товаров</span>
        <button
          onClick={save}
          disabled={busy || pct === String(saved)}
          className="rounded-lg bg-black px-3 py-1.5 text-sm text-white disabled:opacity-40 dark:bg-white dark:text-black"
        >
          {busy ? 'Сохраняем…' : 'Сохранить'}
        </button>
      </div>

      <p className="mt-2 text-xs text-neutral-400">
        Например, при {pct || 100}% в заказе на 1 100 ₸ баллами закроется не
        больше {Math.floor((1100 * (Number(pct) || 100)) / 100)} ₸.
      </p>
      {error && <p className="mt-2 text-sm text-red-600">{error}</p>}
    </section>
  );
}

/**
 * Подарок за вход в приложение.
 *
 * Начисляется сам: при входе по номеру или при открытии профиля, один раз
 * на клиента. Так получают его и новые клиенты, и те, кто перешёл из
 * старого приложения, и те, кто вошёл ещё до начала акции.
 */
function WelcomeBonusSection() {
  const [amount, setAmount] = useState('');
  const [until, setUntil] = useState('');
  const [spendUntil, setSpendUntil] = useState('');
  const [saved, setSaved] = useState<{
    amount: string;
    until: string;
    spendUntil: string;
  } | null>(null);
  const [granted, setGranted] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    const s = await api.get<Settings>('/admin/settings');
    const wb = s.settings.loyalty?.welcomeBonus ?? {};
    const next = {
      amount: String(wb.amount ?? 0),
      until: wb.until ?? '',
      spendUntil: wb.spendUntil ?? '',
    };
    setSaved(next);
    setAmount(next.amount);
    setUntil(next.until);
    setSpendUntil(next.spendUntil);
    setGranted(s.welcomeBonusGranted ?? 0);
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const valid = /^\d+$/.test(amount) && Number(amount) <= 100_000;

  async function save() {
    if (!valid) return;
    setBusy(true);
    setError(null);
    try {
      await api.patch('/admin/settings', {
        welcomeBonusAmount: Number(amount),
        welcomeBonusUntil: until || null,
        welcomeBonusSpendUntil: spendUntil || null,
      });
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  if (saved === null) return null;
  const on = Number(saved.amount) > 0;
  const changed =
    amount !== saved.amount ||
    until !== saved.until ||
    spendUntil !== saved.spendUntil;

  return (
    <section className="mt-8 rounded-2xl bg-white p-5 shadow-sm dark:bg-neutral-900">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="font-semibold">Подарок за вход в приложение</h2>
        <span
          className={`rounded-full px-2 py-0.5 text-xs font-medium ${
            on ? 'bg-emerald-100 text-emerald-700' : 'bg-neutral-100 text-neutral-500'
          }`}
        >
          {on ? 'Идёт' : 'Выключен'}
        </span>
      </div>
      <p className="mt-1 max-w-2xl text-sm text-neutral-500">
        Баллы начисляются сами, один раз на номер телефона: при входе в
        приложение или при открытии профиля. Вход на сайте подарок не даёт —
        сайт зовёт в приложение. Тратятся как обычные баллы, в пределах
        потолка ниже. 0 — подарок выключен.
      </p>

      <div className="mt-3 flex flex-wrap items-end gap-3">
        <label>
          <span className="mb-1 block text-sm font-medium">Баллов</span>
          <input
            type="number"
            min={0}
            max={100000}
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
            className="w-32 rounded-xl border border-black/10 bg-transparent px-3 py-2 dark:border-white/15"
          />
        </label>
        <label>
          <span className="mb-1 block text-sm font-medium">Получить до</span>
          <input
            type="date"
            value={until}
            onChange={(e) => setUntil(e.target.value)}
            className="rounded-xl border border-black/10 bg-transparent px-3 py-2 dark:border-white/15"
          />
        </label>
        <label>
          <span className="mb-1 block text-sm font-medium">Потратить до</span>
          <input
            type="date"
            value={spendUntil}
            onChange={(e) => setSpendUntil(e.target.value)}
            className="rounded-xl border border-black/10 bg-transparent px-3 py-2 dark:border-white/15"
          />
        </label>
        <button
          onClick={save}
          disabled={busy || !valid || !changed}
          className="rounded-lg bg-black px-3 py-2 text-sm text-white disabled:opacity-40 dark:bg-white dark:text-black"
        >
          {busy ? 'Сохраняем…' : 'Сохранить'}
        </button>
      </div>

      <p className="mt-2 text-xs text-neutral-400">
        {until ? `Включительно, по времени заведения.` : 'Без даты — пока не выключите.'}{' '}
        Получили подарок: {granted.toLocaleString('ru-RU')} клиентов.
      </p>
      {error && <p className="mt-2 text-sm text-red-600">{error}</p>}
    </section>
  );
}

/**
 * Баннеры сайта о приложении.
 *
 * Сайт — тоже канал продаж, поэтому заказывать на нём не мешаем, а
 * только объясняем, что даёт приложение. Каждый баннер выключается
 * отдельно: окно при первом заходе можно убрать, а QR под корзиной
 * оставить насовсем.
 */
function WebPromoSection() {
  const [promo, setPromo] = useState<{ popup: boolean; bar: boolean; qr: boolean } | null>(
    null,
  );
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    const s = await api.get<Settings>('/admin/settings');
    const w = s.settings.webPromo ?? {};
    setPromo({ popup: w.popup !== false, bar: w.bar !== false, qr: w.qr !== false });
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  async function toggle(key: 'popup' | 'bar' | 'qr', field: string) {
    if (!promo) return;
    setBusy(key);
    setError(null);
    try {
      await api.patch('/admin/settings', { [field]: !promo[key] });
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  }

  if (promo === null) return null;
  const rows: { key: 'popup' | 'bar' | 'qr'; field: string; title: string; hint: string }[] = [
    {
      key: 'popup',
      field: 'webPromoPopup',
      title: 'Окно при первом заходе',
      hint: 'Показывается один раз; после закрытия — не раньше чем через 14 дней.',
    },
    {
      key: 'bar',
      field: 'webPromoBar',
      title: 'Полоска внизу на телефоне',
      hint: 'Узкая, над нижним меню. Закрыли — вернётся через 7 дней.',
    },
    {
      key: 'qr',
      field: 'webPromoQr',
      title: 'QR под корзиной на компьютере',
      hint: 'Стоит всегда, не закрывается.',
    },
  ];

  return (
    <section className="mt-8 rounded-2xl bg-white p-5 shadow-sm dark:bg-neutral-900">
      <h2 className="font-semibold">Баннеры сайта о приложении</h2>
      <p className="mt-1 max-w-2xl text-sm text-neutral-500">
        Зовут с сайта в приложение: подарок за вход (пока идёт акция),
        статус заказа и ответы на сообщения уведомлением.
      </p>
      <div className="mt-3 divide-y divide-black/5 dark:divide-white/10">
        {rows.map((r) => (
          <label key={r.key} className="flex items-start gap-3 py-3">
            <input
              type="checkbox"
              checked={promo[r.key]}
              disabled={busy !== null}
              onChange={() => toggle(r.key, r.field)}
              className="mt-1 h-4 w-4"
            />
            <span>
              <span className="block text-sm font-medium">{r.title}</span>
              <span className="block text-xs text-neutral-400">{r.hint}</span>
            </span>
          </label>
        ))}
      </div>
      {error && <p className="mt-2 text-sm text-red-600">{error}</p>}
    </section>
  );
}
