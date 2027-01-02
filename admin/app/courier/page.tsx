'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '@/lib/api';
import { MySchedule } from './schedule';
import { SpeedRating } from './rating';
import { AwayPause, WhatsNew } from './news';

/**
 * Mini App курьера (docs/COURIER_SYSTEM_SPEC.md §5–7). Открывается кнопкой
 * «Открыть» в боте. Логина нет: личность курьера — подписанные Telegram
 * данные запуска, сервер проверяет подпись токеном бота.
 *
 * Сканер QR — встроенный в Telegram (showScanQrPopup), отдельное
 * приложение камеры не нужно.
 *
 * Действия, после которых нельзя передумать («Поехали», «Доставлен»), —
 * слайдером, а не кнопкой: в кармане или на бегу кнопку легко нажать
 * случайно, а протянуть ползунок до конца — нет.
 */

interface Task {
  /** «Я на месте»: когда курьер отметился у дома клиента */
  arrivedAt?: string | null;
  id: string;
  kind: 'DELIVERY' | 'PICKUP' | 'EXTRA_TRIP';
  status: 'ASSIGNED' | 'PICKED_UP';
  number: number | string;
  /** Заказ старого приложения или сайта (из Poster) */
  external?: boolean;
  items: string;
  /** Что лежит в пакете — курьер сверяет галочками перед «Поехали» */
  checklist: { id: string; name: string; qty: number; note: string }[];
  payment: string;
  cash: number;
  needsTerminal: boolean;
  /** Сколько курьер получит за поездку; payNote — особая зона, ставка выше */
  pay?: number;
  payNote?: string | null;
  assignedAt: string | null;
  pickedUpAt: string | null;
  extraReason: string | null;
  /** Связка по 2 заказа: общий id и порядок развоза */
  batchId: string | null;
  batchSeq: number | null;
  /** Второй заказ связки: адрес откроется после доставки этого номера */
  afterNumber: number | string | null;
  address?: string | null;
  addressComment?: string | null;
  mapUrl?: string | null;
  phone?: string | null;
  customerName?: string | null;
  comment?: string | null;
  /** Была тревога «долго в пути», курьер ещё не ответил */
  askOnWay?: boolean;
  /** Бот спросил «ещё ждёте клиента?», курьер не ответил */
  askWaiting?: boolean;
}

interface QueuePerson {
  id: string;
  name: string;
  photo: boolean;
  me: boolean;
}

interface Queue {
  waiting: QueuePerson[];
  onWay: (QueuePerson & { state: 'ASSIGNED' | 'ON_DELIVERY' | 'RETURNING'; minutes: number | null })[];
  pause: (QueuePerson & { minutesLeft: number | null })[];
}

interface Guarantee {
  rate: number;
  maxMissed: number;
  graph: { startHour: number; endHour: number } | null;
  minutes: number;
  guaranteed: number;
  earned: number;
  missed: boolean;
}

interface Me {
  courier: { name: string; status: 'PENDING' | 'ACTIVE'; pausedUntil?: string | null; newsSeen?: string | null };
  shift: {
    state: 'WAITING' | 'ASSIGNED' | 'ON_DELIVERY' | 'RETURNING' | 'ON_PAUSE' | 'AWAY';
    startedAt: string;
    queuePosition: number | null;
    pauseUntil: string | null;
    pausesLeft: number;
  } | null;
  pickupTimeoutMin: number;
  /** Проба трансляции геопозиции — только у курьеров из списка */
  live?: { on: boolean; lastAt: string | null; startedAt: string | null; until?: string | null } | null;
  pauseMin: number;
  tasks: Task[];
  queue?: Queue;
  today: { deliveries: number; earned: number };
  /** Гарантия за смену — только тем, кому включена */
  guarantee?: Guarantee | null;
  cash: {
    balance: number;
    pendingHandover: { amount: number; createdAt: string } | null;
    /** Наличные заказы за сутки: по ним можно отметить «клиент оплатил иначе» */
    cashOrders?: {
      taskId: string;
      number: string;
      amount: number;
      paidOtherwise: { status: 'PENDING' | 'CONFIRMED' | 'REJECTED'; paidBy: 'CARD' | 'KASPI' | null } | null;
    }[];
    settlement: { earned: number; cashHeld: number; courierPays: number; venuePays: number } | null;
    /** Оплаты картой: сдать чеки кассиру, как наличные (Дом, 13.12.2026) */
    card?: {
      orders: { taskId: string; number: string; amount: number }[];
      amount: number;
      pending: { id: string; amount: number; orders: { taskId: string; number: string; amount: number }[]; createdAt: string } | null;
    };
  };
  pending?: boolean;
  /** Заказы с последнего расчёта — для сверки, без данных клиента */
  history?: History;
}

interface HistoryRow {
  id: string;
  number: string;
  status: 'DELIVERED' | 'FAILED';
  at: string;
  /** Сколько вёз, мин; второй в связке — после доставки предыдущего */
  onWayMin: number | null;
  /** Связка: порядок, остальные номера и вся поездка, мин */
  batch: { seq: number; with: string[]; tripMin: number | null } | null;
  address: string;
  items: string;
  total: number;
  payment: string;
  /** Начислено за доставку; payNote — особая зона */
  pay?: number | null;
  payNote?: string | null;
  cash: {
    order: number;
    change: number;
    owed: number;
    state: 'ON_HAND' | 'PARTLY' | 'HANDED_IN';
    paidOtherwise: { status: string; paidBy: string | null } | null;
  } | null;
}

interface History {
  since: string;
  rows: HistoryRow[];
  stats: {
    delivered: number;
    failed: number;
    avgOnWayMin: number | null;
    avgAtVenueMin: number | null;
    pauseMin: number;
  };
  totals: { orders: number; change: number; owed: number; handedIn: number; onHand: number };
}

const FAIL_REASONS = ['Клиент не отвечает', 'Неверный адрес', 'Клиент отказался'];

const tenge = (n: number) => `${n.toLocaleString('ru-RU')} ₸`;

/** Особая зона: курьер видит повышенную ставку с момента назначения */
function ZonePay({ t }: { t: Task }) {
  if (!t.payNote || !t.pay) return null;
  return (
    <div className="mt-2 rounded-xl bg-orange-100 px-3 py-2 font-semibold text-orange-900">
      🚩 {t.payNote} — вам {tenge(t.pay)} за доставку
    </div>
  );
}

/** «Иванов Иван Иванович» → «Иван И.» */
function shortName(full: string) {
  const [last, first] = full.trim().split(/\s+/);
  return first ? `${first} ${last.charAt(0)}.` : (last ?? '');
}

/**
 * Скопировать текст. В WebView Telegram navigator.clipboard бывает
 * недоступен — тогда старый способ через скрытое поле.
 */
async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    /* ниже запасной способ */
  }
  try {
    const el = document.createElement('textarea');
    el.value = text;
    el.setAttribute('readonly', '');
    el.style.position = 'fixed';
    el.style.opacity = '0';
    document.body.appendChild(el);
    el.select();
    el.setSelectionRange(0, text.length);
    const ok = document.execCommand('copy');
    document.body.removeChild(el);
    return ok;
  } catch {
    return false;
  }
}

