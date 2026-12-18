import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { localDayStartUtc, localYmd } from './delivery-forecast.service';

/**
 * Гарантия за смену (Дом, 16.12.2026). Курьер по графику получает не
 * меньше `rate` ₸ за каждый час, который он был в очереди в часы графика:
 * платим большее из «часы × ставка» и «доставки × 800» — не сумму.
 *
 * - Считаем за день целиком, а не по часам: сильный вечер перекрывает
 *   слабое утро.
 * - Только часы графика. Приехал раньше сам, без вызова — до начала
 *   графика гарантии нет. Откликнулся на вызов — запись в графике уже
 *   расширена на часы вызова, гарантия с фактического приезда.
 * - Время вне очереди не считается: не вернулся вовремя, не забрал заказ,
 *   раздача отметила «уехал» — до следующего скана QR.
 * - Не забрал назначенный заказ больше `maxMissed` раз за день — гарантии
 *   за этот день нет.
 *
 * Выключена по умолчанию. Включается в `Tenant.settings.couriers.guarantee`:
 * `mode` OFF / CORE (основным) / ALL (всем) и `couriers` — список
 * отдельных курьеров, которым включена при любом `mode`.
 */

const DEFAULT_TIMEZONE = 'Asia/Almaty';

export type GuaranteeMode = 'OFF' | 'CORE' | 'ALL';

export interface GuaranteeSettings {
  mode: GuaranteeMode;
  /// ₸ за час по графику
  rate: number;
  /// Сколько раз за день можно не забрать заказ без потери гарантии
  maxMissed: number;
  /// Кому включена отдельно
  couriers: string[];
}

export const GUARANTEE_DEFAULTS: GuaranteeSettings = { mode: 'OFF', rate: 1300, maxMissed: 1, couriers: [] };

export function guaranteeSettings(tenantSettings: unknown): GuaranteeSettings {
  const raw = (((tenantSettings as Record<string, any>) ?? {}).couriers ?? {}).guarantee ?? {};
  const mode: GuaranteeMode = raw.mode === 'CORE' || raw.mode === 'ALL' ? raw.mode : 'OFF';
  const num = (v: unknown, d: number) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : d);
  return {
    mode,
    rate: num(raw.rate, GUARANTEE_DEFAULTS.rate),
    maxMissed: num(raw.maxMissed, GUARANTEE_DEFAULTS.maxMissed),
    couriers: Array.isArray(raw.couriers) ? raw.couriers.filter((x: unknown) => typeof x === 'string') : [],
  };
}

export function guaranteeOn(cfg: GuaranteeSettings, courier: { id: string; isCore: boolean }): boolean {
  if (cfg.rate <= 0) return false;
  return cfg.mode === 'ALL' || (cfg.mode === 'CORE' && courier.isCore) || cfg.couriers.includes(courier.id);
}

/** События, после которых курьер вне очереди, и событие возвращения */
const OUT = new Set(['AWAY', 'PICKUP_TIMEOUT', 'COURIER_LEFT']);
const IN = 'CHECK_IN';

export interface GuaranteeShift {
  startedAt: Date;
  endedAt: Date | null;
  events: { type: string; at: Date }[];
}

/** Отрезки смены, когда курьер был в очереди или вёз заказ */
export function activeSpans(s: GuaranteeShift, now: Date): [number, number][] {
  const end = (s.endedAt ?? now).getTime();
  const spans: [number, number][] = [];
  let from: number | null = s.startedAt.getTime();
  const events = [...s.events].sort((a, b) => a.at.getTime() - b.at.getTime());
  for (const e of events) {
    const at = Math.min(Math.max(e.at.getTime(), s.startedAt.getTime()), end);
    if (OUT.has(e.type) && from !== null) {
      if (at > from) spans.push([from, at]);
      from = null;
    } else if (e.type === IN && from === null) {
      from = at;
    }
  }
  if (from !== null && end > from) spans.push([from, end]);
  return spans;
}

/** Минуты в очереди внутри часов графика */
export function graphMinutes(shifts: GuaranteeShift[], window: { from: Date; to: Date }, now: Date): number {
  let ms = 0;
  for (const s of shifts) {
    for (const [a, b] of activeSpans(s, now)) {
      const x = Math.max(a, window.from.getTime());
      const y = Math.min(b, window.to.getTime());
      if (y > x) ms += y - x;
    }
  }
  return Math.floor(ms / 60_000);
}

export type GuaranteeReason = 'NO_GRAPH' | 'MISSED' | 'NO_TIME' | 'EARNED_MORE' | 'TOP_UP';

