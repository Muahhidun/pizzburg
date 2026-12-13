'use client';

import { RefundChoice, isPaidOnline, refundPayload, type RefundMode } from '@/lib/refund-choice';
import { useCallback, useEffect, useState } from 'react';
import {
  AdminCancelReason,
  AdminOrder,
  AdminProfile,
  OrdersResponse,
  api,
  formatTenge,
  todayLocal,
} from '@/lib/api';

const STATUS_RU: Record<string, string> = {
  NEW: 'Новый',
  ACCEPTED: 'Принят',
  COOKING: 'Готовится',
  READY: 'Готов',
  ON_WAY: 'В пути',
  DELIVERED: 'Доставлен',
  CANCELLED: 'Отменён',
};

const PAY_RU: Record<string, string> = {
  CASH: 'Наличные',
  CARD_ON_DELIVERY: 'Карта курьеру',
  KASPI_ONLINE: 'Kaspi онлайн',
};

const PAYMENT_STATUS_RU: Record<string, string> = {
  PENDING: 'ожидается оплата',
  PAID: 'оплачено',
  REFUND_PENDING: 'возврат выполняется',
  PARTIALLY_REFUNDED: 'частично возвращено',
  REFUNDED: 'возвращено полностью',
  REFUND_FAILED: 'возврат требует внимания',
  NOT_REQUIRED: 'оплата при получении',
};

/** Операция оплаты Kaspi — по-русски, а не кодом */
const ATTEMPT_RU: Record<string, string> = {
  CREATED: 'создаётся',
  QR_TOKEN_CREATED: 'ссылка на оплату создана',
  WAIT: 'клиент открыл оплату в Kaspi',
  PROCESSED: 'оплачено',
  ERROR: 'не оплачено',
  EXPIRED: 'ссылка истекла',
};

const REFUND_STATUS_RU: Record<string, string> = {
  PENDING: 'в очереди',
  PROCESSING: 'выполняется',
  RETRY_PENDING: 'будет повторён',
  SUCCEEDED: 'выполнен',
  FAILED: 'нужен ручной повтор',
};

const PART_RU: Record<string, string> = {
  NEW: 'новый',
  ACCEPTED: 'принят',
  REJECTED: 'отклонён',
};

/**
 * Что написать про часть заказа.
 *
 * `PENDING` — заказ ещё ждёт конца окна отмены и на планшет не уходил.
 * Раньше в этом случае писали «отправлен», и отменённый в окно заказ
 * выглядел так, будто чек лежит в кассе, хотя его там не было никогда.
 */
function partLabel(part: { status: string; posterStatus: string | null }) {
  if (part.status === 'PENDING') return 'ещё не отправлен';
  if (part.status === 'VOID') return 'снята: позиций не осталось';
  if (part.status === 'FAILED') return 'ошибка отправки';
  return PART_RU[part.posterStatus ?? ''] ?? 'отправлен';
}

