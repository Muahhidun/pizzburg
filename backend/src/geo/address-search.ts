/**
 * Поиск по адресному справочнику города.
 *
 * Логика вынесена из сервиса отдельным чистым модулем: это единственное
 * место, где решается, найдёт ли человек свой дом, и его нужно проверять
 * тестами, а не на живых клиентах.
 */

export interface AddressEntry {
  street: string;
  house: string;
  lat?: number | null;
  lng?: number | null;
}

/// Слова-типы улиц. В справочнике они есть («улица Абая»), а человек их
/// почти никогда не печатает — выкидываем с обеих сторон, чтобы «абая»
/// находило «улицу Абая», а «улица абая» не считалось другим запросом.
const STREET_TYPES = new Set([
  'улица',
  'ул',
  'проспект',
  'пр',
  'пр-т',
  'переулок',
  'пер',
  'бульвар',
  'б-р',
  'шоссе',
  'микрорайон',
  'мкр',
  'мкрн',
  'квартал',
  'проезд',
  'тупик',
  'площадь',
  'пл',
  'köşe',
  'көше',
  'даңғылы',
  'дангылы',
  'шағын',
  'ауданы',
  // Сравниваем уже после normalize(), где «ө» стало «о», «і» — «и»: казахские
  // типы выше так не совпадали, и «Кеншілер көшесі» была отдельной улицей
  // от «улицы Кеншилер», а «көшесі» ловила опечатки (19.12.2026)
  'коше',
  'кошеси',
  'шагын',
]);

/// Казахская кириллица к русской. Клиент печатает «Конаева», а в OSM
/// улица записана как «Дінмұхамед Қонаев» — без этого он свой дом не найдёт.
const KZ_TO_RU: Record<string, string> = {
  ә: 'а',
  ғ: 'г',
  қ: 'к',
  ң: 'н',
  ө: 'о',
  ұ: 'у',
  ү: 'у',
  һ: 'х',
  і: 'и',
  ё: 'е',
};

/**
 * Память на разбор строк. Каждый поиск проходит весь справочник (~7 700
 * домов) несколько раз, и разбор одних и тех же 300 названий занимал почти
 * всё время: рейтинг курьеров (адреса доставок за 4 недели) останавливал
 * сервер на 30–50 с (25.12.2026). Размер ограничен: сюда попадают и запросы
 * клиентов.
 */
const MEMO_LIMIT = 50_000;
function memo<T>(fn: (value: string) => T): (value: string) => T {
  const seen = new Map<string, T>();
  return (value) => {
    let hit = seen.get(value);
    if (hit === undefined) {
      hit = fn(value);
      if (seen.size >= MEMO_LIMIT) seen.clear();
      seen.set(value, hit);
    }
    return hit;
  };
}

const normalizeMemo = memo((value) =>
  value
    .toLowerCase()
    .replace(/[әғқңөұүһіё]/g, (ch) => KZ_TO_RU[ch] ?? ch)
    .replace(/[^a-zа-я0-9]+/gi, ' ')
    .trim(),
);

/** Приводит строку к виду, в котором её можно сравнивать с запросом */
export function normalize(value: string): string {
  return normalizeMemo(value);
}

const streetTokensMemo = memo((street): readonly string[] =>
  normalize(street)
    .split(' ')
    .filter((w) => w && !STREET_TYPES.has(w)),
);

/** Значимые слова названия: без типа улицы и без пустых */
export function streetTokens(street: string): readonly string[] {
  return streetTokensMemo(street);
}

/**
 * Ключ улицы: название без типа и без написания.
 *
 * В OSM одна и та же улица записана по-разному — «улица Бухар Жырау» (168
 * домов) и «Бухар Жырау» (12). Для человека это одна улица, и две строки в
 * подсказках он прочитает как ошибку. Сравниваем и группируем по ключу,
 * а показываем самое распространённое написание.
 */
export function streetKey(street: string): string {
  return streetKeyMemo(street);
}
const streetKeyMemo = memo((street) => streetTokens(street).join(' '));

