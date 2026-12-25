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

test('итог по курьерам: среднее на доставку, коротко про деньги, «дольше часа» (Дом, 06.12.2026)', async () => {
  const at = (h: number, m: number) => new Date(Date.UTC(2026, 11, 5, h, m));
  const task = (pick: [number, number], done: [number, number], ordered: [number, number]) => ({
    kind: 'DELIVERY', status: 'DELIVERED', courierId: 'c', pickupMethod: 'SCAN', handoffMethod: 'BUTTON',
    pickedUpAt: at(...pick), deliveredAt: at(...done), order: { createdAt: at(...ordered), scheduledAt: null },
  });
  const service = new CourierCashService({
    courier: { findMany: async () => [{ id: 'c', fullName: 'Абдуллаев Ростислав' }] },
    courierPayoutLine: { findMany: async () => [{ courierId: 'c', amount: 1600, settledAt: new Date() }] },
    courierSettlement: { findMany: async () => [{ courierId: 'c', venuePays: 1600, earned: 1600 }] },
    taxiTrip: { findMany: async () => [] },
    // 10 и 30 мин в пути; от оформления 40 и 70 мин
    deliveryTask: { findMany: async () => [task([10, 0], [10, 10], [9, 30]), task([11, 0], [11, 30], [10, 20])] },
  } as never, {} as never, {} as never, {} as never, {} as never);
  const text = plain((await service.dailyReport('t', at(0, 0), at(23, 0), ['s1'], '2026-12-05'))!);
  assert.match(text, /Ростислав А\.<\/b> · 2 дост\. · ~20 мин на доставку · оплачено 1 600 ₸/);
  assert.match(text, /Курьерам выплачено 1 600 ₸/);
  assert.doesNotMatch(text, /осталось выплатить/);
  assert.match(text, /🚗 В дороге \(от «Забрал» до «Доставлен»\): в среднем 20 мин, самая быстрая 10 мин, самая долгая 30 мин/);
  assert.match(text, /⏱ Весь заказ \(от оформления до вручения\): в среднем 55 мин, самый быстрый 40 мин, самый долгий 70 мин/);
  assert.match(text, /Доставка за день: плохо<\/b> До 60 мин — 1 из 2 \(50%\), дольше — 1/);
  // Без «по скольким заказам», нулевых довозов и «без предзаказов» (Дом, 18.12.2026)
  assert.doesNotMatch(text, /заказов\)|довозов 0|не вручено 0|предзаказ/);
  assert.doesNotMatch(text, /Ожидание клиента/);
});

test('при связке общее время в пути учитывается один раз', () => {
  assert.equal(courierRoadTime([[10, 22], [10, 31], [38, 48]]), 31);
});

test('итог: предзаказ и «Доставлен» от раздачи во «весь заказ» не идут, «Забрал» от раздачи — идёт', async () => {
  const at = (h: number, m: number) => new Date(Date.UTC(2026, 11, 18, h, m));
  const t = (over: any) => ({
    kind: 'DELIVERY', status: 'DELIVERED', courierId: 'c', pickupMethod: 'SCAN', handoffMethod: 'BUTTON',
    pickedUpAt: at(10, 0), deliveredAt: at(10, 20), order: { createdAt: at(9, 50), scheduledAt: null }, ...over,
  });
  const service = new CourierCashService({
    courier: { findMany: async () => [{ id: 'c', fullName: 'Аманов Асылбек' }] },
    courierPayoutLine: { findMany: async () => [] },
    courierSettlement: { findMany: async () => [] },
    taxiTrip: { findMany: async () => [] },
    deliveryTask: {
      findMany: async () => [
        t({}), // 30 мин
        t({ pickupMethod: 'DISPATCH', order: { createdAt: at(9, 30), scheduledAt: null } }), // 50 мин
        t({ handoffMethod: 'DISPATCH', deliveredAt: at(13, 0) }), // нажали вечером — не считаем
        t({ order: { createdAt: at(6, 0), scheduledAt: at(10, 15) } }), // предзаказ
      ],
    },
  } as never, {} as never, {} as never, {} as never, {} as never);
  const text = plain((await service.dailyReport('t', at(0, 0), at(23, 0), ['s1'], '2026-12-18'))!);
  assert.match(text, /Весь заказ \(от оформления до вручения\): в среднем 40 мин, самый быстрый 30 мин, самый долгий 50 мин/);
  // Оценка — по тем же заказам: предзаказа и отметки раздачи в ней нет
  assert.match(text, /Доставка за день: отлично<\/b> До 60 мин — 2 из 2 \(100%\)$/);
});

