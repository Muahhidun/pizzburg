#!/usr/bin/env node
// SEO для веб-сборки витрины (Flutter web).
//
// Flutter рисует сайт на canvas, поэтому Google видит пустую оболочку:
// заголовок «PizzBurg», описание «Доставка PizzBurg», ни одного блюда и
// ни слова о городе. В Search Console (03.12.2026) часть адресов попала в
// «Страница является копией», а находят сайт почти только по названию.
//
// Скрипт запускается после `flutter build web` и дописывает в готовую
// сборку то, что можно прочитать без запуска приложения:
//   - <title>, описание, canonical, Open Graph и lang="ru" в index.html;
//   - разметку schema.org Restaurant с меню по категориям;
//   - текстовое меню в <body> (категории, блюда, описания). Пока грузится
//     приложение, это запасная страница; потом её закрывает flutter-view,
//     а для экранных дикторов она скрывается (у Flutter своя семантика);
//   - robots.txt со ссылкой на карту сайта и sitemap.xml;
//   - адрес, телефон и часы работы из `GET {API_URL}/legal/{TENANT}/support`
//     (те же, что на странице поддержки) — в текст и в разметку.
//
// Меню берётся из публичного API (`GET {API_URL}/menu/{TENANT}`) на
// момент сборки. Цены в текст не пишем: они меняются чаще, чем выкладка.
// Всё про заведение передаётся параметрами — витрина мультитенантная.
//
// Пример:
//   SITE_URL=https://pizzburg.kz API_URL=https://api.pizzburg.kz TENANT=pizzburg \
//   SEO_TITLE='…' SEO_DESCRIPTION='…' node deploy/web/seo.mjs mobile/build/web
//
// MENU_FILE=путь.json и CONTACTS_FILE=путь.json вместо API — для проверки
// без сети. SEO_CITY — город для разметки адреса (необязательно).

import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DESCRIPTION_LIMIT = 160;
const ITEM_DESCRIPTION_LIMIT = 200;

export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function clean(value) {
  return String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim();
}

function truncate(text, limit) {
  const value = clean(text);
  if (value.length <= limit) return value;
  const cut = value.slice(0, limit - 1);
  const space = cut.lastIndexOf(' ');
  return `${(space > limit * 0.6 ? cut.slice(0, space) : cut).replace(/[\s,.;:—-]+$/, '')}…`;
}

/** Категории с позициями: только то, что есть на витрине. */
export function menuSections(menu) {
  const categories = Array.isArray(menu?.categories) ? menu.categories : [];
  return categories
    .map((category) => ({
      name: clean(category?.name),
      items: (Array.isArray(category?.products) ? category.products : [])
        .map((product) => ({
          name: clean(product?.name),
          description: truncate(product?.description, ITEM_DESCRIPTION_LIMIT),
        }))
        .filter((item) => item.name),
    }))
    .filter((section) => section.name && section.items.length > 0);
}

export function buildDescription(base, sections) {
  if (base) return truncate(base, DESCRIPTION_LIMIT);
  const names = sections.map((s) => s.name.toLowerCase()).join(', ');
  return truncate(`Меню: ${names}.`, DESCRIPTION_LIMIT);
}

/** JSON внутри <script>: «</» нельзя оставлять как есть. */
function jsonForScript(value) {
  return JSON.stringify(value, null, 2)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026');
}

/** Контакты из API: только непустые строки и настоящие координаты. */
export function normalizeContacts(raw) {
  const text = (v) => (typeof v === 'string' && v.trim() ? clean(v) : null);
  const coord = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  const contacts = {
    phone: text(raw?.phone),
    hours: text(raw?.hours),
    address: text(raw?.address),
    lat: coord(raw?.lat),
    lng: coord(raw?.lng),
  };
  return contacts.phone || contacts.hours || contacts.address ? contacts : null;
}

function contactData(contacts, city) {
  if (!contacts) return {};
  return {
    ...(contacts.phone ? { telephone: contacts.phone } : {}),
    ...(contacts.address
      ? {
          address: {
            '@type': 'PostalAddress',
            streetAddress: contacts.address,
            ...(city ? { addressLocality: city } : {}),
            addressCountry: 'KZ',
          },
        }
      : {}),
    ...(contacts.lat !== null && contacts.lng !== null
      ? { geo: { '@type': 'GeoCoordinates', latitude: contacts.lat, longitude: contacts.lng } }
      : {}),
  };
}

export function structuredData({ name, siteUrl, description, sections, contacts = null, city = '' }) {
  return {
    '@context': 'https://schema.org',
    '@type': 'Restaurant',
    name,
    url: siteUrl,
    description,
    ...contactData(contacts, city),
    hasMenu: {
      '@type': 'Menu',
      hasMenuSection: sections.map((section) => ({
        '@type': 'MenuSection',
        name: section.name,
        hasMenuItem: section.items.map((item) => ({
          '@type': 'MenuItem',
          name: item.name,
          ...(item.description ? { description: item.description } : {}),
        })),
      })),
    },
  };
}