/**
 * Совпадает ли слово запроса со словом названия.
 *
 * Обычный префикс покрывает «берким» → «Беркимбаева». Обратный префикс
 * нужен для склонений: человек печатает «конаева», а в справочнике стоит
 * «Қонаев» — запрос длиннее хранимого слова. Ограничение в 4 символа
 * не даёт «а» совпасть с чем угодно.
 */
function wordMatches(token: string, word: string, fuzzy = false): boolean {
  if (word.startsWith(token)) return true;
  if (token.length >= 4 && token.startsWith(word) && word.length >= 4) return true;
  return fuzzy && typoMatches(token, word);
}

/**
 * Опечатка (Дом, 12.12.2026): «беркембаева», «беркинбаева» при «Беркимбаева»,
 * «машгур» при «Машхур» не находились вовсе — человек жал «моего адреса нет»,
 * и заказ уходил без точки. Разрешаем 1 ошибку в словах от 5 букв и 2 — от
 * 9, сравнивая и со всем словом, и с его началом той же длины (человек ещё
 * печатает). Включается, только если без опечаток ничего не нашлось.
 */
export function typoMatches(rawToken: string, rawWord: string): boolean {
  if (rawToken.length < 5 || /^\d/.test(rawToken)) return false;
  const token = fold(rawToken);
  const word = fold(rawWord);
  // «ъъъъъ» после свёртки пустое — совпало бы со всем городом
  if (token.length < 5) return false;
  const max = token.length >= 9 ? 2 : 1;
  if (Math.abs(word.length - token.length) <= max && editDistance(token, word, max) <= max) return true;
  // Человек ещё печатает: сравниваем с началом слова той же длины
  if (word.length > token.length && editDistance(token, word.slice(0, token.length), max) <= max) return true;
  // Склонение: «жамбила» при «Жамбыл» — окончание лишнее
  return word.length >= 5 && token.length > word.length && editDistance(token.slice(0, word.length), word, max) <= max;
}

/** Буквы, которые путают на слух: «Ауэзова» — «Ауезова», «Жамбыл» — «Жамбил» */
function fold(w: string): string {
  return w
    .replace(/э/g, 'е')
    .replace(/ы/g, 'и')
    .replace(/й/g, 'и')
    .replace(/[ьъ]/g, '')
    .replace(/(.)\1+/g, '$1');
}

/** Расстояние с перестановкой соседних букв; дальше `max` не считаем точно */
export function editDistance(a: string, b: string, max = Infinity): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  const d: number[][] = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
    }
  }
  return d[a.length][b.length];
}

const isNumberToken = (token: string) => /^\d/.test(token);

export interface ParsedQuery {
  words: string[];
  house: string | null;
}

/** Разбирает «абая 38а» на слова названия и номер дома */
export function parseQuery(query: string): ParsedQuery {
  const tokens = normalize(query)
    .split(' ')
    .filter((t) => t && !STREET_TYPES.has(t));

  // Дом — только **последний** числовой кусок и только если перед ним что-то
  // есть. Иначе «207 квартал» превратится в дом без улицы и не найдётся
  // вовсе, а в «12-я линейная 5» домом станет «12».
  //
  // Дробь — тоже дом (19.12.2026): «беркимбаева 95/1» разбивалось на «95»
  // и «1», «95» уходило в название улицы, и клиент не находил ничего. Два
  // числа подряд в конце — один номер «95/1» (в справочнике он «951»).
  let start = tokens.length;
  while (start > 1 && tokens.length - start < 2 && isNumberToken(tokens[start - 1])) start--;
  const hasHouse = start < tokens.length;
  return {
    words: tokens.slice(0, start),
    house: hasHouse ? tokens.slice(start).join('') : null,
  };
}

function streetMatches(words: string[], tokens: readonly string[], fuzzy = false): boolean {
  return words.every((word) => tokens.some((t) => wordMatches(word, t, fuzzy)));
}

/**
 * Насколько хорошо название подошло: меньше — лучше.
 *
 * Совпадение с начала названия ценнее совпадения с середины: человек,
 * набравший «бух», ищет «Бухар Жырау», а не «улицу Мухтара Ауэзова».
 */
