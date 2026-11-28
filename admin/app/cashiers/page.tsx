'use client';

import { useCallback, useEffect, useState } from 'react';
import { api } from '@/lib/api';

/**
 * Кассиры в Telegram (Дом, 28.11.2026): ссылка регистрации, список и
 * отключение. Принимают заявку админы — кнопкой в своей группе.
 */

type Cashier = {
  id: string;
  fullName: string;
  phone: string | null;
  status: 'PENDING' | 'ACTIVE' | 'REJECTED' | 'DISABLED';
  decidedBy: string | null;
  decidedAt: string | null;
  createdAt: string;
};

const STATUS: Record<Cashier['status'], string> = {
  PENDING: 'Ждёт админов',
  ACTIVE: 'Работает',
  REJECTED: 'Отклонён',
  DISABLED: 'Отключён',
};

export default function CashiersPage() {
  const [data, setData] = useState<{ link: string | null; cashiers: Cashier[] } | null>(null);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);

  const load = useCallback(async () => {
    try {
      setData(await api.get('/admin/cashiers'));
      setError('');
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const disable = async (c: Cashier) => {
    if (!confirm(`Отключить кассира ${c.fullName}? Кнопка «Касса» у него пропадёт.`)) return;
    try {
      await api.post(`/admin/cashiers/${c.id}/disable`);
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <main className="mx-auto max-w-3xl px-4 py-6">
      <h1 className="text-2xl font-bold">Кассиры в Telegram</h1>
      <p className="mt-1 text-sm text-neutral-500">
        Кассир открывает ссылку, пишет имя и делится телефоном. Заявка приходит в группу админов —
        там её принимают или отклоняют. После этого у кассира в боте кнопка «Касса»: прогноз курьеров,
        дальше — график.
      </p>

      {error && <p className="mt-4 rounded-lg bg-rose-500/10 p-3 text-sm text-rose-600">{error}</p>}

      {data?.link && (
        <section className="mt-4 flex flex-wrap items-center gap-2 rounded-xl bg-black/[.03] p-3 dark:bg-white/5">
          <span className="text-sm">Ссылка для кассиров:</span>
          <code className="rounded bg-black/5 px-2 py-1 text-sm dark:bg-white/10">{data.link}</code>
          <button
            onClick={() => {
              navigator.clipboard?.writeText(data.link!);
              setCopied(true);
              setTimeout(() => setCopied(false), 1500);
            }}
            className="rounded-lg bg-black/5 px-3 py-1 text-sm dark:bg-white/10"
          >
            {copied ? 'Скопировано' : 'Скопировать'}
          </button>
        </section>
      )}

      <section className="mt-5 divide-y divide-black/5 rounded-xl border border-black/10 dark:divide-white/10 dark:border-white/10">
        {data?.cashiers.length === 0 && <p className="p-4 text-sm text-neutral-500">Пока никто не регистрировался.</p>}
        {data?.cashiers.map((c) => (
          <div key={c.id} className="flex flex-wrap items-center gap-3 p-3">
            <div className="flex-1">
              <div className="font-medium">{c.fullName || 'Без имени'}</div>
              <div className="text-sm text-neutral-500">
                {c.phone ?? '—'}
                {c.decidedBy && ` · решил ${c.decidedBy}`}
              </div>
            </div>
            <span
              className={`rounded-full px-2 py-0.5 text-xs ${
                c.status === 'ACTIVE'
                  ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                  : c.status === 'PENDING'
                    ? 'bg-amber-400/20 text-amber-700 dark:text-amber-300'
                    : 'bg-black/5 text-neutral-500 dark:bg-white/10'
              }`}
            >
              {STATUS[c.status]}
            </span>
            {c.status === 'ACTIVE' && (
              <button onClick={() => disable(c)} className="text-sm text-rose-600">
                Отключить
              </button>
            )}
          </div>
        ))}
      </section>
    </main>
  );
}