export default function OrdersPage() {
  const [date, setDate] = useState(todayLocal);
  const [data, setData] = useState<OrdersResponse | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  // Ссылка «№114» из Телеграма или из обращений: сначала находим день
  // этого заказа, потом живая лента идёт уже за этот день
  const [focus, setFocus] = useState<number | null>(null);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    const n = Number(new URLSearchParams(window.location.search).get('n'));
    if (!Number.isInteger(n) || n <= 0) {
      setReady(true);
      return;
    }
    (async () => {
      // Кассиру лента «Заказы» закрыта — его заказ ждёт в «Кассе»
      const me = await api.get<AdminProfile>('/admin/auth/me').catch(() => null);
      if (me?.role === 'CASHIER') {
        window.location.replace(`/cashier?n=${n}`);
        return;
      }
      try {
        const res = await api.get<OrdersResponse>(`/admin/orders?number=${n}`);
        const hit = res.orders.find((o) => o.number === n);
        setDate(res.date);
        setData(res);
        if (hit) {
          setOpen(hit.id);
          setFocus(n);
        }
      } finally {
        setReady(true);
      }
    })();
  }, []);

  useEffect(() => {
    if (focus === null) return;
    document.getElementById(`order-${focus}`)?.scrollIntoView({ block: 'start' });
  }, [focus]);

  const load = useCallback(async () => {
    setData(await api.get<OrdersResponse>(`/admin/orders?date=${date}`));
  }, [date]);

  useEffect(() => {
    if (!ready) return;
    load();
    const t = setInterval(load, 15000); // живая лента
    return () => clearInterval(t);
  }, [load, ready]);

  return (
    <div>
      <div className="mb-5 flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold">Заказы</h1>
          {data && (
            <p className="text-sm text-neutral-500">
              {data.total} заказов · выручка {formatTenge(data.revenue)}
            </p>
          )}
        </div>
        <input
          type="date"
          value={date}
          onChange={(e) => setDate(e.target.value)}
          className="rounded-xl border border-black/10 bg-transparent px-3 py-2 text-sm dark:border-white/15"
        />
      </div>

      {!data && <p className="text-neutral-500">Загрузка…</p>}
      {data?.orders.length === 0 && (
        <p className="rounded-2xl bg-white p-8 text-center text-neutral-500 dark:bg-neutral-900">
          За этот день заказов нет
        </p>
      )}

      <ul className="space-y-2">
        {data?.orders.map((o) => (
          <li
            key={o.id}
            id={`order-${o.number}`}
            className={`scroll-mt-20 rounded-2xl bg-white shadow-sm dark:bg-neutral-900 ${
              focus === o.number ? 'ring-2 ring-sky-400' : ''
            }`}
          >
            <button
              onClick={() => setOpen(open === o.id ? null : o.id)}
              className="flex w-full flex-wrap items-center gap-x-3 gap-y-1 p-4 text-left"
            >
              <span className="font-semibold">№{o.number}</span>
              <span className="text-sm text-neutral-500">
                {new Date(o.createdAt).toLocaleTimeString('ru-RU', {
                  hour: '2-digit',
                  minute: '2-digit',
                })}
              </span>
              <span className="rounded-lg bg-black/5 px-2 py-0.5 text-xs dark:bg-white/10">
                {o.type === 'DELIVERY' ? 'Доставка' : 'Самовывоз'}
              </span>
              <span className="text-sm">
                {o.customer?.name ?? 'Без имени'} · {o.customer?.phone}
              </span>
              {/* Сигнал о перезаказе: решает оператор, автоматики нет */}
              {o.otherActiveOrders?.length > 0 && (
                <span
                  title={`Другие живые заказы этого клиента: №${o.otherActiveOrders.join(', №')}`}
                  className="rounded-lg bg-sky-50 px-2 py-0.5 text-xs text-sky-700 dark:bg-sky-950 dark:text-sky-300"
                >
                  ещё №{o.otherActiveOrders.join(', №')}
                </span>
              )}
              <span className="ml-auto flex items-center gap-2">
                {o.parts.map((p) => (
                  <span
                    key={p.department}
                    className={`rounded-lg px-2 py-0.5 text-xs ${
                      p.posterStatus === 'ACCEPTED'
                        ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300'
                        : p.posterStatus === 'REJECTED' || p.status === 'FAILED'
                          ? 'bg-red-50 text-red-700 dark:bg-red-950 dark:text-red-300'
                          : 'bg-amber-50 text-amber-700 dark:bg-amber-950 dark:text-amber-300'
                    }`}
                  >
                    {p.department}: {partLabel(p)}
                  </span>
                ))}
                <span className="font-semibold">{formatTenge(o.total)}</span>
              </span>
            </button>

            {open === o.id && <OrderDetails order={o} onRefresh={load} />}
          </li>
        ))}
      </ul>
    </div>
  );
}

/**
 * Деньги Kaspi одной строкой: сколько списали, сколько вернули и сколько
 * осталось у нас. Раньше здесь был только статус «возвращено полностью» —
 * по заказу №1418 он означал «вернули 2 517 ₸ из 10 977 ₸».
 */