function streetScore(words: string[], tokens: readonly string[], fuzzy = false): number {
  let score = 0;
  for (const word of words) {
    let index = tokens.findIndex((t) => wordMatches(word, t));
    // С опечаткой — хуже любого точного совпадения
    if (index < 0 && fuzzy) {
      index = tokens.findIndex((t) => wordMatches(word, t, true));
      score += 50 + editDistance(word, tokens[index].slice(0, word.length));
    }
    score += index * 10;
    score += Math.max(0, tokens[index].length - word.length);
  }
  return score + tokens.length;
}

/// Самое распространённое написание в группе: по нему стоит больше домов,
/// значит именно его и считают правильным те, кто размечал город.
function canonical(names: Map<string, number>): string {
  let best = '';
  let bestCount = -1;
  for (const [name, count] of names) {
    if (count > bestCount || (count === bestCount && name.length > best.length)) {
      best = name;
      bestCount = count;
    }
  }
  return best;
}

/**
 * Улицы по запросу. Пока номер дома не введён, показывать дома
 * бессмысленно: на улице Беркимбаева их 217, и первые восемь не значат
 * ничего.
 */
export function searchStreets(
  entries: AddressEntry[],
  query: string,
  limit = 8,
): string[] {
  const exact = streetsBy(entries, query, limit, false);
  let direct = exact.length ? exact : streetsBy(entries, query, limit, true);
  const short = withoutFirstName(query);
  if (direct.length === 0 && short) direct = streetsBy(entries, short, limit, false);
  if (direct.length === 0 && short) direct = streetsBy(entries, short, limit, true);
  // Старое название — сначала улица под новым
  const renamed = renamedQueries(query)
    .flatMap((q) => streetsBy(entries, q, limit, false))
    .filter((street) => !inVillage(street));
  return [...new Set([...renamed, ...direct])].slice(0, limit);
}

/**
 * Переименованные улицы Экибастуза (список Дома, 19.12.2026). Люди и
 * старые записи в OSM пишут «Ленина», «Московская», «Карла Маркса» — дом
 * должен находиться и под старым названием, и показываться под новым.
 * Справа — основа нового названия, как она совпадёт со справочником при
 * любом окончании и казахском/русском написании.
 *
 * Номерные проезды («1-й Северный проезд» → Дуйсембаева и т. п.) не
 * переносим: тип улицы при сравнении отбрасывается, и «1-й Северный
 * переулок», который есть сейчас, тоже ушёл бы на новое название.
 */
export const RENAMED_STREETS: ReadonlyArray<readonly [old: string, now: string]> = [
  ['Строительная', 'Момышулы'],
  ['Горняков', 'Кеншилер'],
  ['Московская', 'Маметов'],
  ['Энергетиков', 'Энергетиктер'],
  ['Киевская', 'Шакарим'],
  ['Новоселов', 'Молдагулов'],
  ['70 лет ВЛКСМ', 'Болашак'],
  ['Комиссаров', 'Сарыарка'],
  ['Крупской', 'Ынтымак'],
  ['Западная', 'Кошербаев'],
  ['Декабристов', 'Жигер'],
  ['Молодогвардейцев', 'Татулык'],
  ['Октябрьская', 'Акжол'],
  ['Пионерская', 'Балдаурен'],
  ['Советов', 'Наурыз'],
  ['Омская', 'Астана'],
  ['Энергостроителей', 'Марденов'],
  ['Октябрьский', 'Береке'],
  ['Школьный', 'Сагиденов'],
  ['Комсомольский', 'Нурлы'],
  ['Геологическая', 'Нуралин'],
  ['Ленина', 'Машхур Жусуп'],
  ['Привокзальная', '50 лет Экибастуз'],
  ['Урожайная', 'Маргулан'],
  ['Карла Маркса', 'Ауэзов'],
  ['Энергетическая', '40 лет Экибастуз'],
  ['Отрар', 'Кудушев'],
  ['Широтный', 'Кадренов'],
];

