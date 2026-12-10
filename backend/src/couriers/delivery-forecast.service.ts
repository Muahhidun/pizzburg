import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { PosterClient } from '../poster/poster.client';
import { PrismaService } from '../prisma/prisma.service';
import { AvailabilityService } from '../availability/availability.service';
import {
  addDaysYmd,
  buildForecast,
  courierHours,
  DayHours,
  domFactors,
  forecastConfig,
  mergeHistory,
  pickVariant,
  scoreVariant,
  Variant,
  VariantScore,
} from './forecast';

const ACCURACY_DAYS = 56;

const DEFAULT_TIMEZONE = 'Asia/Almaty';
const HOUR = 3_600_000;

/** Полночь местной даты в UTC (смещение пояса — целые часы) */
export function localDayStartUtc(ymd: string, timezone: string): Date {
  const noon = new Date(`${ymd}T12:00:00Z`);
  const local = new Date(noon.toLocaleString('en-US', { timeZone: timezone }));
  const utc = new Date(noon.toLocaleString('en-US', { timeZone: 'UTC' }));
  const offsetMs = local.getTime() - utc.getTime();
  return new Date(Date.parse(`${ymd}T00:00:00Z`) - offsetMs);
}

/** Местная дата сейчас */
export function localYmd(at: Date, timezone: string): string {
  return at.toLocaleDateString('en-CA', { timeZone: timezone });
}

/** Чеки доставки → 24 часа местного дня. Удалённые (status 3) не считаем */
export function bucketByHour(
  txs: { date_start: string; status: string }[],
  dayStart: Date,
): DayHours {
  const hours = new Array(24).fill(0);
  for (const t of txs) {
    if (String(t.status) === '3') continue;
    const at = Number(t.date_start);
    if (!Number.isFinite(at)) continue;
    const h = Math.floor((at - dayStart.getTime()) / HOUR);
    if (h >= 0 && h < 24) hours[h]++;
  }
  return hours;
}

type Backfill = { running: boolean; done: number; total: number; errors: number; finishedAt?: string };

/**
 * История доставок для прогноза курьеров (Дом, 28.11.2026). Источник —
 * основной аккаунт Poster (первый по порядку): заказ, разложенный по
 * отделам, даёт чек в каждом, и второй аккаунт посчитал бы доставку дважды.
 */