function MoneySummary({ order }: { order: AdminOrder }) {
  if (!order.payment || order.payment.status !== 'PROCESSED') {
    return (
      <p className="text-neutral-500">
        Деньги: {PAYMENT_STATUS_RU[order.paymentStatus] ?? order.paymentStatus}
      </p>
    );
  }
  const paid = order.payment.amount;
  const back = order.payment.refunds
    .filter((r) => r.status === 'SUCCEEDED')
    .reduce((sum, r) => sum + r.amount, 0);
  const inFlight = order.payment.refunds
    .filter((r) => ['PENDING', 'PROCESSING', 'RETRY_PENDING'].includes(r.status))
    .reduce((sum, r) => sum + r.amount, 0);
  const failed = order.payment.refunds.some((r) => r.status === 'FAILED');
  const kept = paid - back - inFlight;
  // Сколько должно остаться у нас: отменённый — ничего, живой — его сумма
  const due = order.status === 'CANCELLED' ? 0 : order.total;
  const owed = kept - due;
  return (
    <div className="text-neutral-500">
      <p>
        Деньги: Kaspi списал {formatTenge(paid)}
        {back > 0 && <> · вернули {formatTenge(back)}</>}
        {inFlight > 0 && <span className="text-amber-600"> · возвращаем {formatTenge(inFlight)}</span>}
      </p>
      {failed && <p className="font-medium text-red-600">Возврат не прошёл — нажмите «Повторить» ниже</p>}
      {owed > 0 && (
        <p className="font-medium text-red-600">
          Недовозврат клиенту: {formatTenge(owed)} — оформите возврат ниже
        </p>
      )}
      {owed === 0 && back > 0 && inFlight === 0 && (
        <p className="text-emerald-600">
          {order.status === 'CANCELLED' ? 'Клиенту вернули всё' : 'Разница за отсутствующие позиции возвращена'}
        </p>
      )}
    </div>
  );
}