const RENAMED_TOKENS = RENAMED_STREETS.map(([old, now]) => ({
  old,
  now,
  oldTokens: streetTokens(old),
  nowTokens: streetTokens(now),
}));

/** Слово запроса — это слово названия: с начала, или с лишним окончанием («кошербаева») */
const nameWord = (w: string, t: string) =>
  isNumberToken(w) ? t === w : w.length >= 4 && (t.startsWith(w) || (t.length >= 4 && w.startsWith(t)));

/**
 * Тот же запрос под другим названием улицы, в обе стороны: «ленина 5» →
 * «Машхур Жусуп 5» (клиент помнит старое), «энергетиктер 5» → «Энергетиков 5»
 * (в OSM ещё старое).
 */
export function renamedQueries(query: string): string[] {
  const { words, house } = parseQuery(query);
  if (words.length === 0) return [];
  const out: string[] = [];
  for (const r of RENAMED_TOKENS) {
    if (words.every((w) => r.oldTokens.some((t) => nameWord(w, t)))) out.push(r.now);
    else if (words.every((w) => r.nowTokens.some((t) => nameWord(w, t)))) out.push(r.old);
  }
  return out.map((name) => (house ? `${name} ${house}` : name));
}

/// Улица с посёлком в скобках — «Западная (Энергостроитель)», «Сарыарка
/// (Атыгай)» — это другая улица, не переименованная городская
const inVillage = (street: string) => street.includes('(');

function streetsBy(entries: AddressEntry[], query: string, limit: number, fuzzy: boolean): string[] {
  const { words } = parseQuery(query);
  if (words.length === 0) return [];

  const best = new Map<
    string,
    { score: number; names: Map<string, number> }
  >();
  for (const entry of entries) {
    const tokens = streetTokens(entry.street);
    if (!streetMatches(words, tokens, fuzzy)) continue;
    const key = tokens.join(' ');
    const score = streetScore(words, tokens, fuzzy);
    const group = best.get(key) ?? { score, names: new Map() };
    group.score = Math.min(group.score, score);
    group.names.set(entry.street, (group.names.get(entry.street) ?? 0) + 1);
    best.set(key, group);
  }

  return [...best.values()]
    .sort(
      (a, b) => a.score - b.score || canonical(a.names).localeCompare(canonical(b.names), 'ru'),
    )
    .slice(0, limit)
    .map((group) => canonical(group.names));
}

/** Дома на конкретной улице, отсортированные по-человечески: 2, 10, 10А */
export function searchHouses(
  entries: AddressEntry[],
  street: string,
  query = '',
  limit = 30,
): AddressEntry[] {
  const target = streetKey(street);
  const prefix = normalize(query).replace(/\s+/g, '');

  return entries
    .filter(
      (e) =>
        streetKey(e.street) === target &&
        (!prefix || normalize(e.house).replace(/\s+/g, '').startsWith(prefix)),
    )
    .sort((a, b) => a.house.localeCompare(b.house, 'ru', { numeric: true }))
    .slice(0, limit);
}

/**
 * Полные адреса — когда человек ввёл и улицу, и номер одной строкой.
 * Используется подсказками в приложении: «абая 38» должно сразу давать
 * готовый адрес, а не заставлять выбирать улицу и печатать дом заново.
 */
export function searchAddresses(
  entries: AddressEntry[],
  query: string,
  limit = 8,
): AddressEntry[] {
  const exact = addressesBy(entries, query, limit, false);
  let direct = exact.length ? exact : addressesBy(entries, query, limit, true);
  const short = withoutFirstName(query);
  if (direct.length === 0 && short) direct = addressesBy(entries, short, limit, false);
  if (direct.length === 0 && short) direct = addressesBy(entries, short, limit, true);
  const renamed = renamedQueries(query)
    .flatMap((q) => addressesBy(entries, q, limit, false))
    .filter((e) => !inVillage(e.street));
  return oneBuildingOnce([...renamed, ...direct]).slice(0, limit);
}

