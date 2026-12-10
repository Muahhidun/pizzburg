'use client';

import { useCallback, useEffect, useState } from 'react';

/**
 * «Мой график» в приложении курьера (Дом, 28.11.2026). Курьер отмечает на
 * неделю вперёд, в какие дни и часы выйдет. Записи других курьеров не
 * видны — каждый записывается сам по себе. Здесь же — «Нужен курьер»:
 * ответ на вызов кассира, если смогу только часть времени.
 *
 * Основной курьер (Дом, 11.12.2026) отмечает дни на месяц вперёд одним
 * нажатием на день и отправляет график админам на подтверждение.
 */

type Day = {
  date: string;
  label: string;
  hours: number[];
  entry: { startHour: number; endHour: number; status: string; sent?: boolean } | null;
};
type Call = {
  id: string;
  date: string;
  label: string;
  startHour: number;
  endHour: number;
  answer: string | null;
  status: string | null;
};
type Week = { today: string; days: Day[]; calls: Call[]; core?: boolean; pending?: number };

const STATUS: Record<string, { text: string; cls: string }> = {
  SIGNED: { text: 'ждёт кассира', cls: 'bg-amber-200 text-amber-900' },
  CONFIRMED: { text: 'в графике', cls: 'bg-emerald-200 text-emerald-900' },
  RESERVE: { text: 'в запасе', cls: 'bg-sky-200 text-sky-900' },
};

type Request = <T>(path: string, body?: unknown) => Promise<T>;

