import assert from 'node:assert/strict';
import test from 'node:test';
import { batchReportText, BatchLeg, CourierAlertsService } from '../src/couriers/courier-alerts.service';
import { tripStats, ReportTask } from '../src/couriers/courier-report.service';

const T = (hhmm: string) => new Date(`2026-11-28T${hhmm}:00+05:00`);

const leg = (over: Partial<BatchLeg>): BatchLeg => ({
  number: 305,
  status: 'DELIVERED',
  batchSeq: 1,
  orderAt: T('17:40'),
  scheduledAt: null,
  pickedUpAt: T('18:02'),
  deliveredAt: T('18:14'),
  ...over,
});

test('связка на 31 минуту: сообщение содержит оба заказа и всю поездку', () => {
  const text = batchReportText(
    [
      leg({}),
      leg({ number: 308, batchSeq: 2, orderAt: T('17:45'), deliveredAt: T('18:33') }),
    ],
    'Әбенов Марлен',
  )!;
  assert.match(text, /Связка №305 \+ №308/);
  assert.match(text, /Забрал в 18:02/);
  assert.match(text, /№305 — отдан в 18:14: 12 мин в пути, с оформления 34 мин/);
  assert.match(text, /№308 — отдан в 18:33: 19 мин после первого, с оформления 48 мин/);
  assert.match(text, /Вся поездка: 31 мин/);
});

test('связки на 21 и 30 минут без нулевых этапов не дают отчёта', () => {
  for (const deliveredAt of [T('18:23'), T('18:32')]) {
    assert.equal(batchReportText([
      leg({ orderAt: T('17:08') }),
      leg({ number: 308, batchSeq: 2, scheduledAt: T('18:40'), deliveredAt }),
    ], null), null);
  }
});

test('нулевое время любого этапа даёт отчёт даже при короткой поездке', () => {
  const second = { number: 308, batchSeq: 2 };
  const nearlySimultaneous = new Date(T('18:14').getTime() + 10_000);
  assert.match(batchReportText([
    leg({}), leg({ ...second, deliveredAt: nearlySimultaneous }),
  ], null)!, /0 мин после первого/);
  assert.match(batchReportText([
    leg({ deliveredAt: T('18:02') }), leg(second),
  ], null)!, /0 мин в пути/);
});

test('связка ещё в пути — сообщения нет', () => {
  assert.equal(
    batchReportText([leg({}), leg({ number: 308, batchSeq: 2, status: 'PICKED_UP', deliveredAt: null })], null),
    null,
  );
});

test('в отчёте о долгой связке указываем причину недоставки', () => {
  const text = batchReportText(
    [leg({ deliveredAt: T('18:33') }), leg({ number: 308, batchSeq: 2, status: 'FAILED', deliveredAt: null, failedReason: 'не открыли' })],
    null,
  )!;
  assert.match(text, /№308 — не доставлен: не открыли/);
});

test('итог связки уходит в обе группы только при отклонении и один раз', async () => {
  const pair = [leg({}), leg({ number: 308, batchSeq: 2, deliveredAt: T('18:32') })];
  let recorded = false;
  const sent: string[] = [];
  const service = new CourierAlertsService({
    deliveryTask: {
      findMany: async () => pair.map((l) => ({
        ...l, id: String(l.number), tenantId: 'test',
        order: { number: l.number, createdAt: l.orderAt, scheduledAt: l.scheduledAt },
      })),
    },
    deliveryTaskEvent: {
      findFirst: async () => recorded ? { id: 'sent' } : null,
      create: async () => { recorded = true; },
    },
  } as never, {
    notify: async () => sent.push('админы'),
    notifyCashier: async () => sent.push('кассиры'),
  } as never);

  await service.batchDone('pair');
  assert.deepEqual(sent, []);
  assert.equal(recorded, false);
  pair[1].deliveredAt = T('18:33');
  await service.batchDone('pair');
  await service.batchDone('pair');
  assert.deepEqual(sent, ['админы', 'кассиры']);
});

const task = (over: Partial<ReportTask>): ReportTask => ({
  id: 'x', kind: 'DELIVERY', status: 'DELIVERED', courierId: 'c', courierName: null, batchId: null,
  pickupMethod: 'SCAN', number: '1', orderAt: T('17:40'), scheduled: false,
  readyAt: T('17:55'), pickedUpAt: T('18:00'), deliveredAt: T('18:13'), ...over,
});

test('отчёт: одиночные против связок', () => {
  const s = tripStats(
    [
      task({}),
      task({ id: 'a', batchId: 'b', pickedUpAt: T('18:00'), deliveredAt: T('18:12') }),
      task({ id: 'b', batchId: 'b', pickedUpAt: T('18:00'), deliveredAt: T('18:21') }),
      // Раздача отметила задним числом — во времени не участвует
      task({ id: 'm', pickupMethod: 'DISPATCH', pickedUpAt: T('18:00'), deliveredAt: T('19:00') }),
    ],
    (t) => t.pickupMethod === 'DISPATCH',
  );
  assert.equal(s.single.median, 13);
  assert.equal(s.single.count, 1);
  assert.equal(s.pairFirst.median, 12);
  assert.equal(s.pairSecond.median, 9);
  assert.equal(s.pairTrip.median, 21);
});

import { batchOrderWarnText, rushedSecond } from '../src/couriers/courier-app.service';

test('второй закрыт через 0–3 мин после первого — предупреждаем курьера (Дом, 30.11)', () => {
  assert.equal(rushedSecond(T('17:48'), T('17:48'), 3), 0);
  assert.equal(rushedSecond(T('17:48'), T('17:51'), 3), 3);
  assert.equal(rushedSecond(T('17:48'), T('17:52'), 3), null);
  const text = batchOrderWarnText(451, 2378, 0);
  assert.match(text, /№2378 закрыт через 0 мин после №451/);
  assert.match(text, /в той последовательности, которую даёт система/);
});