// ─── Конец дня (Дом, 18.12.2026) ─────────────────────────────────────

function dayWorld() {
  const now = new Date('2026-12-18T21:05:00Z'); // 02:05 по Экибастузу
  const shifts = [
    { id: 's1', courierId: 'a', endedAt: null as Date | null, busy: false },
    { id: 's2', courierId: 'b', endedAt: null as Date | null, busy: true }, // с заказом на руках
  ];
  const lines = [
    { id: 'l1', courierId: 'a', amount: 800, type: 'DELIVERY', shiftId: 's1', settledAt: null as Date | null, createdAt: new Date('2026-12-18T10:00:00Z') },
    { id: 'l2', courierId: 'a', amount: 800, type: 'DELIVERY', shiftId: 's1', settledAt: null as Date | null, createdAt: new Date('2026-12-18T11:00:00Z') },
    { id: 'l3', courierId: 'c', amount: 1600, type: 'DELIVERY', shiftId: 's3', settledAt: null as Date | null, createdAt: new Date('2026-12-18T09:00:00Z') },
    { id: 'l4', courierId: 'b', amount: 800, type: 'DELIVERY', shiftId: 's2', settledAt: null as Date | null, createdAt: new Date('2026-12-18T12:00:00Z') },
  ];
  const settlements: any[] = [
    { id: 'st3', tenantId: 't', courierId: 'c', status: 'PENDING', createdAt: new Date('2026-12-18T15:00:00Z'), earned: 1600, venuePays: 1600, courierPays: 0, cardChatId: 'cash', cardMessageId: 9 },
  ];
  const cash: any[] = [
    { id: 'h1', courierId: 'a', type: 'HANDED_IN', status: 'PENDING', amount: -5000, claimedAmount: 5000, cardChatId: 'cash', cardMessageId: 7 },
    { id: 'k1', courierId: 'a', type: 'COLLECTED', status: 'CONFIRMED', amount: 5000 },
    { id: 'k2', courierId: 'c', type: 'COLLECTED', status: 'CONFIRMED', amount: 3000 },
  ];
  const edits: string[] = [];
  const notes: string[] = [];
  const match = (row: any, where: any) => Object.entries(where).every(([k, v]: any) => {
    if (v && typeof v === 'object' && !(v instanceof Date)) {
      if ('in' in v) return v.in.includes(row[k]);
      if ('lte' in v) return row[k] <= v.lte;
      if ('lt' in v) return row[k] < v.lt;
      if ('gt' in v) return row[k] > v.gt;
      if ('none' in v) return true;
      return true;
    }
    return row[k] === v;
  });
  const table = (rows: any[]) => ({
    findMany: async ({ where }: any = {}) => rows.filter((r) => match(r, where ?? {})),
    count: async ({ where }: any) => rows.filter((r) => match(r, where)).length,
    updateMany: async ({ where, data }: any) => {
      const hit = rows.filter((r) => match(r, where));
      hit.forEach((r) => Object.assign(r, data));
      return { count: hit.length };
    },
    create: async ({ data }: any) => (rows.push({ id: `n${rows.length}`, ...data }), data),
    createMany: async ({ data }: any) => (rows.push(...data), { count: data.length }),
  });
  const prisma: any = {
    tenant: { findUnique: async () => ({ settings: {} }) },
    courierShift: {
      findMany: async ({ where }: any) =>
        shifts.filter((x) => x.endedAt === null && (!where.tasks || !x.busy)),
      updateMany: async ({ where, data }: any) => {
        const x = shifts.find((y) => y.id === where.id && y.endedAt === null);
        if (x) Object.assign(x, data);
        return { count: x ? 1 : 0 };
      },
    },
    courier: {
      findMany: async () => [
        { id: 'a', fullName: 'Аманов Асылбек' },
        { id: 'b', fullName: 'Кузнецов Никита' },
        { id: 'c', fullName: 'Шарипова Дилафруз' },
      ],
      update: async () => ({}),
    },
    deliveryTaskEvent: { create: async () => ({}) },
    courierCashEntry: {
      ...table(cash),
      aggregate: async ({ where }: any) => ({ _sum: { amount: cash.filter((r) => match(r, where)).reduce((x, r) => x + r.amount, 0) } }),
    },
    courierSettlement: table(settlements),
    courierPayoutLine: table(lines),
  };
  prisma.$transaction = async (fn: any) => fn(prisma);
  const telegram: any = {
    call: async (_t: string, method: string, p: any) => (method === 'sendMessage' && edits.push(p.text), { result: {} }),
    notify: async (_t: string, text: string) => (notes.push(text), { sent: true }),
  };
  const availability: any = { localTime: () => ({ timezone: 'Asia/Almaty', minutes: 125, ymd: '2026-12-19' }) };
  const service = new CourierCashService(prisma, telegram, {} as never, {} as never, availability);
  return { service, now, shifts, lines, settlements, cash, edits, notes };
}

