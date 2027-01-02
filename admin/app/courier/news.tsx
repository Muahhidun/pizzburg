'use client';

import { useState } from 'react';

/**
 * «Что нового» в приложении курьера (Дом, 13.12.2026): каждое изменение,
 * которое касается курьеров, объясняем здесь — при следующем входе курьер
 * видит, что появилось и как этим пользоваться. Новое — сверху; id
 * сравниваются по порядку в списке. Добавляя функцию для курьеров,
 * добавляйте сюда запись.
 */
export const NEWS: { id: string; title: string; text: string }[] = [
  {
    id: '2027-01-02-delivery-zones',
    title: '🚩 Дальний район — ставка выше',
    text:
      'За доставку в дальний район платим больше обычного. В карточке такого заказа сразу видно район и сумму, в «Моей смене» — ' +
      'сколько начислено за каждый заказ. При расчёте кассир видит доставки по ставкам отдельно. Остальные адреса — по обычной ставке.',
  },
  {
    id: '2026-12-29-ask-by-distance',
    title: '⏰ «Вы уже у клиента?» — реже и по делу',
    text:
      'Раньше бот спрашивал всегда на 18-й минуте. Теперь он учитывает расстояние: на дальний адрес времени больше. У второго ' +
      'заказа связки время считается от первого клиента. Если по трансляции видно, что вы едете к клиенту, бот подождёт с вопросом.',
  },
  {
    id: '2026-12-16-calls-archive',
    title: '🛵 Вызовы и «Вы ещё ездите?»',
    text:
      'Срочный вызов на сегодня теперь видят только те, кто не на смене: если вы уже работаете, отвечать на него не нужно. ' +
      'Кто долго не выходит, получит до трёх вопросов «Вы ещё ездите?» с разницей в 3 дня. Если ответить «Больше не езжу» ' +
      'или так и не выйти на смену, бот уберёт вас из списка курьеров. Вернуться можно в любой момент: подойдите к кассиру. ' +
      'Если не можете выходить какое-то время, нажмите «Пауза»: на паузе вопросов не будет.',
  },
  {
    id: '2026-12-13-pause',
    title: '⏸ Пауза',
    text:
      'Не можете выходить какое-то время — ремонт машины, учёба, болезнь? Внизу экрана кнопка «Пауза»: выберите срок, и ' +
      'в это время система не будет звать вас на смены и присылать напоминания. Сможете раньше — нажмите «Снять паузу».',
  },
  {
    id: '2026-12-13-card',
    title: '💳 Оплаты картой — сдаём как наличные',
    text:
      'Чеки по заказам, оплаченным картой через терминал, теперь сдаются кассиру так же, как наличные: блок «Оплаты ' +
      'картой — сдать чеки», кнопка «Сдаю чеки картой». Кассир сверит с терминалом и подтвердит.',
  },
  {
    id: '2026-12-12-paid-otherwise',
    title: '💵 Клиент заплатил картой или Kaspi вместо наличных',
    text:
      'В блоке «Наличные на руках» у каждого заказа за наличные есть кнопки «Картой» и «Kaspi». Нажмите до того, как ' +
      'сдаёте деньги кассиру: кассир проверит, и эта сумма снимется с вас.',
  },
  {
    id: '2026-12-06-rating',
    title: '🏁 Рейтинг скорости',
    text:
      'Внизу экрана — ваше место за неделю. Сравнение честное: дальние адреса не мешают, учитывается расстояние. В начале ' +
      'недели покажем итоги прошлой.',
  },
  {
    id: '2026-11-28-schedule',
    title: '📅 Мой график',
    text:
      'Отмечайте, в какие дни и часы можете выйти, — система сама составит график и позовёт, когда нужен курьер. На ' +
      'вызов отвечайте «Смогу» или «Не смогу» прямо в сообщении бота.',
  },
];

