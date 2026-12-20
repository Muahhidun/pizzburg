import assert from 'node:assert/strict';
import test from 'node:test';
import { groupMissing, handoffSuggestion, houseKey, parsePoint, tidyAddress } from '../src/geo/missing-coords';

const V = { lat: 51.72, lng: 75.32 }; // раздача
const home = { lat: 51.729, lng: 75.32 }; // ~1 км на север

test('точка: «широта, долгота» и ссылки 2ГИС / Google', () => {
  assert.deepEqual(parsePoint('51.7298, 75.3221'), { lat: 51.7298, lng: 75.3221 });
  assert.deepEqual(parsePoint('51.7298 75.3221'), { lat: 51.7298, lng: 75.3221 });
  // 2ГИС пишет долготу первой
  assert.deepEqual(
    parsePoint('https://2gis.kz/ekibastuz/geo/70000001234567?m=75.3221%2C51.7298%2F17'),
    { lat: 51.7298, lng: 75.3221 },
  );
  assert.deepEqual(parsePoint('https://2gis.kz/ekibastuz/geo/75.3221,51.7298'), { lat: 51.7298, lng: 75.3221 });
  assert.deepEqual(parsePoint('https://2gis.kz/directions/points/%7C75.3221%2C51.7298'), { lat: 51.7298, lng: 75.3221 });
  assert.deepEqual(parsePoint('https://www.google.com/maps/@51.7298,75.3221,17z'), { lat: 51.7298, lng: 75.3221 });
  assert.equal(parsePoint('Торайгырова 75'), null);
  assert.equal(parsePoint('0, 0'), null);
  assert.equal(parsePoint('200, 75'), null);
});

test('один дом под разным написанием — один ключ', () => {
  assert.equal(houseKey('улица Торайгырова', '75/1'), houseKey('Торайгырова', '75/1'));
  assert.equal(houseKey('Абая', '38А'), houseKey('абая', '38 а'));
  assert.notEqual(houseKey('Абая', '38'), houseKey('Абая', '38А'));
});

test('подсказка по «Доставлен»: без нажатых у раздачи и без промахов', () => {
  const near = (dLat: number) => ({ lat: home.lat + dLat, lng: home.lng });
  const s = handoffSuggestion([near(0), near(0.0004), near(-0.0004), V, { lat: 51.75, lng: 75.32 }], [V]);
  assert.ok(s);
  assert.equal(s.used, 3); // у раздачи и в 2 км — не в счёт
  assert.equal(s.total, 5);
  assert.ok(Math.abs(s.point.lat - home.lat) < 0.0001);
  assert.equal(handoffSuggestion([V], [V]), null);
  assert.equal(handoffSuggestion([], [V]), null);
});

test('группировка: самые частые дома первыми, номер последнего заказа', () => {
  const at = (m: number) => new Date(1_800_000_000_000 + m * 60_000);
  const items = groupMissing(
    [
      { street: 'Абая', house: '1', number: '10', at: at(0), handoff: home },
      { street: 'улица Абая', house: '1', number: '12', at: at(5), handoff: null },
      { street: 'Ленина', house: '7', number: '11', at: at(3), handoff: null },
    ],
    [V],
  );
  assert.equal(items.length, 2);
  assert.equal(items[0].orders, 2);
  assert.equal(items[0].lastNumber, '12');
  assert.equal(items[0].suggestion?.used, 1);
  assert.equal(items[1].suggestion, null);
});

test('номер дома, вписанный в улицу, уходит в дом (19.12.2026)', () => {
  const t = (s: string, h: string) => { const r = tidyAddress(s, h); return `${r.street} | ${r.house}`; };
  assert.equal(t('улица Мухтара Ауэзова 32/3', '32/3'), 'улица Мухтара Ауэзова | 32/3');
  assert.equal(t('Беркимбаева 104/2', '2'), 'Беркимбаева | 104/2');
  assert.equal(t('улица Каныша Сатпаева 37', '3'), 'улица Каныша Сатпаева | 37');
  assert.equal(t('Кунаева 5', '5'), 'Кунаева | 5');
  assert.equal(t('Абая, 72а', ''), 'Абая | 72а');
  assert.equal(t('Ауэзова д. 47 Б', '1'), 'Ауэзова | 47Б');
  assert.equal(t('Абая', 'абая 72'), 'Абая | 72');
  // не трогаем
  assert.equal(t('улица Абая', '72'), 'улица Абая | 72');
  assert.equal(t('1-й Линейный переулок', '2 А'), '1-й Линейный переулок | 2 А');
  assert.equal(t('мкр 6', '12'), 'мкр 6 | 12');
  assert.equal(t('23 Мкр', '12 дом'), '23 Мкр | 12 дом');
});

test('заглушка «Адрес — в приложении курьера» — не дом (20.12.2026)', () => {
  const items = groupMissing(
    [{ street: 'Адрес — в приложении курьера', house: '', number: '1', at: new Date(), handoff: null }],
    [V],
  );
  assert.equal(items.length, 0);
});
