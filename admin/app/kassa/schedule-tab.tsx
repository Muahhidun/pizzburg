'use client';

import { useCallback, useEffect, useState } from 'react';
import { api } from '@/lib/api';

/**
 * «Касса» → «График» (Дом, 28.11.2026).
 *
 * Неделя: на каждый день полоска часов цветом — красный: не хватает двух и
 * больше курьеров, оранжевый: одного, зелёный: ровно, синий: есть запас.
 * Нажатие на день — по часам «нужно / записались», кто записался и кнопки:
 * в график, в запас, убрать; «Подтвердить день»; «Вызвать курьеров» на
 * часы, где не хватает, и ответы курьеров — принять или отклонить.
 */

type Tone = 'none' | 'red' | 'orange' | 'green' | 'blue';
type Hour = { hour: number; needed: number; signed: number; confirmed: number; reserve: number; tone: Tone };
type Entry = {
  id: string;
  name: string;
  phone: string | null;
  startHour: number;
  endHour: number;
  status: 'SIGNED' | 'CONFIRMED' | 'RESERVE' | 'CANCELLED';
  source: string;
  isCore: boolean;
  /** Накануне: YES — выйдет, NO — отказался */
  dayAnswer: 'YES' | 'NO' | null;
  asked: boolean;
  /** Сегодня: на смене с…, был на смене с…, не пришёл */
  onShiftSince?: string | null;
  workedSince?: string | null;
  noShow?: boolean;
};
type Response = {
  id: string;
  name: string;
  phone: string | null;
  answer: 'CAN' | 'CANNOT';
  startHour: number | null;
  endHour: number | null;
  status: 'PENDING' | 'ACCEPTED' | 'REJECTED';
  /** Уже в графике на эти часы — принимать не нужно */
  inSchedule?: boolean;
};
type Call = { id: string; startHour: number; endHour: number; needed: number; createdBy: string; createdAt: string; responses: Response[] };
type Day = { date: string; label: string; expectedTotal: number; hours: Hour[]; entries: Entry[]; calls: Call[] };
type Week = { today: string; days: Day[] };

const TONE: Record<Tone, string> = {
  none: 'bg-black/5 text-neutral-400 dark:bg-white/10',
  red: 'bg-rose-500 text-white',
  orange: 'bg-orange-400 text-neutral-900',
  green: 'bg-emerald-300 text-neutral-900',
  blue: 'bg-sky-300 text-neutral-900',
};

const STATUS: Record<Entry['status'], { text: string; cls: string }> = {
  SIGNED: { text: 'записался', cls: 'bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-200' },
  CONFIRMED: { text: 'в графике', cls: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-200' },
  RESERVE: { text: 'в запасе', cls: 'bg-sky-100 text-sky-800 dark:bg-sky-900/40 dark:text-sky-200' },
  CANCELLED: { text: 'отменён', cls: 'bg-black/5 text-neutral-500 dark:bg-white/10' },
};

const h2 = (h: number) => `${h}:00`;
const hm = (iso: string) => new Date(iso).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });

export function ScheduleTab() {
  const [week, setWeek] = useState<Week | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const w = await api.get<Week>('/admin/schedule/week');
      setWeek(w);
      // Из напоминания кассиру — сразу нужный день (?day=YYYY-MM-DD)
      const asked = typeof window !== 'undefined' ? new URLSearchParams(window.location.search).get('day') : null;
      setOpen((o) => o ?? (asked && w.days.some((d) => d.date === asked) ? asked : w.today));
      setError('');
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, []);

  useEffect(() => {
    load();
    const t = setInterval(load, 20000);
    return () => clearInterval(t);
  }, [load]);

  const act = async (path: string, body?: unknown) => {
    setBusy(true);
    try {
      await api.post(path, body);
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  if (!week) return <p className="text-neutral-500">{error || 'Загрузка…'}</p>;

  return (
    <div className="space-y-2">
      {error && <p className="text-sm text-red-600">{error}</p>}
      <p className="text-sm text-neutral-500">
        Цвет часа: <b className="text-rose-600">красный</b> — не хватает двух и больше курьеров,{' '}
        <b className="text-orange-500">оранжевый</b> — одного, <b className="text-emerald-600">зелёный</b> — хватает,{' '}
        <b className="text-sky-600">синий</b> — есть запас.
      </p>
      <InviteButton />
      {week.days.map((d) => (
        <DayRow key={d.date} day={d} today={week.today} open={open === d.date} toggle={() => setOpen(open === d.date ? null : d.date)} busy={busy} act={act} />
      ))}
    </div>
  );
}

function DayRow({
  day,
  today,
  open,
  toggle,
  busy,
  act,
}: {
  day: Day;
  today: string;
  open: boolean;
  toggle: () => void;
  busy: boolean;
  act: (path: string, body?: unknown) => Promise<void>;
}) {
  const active = day.entries.filter((e) => e.status !== 'CANCELLED');
  const waiting = day.entries.filter((e) => e.status === 'SIGNED').length;
  const short = day.hours.filter((h) => h.tone === 'red' || h.tone === 'orange');
  return (
    <section className="rounded-2xl bg-white p-3 dark:bg-neutral-900">
      <button onClick={toggle} className="flex w-full items-center gap-3 text-left">
        <span className="w-24 shrink-0 font-semibold">{day.date === today ? 'Сегодня' : day.label}</span>
        <span className="flex flex-1 gap-0.5">
          {day.hours.map((h) => (
            <span key={h.hour} className={`h-3 flex-1 rounded-sm ${TONE[h.tone]}`} />
          ))}
        </span>
        <span className="w-20 shrink-0 text-right text-xs text-neutral-500">
          {active.length} курьер.{waiting > 0 && <span className="ml-1 text-amber-600">+{waiting}?</span>}
        </span>
      </button>

      {open && (
        <div className="mt-3 space-y-3">
          <div className="text-sm text-neutral-500">Ждём ≈{day.expectedTotal} доставок. В ячейке: нужно / записались.</div>
          <div className="grid grid-cols-6 gap-1.5 text-center sm:grid-cols-12">
            {day.hours.map((h) => (
              <div key={h.hour} className={`rounded-lg py-1 ${TONE[h.tone]}`}>
                <div className="text-[11px] opacity-80">{h2(h.hour)}</div>
                <div className="text-base font-bold leading-5">
                  {h.needed}/{h.signed}
                </div>
                {h.reserve > 0 && <div className="text-[10px] opacity-80">+{h.reserve} зап.</div>}
              </div>
            ))}
          </div>

          <div className="flex flex-wrap gap-2">
            {waiting > 0 && (
              <button
                disabled={busy}
                onClick={() => act(`/admin/schedule/days/${day.date}/confirm`)}
                className="rounded-lg bg-emerald-600 px-3 py-1.5 text-sm font-medium text-white"
              >
                Подтвердить день · {waiting}
              </button>
            )}
          </div>

          <CallForm day={day} short={short} busy={busy} act={act} />

          <div>
            <h3 className="mb-1 text-sm font-semibold">Записались · {active.length}</h3>
            {day.entries.length === 0 && <p className="text-sm text-neutral-500">Пока никто не записался.</p>}
            <ul className="divide-y divide-black/5 dark:divide-white/10">
              {day.entries.map((e) => (
                <li key={e.id} className="flex flex-wrap items-center gap-2 py-2">
                  <div className="min-w-0 flex-1">
                    <div className="font-medium">
                      {e.isCore && '⭐ '}
                      {e.name}
                      {e.onShiftSince ? (
                        <span className="ml-2 text-xs text-emerald-600">● на смене с {hm(e.onShiftSince)}</span>
                      ) : e.workedSince ? (
                        <span className="ml-2 text-xs text-neutral-500">был на смене с {hm(e.workedSince)}</span>
                      ) : e.noShow ? (
                        <span className="ml-2 text-xs font-medium text-rose-600">✖ не пришёл</span>
                      ) : (
                        <>
                          {e.dayAnswer === 'YES' && <span className="ml-2 text-xs text-emerald-600">✓ подтвердил выход</span>}
                          {e.dayAnswer === 'NO' && <span className="ml-2 text-xs text-rose-600">✖ отказался накануне</span>}
                          {e.status === 'CONFIRMED' && e.asked && !e.dayAnswer && (
                            <span className="ml-2 text-xs text-amber-600">? не ответил на «выходите?»</span>
                          )}
                        </>
                      )}
                    </div>
                    <div className="text-xs text-neutral-500">
                      {h2(e.startHour)}–{h2(e.endHour)}
                      {e.phone && (
                        <>
                          {' · '}
                          <a href={`tel:${e.phone}`} className="underline">
                            {e.phone}
                          </a>
                        </>
                      )}
                      {e.source === 'CALL' && ' · по вызову'}
                      {e.source === 'TEMPLATE' && ' · обычная неделя'}
                    </div>
                  </div>
                  <span className={`rounded-full px-2 py-0.5 text-xs ${STATUS[e.status].cls}`}>{STATUS[e.status].text}</span>
                  {e.status !== 'CANCELLED' && (
                    <div className="flex gap-1">
                      {e.status !== 'CONFIRMED' && (
                        <Small disabled={busy} onClick={() => act(`/admin/schedule/entries/${e.id}/status`, { status: 'CONFIRMED' })}>
                          В график
                        </Small>
                      )}
                      {e.status !== 'RESERVE' && (
                        <Small disabled={busy} onClick={() => act(`/admin/schedule/entries/${e.id}/status`, { status: 'RESERVE' })}>
                          В запас
                        </Small>
                      )}
                      <Small
                        disabled={busy}
                        onClick={() => {
                          if (confirm(`Убрать ${e.name} из графика на ${day.label}? Курьеру придёт сообщение.`))
                            act(`/admin/schedule/entries/${e.id}/status`, { status: 'CANCELLED' });
                        }}
                      >
                        Убрать
                      </Small>
                    </div>
                  )}
                </li>
              ))}
            </ul>
          </div>

          {day.calls.map((c) => (
            <CallBlock key={c.id} call={c} busy={busy} act={act} />
          ))}
        </div>
      )}
    </section>
  );
}

/** «Вызвать курьеров»: часы, где не хватает, подставлены сами */
function CallForm({
  day,
  short,
  busy,
  act,
}: {
  day: Day;
  short: Hour[];
  busy: boolean;
  act: (path: string, body?: unknown) => Promise<void>;
}) {
  const hours = day.hours.map((h) => h.hour);
  const first = hours[0] ?? 10;
  const last = (hours[hours.length - 1] ?? 21) + 1;
  const defFrom = short[0]?.hour ?? first;
  const defTo = short.length ? short[short.length - 1].hour + 1 : last;
  const defNeed = Math.max(1, ...short.map((h) => h.needed - h.signed));
  const [show, setShow] = useState(false);
  const [from, setFrom] = useState(defFrom);
  const [to, setTo] = useState(defTo);
  const [need, setNeed] = useState(defNeed);

  if (!show) {
    return (
      <button
        onClick={() => {
          setFrom(defFrom);
          setTo(defTo);
          setNeed(defNeed);
          setShow(true);
        }}
        className={`w-full rounded-xl px-3 py-2 text-sm font-medium ${
          short.length ? 'bg-rose-600 text-white' : 'bg-black/5 dark:bg-white/10'
        }`}
      >
        📣 Вызвать курьеров{short.length ? ` — не хватает с ${h2(defFrom)} до ${h2(defTo)}` : ''}
      </button>
    );
  }
  return (
    <div className="rounded-xl bg-rose-50 p-3 text-sm dark:bg-rose-950/40">
      <div className="font-medium">Вызвать курьеров на {day.label}</div>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        с
        <select value={from} onChange={(e) => setFrom(Number(e.target.value))} className="rounded-lg border bg-transparent px-2 py-1">
          {hours.map((h) => (
            <option key={h} value={h}>
              {h2(h)}
            </option>
          ))}
        </select>
        до
        <select value={to} onChange={(e) => setTo(Number(e.target.value))} className="rounded-lg border bg-transparent px-2 py-1">
          {hours.map((h) => h + 1).map((h) => (
            <option key={h} value={h}>
              {h2(h)}
            </option>
          ))}
        </select>
        нужно
        <input
          type="number"
          min={1}
          max={30}
          value={need}
          onChange={(e) => setNeed(Math.max(1, Number(e.target.value) || 1))}
          className="w-14 rounded-lg border bg-transparent px-2 py-1"
        />
        курьер.
      </div>
      <p className="mt-1 text-xs text-neutral-500">
        Сообщение уйдёт всем курьерам, кто на этот день ещё не в графике. Ответы появятся ниже.
      </p>
      <div className="mt-2 flex gap-2">
        <button
          disabled={busy || to - from < 2}
          onClick={async () => {
            // Тот же вызов уже ушёл недавно — не дублируем по ошибке
            const recent = day.calls.find(
              (c) =>
                c.startHour < to &&
                c.endHour > from &&
                Date.now() - new Date(c.createdAt).getTime() < 2 * 60 * 60_000,
            );
            if (
              recent &&
              !confirm(
                `Вызов на ${h2(recent.startHour)}–${h2(recent.endHour)} уже отправлен в ${hm(recent.createdAt)}. Отправить ещё раз?`,
              )
            )
              return;
            await act('/admin/schedule/calls', { date: day.date, startHour: from, endHour: to, needed: need });
            setShow(false);
          }}
          className="rounded-lg bg-rose-600 px-3 py-1.5 font-medium text-white"
        >
          Отправить
        </button>
        <button onClick={() => setShow(false)} className="rounded-lg px-3 py-1.5">
          Отмена
        </button>
      </div>
    </div>
  );
}

function CallBlock({ call, busy, act }: { call: Call; busy: boolean; act: (path: string, body?: unknown) => Promise<void> }) {
  const can = call.responses.filter((r) => r.answer === 'CAN');
  const cannot = call.responses.filter((r) => r.answer === 'CANNOT');
  const accepted = can.filter((r) => r.status === 'ACCEPTED').length;
  return (
    <div className="rounded-xl border border-black/10 p-3 text-sm dark:border-white/10">
      <div className="flex items-baseline justify-between gap-2">
        <span className="font-medium">
          📣 Вызов {h2(call.startHour)}–{h2(call.endHour)}, нужно {call.needed}
        </span>
        <span className="text-xs text-neutral-500">
          {call.createdBy}, {new Date(call.createdAt).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })}
        </span>
      </div>
      <div className="mt-1 text-xs text-neutral-500">
        Могут: {can.length} · не могут: {cannot.length} · принято: {accepted} из {call.needed}
      </div>
      {can.length === 0 && <p className="mt-2 text-neutral-500">Пока никто не откликнулся.</p>}
      <ul className="mt-2 space-y-1">
        {can.map((r) => (
          <li key={r.id} className="flex flex-wrap items-center gap-2">
            <span className="flex-1">
              <b>{r.name}</b> — может {h2(r.startHour ?? call.startHour)}–{h2(r.endHour ?? call.endHour)}
            </span>
            {r.status === 'PENDING' && r.inSchedule ? (
              <span className="text-xs text-neutral-500">уже в графике</span>
            ) : r.status === 'PENDING' ? (
              <>
                <Small primary disabled={busy} onClick={() => act(`/admin/schedule/responses/${r.id}/decision`, { accept: true })}>
                  Принять
                </Small>
                <Small disabled={busy} onClick={() => act(`/admin/schedule/responses/${r.id}/decision`, { accept: false })}>
                  Отклонить
                </Small>
              </>
            ) : (
              <span className="text-xs text-neutral-500">{r.status === 'ACCEPTED' ? '✅ принят' : '✖ отклонён'}</span>
            )}
          </li>
        ))}
        {cannot.map((r) => (
          <li key={r.id} className="text-neutral-500">
            {r.name} — не сможет
          </li>
        ))}
      </ul>
    </div>
  );
}