const compactHouse = memo((house) => normalize(house).replace(/\s+/g, ''));

/**
 * Один дом — одна строка подсказки (19.12.2026). «Московская, 67» и «улица
 * Маншук Маметовой, 67» — одно здание под старым и новым названием, и
 * клиенту незачем выбирать между ними. Тот же номер и точки рядом — тот же
 * дом; первым стоит лучшее совпадение, его и оставляем.
 */
function oneBuildingOnce(list: AddressEntry[]): AddressEntry[] {
  const kept: AddressEntry[] = [];
  for (const e of list) {
    const h = compactHouse(e.house);
    const twin = kept.some(
      (k) =>
        compactHouse(k.house) === h &&
        (streetKey(k.street) === streetKey(e.street) ||
          (typeof k.lat === 'number' &&
            typeof k.lng === 'number' &&
            typeof e.lat === 'number' &&
            typeof e.lng === 'number' &&
            metersBetween(k.lat, k.lng, e.lat, e.lng) <= SAME_BUILDING_M)),
    );
    if (!twin) kept.push(e);
  }
  return kept;
}

/**
 * Запрос без имени перед фамилией: «Естая Беркимбаева 95/1» → «Беркимбаева
 * 95/1». 2ГИС пишет «улица Естая Беркимбаева», OSM — «улица Беркимбаева»,
 * и имени в справочнике может не быть вовсе. Только когда полный запрос не
 * нашёл ничего.
 */
export function withoutFirstName(query: string): string | null {
  const { words, house } = parseQuery(query);
  if (words.length < 2) return null;
  const last = words[words.length - 1];
  if (last.length < 4 || isNumberToken(last)) return null;
  // Отбрасываем только имя: «18 южный» — это не «Южный» (20.12.2026:
  // подсказка давала «13-й Южный переулок» вместо 18-го)
  if (words.slice(0, -1).some((w) => isNumberToken(w) || w.length < 3)) return null;
  return house ? `${last} ${house}` : last;
}

function addressesBy(entries: AddressEntry[], query: string, limit: number, fuzzy: boolean): AddressEntry[] {
  const { words, house } = parseQuery(query);
  if (words.length === 0 || !house) return [];

  return entries
    .map((entry) => {
      // Сначала дом: это дёшево и отсекает почти весь справочник
      const normalizedHouse = compactHouse(entry.house);
      if (!normalizedHouse.startsWith(house)) return null;
      const tokens = streetTokens(entry.street);
      if (!streetMatches(words, tokens, fuzzy)) return null;
      return {
        entry,
        score:
          streetScore(words, tokens, fuzzy) + (normalizedHouse.length - house.length),
      };
    })
    .filter((x): x is { entry: AddressEntry; score: number } => x !== null)
    .sort(
      (a, b) =>
        a.score - b.score ||
        a.entry.house.localeCompare(b.entry.house, 'ru', { numeric: true }),
    )
    .slice(0, limit)
    .map((x) => x.entry);
}

/** Есть ли такой адрес в справочнике — проверка перед оформлением заказа */
export function findExact(
  entries: AddressEntry[],
  street: string,
  house: string,
): AddressEntry | null {
  const s = streetKey(street);
  const h = compactHouse(house);
  return entries.find((e) => compactHouse(e.house) === h && streetKey(e.street) === s) ?? null;
}

/**
 * Дом по адресу, записанному «как попало»: «Ауэзова 47б» при «улице
 * Мухтара Ауэзова, 47Б» в справочнике. Нужен раздаче курьеров — без
 * точки не понять, в одну ли сторону два заказа (28.11.2026: адрес
 * заведения не находился, и все связки шли «без координат»).
 *
 * Дом должен совпасть точно, а улица — однозначно: если под запрос
 * подходят две разные улицы, лучше не знать точку, чем знать неверную.
 */