export function renderContacts(contacts) {
  if (!contacts) return '';
  const rows = [];
  if (contacts.address) rows.push(`<p>Адрес: ${escapeHtml(contacts.address)}</p>`);
  if (contacts.phone) {
    const href = contacts.phone.replace(/[^+\d]/g, '');
    rows.push(`<p>Телефон: <a href="tel:${escapeHtml(href)}">${escapeHtml(contacts.phone)}</a></p>`);
  }
  // В настройках часы без подписи («ежедневно с 10:00 до 21:20»), как и на
  // странице поддержки, — подпись добавляем здесь.
  if (contacts.hours) rows.push(`<p>Режим работы: ${escapeHtml(contacts.hours)}</p>`);
  return `    <section id="contacts">\n      <h2>Контакты</h2>\n      ${rows.join('\n      ')}\n    </section>`;
}

export function renderMenuBlock({ heading, intro, sections, contacts = null }) {
  const parts = sections.map((section) => {
    const items = section.items
      .map(
        (item) =>
          `<li><strong>${escapeHtml(item.name)}</strong>${
            item.description ? ` — ${escapeHtml(item.description)}` : ''
          }</li>`,
      )
      .join('\n      ');
    return `    <section>\n      <h2>${escapeHtml(section.name)}</h2>\n      <ul>\n      ${items}\n      </ul>\n    </section>`;
  });
  return `<main id="seo-menu">
    <h1>${escapeHtml(heading)}</h1>
    <p>${escapeHtml(intro)}</p>
${[renderContacts(contacts), ...parts].filter(Boolean).join('\n')}
  </main>`;
}

// Блок лежит под flutter-view (z-index -1) и не сдвигает его. Когда
// приложение запустилось, прячем блок от экранных дикторов и клавиатуры:
// у Flutter своя семантика, второе меню только мешало бы.
const SEO_STYLE = `<style id="seo-menu-style">
    #seo-menu { position: absolute; top: 0; left: 0; right: 0; z-index: -1;
      max-width: 720px; margin: 0 auto; padding: 24px 16px;
      font: 15px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      color: #1a1a1a; }
    #seo-menu h1 { font-size: 22px; margin: 0 0 8px; }
    #seo-menu h2 { font-size: 18px; margin: 20px 0 6px; }
    #seo-menu ul { margin: 0; padding-left: 18px; }
  </style>`;

const SEO_SCRIPT = `<script id="seo-menu-script">
    (function () {
      function hide() {
        var menu = document.getElementById('seo-menu');
        if (!menu) return true;
        if (!document.querySelector('flutter-view, flt-glass-pane')) return false;
        menu.setAttribute('aria-hidden', 'true');
        menu.setAttribute('inert', '');
        return true;
      }
      if (hide()) return;
      new MutationObserver(function (_, observer) {
        if (hide()) observer.disconnect();
      }).observe(document.documentElement, { childList: true, subtree: true });
    })();
  </script>`;

function replaceOnce(html, pattern, replacement, what) {
  if (!pattern.test(html)) {
    throw new Error(`index.html: не найдено ${what}`);
  }
  return html.replace(pattern, replacement);
}

export function transformIndexHtml(html, options) {
  const { siteUrl, title, description, heading, sections, siteName, contacts = null, city = '' } = options;
  const canonical = `${siteUrl}/`;
  if (html.includes('id="seo-menu"')) {
    throw new Error('index.html уже обработан: скрипт запускается один раз на свежую сборку');
  }

  let out = html;
  out = out.replace(/<html(?![^>]*\blang=)([^>]*)>/i, '<html lang="ru"$1>');
  out = replaceOnce(out, /<title>[^<]*<\/title>/i, `<title>${escapeHtml(title)}</title>`, '<title>');
  out = replaceOnce(
    out,
    /<meta\s+name="description"\s+content="[^"]*"\s*\/?>/i,
    `<meta name="description" content="${escapeHtml(description)}">`,
    '<meta name="description">',
  );

  const head = [
    `<link rel="canonical" href="${escapeHtml(canonical)}">`,
    `<meta property="og:type" content="website">`,
    `<meta property="og:locale" content="ru_RU">`,
    `<meta property="og:site_name" content="${escapeHtml(siteName)}">`,
    `<meta property="og:title" content="${escapeHtml(title)}">`,
    `<meta property="og:description" content="${escapeHtml(description)}">`,
    `<meta property="og:url" content="${escapeHtml(canonical)}">`,
    `<script type="application/ld+json">\n${jsonForScript(
      structuredData({ name: siteName, siteUrl: canonical, description, sections, contacts, city }),
    )}\n  </script>`,
    SEO_STYLE,
  ].join('\n  ');
  out = replaceOnce(out, /<\/head>/i, `  ${head}\n</head>`, '</head>');

  const body = `${renderMenuBlock({ heading, intro: description, sections, contacts })}\n  ${SEO_SCRIPT}`;
  out = replaceOnce(out, /<body([^>]*)>/i, `<body$1>\n  ${body}`, '<body>');
  return out;
}

