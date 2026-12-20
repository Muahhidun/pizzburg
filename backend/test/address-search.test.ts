import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  AddressEntry,
  findExact,
  findLoose,
  RENAMED_STREETS,
  sameHouseNumber,
  withoutFirstName,
  normalize,
  parseQuery,
  searchAddresses,
  searchHouses,
  searchStreets,
  streetKey,
  streetTokens,
} from '../src/geo/address-search';

/**
 * Поиск по адресному справочнику — на **настоящих** адресах Экибастуза
 * (7 663 записи, 308 улиц из OpenStreetMap), а не на выдуманных.
 *
 * Синтетическая пара «улица Ленина, 1» проверяет только то, что код
 * запускается. Здесь проверяется то, из-за чего человек не оформит заказ:
 * казахские названия, склонения, дома с литерами и дробями.
 */
const book: AddressEntry[] = JSON.parse(
  readFileSync(join(__dirname, 'fixtures/ekibastuz-addresses.json'), 'utf8'),
);

test('фикстура — это настоящий город, а не заглушка', () => {
  assert.ok(book.length > 7000, `адресов всего ${book.length}`);
  assert.ok(new Set(book.map((a) => a.street)).size > 300);
});

test('тип улицы не мешает: «абая» находит «улицу Абая»', () => {
  const streets = searchStreets(book, 'абая');
  assert.ok(streets.includes('улица Абая'), streets.join(' | '));
});

test('«улица абая» и «абая» дают один результат', () => {
  assert.deepEqual(
    searchStreets(book, 'улица абая'),
    searchStreets(book, 'абая'),
  );
});

test('казахское название находится по русскому написанию', () => {
  // В OSM проспект записан как «проспект Дінмұхамед Қонаев», а человек
  // печатает «Конаев» — без замены казахской кириллицы он свой дом не найдёт.
  const streets = searchStreets(book, 'конаев');
  assert.ok(
    streets.some((s) => s.includes('онаев')),
    streets.join(' | '),
  );
});

test('склонение не ломает поиск: «конаева» тоже находит', () => {
  // Запрос длиннее хранимого слова — обычный префикс здесь не работает.
  const streets = searchStreets(book, 'конаева');
  assert.ok(
    streets.some((s) => s.includes('онаев')),
    streets.join(' | '),
  );
});

test('часть слова с начала: «берким» → Беркимбаева', () => {
  assert.ok(searchStreets(book, 'берким').includes('улица Беркимбаева'));
});

test('совпадение с начала названия ценнее совпадения в середине', () => {
  // «бухар» — это «Бухар Жырау», а не «улица имени кого-то Бухаровича»
  const streets = searchStreets(book, 'бухар');
  assert.equal(streets[0], 'улица Бухар Жырау');
});

test('одна улица не двоится из-за разного написания в OSM', () => {
  // «улица Бухар Жырау» (168 домов) и «Бухар Жырау» (12) — одна улица.
  // Две строки в подсказках человек прочитает как ошибку приложения.
  const streets = searchStreets(book, 'бухар');
  assert.deepEqual(streets, ['улица Бухар Жырау']);
});

test('дома находятся независимо от того, как записана улица', () => {
  // Дом может стоять под коротким написанием, а выбрал человек длинное
  const houses = searchHouses(book, 'улица Бухар Жырау');
  const short = searchHouses(book, 'Бухар Жырау');
  assert.ok(houses.length > 0);
  assert.deepEqual(
    houses.map((h) => h.house),
    short.map((h) => h.house),
  );
});

test('улица с номером вместо названия находится: «207 квартал»', () => {
  // Голая цифра — это название, а не номер дома: иначе такая улица
  // не находится вообще никак.
  const streets = searchStreets(book, '207');
  assert.ok(streets.some((s) => s.includes('207')), streets.join(' | '));
});

test('«12-я линейная 5» — дом 5, а не дом 12', () => {
  const parsed = parseQuery('12-я линейная 5');
  assert.equal(parsed.house, '5');
  assert.deepEqual(parsed.words, ['12', 'я', 'линейная']);
});

test('пока номера нет, отдаём улицы, а не 217 домов одной улицы', () => {
  const items = searchAddresses(book, 'беркимбаева');
  assert.equal(items.length, 0);
  assert.ok(searchStreets(book, 'беркимбаева').length > 0);
});

