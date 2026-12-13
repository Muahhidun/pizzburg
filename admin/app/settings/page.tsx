'use client';

import { useCallback, useEffect, useState } from 'react';
import { Settings, TelegramSettings, WoltDriveSettings, BASE, api, formatTenge } from '@/lib/api';

export default function SettingsPage() {
  const [data, setData] = useState<Settings | null>(null);
  const [minOrder, setMinOrder] = useState('');
  const [fee, setFee] = useState('');
  const [freeFrom, setFreeFrom] = useState('');
  const [cashbackPct, setCashbackPct] = useState('3');
  const [earnWhenPointsSpent, setEarnWhenPointsSpent] = useState(false);
  const [allowPointsWithPromotions, setAllowPointsWithPromotions] = useState(false);
  const [earnOnPromotionalOrders, setEarnOnPromotionalOrders] = useState(false);
  const [saved, setSaved] = useState(false);
  const [adding, setAdding] = useState(false);

  const load = useCallback(async () => {
    const d = await api.get<Settings>('/admin/settings');
    setData(d);
    setMinOrder(String(d.settings.delivery?.minOrder ?? 0));
    setFee(String(d.settings.delivery?.fee ?? 0));
    setFreeFrom(String(d.settings.delivery?.freeFrom ?? 0));
    setCashbackPct(String(d.settings.loyalty?.cashbackPct ?? 3));
    setEarnWhenPointsSpent(d.settings.loyalty?.earnWhenPointsSpent === true);
    setAllowPointsWithPromotions(d.settings.loyalty?.allowPointsWithPromotions === true);
    setEarnOnPromotionalOrders(d.settings.loyalty?.earnOnPromotionalOrders === true);
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const deliveryValid =
    [minOrder, fee, freeFrom].every(
      (value) => /^\d+$/.test(value) && Number(value) <= 100_000_000,
    ) &&
    (Number(freeFrom) === 0 || Number(minOrder) === 0 || Number(freeFrom) >= Number(minOrder));

  async function saveDelivery() {
    if (!deliveryValid) return;
    await api.patch('/admin/settings', {
      minOrder: Number(minOrder),
      fee: Number(fee),
      freeFrom: Number(freeFrom),
    });
    setSaved(true);
    setTimeout(() => setSaved(false), 2000);
  }

  const loyaltyValid = /^\d+$/.test(cashbackPct) && Number(cashbackPct) <= 100;

  async function saveLoyalty() {
    if (!loyaltyValid) return;
    await api.patch('/admin/settings', {
      cashbackPct: Number(cashbackPct),
      earnWhenPointsSpent,
      allowPointsWithPromotions,
      earnOnPromotionalOrders,
    });
    setSaved(true);
    setTimeout(() => setSaved(false), 2000);
  }

  if (!data) return <p className="text-neutral-500">Загрузка…</p>;

  return (
    <div className="space-y-4">
      <h1 className="text-2xl font-bold">Настройки</h1>

      <section className="rounded-2xl bg-white p-5 shadow-sm dark:bg-neutral-900">
        <h2 className="mb-1 font-semibold">Доставка</h2>
        <p className="mb-4 text-sm text-neutral-500">
          Ниже минимальной суммы клиенту доступен только самовывоз.
        </p>
        <div className="grid gap-3 sm:grid-cols-3">
          <label>
            <span className="mb-1 block text-sm font-medium">Минимальный заказ, ₸</span>
            <input
              type="number"
              min={0}
              max={100000000}
              step={1}
              value={minOrder}
              onChange={(e) => setMinOrder(e.target.value)}
              className="w-full rounded-xl border border-black/10 bg-transparent px-3 py-2 dark:border-white/15"
            />
          </label>
          <label>
            <span className="mb-1 block text-sm font-medium">Стоимость доставки, ₸</span>
            <input
              type="number"
              min={0}
              max={100000000}
              step={1}
              value={fee}
              onChange={(e) => setFee(e.target.value)}
              className="w-full rounded-xl border border-black/10 bg-transparent px-3 py-2 dark:border-white/15"
            />
          </label>
          <label>
            <span className="mb-1 block text-sm font-medium">Бесплатно от, ₸</span>
            <input
              type="number"
              min={0}
              max={100000000}
              step={1}
              value={freeFrom}
              onChange={(e) => setFreeFrom(e.target.value)}
              className="w-full rounded-xl border border-black/10 bg-transparent px-3 py-2 dark:border-white/15"
            />
          </label>
        </div>
        <div className="mt-4 flex items-center gap-3">
          <button
            onClick={saveDelivery}
            disabled={!deliveryValid}
            className="rounded-xl bg-black px-4 py-2 text-sm font-medium text-white disabled:opacity-40 dark:bg-white dark:text-black"
          >
            Сохранить
          </button>
          {saved && <span className="text-sm text-emerald-600">Сохранено</span>}
        </div>
        {!deliveryValid && (
          <p className="mt-2 text-sm text-red-600">
            Все суммы должны быть целыми и неотрицательными; бесплатная доставка не может начинаться
            ниже минимального заказа.
          </p>
        )}
        <p className="mt-3 text-xs text-neutral-400">
          Сейчас: заказ от {formatTenge(Number(minOrder))}, доставка {formatTenge(Number(fee))},
          бесплатно от {formatTenge(Number(freeFrom))}
        </p>
      </section>

      <section className="rounded-2xl bg-white p-5 shadow-sm dark:bg-neutral-900">
        <h2 className="mb-1 font-semibold">Кэшбэк приложения</h2>
        <p className="mb-4 text-sm text-neutral-500">
          Начисляется после статуса «Доставлен». Бонусы Poster, включая их 7%, здесь не
          используются.
        </p>
        <div className="flex max-w-sm items-end gap-3">
          <label className="flex-1">
            <span className="mb-1 block text-sm font-medium">Кэшбэк, %</span>
            <input
              type="number"
              min={0}
              max={100}
              step={1}
              value={cashbackPct}
              onChange={(e) => setCashbackPct(e.target.value)}
              className="w-full rounded-xl border border-black/10 bg-transparent px-3 py-2 dark:border-white/15"
            />
          </label>
          <button
            onClick={saveLoyalty}
            disabled={!loyaltyValid}
            className="rounded-xl bg-black px-4 py-2 text-sm font-medium text-white disabled:opacity-40 dark:bg-white dark:text-black"
          >
            Сохранить
          </button>
        </div>
        <div className="mt-5 space-y-3">
          <PolicyToggle
            checked={earnWhenPointsSpent}
            onChange={setEarnWhenPointsSpent}
            title="Начислять кэшбэк, если заказ частично оплачен баллами"
            description="Выключено: любое списание баллов отменяет начисление кэшбэка за этот заказ."
          />
          <PolicyToggle
            checked={allowPointsWithPromotions}
            onChange={setAllowPointsWithPromotions}
            title="Разрешать использовать баллы вместе с акциями"
            description="Выключено: клиент выбирает либо подарок/скидку по акции, либо оплату баллами."
          />
          <PolicyToggle
            checked={earnOnPromotionalOrders}
            onChange={setEarnOnPromotionalOrders}
            title="Начислять кэшбэк за заказы с акциями"
            description="Выключено: за заказ с подарком или скидкой новый кэшбэк не начисляется."
          />
        </div>
        {!loyaltyValid && (
          <p className="mt-2 text-sm text-red-600">Укажите целое число от 0 до 100.</p>
        )}
      </section>

      <section className="rounded-2xl bg-white p-5 shadow-sm dark:bg-neutral-900">
        <div className="mb-3 flex items-center justify-between">
          <div>
            <h2 className="font-semibold">Отделы (аккаунты Poster)</h2>
            <p className="text-sm text-neutral-500">
              Меню всех отделов сливается в одно; заказ расщепляется по планшетам.
            </p>
          </div>
          <button
            onClick={() => setAdding(true)}
            className="shrink-0 rounded-xl border border-black/10 px-3 py-1.5 text-sm dark:border-white/15"
          >
            + Отдел
          </button>
        </div>
        <ul className="space-y-1.5">
          {data.posterAccounts.map((a) => (
            <li
              key={a.id}
              className="flex items-center gap-3 rounded-xl bg-black/[.03] px-3 py-2 dark:bg-white/5"
            >
              <span className="text-sm text-neutral-400">{a.sortOrder}</span>
              <span className="flex-1 font-medium">
                {a.name}
                {a.kind === 'WDRINK' && (
                  <span className="ml-2 text-xs font-normal text-neutral-500">касса WDrink</span>
                )}
              </span>
              <span className={`text-xs ${a.isActive ? 'text-emerald-600' : 'text-neutral-400'}`}>
                {a.isActive ? 'активен' : 'выключен'}
              </span>
            </li>
          ))}
        </ul>
        <p className="mt-2 text-xs text-neutral-400">
          Первый по порядку — «главный»: по нему клиенту уходит уведомление о принятии общего
          заказа.
        </p>
      </section>

      <TelegramSection />

      <DispatchDevicesSection />

      <WoltDriveSection />

      <section className="rounded-2xl bg-white p-5 shadow-sm dark:bg-neutral-900">
        <h2 className="mb-3 font-semibold">Точки</h2>
        <ul className="space-y-1.5">
          {data.venues.map((v) => (
            <li key={v.id} className="rounded-xl bg-black/[.03] px-3 py-2 dark:bg-white/5">
              <div className="font-medium">{v.name}</div>
              <div className="text-sm text-neutral-500">{v.address}</div>
            </li>
          ))}
        </ul>
      </section>

      {adding && (
        <AddAccount
          onClose={() => setAdding(false)}
          onSaved={() => {
            setAdding(false);
            load();
          }}
        />
      )}
    </div>
  );
}

function PolicyToggle({
  checked,
  onChange,
  title,
  description,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  title: string;
  description: string;
}) {
  return (
    <label className="flex cursor-pointer items-start gap-3 rounded-xl border border-black/10 p-3 dark:border-white/15">
      <input
        type="checkbox"
        checked={checked}
        onChange={(event) => onChange(event.target.checked)}
        className="mt-1 h-4 w-4 accent-black dark:accent-white"
      />
      <span>
        <span className="block text-sm font-medium">{title}</span>
        <span className="mt-0.5 block text-xs text-neutral-500">{description}</span>
      </span>
    </label>
  );
}

function AddAccount({ onClose, onSaved }: { onClose: () => void; onSaved: () => void }) {
  const [kind, setKind] = useState<'POSTER' | 'WDRINK'>('POSTER');
  const [apiUrl, setApiUrl] = useState('https://wdrink.kz');
  const [name, setName] = useState('');
  const [token, setToken] = useState('');
  const [sortOrder, setSortOrder] = useState('1');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const valid =
    name.trim().length > 0 &&
    name.trim().length <= 80 &&
    token.trim().length >= 10 &&
    token.trim().length <= 500 &&
    /^\d+$/.test(sortOrder) &&
    Number(sortOrder) <= 1000 &&
    (kind === 'POSTER' || /^https?:\/\/\S+$/.test(apiUrl.trim()));

  async function save() {
    if (!valid) return;
    setBusy(true);
    setError(null);
    try {
      await api.post('/admin/poster-accounts', {
        name,
        token: token.trim(),
        sortOrder: Number(sortOrder),
        kind,
        ...(kind === 'WDRINK' ? { apiUrl: apiUrl.trim() } : {}),
      });
      onSaved();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Не удалось проверить токен');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div
      className="fixed inset-0 z-30 flex items-end justify-center bg-black/40 sm:items-center sm:p-4"
      onClick={onClose}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-md rounded-t-2xl bg-white p-5 dark:bg-neutral-900 sm:rounded-2xl"
      >
        <h2 className="mb-1 text-lg font-semibold">Новый отдел</h2>
        <div className="mb-3 flex gap-2">
          {(['POSTER', 'WDRINK'] as const).map((k) => (
            <button
              key={k}
              type="button"
              onClick={() => {
                setKind(k);
                if (k === 'WDRINK' && sortOrder === '1') setSortOrder('100');
              }}
              className={`flex-1 rounded-xl border px-3 py-1.5 text-sm ${
                kind === k
                  ? 'border-black bg-black text-white dark:border-white dark:bg-white dark:text-black'
                  : 'border-black/10 dark:border-white/15'
              }`}
            >
              {k === 'POSTER' ? 'Планшет Poster' : 'Касса WDrink'}
            </button>
          ))}
        </div>
        <p className="mb-4 text-sm text-neutral-500">
          {kind === 'POSTER'
            ? 'Токен берётся в админке Poster: Настройки → API. Он не отображается после сохранения.'
            : 'Ключ выпускается в кабинете WDrink: Продажи → Интеграция доставки. Он не отображается после сохранения.'}
        </p>
        {kind === 'WDRINK' && (
          <label className="mb-3 block">
            <span className="mb-1 block text-sm font-medium">Адрес WDrink</span>
            <input
              value={apiUrl}
              onChange={(e) => setApiUrl(e.target.value)}
              maxLength={200}
              className="w-full rounded-xl border border-black/10 bg-transparent px-3 py-2 font-mono dark:border-white/15"
            />
          </label>
        )}
        <label className="mb-3 block">
          <span className="mb-1 block text-sm font-medium">Название</span>
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            maxLength={80}
            placeholder="Например: Sunday"
            className="w-full rounded-xl border border-black/10 bg-transparent px-3 py-2 dark:border-white/15"
          />
        </label>
        <label className="mb-3 block">
          <span className="mb-1 block text-sm font-medium">
            {kind === 'POSTER' ? 'Токен Poster API' : 'Ключ из кабинета WDrink'}
          </span>
          <input
            type="password"
            value={token}
            onChange={(e) => setToken(e.target.value)}
            minLength={10}
            maxLength={500}
            className="w-full rounded-xl border border-black/10 bg-transparent px-3 py-2 font-mono dark:border-white/15"
          />
        </label>
        <label className="mb-4 block">
          <span className="mb-1 block text-sm font-medium">Порядок</span>
          <input
            type="number"
            min={0}
            max={1000}
            step={1}
            value={sortOrder}
            onChange={(e) => setSortOrder(e.target.value)}
            className="w-full rounded-xl border border-black/10 bg-transparent px-3 py-2 dark:border-white/15"
          />
        </label>
        <div className="flex gap-2">
          <button
            onClick={save}
            disabled={busy || !valid}
            className="flex-1 rounded-xl bg-black py-2.5 font-medium text-white disabled:opacity-40 dark:bg-white dark:text-black"
          >
            {busy ? 'Сохраняем…' : 'Добавить'}
          </button>
          <button
            onClick={onClose}
            className="rounded-xl border border-black/10 px-4 py-2.5 dark:border-white/15"
          >
            Отмена
          </button>
        </div>
        {error && <p className="mt-3 text-sm text-red-600">{error}</p>}
      </div>
    </div>
  );
}


/**
 * Телеграм как канал руководства (DECISIONS §12.7).
 *
 * Токен живёт в настройках арендатора, а не в переменных окружения:
 * владелец меняет бота из админки, без деплоя. Обратно форме токен не
 * отдаётся — только хвост, чтобы сверить, что вставлен нужный.
 */
interface DispatchDeviceRow {
  id: string;
  name: string;
  venue: string;
  isActive: boolean;
  lastSeenAt: string | null;
}

/**
 * Планшеты раздачи (курьерский модуль). Ссылка подключения показывается
 * один раз: в базе лежит только хеш токена.
 */
function DispatchDevicesSection() {
  const [rows, setRows] = useState<DispatchDeviceRow[] | null>(null);
  const [name, setName] = useState('Раздача');
  const [link, setLink] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    setRows(await api.get<DispatchDeviceRow[]>('/admin/dispatch-devices'));
  }, []);

  useEffect(() => {
    load().catch((e) => setError(e instanceof Error ? e.message : String(e)));
  }, [load]);

  async function create() {
    setBusy(true);
    setError(null);
    try {
      const res = await api.post<{ token: string }>('/admin/dispatch-devices', { name });
      // Токен в #фрагменте: он не уходит на сервер с запросом страницы
      // и не оседает в логах
      setLink(`${window.location.origin}/dispatch#token=${res.token}`);
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  async function toggle(row: DispatchDeviceRow) {
    if (row.isActive && !confirm(`Отключить «${row.name}»? Планшет перестанет показывать заказы.`)) {
      return;
    }
    await api.patch(`/admin/dispatch-devices/${row.id}`, { isActive: !row.isActive });
    await load();
  }

  if (!rows) return null;

  return (
    <section className="rounded-2xl bg-white p-5 shadow-sm dark:bg-neutral-900">
      <h2 className="mb-1 font-semibold">Планшеты раздачи</h2>
      <p className="mb-3 text-sm text-neutral-500">
        Планшет на стене у раздачи: заказы на доставку и самовывоз, кнопка «Готов»,
        очередь курьеров и QR для отметки «Я на месте». Откройте ссылку подключения
        на самом планшете один раз, дальше он работает без входа.
      </p>

      {rows.length > 0 && (
        <ul className="mb-3 space-y-1.5">
          {rows.map((r) => (
            <li
              key={r.id}
              className="flex items-center gap-3 rounded-xl bg-black/[.03] px-3 py-2 dark:bg-white/5"
            >
              <span className="flex-1">
                <span className="font-medium">{r.name}</span>
                <span className="ml-2 text-xs text-neutral-400">
                  {r.venue} ·{' '}
                  {r.lastSeenAt
                    ? `на связи ${new Date(r.lastSeenAt).toLocaleString('ru-RU')}`
                    : 'ещё не подключался'}
                </span>
              </span>
              <button
                onClick={() => toggle(r)}
                className={`text-xs ${r.isActive ? 'text-emerald-600' : 'text-neutral-400'}`}
              >
                {r.isActive ? 'активен · отключить' : 'отключён · включить'}
              </button>
            </li>
          ))}
        </ul>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <input
          value={name}
          onChange={(e) => setName(e.target.value)}
          className="rounded-xl border border-black/10 bg-transparent px-3 py-1.5 text-sm dark:border-white/15"
        />
        <button
          onClick={create}
          disabled={busy || !name.trim()}
          className="rounded-lg bg-black px-3 py-1.5 text-sm text-white disabled:opacity-50 dark:bg-white dark:text-black"
        >
          {busy ? 'Создаём…' : 'Подключить планшет'}
        </button>
      </div>

      {link && (
        <div className="mt-3 rounded-xl bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:bg-amber-950 dark:text-amber-100">
          <p className="mb-1">
            Откройте эту ссылку на планшете. Она показывается один раз; потеряли — отключите
            планшет и создайте новый.
          </p>
          <div className="flex items-center gap-2">
            <code className="flex-1 break-all text-xs">{link}</code>
            <button
              onClick={() => navigator.clipboard?.writeText(link)}
              className="rounded-lg border border-black/10 px-2 py-1 text-xs dark:border-white/15"
            >
              Копировать
            </button>
          </div>
        </div>
      )}
      {error && <p className="mt-3 text-sm text-red-600">{error}</p>}
    </section>
  );
}

function TelegramSection() {
  const [state, setState] = useState<TelegramSettings | null>(null);
  const [token, setToken] = useState('');
  const [chatId, setChatId] = useState('');
  const [cashierChatId, setCashierChatId] = useState('');
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [courierLink, setCourierLink] = useState<string | null>(null);

  const load = useCallback(async () => {
    const s = await api.get<TelegramSettings>('/admin/settings/telegram');
    setState(s);
    setChatId(s.chatId);
    setCashierChatId(s.cashierChatId);
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  async function run(what: string, fn: () => Promise<string | null>) {
    setBusy(what);
    setError(null);
    setNote(null);
    try {
      setNote(await fn());
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  }

  if (!state) return null;

  return (
    <section className="rounded-2xl bg-white p-5 shadow-sm dark:bg-neutral-900">
      <h2 className="mb-1 font-semibold">Телеграм для руководства</h2>
      <p className="mb-3 text-sm text-neutral-500">
        Сюда приходят стоп-листы, нехватка позиций и другие события, о которых
        иначе узнаёшь, только если сам откроешь админку. Кассиры этим ботом не
        пользуются.
      </p>

      <ol className="mb-4 list-decimal space-y-1 pl-5 text-sm text-neutral-500">
        <li>Создайте бота у @BotFather и скопируйте токен.</li>
        <li>Вставьте токен ниже и сохраните.</li>
        <li>
          Откройте бота по прямой ссылке, нажмите «Запустить» и напишите ему
          любое сообщение — без этого телеграм не даёт боту писать первым.
        </li>
        <li>Нажмите «Определить чат» — id подставится сам.</li>
        <li>Включите канал и проверьте связь.</li>
      </ol>

      {/* Поле токена показывает точки, и кажется, что он уже сохранён.
          Пока сервер не подтвердил, говорим об этом прямо. */}
      {!state.botTokenSet && (
        <p className="mb-3 rounded-xl bg-amber-50 px-3 py-2 text-sm text-amber-800 dark:bg-amber-950 dark:text-amber-200">
          Токен ещё не сохранён — вставьте его и нажмите «Сохранить».
          {state.enabled && ' Пока токена нет, уведомления не отправляются.'}
        </p>
      )}

      <label className="block text-sm">
        Токен бота
        {state.botTokenSet && (
          <span className="ml-2 text-xs text-emerald-600">
            задан {state.botTokenHint}
          </span>
        )}
        <input
          value={token}
          onChange={(e) => setToken(e.target.value)}
          type="password"
          placeholder={state.botTokenSet ? 'оставьте пустым, чтобы не менять' : '123456:AA…'}
          className="mt-1 w-full rounded-xl border border-black/10 bg-transparent px-3 py-2 dark:border-white/15"
        />
      </label>

      <label className="mt-3 block text-sm">
        Чат руководства
        <span className="ml-2 text-xs text-neutral-400">
          стоп-листы, нехватка позиций, перезаказы
        </span>
        <input
          value={chatId}
          onChange={(e) => setChatId(e.target.value)}
          placeholder="-1001234567890"
          className="mt-1 w-full rounded-xl border border-black/10 bg-transparent px-3 py-2 dark:border-white/15"
        />
      </label>

      {/* Второй чат, а не второй бот: тот же бот сидит в обеих группах.
          Разделены аудитории, а не боты — кассиру не нужны сигналы
          наблюдения за ней же, а руководству не нужны команды по чекам. */}
      <label className="mt-3 block text-sm">
        Чат кассы
        <span className="ml-2 text-xs text-neutral-400">
          только то, что требует действия на планшете
        </span>
        <input
          value={cashierChatId}
          onChange={(e) => setCashierChatId(e.target.value)}
          placeholder="-1009876543210"
          className="mt-1 w-full rounded-xl border border-black/10 bg-transparent px-3 py-2 dark:border-white/15"
        />
      </label>

      <label className="mt-3 flex items-center gap-2 text-sm">
        <input
          type="checkbox"
          checked={state.enabled}
          onChange={(e) =>
            run('toggle', async () => {
              await api.patch('/admin/settings/telegram', {
                enabled: e.target.checked,
              });
              return e.target.checked ? 'Канал включён' : 'Канал выключен';
            })
          }
        />
        Отправлять уведомления
      </label>

      <div className="mt-4 flex flex-wrap gap-2">
        <button
          onClick={() =>
            run('save', async () => {
              await api.patch('/admin/settings/telegram', {
                ...(token.trim() ? { botToken: token.trim() } : {}),
                chatId: chatId.trim(),
                cashierChatId: cashierChatId.trim(),
              });
              setToken('');
              return 'Сохранено';
            })
          }
          disabled={busy !== null}
          className="rounded-lg bg-black px-3 py-1.5 text-sm text-white disabled:opacity-50 dark:bg-white dark:text-black"
        >
          {busy === 'save' ? 'Сохраняем…' : 'Сохранить'}
        </button>
        <button
          onClick={() =>
            run('detect', async () => {
              const res = await api.post<{ chatId: string; title: string }>(
                '/admin/settings/telegram/detect-chat',
              );
              setChatId(res.chatId);
              return `Нашёл чат ${res.title || res.chatId} — нажмите «Сохранить»`;
            })
          }
          disabled={busy !== null}
          className="rounded-lg border border-black/10 px-3 py-1.5 text-sm disabled:opacity-50 dark:border-white/15"
        >
          {busy === 'detect' ? 'Ищем…' : 'Определить чат'}
        </button>
        <button
          onClick={() =>
            run('test', async () => {
              await api.post('/admin/settings/telegram/test');
              return 'Сообщение отправлено — проверьте телеграм';
            })
          }
          disabled={busy !== null}
          className="rounded-lg border border-black/10 px-3 py-1.5 text-sm disabled:opacity-50 dark:border-white/15"
        >
          {busy === 'test' ? 'Отправляем…' : 'Проверить руководство'}
        </button>
        <button
          onClick={() =>
            run('testCashier', async () => {
              await api.post('/admin/settings/telegram/test?target=cashier');
              return 'Сообщение ушло в чат кассы';
            })
          }
          disabled={busy !== null}
          className="rounded-lg border border-black/10 px-3 py-1.5 text-sm disabled:opacity-50 dark:border-white/15"
        >
          {busy === 'testCashier' ? 'Отправляем…' : 'Проверить кассу'}
        </button>
        <button
          onClick={() =>
            run('courierLink', async () => {
              const res = await api.get<{ courierLink: string }>(
                '/admin/settings/telegram/courier-link',
              );
              setCourierLink(res.courierLink);
              return null;
            })
          }
          disabled={busy !== null || !state.botTokenSet}
          className="rounded-lg border border-black/10 px-3 py-1.5 text-sm disabled:opacity-50 dark:border-white/15"
        >
          {busy === 'courierLink' ? 'Получаем…' : 'Ссылка для курьеров'}
        </button>
      </div>

      {/* Темы в группах (Дом, 13.12.2026) */}
      <div className="mt-4 rounded-xl bg-black/[.03] px-3 py-2 text-sm dark:bg-white/5">
        <div className="font-medium">Темы в группах</div>
        <p className="mt-1 text-neutral-500">
          Сообщения раскладываются по темам: заказы, обращения клиентов, тревоги, взаиморасчёты, курьеры, стоп-лист, отчёты.
          Сначала в Telegram включите «Темы» в настройках каждой группы и дайте боту права администратора с «Управлением
          темами», потом нажмите кнопку.{' '}
          {state.topics && (state.topics.owner || state.topics.cashier)
            ? `Сейчас тем: руководство — ${state.topics.owner}, касса — ${state.topics.cashier}.`
            : 'Темы ещё не созданы — всё идёт в общий чат.'}
        </p>
        <button
          onClick={() =>
            run('topics', async () => {
              const res = await api.post<{ chat: string; ok: boolean; created: string[]; kept: string[]; error?: string }[]>(
                '/admin/settings/telegram/topics',
              );
              const bad = res.filter((r) => !r.ok);
              if (bad.length) throw new Error(bad.map((r) => `${r.chat}: ${r.error}`).join('\n'));
              return res
                .map((r) => `${r.chat}: ${r.created.length ? `создано ${r.created.length}` : 'новых нет'}${r.kept.length ? `, уже были ${r.kept.length}` : ''}`)
                .join(' · ');
            })
          }
          disabled={busy !== null || !state.botTokenSet}
          className="mt-2 rounded-lg border border-black/10 px-3 py-1.5 text-sm disabled:opacity-50 dark:border-white/15"
        >
          {busy === 'topics' ? 'Создаём…' : 'Создать или обновить темы'}
        </button>
      </div>

      {courierLink && (
        <div className="mt-3 rounded-xl bg-black/[.03] px-3 py-2 text-sm dark:bg-white/5">
          Курьер открывает ссылку, жмёт «Старт» и проходит регистрацию. Заявка придёт
          карточкой в чат кассы.
          <div className="mt-1 flex items-center gap-2">
            <a
              href={courierLink}
              target="_blank"
              rel="noreferrer"
              className="flex-1 break-all text-blue-600 underline"
            >
              {courierLink}
            </a>
            <button
              onClick={() => navigator.clipboard?.writeText(courierLink)}
              className="rounded-lg border border-black/10 px-2 py-1 text-xs dark:border-white/15"
            >
              Копировать
            </button>
          </div>
        </div>
      )}

      {note && <p className="mt-3 text-sm text-emerald-600">{note}</p>}
      {error && <p className="mt-3 text-sm text-red-600">{error}</p>}
    </section>
  );
}

/**
 * Wolt выдаёт тестовые и боевые доступы отдельно. Ключ никогда не
 * возвращается из API: поле пустое, пока его не меняют.
 */
function WoltDriveSection() {
  const [state, setState] = useState<WoltDriveSettings | null>(null);
  const [mode, setMode] = useState<WoltDriveSettings['mode']>('disabled');
  const [merchantKey, setMerchantKey] = useState('');
  const [merchantId, setMerchantId] = useState('');
  const [venueId, setVenueId] = useState('');
  const [city, setCity] = useState('');
  const [postCode, setPostCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState('');
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    const next = await api.get<WoltDriveSettings>('/admin/settings/wolt-drive');
    setState(next);
    setMode(next.mode);
    setMerchantId(next.merchantId);
    setVenueId(next.venueId);
    setCity(next.city);
    setPostCode(next.postCode);
  }, []);

  useEffect(() => { load().catch((e) => setError((e as Error).message)); }, [load]);

  async function save() {
    if (mode === 'production' && state?.mode !== 'production' &&
      !window.confirm('Включить боевой Wolt Drive? После этого кнопка вызова создаёт реальную платную доставку.')) return;
    setBusy(true); setError(''); setNote('');
    try {
      const next = await api.patch<WoltDriveSettings>('/admin/settings/wolt-drive', {
        mode,
        ...(merchantKey.trim() ? { merchantKey: merchantKey.trim() } : {}),
        merchantId: merchantId.trim(),
        venueId: venueId.trim(),
        city: city.trim(),
        postCode: postCode.trim(),
      });
      setState(next); setMerchantKey(''); setNote('Настройки Wolt Drive сохранены');
    } catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  }

  // Wolt присылает статусы курьера на наш публичный адрес. Сохранённые
  // поля нужны на сервере: регистрация идёт по Merchant ID и ключу из базы.
  async function connectWebhook() {
    setBusy(true); setError(''); setNote('');
    try {
      const next = await api.post<WoltDriveSettings>('/admin/settings/wolt-drive/webhook', {
        callbackUrl: `${BASE}/wolt-drive/webhooks`,
      });
      setState(next); setNote('Статусы Wolt подключены');
    } catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  }

  if (!state) return error ? <p className="text-sm text-red-600">{error}</p> : null;
  const enabledValid = mode === 'disabled' ||
    ((state.merchantKeyConfigured || merchantKey.trim().length > 0) && venueId.trim() && city.trim());

  return <section className="rounded-2xl bg-white p-5 shadow-sm dark:bg-neutral-900">
    <div className="flex flex-wrap items-start justify-between gap-2">
      <div><h2 className="font-semibold">Wolt Drive · резервный курьер</h2><p className="mt-1 max-w-2xl text-sm text-neutral-500">Вызов идёт только из экрана «Касса»: сначала цена и ETA, затем отдельное подтверждение.</p></div>
      <span className={`rounded-lg px-2 py-1 text-xs font-medium ${state.ready ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300' : 'bg-neutral-100 text-neutral-500 dark:bg-neutral-800'}`}>{state.ready ? (state.mode === 'test' ? 'тестовый режим' : 'боевой режим') : 'выключен'}</span>
    </div>
    {state.ready && !state.webhookConfigured && <p className="mt-3 rounded-xl bg-sky-50 px-3 py-2 text-sm text-sky-800 dark:bg-sky-950 dark:text-sky-200">Статусы курьера ещё не подключены: касса не увидит, что курьер назначен, забрал и доставил. Нажмите «Подключить статусы».</p>}
    {state.webhookConfigured && <p className="mt-3 rounded-xl bg-emerald-50 px-3 py-2 text-sm text-emerald-800 dark:bg-emerald-950 dark:text-emerald-200">Webhook статусов подключён: {state.webhookCallbackUrl}</p>}
    <div className="mt-4 grid gap-3 sm:grid-cols-2">
      <label className="text-sm">Режим
        <select value={mode} onChange={(e) => setMode(e.target.value as WoltDriveSettings['mode'])} className="mt-1 w-full rounded-xl border border-black/10 bg-transparent px-3 py-2 dark:border-white/15">
          <option value="disabled">Выключен</option><option value="test">Тест Wolt</option><option value="production">Боевой Wolt</option>
        </select>
      </label>
      <label className="text-sm">Merchant Key {state.merchantKeyConfigured && <span className="text-xs text-emerald-600">задан {state.merchantKeyHint}</span>}
        <input type="password" value={merchantKey} onChange={(e) => setMerchantKey(e.target.value)} placeholder={state.merchantKeyConfigured ? 'оставьте пустым, чтобы не менять' : 'Bearer token от Wolt'} className="mt-1 w-full rounded-xl border border-black/10 bg-transparent px-3 py-2 font-mono dark:border-white/15" />
      </label>
      <label className="text-sm">Venue ID
        <input value={venueId} onChange={(e) => setVenueId(e.target.value)} maxLength={200} className="mt-1 w-full rounded-xl border border-black/10 bg-transparent px-3 py-2 font-mono dark:border-white/15" />
      </label>
      <label className="text-sm">Merchant ID <span className="text-xs text-neutral-400">понадобится для webhook</span>
        <input value={merchantId} onChange={(e) => setMerchantId(e.target.value)} maxLength={200} className="mt-1 w-full rounded-xl border border-black/10 bg-transparent px-3 py-2 font-mono dark:border-white/15" />
      </label>
      <label className="text-sm">Город
        <input value={city} onChange={(e) => setCity(e.target.value)} maxLength={120} placeholder="Ekibastuz" className="mt-1 w-full rounded-xl border border-black/10 bg-transparent px-3 py-2 dark:border-white/15" />
      </label>
      <label className="text-sm">Почтовый индекс <span className="text-xs text-neutral-400">необязательно</span>
        <input value={postCode} onChange={(e) => setPostCode(e.target.value)} maxLength={30} className="mt-1 w-full rounded-xl border border-black/10 bg-transparent px-3 py-2 dark:border-white/15" />
      </label>
    </div>
    <p className="mt-3 rounded-xl bg-neutral-50 px-3 py-2 text-sm text-neutral-600 dark:bg-neutral-800 dark:text-neutral-300">Лимит цены Wolt задаётся автоматически: заказ меньше 6 000 ₸ — 1 200 ₸; от 6 000 до 7 999 ₸ — 1 500 ₸; от 8 000 ₸ — 2 000 ₸.</p>
    {mode === 'production' && <p className="mt-3 text-sm text-red-600">Боевой режим включайте только после тестов и выдачи production-ключа Wolt.</p>}
    <div className="mt-4 flex items-center gap-3"><button onClick={save} disabled={busy || !enabledValid} className="rounded-xl bg-black px-4 py-2 text-sm font-medium text-white disabled:opacity-40 dark:bg-white dark:text-black">{busy ? 'Сохраняем…' : 'Сохранить Wolt Drive'}</button>{state.ready && !state.webhookConfigured && <button onClick={connectWebhook} disabled={busy || !state.merchantId} title={state.merchantId ? undefined : 'Сначала сохраните Merchant ID'} className="rounded-xl border border-black/10 px-4 py-2 text-sm font-medium disabled:opacity-40 dark:border-white/15">Подключить статусы</button>}{note && <span className="text-sm text-emerald-600">{note}</span>}</div>
    {error && <p className="mt-3 text-sm text-red-600">{error}</p>}
  </section>;
}