export function renderRobots(siteUrl) {
  return `User-agent: *\nAllow: /\n\nSitemap: ${siteUrl}/sitemap.xml\n`;
}

export function renderSitemap(siteUrl, lastmod) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url>
    <loc>${escapeHtml(`${siteUrl}/`)}</loc>
    <lastmod>${lastmod}</lastmod>
  </url>
</urlset>
`;
}

async function loadMenu({ menuFile, apiUrl, tenant }) {
  if (menuFile) return JSON.parse(await readFile(menuFile, 'utf8'));
  const url = `${apiUrl.replace(/\/+$/, '')}/menu/${encodeURIComponent(tenant)}`;
  const response = await fetch(url, { headers: { Accept: 'application/json' } });
  if (!response.ok) throw new Error(`Меню не загрузилось: ${url} → ${response.status}`);
  return response.json();
}

/**
 * Контакты не обязательны: без них сайт соберётся, но в консоли будет
 * предупреждение — выкладывать так стоит, только если это осознанно.
 */
async function loadContacts({ contactsFile, apiUrl, tenant }) {
  try {
    if (contactsFile) return normalizeContacts(JSON.parse(await readFile(contactsFile, 'utf8')));
    if (!apiUrl || !tenant) return null;
    const url = `${apiUrl.replace(/\/+$/, '')}/legal/${encodeURIComponent(tenant)}/support`;
    const response = await fetch(url, { headers: { Accept: 'application/json' } });
    if (!response.ok) throw new Error(`${url} → ${response.status}`);
    return normalizeContacts(await response.json());
  } catch (error) {
    console.warn(`SEO: контакты не загрузились (${error.message}), сайт соберётся без них`);
    return null;
  }
}

function required(env, name) {
  const value = clean(env[name]);
  if (!value) throw new Error(`Не задан ${name}`);
  return value;
}

export async function run(siteDir, env = process.env, now = new Date()) {
  if (!siteDir) throw new Error('Укажите папку сборки: node deploy/web/seo.mjs mobile/build/web');
  const siteUrl = required(env, 'SITE_URL').replace(/\/+$/, '');
  if (!/^https:\/\/[^/]+$/.test(siteUrl)) {
    throw new Error('SITE_URL — только домен с https, без пути: https://example.kz');
  }
  const menuFile = clean(env.MENU_FILE);
  const menu = await loadMenu({
    menuFile,
    apiUrl: menuFile ? '' : required(env, 'API_URL'),
    tenant: menuFile ? '' : required(env, 'TENANT'),
  });
  const contactsFile = clean(env.CONTACTS_FILE);
  const contacts = await loadContacts({
    contactsFile,
    apiUrl: contactsFile || menuFile ? '' : clean(env.API_URL),
    tenant: clean(env.TENANT),
  });
  const city = clean(env.SEO_CITY);
  const sections = menuSections(menu);
  if (sections.length === 0) throw new Error('В меню нет ни одной категории с позициями');

  const siteName = clean(env.SEO_SITE_NAME) || clean(menu?.tenant?.name) || required(env, 'SEO_SITE_NAME');
  const title = required(env, 'SEO_TITLE');
  const description = buildDescription(clean(env.SEO_DESCRIPTION), sections);
  const heading = clean(env.SEO_HEADING) || title;

  const indexPath = path.join(siteDir, 'index.html');
  const html = await readFile(indexPath, 'utf8');
  await writeFile(
    indexPath,
    transformIndexHtml(html, { siteUrl, title, description, heading, sections, siteName, contacts, city }),
  );
  await writeFile(path.join(siteDir, 'robots.txt'), renderRobots(siteUrl));
  await writeFile(path.join(siteDir, 'sitemap.xml'), renderSitemap(siteUrl, now.toISOString().slice(0, 10)));

  const items = sections.reduce((sum, s) => sum + s.items.length, 0);
  return { categories: sections.length, items, contacts: Boolean(contacts) };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  run(process.argv[2])
    .then(({ categories, items, contacts }) => {
      console.log(
        `SEO: ${categories} категорий, ${items} позиций, контакты ${contacts ? 'есть' : 'НЕТ'}; index.html, robots.txt, sitemap.xml готовы`,
      );
    })
    .catch((error) => {
      console.error(`SEO: ${error.message}`);
      process.exit(1);
    });
}