test('улица и дом одной строкой дают готовый адрес', () => {
  const items = searchAddresses(book, 'абая 38');
  assert.ok(items.length > 0);
  assert.ok(items.every((i) => normalize(i.street).includes('абая')));
  assert.ok(items[0].house.startsWith('38'));
});

test('дома сортируются по-человечески: 2, 10, 100, а не 10, 100, 2', () => {
  const houses = searchHouses(book, 'улица Абая').map((h) => h.house);
  const numeric = houses.filter((h) => /^\d+$/.test(h)).map(Number);
  const sorted = [...numeric].sort((a, b) => a - b);
  assert.deepEqual(numeric, sorted, houses.join(', '));
});

test('дом с литерой находится и по цифре, и целиком', () => {
  const withLetter = book.find((a) => /^\d+[А-Яа-я]$/.test(a.house));
  assert.ok(withLetter, 'в городе должны быть дома вида 12А');

  const byDigits = searchHouses(
    book,
    withLetter!.street,
    withLetter!.house.replace(/\D/g, ''),
  );
  assert.ok(byDigits.some((h) => h.house === withLetter!.house));

  const full = searchHouses(book, withLetter!.street, withLetter!.house);
  assert.ok(full.some((h) => h.house === withLetter!.house));
});

test('регистр дома не важен: «12а» и «12А» — один дом', () => {
  const entry = book.find((a) => /^\d+[А-Я]$/.test(a.house))!;
  assert.ok(findExact(book, entry.street, entry.house.toLowerCase()));
});

test('несуществующий дом не подтверждается', () => {
  assert.equal(findExact(book, 'улица Абая', '99999'), null);
});

test('несуществующая улица не находится', () => {
  assert.deepEqual(searchStreets(book, 'ъъъъъ'), []);
});

test('одна буква не должна совпадать со всем городом', () => {
  const { words } = parseQuery('а');
  const streets = searchStreets(book, 'а');
  // Поиск от одной буквы бессмысленен, но он не должен и падать
  assert.equal(words.length, 1);
  assert.ok(streets.length <= 8);
});

test('номер дома отделяется от названия', () => {
  assert.deepEqual(parseQuery('бухар жырау 12а'), {
    words: ['бухар', 'жырау'],
    house: '12а',
  });
});

test('нормализация схлопывает ё и казахские буквы', () => {
  assert.equal(normalize('Берёзовая'), 'березовая');
  assert.equal(normalize('Қонаев'), 'конаев');
  assert.equal(normalize('  улица   Абая  '), 'улица абая');
});

test('тип улицы выкидывается, название остаётся', () => {
  assert.deepEqual(streetTokens('проспект Дінмұхамед Қонаев'), [
    'динмухамед',
    'конаев',
  ]);
  assert.deepEqual(streetTokens('12-й Северный переулок'), ['12', 'й', 'северный']);
});

test('каждая улица города находится по своему же названию', () => {
  // Самая важная проверка: справочник бесполезен, если по части улиц
  // поиск молчит. Берём каждое название и ищем его последнее слово.
  // Сравниваем по ключу: подсказка отдаёт каноническое написание, а в
  // справочнике та же улица может лежать и под сокращённым.
  const streets = [...new Set(book.map((a) => a.street))];
  const missed: string[] = [];
  for (const street of streets) {
    const tokens = streetTokens(street);
    const probe = tokens[tokens.length - 1];
    if (!probe || probe.length < 3) continue;
    const found = searchStreets(book, probe, 50).map(streetKey);
    if (!found.includes(streetKey(street))) missed.push(street);
  }
  assert.deepEqual(missed, []);
});

test('весь город ищется быстрее, чем человек печатает следующую букву', () => {
  // Справочник живёт в памяти именно ради этого: подсказка не должна
  // отставать от ввода.
  const started = Date.now();
  for (const q of ['абая', 'берким', 'конаева', 'бухар жырау 12', 'машхур']) {
    searchStreets(book, q);
    searchAddresses(book, q);
  }
  const perQuery = (Date.now() - started) / 5;
  assert.ok(perQuery < 50, `${perQuery} мс на запрос`);
});