export function findLoose(
  entries: AddressEntry[],
  street: string,
  house: string,
): AddressEntry | null {
  const found = findLooseOnce(entries, street, house);
  if (found) return found;
  // «Шарм Шоп» + «ауезова 24», «энергетиктер» + «энергетиков 106»: улица
  // вписана в поле дома, а в поле улицы — магазин или другое написание
  const inHouse = house.trim().match(STREET_IN_HOUSE);
  if (inHouse && streetTokens(inHouse[1]).some((w) => w.length >= 3 && !isNumberToken(w))) {
    const again = findLooseOnce(entries, inHouse[1], inHouse[2]);
    if (again) return again;
  }
  // «186 сто 4 колеса», «59 пожарная часть», «12 дом», «дом 76» — номер
  // и приписка. Литера и дробь — уже другой дом, их не отрезаем
  const number = houseNumberOnly(house);
  return number ? findLooseOnce(entries, street, number) : null;
}

/** «ауезова 24» в поле дома: слова и номер в конце */
const STREET_IN_HOUSE = /^([^\d]*[a-zа-яёәғқңөұүһі][^\d]*?)[\s,]+(?:д\.?|дом)?\s*(\d+\s*[а-яёa-z]?(?:\s*[/-]\s*\d+)?)\s*$/i;

/** Номер дома без приписки; null — приписки нет или это литера/дробь */
export function houseNumberOnly(house: string): string | null {
  const typed = house.toLowerCase().trim();
  const raw = typed.replace(/^(?:дом|д\.)\s*/, '');
  const m = raw.match(/^(\d+)\s*(.*)$/s);
  if (!m) return null;
  if (!m[2].trim()) return raw !== typed ? m[1] : null;
  return sameHouseNumber(m[1], raw) ? m[1] : null;
}

function findLooseOnce(
  entries: AddressEntry[],
  street: string,
  house: string,
): AddressEntry | null {
  const exact = findExact(entries, street, house);
  if (exact) return exact;
  const h = normalize(house).replace(/\s+/g, '');
  if (!h) return null;
  const found = searchAddresses(entries, `${street} ${house}`, 50).filter(
    (e) => compactHouse(e.house) === h,
  );
  // «Ленина 5» — это «Машхур Жусупа, 5»: сначала дом под новым названием
  const renamed = renamedQueries(`${street} ${house}`).flatMap((q) =>
    addressesBy(entries, q, 50, false).filter(
      (e) => !inVillage(e.street) && compactHouse(e.house) === h,
    ),
  );
  if (renamed.length > 0 && new Set(renamed.map((e) => streetKey(e.street))).size === 1) return renamed[0];
  if (found.length === 0) return null;
  if (new Set(found.map((e) => streetKey(e.street))).size === 1) return found[0];
  // «Беркембаева 22»: с опечаткой подходят и «Беркимбаева», и «Береке» —
  // берём улицу, к которой написание заметно ближе (20.12.2026)
  const closest = closestStreet(found, street);
  if (closest) return closest;
  // Один дом в OSM бывает записан дважды: «проспект Дінмұхамед Қонаев» и
  // «Қонаев», «улица Бухар Жырау» и «Бухар Жырау». Разные названия, но
  // точки в одном здании — это тот же дом. Разные же дома с одним номером
  // на похожих улицах стоят далеко, и там честно не угадываем.
  const first = found[0];
  if (typeof first.lat !== 'number' || typeof first.lng !== 'number') return null;
  const sameBuilding = found.every(
    (e) =>
      typeof e.lat === 'number' &&
      typeof e.lng === 'number' &&
      metersBetween(first.lat!, first.lng!, e.lat, e.lng) <= SAME_BUILDING_M,
  );
  return sameBuilding ? first : null;
}

/**
 * Тот же номер дома, записанный как попало: «дом 7-2» — это 7, «186 сто 4
 * колеса» — 186. Буква сразу за номером — уже другой дом: «2 А» не «2».
 */
