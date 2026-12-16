import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  buildWoltReport,
  woltCalledMessage,
  woltFinishedMessage,
  woltTimelineUpdate,
} from '../src/wolt-drive/wolt-drive.stats';

const at = (hhmm: string) => new Date(`2026-12-16T${hhmm}:00`);

test('клиенту не уходит SMS от Wolt: в вызове нет sms_notifications', () => {
  const source = readFileSync(new URL('../src/wolt-drive/wolt-drive.service.ts', import.meta.url), 'utf8');
  const body = source.slice(source.indexOf('const body = {', source.indexOf('async dispatch')), source.indexOf('createDelivery(body)'));
  assert.ok(body.length > 100);
  assert.ok(!body.includes('sms_notifications'));
});

test('время этапа Wolt — самое раннее событие, повтор и опоздавшее не затирают', () => {
  const empty = { courierArrivedAt: null, pickedUpAt: null, dropoffArrivedAt: null, deliveredAt: null };
  assert.deepEqual(woltTimelineUpdate(empty, 'order.pickup_arrival', at('19:10')), { courierArrivedAt: at('19:10') });
  assert.deepEqual(woltTimelineUpdate(empty, 'order.delivered', at('19:40')), { deliveredAt: at('19:40') });
  const later = { ...empty, pickedUpAt: at('19:15') };
  assert.deepEqual(woltTimelineUpdate(later, 'order.picked_up', at('19:20')), {});
  assert.deepEqual(woltTimelineUpdate(later, 'order.picked_up', at('19:12')), { pickedUpAt: at('19:12') });
  assert.deepEqual(woltTimelineUpdate(empty, 'order.received', at('19:00')), {});
});

test('сообщение о вызове: кто, цена с лимитом, обещания и доля за день', () => {
  const text = woltCalledMessage({
    orderNumber: 1600,
    orderTotal: 3850,
    actorName: 'Меруерт <касса>',
    priceMinor: 122728,
    limitTenge: 1200,
    pickupEtaMinutes: 7,
    dropoffEtaMinutes: 35,
    today: { wolt: 2, deliveries: 40 },
  }).replace(/ | /g, ' ');
  assert.match(text, /Вызван курьер Wolt<\/b> · №1600/);
  assert.match(text, /Меруерт &lt;касса&gt;/);
  assert.match(text, /Заказ 3 850 ₸ · Wolt 1 227 ₸ \(лимит 1 200 ₸\)/);
  assert.match(text, /через 7 мин, у клиента через 35 мин/);
  assert.match(text, /Сегодня через Wolt: 2 из 40 доставок \(5%\)/);
});

test('итог доставки Wolt: этапы, обещание и опоздание', () => {
  const text = woltFinishedMessage({
    orderNumber: 1601,
    status: 'DELIVERED',
    orderCreatedAt: at('18:40'),
    timeline: {
      calledAt: at('19:00'),
      courierArrivedAt: at('19:12'),
      pickedUpAt: at('19:15'),
      dropoffArrivedAt: at('19:40'),
      deliveredAt: at('19:45'),
    },
    pickupEtaMinutes: 7,
    dropoffEtaMinutes: 35,
  });
  assert.match(text, /Wolt доставил<\/b> · №1601/);
  assert.match(text, /Курьер у нас через 12 мин \(обещали 7\)/);
  assert.match(text, /Ждал у нас 3 мин/);
  assert.match(text, /В пути 30 мин/);
  assert.match(text, /От вызова до клиента 45 мин \(обещали 35, опоздал на 10 мин\)/);
  assert.match(text, /Клиент ждал всего 65 мин от заказа/);
});

test('отчёт: Wolt против наших в те же часы и в целом', () => {
  const wolt = [
    {
      orderNumber: 1601, orderCreatedAt: at('18:40'), scheduled: false, status: 'DELIVERED',
      requestedBy: 'Касса', priceMinor: 120000, pickupEtaMinutes: 7, dropoffEtaMinutes: 35,
      calledAt: at('19:00'), courierArrivedAt: at('19:10'), pickedUpAt: at('19:12'),
      dropoffArrivedAt: at('19:35'), deliveredAt: at('19:40'),
    },
    {
      orderNumber: 1602, orderCreatedAt: at('19:05'), scheduled: false, status: 'REJECTED',
      requestedBy: 'Касса', priceMinor: 100000, pickupEtaMinutes: 9, dropoffEtaMinutes: 30,
      calledAt: at('19:20'), courierArrivedAt: null, pickedUpAt: null, dropoffArrivedAt: null, deliveredAt: null,
    },
  ];
  const ours = [
    // Тот же час — 19:xx
    { orderAt: at('19:05'), scheduled: false, readyAt: at('19:25'), pickedUpAt: at('19:45'), deliveredAt: at('20:05'), marked: false },
    // Утро — в «те же часы» не входит
    { orderAt: at('11:00'), scheduled: false, readyAt: at('11:15'), pickedUpAt: at('11:17'), deliveredAt: at('11:30'), marked: false },
    // Отметка раздачи задним числом — не берём
    { orderAt: at('19:30'), scheduled: false, readyAt: at('19:40'), pickedUpAt: at('19:41'), deliveredAt: at('19:42'), marked: true },
  ];
  const r = buildWoltReport(wolt, ours);
  assert.equal(r.called, 2);
  assert.equal(r.delivered, 1);
  assert.equal(r.cancelled, 1);
  assert.equal(r.sharePct, 50); // 2 Wolt из 4 доставок (2 Wolt + 2 наших без отметок задним числом)
  assert.equal(r.spentTenge, 2200);
  assert.equal(r.arrive.median, 10);
  assert.equal(r.toPickup.median, 12);
  assert.equal(r.onWay.median, 28);
  assert.equal(r.fromCall.median, 40);
  assert.equal(r.total.median, 60);
  assert.equal(r.late, 0);
  assert.equal(r.oursSameHours.count, 1);
  assert.equal(r.oursSameHours.toPickup.median, 20);
  assert.equal(r.oursSameHours.total.median, 60);
  assert.equal(r.oursAll.count, 2);
  assert.equal(r.list[0].number, 1602);
  assert.equal(r.list[1].fromCall, 40);
});