// ─── Опечатки (Дом, 12.12.2026) ──────────────────────────────────────
import { houseNumberOnly, editDistance, findLoose as findLooseT, searchAddresses as searchAddressesT, searchStreets as searchStreetsT, typoMatches, nearestHouses } from '../src/geo/address-search';

const typoBook = [
  { street: 'улица Беркимбаева', house: '12', lat: 51.7, lng: 75.3 },
  { street: 'улица Машхур Жусупа', house: '5', lat: 51.7, lng: 75.3 },
  { street: 'улица Абая', house: '38А', lat: 51.7, lng: 75.3 },
  { street: 'улица Абылай хана', house: '2', lat: 51.7, lng: 75.3 },
];

test('опечатка в улице: одна буква — находим, но только если точного нет', () => {
  for (const q of ['беркембаева', 'беркинбаева', 'бекримбаева', 'машгур жусупа', 'беркембаев']) {
    assert.ok(searchStreetsT(typoBook, q).length === 1, q);
  }
  assert.deepEqual(searchAddressesT(typoBook, 'беркембаева 12').map((a) => a.house), ['12']);
  // Короткие слова не «угадываем»: «абая» не должна найти «абыл…»
  assert.deepEqual(searchStreetsT(typoBook, 'абая'), ['улица Абая']);
  assert.equal(typoMatches('абы', 'абая'), false);
  // «ленина» опечаткой ничего не находит — только как старое название Машхур Жусупа
  assert.deepEqual(searchStreetsT(typoBook, 'ленина'), ['улица Машхур Жусупа']);
  assert.equal(searchStreetsT(typoBook, 'лермонтова').length, 0);
  assert.equal(editDistance('беркембаева', 'беркимбаева'), 1);
});

test('курьерская раздача тоже находит точку дома с опечаткой в адресе заказа', () => {
  assert.equal(findLooseT(typoBook, 'Беркинбаева', '12')?.lat, 51.7);
});

test('ближайший дом по геолокации: самый близкий первым, дубль написания один раз', () => {
  const entries = [
    { street: 'улица Бухар Жырау', house: '10', lat: 51.7300, lng: 75.3200 },
    { street: 'улица Бухар Жырау', house: '12', lat: 51.7302, lng: 75.3200 },
    { street: 'Бухар Жырау', house: '10', lat: 51.73001, lng: 75.32001 },
    { street: 'улица Абая', house: '1', lat: 51.7400, lng: 75.3200 }, // ~1,1 км
    { street: 'улица Абая', house: '2' }, // без точки
  ];
  const found = nearestHouses(entries, 51.73001, 75.32, 150, 3);
  assert.deepEqual(
    found.map((f) => `${f.street}, ${f.house}`),
    ['улица Бухар Жырау, 10', 'улица Бухар Жырау, 12'],
  );
  assert.ok(found[0].meters < 5);
  assert.deepEqual(nearestHouses(entries, NaN, 75.32), []);
  assert.deepEqual(nearestHouses(entries, 51.80, 75.32), []);
});

test('координаты дома, записанного в справочнике дважды под разными названиями', () => {
  const book = [
    { street: 'проспект Дінмұхамед Қонаев', house: '134', lat: 51.7300, lng: 75.3300 },
    { street: 'Қонаев', house: '134', lat: 51.73003, lng: 75.33004 },
    { street: 'улица Абая', house: '134', lat: 51.75, lng: 75.30 },
  ];
  const found = findLooseT(book, 'Кунаева', '134');
  assert.ok(found, 'дом найден');
  assert.equal(Math.round(found!.lat! * 1000), 51730);

  // Те же названия, но точки в разных концах города — не угадываем
  const far = [
    { street: 'проспект Дінмұхамед Қонаев', house: '134', lat: 51.7300, lng: 75.3300 },
    { street: 'Қонаев', house: '134', lat: 51.7600, lng: 75.3600 },
  ];
  assert.equal(findLooseT(far, 'Кунаева', '134'), null);
});

