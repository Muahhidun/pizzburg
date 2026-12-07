import assert from 'node:assert/strict';
import test from 'node:test';
import { attendance, noShowText, parseCycle, templateHours } from '../src/couriers/courier-schedule.service';

test('смены по кругу 2/2: дни сдвигаются по неделям (Дом, 07.12.2026)', () => {
  const t = { cycle: { from: '2026-12-08', on: 2, off: 2, start: 10, end: 22 } };
  const work = ['2026-12-08', '2026-12-09', '2026-12-12', '2026-12-13', '2026-12-16', '2026-12-17'];
  for (let i = 0; i < 12; i++) {
    const d = new Date(Date.UTC(2026, 11, 8 + i)).toISOString().slice(0, 10);
    assert.deepEqual(templateHours(t, d), work.includes(d) ? [10, 22] : null, d);
  }
  // До первого дня — тот же круг назад: 06–07 выходные, 04–05 рабочие
  assert.deepEqual(templateHours(t, '2026-12-05'), [10, 22]);
  assert.equal(templateHours(t, '2026-12-07'), null);
});

test('без круга — по дням недели, как раньше', () => {
  assert.deepEqual(templateHours({ tue: [12, 18] }, '2026-12-08'), [12, 18]);
  assert.equal(templateHours({ tue: [12, 18] }, '2026-12-09'), null);
});

test('круг с ошибками не принимаем', () => {
  assert.equal(parseCycle({ cycle: { from: '08.12', on: 2, off: 2, start: 10, end: 22 } }), null);
  assert.equal(parseCycle({ cycle: { from: '2026-12-08', on: 0, off: 2, start: 10, end: 22 } }), null);
  assert.equal(parseCycle({ cycle: { from: '2026-12-08', on: 2, off: 2, start: 21, end: 22 } }), null);
  assert.deepEqual(parseCycle({ cycle: { from: '2026-12-08', on: '3', off: 3, start: 10, end: 22 } })?.on, 3);
});

const dayStart = new Date('2026-12-07T05:00:00Z'); // 00:00 по Экибастузу (UTC+5)
const at = (h: number, m = 0) => new Date(dayStart.getTime() + (h * 60 + m) * 60_000);
const entry = { courierId: 'a', date: '2026-12-07', startHour: 10, status: 'CONFIRMED', dayAnswer: null as string | null };

test('«на смене с», «был на смене», «не пришёл»', () => {
  const open = [{ courierId: 'a', startedAt: at(11, 1), endedAt: null }];
  assert.equal(attendance(entry, open, '2026-12-07', dayStart, at(12)).onShiftSince, at(11, 1).toISOString());
  const ended = [{ courierId: 'a', startedAt: at(11, 1), endedAt: at(15) }];
  assert.equal(attendance(entry, ended, '2026-12-07', dayStart, at(16)).workedSince, at(11, 1).toISOString());
  // Нет смены: до 10:30 ждём, потом «не пришёл»
  assert.equal(attendance(entry, [], '2026-12-07', dayStart, at(10, 29)).noShow, false);
  assert.equal(attendance(entry, [], '2026-12-07', dayStart, at(10, 30)).noShow, true);
  // Отказался накануне или в запасе — не «не пришёл»
  assert.equal(attendance({ ...entry, dayAnswer: 'NO' }, [], '2026-12-07', dayStart, at(12)).noShow, false);
  assert.equal(attendance({ ...entry, status: 'RESERVE' }, [], '2026-12-07', dayStart, at(12)).noShow, false);
  // Другой день — ничего не показываем
  assert.equal(attendance({ ...entry, date: '2026-12-08' }, [], '2026-12-07', dayStart, at(12)).noShow, false);
});

test('сообщение админам «ещё не на смене»', () => {
  const t = noShowText('Ищанов Айдос', '+77001112233', 16, true);
  assert.match(t, /Ищанов Айдос ещё не на смене/);
  assert.match(t, /с 16:00 \(вчера подтвердил выход\), а к 16:30 не отметился/);
  assert.match(t, /\+77001112233/);
});
