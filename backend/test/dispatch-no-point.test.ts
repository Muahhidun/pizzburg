import assert from 'node:assert/strict';
import test from 'node:test';
import { DispatchBoardService } from '../src/couriers/dispatch-board.service';

/** Адрес без точки на карте — админам сразу, когда заказ встал на раздачу (Дом, 19.12.2026) */
test('заказ на адрес без точки — сообщение админам, с точкой — молчим', async () => {
  const orders = [
    { number: 2001, tenantId: 't', address: { street: 'Новая', house: '5' }, tenant: { slug: 'pb' } },
    { number: 2002, tenantId: 't', address: { street: 'Ауэзова', house: '1', lat: 51.7, lng: 75.3 }, tenant: { slug: 'pb' } },
    { number: 2003, tenantId: 't', address: { street: 'Старая', house: '7' }, tenant: { slug: 'pb' } },
  ];
  const prisma: any = { order: { findMany: async () => orders } };
  const sent: { text: string; topic?: string }[] = [];
  const telegram: any = { notify: async (_t: string, text: string, topic?: string) => sent.push({ text, topic }) };
  const geo: any = { coordsOf: async (_s: string, street: string) => (street === 'Старая' ? { lat: 1, lng: 2 } : null) };
  const svc = new DispatchBoardService(prisma, {} as any, telegram, undefined, undefined, undefined, undefined, undefined, undefined, geo);
  await (svc as any).warnNoPoint(['a', 'b', 'c']);
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /№2001: у адреса «Новая, 5» нет точки на карте/);
  assert.equal(sent[0].topic, 'alerts');
});