test('дом с дробью одной строкой: «беркимбаева 95/1» (19.12.2026)', () => {
  const E = [
    { street: 'улица Беркимбаева', house: '95/1', lat: 1, lng: 1 },
    { street: 'улица Беркимбаева', house: '95', lat: 1, lng: 1 },
    { street: 'улица Маншук Маметовой', house: '54/3', lat: 2, lng: 2 },
  ];
  assert.deepEqual(parseQuery('беркимбаева 95/1'), { words: ['беркимбаева'], house: '951' });
  assert.deepEqual(parseQuery('12-я линейная 5'), { words: ['12', 'я', 'линейная'], house: '5' });
  assert.deepEqual(parseQuery('207 квартал'), { words: ['207'], house: null });
  assert.deepEqual(searchAddresses(E, 'беркимбаева 95/1').map((e) => e.house), ['95/1']);
  assert.equal(findLoose(E, 'Маншук Маметова', '54/3')?.street, 'улица Маншук Маметовой');
});

test('старое название улицы находит дом под новым (19.12.2026)', () => {
  const E = [
    { street: 'улица Машхур Жусупа', house: '5', lat: 1, lng: 1 },
    { street: 'улица Мухтара Ауэзова', house: '47Б', lat: 1, lng: 1 },
    { street: 'улица Маншук Маметовой', house: '54/3', lat: 2, lng: 2 },
    { street: 'Московская', house: '3', lat: 3, lng: 3 },
    { street: 'Западная (Энергостроитель)', house: '7', lat: 4, lng: 4 },
    { street: 'улица Ерганата Кошербаева', house: '7', lat: 5, lng: 5 },
  ];
  assert.equal(findLoose(E, 'Ленина', '5')?.street, 'улица Машхур Жусупа');
  assert.equal(findLoose(E, 'ул. Карла Маркса', '47б')?.street, 'улица Мухтара Ауэзова');
  assert.equal(searchAddresses(E, 'московская 54/3')[0]?.street, 'улица Маншук Маметовой');
  // Новое название — первым, старое из OSM тоже остаётся
  assert.deepEqual(searchStreets(E, 'московская'), ['улица Маншук Маметовой', 'Московская']);
  // «Западная (Энергостроитель)» — не та Западная: не переносим
  assert.equal(findLoose(E, 'Западная (Энергостроитель)', '7')?.street, 'Западная (Энергостроитель)');
  assert.equal(findLoose(E, 'Западная', '7')?.street, 'улица Ерганата Кошербаева');
});

test('переименованные улицы в настоящем справочнике, в обе стороны', () => {
  const first = (q: string) => searchStreets(book, q)[0];
  assert.equal(first('Московская'), 'улица Маншук Маметовой');
  assert.equal(first('Карла Маркса'), 'улица Мухтара Ауэзова');
  assert.equal(first('Строительная'), 'улица Бауыржана Момышулы');
  assert.equal(first('Киевская'), 'улица Шакарим');
  // В OSM ещё старое — находим по новому
  assert.equal(first('энергетиктер'), 'улица Энергетиков');
  assert.equal(first('сарыарка'), 'улица Комиссаров');
  // Посёлковые улицы под новое название не уводим
  assert.ok(!searchStreets(book, 'комиссаров').includes('Сарыарка (Атыгай)'));
  // «көшесі» — тип улицы, а не слово для опечаток
  assert.deepEqual(searchStreets(book, 'кошербаева'), ['улица Ерганата Кушербаева']);
});

test('один дом — одна строка подсказки, даже под двумя названиями', () => {
  const E: AddressEntry[] = [
    { street: 'улица Маншук Маметовой', house: '67', lat: 51.7150617, lng: 75.2935923 },
    { street: 'улица Маншук Маметовой', house: '69', lat: 51.7152469, lng: 75.2917791 },
    { street: 'Московская', house: '67', lat: 51.715097, lng: 75.293698 },
    { street: 'улица Беркимбаева', house: '95/1', lat: 51.723724, lng: 75.3057014 },
    { street: 'улица Естая Беркимбаева', house: '95/1', lat: 51.723675, lng: 75.305722 },
  ];
  assert.deepEqual(
    searchAddresses(E, 'московская 6').map((e) => `${e.street}, ${e.house}`),
    ['улица Маншук Маметовой, 67', 'улица Маншук Маметовой, 69'],
  );
  assert.deepEqual(
    searchAddresses(E, 'беркимбаева 95/1').map((e) => e.street),
    ['улица Беркимбаева'],
  );
});