export function sameHouseNumber(directory: string, typed: string): boolean {
  const d = compactHouse(directory);
  const t = compactHouse(typed);
  if (!d || !t) return false;
  if (d === t) return true;
  if (!/^[0-9]+$/.test(d)) return false;
  const m = typed.toLowerCase().trim().replace(/^дом\s*/, '').match(/^([0-9]+)\s*(.*)$/s);
  if (!m || m[1] !== d) return false;
  const rest = m[2];
  // «7/2», «7-2» — дробь, другой корпус; «2 А», «2а», «2к1» — литера
  if (/^[/-]?\s*[0-9]/.test(rest)) return false;
  if (/^-?\s*\p{L}(?!\p{L})/u.test(rest)) return false;
  return true;
}

/**
 * Улица, чьё название ближе всех к написанному: на 1–2 буквы, и все
 * остальные — хотя бы на 2 дальше. Иначе не угадываем.
 */
function closestStreet(found: AddressEntry[], street: string): AddressEntry | null {
  const words = parseQuery(street).words.filter((w) => !isNumberToken(w));
  if (words.length === 0) return null;
  const distance = (e: AddressEntry) => {
    const tokens = streetTokens(e.street).map(fold);
    return words.reduce((sum, w) => sum + Math.min(...tokens.map((t) => editDistance(fold(w), t, 6))), 0);
  };
  const byStreet = new Map<string, { entry: AddressEntry; d: number }>();
  for (const e of found) {
    const key = streetKey(e.street);
    const d = distance(e);
    const cur = byStreet.get(key);
    if (!cur || d < cur.d) byStreet.set(key, { entry: e, d });
  }
  const ranked = [...byStreet.values()].sort((a, b) => a.d - b.d);
  if (ranked.length < 2) return ranked[0]?.entry ?? null;
  return ranked[0].d <= 2 && ranked[1].d - ranked[0].d >= 2 ? ranked[0].entry : null;
}

/** Две точки ближе — один и тот же дом, записанный дважды */
const SAME_BUILDING_M = 60;

/** Расстояние в метрах между двумя точками (достаточно для города) */
export function metersBetween(
  aLat: number,
  aLng: number,
  bLat: number,
  bLng: number,
): number {
  const rad = Math.PI / 180;
  const x = (bLng - aLng) * rad * Math.cos(((aLat + bLat) / 2) * rad);
  const y = (bLat - aLat) * rad;
  return Math.sqrt(x * x + y * y) * 6_371_000;
}

/**
 * Дома рядом с точкой — для кнопки «Определить автоматически».
 *
 * Клиент пишет адрес на слух: Беркимбаева, Беркембаева, Беркинбаева.
 * Геолокация телефона этих ошибок не делает — берём дом из справочника,
 * а не текст. Телефон ошибается на 10–50 м, а точка дома в OSM — середина
 * здания, поэтому отдаём несколько ближайших: клиент выберет свой.
 * Один дом в OSM бывает записан дважды («улица Бухар Жырау» и «Бухар
 * Жырау») — показываем его один раз, самым распространённым написанием.
 */
export function nearestHouses(
  entries: AddressEntry[],
  lat: number,
  lng: number,
  maxMeters = 150,
  limit = 3,
): (AddressEntry & { meters: number })[] {
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return [];
  const streetCount = new Map<string, number>();
  for (const e of entries) {
    streetCount.set(e.street, (streetCount.get(e.street) ?? 0) + 1);
  }
  const best = new Map<string, AddressEntry & { meters: number }>();
  for (const e of entries) {
    if (typeof e.lat !== 'number' || typeof e.lng !== 'number') continue;
    const meters = metersBetween(lat, lng, e.lat, e.lng);
    if (meters > maxMeters) continue;
    const key = `${streetKey(e.street)}|${normalize(e.house).replace(/ /g, '')}`;
    const prev = best.get(key);
    const popular =
      prev && (streetCount.get(e.street) ?? 0) > (streetCount.get(prev.street) ?? 0);
    if (!prev) best.set(key, { ...e, meters });
    else best.set(key, {
      ...(popular ? e : prev),
      meters: Math.min(prev.meters, meters),
    });
  }
  return [...best.values()]
    .sort((a, b) => a.meters - b.meters)
    .slice(0, limit)
    .map((e) => ({ ...e, meters: Math.round(e.meters) }));
}