export interface GuaranteeResult {
  reason: GuaranteeReason;
  minutes: number;
  /// Сколько гарантировано за день: минуты × ставка
  guaranteed: number;
  /// Заработано за день без гарантии
  earned: number;
  /// Доплатить сейчас (с учётом уже доплаченного за этот день)
  topUp: number;
}

export function computeGuarantee(p: {
  rate: number;
  maxMissed: number;
  window: { from: Date; to: Date } | null;
  shifts: GuaranteeShift[];
  earned: number;
  alreadyPaid: number;
  missed: number;
  now: Date;
}): GuaranteeResult {
  const base = { minutes: 0, guaranteed: 0, earned: p.earned, topUp: 0 };
  if (!p.window) return { ...base, reason: 'NO_GRAPH' };
  const minutes = graphMinutes(p.shifts, p.window, p.now);
  const guaranteed = Math.round((minutes * p.rate) / 60 / 10) * 10;
  const r = { ...base, minutes, guaranteed };
  if (p.missed > p.maxMissed) return { ...r, reason: 'MISSED' };
  if (minutes === 0) return { ...r, reason: 'NO_TIME' };
  const due = Math.max(guaranteed - p.earned, 0) - p.alreadyPaid;
  if (due <= 0) return { ...r, reason: 'EARNED_MORE' };
  return { ...r, topUp: due, reason: 'TOP_UP' };
}

export const hoursText = (minutes: number) => {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m ? `${h} ч ${m} мин` : `${h} ч`;
};

const tg = (n: number) => `${n.toLocaleString('ru-RU')} ₸`;

/** Строка для расчёта смены у кассира и курьера; null — гарантии не было */
export function guaranteeLine(r: GuaranteeResult, rate: number, maxMissed: number): string | null {
  switch (r.reason) {
    case 'TOP_UP':
      return `Гарантия ${tg(rate)}/ч: ${hoursText(r.minutes)} по графику = ${tg(r.guaranteed)}, ` +
        `за доставки ${tg(r.earned)} — <b>доплата ${tg(r.topUp)}</b>`;
    case 'EARNED_MORE':
      return `Гарантия ${tg(rate)}/ч: ${hoursText(r.minutes)} по графику = ${tg(r.guaranteed)} — ` +
        `за доставки заработано больше, доплаты нет`;
    case 'MISSED':
      return `Гарантия за сегодня не действует: не забраны назначенные заказы больше ${maxMissed} раз`;
    default:
      return null;
  }
}

export interface AppliedGuarantee {
  result: GuaranteeResult;
  line: string | null;
}

@Injectable()
export class CourierGuaranteeService {
  private readonly logger = new Logger(CourierGuaranteeService.name);

  constructor(private readonly prisma: PrismaService) {}

  private async tenant(tenantId: string) {
    const t = await this.prisma.tenant.findUnique({ where: { id: tenantId }, select: { settings: true } });
    const settings = t?.settings ?? {};
    return { settings, timezone: ((settings as any)?.timezone as string) ?? DEFAULT_TIMEZONE };
  }

  /** Окно графика курьера на местную дату или null */
  private async window(courierId: string, ymd: string, timezone: string) {
    const entry = await this.prisma.courierScheduleEntry.findUnique({
      where: { courierId_date: { courierId, date: ymd } },
      select: { status: true, startHour: true, endHour: true },
    });
    if (!entry || entry.status !== 'CONFIRMED') return null;
    const day = localDayStartUtc(ymd, timezone).getTime();
    return {
      from: new Date(day + entry.startHour * 3_600_000),
      to: new Date(day + entry.endHour * 3_600_000),
      startHour: entry.startHour,
      endHour: entry.endHour,
    };
  }

  /** Посчитать гарантию за день курьера, ничего не записывая */
  async evaluate(tenantId: string, courierId: string, at: Date, now = new Date()) {
    const { settings, timezone } = await this.tenant(tenantId);
    const cfg = guaranteeSettings(settings);
    const ymd = localYmd(at, timezone);
    const dayStart = localDayStartUtc(ymd, timezone);
    const dayEnd = new Date(dayStart.getTime() + 24 * 3_600_000);
    const [window, shifts] = await Promise.all([
      this.window(courierId, ymd, timezone),
      this.prisma.courierShift.findMany({
        where: { courierId, startedAt: { gte: dayStart, lt: dayEnd } },
        select: { id: true, startedAt: true, endedAt: true },
      }),
    ]);
    const shiftIds = shifts.map((s) => s.id);
    const [events, lines] = await Promise.all([
      this.prisma.deliveryTaskEvent.findMany({
        where: { courierId, shiftId: { in: shiftIds }, type: { in: [...OUT, IN] } },
        select: { shiftId: true, type: true, at: true },
      }),
      this.prisma.courierPayoutLine.findMany({
        where: { courierId, shiftId: { in: shiftIds } },
        select: { type: true, amount: true },
      }),
    ]);
    const missed = events.filter((e) => e.type === 'PICKUP_TIMEOUT').length;
    const earned = lines.filter((l) => l.type !== 'GUARANTEE').reduce((s, l) => s + l.amount, 0);
    const alreadyPaid = lines.filter((l) => l.type === 'GUARANTEE').reduce((s, l) => s + l.amount, 0);
    const result = computeGuarantee({
      rate: cfg.rate,
      maxMissed: cfg.maxMissed,
      window,
      shifts: shifts.map((s) => ({ ...s, events: events.filter((e) => e.shiftId === s.id) })),
      earned,
      alreadyPaid,
      missed,
      now,
    });
    return { cfg, window, result };
  }

