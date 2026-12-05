import assert from 'node:assert/strict';
import test from 'node:test';
import { CourierCashService, courierRoadTime, isSeparate, netting, settlementOffset, settlementText } from '../src/couriers/courier-cash.service';

const plain = (v: string) => v.replace(/\s/g, ' ');

test('взаимозачёт: наличных больше заработка — курьер сдаёт разницу', () => {
  assert.deepEqual(netting(9600, 40000), { courierPays: 30400, venuePays: 0, offset: 9600 });
});

test('взаимозачёт: заработок больше наличных — касса доплачивает', () => {
  assert.deepEqual(netting(9600, 8000), { courierPays: 0, venuePays: 1600, offset: 8000 });
  assert.deepEqual(netting(4000, 0), { courierPays: 0, venuePays: 4000, offset: 0 });
});

test('текст расчёта говорит, кто кому и сколько отдаёт', () => {
  const base = { name: 'Азамат С.', deliveries: 12, earned: 9600 };
  assert.match(plain(settlementText({ ...base, cashHeld: 40000, courierPays: 30400, venuePays: 0 })), /Курьер сдаёт кассе 30 400 ₸/);
  assert.match(plain(settlementText({ ...base, cashHeld: 8000, courierPays: 0, venuePays: 1600 })), /Касса платит курьеру 1 600 ₸/);
  assert.match(settlementText({ ...base, cashHeld: 9600, courierPays: 0, venuePays: 0 }), /Никто никому не должен/);
});

test('раздельный расчёт (28.11.2026): касса платит весь заработок, наличные — отдельной карточкой', () => {
  const s = { name: 'Ансар Ш.', deliveries: 13, earned: 10_400, cashHeld: 8298, courierPays: 0, venuePays: 10_400 };
  assert.ok(isSeparate(s));
  const text = plain(settlementText(s));
  assert.match(text, /Касса платит курьеру 10 400 ₸/);
  assert.match(text, /Наличные 8 298 ₸ курьер сдаёт отдельно/);
  assert.doesNotMatch(text, /оставляет себе/);
  // Наличные в заработок не засчитываются — их снимет подтверждённая сдача
  assert.equal(settlementOffset(s), 0);
});

test('старые расчёты с зачётом закрываются как раньше', () => {
  // касса доплачивала 2 102 при 8 298 на руках
  assert.equal(settlementOffset({ earned: 10_400, venuePays: 2102 }), 8298);
  // курьер сдавал разницу: зачтён весь заработок
  assert.equal(settlementOffset({ earned: 9600, venuePays: 0 }), 9600);
  assert.ok(!isSeparate({ earned: 10_400, courierPays: 0, venuePays: 2102 }));
});

test('сводка курьеров включает длительное ожидание после отметки у клиента', async () => {
  const now = new Date('2026-12-04T18:00:00Z');
  const waits = [3, 5, 12].map((minutes) => ({
    order: { number: 100 + minutes },
    deliveredAt: now,
    courier: { fullName: 'Иванов Иван' },
    events: [{ at: new Date(now.getTime() - minutes * 60_000) }],
  }));
  const service = new CourierCashService({
    courier: { findMany: async () => [{ id: 'c', fullName: 'Иванов Иван' }] },
    courierPayoutLine: { findMany: async () => [] },
    courierSettlement: { findMany: async () => [] },
    deliveryTask: { findMany: async ({ where }: any) => where.events ? waits : [] },
  } as never, {} as never, {} as never, {} as never, {} as never);
  const summary = await service.dailyReport('t', now, 5, new Date('2026-12-04T00:00:00+05:00'), new Date('2026-12-05T00:00:00+05:00'), ['s1'], '2026-12-04');
  assert.match(summary!, /Ожидание клиента от 5 мин · случаев 2/);
  assert.match(summary!, /№112: 12 мин[^\n]*\n• №105: 5 мин/);
  assert.doesNotMatch(summary!, /№103/);
});

test('при связке общее время в пути учитывается один раз', () => {
  assert.equal(courierRoadTime([[10, 22], [10, 31], [38, 48]]), 31);
});
