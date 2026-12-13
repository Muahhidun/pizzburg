import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { GeoService } from '../geo/geo.service';
import { normalize, streetKey } from '../geo/address-search';
import { PrismaService } from '../prisma/prisma.service';
import { AssignmentService } from './assignment.service';
import { distanceKm } from './batching';
import { orderOf } from './task-order';

/**
 * Точки домов по отметкам курьеров (Дом, 13.12.2026).
 *
 * У половины адресов в справочнике нет точки, и трек курьера не понимает,
 * где он «у дома». Курьеры и так присылают геолокацию, когда жмут «Я на
 * месте» и «Доставлен»: две доставки по одному дому рядом — это и есть дом.
 *
 * Всё скрыто: справочник адресов не меняем, клиенты и курьеры точку не
 * видят, проверка «вы в N м от адреса» её не использует. Пока ей
 * пользуется только трек (автоотметки выключены) и отчёт владельцу.
 * Трек сам в наблюдения не идёт — иначе точка подтверждала бы саму себя.
 */

/** Точки дальше друг от друга — уже не одно место */
export const SAME_SPOT_M = 60;
/** Сколько доставок должно совпасть */
export const MIN_SAMPLES = 2;
/** Отметка у раздачи — забыл нажать у клиента */
const AT_VENUE_M = 300;
/** Точность хуже — в наблюдения не берём */
const MAX_ACC_M = 100;
/** Курьер разом закрыл два адреса в одном месте — непонятно, где какой */
const TWIN_MS = 3 * 60_000;
const TWIN_M = 40;
/** С этого дня заказы возят наши курьеры с отметками */
const SINCE = new Date('2026-11-16T00:00:00+05:00');

export type Point = { lat: number; lng: number };
export type Observation = Point & { key: string; taskId: string; courierId: string; at: number };

export function houseKey(street: string, house: string): string {
  return `${streetKey(street)}|${normalize(house).replace(/\s+/g, '')}`;
}

const meters = (a: Point, b: Point) => distanceKm(a, b) * 1000;

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

/**
 * Убрать «двойняшек»: один курьер за 3 минуты отметил два разных дома в
 * одном месте (связка, закрыл оба у второго клиента) — обе отметки врут.
 */
export function dropTwins(obs: Observation[]): Observation[] {
  const bad = new Set<Observation>();
  const byCourier = new Map<string, Observation[]>();
  for (const o of obs) byCourier.set(o.courierId, [...(byCourier.get(o.courierId) ?? []), o]);
  for (const list of byCourier.values()) {
    list.sort((a, b) => a.at - b.at);
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length && list[j].at - list[i].at <= TWIN_MS; j++) {
        if (list[i].key !== list[j].key && meters(list[i], list[j]) <= TWIN_M) {
          bad.add(list[i]);
          bad.add(list[j]);
        }
      }
    }
  }
  return obs.filter((o) => !bad.has(o));
}

/**
 * Точка дома: самая плотная группа отметок (в пределах 60 м), если в ней
 * не меньше двух разных доставок. Центр — медиана, чтобы один промах GPS
 * не тянул точку.
 */
export function clusterPoint(points: (Point & { taskId: string })[]): (Point & { samples: number; spreadM: number }) | null {
  let best: (Point & { taskId: string })[] = [];
  for (const p of points) {
    const near = points.filter((q) => meters(p, q) <= SAME_SPOT_M);
    if (near.length > best.length) best = near;
  }
  const tasks = new Set(best.map((p) => p.taskId));
  if (tasks.size < MIN_SAMPLES) return null;
  const center = { lat: median(best.map((p) => p.lat)), lng: median(best.map((p) => p.lng)) };
  const spreadM = Math.round(Math.max(...best.map((p) => meters(center, p))));
  return { ...center, samples: tasks.size, spreadM };
}

@Injectable()
export class HousePointsService {
  private readonly logger = new Logger(HousePointsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly geo: GeoService,
    private readonly assignment: AssignmentService,
  ) {}