/** Сколько последних новостей показать тому, кто ещё ничего не читал */
const FIRST_TIME = 3;

export function unseenNews(seen: string | null) {
  if (!seen) return NEWS.slice(0, FIRST_TIME);
  const at = NEWS.findIndex((n) => n.id === seen);
  return at === -1 ? NEWS.slice(0, FIRST_TIME) : NEWS.slice(0, at);
}

type Request = <T>(path: string, body?: unknown) => Promise<T>;

export function WhatsNew({ seen, request }: { seen: string | null; request: Request }) {
  const [hidden, setHidden] = useState(false);
  const list = unseenNews(seen);
  if (hidden || list.length === 0) return null;
  return (
    <div className="mb-3 rounded-2xl p-4 ring-2 ring-sky-400" style={{ background: 'var(--tg-theme-bg-color, #fff)' }}>
      <div className="text-lg font-semibold">✨ Что нового</div>
      <ul className="mt-2 space-y-3">
        {list.map((n) => (
          <li key={n.id}>
            <div className="font-medium">{n.title}</div>
            <div className="mt-0.5 text-sm opacity-80">{n.text}</div>
          </li>
        ))}
      </ul>
      <button
        className="btn-primary mt-3 w-full"
        onClick={() => {
          setHidden(true);
          request('/news-seen', { id: NEWS[0].id }).catch(() => undefined);
        }}
      >
        Понятно
      </button>
    </div>
  );
}

const PERIODS: [string, number][] = [
  ['1 неделя', 7],
  ['2 недели', 14],
  ['Месяц', 30],
  ['2 месяца', 60],
];

/** Последний день паузы: pausedUntil — начало дня, когда можно снова */
function lastDay(iso: string) {
  return new Date(new Date(iso).getTime() - 86_400_000).toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit' });
}

/** Пауза — курьер ставит и снимает сам (Дом, 13.12.2026) */
export function AwayPause({
  pausedUntil,
  onShift,
  request,
  onChanged,
}: {
  pausedUntil: string | null;
  onShift: boolean;
  request: Request;
  onChanged: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const send = async (days: number | null) => {
    setBusy(true);
    setError('');
    try {
      await request('/away', { days });
      setOpen(false);
      onChanged();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  if (pausedUntil) {
    return (
      <div className="mt-3 rounded-2xl p-4 ring-2 ring-sky-400" style={{ background: 'var(--tg-theme-bg-color, #fff)' }}>
        <div className="font-semibold">⏸ Вы на паузе по {lastDay(pausedUntil)} включительно</div>
        <div className="mt-1 text-sm opacity-80">До этого не зовём на смены и не присылаем напоминания.</div>
        <button disabled={busy} className="btn-secondary mt-3 w-full" onClick={() => send(null)}>
          Снять паузу — могу выходить
        </button>
        {error && <div className="mt-2 text-sm text-red-600">{error}</div>}
      </div>
    );
  }
  if (onShift) return null;
  if (!open) {
    return (
      <button className="btn-link mt-4" onClick={() => setOpen(true)}>
        ⏸ Пауза — не могу выходить какое-то время
      </button>
    );
  }
  return (
    <div className="mt-3 rounded-2xl p-4" style={{ background: 'var(--tg-theme-bg-color, #fff)' }}>
      <div className="font-semibold">На сколько пауза?</div>
      <div className="mt-1 text-sm opacity-80">В это время не будем звать на смены и присылать напоминания. Дни в графике снимутся.</div>
      <div className="mt-3 grid grid-cols-2 gap-2">
        {PERIODS.map(([label, days]) => (
          <button key={days} disabled={busy} className="btn-secondary" onClick={() => send(days)}>
            {label}
          </button>
        ))}
      </div>
      <button className="btn-link mt-2" onClick={() => setOpen(false)}>
        Отмена
      </button>
      {error && <div className="mt-2 text-sm text-red-600">{error}</div>}
    </div>
  );
}