function OrderDetails({ order, onRefresh }: { order: AdminOrder; onRefresh: () => void }) {
  const [busy, setBusy] = useState(false);
  const addr = order.address as Record<string, string> | null;
  const missing = order.items
    .filter((i) => i.isUnavailable && !i.isGift)
    .reduce((sum, i) => sum + i.price * i.qty, 0);

  async function syncStatus() {
    setBusy(true);
    try {
      await api.post(`/orders/by-id/${order.id}/sync-status`);
      onRefresh();
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="border-t border-black/5 px-4 pb-4 pt-3 text-sm dark:border-white/10">
      <OrderTimeline orderId={order.id} />
      <div className="grid gap-4 sm:grid-cols-2">
        <div>
          <h3 className="mb-1.5 font-medium">Состав</h3>
          <ul className="space-y-1">
            {order.items.map((i, idx) => (
              <li key={idx} className="flex justify-between gap-2">
                <span
                  className={
                    i.isUnavailable
                      ? 'text-neutral-400'
                      : i.isGift
                        ? 'text-emerald-600 dark:text-emerald-400'
                        : ''
                  }
                >
                  <span className={i.isUnavailable ? 'line-through' : ''}>
                    {i.name} × {i.qty}
                  </span>
                  {i.isUnavailable && ' — не было в наличии'}
                  {i.isGift && ' — подарок по акции'}
                </span>
                <span className={`shrink-0 text-neutral-500 ${i.isUnavailable ? 'line-through opacity-60' : ''}`}>
                  {i.isGift ? '0 ₸' : formatTenge(i.price * i.qty)}
                </span>
              </li>
            ))}
          </ul>
          <div className="mt-2 space-y-0.5 border-t border-black/5 pt-2 text-neutral-500 dark:border-white/10">
            {missing > 0 ? (
              <>
                <div className="flex justify-between">
                  <span>Заказано</span>
                  <span>{formatTenge(order.subtotal + missing)}</span>
                </div>
                <div className="flex justify-between">
                  <span>Не было в наличии</span>
                  <span>−{formatTenge(missing)}</span>
                </div>
                <div className="flex justify-between">
                  <span>Товары к оплате</span>
                  <span>{formatTenge(order.subtotal)}</span>
                </div>
              </>
            ) : (
              <div className="flex justify-between">
                <span>Товары</span>
                <span>{formatTenge(order.subtotal)}</span>
              </div>
            )}
            {order.deliveryFee > 0 && (
              <div className="flex justify-between">
                <span>Доставка</span>
                <span>{formatTenge(order.deliveryFee)}</span>
              </div>
            )}
            {order.discount - order.pointsSpent > 0 && (
              <div className="flex justify-between text-emerald-600 dark:text-emerald-400">
                <span>Выгода клиента по акции</span>
                <span>{formatTenge(order.discount - order.pointsSpent)}</span>
              </div>
            )}
            {order.pointsSpent > 0 && (
              <div className="flex justify-between text-sky-600 dark:text-sky-400">
                <span>
                  Оплачено баллами
                  {order.status === 'CANCELLED' && (
                    <span className="text-neutral-400"> (вернулись при отмене)</span>
                  )}
                </span>
                <span>−{formatTenge(order.pointsSpent)}</span>
              </div>
            )}
            <div className="flex justify-between font-semibold text-black dark:text-white">
              <span>{order.status === 'CANCELLED' ? 'Сумма заказа (отменён)' : 'К оплате'}</span>
              <span>{formatTenge(order.total)}</span>
            </div>
            {order.discount - order.pointsSpent > 0 && (
              <p className="pt-1 text-xs text-neutral-400">
                Подарок уходит в кассу полной ценой и закрывается «Личной
                интеграцией» — выручка смены сходится.
              </p>
            )}
          </div>
        </div>

        <div className="space-y-1.5">
          <h3 className="font-medium">Детали</h3>
          <p className="text-neutral-500">Оплата: {PAY_RU[order.paymentMethod]}</p>
          {order.paymentMethod === 'KASPI_ONLINE' && <MoneySummary order={order} />}
          <p className="text-neutral-500">Статус: {STATUS_RU[order.status] ?? order.status}</p>
          {order.pointsEarned > 0 && (
            <p className="text-emerald-600">Начислено: {order.pointsEarned} баллов</p>
          )}
          {order.scheduledAt && (
            <p className="text-neutral-500">
              Предзаказ на{' '}
              {new Date(order.scheduledAt).toLocaleString('ru-RU', {
                day: '2-digit',
                month: '2-digit',
                hour: '2-digit',
                minute: '2-digit',
              })}
            </p>
          )}
          {addr && (
            <p className="text-neutral-500">
              Адрес: {addr.street}, {addr.house}
              {addr.flat && `, кв. ${addr.flat}`}
              {addr.entrance && `, подъезд ${addr.entrance}`}
              {addr.floor && `, этаж ${addr.floor}`}
            </p>
          )}
          {order.comment && <p className="text-neutral-500">Комментарий: {order.comment}</p>}
          <div className="pt-1">
            {order.parts.map((p) => (
              <p key={p.department} className="text-neutral-500">
                {p.department}: чек №{p.posterOrderId ?? '—'} ·{' '}
                {partLabel(p)}
                {/* У снятой части это пояснение, а не ошибка */}
                {p.error &&
                  (p.status === 'VOID' ? (
                    <span> · {p.error}</span>
                  ) : (
                    <span className="text-red-600"> · ошибка: {p.error}</span>
                  ))}
              </p>
            ))}
          </div>
          <button
            onClick={syncStatus}
            disabled={busy}
            className="mt-1 rounded-lg border border-black/10 px-3 py-1.5 text-xs hover:bg-black/5 disabled:opacity-50 dark:border-white/15 dark:hover:bg-white/10"
          >
            {busy ? 'Обновляем…' : '↻ Обновить статусы с планшетов'}
          </button>
          <StatusActions order={order} onRefresh={onRefresh} />
          <PaymentPanel order={order} onRefresh={onRefresh} />
        </div>
      </div>
    </div>
  );
}

function PaymentPanel({
  order,
  onRefresh,
}: {
  order: AdminOrder;
  onRefresh: () => void;
}) {
  const [amount, setAmount] = useState('');
  const [reason, setReason] = useState('Возврат по заказу');
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  if (order.paymentMethod !== 'KASPI_ONLINE') return null;
  // Остаток к возврату: оплачено минус всё, что уже вернули или
  // возвращаем. Подсказка «пусто = полная сумма» врала после частичного
  // возврата — сервер всё равно вернул бы только остаток.
  const paid = order.payment?.amount ?? order.total;
  const refunded = (order.payment?.refunds ?? [])
    .filter((r) => r.status !== 'FAILED')
    .reduce((sum, r) => sum + r.amount, 0);
  const remaining = Math.max(paid - refunded, 0);
  // REFUNDED тоже: до 13.12.2026 «полный» возврат считался от уменьшенной
  // суммы заказа, и у таких заказов деньги остались у нас при этом статусе.
  const canRefund =
    ['PAID', 'PARTIALLY_REFUNDED', 'REFUNDED'].includes(order.paymentStatus) && remaining > 0;

  async function refund() {
    const parsed = amount.trim() ? Number(amount) : undefined;
    if (parsed != null && (!Number.isInteger(parsed) || parsed <= 0)) {
      setError('Укажите целую сумму больше нуля');
      return;
    }
    if (parsed != null && parsed > remaining) {
      setError(`Вернуть можно не больше ${formatTenge(remaining)}`);
      return;
    }
    const label =
      parsed == null
        ? `возврат остатка ${formatTenge(remaining)}`
        : `возврат ${formatTenge(parsed)}`;
    if (!window.confirm(`Подтвердить ${label} по заказу №${order.number}?`)) return;
    setBusy('refund');
    setError(null);
    try {
      await api.post(`/admin/orders/${order.id}/refund`, {
        ...(parsed != null ? { amount: parsed } : {}),
        reason: reason.trim() || 'Возврат по заказу',
        idempotencyKey: crypto.randomUUID(),
      });
      setAmount('');
      onRefresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  }

  async function retry(refundId: string) {
    setBusy(refundId);
    setError(null);
    try {
      await api.post(`/admin/refunds/${refundId}/retry`);
      onRefresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="mt-3 rounded-xl border border-black/10 p-3 dark:border-white/15">
      <p className="font-medium">Kaspi: платежи и возвраты</p>
      {order.payment ? (
        <>
          <p className="mt-1 text-xs text-neutral-500">
            Операция: {ATTEMPT_RU[order.payment.status] ?? order.payment.status} ·{' '}
            {formatTenge(order.payment.amount)}
          </p>
          {order.payment.errorMessage && (
            <p className="mt-1 text-xs text-red-600">
              {/* Старые записи хранят «Kaspi отклонил платёж» — на деле
                  клиент просто не оплатил: закрыл окно или ссылка истекла */}
              {order.payment.errorMessage === 'Kaspi отклонил платёж'
                ? 'Оплата не завершена: клиент не оплатил или ссылка Kaspi истекла'
                : order.payment.errorMessage}
            </p>
          )}
          {order.payment.refunds.length > 0 && (
            <ul className="mt-2 space-y-1 text-xs">
              {order.payment.refunds.map((refund) => (
                <li key={refund.id} className="rounded-lg bg-black/5 p-2 dark:bg-white/5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span>
                      {formatTenge(refund.amount)} ·{' '}
                      {REFUND_STATUS_RU[refund.status] ?? refund.status}
                    </span>
                    {refund.status === 'FAILED' && (
                      <button
                        onClick={() => retry(refund.id)}
                        disabled={busy !== null}
                        className="rounded-md border border-red-300 px-2 py-1 text-red-600 disabled:opacity-50"
                      >
                        {busy === refund.id ? 'Повторяем…' : 'Повторить'}
                      </button>
                    )}
                  </div>
                  {refund.lastError && (
                    <p className="mt-1 text-red-600">{refund.lastError}</p>
                  )}
                </li>
              ))}
            </ul>
          )}
        </>
      ) : (
        <p className="mt-1 text-xs text-neutral-500">Операция Kaspi ещё не создана</p>
      )}

      {canRefund && (
        <div className="mt-3 space-y-2">
          <div className="grid gap-2 sm:grid-cols-2">
            <input
              type="number"
              min="1"
              max={remaining}
              step="1"
              value={amount}
              onChange={(event) => setAmount(event.target.value)}
              placeholder={`Сумма; пусто = ${remaining}`}
              className="rounded-lg border border-black/10 bg-transparent px-2 py-1.5 text-xs dark:border-white/15"
            />
            <input
              value={reason}
              maxLength={300}
              onChange={(event) => setReason(event.target.value)}
              placeholder="Причина возврата"
              className="rounded-lg border border-black/10 bg-transparent px-2 py-1.5 text-xs dark:border-white/15"
            />
          </div>
          <button
            onClick={refund}
            disabled={busy !== null}
            className="rounded-lg border border-red-300 px-3 py-1.5 text-xs text-red-600 disabled:opacity-50"
          >
            {busy === 'refund' ? 'Возвращаем…' : 'Оформить возврат'}
          </button>
        </div>
      )}
      {error && <p className="mt-2 text-xs text-red-600">{error}</p>}
    </div>
  );
}

const NEXT_STATUS: Record<string, { value: string; label: string }[]> = {
  NEW: [
    { value: 'ACCEPTED', label: 'Принять' },
    { value: 'CANCELLED', label: 'Отменить' },
  ],
  ACCEPTED: [
    { value: 'COOKING', label: 'Готовится' },
    { value: 'READY', label: 'Готов' },
    { value: 'ON_WAY', label: 'В пути' },
    { value: 'DELIVERED', label: 'Доставлен' },
    { value: 'CANCELLED', label: 'Отменить' },
  ],
  COOKING: [
    { value: 'READY', label: 'Готов' },
    { value: 'ON_WAY', label: 'В пути' },
    { value: 'DELIVERED', label: 'Доставлен' },
    { value: 'CANCELLED', label: 'Отменить' },
  ],
  READY: [
    { value: 'ON_WAY', label: 'В пути' },
    { value: 'DELIVERED', label: 'Выдан / доставлен' },
    { value: 'CANCELLED', label: 'Отменить' },
  ],
  ON_WAY: [
    { value: 'DELIVERED', label: 'Доставлен' },
    { value: 'CANCELLED', label: 'Отменить' },
  ],
};

function StatusActions({ order, onRefresh }: { order: AdminOrder; onRefresh: () => void }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [cancelling, setCancelling] = useState(false);
  const options = NEXT_STATUS[order.status] ?? [];
  if (options.length === 0) return null;

  async function update(status: string) {
    // Отмена идёт не через смену статуса, а отдельным окном: без причины
    // из справочника отчёт по отменам не сгруппировать.
    if (status === 'CANCELLED') {
      setCancelling(true);
      return;
    }
    setBusy(status);
    try {
      await api.patch(`/admin/orders/${order.id}/status`, { status });
      onRefresh();
    } finally {
      setBusy(null);
    }
  }

  return (
    <>
      <div className="mt-2 flex flex-wrap gap-1.5">
        {options.map((option) => (
          <button
            key={option.value}
            onClick={() => update(option.value)}
            disabled={busy !== null}
            className={`rounded-lg px-3 py-1.5 text-xs disabled:opacity-50 ${
              option.value === 'DELIVERED'
                ? 'bg-emerald-600 text-white'
                : option.value === 'CANCELLED'
                  ? 'border border-red-300 text-red-600'
                  : 'border border-black/10 dark:border-white/15'
            }`}
          >
            {busy === option.value ? 'Сохраняем…' : option.label}
          </button>
        ))}
      </div>
      {cancelling && (
        <CancelDialog
          order={order}
          onClose={() => setCancelling(false)}
          onDone={() => {
            setCancelling(false);
            onRefresh();
          }}
        />
      )}
    </>
  );
}

function CancelDialog({
  order,
  onClose,
  onDone,
}: {
  order: AdminOrder;
  onClose: () => void;
  onDone: () => void;
}) {
  const [reasons, setReasons] = useState<AdminCancelReason[] | null>(null);
  const [reasonId, setReasonId] = useState('');
  const [comment, setComment] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const paid = isPaidOnline(order);
  const [refundMode, setRefundMode] = useState<RefundMode>('FULL');
  const [refundAmount, setRefundAmount] = useState('');

  useEffect(() => {
    api
      .get<AdminCancelReason[]>('/admin/cancel-reasons')
      // Оператору доступны все активные причины, включая внутренние
      .then((list) => setReasons(list.filter((r) => r.isActive)))
      .catch((e) => setError(e.message));
  }, []);

  async function submit() {
    const refund = refundPayload(paid, refundMode, refundAmount, order.total);
    if ('error' in refund) {
      setError(refund.error);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await api.patch(`/admin/orders/${order.id}/cancel`, {
        reasonId,
        ...(comment.trim() ? { comment: comment.trim() } : {}),
        ...refund.body,
      });
      onDone();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
      <div className="w-full max-w-md rounded-2xl bg-white p-5 dark:bg-neutral-900">
        <h3 className="text-lg font-semibold">Отмена заказа №{order.number}</h3>
        <p className="mt-1 text-sm text-neutral-500">
          {formatTenge(order.total)} · причина попадёт в отчёт по отменам
        </p>

        {error && <p className="mt-3 text-sm text-red-600">{error}</p>}

        <div className="mt-4 max-h-64 space-y-1 overflow-y-auto">
          {reasons === null ? (
            <p className="text-sm text-neutral-500">Загружаем причины…</p>
          ) : (
            reasons.map((r) => (
              <label
                key={r.id}
                className="flex cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-sm hover:bg-black/5 dark:hover:bg-white/10"
              >
                <input
                  type="radio"
                  name={`cancel-${order.id}`}
                  checked={reasonId === r.id}
                  onChange={() => setReasonId(r.id)}
                />
                <span>{r.label}</span>
                {!r.availableToCustomer && (
                  <span className="text-xs text-neutral-400">внутренняя</span>
                )}
              </label>
            ))
          )}
        </div>

        <textarea
          value={comment}
          onChange={(e) => setComment(e.target.value)}
          maxLength={300}
          rows={2}
          placeholder="Комментарий (необязательно)"
          className="mt-3 w-full rounded-lg border border-black/10 px-3 py-2 text-sm dark:border-white/15 dark:bg-neutral-800"
        />
        {paid && (
          <RefundChoice
            total={order.total}
            mode={refundMode}
            onMode={setRefundMode}
            amount={refundAmount}
            onAmount={setRefundAmount}
          />
        )}

        <div className="mt-4 flex justify-end gap-2">
          <button
            onClick={onClose}
            disabled={busy}
            className="rounded-lg border border-black/10 px-3 py-1.5 text-sm disabled:opacity-50 dark:border-white/15"
          >
            Не отменять
          </button>
          <button
            onClick={submit}
            disabled={busy || !reasonId}
            className="rounded-lg bg-red-600 px-3 py-1.5 text-sm text-white disabled:opacity-50"
          >
            {busy ? 'Отменяем…' : 'Отменить заказ'}
          </button>
        </div>
      </div>
    </div>
  );
}

type TimelineEntry = { at: string; title: string; note?: string };

/** Хронология заказа: кто и во сколько (Дом, 06.12.2026) */
function OrderTimeline({ orderId }: { orderId: string }) {
  const [items, setItems] = useState<TimelineEntry[] | null>(null);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!open || items) return;
    api.get<TimelineEntry[]>(`/admin/orders/${orderId}/timeline`).then(setItems).catch(() => setItems([]));
  }, [open, items, orderId]);
  return (
    <div className="mb-3">
      <button onClick={() => setOpen(!open)} className="text-sm font-medium text-sky-700 dark:text-sky-400">
        {open ? '▾' : '▸'} Хронология заказа
      </button>
      {open && (
        <ol className="mt-2 space-y-1 border-l border-black/10 pl-3 dark:border-white/15">
          {items === null && <li className="text-neutral-500">Загрузка…</li>}
          {items?.length === 0 && <li className="text-neutral-500">Событий нет</li>}
          {items?.map((e, i) => (
            <li key={i} className="flex gap-3">
              <span className="w-12 shrink-0 tabular-nums text-neutral-500">
                {new Date(e.at).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })}
              </span>
              <span>
                {e.title}
                {e.note && <span className="text-neutral-500"> · {e.note}</span>}
              </span>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}