  /** Точка из отметок — только для дома, у которого в справочнике точки нет */
  async learned(tenantId: string, tenantSlug: string, street: string, house: string): Promise<Point | null> {
    if (!street?.trim() || !house?.trim()) return null;
    const entry = await this.geo.entryOf(tenantSlug, street, house).catch(() => null);
    if (typeof entry?.lat === 'number' && typeof entry?.lng === 'number') return null;
    const key = entry ? houseKey(entry.street, entry.house) : houseKey(street, house);
    const p = await this.prisma.housePoint.findUnique({ where: { tenantId_key: { tenantId, key } } });
    return p ? { lat: p.lat, lng: p.lng } : null;
  }

  @Cron('0 0 23 * * *', { timeZone: 'UTC' }) // 04:00 по Экибастузу
  async nightly() {
    const tenants = await this.prisma.tenant.findMany({ select: { id: true, slug: true } });
    for (const t of tenants) {
      try {
        await this.rebuild(t.id, t.slug);
      } catch (e) {
        this.logger.warn(`Точки домов (${t.slug}): ${e instanceof Error ? e.message : e}`);
      }
    }
  }

  private async slugOf(tenantId: string) {
    const t = await this.prisma.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { slug: true } });
    return t.slug;
  }

  async rebuildFor(tenantId: string) {
    return this.rebuild(tenantId, await this.slugOf(tenantId));
  }

  async reportFor(tenantId: string) {
    return this.report(tenantId, await this.slugOf(tenantId));
  }

  /** Пересчитать все точки по истории доставок */
  async rebuild(tenantId: string, tenantSlug: string, now = new Date()) {
    const tasks = await this.prisma.deliveryTask.findMany({
      where: { tenantId, kind: 'DELIVERY', status: 'DELIVERED', deliveredAt: { gte: SINCE } },
      select: {
        id: true,
        courierId: true,
        deliveredAt: true,
        handoffMethod: true,
        handoffLat: true,
        handoffLng: true,
        external: true,
        venue: { select: { address: true, lat: true, lng: true } },
        order: { select: { number: true, address: true } },
        events: { where: { type: 'ARRIVED' }, select: { at: true, meta: true } },
      },
    });
    const venues = new Map<string, Point | null>();
    const keyInfo = new Map<string, { street: string; house: string; book: Point | null }>();
    const raw: Observation[] = [];
    let total = 0;
    for (const t of tasks) {
      if (!t.courierId) continue;
      const a = (orderOf(t).address ?? {}) as { street?: string; house?: string };
      if (!a.street || !a.house) continue;
      total++;
      const entry = await this.geo.entryOf(tenantSlug, a.street, a.house).catch(() => null);
      const street = entry?.street ?? a.street;
      const house = entry?.house ?? a.house;
      const key = houseKey(street, house);
      if (!keyInfo.has(key)) {
        const book = typeof entry?.lat === 'number' && typeof entry?.lng === 'number' ? { lat: entry.lat, lng: entry.lng } : null;
        keyInfo.set(key, { street, house, book });
      }
      const vKey = t.venue?.address ?? '';
      if (!venues.has(vKey)) venues.set(vKey, t.venue ? await this.assignment.venuePoint(tenantSlug, t.venue).catch(() => null) : null);
      const venue = venues.get(vKey) ?? null;
      const pts: (Point & { at: number })[] = [];
      for (const e of t.events) {
        const m = (e.meta ?? {}) as { lat?: unknown; lng?: unknown; trace?: unknown; accuracy?: unknown };
        if (m.trace || typeof m.lat !== 'number' || typeof m.lng !== 'number') continue;
        if (typeof m.accuracy === 'number' && m.accuracy > MAX_ACC_M) continue;
        pts.push({ lat: m.lat, lng: m.lng, at: e.at.getTime() });
      }
      if (t.handoffMethod === 'BUTTON' && t.handoffLat != null && t.handoffLng != null && t.deliveredAt) {
        pts.push({ lat: t.handoffLat, lng: t.handoffLng, at: t.deliveredAt.getTime() });
      }
      for (const p of pts) {
        if (venue && meters(p, venue) <= AT_VENUE_M) continue;
        raw.push({ ...p, key, taskId: t.id, courierId: t.courierId });
      }
    }
    const obs = dropTwins(raw);
    const byKey = new Map<string, Observation[]>();
    for (const o of obs) byKey.set(o.key, [...(byKey.get(o.key) ?? []), o]);

    const keep: string[] = [];
    let learnedNew = 0;
    for (const [key, list] of byKey) {
      const c = clusterPoint(list);
      if (!c) continue;
      const info = keyInfo.get(key)!;
      const bookDistM = info.book ? Math.round(meters(info.book, c)) : null;
      if (!info.book) learnedNew++;
      const data = {
        street: info.street,
        house: info.house,
        lat: c.lat,
        lng: c.lng,
        samples: c.samples,
        spreadM: c.spreadM,
        total: new Set(list.map((o) => o.taskId)).size,
        bookDistM,
      };
      await this.prisma.housePoint.upsert({
        where: { tenantId_key: { tenantId, key } },
        create: { tenantId, key, ...data },
        update: data,
      });
      keep.push(key);
    }
    await this.prisma.housePoint.deleteMany({ where: { tenantId, key: { notIn: keep } } });
    const houses = keyInfo.size;
    const inBook = [...keyInfo.values()].filter((i) => i.book).length;
    const summary = { deliveries: total, houses, inBook, learnedNew, points: keep.length, observations: obs.length };
    this.logger.log(`Точки домов: ${JSON.stringify(summary)}`);
    return summary;
  }

  /** Отчёт владельцу: сколько домов получили точку и где справочник спорит с курьерами */
  async report(tenantId: string, tenantSlug: string, now = new Date()) {
    const since = new Date(now.getTime() - 30 * 86_400_000);
    const [points, tasks] = await Promise.all([
      this.prisma.housePoint.findMany({ where: { tenantId }, orderBy: { samples: 'desc' } }),
      this.prisma.deliveryTask.findMany({
        where: { tenantId, kind: 'DELIVERY', status: 'DELIVERED', deliveredAt: { gte: since } },
        select: { external: true, order: { select: { number: true, address: true } } },
      }),
    ]);
    const learnedKeys = new Set(points.filter((p) => p.bookDistM == null).map((p) => p.key));
    let withBook = 0;
    let withLearned = 0;
    for (const t of tasks) {
      const a = (orderOf(t).address ?? {}) as { street?: string; house?: string; lat?: unknown };
      if (typeof a.lat === 'number') {
        withBook++;
        continue;
      }
      if (!a.street || !a.house) continue;
      const entry = await this.geo.entryOf(tenantSlug, a.street, a.house).catch(() => null);
      if (typeof entry?.lat === 'number') withBook++;
      else if (learnedKeys.has(houseKey(entry?.street ?? a.street, entry?.house ?? a.house))) withLearned++;
    }
    const pct = (n: number) => (tasks.length ? Math.round((n / tasks.length) * 100) : 0);
    return {
      deliveries30d: tasks.length,
      coordsBefore: pct(withBook),
      coordsAfter: pct(withBook + withLearned),
      learned: learnedKeys.size,
      confirmed: points.filter((p) => p.bookDistM != null && p.bookDistM <= 150).length,
      disputed: points
        .filter((p) => p.bookDistM != null && p.bookDistM > 150)
        .sort((a, b) => b.bookDistM! - a.bookDistM!)
        .slice(0, 30)
        .map((p) => ({ address: `${p.street} ${p.house}`, bookDistM: p.bookDistM, samples: p.samples })),
    };
  }
}
