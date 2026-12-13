import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { CourierCashService } from './courier-cash.service';
import { CourierPhotoService } from './courier-photo.service';
import { CourierRegistrationService } from './courier-registration.service';
import { localDayStartUtc, localYmd } from './delivery-forecast.service';

const DEFAULT_TIMEZONE = 'Asia/Almaty';

/** Что видит кассир о курьере в «Кассе» → «Курьеры» */
export interface RosterCourier {
  id: string;
  name: string;
  phone: string | null;
  hasPhoto: boolean;
  /** Смена открыта сейчас */
  onShift: boolean;
  /** WAITING, ASSIGNED, ON_DELIVERY, RETURNING, ON_PAUSE, AWAY; null — не на смене */
  state: string | null;
  startedAt: string | null;
  endedAt: string | null;
  deliveriesToday: number;
  earnedToday: number;
  /** Наличные на руках прямо сейчас */
  cashOnHand: number;
  /** Оплаты картой: ещё не сданы и ждут сверки (Дом, 13.12.2026) */
  card: {
    orders: { taskId: string; number: string; amount: number }[];
    amount: number;
    pending: { id: string; amount: number; orders: { taskId: string; number: string; amount: number }[]; createdAt: string } | null;
  };
  /** Курьер нажал «Сдаю» — ждёт кассира */
  handover: { entryId: string; amount: number; createdAt: string } | null;
  /** Расчёт смены ждёт подтверждения */
  settlement: {
    id: string;
    earned: number;
    cashHeld: number;
    courierPays: number;
    venuePays: number;
    deliveries: number;
  } | null;
  lastShiftAt: string | null;
  /** Основной курьер и его обычная неделя */
  isCore: boolean;
  weeklyTemplate: Record<string, [number, number]> | null;
}

/**
 * Курьеры для кассира (Дом, 28.11.2026): кто сегодня на смене и кто
 * отработал, сколько доставок, наличные, сдал или нет, расчёт; ниже —
 * остальные курьеры и новые заявки. Кнопки делают то же, что кнопки
 * карточек в Telegram, — те же методы.
 */
