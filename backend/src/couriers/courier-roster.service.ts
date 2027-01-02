import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { CourierCashService } from './courier-cash.service';
import { CourierPhotoService } from './courier-photo.service';
import { CourierRegistrationService } from './courier-registration.service';
import { localDayStartUtc, localYmd } from './delivery-forecast.service';import { payBreakdown } from './delivery-completion';


const DEFAULT_TIMEZONE = 'Asia/Almaty';
/** Отклонённые заявки показываем столько дней: дольше ошибку не ищут */
const REJECTED_DAYS = 30;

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
  /** «7 × 800 ₸ + 1 × 1 200 ₸ (…)», если ставки за доставки были разные */
  breakdownToday: string | null;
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
    breakdown: string | null;
  } | null;
  lastShiftAt: string | null;
  /** Основной курьер и его обычная неделя */
  isCore: boolean;
  weeklyTemplate: Record<string, [number, number]> | null;
  /** На паузе до (последний день паузы — накануне) */
  pausedUntil: string | null;
  /** Последний ответ на «Вы ещё работаете?» */
  activityAnswer: string | null;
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

    const [couriers, shifts, delivered, payouts, applications, rejected] = await Promise.all([
      this.prisma.courier.findMany({
        where: { tenantId, status: 'ACTIVE' },
        select: {
          id: true,
          fullName: true,
          phone: true,
          selfieFileId: true,
          isCore: true,
          weeklyTemplate: true,
          pausedUntil: true,
          activityAnswer: true,
        },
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
      this.prisma.courierPayoutLine.findMany({
        where: { tenantId, createdAt: { gte: dayStart } },
        select: { courierId: true, type: true, amount: true, note: true },
      }),
      this.prisma.courier.findMany({
        where: { tenantId, status: 'PENDING' },
        orderBy: { createdAt: 'asc' },
        select: { id: true, fullName: true, phone: true, selfieFileId: true, createdAt: true },
      }),
      this.prisma.courier.findMany({
        where: { tenantId, status: 'REJECTED', approvedAt: { gte: new Date(now.getTime() - REJECTED_DAYS * 86_400_000) } },
        orderBy: { approvedAt: 'desc' },
        select: { id: true, fullName: true, phone: true, selfieFileId: true, approvedAt: true, approvedBy: true },
      }),
    ]);

    const lastShifts = await this.prisma.courierShift.groupBy({
      by: ['courierId'],
      where: { tenantId },
      _max: { startedAt: true },
    });
    const lastShiftAt = new Map(lastShifts.map((s) => [s.courierId, s._max.startedAt]));
    const deliveredBy = new Map(delivered.map((d) => [d.courierId, d._count._all]));

    const list: RosterCourier[] = [];
    for (const c of couriers) {
      const own = shifts.filter((s) => s.courierId === c.id);
      const open = own.find((s) => !s.endedAt) ?? null;
      const latest = own[0] ?? null;
      const paid = payouts.filter((p) => p.courierId === c.id);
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
        earnedToday: paid.reduce((sum, p) => sum + p.amount, 0),
        breakdownToday: payBreakdown(paid),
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
              // Разные ставки за доставки — кассир не умножит всё на 800
              breakdown: (await this.cash.unsettled(c.id, settlement.createdAt)).breakdown,
            }
          : null,
        lastShiftAt: lastShiftAt.get(c.id)?.toISOString() ?? null,
        isCore: !!c.isCore,
        weeklyTemplate: (c.weeklyTemplate as Record<string, [number, number]> | null) ?? null,
        pausedUntil: c.pausedUntil && c.pausedUntil > now ? c.pausedUntil.toISOString() : null,
        activityAnswer: c.activityAnswer,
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
      // Отклонили по ошибке — кассир принимает отсюда же (Дом, 29.12.2026)
      rejected: rejected.map((a) => ({
        id: a.id,
        name: a.fullName,
        phone: a.phone,
        hasPhoto: !!a.selfieFileId,
        rejectedAt: a.approvedAt?.toISOString() ?? null,
        rejectedBy: a.approvedBy,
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

  /** Принять заявку, которую отклонили по ошибке */
  unreject(tenantId: string, courierId: string, who: string) {
    return this.registration.decide(tenantId, courierId, 'ACTIVE', who, 'REJECTED');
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
        // «Основной» и обычная неделя остаются: вернём из архива — всё как было
        data: { status: 'DISABLED', disabledAt: now },
      }),
      // Будущие дни в графике снимаем, прошлые остаются для отчётов
      this.prisma.courierScheduleEntry.updateMany({
        where: { courierId, date: { gte: today }, status: { not: 'CANCELLED' } },
        data: { status: 'CANCELLED', decidedBy: `удалён: ${who}` },
      }),
    ]);
    return { ok: true };
  }

  /** Архив (Дом, 13.12.2026): удалённые курьеры, их можно вернуть */
  async archive(tenantId: string) {
    const couriers = await this.prisma.courier.findMany({
      where: { tenantId, status: 'DISABLED' },
      orderBy: { disabledAt: 'desc' },
      select: { id: true, fullName: true, disabledAt: true, isCore: true, activityAnswer: true },
    });
    const ids = couriers.map((c) => c.id);
    const [last, delivered] = await Promise.all([
      this.prisma.courierShift.groupBy({ by: ['courierId'], where: { courierId: { in: ids } }, _max: { startedAt: true } }),
      this.prisma.deliveryTask.groupBy({ by: ['courierId'], where: { courierId: { in: ids }, status: 'DELIVERED' }, _count: { _all: true } }),
    ]);
    return couriers.map((c) => ({
      id: c.id,
      name: c.fullName,
      isCore: c.isCore,
      archivedAt: c.disabledAt?.toISOString() ?? null,
      lastShiftAt: last.find((l) => l.courierId === c.id)?._max.startedAt?.toISOString() ?? null,
      deliveries: delivered.find((d) => d.courierId === c.id)?._count._all ?? 0,
      answer: c.activityAnswer,
    }));
  }

  /** Вернуть из архива: снова в списках и вызовах, основной — со своей неделей */
  async restore(tenantId: string, courierId: string) {
    const c = await this.prisma.courier.findFirst({ where: { id: courierId, tenantId, status: 'DISABLED' } });
    if (!c) throw new NotFoundException('В архиве такого курьера нет');
    await this.prisma.courier.update({
      where: { id: courierId },
      data: { status: 'ACTIVE', disabledAt: null, pausedUntil: null, activityAnswer: null, activityAskedAt: new Date() },
    });
    return { ok: true, isCore: c.isCore };
  }

  /**
   * Пауза до дня `until` включительно (Дом, 13.12.2026: основной курьер
   * разбил машину). Не зовём, не напоминаем, дни паузы в графике снимаем.
   * `until` пусто — снять паузу.
   */
  async pause(tenantId: string, courierId: string, until: string | null, who: string, now = new Date()) {
    const c = await this.prisma.courier.findFirst({ where: { id: courierId, tenantId, status: 'ACTIVE' } });
    if (!c) throw new NotFoundException('Курьер не найден');
    const tenant = await this.prisma.tenant.findUnique({ where: { id: tenantId }, select: { settings: true } });
    const timezone: string = (tenant?.settings as any)?.timezone ?? DEFAULT_TIMEZONE;
    const today = localYmd(now, timezone);
    if (until === null) {
      await this.prisma.courier.update({ where: { id: courierId }, data: { pausedUntil: null } });
      return { ok: true, pausedUntil: null, isCore: c.isCore };
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(until) || until < today) throw new BadRequestException('Укажите дату не раньше сегодня');
    const end = new Date(localDayStartUtc(until, timezone).getTime() + 86_400_000);
    await this.prisma.$transaction([
      this.prisma.courier.update({ where: { id: courierId }, data: { pausedUntil: end } }),
      this.prisma.courierScheduleEntry.updateMany({
        where: { courierId, date: { gte: today, lte: until }, status: { not: 'CANCELLED' } },
        data: { status: 'CANCELLED', decidedBy: `пауза: ${who}` },
      }),
    ]);
    return { ok: true, pausedUntil: end.toISOString(), isCore: c.isCore };
  }

  cashLedger(tenantId: string, courierId: string) {
    return this.cash.ledger(tenantId, courierId);
  }

  voidCash(tenantId: string, entryId: string, who: string, reason: string) {
    return this.cash.voidEntry(tenantId, entryId, who, reason);
  }

  zeroNegative(tenantId: string, courierId: string, who: string) {
    return this.cash.zeroNegative(tenantId, courierId, who);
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
