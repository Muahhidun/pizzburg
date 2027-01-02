import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { distanceKm, Point } from './batching';

/**
 * Путь по дорогам (Дом, 02.01.2027). По прямой до 207 квартала 3 км, а ехать
 * 7,5: мешает железная дорога, и честная поездка выглядела крюком.
 *
 * Дороги города лежат у нас файлом из OpenStreetMap, как и адреса
 * (DECISIONS §11): адреса клиентов никуда не уходят, чужой сервис не нужен.
 * Обновить или добавить город — `scripts/import-roads.ts`.
 */
export type RoadFile = {
  center: Point;
  radiusKm: number;
  updatedAt: string;
  /** [вес, lat, lng, lat, lng, …], координаты × 1e6 */
  ways: number[][];
};

/** Дальше от дороги — точка не на карте дорог, путь не считаем */
const SNAP_KM = 0.3;
/** Длинные отрезки дробим: привязка идёт к ближайшей точке дороги */
const SPLIT_KM = 0.05;

export class RoadGraph {
  private readonly points: Point[] = [];
  /** Соседи: [узел, км, вес] */
  private readonly next: [number, number, number][][] = [];

  constructor(private readonly file: RoadFile) {
    const ids = new Map<string, number>();
    const node = (p: Point) => {
      this.points.push(p);
      this.next.push([]);
      return this.points.length - 1;
    };
    for (const [weight, ...flat] of file.ways) {
      let prev = -1;
      for (let i = 0; i + 1 < flat.length; i += 2) {
        const key = `${flat[i]},${flat[i + 1]}`;
        let id = ids.get(key);
        if (id === undefined) ids.set(key, (id = node({ lat: flat[i] / 1e6, lng: flat[i + 1] / 1e6 })));
        if (prev >= 0 && prev !== id) {
          const a = this.points[prev];
          const b = this.points[id];
          const km = distanceKm(a, b);
          const parts = Math.max(1, Math.ceil(km / SPLIT_KM));
          let from = prev;
          for (let k = 1; k <= parts; k++) {
            const to =
              k === parts ? id : node({ lat: a.lat + ((b.lat - a.lat) * k) / parts, lng: a.lng + ((b.lng - a.lng) * k) / parts });
            // Одностороннее движение не учитываем: в пороге крюка есть запас
            this.next[from].push([to, km / parts, weight]);
            this.next[to].push([from, km / parts, weight]);
            from = to;
          }
        }
        prev = id;
      }
    }
    this.keepLargest();
  }

  covers(p: Point): boolean {
    return distanceKm(p, this.file.center) <= this.file.radiusKm;
  }

  /** Обычный путь на машине, км; null — точка не у дороги */
  km(from: Point, to: Point): number | null {
    const a = this.nearest(from);
    const b = this.nearest(to);
    if (!a || !b) return null;
    const cost = new Float64Array(this.points.length).fill(Infinity);
    const length = new Float64Array(this.points.length);
    const heap: [number, number][] = [];
    cost[a.id] = 0;
    push(heap, [0, a.id]);
    while (heap.length) {
      const [c, id] = pop(heap);
      if (id === b.id) return length[id] + a.km + b.km;
      if (c > cost[id]) continue;
      for (const [to, km, weight] of this.next[id]) {
        const total = c + km * weight;
        if (total >= cost[to]) continue;
        cost[to] = total;
        length[to] = length[id] + km;
        push(heap, [total, to]);
      }
    }
    return null;
  }

  private nearest(p: Point): { id: number; km: number } | null {
    let id = -1;
    let best = SNAP_KM;
    for (let i = 0; i < this.points.length; i++) {
      if (!this.next[i].length) continue;
      const d = distanceKm(p, this.points[i]);
      if (d <= best) {
        best = d;
        id = i;
      }
    }
    return id < 0 ? null : { id, km: best };
  }

  /** Дворы, не соединённые с городом, на карте бывают: к ним не привязываемся */
  private keepLargest() {
    const group = new Int32Array(this.points.length).fill(-1);
    const sizes: number[] = [];
    for (let i = 0; i < group.length; i++) {
      if (group[i] >= 0) continue;
      const g = sizes.length;
      const stack = [i];
      group[i] = g;
      let size = 0;
      while (stack.length) {
        size++;
        for (const [to] of this.next[stack.pop()!]) {
          if (group[to] >= 0) continue;
          group[to] = g;
          stack.push(to);
        }
      }
      sizes.push(size);
    }
    const main = sizes.indexOf(Math.max(...sizes));
    for (let i = 0; i < group.length; i++) if (group[i] !== main) this.next[i] = [];
  }
}

function push(heap: [number, number][], item: [number, number]) {
  let i = heap.length;
  heap.push(item);
  while (i > 0) {
    const up = (i - 1) >> 1;
    if (heap[up][0] <= item[0]) break;
    heap[i] = heap[up];
    i = up;
  }
  heap[i] = item;
}

function pop(heap: [number, number][]): [number, number] {
  const top = heap[0];
  const last = heap.pop()!;
  if (!heap.length) return top;
  let i = 0;
  for (;;) {
    let child = 2 * i + 1;
    if (child >= heap.length) break;
    if (child + 1 < heap.length && heap[child + 1][0] < heap[child][0]) child++;
    if (heap[child][0] >= last[0]) break;
    heap[i] = heap[child];
    i = child;
  }
  heap[i] = last;
  return top;
}

/** И из src/, и из dist/ это backend/data/roads */
const DIR = join(__dirname, '..', '..', 'data', 'roads');
let graphs: RoadGraph[] | null = null;

/** Дороги города, где стоит заведение; null — города нет, считаем по прямой */
export function roadsNear(venue: Point): RoadGraph | null {
  graphs ??= existsSync(DIR)
    ? readdirSync(DIR)
        .filter((f) => f.endsWith('.json'))
        .map((f) => new RoadGraph(JSON.parse(readFileSync(join(DIR, f), 'utf8')) as RoadFile))
    : [];
  return graphs.find((g) => g.covers(venue)) ?? null;
}