  /**
   * В конце смены: доплатить до гарантии строкой начисления. Возвращает
   * строку для расчёта или null, если курьеру гарантия не включена.
   */
  async apply(
    tenantId: string,
    courier: { id: string; isCore: boolean },
    shiftId: string | null,
    now = new Date(),
  ): Promise<AppliedGuarantee | null> {
    if (!shiftId) return null;
    try {
      const shift = await this.prisma.courierShift.findUnique({ where: { id: shiftId }, select: { startedAt: true } });
      if (!shift) return null;
      const { settings } = await this.tenant(tenantId);
      const cfg = guaranteeSettings(settings);
      if (!guaranteeOn(cfg, courier)) return null;
      const { result } = await this.evaluate(tenantId, courier.id, shift.startedAt, now);
      if (result.topUp > 0) {
        await this.prisma.courierPayoutLine.create({
          data: {
            tenantId,
            courierId: courier.id,
            shiftId,
            type: 'GUARANTEE',
            amount: result.topUp,
            note: `Гарантия ${cfg.rate} ₸/ч: ${hoursText(result.minutes)} по графику = ${result.guaranteed} ₸, за доставки ${result.earned} ₸`,
            createdAt: now,
          },
        });
      }
      return { result, line: guaranteeLine(result, cfg.rate, cfg.maxMissed) };
    } catch (e) {
      this.logger.error(`Гарантия: ${e instanceof Error ? e.message : String(e)}`);
      return null;
    }
  }

  /** Для экрана курьера: гарантия сегодня и сколько уже набрано */
  async today(tenantId: string, tenantSettings: unknown, courier: { id: string; isCore: boolean }, now = new Date()) {
    const cfg = guaranteeSettings(tenantSettings);
    if (!guaranteeOn(cfg, courier)) return null;
    const { window, result } = await this.evaluate(tenantId, courier.id, now, now);
    return {
      rate: cfg.rate,
      maxMissed: cfg.maxMissed,
      graph: window ? { startHour: window.startHour, endHour: window.endHour } : null,
      minutes: result.minutes,
      guaranteed: result.guaranteed,
      earned: result.earned,
      missed: result.reason === 'MISSED',
    };
  }

  // ─── Настройки (только владелец) ────────────────────────────────

  async config(tenantId: string) {
    const { settings } = await this.tenant(tenantId);
    return guaranteeSettings(settings);
  }

  private async save(tenantId: string, patch: (g: GuaranteeSettings) => GuaranteeSettings) {
    const tenant = await this.prisma.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { settings: true } });
    const settings = (tenant.settings ?? {}) as Record<string, any>;
    const couriers = { ...(settings.couriers ?? {}) };
    const next = patch(guaranteeSettings(settings));
    couriers.guarantee = next;
    await this.prisma.tenant.update({
      where: { id: tenantId },
      data: { settings: { ...settings, couriers } as Prisma.InputJsonValue },
    });
    return next;
  }

  setMode(tenantId: string, body: { mode?: string; rate?: number; maxMissed?: number }) {
    return this.save(tenantId, (g) => ({
      ...g,
      ...(body.mode === 'OFF' || body.mode === 'CORE' || body.mode === 'ALL' ? { mode: body.mode } : {}),
      ...(typeof body.rate === 'number' && body.rate >= 0 && body.rate <= 10_000 ? { rate: Math.round(body.rate) } : {}),
      ...(typeof body.maxMissed === 'number' && body.maxMissed >= 0 && body.maxMissed <= 10
        ? { maxMissed: Math.round(body.maxMissed) }
        : {}),
    }));
  }

  setCourier(tenantId: string, courierId: string, on: boolean) {
    return this.save(tenantId, (g) => {
      const list = new Set(g.couriers);
      if (on) list.add(courierId);
      else list.delete(courierId);
      return { ...g, couriers: [...list] };
    });
  }
}
