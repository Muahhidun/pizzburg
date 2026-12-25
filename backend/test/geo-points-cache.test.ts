import assert from 'node:assert/strict';
import test from 'node:test';
import { GeoService } from '../src/geo/geo.service';

/**
 * Рейтинг курьеров искал адреса всех доставок за 4 недели подряд и
 * останавливал сервер на 30–50 с (25.12.2026).
 */
function setup() {
  let rows = [{ street: 'улица Абая', house: '1', lat: 51.7, lng: 75.3 }];
  const prisma = {
    tenant: { findUnique: async () => ({ id: 't1' }) },
    address: { findMany: async () => rows },
  };
  return { geo: new GeoService(prisma as never), setRows: (r: typeof rows) => (rows = r) };
}

test('длинный список адресов не держит сервер: другие запросы проходят', async () => {
  const { geo } = setup();
  let ticks = 0;
  const timer = setInterval(() => ticks++, 0);
  for (let i = 0; i < 300; i++) await geo.coordsOf('demo', 'Абая', String(i));
  clearInterval(timer);
  assert.ok(ticks > 0);
});

test('после правки справочника точка новая, а не из памяти', async () => {
  const { geo, setRows } = setup();
  assert.deepEqual(await geo.coordsOf('demo', 'Абая', '1'), { lat: 51.7, lng: 75.3 });
  assert.equal(await geo.coordsOf('demo', 'Абая', '2'), null);
  setRows([{ street: 'улица Абая', house: '2', lat: 51.8, lng: 75.4 }]);
  geo.invalidate();
  assert.deepEqual(await geo.coordsOf('demo', 'Абая', '2'), { lat: 51.8, lng: 75.4 });
  assert.equal(await geo.coordsOf('demo', 'Абая', '1'), null);
});
