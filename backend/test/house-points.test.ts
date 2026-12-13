import assert from 'node:assert/strict';
import test from 'node:test';
import { clusterPoint, dropTwins, houseKey, HousePointsService } from '../src/couriers/house-points';

/** Точки домов по отметкам курьеров (Дом, 13.12.2026) */

// ~1 м по широте
const dLat = (m: number) => m / 111_320;
const P = { lat: 51.7298, lng: 75.3224 };
const at = (m: number) => ({ lat: P.lat + dLat(m), lng: P.lng });

test('ключ дома: регистр, пробелы и «улица» не важны', () => {
  assert.equal(houseKey('улица Мухтара Ауэзова', '47 Б'), houseKey('Мухтара Ауэзова', '47б'));
  assert.notEqual(houseKey('Ауэзова', '47'), houseKey('Ауэзова', '47б'));
});

test('точка дома: две доставки рядом — есть; одна или вразброс — нет', () => {
  assert.equal(clusterPoint([{ ...at(0), taskId: 'a' }]), null, 'одна доставка — мало');
  assert.equal(clusterPoint([{ ...at(0), taskId: 'a' }, { ...at(10), taskId: 'a' }]), null, 'две отметки одной доставки — мало');
  assert.equal(clusterPoint([{ ...at(0), taskId: 'a' }, { ...at(200), taskId: 'b' }]), null, 'в 200 м — разные места');
  const c = clusterPoint([
    { ...at(0), taskId: 'a' },
    { ...at(20), taskId: 'b' },
    { ...at(30), taskId: 'c' },
    { ...at(900), taskId: 'd' }, // промах GPS
  ])!;
  assert.equal(c.samples, 3);
  assert.ok(Math.abs(c.lat - at(20).lat) < dLat(1), 'центр — медиана, промах не тянет');
  assert.ok(c.spreadM <= 20);
});

test('«двойняшки»: два дома закрыты за минуту в одном месте — обе отметки выбрасываем', () => {
  const o = (key: string, taskId: string, m: number, min: number, courierId = 'c1') => ({ ...at(m), key, taskId, courierId, at: min * 60_000 });
  const left = dropTwins([o('A', 'a', 0, 0), o('B', 'b', 5, 1), o('C', 'c', 0, 30), o('A', 'd', 0, 2, 'c2')]);
  assert.deepEqual(left.map((x) => x.taskId), ['c', 'd']);
});

function world() {
  const venue = { address: 'Ауэзова 47Б', lat: 51.75, lng: 75.35 };
  const task = (id: string, street: string, house: string, ev: any[], handoff?: { lat: number; lng: number }) => ({
    id,
    courierId: `c-${id}`,
    deliveredAt: new Date(Date.parse('2026-12-01T10:00:00Z') + Number(id.slice(1)) * 86_400_000),
    handoffMethod: handoff ? 'BUTTON' : null,
    handoffLat: handoff?.lat ?? null,
    handoffLng: handoff?.lng ?? null,
    external: null,
    venue,
    order: { number: 1, address: { street, house } },
    events: ev,
  });
  const ev = (p: { lat: number; lng: number }, extra: object = {}) => ({ at: new Date(), meta: { ...p, ...extra } });
  const tasks = [
    // Дом без точки в справочнике, клиенты пишут по-разному
    task('t1', 'Кунаева', '134', [ev(at(0))], at(8)),
    task('t2', 'проспект Кунаева', '134', [ev(at(15))]),
    // Трек не считаем: иначе точка подтверждала бы саму себя
    task('t3', 'Кунаева', '134', [ev(at(400), { trace: true })]),
    // Отметка у раздачи — забыл нажать у клиента
    task('t4', 'Кунаева', '134', [ev(venue)]),
    // Дом с точкой в справочнике, курьеры стоят в 1,4 км
    task('t5', 'Торайгырова', '10', [ev(at(1400))]),
    task('t6', 'Торайгырова', '10', [ev(at(1410))]),
  ];
  const saved = new Map<string, any>();
  const prisma: any = {
    deliveryTask: { findMany: async () => tasks },
    housePoint: {
      upsert: async ({ where, create }: any) => saved.set(where.tenantId_key.key, create),
      deleteMany: async () => ({ count: 0 }),
      findUnique: async ({ where }: any) => saved.get(where.tenantId_key.key) ?? null,
    },
  };
  const geo: any = {
    entryOf: async (_s: string, street: string, house: string) =>
      /Торайгырова/.test(street) ? { street: 'Торайгырова', house, lat: P.lat, lng: P.lng } : /Кунаева/.test(street) ? { street: 'проспект Дінмұхамед Қонаев', house } : null,
  };
  const assignment: any = { venuePoint: async () => ({ lat: venue.lat, lng: venue.lng }) };
  return { svc: new HousePointsService(prisma, geo, assignment), saved };
}

test('пересчёт: новый дом по двум доставкам, трек и раздача не в счёт, спор со справочником — отдельно', async () => {
  const w = world();
  const r = await w.svc.rebuild('t', 'pizzburg');
  assert.deepEqual([r.houses, r.inBook, r.learnedNew, r.points], [2, 1, 1, 2]);
  const kun = w.saved.get(houseKey('проспект Дінмұхамед Қонаев', '134'));
  assert.equal(kun.samples, 2);
  assert.ok(kun.spreadM < 20, 'трек в 400 м и отметка у раздачи не попали');
  assert.equal(kun.bookDistM, null);
  const tor = w.saved.get(houseKey('Торайгырова', '10'));
  assert.ok(tor.bookDistM > 1350, 'справочник спорит с курьерами — видно, но не подменяем');

  // Для трека — только дом без точки в справочнике
  assert.ok(await w.svc.learned('t', 'pizzburg', 'Кунаева', '134'));
  assert.equal(await w.svc.learned('t', 'pizzburg', 'Торайгырова', '10'), null);
});
