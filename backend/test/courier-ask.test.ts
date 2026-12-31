import assert from 'node:assert/strict';
import test from 'node:test';
import { courierAsk } from '../src/couriers/courier-alerts.service';
import { COURIER_DEFAULTS } from '../src/couriers/courier-settings';

/**
 * Вопросы курьеру (Дом, 28.11.2026): «Я на месте» — запасная кнопка.
 * На 18-й минуте бот спрашивает «вы у клиента?», после «ещё везу» — снова
 * через 7 минут, после «на месте» — «ещё ждёте?» через 10.
 */
const NOW = new Date('2026-11-28T13:00:00Z');
const ago = (m: number) => new Date(NOW.getTime() - m * 60_000);
const task = (over: Record<string, unknown> = {}) => ({
  kind: 'DELIVERY' as const,
  status: 'PICKED_UP' as const,
  createdAt: ago(40),
  pickedUpAt: ago(18),
  order: { createdAt: ago(40), scheduledAt: null },
  ...over,
});
const ask = (t: any, events: { type: string; at: Date }[] = []) => courierAsk(t, events, COURIER_DEFAULTS, NOW);

test('идеальный путь: до 18-й минуты курьера не трогаем', () => {
  assert.equal(ask(task({ pickedUpAt: ago(17) })), null);
  assert.equal(ask(task()), 'WHERE');
});

test('спросили — второй раз не спрашиваем, пока нет ответа', () => {
  assert.equal(ask(task({ pickedUpAt: ago(30) }), [{ type: 'ASK_WHERE', at: ago(12) }]), null);
});

test('«Ещё везу» — снова через 7 минут', () => {
  const ev = [
    { type: 'ASK_WHERE', at: ago(12) },
    { type: 'STILL_ON_WAY', at: ago(6) },
  ];
  assert.equal(ask(task({ pickedUpAt: ago(30) }), ev), null);
  assert.equal(ask(task({ pickedUpAt: ago(30) }), [ev[0], { type: 'STILL_ON_WAY', at: ago(7) }]), 'WHERE');
});

test('«Я на месте» — через 10 минут «ещё ждёте?», после «ещё жду» — снова через 10', () => {
  assert.equal(ask(task({ pickedUpAt: ago(30) }), [{ type: 'ARRIVED', at: ago(9) }]), null);
  assert.equal(ask(task({ pickedUpAt: ago(30) }), [{ type: 'ARRIVED', at: ago(10) }]), 'WAITING');
  const asked = [
    { type: 'ARRIVED', at: ago(15) },
    { type: 'ASK_WAITING', at: ago(5) },
  ];
  assert.equal(ask(task({ pickedUpAt: ago(30) }), asked), null);
  // Спросили через 10 минут, ответил «ещё жду» — следующий вопрос через 10 после ответа
  const answered = [
    { type: 'ARRIVED', at: ago(25) },
    { type: 'ASK_WAITING', at: ago(15) },
    { type: 'STILL_WAITING', at: ago(9) },
  ];
  assert.equal(ask(task({ pickedUpAt: ago(40) }), answered), null);
  answered[2] = { type: 'STILL_WAITING', at: ago(10) };
  assert.equal(ask(task({ pickedUpAt: ago(40) }), answered), 'WAITING');
});

test('второй в связке: пока первый в пути — молчим; после — на 13-й минуте', () => {
  assert.equal(ask(task({ pickedUpAt: ago(60), batchSeq: 2, prevDoneAt: null })), null);
  assert.equal(ask(task({ pickedUpAt: ago(60), batchSeq: 2, prevDoneAt: ago(12) })), null);
  assert.equal(ask(task({ pickedUpAt: ago(60), batchSeq: 2, prevDoneAt: ago(13) })), 'WHERE');
});

test('закрытый заказ и самовывоз — не спрашиваем', () => {
  assert.equal(ask(task({ status: 'DELIVERED' })), null);
  assert.equal(ask(task({ kind: 'PICKUP' })), null);
});

test('по обычному времени (Дом, 29.12.2026): далеко — позже 18-й минуты, близко — раньше', () => {
  // Обычно 18 мин — спрашиваем с 24-й
  assert.equal(ask(task({ pickedUpAt: ago(23), expectedMin: 18 })), null);
  assert.equal(ask(task({ pickedUpAt: ago(24), expectedMin: 18 })), 'WHERE');
  assert.equal(ask(task({ pickedUpAt: ago(17), expectedMin: 12 })), 'WHERE');
  // Второй в связке — от «Доставлен» по первому, пока первый в пути — молчим
  assert.equal(ask(task({ pickedUpAt: ago(60), batchSeq: 2, prevDoneAt: null, expectedMin: 10 })), null);
  assert.equal(ask(task({ pickedUpAt: ago(60), batchSeq: 2, prevDoneAt: ago(14), expectedMin: 10 })), null);
  assert.equal(ask(task({ pickedUpAt: ago(60), batchSeq: 2, prevDoneAt: ago(15), expectedMin: 10 })), 'WHERE');
});

test('«Уже отдал» в чате открывает приложение', async () => {
  const { deliverRow } = await import('../src/couriers/courier-alerts.service');
  assert.deepEqual(deliverRow('https://a/courier?t=x', 'T1'), [
    { text: '✅ Уже отдал — отметить', web_app: { url: 'https://a/courier?t=x&deliver=T1' } },
  ]);
  assert.deepEqual(deliverRow(null, 'T1'), [{ text: '✅ Уже отдал клиенту', callback_data: 'dv:d:T1' }]);
});