test('конец дня: «Рассчитались» не нажали — закрываем всё, на завтра долга нет', async () => {
  const w = dayWorld();
  (w.service as any).balance = async (id: string) =>
    w.cash.filter((r) => r.courierId === id && r.status === 'CONFIRMED').reduce((x: number, r: any) => x + r.amount, 0);
  const report = await w.service.closeDay('t', w.now);
  // Смена без заказа закрыта, с заказом на руках — нет
  assert.ok(w.shifts[0].endedAt);
  assert.equal(w.shifts[1].endedAt, null);
  // Все доставки закрытых — выплачены; у курьера с заказом — ждут
  assert.deepEqual(w.lines.map((l) => !!l.settledAt), [true, true, true, false]);
  // Асылбек: расчёта не было — расчёт сразу закрытым, наличные по карточке приняты
  const auto = w.settlements.find((s) => s.courierId === 'a');
  assert.deepEqual([auto.status, auto.venuePays, auto.shiftId, auto.deliveries], ['CONFIRMED', 1600, 's1', 2]);
  assert.equal(w.cash.find((c) => c.id === 'h1').status, 'CONFIRMED');
  // Дилафруз: висел расчёт — закрыт; наличные без карточки — считаем сданными
  assert.equal(w.settlements.find((s) => s.id === 'st3').status, 'CONFIRMED');
  assert.ok(w.cash.some((c) => c.courierId === 'c' && c.type === 'ADJUSTMENT' && c.amount === -3000));
  assert.ok(w.edits.some((e) => /Рассчитались — автоматически в конце дня/.test(e)));
  assert.deepEqual(report.map((r) => r.name), ['Асылбек А.', 'Дилафруз Ш.']);
  const note = plain(w.notes[0]);
  assert.match(note, /Конец дня 18\.12\.2026: расчёты закрыты автоматически/);
  assert.match(note, /Асылбек А\. — оплата за доставки 1 600 ₸, сдал наличные 5 000 ₸/);
  assert.match(note, /Дилафруз Ш\. — оплата за доставки 1 600 ₸, сдал наличные 3 000 ₸/);
  // Второй раз — нечего закрывать, сообщения нет
  assert.deepEqual(await w.service.closeDay('t', w.now), []);
  assert.equal(w.notes.length, 1);
});

test('расчёт смены — только за этот день: вчерашнее списывается без выплаты (Асылбек, 18.12)', async () => {
  const updates: any[] = [];
  const prisma: any = {
    tenant: { findUnique: async () => ({ settings: {} }) },
    courierShift: { findUnique: async () => ({ startedAt: new Date('2026-12-18T05:00:00Z') }) }, // 10:00 18.12
    courierPayoutLine: { updateMany: async (q: any) => (updates.push(q), { count: 10 }) },
  };
  const availability: any = { localTime: () => ({ timezone: 'Asia/Almaty' }) };
  const service = new CourierCashService(prisma, {} as never, {} as never, {} as never, availability);
  const now = new Date('2026-12-18T17:00:00Z');
  await (service as any).dropOlderDays('t', 'a', 's1', now);
  assert.equal(updates.length, 1);
  assert.equal(updates[0].where.courierId, 'a');
  assert.equal(updates[0].where.settledAt, null);
  // До начала 18.12 по местному времени
  assert.equal(updates[0].where.createdAt.lt.toISOString(), '2026-12-17T19:00:00.000Z');
  assert.equal(updates[0].data.settledAt, now);
});
