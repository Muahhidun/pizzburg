import assert from 'node:assert/strict';
import test from 'node:test';
import { TelegramService } from '../src/telegram/telegram.service';
import { unwrapTopicReply } from '../src/orders/telegram-replies.controller';

/** Темы в группах (Дом, 13.12.2026) */

function world(topics: Record<string, Record<string, number>> = {}, reply: (method: string, body: any) => any = () => ({ ok: true, result: { message_id: 1 } })) {
  const settings: any = { telegram: { enabled: true, botToken: 'T', chatId: '-100OWNER', cashierChatId: '-100CASH', topics } };
  const prisma: any = {
    tenant: {
      findUnique: async () => ({ settings }),
      findUniqueOrThrow: async () => ({ settings }),
      update: async ({ data }: any) => Object.assign(settings, data.settings),
    },
    order: { findMany: async () => [] },
  };
  const service = new TelegramService(prisma);
  const calls: { method: string; body: any }[] = [];
  service.retryDelaysMs = [0, 0];
  service.fetchImpl = (async (url: string, init: RequestInit) => {
    const method = url.split('/').pop()!;
    const body = JSON.parse(String(init.body));
    calls.push({ method, body });
    const r = reply(method, body);
    return new Response(JSON.stringify(r), { status: r.ok ? 200 : 400 });
  }) as never;
  return { service, calls, settings };
}

test('сообщение с разделом уходит в свою тему, без темы — в общий чат', async () => {
  const w = world({ '-100CASH': { money: 15, orders: 12 } });
  await w.service.notifyCashier('t', 'Сдаёт 10 000 ₸', undefined, { topic: 'money' });
  await w.service.notifyCashier('t', 'Новый заказ', undefined, { topic: 'orders', links: false });
  await w.service.notify('t', 'Стоп-лист', 'menu');
  await w.service.call('t', 'sendMessage', { chat_id: '-100CASH', topic: 'money', text: 'x' });
  assert.deepEqual(
    w.calls.map((c) => [c.body.chat_id, c.body.message_thread_id ?? null, 'topic' in c.body]),
    [
      ['-100CASH', 15, false],
      ['-100CASH', 12, false],
      ['-100OWNER', null, false],
      ['-100CASH', 15, false],
    ],
  );
});

test('тему удалили — сообщение не теряется, уходит в общий чат', async () => {
  const w = world({ '-100CASH': { alerts: 9 } }, (_m, body) =>
    body.message_thread_id ? { ok: false, description: 'Bad Request: message thread not found' } : { ok: true, result: { message_id: 2 } },
  );
  const r = await w.service.notifyCashier('t', 'Курьер опаздывает', undefined, { topic: 'alerts' });
  assert.equal(r.sent, true);
  assert.deepEqual(w.calls.map((c) => c.body.message_thread_id ?? null), [9, null]);
});

test('«Создать темы»: без включённых тем — понятная ошибка; с темами — создаёт недостающие', async () => {
  let n = 100;
  const forum = new Set(['-100CASH']);
  const w = world({ '-100CASH': { orders: 12 } }, (method, body) => {
    if (method === 'getChat') return { ok: true, result: { is_forum: forum.has(body.chat_id) } };
    if (method === 'createForumTopic') return { ok: true, result: { message_thread_id: n++ } };
    return { ok: true, result: {} };
  });
  const report = await w.service.setupTopics('t');
  const cash = report.find((r) => r.chat === 'Группа кассы')!;
  const owner = report.find((r) => r.chat === 'Группа руководства')!;
  assert.equal(cash.ok, true);
  assert.deepEqual(cash.kept, ['🧾 Заказы']);
  assert.equal(cash.created.length, 5);
  assert.ok(!cash.created.includes('📊 Отчёты и действия кассиров'));
  assert.equal(owner.ok, false);
  assert.match(owner.error!, /не включены «Темы»/);
  assert.equal(w.settings.telegram.topics['-100CASH'].orders, 12);
  assert.equal(w.settings.telegram.topics['-100CASH'].money, 102);
});

test('нет права «Управление темами» — подсказка, что сделать', async () => {
  const w = world({}, (method) => {
    if (method === 'getChat') return { ok: true, result: { is_forum: true } };
    if (method === 'createForumTopic') return { ok: false, description: 'Bad Request: not enough rights to create a topic' };
    return { ok: true, result: {} };
  });
  const report = await w.service.setupTopics('t');
  assert.match(report[0].error!, /Управление темами/);
});

test('сообщение в теме — не «ответ»: команды пульта работают', () => {
  const inTopic: any = { text: 'стоп пепси', reply_to_message: { message_id: 5, forum_topic_created: { name: '🧾 Заказы' } } };
  unwrapTopicReply(inTopic);
  assert.equal(inTopic.reply_to_message, undefined);
  const real: any = { text: '15000', reply_to_message: { message_id: 7 } };
  unwrapTopicReply(real);
  assert.equal(real.reply_to_message.message_id, 7);
});