function Small({
  children,
  onClick,
  disabled,
  primary,
}: {
  children: React.ReactNode;
  onClick: () => void;
  disabled?: boolean;
  primary?: boolean;
}) {
  return (
    <button
      disabled={disabled}
      onClick={onClick}
      className={`rounded-lg px-2 py-1 text-xs font-medium ${
        primary ? 'bg-emerald-600 text-white' : 'border border-black/10 dark:border-white/15'
      }`}
    >
      {children}
    </button>
  );
}

/** Всем курьерам — «запишитесь в график» с кнопкой «Мой график» */
function InviteButton() {
  const [state, setState] = useState<'idle' | 'busy' | string>('idle');
  return (
    <div className="flex items-center gap-3 rounded-2xl bg-white p-3 dark:bg-neutral-900">
      <button
        disabled={state === 'busy'}
        onClick={async () => {
          if (!confirm('Отправить всем курьерам «Запишитесь в график на неделю»? Кто уже записан на всю неделю, не получит.')) return;
          setState('busy');
          try {
            const r = await api.post<{ sent: number }>('/admin/schedule/invite');
            setState(`Отправлено: ${r.sent}`);
          } catch (e) {
            setState(e instanceof Error ? e.message : String(e));
          }
        }}
        className="rounded-lg bg-sky-600 px-3 py-1.5 text-sm font-medium text-white"
      >
        📅 Позвать курьеров записаться
      </button>
      <span className="text-sm text-neutral-500">
        {state === 'idle' ? 'Курьеры отмечают дни и часы в своём приложении — вслепую' : state === 'busy' ? 'Отправляем…' : state}
      </span>
    </div>
  );
}
