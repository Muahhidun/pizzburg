import assert from 'node:assert/strict';
import test from 'node:test';
import { pickTopicIcons, TelegramService } from '../src/telegram/telegram.service';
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

test('уже созданные темы переименовываются: у руководства свои названия, у кассы прежние', async () => {
  const ids = { customers: 1, alerts: 2, money: 3, couriers: 4, menu: 5, reports: 6 };
  const w = world({ '-100CASH': { ...ids, orders: 7 }, '-100OWNER': ids }, (method) =>
    ({ ok: true, result: method === 'getChat' ? { is_forum: true } : {} }));
  await w.service.setupTopics('t');
  const names = (chat: string) => w.calls.filter((c) => c.method === 'editForumTopic' && c.body.chat_id === chat).map((c) => c.body.name);
  assert.ok(!w.calls.some((c) => c.method === 'createForumTopic'), 'новых не создаём');
  assert.deepEqual(names('-100OWNER').slice(0, 3), ['Плохие отзывы', 'Тревоги', 'Деньги, такси и довозы']);
  assert.ok(names('-100CASH').includes('Обращения клиентов') && names('-100CASH').includes('Взаиморасчёты'));
});

test('silent — без звука, остальное со звуком', async () => {
  const w = world({});
  await w.service.notify('t', 'Заказ не принят', 'alerts');
  await w.service.notify('t', 'График собран', 'couriers', { silent: true });
  await w.service.notify('t', 'Итог дня', 'reports');
  assert.deepEqual(w.calls.map((c) => c.body.disable_notification ?? false), [false, true, false]);
});

test('включили «Темы» — у группы новый id: сообщение доходит, настройки меняются', async () => {
  const w = world({ '-100CASH': { alerts: 9 } }, (_m, body) =>
    body.chat_id === '-100OWNER'
      ? { ok: false, description: 'Bad Request: group chat was upgraded to a supergroup chat', parameters: { migrate_to_chat_id: -200777 } }
      : { ok: true, result: { message_id: 5 } },
  );
  assert.equal((await w.service.notify('t', 'Заказ не принят', 'alerts')).sent, true);
  assert.deepEqual(w.calls.map((c) => c.body.chat_id), ['-100OWNER', '-200777']);
  assert.equal(w.settings.telegram.chatId, '-200777');
  assert.equal(w.settings.telegram.cashierChatId, '-100CASH');
  assert.deepEqual(w.settings.telegram.topics, { '-100CASH': { alerts: 9 } });
  await w.service.notify('t', 'Ещё одно', 'alerts');
  assert.equal(w.calls.at(-1)!.body.chat_id, '-200777');
  assert.equal(await w.service.migrateChat('t', '-1чужая', '-2'), false);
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
  assert.deepEqual(cash.kept, ['Заказы']);
  assert.equal(cash.created.length, 5);
  assert.ok(!cash.created.includes('Отчёты и действия кассиров'));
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

test('значки: из набора Telegram, без повторов; названия без эмодзи', () => {
  const icons = pickTopicIcons([
    { emoji: '📝', custom_emoji_id: 'note' },
    { emoji: '❗️', custom_emoji_id: 'bang' },
    { emoji: '💰', custom_emoji_id: 'bag' },
    { emoji: '🚗', custom_emoji_id: 'car' },
    { emoji: '🗣', custom_emoji_id: 'talk' },
  ]);
  // «Заказы» без 🛒/🛍/📦 берут 📝, тогда стоп-листу 📝 уже не достаётся
  assert.deepEqual(icons, { orders: 'note', customers: 'talk', alerts: 'bang', money: 'bag', couriers: 'car' });
});

test('уже созданные темы переименовываются и получают значок', async () => {
  const w = world({ '-100CASH': { orders: 12, alerts: 9 } }, (method) => {
    if (method === 'getChat') return { ok: true, result: { is_forum: true } };
    if (method === 'getForumTopicIconStickers') return { ok: true, result: [{ emoji: '🛒', custom_emoji_id: 'cart' }] };
    if (method === 'createForumTopic') return { ok: true, result: { message_thread_id: 50 } };
    return { ok: true, result: true };
  });
  w.settings.telegram.chatId = '-100CASH';
  await w.service.setupTopics('t');
  const edits = w.calls.filter((c) => c.method === 'editForumTopic').map((c) => c.body);
  assert.deepEqual(edits.find((b) => b.message_thread_id === 12), { chat_id: '-100CASH', message_thread_id: 12, name: 'Заказы', icon_custom_emoji_id: 'cart' });
  assert.deepEqual(edits.find((b) => b.message_thread_id === 9), { chat_id: '-100CASH', message_thread_id: 9, name: 'Тревоги' });
  assert.ok(w.calls.filter((c) => c.method === 'createForumTopic').every((c) => !/\p{Extended_Pictographic}/u.test(c.body.name)));
});