function tg(): any {
  return typeof window !== 'undefined' ? (window as any).Telegram?.WebApp : undefined;
}

export default function CourierPage() {
  const [ready, setReady] = useState(false);
  const [me, setMe] = useState<Me | null>(null);
  const [fatal, setFatal] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [failFor, setFailFor] = useState<Task | null>(null);
  // «Доставлен» не прошёл по месту — показываем запасную кнопку
  const [cantMarkFor, setCantMarkFor] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  // Галочки комплектации по заказам: живут только на экране, на сервер
  // уходят вместе с «Поехали»
  const [checked, setChecked] = useState<Record<string, string[]>>({});
  // Селфи коллег: картинку нельзя запросить обычным <img> — нужен заголовок
  // с подписью Telegram, поэтому качаем сами и держим как blob-ссылки
  const [photos, setPhotos] = useState<Record<string, string>>({});
  const photoRequested = useRef(new Set<string>());
  const tenant = useRef('');

  // SDK Telegram подключаем сами: страница живёт в общей админке
  useEffect(() => {
    tenant.current = new URLSearchParams(window.location.search).get('t') ?? '';
    const done = () => {
      const app = tg();
      app?.ready();
      app?.expand();
      // Иначе движение пальцем по ползунку Telegram принимает за жест
      // «закрыть приложение»
      app?.disableVerticalSwipes?.();
      setReady(true);
    };
    if (tg()) return done();
    const s = document.createElement('script');
    s.src = 'https://telegram.org/js/telegram-web-app.js';
    s.onload = done;
    s.onerror = done;
    document.head.appendChild(s);
  }, []);

  const request = useCallback(async <T,>(path: string, body?: unknown): Promise<T> => {
    const res = await fetch(`${api.raw}/courier${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Tenant': tenant.current,
        'X-Telegram-Init-Data': tg()?.initData ?? '',
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const json = await res.json().catch(() => ({}));
    if (res.status === 401 || res.status === 403) {
      throw Object.assign(new Error(json.message ?? 'Нет доступа'), { fatal: true });
    }
    if (!res.ok) throw new Error(json.message ?? `Ошибка ${res.status}`);
    return json as T;
  }, []);

  const load = useCallback(async () => {
    try {
      setMe(await request<Me>('/me'));
      setFatal(null);
    } catch (e: any) {
      if (e?.fatal) setFatal(e.message);
    }
  }, [request]);

  useEffect(() => {
    if (!ready) return;
    if (!tg()?.initData) {
      setFatal('Откройте эту страницу кнопкой «Открыть» в боте');
      return;
    }
    load();
    const t = setInterval(load, 5000);
    return () => clearInterval(t);
  }, [ready, load]);

  useEffect(() => {
    const t = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);

  // Кнопка «📍 Я на месте» в чате открывает приложение с ?arrive=<заказ>:
  // отмечаем сразу, курьеру не нужно искать кнопку
  const arriveTried = useRef(false);
  useEffect(() => {
    if (!me || arriveTried.current) return;
    const id = new URLSearchParams(window.location.search).get('arrive');
    if (!id) return;
    arriveTried.current = true;
    const task = me.tasks.find((x) => x.id === id && x.status === 'PICKED_UP');
    if (task && !task.arrivedAt) arrived(task);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [me]);

  // «✅ Уже отдал — отметить» в чате открывает приложение с ?deliver=<заказ>:
  // «Доставлен» с геолокацией (из чата её не передать)
  const deliverTried = useRef(false);
  useEffect(() => {
    if (!me || deliverTried.current) return;
    const id = new URLSearchParams(window.location.search).get('deliver');
    if (!id) return;
    deliverTried.current = true;
    const task = me.tasks.find((x) => x.id === id && x.status === 'PICKED_UP');
    if (task && confirm(`№${task.number} уже у клиента? Отметим доставленным.`)) delivered(task);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [me]);

  useEffect(() => {
    const q = me?.queue;
    if (!q) return;
    for (const p of [...q.waiting, ...q.onWay, ...q.pause]) {
      if (!p.photo || photoRequested.current.has(p.id)) continue;
      photoRequested.current.add(p.id);
      fetch(`${api.raw}/courier/photo/${encodeURIComponent(p.id)}`, {
        headers: { 'X-Tenant': tenant.current, 'X-Telegram-Init-Data': tg()?.initData ?? '' },
      })
        .then((r) => (r.ok ? r.blob() : null))
        .then((b) => {
          if (b) setPhotos((prev) => ({ ...prev, [p.id]: URL.createObjectURL(b) }));
        })
        // Без фото останутся инициалы — не повод показывать ошибку
        .catch(() => {});
    }
  }, [me?.queue]);

  // Звонилку открывает tel:, но в части телефонов Telegram её не пускает
  // (28.11.2026: курьеры жмут — ничего). Поэтому номер сразу копируется и
  // приходит сообщением от бота: там он нажимается и есть «Скопировать»
  async function phoneToChat(t: Task) {
    setNotice(null);
    setError(null);
    const copied = t.phone ? await copyText(t.phone) : false;
    try {
      await request(`/tasks/${t.id}/phone`, {});
      setNotice(
        (copied ? 'Номер скопирован. ' : '') +
          'Он же — в чате с ботом: нажмите на номер там, чтобы позвонить.',
      );
      setTimeout(() => setNotice(null), 10_000);
    } catch (e: any) {
      setError(e?.message ?? String(e));
    }
  }

  async function copyPhone(phone: string) {
    setError(null);
    if (await copyText(phone)) {
      setNotice(`Номер ${phone} скопирован — вставьте его в звонилку`);
      setTimeout(() => setNotice(null), 6000);
    } else {
      setError('Не удалось скопировать. Нажмите «Позвонить» — номер придёт в чат с ботом.');
    }
  }

  async function act(path: string, body: unknown = {}) {
    setBusy(true);
    setError(null);
    try {
      const next = await request<Me>(path, body);
      setMe(next);
      tg()?.HapticFeedback?.notificationOccurred('success');
    } catch (e: any) {
      setError(e?.message ?? String(e));
      tg()?.HapticFeedback?.notificationOccurred('error');
    } finally {
      setBusy(false);
    }
  }

  function scan(onCode: (code: string) => void) {
    const app = tg();
    if (!app?.showScanQrPopup || !app.isVersionAtLeast?.('6.4')) {
      setError('Обновите Telegram: эта версия не умеет сканировать QR');
      return;
    }
    app.showScanQrPopup({ text: 'Отсканируйте QR на планшете раздачи' }, (text: string) => {
      app.closeScanQrPopup();
      onCode(text);
      return true;
    });
  }

  function arrived(task: Task) {
    // Без геолокации сервер не засчитает: место сверяем с адресом
    if (!navigator.geolocation) {
      setError('Телефон не даёт геолокацию — «Я на месте» не отметить');
      return;
    }
    setBusy(true);
    navigator.geolocation.getCurrentPosition(
      (p) => {
        setBusy(false);
        act(`/tasks/${task.id}/arrived`, { lat: p.coords.latitude, lng: p.coords.longitude });
      },
      () => {
        setBusy(false);
        setError('Не видим, где вы. Разрешите Telegram доступ к геолокации и нажмите ещё раз.');
      },
      { enableHighAccuracy: true, timeout: 10_000, maximumAge: 15_000 },
    );
  }

  // Инструкция уходит в чат до закрытия: в чате курьер увидит шаги
  // последним сообщением (Дом, 20.12.2026)
  async function toLiveChat() {
    try {
      await request('/live-howto', {});
    } catch {
      // Шаги есть и на этой карточке — закрываем в любом случае
    }
    tg()?.close();
  }

  function delivered(task: Task, unverified = false) {
    // Сервер пускает «Доставлен» только у адреса клиента и не раньше 4 минут
    // после «Забрал» (Дом, 07.12.2026). Не прошло по месту — даём запасную
    // кнопку «Не получается отметить», о ней узнают админы.
    // С трансляцией (Дом, 19.12.2026) сначала без GPS телефона: место
    // сервер берёт из трека, и ползунок не ждёт 10 секунд. Трек не помог —
    // тогда уже спрашиваем GPS телефона.
    const viaGps = (): void => {
      if (!navigator.geolocation) {
        void send();
        return;
      }
      setBusy(true);
      navigator.geolocation.getCurrentPosition(
        (p) => void send(p.coords.latitude, p.coords.longitude),
        () => void send(),
        { enableHighAccuracy: true, timeout: 10_000, maximumAge: 15_000 },
      );
    };
    const send = async (lat?: number, lng?: number, retryGps = false): Promise<void> => {
      let fallback = false;
      setBusy(true);
      setError(null);
      try {
        const next = await request<Me>(`/tasks/${task.id}/delivered`, {
          ...(lat !== undefined ? { lat, lng } : {}),
          ...(unverified ? { unverified: true } : {}),
        });
        setMe(next);
        setCantMarkFor(null);
        tg()?.HapticFeedback?.notificationOccurred('success');
      } catch (e: any) {
        const msg: string = e?.message ?? String(e);
        if (retryGps && /где вы/.test(msg)) {
          fallback = true;
          return;
        }
        setError(msg);
        if (/от адреса|где вы/.test(msg)) setCantMarkFor(task.id);
        tg()?.HapticFeedback?.notificationOccurred('error');
      } finally {
        if (fallback) viaGps();
        else setBusy(false);
      }
    };
    if (me?.live?.on && !unverified) {
      void send(undefined, undefined, true);
      return;
    }
    viaGps();
  }

  if (fatal) {
    return (
      <Shell>
        <p className="mt-20 text-center text-lg">{fatal}</p>
      </Shell>
    );
  }
  if (!me) {
    return (
      <Shell>
        <p className="mt-20 text-center opacity-60">Загружаем…</p>
      </Shell>
    );
  }

  const assigned = me.tasks.filter((t) => t.status === 'ASSIGNED');
  // Заказы связки — одной карточкой, в порядке развоза
  const assignedGroups: Task[][] = [];
  for (const t of assigned) {
    const g = t.batchId ? assignedGroups.find((x) => x[0].batchId === t.batchId) : undefined;
    if (g) g.push(t);
    else assignedGroups.push([t]);
  }
  for (const g of assignedGroups) g.sort((a, b) => (a.batchSeq ?? 0) - (b.batchSeq ?? 0));
  const onWay = me.tasks.filter((t) => t.status === 'PICKED_UP');
  const state = me.shift?.state;
  const canCheckIn = me.tasks.length === 0 && state !== 'WAITING' && state !== 'ON_PAUSE';

  return (
    <Shell>
      <header className="mb-4 flex items-baseline justify-between gap-3">
        <div className="truncate text-lg font-semibold">{shortName(me.courier.name)}</div>
        <div className="whitespace-nowrap text-sm opacity-60">
          сегодня {me.today.deliveries} · {me.today.earned.toLocaleString('ru-RU')} ₸
        </div>
      </header>

      {me.queue && <QueueStrip queue={me.queue} photos={photos} />}

      {me.guarantee && <GuaranteeNote g={me.guarantee} />}

      {/* Что нового — не мешаем, пока везёт заказ */}
      {me.courier.status === 'ACTIVE' && me.tasks.length === 0 && 'newsSeen' in me.courier && (
        <WhatsNew seen={me.courier.newsSeen ?? null} request={request} />
      )}

      {me.courier.status === 'PENDING' && (
        <Card tone="warn">
          <b>Заявка ждёт проверки.</b> Отсканируйте QR у раздачи и покажите кассиру
          удостоверение: она подтвердит вас, и начнут приходить заказы.
        </Card>
      )}

      {onWay.map((t) =>
        t.afterNumber ? (
          <Card key={t.id}>
            <div className="mb-1 flex items-baseline justify-between">
              <span className="text-3xl font-black">№{t.number}</span>
              <span className="text-sm opacity-60">второй по пути</span>
            </div>
            <div className="opacity-70">Адрес откроется после доставки №{t.afterNumber}</div>
            <div className="mt-2">{t.items}</div>
            <div className="mt-1 font-semibold">{t.payment}</div>
            <ZonePay t={t} />
          </Card>
        ) : (
        <Card key={t.id}>
          <div className="mb-1 flex items-baseline justify-between">
            <span className="text-3xl font-black">№{t.number}</span>
            {t.arrivedAt ? (
              <span className="text-sm opacity-60">
                на месте {Math.floor((nowMs - new Date(t.arrivedAt).getTime()) / 60_000)} мин
              </span>
            ) : (
              t.pickedUpAt && (
                <span className="text-sm opacity-60">
                  в пути {Math.floor((nowMs - new Date(t.pickedUpAt).getTime()) / 60_000)} мин
                </span>
              )
            )}
          </div>
          <div className="text-lg font-semibold">{t.address ?? 'адрес не указан'}</div>
          {t.addressComment && <div className="opacity-70">{t.addressComment}</div>}
          {t.comment && <div className="mt-1 opacity-70">Комментарий: {t.comment}</div>}
          <div className="mt-2">{t.items}</div>
          <div className="mt-1 font-semibold">{t.payment}</div>
          <ZonePay t={t} />
          <div className="mt-3 grid grid-cols-2 gap-2">
            {t.phone && (
              <a href={`tel:${t.phone}`} onClick={() => phoneToChat(t)} className="btn-secondary">
                Позвонить{t.customerName ? ` · ${t.customerName}` : ''}
              </a>
            )}
            {t.mapUrl && (
              <a href={t.mapUrl} target="_blank" rel="noreferrer" className="btn-secondary">
                Открыть в 2ГИС
              </a>
            )}
          </div>
          {t.phone && (
            <button type="button" onClick={() => copyPhone(t.phone!)} className="btn-secondary mt-2 w-full">
              📋 {t.phone} — скопировать
            </button>
          )}
          {t.askOnWay && (
            <div className="mt-3 rounded-xl bg-amber-100 p-3 text-amber-900">
              <div className="font-semibold">Вы уже у клиента?</div>
              <button disabled={busy} className="btn-secondary mt-2 w-full" onClick={() => arrived(t)}>
                📍 Я на месте, жду клиента
              </button>
              <div className="mt-2 grid grid-cols-2 gap-2">
                <button disabled={busy} className="btn-secondary" onClick={() => act(`/tasks/${t.id}/still-on-way`)}>
                  🚗 Ещё везу
                </button>
                <button
                  disabled={busy}
                  className="btn-secondary"
                  onClick={() => {
                    if (confirm(`№${t.number} уже у клиента? Отметим доставленным.`)) delivered(t);
                  }}
                >
                  ✅ Уже отдал
                </button>
              </div>
            </div>
          )}
          {t.askWaiting && (
            <div className="mt-3 rounded-xl bg-amber-100 p-3 text-amber-900">
              <div className="font-semibold">Вы всё ещё ждёте клиента?</div>
              <div className="mt-2 grid grid-cols-2 gap-2">
                <button disabled={busy} className="btn-secondary" onClick={() => act(`/tasks/${t.id}/still-waiting`)}>
                  ⏳ Ещё жду
                </button>
                <button
                  disabled={busy}
                  className="btn-secondary"
                  onClick={() => {
                    if (confirm(`№${t.number} уже у клиента? Отметим доставленным.`)) delivered(t);
                  }}
                >
                  ✅ Уже отдал
                </button>
              </div>
            </div>
          )}
          {t.arrivedAt && !t.askWaiting && (
            <div className="mt-3 rounded-xl bg-emerald-100 p-2 text-center text-sm font-semibold text-emerald-900">
              ✓ Вы на месте — ждём клиента
            </div>
          )}
          <div className="mt-3">
            <SlideButton label="Заказ доставлен" disabled={busy} onComplete={() => delivered(t)} />
          </div>
          {cantMarkFor === t.id && (
            <button
              disabled={busy}
              className="btn-secondary mt-2 w-full"
              onClick={() => {
                if (
                  confirm(
                    `Не получается отметить №${t.number}? Заказ закроется без проверки места, админы получат уведомление и проверят.`,
                  )
                )
                  delivered(t, true);
              }}
            >
              Не получается отметить
            </button>
          )}
          {!t.arrivedAt && !t.askOnWay && (
            <button disabled={busy} onClick={() => arrived(t)} className="btn-link mt-2 block">
              📍 Приехал, а клиент не выходит — «Я на месте»
            </button>
          )}
          <button disabled={busy} onClick={() => setFailFor(t)} className="btn-link mt-2">
            Не удалось доставить
          </button>
        </Card>
        ),
      )}

      {assignedGroups.map((group) => {
        // Связку забирают одним «Поехали»: оба пакета, одни галочки, один скан
        const lead = group[0];
        const left = group
          .map((t) =>
            t.assignedAt
              ? me.pickupTimeoutMin * 60 -
                Math.floor((nowMs - new Date(t.assignedAt).getTime()) / 1000)
              : null,
          )
          .filter((x): x is number => x !== null)
          .sort((a, b) => a - b)[0] ?? null;
        const allMarks = group.flatMap((t) => checked[t.id] ?? []);
        const total = group.reduce((n, t) => n + t.checklist.length, 0);
        const done = group.reduce(
          (n, t) => n + t.checklist.filter((i) => (checked[t.id] ?? []).includes(i.id)).length,
          0,
        );
        const allChecked = done === total;
        const batch = group.length > 1;
        return (
          <Card key={lead.id} tone="accent">
            {batch && (
              <div className="mb-2 text-base font-semibold">
                Два заказа по пути: сначала №{group[0].number}, потом №{group[1].number}
              </div>
            )}
            {group.map((t, gi) => {
              const marks = checked[t.id] ?? [];
              const toggle = (id: string) => {
                tg()?.HapticFeedback?.selectionChanged();
                setChecked((prev) => {
                  const cur = prev[t.id] ?? [];
                  return {
                    ...prev,
                    [t.id]: cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id],
                  };
                });
              };
              return (
                <div
                  key={t.id}
                  className={gi > 0 ? 'mt-4 border-t pt-3' : ''}
                  style={gi > 0 ? { borderColor: 'var(--tg-theme-hint-color, #ccc)' } : undefined}
                >
                  <div className="text-sm font-semibold uppercase opacity-70">
                    {t.kind === 'EXTRA_TRIP'
                      ? 'Довоз'
                      : batch
                        ? `Пакет ${gi + 1} из ${group.length}`
                        : 'Заберите на раздаче'}
                    {t.external && ' · старое приложение'}
                  </div>
                  <div className="text-4xl font-black">№{t.number}</div>
                  {t.checklist.length > 0 ? (
                    <>
                      {gi === 0 && (
                        <div className="mt-2 text-sm opacity-70">
                          Проверьте {batch ? 'пакеты' : 'пакет'} и отметьте каждую позицию
                        </div>
                      )}
                      <ul className="mt-2">
                        {t.checklist.map((i) => {
                          const on = marks.includes(i.id);
                          return (
                            <li key={i.id}>
                              <button
                                type="button"
                                role="checkbox"
                                aria-checked={on}
                                onClick={() => toggle(i.id)}
                                className="flex w-full items-center gap-3 border-b py-3 text-left last:border-b-0"
                                style={{ borderColor: 'var(--tg-theme-secondary-bg-color, #eee)' }}
                              >
                                <span
                                  className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md border-2 text-lg font-black"
                                  style={
                                    on
                                      ? {
                                          background: 'var(--tg-theme-button-color, #2481cc)',
                                          borderColor: 'var(--tg-theme-button-color, #2481cc)',
                                          color: 'var(--tg-theme-button-text-color, #fff)',
                                        }
                                      : { borderColor: 'var(--tg-theme-hint-color, #999)' }
                                  }
                                >
                                  {on ? '✓' : ''}
                                </span>
                                <span className="min-w-0 flex-1">
                                  <span className="block text-lg leading-tight">{i.name}</span>
                                  {i.note && <span className="block text-sm opacity-60">{i.note}</span>}
                                </span>
                                {i.qty > 1 && (
                                  <span className="shrink-0 text-xl font-black">×{i.qty}</span>
                                )}
                              </button>
                            </li>
                          );
                        })}
                      </ul>
                    </>
                  ) : (
                    <div className="mt-1 text-lg">{t.items}</div>
                  )}
                  <div className="mt-2 font-semibold">{t.payment}</div>
                  <ZonePay t={t} />
                </div>
              );
            })}
            {left !== null && left > 0 && (
              <div className="mt-1 text-sm opacity-70">
                заберите в течение {Math.ceil(left / 60)} мин
              </div>
            )}
            <div className="mt-3">
              <SlideButton
                label={
                  // Длинное «Поехали — сканировать QR» не влезает на узкий
                  // телефон; про QR скажет сам сканер
                  allChecked ? 'Поехали' : `Отмечено ${done} из ${total}`
                }
                disabled={busy || !allChecked}
                onComplete={() =>
                  scan((qr) => act(`/tasks/${lead.id}/picked-up`, { qr, items: allMarks }))
                }
              />
            </div>
            <button
              disabled={busy}
              onClick={() => {
                if (confirm('Отметить без скана? Доставка засчитается с пометкой.')) {
                  act(`/tasks/${lead.id}/picked-up-manual`);
                }
              }}
              className="btn-link mt-2"
            >
              Уже уехал, забыл отсканировать
            </button>
          </Card>
        );
      })}

      {me.tasks.length === 0 && state === 'WAITING' && (
        <Card>
          <div className="text-center">
            <div className="text-sm uppercase opacity-60">Вы в очереди</div>
            <div className="text-6xl font-black">{me.shift?.queuePosition ?? '—'}</div>
            <div className="mt-2 opacity-70">Заказ придёт сам, ждите у раздачи</div>
          </div>
          {(me.shift?.pausesLeft ?? 0) > 0 && (
            <button
              disabled={busy}
              onClick={() => act('/pause')}
              className="btn-secondary mt-3 w-full"
            >
              Пауза {me.pauseMin} мин · осталось {me.shift?.pausesLeft}
            </button>
          )}
        </Card>
      )}

      {me.tasks.length === 0 && state === 'ON_PAUSE' && (
        <Card tone="warn">
          <div className="text-center">
            <div className="text-sm uppercase opacity-60">Пауза</div>
            <div className="text-4xl font-black">
              {me.shift?.pauseUntil
                ? `${Math.max(Math.ceil((new Date(me.shift.pauseUntil).getTime() - nowMs) / 60_000), 0)} мин`
                : ''}
            </div>
            <div className="mt-2 opacity-70">Заказы не приходят, место в очереди сохранено</div>
          </div>
          <button disabled={busy} onClick={() => act('/resume')} className="btn-primary mt-3">
            Вернуться в очередь
          </button>
        </Card>
      )}

      {canCheckIn && (
        <>
          {state === 'RETURNING' && (
            <Card>Вернулись к раздаче? Отметьтесь, чтобы снова встать в очередь.</Card>
          )}
          {state === 'AWAY' && (
            <Card tone="warn">Вы вне очереди. Отметьтесь у раздачи, чтобы получать заказы.</Card>
          )}
          <button
            disabled={busy}
            onClick={() => scan((qr) => act('/check-in', { qr }))}
            className="btn-primary h-20 text-xl"
          >
            Я на месте — сканировать QR
          </button>
        </>
      )}

      {me.cash.settlement && (
        <Card tone="warn">
          <div className="font-semibold">Расчёт за смену ждёт кассира</div>
          {me.cash.settlement.courierPays === 0 && me.cash.settlement.venuePays === me.cash.settlement.earned ? (
            // Раздельный расчёт (28.11.2026): сначала наличные, потом оплата
            <>
              {(me.cash.balance > 0 || me.cash.pendingHandover) && (
                <div className="mt-2 text-lg font-bold">
                  1. Сдайте наличные {tenge(me.cash.pendingHandover?.amount ?? me.cash.balance)}
                </div>
              )}
              <div className="mt-1 text-lg font-bold">
                {me.cash.balance > 0 || me.cash.pendingHandover ? '2. ' : ''}Кассир заплатит вам{' '}
                {tenge(me.cash.settlement.venuePays)}
              </div>
              <div className="mt-1 text-sm opacity-80">за доставки</div>
            </>
          ) : (
            <>
              <div className="mt-1 text-sm opacity-80">
                заработано {tenge(me.cash.settlement.earned)} · на руках {tenge(me.cash.settlement.cashHeld)}
              </div>
              <div className="mt-2 text-lg font-bold">
                {me.cash.settlement.courierPays > 0
                  ? `Сдайте кассиру ${tenge(me.cash.settlement.courierPays)}`
                  : me.cash.settlement.venuePays > 0
                    ? `Кассир заплатит вам ${tenge(me.cash.settlement.venuePays)}`
                    : 'Никто никому не должен'}
              </div>
            </>
          )}
        </Card>
      )}

      {(me.cash.balance > 0 || me.cash.pendingHandover || (me.cash.cashOrders?.length ?? 0) > 0) && (
        <Card>
          <div className="flex items-baseline justify-between">
            <span className="opacity-70">Наличные на руках</span>
            <span className="text-xl font-bold">{tenge(Math.max(me.cash.balance, 0))}</span>
          </div>
          {me.cash.pendingHandover ? (
            <div className="mt-2 text-sm">
              Ждём, когда кассир подтвердит {tenge(me.cash.pendingHandover.amount)}
            </div>
          ) : me.cash.balance <= 0 ? null : (
            <button
              disabled={busy}
              onClick={() => act('/cash/hand-in')}
              className="btn-secondary mt-3 w-full"
            >
              Сдаю кассиру {tenge(me.cash.balance)}
            </button>
          )}
          {(me.cash.cashOrders?.length ?? 0) > 0 && (
            // Раскрыто сразу (Дом, 12.12.2026): в свёрнутой строке курьеры
            // кнопку не находили, и долг за заказ по карте висел на них
            <div className="mt-3 text-sm">
              <div className="font-medium">Клиент заплатил картой или Kaspi? Нажмите у заказа</div>
              <ul className="mt-2 space-y-2">
                {me.cash.cashOrders!.map((o) => (
                  <li key={o.taskId} className="flex flex-wrap items-center justify-between gap-2">
                    <span>
                      №{o.number} · {tenge(o.amount)}
                    </span>
                    {o.paidOtherwise?.status === 'PENDING' ? (
                      <span className="opacity-70">ждём кассира</span>
                    ) : o.paidOtherwise?.status === 'CONFIRMED' ? (
                      <span className="text-emerald-600">
                        {o.paidOtherwise.paidBy === 'KASPI' ? 'Kaspi' : 'картой'} — подтверждено
                      </span>
                    ) : (
                      <span className="flex gap-2">
                        {o.paidOtherwise?.status === 'REJECTED' && <span className="text-red-600">кассир не подтвердил</span>}
                        <button
                          disabled={busy}
                          className="btn-secondary px-2 py-1"
                          onClick={() => {
                            if (confirm(`№${o.number}: клиент оплатил картой через терминал? Кассир проверит.`))
                              act(`/tasks/${o.taskId}/paid-otherwise`, { paidBy: 'CARD' });
                          }}
                        >
                          Картой
                        </button>
                        <button
                          disabled={busy}
                          className="btn-secondary px-2 py-1"
                          onClick={() => {
                            if (confirm(`№${o.number}: клиент оплатил через Kaspi? Кассир проверит.`))
                              act(`/tasks/${o.taskId}/paid-otherwise`, { paidBy: 'KASPI' });
                          }}
                        >
                          Kaspi
                        </button>
                      </span>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </Card>
      )}

      {me.cash.card && (me.cash.card.amount > 0 || me.cash.card.pending) && (
        <Card>
          <div className="flex items-baseline justify-between">
            <span className="opacity-70">Оплаты картой — сдать чеки</span>
            <span className="text-xl font-bold">
              {tenge(me.cash.card.pending ? me.cash.card.pending.amount : me.cash.card.amount)}
            </span>
          </div>
          <ul className="mt-2 space-y-1 text-sm">
            {(me.cash.card.pending ? me.cash.card.pending.orders : me.cash.card.orders).map((o) => (
              <li key={o.taskId} className="flex justify-between">
                <span>№{o.number}</span>
                <span>{tenge(o.amount)}</span>
              </li>
            ))}
          </ul>
          {me.cash.card.pending ? (
            <div className="mt-2 text-sm">Ждём, когда кассир сверит {tenge(me.cash.card.pending.amount)}</div>
          ) : (
            <button disabled={busy} onClick={() => act('/cash/card-hand-in')} className="btn-secondary mt-3 w-full">
              Сдаю чеки картой {tenge(me.cash.card.amount)}
            </button>
          )}
          {me.cash.card.pending && me.cash.card.amount > 0 && (
            <div className="mt-1 text-xs opacity-70">
              Новые оплаты картой {tenge(me.cash.card.amount)} — сдадите после этой сверки
            </div>
          )}
        </Card>
      )}

      {me.history && me.history.rows.length > 0 && (
        <ShiftHistory
          history={me.history}
          busy={busy}
          handInLabel={
            !me.cash.pendingHandover && me.cash.balance > 0 ? `Сдаю кассиру ${tenge(me.cash.balance)}` : null
          }
          onHandIn={() => act('/cash/hand-in')}
        />
      )}

      {me.live && (
        <Card tone={me.live.on && !me.live.until ? undefined : 'warn'}>
          {me.live.on && me.live.until ? (
            <>
              <div className="font-semibold">📡 Трансляция выключится сама в {hhmm(me.live.until)}</div>
              <div className="mt-1 text-sm">Выбрано не «Пока не выключу», а нужна на всю смену. Включите заново:</div>
              <LiveSteps restart />
              <button className="btn-secondary mt-2 w-full" onClick={toLiveChat}>
                Перейти в чат с ботом
              </button>
            </>
          ) : me.live.on ? (
            <div className="text-sm">
              📡 Трансляция геопозиции идёт
              {me.live.lastAt &&
                ` · последняя точка ${Math.max(0, Math.floor((nowMs - new Date(me.live.lastAt).getTime()) / 60_000))} мин назад`}
            </div>
          ) : (
            <>
              <div className="font-semibold">📡 Включите трансляцию геопозиции</div>
              <div className="mt-1 text-sm">
                Нужна на всю смену. Нажмите кнопку ниже — эти же шаги будут ждать вас в чате последним сообщением.
              </div>
              <LiveSteps />
              <button className="btn-secondary mt-2 w-full" onClick={toLiveChat}>
                Перейти в чат с ботом
              </button>
            </>
          )}
        </Card>
      )}

      {me.courier.status === 'ACTIVE' && <MySchedule request={request} />}
      {me.courier.status === 'ACTIVE' && <SpeedRating request={request} />}
      {me.courier.status === 'ACTIVE' && (
        <AwayPause pausedUntil={me.courier.pausedUntil ?? null} onShift={!!me.shift} request={request} onChanged={load} />
      )}

      {me.shift && me.tasks.length === 0 && (
        <button
          disabled={busy}
          onClick={() => {
            if (confirm('Закончить смену? Если на руках наличные — сначала их примет кассир, потом смена закроется.')) act('/shift/end');
          }}
          className="btn-link mt-6"
        >
          Закончить смену
        </button>
      )}

      {notice && (
        <button onClick={() => setNotice(null)} className="mt-4 w-full rounded-xl bg-green-600 p-3 text-white">
          {notice}
        </button>
      )}

      {error && (
        <button onClick={() => setError(null)} className="mt-4 w-full whitespace-pre-line rounded-xl bg-red-600 p-3 text-left text-white">
          {error}
        </button>
      )}

      {failFor && (
        <div className="fixed inset-0 z-10 flex items-end bg-black/40" onClick={() => setFailFor(null)}>
          <div className="w-full rounded-t-2xl p-4" style={{ background: 'var(--tg-theme-bg-color, #fff)' }} onClick={(e) => e.stopPropagation()}>
            <div className="mb-3 font-semibold">№{failFor.number}: почему не удалось?</div>
            {FAIL_REASONS.map((r) => (
              <button
                key={r}
                className="btn-secondary mb-2 w-full"
                onClick={() => {
                  const t = failFor;
                  setFailFor(null);
                  act(`/tasks/${t.id}/failed`, { reason: r });
                }}
              >
                {r}
              </button>
            ))}
            <button
              className="btn-secondary mb-2 w-full"
              onClick={() => {
                const reason = prompt('Что случилось?')?.trim();
                if (!reason) return;
                const t = failFor;
                setFailFor(null);
                act(`/tasks/${t.id}/failed`, { reason });
              }}
            >
              Другое…
            </button>
          </div>
        </div>
      )}
    </Shell>
  );
}

/** Как включить трансляцию — по шагам, как в сообщении бота (20.12.2026) */
function LiveSteps({ restart = false }: { restart?: boolean }) {
  return (
    <ol className="mt-1 list-decimal space-y-1 pl-5 text-sm">
      {restart && (
        <li>
          Остановите текущую: в чате с ботом 📎 → «Геопозиция» → красная <b>«Остановить трансляцию»</b>.
        </li>
      )}
      <li>Откройте чат с ботом (кнопка ниже) и нажмите 📎 — скрепку внизу.</li>
      <li>Выберите «Геопозиция».</li>
      <li>
        Нажмите <b>«Транслировать геопозицию»</b>. Синяя «Отправить выбранную геопозицию» — не та, это одна точка.
      </li>
      <li>
        В списке времени выберите самый нижний пункт — <b>«Пока не выключу»</b> — и нажмите «Поделиться».
      </li>
      <li>Бот ответит «📡 Трансляция геопозиции идёт» — готово.</li>
    </ol>
  );
}

const hhmm = (iso: string) =>
  new Date(iso).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });

/** Оплата на свёрнутой карточке — одним словом */
function shortPayment(p: string) {
  if (p === 'Наличные') return 'нал';
  if (p === 'Наличные и картой') return 'нал + карта';
  if (/картой/i.test(p)) return 'карта';
  if (/онлайн/i.test(p)) return 'онлайн';
  return p;
}

const CASH_STATE = {
  ON_HAND: 'на руках',
  PARTLY: 'частично сдано',
  HANDED_IN: 'сдано',
} as const;

/**
 * Мои заказы с последнего расчёта (Дом, 27–28.11.2026): сверить поездки и
 * наличные. Карточки сворачиваются: на поверхности номер, время, сколько
 * вёз и наличные; нажатие раскрывает адрес, состав и сумму. Телефона и
 * имени клиента нет — только для отчёта.
 */
function ShiftHistory({
  history,
  busy,
  handInLabel,
  onHandIn,
}: {
  history: History;
  busy: boolean;
  /** «Сдаю кассиру N ₸» — если есть что сдать и кассир ещё не ждёт */
  handInLabel: string | null;
  onHandIn: () => void;
}) {
  const { rows, totals, stats } = history;
  const [open, setOpen] = useState<string | null>(null);
  const facts = [
    `доставлено ${stats.delivered}`,
    stats.failed > 0 && `не доставлено ${stats.failed}`,
    stats.avgAtVenueMin != null && `у раздачи в среднем ${stats.avgAtVenueMin} мин`,
    stats.avgOnWayMin != null && `в пути в среднем ${stats.avgOnWayMin} мин`,
    stats.pauseMin > 0 && `паузы ${stats.pauseMin} мин`,
  ].filter(Boolean);
  const soft = { background: 'var(--tg-theme-secondary-bg-color, #f2f2f2)' };
  return (
    <section className="mt-6">
      <div className="text-base font-semibold">Моя смена · {rows.length}</div>
      <div className="mt-1 text-sm opacity-80">{facts.join(' · ')}</div>
      {totals.owed > 0 && (
        <div className="mt-2 rounded-xl p-3 text-sm" style={soft}>
          {/* Одной суммой, без «заказ + сдача» (Дом, 27.12.2026): разбивка путала */}
          <div>Наличные за смену: {tenge(totals.owed)}</div>
          <div>Сдано кассиру: {tenge(totals.handedIn)}</div>
          <div className="font-semibold">На руках: {tenge(Math.max(totals.onHand, 0))}</div>
        </div>
      )}
      <ul className="mt-2 space-y-2">
        {rows.map((r) => {
          const expanded = open === r.id;
          const cashLeft = r.cash && r.cash.owed > 0 && r.cash.state !== 'HANDED_IN';
          return (
            <li key={r.id} className="rounded-xl" style={soft}>
              <button
                type="button"
                onClick={() => setOpen(expanded ? null : r.id)}
                className="flex w-full items-center gap-2 px-3 py-2.5 text-left"
              >
                <span className="text-lg font-bold">№{r.number}</span>
                <span className="whitespace-nowrap text-sm opacity-60">
                  {hhmm(r.at)}
                  {r.status === 'FAILED'
                    ? ' · не доставлен'
                    : r.onWayMin == null
                      ? ''
                      : r.batch && r.batch.seq > 1
                        ? ` · +${r.onWayMin} мин после №${r.batch.with[r.batch.seq - 2] ?? r.batch.with[0]}`
                        : ` · вёз ${r.onWayMin} мин`}
                </span>
                <span className="ml-auto flex shrink-0 items-center gap-2 whitespace-nowrap text-sm">
                  {r.cash && r.cash.owed > 0 ? (
                    <span
                      className={`rounded px-1.5 py-0.5 font-semibold ${
                        cashLeft ? 'bg-neutral-800 text-white' : 'text-emerald-600'
                      }`}
                    >
                      нал · {cashLeft ? CASH_STATE[r.cash.state] : 'сдано'}
                    </span>
                  ) : (
                    <span className="opacity-60">{shortPayment(r.payment)}</span>
                  )}
                  <span className="opacity-40">{expanded ? '▴' : '▾'}</span>
                </span>
              </button>
              {r.batch && (
                <div className="-mt-1.5 px-3 pb-2 text-xs opacity-60">
                  Связка с №{r.batch.with.join(', №')}
                  {r.batch.tripMin != null && ` · вся поездка ${r.batch.tripMin} мин`}
                </div>
              )}
              {expanded && (
                <div className="border-t px-3 pb-3 pt-2 text-sm" style={{ borderColor: 'rgba(0,0,0,.08)' }}>
                  <div>{r.address}</div>
                  <div className="opacity-70">{r.items}</div>
                  <div className="mt-1">
                    {tenge(r.total)} · {r.payment}
                  </div>
                  {r.pay != null && (
                    <div className={r.payNote ? 'mt-1 font-semibold text-orange-700' : 'mt-1 opacity-70'}>
                      Вам за доставку {tenge(r.pay)}
                      {r.payNote && ` · ${r.payNote}`}
                    </div>
                  )}
                  {r.cash && r.cash.owed > 0 && (
                    <div className="mt-1">
                      Сдать {tenge(r.cash.owed)}
                      {' · '}
                      <span className={cashLeft ? 'font-semibold' : 'text-emerald-600'}>
                        {CASH_STATE[r.cash.state]}
                      </span>
                    </div>
                  )}
                  {r.cash?.paidOtherwise && (
                    <div className="mt-1 opacity-70">
                      {r.cash.paidOtherwise.paidBy === 'KASPI' ? 'Kaspi' : 'Картой'}:{' '}
                      {r.cash.paidOtherwise.status === 'CONFIRMED'
                        ? 'подтверждено'
                        : r.cash.paidOtherwise.status === 'PENDING'
                          ? 'ждём кассира'
                          : 'кассир не подтвердил'}
                    </div>
                  )}
                  {cashLeft && handInLabel && (
                    <button type="button" disabled={busy} onClick={onHandIn} className="btn-primary mt-3 w-full">
                      {handInLabel}
                    </button>
                  )}
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/** Цвета берём из темы Telegram: приложение выглядит частью чата */
/**
 * Гарантия за смену (Дом, 16.12.2026): за часы графика в очереди — не
 * меньше ставки за час; платим большее из гарантии и заработка
 */
function GuaranteeNote({ g }: { g: Guarantee }) {
  const pad = (h: number) => `${String(h).padStart(2, '0')}:00`;
  const time = `${Math.floor(g.minutes / 60)} ч${g.minutes % 60 ? ` ${g.minutes % 60} мин` : ''}`;
  let text: string;
  if (g.missed) {
    text = `Гарантия ${tenge(g.rate)}/ч сегодня не действует: не забраны назначенные заказы больше ${g.maxMissed} раз.`;
  } else if (!g.graph) {
    text = `Гарантия ${tenge(g.rate)}/ч — только в часы графика. Сегодня вас нет в графике: оплата за доставки.`;
  } else {
    text =
      `Гарантия ${tenge(g.rate)}/ч с ${pad(g.graph.startHour)} до ${pad(g.graph.endHour)}. ` +
      `В очереди по графику ${time} — не меньше ${tenge(g.guaranteed)}, за доставки ${tenge(g.earned)}. ` +
      'Заплатим большее. Время вне очереди не считается.';
  }
  return <div className="mb-3 rounded-xl bg-emerald-50 px-3 py-2 text-sm text-emerald-900 dark:bg-emerald-950 dark:text-emerald-200">💰 {text}</div>;
}

function Shell({ children }: { children: React.ReactNode }) {
  return (
    <div
      className="fixed inset-0 z-50 overflow-y-auto p-4"
      style={{
        background: 'var(--tg-theme-secondary-bg-color, #f4f4f5)',
        color: 'var(--tg-theme-text-color, #111)',
      }}
    >
      <style>{`
        .btn-primary { display:block; width:100%; border-radius:14px; padding:14px; font-weight:700; font-size:18px;
          background: var(--tg-theme-button-color, #2481cc); color: var(--tg-theme-button-text-color, #fff); }
        .btn-primary:disabled { opacity:.5 }
        .btn-secondary { display:block; text-align:center; border-radius:12px; padding:12px; font-weight:600;
          background: var(--tg-theme-secondary-bg-color, #eee); color: var(--tg-theme-link-color, #2481cc); }
        .btn-link { display:block; width:100%; padding:8px; font-size:14px; color: var(--tg-theme-hint-color, #888); }
      `}</style>
      <div className="mx-auto max-w-md">{children}</div>
    </div>
  );
}

function Card({ children, tone }: { children: React.ReactNode; tone?: 'warn' | 'accent' }) {
  const ring =
    tone === 'warn' ? 'ring-2 ring-amber-400' : tone === 'accent' ? 'ring-2 ring-emerald-500' : '';
  return (
    <div
      className={`mb-3 rounded-2xl p-4 ${ring}`}
      style={{ background: 'var(--tg-theme-bg-color, #fff)' }}
    >
      {children}
    </div>
  );
}

/**
 * Кнопка-ползунок: срабатывает, только если протянуть кружок почти до
 * конца. Отпустил раньше — кружок возвращается, ничего не происходит.
 * С клавиатуры — Enter или пробел на кружке.
 */
function SlideButton({
  label,
  disabled,
  onComplete,
}: {
  label: string;
  disabled?: boolean;
  onComplete: () => void;
}) {
  const track = useRef<HTMLDivElement>(null);
  const start = useRef<{ x: number; max: number } | null>(null);
  const [dx, setDx] = useState(0);
  const [dragging, setDragging] = useState(false);
  const THUMB = 56;
  const PAD = 4;

  // Ползунок стоит в начале, пока действие недоступно
  useEffect(() => {
    if (disabled) setDx(0);
  }, [disabled]);

  function finish() {
    tg()?.HapticFeedback?.impactOccurred('medium');
    onComplete();
    // Если сканер закрыли без кода, ползунок должен быть готов снова
    setTimeout(() => setDx(0), 400);
  }

  return (
    <div
      ref={track}
      className="relative select-none overflow-hidden rounded-full"
      style={{
        height: THUMB + PAD * 2,
        background: 'var(--tg-theme-button-color, #2481cc)',
        color: 'var(--tg-theme-button-text-color, #fff)',
        opacity: disabled ? 0.45 : 1,
      }}
    >
      <div
        className="pointer-events-none absolute inset-0 flex items-center justify-center text-lg font-bold"
        style={{ paddingLeft: THUMB, opacity: Math.max(1 - dx / 160, 0.15) }}
      >
        {label}
      </div>
      <button
        type="button"
        aria-label={label}
        disabled={disabled}
        className="absolute flex items-center justify-center rounded-full text-2xl font-black shadow"
        style={{
          top: PAD,
          left: PAD,
          width: THUMB,
          height: THUMB,
          transform: `translateX(${dx}px)`,
          transition: dragging ? 'none' : 'transform 200ms ease-out',
          background: 'var(--tg-theme-button-text-color, #fff)',
          color: 'var(--tg-theme-button-color, #2481cc)',
          touchAction: 'none',
        }}
        onPointerDown={(e) => {
          if (disabled || !track.current) return;
          e.currentTarget.setPointerCapture(e.pointerId);
          start.current = { x: e.clientX - dx, max: track.current.clientWidth - THUMB - PAD * 2 };
          setDragging(true);
        }}
        onPointerMove={(e) => {
          if (!start.current) return;
          setDx(Math.min(Math.max(e.clientX - start.current.x, 0), start.current.max));
        }}
        onPointerUp={(e) => {
          const s = start.current;
          start.current = null;
          setDragging(false);
          if (!s) return;
          const pos = Math.min(Math.max(e.clientX - s.x, 0), s.max);
          if (pos >= s.max * 0.85) {
            setDx(s.max);
            finish();
          } else {
            setDx(0);
          }
        }}
        onPointerCancel={() => {
          start.current = null;
          setDragging(false);
          setDx(0);
        }}
        onKeyDown={(e) => {
          if (disabled || (e.key !== 'Enter' && e.key !== ' ')) return;
          e.preventDefault();
          finish();
        }}
        // Клик без протягивания ничего не делает — в этом смысл ползунка
        onClick={(e) => e.preventDefault()}
      >
        →
      </button>
    </div>
  );
}

/**
 * Очередь у раздачи, как у Додо: кто ждёт (с номером), кто в пути (с
 * минутами), кто на паузе. Каждый видит, что заказы идут по порядку.
 */
function QueueStrip({ queue, photos }: { queue: Queue; photos: Record<string, string> }) {
  const groups: { title: string; people: { p: QueuePerson; badge: string }[] }[] = [
    {
      title: 'Ждут',
      people: queue.waiting.map((p, i) => ({ p, badge: String(i + 1) })),
    },
    {
      title: 'В пути',
      people: queue.onWay.map((p) => ({
        p,
        badge:
          p.state === 'RETURNING'
            ? 'назад'
            : p.state === 'ASSIGNED'
              ? 'берёт'
              : `${p.minutes ?? 0} мин`,
      })),
    },
    {
      title: 'Пауза',
      people: queue.pause.map((p) => ({
        p,
        badge: p.minutesLeft !== null ? `${p.minutesLeft} мин` : '',
      })),
    },
  ].filter((g) => g.people.length > 0);
  if (groups.length === 0) return null;

  return (
    <div
      className="-mx-4 mb-3 flex gap-4 overflow-x-auto px-4 pb-1"
      style={{ scrollbarWidth: 'none' }}
    >
      {groups.map((g) => (
        <div key={g.title} className="shrink-0">
          <div className="mb-1 text-xs font-semibold uppercase opacity-50">{g.title}</div>
          <div className="flex gap-2">
            {g.people.map(({ p, badge }) => (
              <div key={p.id} className="flex w-14 flex-col items-center">
                <div className="relative">
                  <Avatar name={p.name} src={photos[p.id]} me={p.me} />
                  {badge && (
                    <span
                      className="absolute -bottom-1 left-1/2 -translate-x-1/2 whitespace-nowrap rounded-full px-1.5 text-[11px] font-bold leading-4"
                      style={{
                        background: p.me
                          ? 'var(--tg-theme-button-color, #2481cc)'
                          : 'var(--tg-theme-bg-color, #fff)',
                        color: p.me
                          ? 'var(--tg-theme-button-text-color, #fff)'
                          : 'var(--tg-theme-text-color, #111)',
                      }}
                    >
                      {badge}
                    </span>
                  )}
                </div>
                <div className="mt-1.5 w-full truncate text-center text-xs">
                  {p.me ? 'Вы' : p.name.split(' ')[0]}
                </div>
              </div>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}

function Avatar({ name, src, me }: { name: string; src?: string; me: boolean }) {
  const ring = me
    ? { boxShadow: '0 0 0 3px var(--tg-theme-button-color, #2481cc)' }
    : {};
  if (src) {
    return (
      // eslint-disable-next-line @next/next/no-img-element
      <img src={src} alt={name} className="h-12 w-12 rounded-full object-cover" style={ring} />
    );
  }
  const initials = name
    .split(' ')
    .map((w) => w.charAt(0))
    .join('')
    .slice(0, 2);
  return (
    <div
      className="flex h-12 w-12 items-center justify-center rounded-full text-base font-bold"
      style={{
        background: 'var(--tg-theme-bg-color, #fff)',
        color: 'var(--tg-theme-hint-color, #888)',
        ...ring,
      }}
    >
      {initials}
    </div>
  );
}
