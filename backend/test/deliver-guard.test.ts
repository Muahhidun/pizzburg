import assert from 'node:assert/strict';
import test from 'node:test';
import { deliverWaitMin, unverifiedText } from '../src/couriers/courier-app.service';

test('«Доставлен» не раньше 4 минут после «Забрал»', () => {
  const picked = new Date('2026-12-07T10:00:00Z');
  const at = (sec: number) => new Date(picked.getTime() + sec * 1000);
  assert.equal(deliverWaitMin(picked, at(10), 4), 4);
  assert.equal(deliverWaitMin(picked, at(61), 4), 3);
  assert.equal(deliverWaitMin(picked, at(239), 4), 1);
  assert.equal(deliverWaitMin(picked, at(240), 4), 0);
  assert.equal(deliverWaitMin(picked, at(900), 4), 0);
  // запрет выключен или нет времени «Забрал» — не мешаем
  assert.equal(deliverWaitMin(picked, at(10), 0), 0);
  assert.equal(deliverWaitMin(null, at(10), 4), 0);
});

test('уведомление админам о «Доставлен» без проверки места', () => {
  const far = unverifiedText({ number: 950, courier: 'Айдос <И>', minutes: 6, distanceM: 2300, hadGeo: true });
  assert.match(far, /№950/);
  assert.match(far, /через 6 мин/);
  assert.match(far, /в 2300 м от адреса/);
  assert.match(far, /Айдос &lt;И&gt;/);
  assert.match(unverifiedText({ number: 1, courier: 'А', minutes: 5, distanceM: null, hadGeo: false }), /геолокации нет/);
  assert.match(
    unverifiedText({ number: 1, courier: 'А', minutes: null, distanceM: null, hadGeo: true }),
    /у адреса нет точки на карте/,
  );
});

test('отметил уже у раздачи — админам «похоже, забыл»', () => {
  const t = unverifiedText({ number: 7, courier: 'А', minutes: 25, distanceM: 2100, hadGeo: true, atVenue: true });
  assert.match(t, /у раздачи — похоже, забыл отметить у клиента/);
  assert.match(t, /через 25 мин/);
});