export function MySchedule({ request }: { request: Request }) {
  const [week, setWeek] = useState<Week | null>(null);
  const [open, setOpen] = useState(false);
  const [edit, setEdit] = useState<string | null>(null);
  const [from, setFrom] = useState(10);
  const [to, setTo] = useState(22);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const params = typeof window !== 'undefined' ? new URLSearchParams(window.location.search) : null;
  const callParam = params?.get('call') ?? null;
  // Кнопка «📅 Мой график» из сообщения «запишитесь в график» — сразу открыт
  const scheduleParam = params?.get('schedule') === '1';

  const load = useCallback(async () => {
    try {
      setWeek(await request<Week>('/schedule'));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [request]);

  useEffect(() => {
    load();
    if (callParam || scheduleParam) setOpen(true);
  }, [load, callParam, scheduleParam]);

  const run = async (path: string, body: unknown) => {
    setBusy(true);
    setError(null);
    try {
      setWeek(await request<Week>(path, body));
      setEdit(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  if (!week) return null;
  const openCalls = week.calls.filter((c) => !c.answer || c.id === callParam);
  const signedDays = week.days.filter((d) => d.entry).length;
  const core = !!week.core;
  const pending = week.pending ?? 0;
  const statusOf = (e: NonNullable<Day['entry']>) =>
    core && e.status === 'SIGNED'
      ? { text: e.sent ? 'ждёт админа' : 'не отправлен', cls: STATUS.SIGNED.cls }
      : STATUS[e.status];

  return (
    <div className="mt-4 rounded-2xl p-4" style={{ background: 'var(--tg-theme-bg-color, #fff)' }}>
      {openCalls.map((c) => (
        <CallCard key={c.id} call={c} busy={busy} onAnswer={(body) => run(`/calls/${c.id}/respond`, body)} />
      ))}

      <button onClick={() => setOpen(!open)} className="flex w-full items-center justify-between">
        <span className="text-lg font-semibold">📅 Мой график</span>
        <span className="text-sm opacity-60">
          {signedDays ? `записан на ${signedDays} дн.` : 'не записан'} {open ? '▲' : '▼'}
        </span>
      </button>

      {open && (
        <div className="mt-3 space-y-2">
          <p className="text-sm opacity-60">
            {core
              ? 'Вы основной курьер: отметьте дни на 1–4 недели вперёд и нажмите «Отправить на подтверждение». Админ подтвердит — дни встанут в график.'
              : 'Отметьте, в какие дни и часы выйдете на этой неделе. Кассир подтвердит — придёт сообщение «Вы в графике».'}
          </p>
          {core && pending > 0 && <SubmitButton pending={pending} busy={busy} onClick={() => run('/schedule/submit', {})} />}
          {week.days.map((d) => {
            const st = d.entry ? statusOf(d.entry) : null;
            const editing = edit === d.date;
            const first = d.hours[0];
            const last = d.hours.length ? d.hours[d.hours.length - 1] + 1 : 0;
            return (
              <div key={d.date} className="rounded-xl p-3" style={{ background: 'var(--tg-theme-secondary-bg-color, #f4f4f5)' }}>
                <div className="flex items-center justify-between gap-2">
                  <span className="font-medium">{d.date === week.today ? 'Сегодня' : d.label}</span>
                  {d.entry ? (
                    <span className="text-sm">
                      {d.entry.startHour}:00–{d.entry.endHour}:00{' '}
                      {st && <span className={`ml-1 rounded-full px-2 py-0.5 text-xs ${st.cls}`}>{st.text}</span>}
                    </span>
                  ) : (
                    <span className="text-sm opacity-50">{d.hours.length ? 'не выхожу' : 'выходной'}</span>
                  )}
                </div>
                {d.hours.length > 0 && !editing && (
                  <div className="mt-2 flex gap-2">
                    {core && !d.entry && (
                      <button
                        disabled={busy}
                        onClick={() =>
                          run('/schedule', { date: d.date, startHour: Math.max(from, first), endHour: Math.min(to, last) })
                        }
                        className="btn-primary flex-1 !py-2 text-sm"
                      >
                        Выйду {Math.max(from, first)}–{Math.min(to, last)}
                      </button>
                    )}
                    <button
                      disabled={busy}
                      onClick={() => {
                        setEdit(d.date);
                        setFrom(d.entry?.startHour ?? first);
                        setTo(d.entry?.endHour ?? last);
                      }}
                      className="btn-secondary flex-1 !py-2 text-sm"
                    >
                      {d.entry ? 'Изменить часы' : core ? 'Другие часы' : 'Выйду'}
                    </button>
                    {d.entry && (
                      <button
                        disabled={busy}
                        onClick={() => {
                          if (confirm(`Не выходите ${d.label}? Запись снимется.`)) run('/schedule/cancel', { date: d.date });
                        }}
                        className="btn-secondary flex-1 !py-2 text-sm"
                      >
                        Не выйду
                      </button>
                    )}
                  </div>
                )}
                {editing && (
                  <div className="mt-2">
                    <div className="flex items-center gap-2 text-sm">
                      с
                      <select value={from} onChange={(e) => setFrom(Number(e.target.value))} className="rounded-lg border px-2 py-1.5">
                        {d.hours.map((h) => (
                          <option key={h} value={h}>
                            {h}:00
                          </option>
                        ))}
                      </select>
                      до
                      <select value={to} onChange={(e) => setTo(Number(e.target.value))} className="rounded-lg border px-2 py-1.5">
                        {d.hours.map((h) => h + 1).map((h) => (
                          <option key={h} value={h}>
                            {h}:00
                          </option>
                        ))}
                      </select>
                    </div>
                    <div className="mt-2 flex gap-2">
                      <button
                        disabled={busy || to - from < 2}
                        onClick={() => run('/schedule', { date: d.date, startHour: from, endHour: to })}
                        className="btn-primary flex-1 !py-2 !text-base"
                      >
                        Записаться {from}:00–{to}:00
                      </button>
                      <button onClick={() => setEdit(null)} className="btn-secondary !py-2 text-sm">
                        Отмена
                      </button>
                    </div>
                    {to - from < 2 && <p className="mt-1 text-xs opacity-60">Не меньше двух часов</p>}
                  </div>
                )}
              </div>
            );
          })}
          {core && pending > 0 && <SubmitButton pending={pending} busy={busy} onClick={() => run('/schedule/submit', {})} />}
        </div>
      )}
      {error && (
        <button onClick={() => setError(null)} className="mt-3 w-full rounded-xl bg-red-600 p-2 text-sm text-white">
          {error}
        </button>
      )}
    </div>
  );
}

function SubmitButton({ pending, busy, onClick }: { pending: number; busy: boolean; onClick: () => void }) {
  return (
    <button disabled={busy} onClick={onClick} className="btn-primary w-full !py-2.5 !text-base">
      📨 Отправить на подтверждение ({pending} дн.)
    </button>
  );
}

/** «Нужен курьер» от кассира: всё время, часть или не смогу */
function CallCard({
  call,
  busy,
  onAnswer,
}: {
  call: Call;
  busy: boolean;
  onAnswer: (body: { can: boolean; startHour?: number; endHour?: number }) => void;
}) {
  const [from, setFrom] = useState(call.startHour);
  const [to, setTo] = useState(call.endHour);
  const hours = Array.from({ length: call.endHour - call.startHour }, (_, i) => call.startHour + i);
  return (
    <div className="mb-3 rounded-xl bg-amber-100 p-3 text-amber-950">
      <div className="font-semibold">
        🛵 Нужен курьер: {call.label}, {call.startHour}:00–{call.endHour}:00
      </div>
      {call.answer && (
        <div className="mt-1 text-sm">
          Вы ответили: {call.answer === 'CAN' ? 'смогу' : 'не смогу'}
          {call.status === 'ACCEPTED' ? ' · кассир подтвердил' : call.status === 'REJECTED' ? ' · в этот раз не нужно' : ''}
        </div>
      )}
      <div className="mt-2 flex items-center gap-2 text-sm">
        смогу с
        <select value={from} onChange={(e) => setFrom(Number(e.target.value))} className="rounded-lg border px-2 py-1">
          {hours.map((h) => (
            <option key={h} value={h}>
              {h}:00
            </option>
          ))}
        </select>
        до
        <select value={to} onChange={(e) => setTo(Number(e.target.value))} className="rounded-lg border px-2 py-1">
          {hours.map((h) => h + 1).map((h) => (
            <option key={h} value={h}>
              {h}:00
            </option>
          ))}
        </select>
      </div>
      <div className="mt-2 flex gap-2">
        <button
          disabled={busy || to <= from}
          onClick={() => onAnswer({ can: true, startHour: from, endHour: to })}
          className="flex-1 rounded-lg bg-emerald-600 py-2 font-semibold text-white"
        >
          Смогу {from}:00–{to}:00
        </button>
        <button
          disabled={busy}
          onClick={() => onAnswer({ can: false })}
          className="rounded-lg bg-white/70 px-3 py-2"
        >
          Не смогу
        </button>
      </div>
    </div>
  );
}