@Injectable()
export class DeliveryForecastService {
  private readonly logger = new Logger(DeliveryForecastService.name);
  private readonly backfills = new Map<string, Backfill>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly poster: PosterClient,
    private readonly availability: AvailabilityService,
  ) {}

  private async context(tenantId: string) {
    const tenant = await this.prisma.tenant.findUnique({ where: { id: tenantId }, select: { settings: true } });
    const timezone: string = (tenant?.settings as any)?.timezone ?? DEFAULT_TIMEZONE;
    const account = await this.prisma.posterAccount.findFirst({
      where: { tenantId, isActive: true, kind: 'POSTER' },
      orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
      select: { token: true },
    });
    return { settings: tenant?.settings, timezone, token: account?.token ?? null };
  }

  /** Один местный день из Poster: перезаписываем все 24 часа */
  async syncDay(tenantId: string, ymd: string, ctx?: { timezone: string; token: string | null }) {
    const c = ctx ?? (await this.context(tenantId));
    if (!c.token) throw new Error('Нет активного аккаунта Poster');
    const dayStart = localDayStartUtc(ymd, c.timezone);
    const txs = await this.poster.getDeliveryTransactions(c.token, ymd.replace(/-/g, ''));
    const hours = bucketByHour(Array.isArray(txs) ? txs : [], dayStart);
    await this.prisma.$transaction([
      this.prisma.deliveryVolume.deleteMany({
        where: {
          tenantId,
          source: 'POSTER',
          hourStart: { gte: dayStart, lt: new Date(dayStart.getTime() + 24 * HOUR) },
        },
      }),
      this.prisma.deliveryVolume.createMany({
        data: hours.map((count, h) => ({
          tenantId,
          source: 'POSTER',
          hourStart: new Date(dayStart.getTime() + h * HOUR),
          count,
        })),
      }),
    ]);
    return hours.reduce((s, x) => s + x, 0);
  }

  /** Загрузка истории за `days` дней в фоне; повторный вызов не запускает вторую */
  /// 420 дней: сезонной поправке нужен прошлый год вокруг опорных недель
  startBackfill(tenantId: string, days = 420): Backfill {
    const current = this.backfills.get(tenantId);
    if (current?.running) return current;
    const state: Backfill = { running: true, done: 0, total: days, errors: 0 };
    this.backfills.set(tenantId, state);
    void (async () => {
      const ctx = await this.context(tenantId);
      const today = localYmd(new Date(), ctx.timezone);
      for (let i = 1; i <= days; i++) {
        try {
          await this.syncDay(tenantId, addDaysYmd(today, -i), ctx);
        } catch (e) {
          state.errors++;
          this.logger.warn(`История доставок: день не загружен: ${e instanceof Error ? e.message : e}`);
        }
        state.done++;
        await new Promise((r) => setTimeout(r, 400)); // Poster не любит частые запросы
      }
      state.running = false;
      state.finishedAt = new Date().toISOString();
      this.logger.log(`История доставок загружена: ${state.done} дн., ошибок ${state.errors}`);
    })();
    return state;
  }

  backfillState(tenantId: string): Backfill | null {
    return this.backfills.get(tenantId) ?? null;
  }

  /** Каждую ночь — последние 3 дня: чек могли закрыть или удалить задним числом */
  @Cron('0 30 23 * * *', { timeZone: 'UTC' }) // 04:30 по Экибастузу
  async nightly() {
    const tenants = await this.prisma.posterAccount.findMany({
      where: { isActive: true, kind: 'POSTER' },
      distinct: ['tenantId'],
      select: { tenantId: true },
    });
    for (const { tenantId } of tenants) {
      try {
        const ctx = await this.context(tenantId);
        const today = localYmd(new Date(), ctx.timezone);
        for (let i = 1; i <= 3; i++) await this.syncDay(tenantId, addDaysYmd(today, -i), ctx);
      } catch (e) {
        this.logger.warn(`Ночная загрузка доставок не прошла: ${e instanceof Error ? e.message : e}`);
      }
    }
  }

  /** История по местным дням: дата → 24 часа */
  async history(tenantId: string, timezone: string, fromYmd: string, toYmd: string) {
    const rows = await this.prisma.deliveryVolume.findMany({
      where: {
        tenantId,
        source: 'POSTER',
        hourStart: { gte: localDayStartUtc(fromYmd, timezone), lt: localDayStartUtc(toYmd, timezone) },
      },
      select: { hourStart: true, count: true },
    });
    const days = new Map<string, DayHours>();
    for (const r of rows) {
      const ymd = localYmd(r.hourStart, timezone);
      const h = Math.floor((r.hourStart.getTime() - localDayStartUtc(ymd, timezone).getTime()) / HOUR);
      const day = days.get(ymd) ?? new Array(24).fill(0);
      day[h] = r.count;
      days.set(ymd, day);
    }
    return days;
  }

  /** Сверка тяжёлая (4 варианта × 56 дней) — раз в полчаса на заведение */
  private readonly scoreCache = new Map<string, { at: number; value: { scores: VariantScore[]; best: VariantScore | null } }>();

  private scored(tenantId: string, today: string, run: () => { scores: VariantScore[]; best: VariantScore | null }) {
    const key = `${tenantId}:${today}`;
    const hit = this.scoreCache.get(key);
    if (hit && Date.now() - hit.at < 30 * 60_000) return hit.value;
    const value = run();
    this.scoreCache.set(key, { at: Date.now(), value });
    return value;
  }

  /**
   * Наши доставки по местным часам (заказы, которые возят наши курьеры).
   * `from` — первый полный день: в день запуска модуля заказов было меньше.
   */
  async ourHistory(tenantId: string, timezone: string, toYmd: string) {
    const first = await this.prisma.deliveryTask.findFirst({
      where: { tenantId, kind: 'DELIVERY' },
      orderBy: { createdAt: 'asc' },
      select: { createdAt: true },
    });
    const days = new Map<string, DayHours>();
    if (!first) return { days, from: null as string | null };
    const from = addDaysYmd(localYmd(first.createdAt, timezone), 1);
    const tasks = await this.prisma.deliveryTask.findMany({
      where: {
        tenantId,
        kind: 'DELIVERY',
        status: { not: 'CANCELLED' },
        createdAt: { gte: localDayStartUtc(from, timezone), lt: localDayStartUtc(toYmd, timezone) },
      },
      select: { createdAt: true },
    });
    for (const t of tasks) {
      const ymd = localYmd(t.createdAt, timezone);
      const h = Math.floor((t.createdAt.getTime() - localDayStartUtc(ymd, timezone).getTime()) / HOUR);
      const day = days.get(ymd) ?? new Array(24).fill(0);
      if (h >= 0 && h < 24) day[h]++;
      days.set(ymd, day);
    }
    return { days, from: from < toYmd ? from : null };
  }

  /** Прогноз на неделю вперёд с сегодняшнего дня */
  async forecast(tenantId: string, days = 7) {
    const ctx = await this.context(tenantId);
    const today = localYmd(new Date(), ctx.timezone);
    // Год и неделя назад: сезонной поправке нужен прошлый год вокруг этой недели
    const poster = await this.history(tenantId, ctx.timezone, addDaysYmd(today, -380), today);
    const cfg = forecastConfig(ctx.settings);
    const loaded = [...poster.keys()].sort();
    // Истории ещё нет — загружаем сами, без кнопки
    if (loaded.length === 0 && ctx.token && !this.backfillState(tenantId)?.running) {
      this.startBackfill(tenantId);
    }
    const openHours = (ymd: string) =>
      // Полдень этой даты по местному времени — день недели и профиль расписания
      courierHours(
        this.availability.hoursOn(ctx.settings, new Date(localDayStartUtc(ymd, ctx.timezone).getTime() + 12 * HOUR)),
      );

    // Варианты прогноза: каждый день сверяем с нашими доставками и берём
    // самый точный за 14 дней (Дом, 11.12.2026: «система сама подправляется»)
    const ours = await this.ourHistory(tenantId, ctx.timezone, today);
    const merged = mergeHistory(poster, ours.days, ours.from, today);
    const variants: Variant[] = [
      { name: 'dom', title: 'Числа месяца + сезон', history: merged.history, opts: {}, dom: true },
      { name: 'dom-flat', title: 'Числа месяца, без сезона', history: merged.history, opts: { season: false }, dom: true },
      { name: 'ours', title: 'День зарплаты + сезон', history: merged.history, opts: {} },
      { name: 'ours-flat', title: 'День зарплаты, без сезона', history: merged.history, opts: { season: false } },
    ];
    // Сверяем за 8 недель — два полных месяца чисел, а не 14 дней (Дом,
    // 11.12.2026). Факт — наши доставки, до их запуска — Poster в нашем масштабе
    const { scores, best } = this.scored(tenantId, today, () => {
      const scores = variants.map((v) => scoreVariant(v, merged.history, today, ACCURACY_DAYS, cfg, openHours));
      return { scores, best: pickVariant(scores) };
    });
    const chosen = variants.find((v) => v.name === best?.name) ?? variants[0];
    const chosenOpts = chosen.dom ? { ...chosen.opts, dom: domFactors(merged.history) } : chosen.opts;

    return {
      today,
      config: cfg,
      history: { days: loaded.length, from: loaded[0] ?? null, to: loaded[loaded.length - 1] ?? null },
      backfill: this.backfillState(tenantId),
      hasPoster: !!ctx.token,
      accuracy: {
        chosen: chosen.name,
        chosenTitle: chosen.title,
        ourFrom: ours.from,
        posterScale: merged.k,
        variants: scores.map(({ table, ...s }) => s),
        days: scores.find((s) => s.name === chosen.name)?.table ?? [],
      },
      days: buildForecast(chosen.history, today, days, cfg, openHours, chosenOpts),
    };
  }
}