@Injectable()
export class CourierRosterService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly cash: CourierCashService,
    private readonly registration: CourierRegistrationService,
    private readonly photos: CourierPhotoService,
  ) {}

  async today(tenantId: string, now = new Date()) {
    const tenant = await this.prisma.tenant.findUnique({ where: { id: tenantId }, select: { settings: true } });
    const timezone: string = (tenant?.settings as any)?.timezone ?? DEFAULT_TIMEZONE;
    const dayStart = localDayStartUtc(localYmd(now, timezone), timezone);

    const [couriers, shifts, delivered, payouts, applications] = await Promise.all([
      this.prisma.courier.findMany({
        where: { tenantId, status: 'ACTIVE' },
        select: { id: true, fullName: true, phone: true, selfieFileId: true, isCore: true, weeklyTemplate: true },
      }),
      this.prisma.courierShift.findMany({
        where: { tenantId, OR: [{ endedAt: null }, { startedAt: { gte: dayStart } }, { endedAt: { gte: dayStart } }] },
        orderBy: { startedAt: 'desc' },
        select: { courierId: true, startedAt: true, endedAt: true, state: true },
      }),
      this.prisma.deliveryTask.groupBy({
        by: ['courierId'],
        where: { tenantId, status: 'DELIVERED', deliveredAt: { gte: dayStart } },
        _count: { _all: true },
      }),
      this.prisma.courierPayoutLine.groupBy({
        by: ['courierId'],
        where: { tenantId, createdAt: { gte: dayStart } },
        _sum: { amount: true },
      }),
      this.prisma.courier.findMany({
        where: { tenantId, status: 'PENDING' },
        orderBy: { createdAt: 'asc' },
        select: { id: true, fullName: true, phone: true, selfieFileId: true, createdAt: true },
      }),
    ]);

    const lastShifts = await this.prisma.courierShift.groupBy({
      by: ['courierId'],
      where: { tenantId },
      _max: { startedAt: true },
    });
    const lastShiftAt = new Map(lastShifts.map((s) => [s.courierId, s._max.startedAt]));
    const deliveredBy = new Map(delivered.map((d) => [d.courierId, d._count._all]));
    const earnedBy = new Map(payouts.map((p) => [p.courierId, p._sum.amount ?? 0]));

    const list: RosterCourier[] = [];
    for (const c of couriers) {
      const own = shifts.filter((s) => s.courierId === c.id);
      const open = own.find((s) => !s.endedAt) ?? null;
      const latest = own[0] ?? null;
      const [cashOnHand, handover, settlement, card] = await Promise.all([
        this.cash.onHand(c.id),
        this.prisma.courierCashEntry.findFirst({
          where: { courierId: c.id, type: 'HANDED_IN', status: 'PENDING' },
          orderBy: { createdAt: 'desc' },
        }),
        this.prisma.courierSettlement.findFirst({
          where: { courierId: c.id, status: 'PENDING' },
          orderBy: { createdAt: 'desc' },
        }),
        this.cash.cardState(c.id),
      ]);
      list.push({
        id: c.id,
        name: c.fullName,
        phone: c.phone,
        hasPhoto: !!c.selfieFileId,
        onShift: !!open,
        state: open?.state ?? null,
        startedAt: (open ?? latest)?.startedAt.toISOString() ?? null,
        endedAt: open ? null : latest?.endedAt?.toISOString() ?? null,
        deliveriesToday: deliveredBy.get(c.id) ?? 0,
        earnedToday: earnedBy.get(c.id) ?? 0,
        cashOnHand,
        card,
        handover: handover
          ? {
              entryId: handover.id,
              amount: handover.claimedAmount ?? -handover.amount,
              createdAt: handover.createdAt.toISOString(),
            }
          : null,
        settlement: settlement
          ? {
              id: settlement.id,
              earned: settlement.earned,
              cashHeld: settlement.cashHeld,
              courierPays: settlement.courierPays,
              venuePays: settlement.venuePays,
              deliveries: settlement.deliveries,
            }
          : null,
        lastShiftAt: lastShiftAt.get(c.id)?.toISOString() ?? null,
        isCore: !!c.isCore,
        weeklyTemplate: (c.weeklyTemplate as Record<string, [number, number]> | null) ?? null,
      });
    }

    // Работал сегодня — есть смена, начатая или закончившаяся сегодня, или открытая
    const own = (c: RosterCourier) => shifts.some((s) => s.courierId === c.id);
    const owes = (c: RosterCourier) => c.cashOnHand > 0 || !!c.handover || !!c.settlement || c.card.amount > 0 || !!c.card.pending;
    const onShift = list.filter((c) => c.onShift).sort((a, b) => (a.startedAt ?? '').localeCompare(b.startedAt ?? ''));
    const finished = list.filter((c) => !c.onShift && own(c));
    // С прошлых смен ещё с наличными или без расчёта — наверх (Дом, 29.11.2026)
    const debts = list.filter((c) => !own(c) && owes(c));
    // Не работали сегодня — но долг по наличным или расчёт всё равно видно
    const others = list
      .filter((c) => !own(c) && !owes(c))
      .sort((a, b) => (b.lastShiftAt ?? '').localeCompare(a.lastShiftAt ?? ''));

    const today = [...onShift, ...finished];
    return {
      debts,
      onShift,
      finished,
      others,
      applications: applications.map((a) => ({
        id: a.id,
        name: a.fullName,
        phone: a.phone,
        hasPhoto: !!a.selfieFileId,
        createdAt: a.createdAt.toISOString(),
      })),
      // Итог для конца смены: кто ещё не рассчитан и у кого наличные
      summary: {
        onShift: onShift.length,
        worked: today.length,
        deliveries: today.reduce((s, c) => s + c.deliveriesToday, 0),
        cashOnHand: today.reduce((s, c) => s + Math.max(0, c.cashOnHand), 0),
        open: [...debts, ...today]
          .filter(owes)
          .map((c) => ({
            id: c.id,
            name: c.name,
            cashOnHand: c.cashOnHand,
            card: c.card.amount + (c.card.pending?.amount ?? 0),
            waiting: !!(c.handover || c.settlement || c.card.pending),
          })),
      },
    };
  }

  /** Фото курьера или заявки — только кассе и админам */
  async photo(tenantId: string, courierId: string) {
    const c = await this.prisma.courier.findFirst({
      where: { id: courierId, tenantId },
      select: { selfieFileId: true },
    });
    if (!c?.selfieFileId) throw new NotFoundException('Нет фото');
    const file = await this.photos.get(tenantId, c.selfieFileId);
    if (!file) throw new NotFoundException('Нет фото');
    return file;
  }

  decide(tenantId: string, courierId: string, approve: boolean, who: string) {
    return this.registration.decide(tenantId, courierId, approve ? 'ACTIVE' : 'REJECTED', who);
  }

  /**
   * «Удалить» курьера (Дом, 13.12.2026) — отключить: пропадает из списков
   * и вызовов, бот и приложение его не пускают. История доставок и денег
   * остаётся для отчётов. С открытой сменой или долгом — нельзя: сначала
   * рассчитаться, иначе деньги потеряются из виду.
   */
  async remove(tenantId: string, courierId: string, who: string, now = new Date()) {
    const c = await this.prisma.courier.findFirst({ where: { id: courierId, tenantId } });
    if (!c) throw new NotFoundException('Курьер не найден');
    if (c.status === 'DISABLED') return { ok: true };
    const [open, cash, settlement, card] = await Promise.all([
      this.prisma.courierShift.count({ where: { courierId, endedAt: null } }),
      this.cash.onHand(courierId),
      this.prisma.courierSettlement.count({ where: { courierId, status: 'PENDING' } }),
      this.cash.cardState(courierId),
    ]);
    if (open) throw new BadRequestException('Курьер на смене — сначала закройте смену');
    if (cash > 0) throw new BadRequestException('У курьера наличные — сначала примите их');
    if (settlement) throw new BadRequestException('Не закрыт расчёт за смену — сначала рассчитайтесь');
    if (card.amount > 0 || card.pending) throw new BadRequestException('Не сверены оплаты картой — сначала сверьте');
    const tenant = await this.prisma.tenant.findUnique({ where: { id: tenantId }, select: { settings: true } });
    const timezone: string = (tenant?.settings as any)?.timezone ?? DEFAULT_TIMEZONE;
    const today = localYmd(now, timezone);
    await this.prisma.$transaction([
      this.prisma.courier.update({
        where: { id: courierId },
        data: { status: 'DISABLED', isCore: false, weeklyTemplate: Prisma.DbNull },
      }),
      // Будущие дни в графике снимаем, прошлые остаются для отчётов
      this.prisma.courierScheduleEntry.updateMany({
        where: { courierId, date: { gte: today }, status: { not: 'CANCELLED' } },
        data: { status: 'CANCELLED', decidedBy: `удалён: ${who}` },
      }),
    ]);
    return { ok: true };
  }

  writeOffOld(tenantId: string, courierId: string, who: string) {
    return this.cash.writeOffOld(tenantId, courierId, who);
  }

  acceptCash(tenantId: string, courierId: string, received: number, who: string) {
    return this.cash.acceptCash(tenantId, courierId, received, who);
  }

  acceptHandover(tenantId: string, entryId: string, who: string, received: number | null) {
    return this.cash.resolveHandover(tenantId, entryId, who, received);
  }

  acceptCard(tenantId: string, courierId: string, who: string) {
    return this.cash.acceptCard(tenantId, courierId, who);
  }

  resolveCard(tenantId: string, eventId: string, who: string, ok: boolean) {
    return this.cash.resolveCardHandover(tenantId, eventId, who, ok);
  }

  confirmSettlement(tenantId: string, id: string, who: string) {
    return this.cash.confirmSettlement(tenantId, id, who);
  }

  disputeSettlement(tenantId: string, id: string, who: string) {
    return this.cash.disputeSettlement(tenantId, id, who);
  }
}