test('имя перед фамилией в названии улицы: «Естая Беркимбаева»', () => {
  assert.equal(withoutFirstName('Естая Беркимбаева 95/1'), 'беркимбаева 951');
  assert.equal(withoutFirstName('Беркимбаева 95'), null);
  const E: AddressEntry[] = [{ street: 'улица Беркимбаева', house: '95/1', lat: 1, lng: 1 }];
  assert.equal(findLoose(E, 'улица Естая Беркимбаева', '95/1')?.street, 'улица Беркимбаева');
  assert.equal(searchAddresses(E, 'естая беркимбаева 95/1')[0]?.house, '95/1');
  assert.deepEqual(searchStreets(E, 'естая беркимбаева'), ['улица Беркимбаева']);
  // На настоящем справочнике полное название по-прежнему находится напрямую
  assert.equal(searchAddresses(book, 'каныша сатпаева 38')[0]?.street, 'улица Каныша Сатпаева');
});

test('тот же номер дома, записанный как попало', () => {
  assert.ok(sameHouseNumber('186', '186 сто 4 колеса'));
  assert.ok(sameHouseNumber('32', '32'));
  assert.ok(sameHouseNumber('22/4', '22/4'));
  assert.ok(sameHouseNumber('192Е', '192 е'));
  assert.ok(sameHouseNumber('15', 'дом 15'));
  // Дробь и литера — уже другой дом
  assert.ok(!sameHouseNumber('7', 'дом 7-2'));
  assert.ok(!sameHouseNumber('54', '54/3'));
  assert.ok(!sameHouseNumber('2', '2 А'));
  assert.ok(!sameHouseNumber('2', '2а'));
  assert.ok(!sameHouseNumber('163', '56'));
});

test('адреса заказов «как попало»: магазин, приписка, опечатка (20.12.2026)', () => {
  const E: AddressEntry[] = [
    { street: 'улица Мұхтар Әуезов', house: '24', lat: 1, lng: 1 },
    { street: 'улица Энергетиков', house: '106', lat: 2, lng: 2 },
    { street: 'улица Казбека Нуралина', house: '186', lat: 3, lng: 3 },
    { street: 'улица Маншук Маметовой', house: '59', lat: 4, lng: 4 },
    { street: 'улица Беркимбаева', house: '22', lat: 5, lng: 5 },
    { street: 'Береке проезд', house: '22', lat: 6, lng: 6 },
    { street: 'улица Бауыржана Момышулы', house: '30', lat: 7, lng: 7 },
    { street: 'улица Машхур Жусупа', house: '40', lat: 8, lng: 8 },
    { street: '13-й Южный переулок', house: '40', lat: 9, lng: 9 },
  ];
  assert.equal(findLoose(E, 'Шарм Шоп', 'ауезова 24')?.street, 'улица Мұхтар Әуезов');
  assert.equal(findLoose(E, 'энергетиктер', 'энергетиков 106')?.house, '106');
  assert.equal(findLoose(E, 'улица Казбека Нуралина', '186 сто 4 колеса')?.house, '186');
  assert.equal(findLoose(E, 'улица Маншук Маметовой', '59 пожарная часть')?.house, '59');
  assert.equal(findLoose(E, 'Беркембаева', '22')?.street, 'улица Беркимбаева');
  assert.equal(findLoose(E, 'Бауржан Момушулы', '30')?.street, 'улица Бауыржана Момышулы');
  // Литера — другой дом: «40 г» не «40»
  assert.equal(findLoose(E, 'улица Машхур Жусупа', '40 г'), null);
  // «18 южный» — не 13-й Южный
  assert.equal(findLoose(E, '18 южный', '40'), null);
  assert.deepEqual(searchAddresses(E, '18 южный 40'), []);
});

test('номер дома без приписки', () => {
  assert.equal(houseNumberOnly('186 сто 4 колеса'), '186');
  assert.equal(houseNumberOnly('12 дом'), '12');
  assert.equal(houseNumberOnly('дом 76'), '76');
  assert.equal(houseNumberOnly('76'), null);
  assert.equal(houseNumberOnly('40 г'), null);
  assert.equal(houseNumberOnly('7-2'), null);
  assert.equal(houseNumberOnly('25/1'), null);
});
