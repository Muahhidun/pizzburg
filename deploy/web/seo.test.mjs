// node --test deploy/web/seo.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { run, transformIndexHtml, menuSections, buildDescription } from './seo.mjs';

const FLUTTER_INDEX = `<!DOCTYPE html><html><head>
  <base href="/">
  <meta charset="UTF-8">
  <meta name="description" content="Доставка PizzBurg">
  <title>PizzBurg</title>
</head>
<body>
  <script src="flutter_bootstrap.js" async=""></script>
</body></html>`;

const MENU = {
  tenant: { slug: 'demo', name: 'Demo' },
  categories: [
    {
      name: 'Курочка',
      products: [
        { name: 'Крылья <острые>', description: 'С соусом & кунжутом', price: 2500 },
        { name: 'Стрипсы', description: null, price: 2200 },
      ],
    },
    { name: 'Пустая', products: [] },
    { name: 'Бургеры', products: [{ name: 'Чизбургер', description: 'Говядина' }] },
  ],
};

const OPTIONS = {
  siteUrl: 'https://demo.kz',
  title: 'Demo — доставка в Городе',
  description: 'Описание',
  heading: 'Demo в Городе',
  siteName: 'Demo',
  sections: menuSections(MENU),
};

test('пустые категории не попадают в меню', () => {
  assert.deepEqual(
    menuSections(MENU).map((s) => s.name),
    ['Курочка', 'Бургеры'],
  );
});

test('без описания собирается из категорий и не длиннее 160 символов', () => {
  assert.equal(buildDescription('', menuSections(MENU)), 'Меню: курочка, бургеры.');
  assert.ok(buildDescription('а '.repeat(200), []).length <= 160);
});

test('index.html: заголовок, описание, canonical, разметка и текст меню', () => {
  const html = transformIndexHtml(FLUTTER_INDEX, OPTIONS);
  assert.match(html, /<html lang="ru">/);
  assert.match(html, /<title>Demo — доставка в Городе<\/title>/);
  assert.match(html, /<meta name="description" content="Описание">/);
  assert.match(html, /<link rel="canonical" href="https:\/\/demo\.kz\/">/);
  assert.match(html, /<h1>Demo в Городе<\/h1>/);
  assert.match(html, /<h2>Курочка<\/h2>/);
  // имена экранированы и в HTML, и в JSON-LD
  assert.match(html, /Крылья &lt;острые&gt;/);
  assert.match(html, /С соусом &amp; кунжутом/);
  assert.ok(!html.includes('<острые>'));
  const ld = html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)[1];
  const data = JSON.parse(ld);
  assert.equal(data['@type'], 'Restaurant');
  assert.equal(data.hasMenu.hasMenuSection[0].hasMenuItem[0].name, 'Крылья <острые>');
  // приложение по-прежнему грузится
  assert.match(html, /flutter_bootstrap\.js/);
  assert.equal((html.match(/<title>/g) ?? []).length, 1);
});

test('повторный запуск на той же сборке — ошибка, а не двойной блок', () => {
  const once = transformIndexHtml(FLUTTER_INDEX, OPTIONS);
  assert.throws(() => transformIndexHtml(once, OPTIONS), /уже обработан/);
});

test('run пишет index.html, robots.txt и sitemap.xml', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'seo-'));
  const menuFile = path.join(dir, 'menu.json');
  await writeFile(menuFile, JSON.stringify(MENU));
  await writeFile(path.join(dir, 'index.html'), FLUTTER_INDEX);

  const result = await run(
    dir,
    { SITE_URL: 'https://demo.kz/', MENU_FILE: menuFile, SEO_TITLE: 'Demo' },
    new Date('2026-12-11T05:00:00Z'),
  );
  assert.deepEqual(result, { categories: 2, items: 3 });
  assert.equal(
    await readFile(path.join(dir, 'robots.txt'), 'utf8'),
    'User-agent: *\nAllow: /\n\nSitemap: https://demo.kz/sitemap.xml\n',
  );
  const sitemap = await readFile(path.join(dir, 'sitemap.xml'), 'utf8');
  assert.match(sitemap, /<loc>https:\/\/demo\.kz\/<\/loc>/);
  assert.match(sitemap, /<lastmod>2026-12-11<\/lastmod>/);
  assert.match(await readFile(path.join(dir, 'index.html'), 'utf8'), /<meta property="og:site_name" content="Demo">/);
});

test('SITE_URL с путём не принимается', async () => {
  await assert.rejects(
    run('/tmp', { SITE_URL: 'https://demo.kz/menu', MENU_FILE: 'x', SEO_TITLE: 'x' }),
    /только домен/,
  );
});
