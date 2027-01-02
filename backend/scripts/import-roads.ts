import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { RoadFile } from '../src/couriers/road-graph';

/**
 * Дороги города из OpenStreetMap — файлом в data/roads. По ним сервер
 * считает обычный путь курьера (src/couriers/road-graph.ts). Данные под ODbL.
 *
 *   npx tsx scripts/import-roads.ts --name ekibastuz --lat 51.73 --lng 75.3235
 *   npx tsx scripts/import-roads.ts … --radius 15 --file dump.json
 *
 * Базу и работающий сервер не трогает: файл уходит в бой вместе с выкладкой.
 */
const arg = (name: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i < 0 ? undefined : process.argv[i + 1];
};
const name = arg('name');
const center = { lat: Number(arg('lat')), lng: Number(arg('lng')) };
const radiusKm = Number(arg('radius') ?? 15);
if (!name || !/^[a-z0-9-]+$/.test(name) || !center.lat || !center.lng || !(radiusKm > 0)) {
  console.error('Нужны --name (латиницей), --lat и --lng центра города');
  process.exit(1);
}

/** Публичные серверы бывают перегружены — пробуем по очереди */
const SERVERS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
];
/** Через дворы и по грунтовке едут, только если иначе никак */
const WEIGHT: Record<string, number> = { residential: 1.2, living_street: 1.3, service: 1.5, road: 1.5, track: 3 };

async function download(): Promise<any> {
  const query = `[out:json][timeout:60];
way["highway"~"^(motorway|trunk|primary|secondary|tertiary|unclassified|residential|living_street|service|road|track)(_link)?$"]
["access"!~"^(no|private)$"]["motor_vehicle"!~"^(no|private)$"](around:${radiusKm * 1000},${center.lat},${center.lng});
out body geom;`;
  for (const url of SERVERS) {
    try {
      const res = await fetch(url, {
        method: 'POST',
        // Без User-Agent Overpass отвечает 406
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': 'delivery-backend/1.0' },
        body: new URLSearchParams({ data: query }),
        signal: AbortSignal.timeout(90_000),
      });
      if (res.ok) return await res.json();
      console.warn(`${url}: ${res.status}`);
    } catch (e) {
      console.warn(`${url}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  throw new Error('Ни один сервер OpenStreetMap не ответил, попробуйте позже');
}

async function main() {
  const dump = arg('file');
  const body = dump ? JSON.parse(readFileSync(dump, 'utf8')) : await download();
  const ways: number[][] = (body.elements ?? [])
    .filter((w: any) => w.type === 'way' && w.geometry?.length > 1)
    .map((w: any) => [
      WEIGHT[w.tags?.highway] ?? 1,
      ...w.geometry.flatMap((p: any) => [Math.round(p.lat * 1e6), Math.round(p.lon * 1e6)]),
    ]);
  // Сервер под нагрузкой отдаёт 200 и пустой или обрезанный ответ
  if (body.remark || ways.length < 50) throw new Error(`Ответ неполный: дорог ${ways.length}. ${body.remark ?? ''}`);
  const file: RoadFile = { center, radiusKm, updatedAt: new Date().toISOString().slice(0, 10), ways };
  const dir = join(__dirname, '..', 'data', 'roads');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${name}.json`), JSON.stringify(file) + '\n');
  console.log(`Дорог: ${ways.length} → data/roads/${name}.json`);
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
