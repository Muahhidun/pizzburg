# Сайт new.pizzburg.kz (Railway, проект pizzburg-staging-production, сервис web)

Сайт не выкладывается push'ем — только вручную:

```bash
cd mobile && flutter build web --release --dart-define=API_URL=https://api.pizzburg.kz --dart-define=KASPI_BRAND_ASSETS_READY=true
SITE_URL=https://pizzburg.kz API_URL=https://api.pizzburg.kz TENANT=pizzburg \
  SEO_TITLE='PizzBurg — доставка пиццы, бургеров и курочки в Экибастузе' \
  SEO_HEADING='Доставка PizzBurg в Экибастузе' \
  SEO_CITY='Экибастуз' \
  SEO_DESCRIPTION='Пицца, бургеры, курочка и сеты с доставкой по Экибастузу. Закажите на сайте или в приложении PizzBurg.' \
  node ../deploy/web/seo.mjs build/web
D=$(mktemp -d) && cp ../deploy/web/Caddyfile ../deploy/web/Dockerfile $D/ && cp -R build/web $D/site
cd $D && railway link   # проект pizzburg-staging-production, окружение production, сервис web
railway up --service web --environment production --ci
```

Без `Dockerfile` и `Caddyfile` рядом с `site/` Railpack падает
(«Railpack failed to prepare the build») — так было 28.11.2026.

## Поиск Google (`seo.mjs`)

Flutter рисует сайт на canvas, и без этого шага Google видит пустую
страницу «PizzBurg» без блюд и города. `seo.mjs` запускается на свежей
сборке (один раз, повторно — ошибка) и дописывает:

- заголовок, описание, `canonical`, Open Graph, `lang="ru"`;
- разметку schema.org `Restaurant` с меню и текстовое меню в `<body>`:
  пока грузится приложение, это запасная страница, потом её закрывает
  `flutter-view`. Цен в тексте нет — они меняются чаще выкладок;
- `robots.txt` и `sitemap.xml`.
- адрес, телефон и часы работы из `GET {API_URL}/legal/{TENANT}/support`
  (те же, что на странице поддержки, без почты) — блоком «Контакты» и в
  разметку `Restaurant` (`telephone`, `address`, `geo`). Меняются в
  настройках заведения (`settings.support`, адрес и координаты точки).
  Если запрос не прошёл, сайт соберётся без контактов, а скрипт напишет
  «контакты НЕТ» — выкладывать так не стоит.

Меню берётся из `GET {API_URL}/menu/{TENANT}` в момент сборки, поэтому
новые блюда попадут в текст для Google со следующей выкладкой.
Проверка: `node --test deploy/web/seo.test.mjs`.

`Caddyfile` держит у сайта один адрес, `https://pizzburg.kz/`:

- `www` и `new` → 301 на `pizzburg.kz`, `qr` → 302 (временный);
- любой адрес без файла и без расширения (`/s/…`, `/product/…`, `/policy` и
  всё, что осталось от старой витрины) → 301 на главную;
- нет файла с расширением или `/.well-known/…` → 404.

Раньше на любой адрес отдавалась главная с canonical на `/`, и Search Console
относил каждый такой адрес к «Вариант страницы с тегом canonical». Если в
приложении появятся экраны со своими адресами, для них нужно исключение в
`@page`. Адреса с метками (`/?utm_source=…`) остаются в этом отчёте Google
законно: canonical на главную у них правильный, исправлять их не нужно.

После выкладки: в Search Console отправить `https://pizzburg.kz/sitemap.xml`
(Индексирование → Файлы Sitemap) и проверить главную в «Проверке URL».
