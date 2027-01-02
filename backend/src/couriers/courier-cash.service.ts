import { BadRequestException, Injectable, Logger, OnModuleInit, Optional } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { Courier, Prisma } from '@prisma/client';
import { AvailabilityService } from '../availability/availability.service';
import { PrismaService } from '../prisma/prisma.service';
import { esc, TelegramService } from '../telegram/telegram.service';
import { TelegramUpdatesService } from '../telegram/telegram-updates.service';
import { TgCallbackQuery, TgMessage, TgUpdate, tgUserLabel } from '../telegram/telegram.types';
import { AssignmentService } from './assignment.service';
import { COURIER_DEFAULTS, courierSettings } from './courier-settings';
import { payBreakdown } from './delivery-completion';
import { gradeText } from './delivery-grade';
import { CourierGuaranteeService } from './courier-guarantee';
import { shortName } from './names';
import { cashStates } from './courier-history';
import { orderOf } from './task-order';
import { localDayStartUtc, localYmd } from './delivery-forecast.service';
import { addDaysYmd } from './forecast';

/**
 * Наличка курьеров и расчёт в конце смены (docs/COURIER_SYSTEM_SPEC.md §8).
 *
 * Сдача подтверждается с двух сторон: курьер нажимает «Сдаю», кассир в
 * своей группе — «Принял». Пока кассир не нажал, долг остаётся на
 * курьере, поэтому ложной сдачи не бывает.
 *
 * В конце смены — взаимозачёт: курьер держит наличку, заведение должно ему
 * за доставки, и деньги переходят один раз, в одну сторону.
 */

const CB = {
  ok: 'cash:ok:',
  no: 'cash:no:',
  other: 'cash:other:',
  settleOk: 'settle:ok:',
  settleNo: 'settle:no:',
  payOk: 'pay:ok:',
  payNo: 'pay:no:',
  cardOk: 'card:ok:',
  cardNo: 'card:no:',
  slipOk: 'slip:ok:',
  slipNo: 'slip:no:',
};

/**
 * Сдача оплат картой — как наличных (Дом, 13.12.2026): кассиры вели
 * тетрадь «какой заказ оплачен». Курьер жмёт «Сдаю чеки картой», кассе —
 * одна карточка со списком заказов, кассир сверяет с терминалом. Событие
 * без заказа, всё состояние в meta; у каждого заказа — CARD_CHECK.sent со
 * ссылкой на сдачу, чтобы заказ не попал в сдачу дважды.
 */
export const CARD_HANDOVER = 'CARD_HANDOVER';
/** С этого дня считаем, что оплаты картой ещё на курьере (раньше — тетрадь) */
const CARD_SINCE = new Date('2026-12-12T00:00:00+05:00');
const CARD_DAYS = 7;

export type CardOrder = { taskId: string; number: string; amount: number };
export type CardHandoverMeta = {
  courierId: string;
  orders: CardOrder[];
  amount: number;
  status: 'PENDING' | 'OK' | 'NO';
  source: 'COURIER' | 'ARRIVAL' | 'SHIFT_END' | 'CASHIER';
  chatId?: string | null;
  messageId?: number | null;
  by?: string;
};

/** Сумма картой по заказу: у снимка Poster — его «картой», у нашего — к оплате */
export function cardAmount(t: { order?: { total?: number } | null; external?: unknown }): number {
  const ext = t.order ? null : (t.external as { card?: number; total?: number } | null);
  if (ext) return ext.card && ext.card > 0 ? ext.card : ext.total ?? 0;
  return t.order?.total ?? 0;
}

export function cardHandoverLines(orders: CardOrder[]): string {
  return `За заказы:\n${orders.map((o) => `• №${o.number} — ${tenge(o.amount)}`).join('\n')}`;
}

/** Касса проверяет оплату картой у курьера (Дом, 12.12.2026) */
export const CARD_CHECK = { sent: 'CARD_CHECK_SENT', ok: 'CARD_CHECK_OK', no: 'CARD_CHECK_NO' } as const;

export type PaidBy = 'CARD' | 'KASPI';
const PAID_BY_TEXT: Record<PaidBy, string> = { CARD: 'картой через терминал', KASPI: 'через Kaspi' };

export type HandoverOrder = { number: string; external: boolean; order: number; change: number; owed: number };

/**
 * За какие заказы эти наличные (Дом, 27.11.2026: «кассир сразу понимала
 * бы, о какой наличке речь»). Сдают общей суммой, поэтому считаем сданным
 * самое раннее: в карточку идут последние заказы на эту сумму. Наш заказ —
 * «№357» (ссылкой на его карточку в группе), из Poster — «чек №1622»:
 * его номер не наш и ссылкой стать не должен.
 */
export function handoverLines(rows: HandoverOrder[], amount: number): string {
  const states = cashStates(rows.map((r) => r.owed), amount);
  const lines: string[] = [];
  let covered = 0;
  rows.forEach((r, i) => {
    if (states[i] === 'HANDED_IN') return;
    const part = states[i] === 'PARTLY' ? amount - covered : r.owed;
    covered += part;
    const label = r.external ? `чек №${r.number}` : `№${r.number}`;
    // Только сумма к сдаче, без «заказ + сдача» и «из» (Дом, 26.12.2026:
    // разбивка в скобках путала кассиров)
    lines.push(`• ${label} — ${tenge(part)}`);
  });
  if (lines.length === 0) return '';
  // По времени: от раннего к позднему, как кассир их и отдавал
  lines.reverse();
  const rest = amount - covered;
  if (rest > 0) lines.push(`• ещё ${tenge(rest)} — с прошлых смен или поправка`);
  return `За заказы:\n${lines.join('\n')}`;
}

const tenge = (n: number) => `${n.toLocaleString('ru-RU')} ₸`;

/**
 * Итог расходов на доставку с такси (Дом, 20.12.2026): «На доставку
 * 60 000 ₸: курьерам 56 000 ₸ · 40 дост., такси 4 000 ₸ · 4 дост. (~1 000 ₸
 * за поездку)». Без такси строки нет — курьерская сумма уже выше.
 */
export function deliverySpendText(
  couriers: number,
  courierTrips: number,
  taxis: { price: number | null; order: { number: number } }[],
): string {
  if (taxis.length === 0) return '';
  const priced = taxis.filter((t) => t.price !== null);
  const taxiSum = priced.reduce((sum, t) => sum + t.price!, 0);
  const avg = priced.length ? ` (~${tenge(Math.round(taxiSum / priced.length))} за поездку)` : '';
  const missing = taxis.filter((t) => t.price === null).map((t) => `№${t.order.number}`);
  return `\n💸 На доставку ${tenge(couriers + taxiSum)}: курьерам ${tenge(couriers)} · ${courierTrips} дост., ` +
    `такси ${tenge(taxiSum)} · ${taxis.length} дост.${avg}` +
    (missing.length ? `\n⚠️ Такси без цены: ${missing.join(', ')} — ответьте боту ценой поездки` : '');
}

/** Общие отрезки поездки по связке в дороге считаются один раз. */
export function courierRoadTime(intervals: (readonly [number, number])[]) {
  let total = 0;
  let through = 0;
  for (const [start, end] of [...intervals].sort(([a], [b]) => a - b)) {
    total += Math.max(end - Math.max(through, start), 0);
    through = Math.max(through, end);
  }
  return total;
}

type CashOrder = {
  taskId: string;
  number: string;
  amount: number;
  paidOtherwise: { status: string; paidBy: string | null } | null;
  /** Получен после последней сдачи кассиру — деньги точно ещё на курьере */
  fresh?: boolean;
  /** Сдача из кассы к этому заказу: её курьер возвращает и при оплате картой */
  float?: number;
};

/**
 * Какие заказы ещё можно отметить «оплачен иначе»: от новых к старым,
 * пока их сумма умещается в наличку на руках. Счёт не связан с заказами
 * (сдача — одной суммой), поэтому считаем, что на руках деньги последних.
 * Отправленные кассиру показываем со статусом, подтверждённые — нет: сумма
 * уже снята.
 */
/** За сколько дней курьер видит свои наличные заказы с «оплатил иначе» */
export const CASH_ORDERS_DAYS = 7;

export function stillOnHand(orders: CashOrder[], available: number): CashOrder[] {
  // Заказы после последней сдачи на курьере при любом счёте (Дом, 13.12.2026:
  // счёт ушёл в минус после сдачи, и кнопка «Картой» пропала у новых заказов)
  const open = (o: CashOrder) => !['PENDING', 'CONFIRMED'].includes(o.paidOtherwise?.status ?? '');
  // Сдача из кассы у новых заказов — тоже их деньги, даже если сам заказ
  // оплачен картой: иначе на неё «помещался» старый, уже сданный заказ
  // (26.12.2026: сдача к №2591 дала отметить «картой» сданный №2583)
  let left =
    available -
    orders.filter((o) => o.fresh).reduce((s, o) => s + (open(o) ? o.amount : 0) + (o.float ?? 0), 0);
  const out: CashOrder[] = [];
  for (const o of orders) {
    const status = o.paidOtherwise?.status;
    if (status === 'PENDING') out.push(o);
    else if (status === 'CONFIRMED') continue;
    else if (o.fresh) out.push(o);
    else if (o.amount <= left) {
      out.push(o);
      left -= o.amount + (o.float ?? 0);
    }
  }
  return out;
}

/**
 * Расчёт без взаимозачёта: касса платит весь заработок, наличные курьер
 * сдаёт отдельной карточкой. Старые расчёты (до 28.11.2026) — с зачётом.
 */
export function isSeparate(s: { earned: number; courierPays: number; venuePays: number }) {
  return s.courierPays === 0 && s.venuePays === s.earned;
}

/** Сколько наличных расчёт засчитал в заработок: у раздельного — ноль */
export function settlementOffset(s: { earned: number; venuePays: number }) {
  return Math.max(s.earned - s.venuePays, 0);
}

/** Взаимозачёт: кто кому сколько отдаёт (расчёты до 28.11.2026) */
export function netting(earned: number, cashHeld: number) {
  return {
    courierPays: Math.max(cashHeld - earned, 0),
    venuePays: Math.max(earned - cashHeld, 0),
    offset: Math.min(cashHeld, earned),
  };
}

export function settlementText(s: {
  name: string;
  deliveries: number;
  earned: number;
  cashHeld: number;
  courierPays: number;
  venuePays: number;
  /// «7 × 800 ₸ + 1 × 1 200 ₸ (…)», если ставки за доставки были разные
  breakdown?: string | null;
  /// Строка гарантии за смену, если курьеру она включена
  guarantee?: string | null;
}): string {
  const g = [
    ...(s.breakdown ? [`<b>Ставки разные:</b> ${esc(s.breakdown)}`] : []),
    ...(s.guarantee ? [s.guarantee] : []),
  ];
  // Раздельный расчёт (с 28.11.2026): наличные сдаются своей карточкой,
  // заработок касса платит целиком — без взаимозачёта
  if (isSeparate(s)) {
    return [
      `Доставок: ${s.deliveries} · заработано ${tenge(s.earned)}`,
      ...g,
      '',
      `<b>Касса платит курьеру ${tenge(s.earned)}</b> ${s.guarantee ? 'за смену' : 'за доставки'}.`,
      ...(s.cashHeld > 0 ? [`Наличные ${tenge(s.cashHeld)} курьер сдаёт отдельно — карточка «сдаёт» выше.`] : []),
    ].join('\n');
  }
  const lines = [
    `Доставок: ${s.deliveries} · заработано ${tenge(s.earned)}`,
    ...g,
    `Наличных на руках: ${tenge(s.cashHeld)}`,
    '',
  ];
  if (s.courierPays > 0) {
    lines.push(
      `<b>Курьер сдаёт кассе ${tenge(s.courierPays)}</b>` +
        (s.earned > 0 ? `, свои ${tenge(s.earned)} оставляет себе.` : '.'),
    );
  } else if (s.venuePays > 0) {
    lines.push(
      `<b>Касса платит курьеру ${tenge(s.venuePays)}</b>` +
        (s.cashHeld > 0 ? `, наличные ${tenge(s.cashHeld)} курьер оставляет себе.` : '.'),
    );
  } else {
    lines.push('<b>Никто никому не должен</b>: наличные равны заработку.');
  }
  return lines.join('\n');
}

@Injectable()
export class CourierCashService implements OnModuleInit {
  private readonly logger = new Logger(CourierCashService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly telegram: TelegramService,
    private readonly updates: TelegramUpdatesService,
    private readonly assignment: AssignmentService,
    private readonly availability: AvailabilityService,
    @Optional() private readonly guarantee?: CourierGuaranteeService,
  ) {}

  onModuleInit() {
    this.updates.register((tenantId, update) => this.handle(tenantId, update));
  }

  // ─── Счёт курьера ──────────────────────────────────────────────

  async balance(courierId: string): Promise<number> {
    const r = await this.prisma.courierCashEntry.aggregate({
      where: { courierId, status: 'CONFIRMED' },
      _sum: { amount: true },
    });
    return r._sum.amount ?? 0;
  }

  async unsettled(courierId: string, upTo?: Date) {
    const where: Prisma.CourierPayoutLineWhereInput = {
      courierId,
      settledAt: null,
      ...(upTo ? { createdAt: { lte: upTo } } : {}),
    };
    const lines = await this.prisma.courierPayoutLine.findMany({
      where,
      select: { type: true, amount: true, note: true },
    });
    return {
      earned: lines.reduce((sum, l) => sum + l.amount, 0),
      deliveries: lines.filter((l) => l.type === 'DELIVERY' || l.type === 'EXTRA_TRIP').length,
      breakdown: payBreakdown(lines),
    };
  }

  /** Блок «Наличка» для экрана курьера */
  async summary(courierId: string) {
    const [balance, pending, settlement, cashOrders, card] = await Promise.all([
      // На руках — без заказов, которые курьер отметил «оплачен иначе»
      this.onHand(courierId),
      this.prisma.courierCashEntry.findFirst({
        where: { courierId, type: 'HANDED_IN', status: 'PENDING' },
      }),
      this.prisma.courierSettlement.findFirst({ where: { courierId, status: 'PENDING' } }),
      this.cashOrders(courierId),
      this.cardState(courierId),
    ]);
    return {
      cashOrders,
      card,
      balance,
      pendingHandover: pending
        ? { amount: pending.claimedAmount ?? -pending.amount, createdAt: pending.createdAt.toISOString() }
        : null,
      settlement: settlement
        ? {
            earned: settlement.earned,
            cashHeld: settlement.cashHeld,
            courierPays: settlement.courierPays,
            venuePays: settlement.venuePays,
          }
        : null,
    };
  }

  /**
   * Наличные, которые ещё на курьере: подтверждённый счёт минус отметки
   * «оплатил иначе», которые ждут кассира.
   */
  async onHand(courierId: string): Promise<number> {
    const [balance, pending] = await Promise.all([
      this.balance(courierId),
      this.prisma.courierCashEntry.aggregate({
        where: { courierId, type: 'ADJUSTMENT', status: 'PENDING' },
        _sum: { amount: true },
      }),
    ]);
    return balance + (pending._sum.amount ?? 0);
  }

  /**
   * Заказы за наличные за последнюю неделю, по которым можно сказать
   * «клиент оплатил иначе». Только те, чьи деньги ещё на курьере: сданные
   * кассиру и вошедшие в расчёт смены не показываем (27.11.2026 курьер
   * отметил «картой» уже сданные заказы, и наличка ушла в минус 22 510 ₸).
   */
  private async cashOrders(courierId: string) {
    // Неделя, а не сутки (Дом, 12.12.2026): смену закрывают не каждый день,
    // и наличка от позавчерашнего заказа висела на курьере без кнопки
    const since = new Date(Date.now() - CASH_ORDERS_DAYS * 86_400_000);
    const collected = await this.prisma.courierCashEntry.findMany({
      where: { courierId, type: 'COLLECTED', status: 'CONFIRMED', createdAt: { gte: since }, taskId: { not: null } },
      orderBy: { createdAt: 'desc' },
      take: 40,
      include: { task: { include: { order: { select: { number: true } } } } },
    });
    if (collected.length === 0) return [];
    const taskIds = collected.map((c) => c.taskId!);
    const [changes, floats, available, handedAt] = await Promise.all([
      this.prisma.courierCashEntry.findMany({
        where: { courierId, type: 'ADJUSTMENT', taskId: { in: taskIds } },
        orderBy: { createdAt: 'desc' },
      }),
      this.prisma.courierCashEntry.findMany({
        where: { courierId, type: 'CHANGE_FLOAT', status: 'CONFIRMED', taskId: { in: taskIds } },
      }),
      this.onHand(courierId),
      this.lastHandedAt(courierId),
    ]);
    return stillOnHand(
      collected.map((c) => {
        const change = changes.find((a) => a.taskId === c.taskId) ?? null;
        return {
          taskId: c.taskId!,
          number: c.task ? orderOf(c.task).number : '—',
          amount: c.amount,
          paidOtherwise: change ? { status: change.status, paidBy: change.paidBy } : null,
          fresh: !handedAt || c.createdAt > handedAt,
          float: floats.filter((f) => f.taskId === c.taskId).reduce((s, f) => s + f.amount, 0),
        };
      }),
      available,
    );
  }

  /**
   * Когда курьер последний раз рассчитался наличными: сдача кассиру или
   * ручное обнуление счёта. Всё, что получено после, — ещё на нём.
   */
  async lastHandedAt(courierId: string): Promise<Date | null> {
    const rows = await this.prisma.courierCashEntry.findMany({
      where: {
        courierId,
        status: 'CONFIRMED',
        OR: [{ type: 'HANDED_IN' }, { type: 'ADJUSTMENT', taskId: null }],
      },
      orderBy: { createdAt: 'desc' },
      take: 5,
      select: { createdAt: true, resolvedAt: true },
    });
    const times = rows.map((r) => (r.resolvedAt ?? r.createdAt).getTime());
    return times.length ? new Date(Math.max(...times)) : null;
  }

  /**
   * Деньги за этот заказ ещё на курьере: получены после сдачи или умещаются
   * в счёт за вычетом более новых заказов. Без вычета сдача из кассы к
   * новому заказу сходила за деньги старого, уже сданного (26.12.2026).
   * `counted` — какие отметки «оплачен иначе» уже учтены в `available`.
   */
  private async stillHolds(
    courierId: string,
    collected: { amount: number; createdAt: Date },
    available: number,
    counted: ('PENDING' | 'CONFIRMED')[],
  ) {
    const handedAt = await this.lastHandedAt(courierId);
    if (!handedAt || collected.createdAt > handedAt) return true;
    const newer = await this.prisma.courierCashEntry.findMany({
      where: {
        courierId,
        type: { in: ['COLLECTED', 'CHANGE_FLOAT'] },
        status: 'CONFIRMED',
        taskId: { not: null },
        createdAt: { gt: handedAt },
      },
      select: { taskId: true, amount: true },
    });
    const paidOtherwise = newer.length
      ? await this.prisma.courierCashEntry.findMany({
          where: {
            courierId,
            type: 'ADJUSTMENT',
            status: { in: counted },
            taskId: { in: [...new Set(newer.map((e) => e.taskId!))] },
          },
          select: { amount: true },
        })
      : [];
    const newerOwed = [...newer, ...paidOtherwise].reduce((s, e) => s + e.amount, 0);
    return collected.amount <= available - newerOwed;
  }

  /**
   * Курьер сказал «оплачен иначе», а карточка «сдаёт» уже ждёт кассира на
   * старую сумму. Если кассир примет её как есть, счёт уйдёт в минус
   * (13.12.2026: −8 550 и −4 400 ₸) — меняем карточку на новую сумму.
   */
  private async refreshHandover(tenantId: string, courier: Courier) {
    const pending = await this.prisma.courierCashEntry.findFirst({
      where: { courierId: courier.id, type: 'HANDED_IN', status: 'PENDING' },
    });
    if (!pending) return;
    const onHand = Math.max(await this.onHand(courier.id), 0);
    if ((pending.claimedAmount ?? -pending.amount) === onHand) return;
    const closed = await this.prisma.courierCashEntry.updateMany({
      where: { id: pending.id, status: 'PENDING' },
      data: { status: 'REJECTED', resolvedBy: 'SYSTEM', resolvedAt: new Date(), note: 'Сумма изменилась: заказ оплачен иначе' },
    });
    if (closed.count === 0) return;
    await this.closeCard(tenantId, pending.cardChatId, pending.cardMessageId, '↪️ Сумма изменилась — новая карточка ниже');
    if (onHand > 0) await this.requestHandover(tenantId, courier, 'COURIER');
  }

  /**
   * Счёт курьера в минусе (сдал больше, чем числилось) — владелец обнуляет
   * после проверки (Дом, 13.12.2026). Курьеру не пишем.
   */
  async zeroNegative(tenantId: string, courierId: string, who: string) {
    const courier = await this.prisma.courier.findFirst({ where: { id: courierId, tenantId } });
    if (!courier) throw new BadRequestException('Курьер не найден');
    const pending = await this.prisma.courierCashEntry.count({
      where: { courierId, status: 'PENDING', type: { in: ['HANDED_IN', 'ADJUSTMENT'] } },
    });
    if (pending) throw new BadRequestException('Есть неподтверждённые карточки — сначала закройте их');
    const balance = await this.balance(courierId);
    if (balance >= 0) throw new BadRequestException('Счёт не в минусе');
    await this.prisma.courierCashEntry.create({
      data: {
        tenantId,
        courierId,
        type: 'ADJUSTMENT',
        status: 'CONFIRMED',
        amount: -balance,
        resolvedBy: who,
        resolvedAt: new Date(),
        note: `Минус ${tenge(-balance)} обнулён: ${who}`,
      },
    });
    return { ok: true, fixed: -balance };
  }

  /** История наличных курьера — разбор минуса (только владелец) */
  async ledger(tenantId: string, courierId: string, days = 21) {
    const rows = await this.prisma.courierCashEntry.findMany({
      where: { tenantId, courierId, createdAt: { gte: new Date(Date.now() - days * 86_400_000) } },
      orderBy: { createdAt: 'asc' },
      include: { task: { include: { order: { select: { number: true } } } } },
    });
    return {
      balance: await this.balance(courierId),
      onHand: await this.onHand(courierId),
      entries: rows.map((r) => ({
        id: r.id,
        at: r.createdAt.toISOString(),
        type: r.type,
        status: r.status,
        amount: r.amount,
        claimed: r.claimedAmount,
        order: r.task ? orderOf(r.task).number : null,
        taskId: r.taskId,
        paidBy: r.paidBy,
        note: r.note,
        resolvedAt: r.resolvedAt?.toISOString() ?? null,
        resolvedBy: r.resolvedBy,
      })),
    };
  }

  /**
   * Убрать из счёта ошибочную запись (дубль): статус «отклонено» с
   * причиной — строка остаётся для истории (Дом, 13.12.2026).
   */
  async voidEntry(tenantId: string, entryId: string, who: string, reason: string) {
    // Действующая запись или висящая отметка «оплачен иначе» (05.12.2026:
    // карточка кассиру осталась без ответа, а наличные уже сданы)
    const e = await this.prisma.courierCashEntry.findFirst({
      where: { id: entryId, tenantId, OR: [{ status: 'CONFIRMED' }, { status: 'PENDING', type: 'ADJUSTMENT' }] },
    });
    if (!e) throw new BadRequestException('Запись не найдена или уже не действует');
    await this.prisma.courierCashEntry.update({
      where: { id: e.id },
      data: {
        status: 'REJECTED',
        note: `${e.note ? `${e.note} · ` : ''}Убрано: ${reason} (${who})`,
        ...(e.status === 'PENDING' ? { resolvedBy: who, resolvedAt: new Date() } : {}),
      },
    });
    if (e.status === 'PENDING') await this.closeCard(tenantId, e.cardChatId, e.cardMessageId, `↩️ Закрыто: ${esc(reason)}`);
    return { ok: true, balance: await this.balance(e.courierId) };
  }

  // ─── «Клиент оплатил иначе» ────────────────────────────────────

  /**
   * Курьер отвёз заказ «за наличные», а клиент заплатил картой или
   * через Kaspi (Дом, 25.11.2026). Курьер сам долг не списывает: кассиру
   * приходит карточка, он сверяет по терминалу или Kaspi и подтверждает.
   * До подтверждения наличные числятся на курьере.
   */
  async requestPaidOtherwise(tenantId: string, courier: Courier, taskId: string, paidBy: PaidBy) {
    const collected = await this.prisma.courierCashEntry.findFirst({
      where: { tenantId, courierId: courier.id, taskId, type: 'COLLECTED', status: 'CONFIRMED' },
      include: { task: { include: { order: { select: { number: true } } } } },
    });
    if (!collected) throw new BadRequestException('По этому заказу наличных на вас нет');
    const before = await this.prisma.courierCashEntry.findFirst({
      where: { courierId: courier.id, taskId, type: 'ADJUSTMENT', status: { in: ['PENDING', 'CONFIRMED'] } },
    });
    if (before) {
      throw new BadRequestException(before.status === 'PENDING' ? 'Уже отправлено кассиру, ждём ответа' : 'Кассир уже подтвердил');
    }
    if (!(await this.stillHolds(courier.id, collected, await this.onHand(courier.id), ['PENDING', 'CONFIRMED']))) {
      throw new BadRequestException(
        'Деньги за этот заказ вы уже сдали кассиру. Если клиент правда платил картой или Kaspi, скажите кассиру',
      );
    }
    const number = collected.task ? orderOf(collected.task).number : '—';
    const entry = await this.prisma.courierCashEntry.create({
      data: {
        tenantId,
        courierId: courier.id,
        taskId,
        type: 'ADJUSTMENT',
        status: 'PENDING',
        amount: -collected.amount,
        paidBy,
        note: `№${number}: клиент оплатил ${PAID_BY_TEXT[paidBy]}`,
      },
    });
    const chat = await this.telegram.cashierTargetChat(tenantId);
    if (chat) {
      const { result } = await this.telegram.call(tenantId, 'sendMessage', {
        chat_id: chat,
        topic: 'money',
        parse_mode: 'HTML',
        text:
          `💳 <b>${esc(shortName(courier.fullName))}: №${esc(number)} оплачен ${PAID_BY_TEXT[paidBy]}</b>\n` +
          `Курьер говорит, что ${tenge(collected.amount)} клиент заплатил не наличными. ` +
          (paidBy === 'CARD' ? 'Проверьте по терминалу' : 'Проверьте перевод в Kaspi') +
          ' и подтвердите — тогда эта сумма снимется с курьера.',
        reply_markup: {
          inline_keyboard: [
            [
              { text: '✅ Подтверждаю', callback_data: `${CB.payOk}${entry.id}` },
              { text: '✖ Нет, были наличные', callback_data: `${CB.payNo}${entry.id}` },
            ],
          ],
        },
      });
      if (result?.message_id) {
        await this.prisma.courierCashEntry.update({
          where: { id: entry.id },
          data: { cardChatId: chat, cardMessageId: result.message_id },
        });
      }
    }
    await this.refreshHandover(tenantId, courier);
    return entry;
  }

  async resolvePaidOtherwise(tenantId: string, entryId: string, who: string, ok: boolean) {
    const entry = await this.prisma.courierCashEntry.findFirst({
      where: { id: entryId, tenantId, type: 'ADJUSTMENT' },
      include: { courier: true, task: { include: { order: { select: { number: true } } } } },
    });
    if (!entry) return false;
    const number = entry.task ? orderOf(entry.task).number : '—';
    const amount = -entry.amount;
    const paidBy = (entry.paidBy ?? 'CARD') as PaidBy;
    const collectedEntry = entry.taskId
      ? await this.prisma.courierCashEntry.findFirst({
          where: { courierId: entry.courierId, taskId: entry.taskId, type: 'COLLECTED', status: 'CONFIRMED' },
        })
      : null;
    if (
      ok &&
      entry.status === 'PENDING' &&
      !(await this.stillHolds(entry.courierId, { amount, createdAt: collectedEntry?.createdAt ?? entry.createdAt }, await this.balance(entry.courierId), ['CONFIRMED']))
    ) {
      // Пока карточка ждала, курьер сдал наличку: снимать с него уже нечего,
      // иначе счёт уйдёт в минус
      const closed = await this.prisma.courierCashEntry.updateMany({
        where: { id: entryId, status: 'PENDING' },
        data: { status: 'REJECTED', resolvedBy: who, resolvedAt: new Date(), note: 'Наличные уже сданы' },
      });
      if (closed.count === 0) return false;
      await this.closeCard(
        tenantId,
        entry.cardChatId,
        entry.cardMessageId,
        `↩️ Не снято: курьер уже сдал наличные кассе. Если клиент платил картой, разберитесь вручную (${esc(who)})`,
      );
      await this.assignment.sendToCourier(
        tenantId,
        entry.courier.telegramUserId,
        `По №${number} ничего не снято: наличные вы уже сдали кассиру. Если клиент правда платил ${PAID_BY_TEXT[paidBy]}, скажите кассиру.`,
      );
      return true;
    }
    const changed = await this.prisma.courierCashEntry.updateMany({
      where: { id: entryId, status: 'PENDING' },
      data: { status: ok ? 'CONFIRMED' : 'REJECTED', resolvedBy: who, resolvedAt: new Date() },
    });
    if (changed.count === 0) return false;
    if (ok && entry.taskId) {
      // Заказ больше не «за наличные»: так он и попадёт в отчёты
      await this.prisma.deliveryTask.update({
        where: { id: entry.taskId },
        data: { cashToCollect: 0, ...(paidBy === 'CARD' ? { needsTerminal: true } : {}) },
      });
      await this.prisma.deliveryTaskEvent.create({
        data: {
          tenantId,
          taskId: entry.taskId,
          courierId: entry.courierId,
          type: 'PAYMENT_CHANGED',
          actor: `CASHIER:${who}`,
          meta: { from: 'CASH', to: paidBy, amount },
        },
      });
    }
    await this.closeCard(
      tenantId,
      entry.cardChatId,
      entry.cardMessageId,
      ok ? `✅ Подтвердил(а): ${esc(who)}` : `✖ Наличные были, долг остаётся: ${esc(who)}`,
    );
    const left = await this.balance(entry.courierId);
    await this.assignment.sendToCourier(
      tenantId,
      entry.courier.telegramUserId,
      ok
        ? `Кассир подтвердил: №${number} оплачен ${PAID_BY_TEXT[paidBy]}, ${tenge(amount)} сняты с вас. На руках: ${tenge(left)}.`
        : `Кассир не подтвердил оплату №${number} ${PAID_BY_TEXT[paidBy]}: ${tenge(amount)} остаются на вас. На руках: ${tenge(left)}.`,
    );
    if (!ok) await this.refreshHandover(tenantId, entry.courier);
    return true;
  }

  // ─── Оплата картой: проверка кассой (Дом, 12.12.2026) ─────────────

  /**
   * Курьер вернулся к раздаче или закрывает смену — кассе по каждому его
   * заказу «картой при получении»: «№1102, картой 6 500 ₸ — проверьте на
   * терминале» с «Оплата есть / Оплаты нет». Курьер мог забыть провести
   * оплату, клиент — сказать «уже оплачено», а за деньги отвечает касса.
   * Один раз на заказ; «оплатил иначе» касса уже проверила — не шлём.
   */
  async cardChecks(tenantId: string, courier: Courier) {
    try {
      const tasks = await this.prisma.deliveryTask.findMany({
        where: {
          tenantId,
          courierId: courier.id,
          status: 'DELIVERED',
          needsTerminal: true,
          deliveredAt: { gte: new Date(Date.now() - 2 * 86_400_000) },
        },
        include: {
          order: { select: { number: true, total: true } },
          events: { where: { type: { in: [CARD_CHECK.sent, 'PAYMENT_CHANGED'] } }, select: { id: true } },
        },
        orderBy: { deliveredAt: 'asc' },
      });
      let sent = 0;
      for (const t of tasks) {
        if (t.events.length) continue;
        const o = orderOf(t);
        const r = await this.telegram.notifyCashier(
          tenantId,
          cardCheckText(courier.fullName, o.number, o.total),
          [[
            { text: '✅ Оплата есть', callback_data: `${CB.cardOk}${t.id}` },
            { text: '✖ Оплаты нет', callback_data: `${CB.cardNo}${t.id}` },
          ]],
          { topic: 'money', links: false },
        );
        if (!r.sent) continue;
        await this.prisma.deliveryTaskEvent.create({
          data: {
            tenantId,
            taskId: t.id,
            courierId: courier.id,
            type: CARD_CHECK.sent,
            actor: 'SYSTEM',
            meta: { chatId: r.chatId ?? null, messageId: r.messageId ?? null, total: o.total },
          },
        });
        sent++;
      }
      return sent;
    } catch (e) {
      this.logger.warn(`Проверка оплаты картой: ${e instanceof Error ? e.message : e}`);
      return 0;
    }
  }

  /** «Оплата есть» / «Оплаты нет» под карточкой проверки */
  async resolveCardCheck(tenantId: string, taskId: string, who: string, ok: boolean) {
    const sentEv = await this.prisma.deliveryTaskEvent.findFirst({
      where: { tenantId, taskId, type: CARD_CHECK.sent },
      include: { task: { include: { order: { select: { number: true, total: true } }, courier: true } } },
    });
    if (!sentEv?.task) return false;
    const done = await this.prisma.deliveryTaskEvent.findFirst({
      where: { tenantId, taskId, type: { in: [CARD_CHECK.ok, CARD_CHECK.no] } },
      select: { id: true },
    });
    if (done) return false;
    await this.prisma.deliveryTaskEvent.create({
      data: {
        tenantId,
        taskId,
        courierId: sentEv.courierId,
        type: ok ? CARD_CHECK.ok : CARD_CHECK.no,
        actor: `CASHIER:${who}`,
      },
    });
    const meta = (sentEv.meta ?? {}) as { chatId?: string | null; messageId?: number | null };
    await this.closeCard(
      tenantId,
      meta.chatId ?? null,
      meta.messageId ?? null,
      ok ? `✅ Оплата есть: ${esc(who)}` : `✖ Оплаты нет: ${esc(who)} — руководству сообщено`,
    );
    if (!ok) {
      const o = orderOf(sentEv.task);
      const name = sentEv.task.courier ? shortName(sentEv.task.courier.fullName) : 'курьер';
      const sum = o.total != null ? ` ${tenge(o.total)}` : '';
      await this.telegram.notify(
        tenantId,
        `⚠️ <b>Нет оплаты картой: №${esc(o.number)}${sum}</b>\n` +
          `Отвёз ${esc(name)}. Кассир (${esc(who)}) не нашёл оплату на терминале — разберитесь с курьером и клиентом.`, 'money',
      );
      if (sentEv.task.courier) {
        await this.assignment.sendToCourier(
          tenantId,
          sentEv.task.courier.telegramUserId,
          `⚠️ Кассир не нашёл оплату картой по №${o.number}${sum}. Подойдите к кассиру — проверьте вместе чек терминала.`,
        );
      }
    }
    return true;
  }


  // ─── Сдача оплат картой (Дом, 13.12.2026) ─────────────────────────

  /**
   * Оплаты картой, которые ещё «на курьере»: доставлен, оплата терминалом,
   * касса ещё не сверяла — ни сдачей, ни отдельной карточкой, и это не
   * заказ «за наличные», который касса уже перевела в «картой».
   */
  async cardOnHand(courierId: string, now = new Date()): Promise<CardOrder[]> {
    const since = new Date(Math.max(CARD_SINCE.getTime(), now.getTime() - CARD_DAYS * 86_400_000));
    const tasks = await this.prisma.deliveryTask.findMany({
      where: { courierId, status: 'DELIVERED', needsTerminal: true, deliveredAt: { gte: since } },
      include: {
        order: { select: { number: true, total: true } },
        events: {
          where: { type: { in: [CARD_CHECK.sent, CARD_CHECK.ok, CARD_CHECK.no, 'PAYMENT_CHANGED'] } },
          select: { id: true },
        },
      },
      orderBy: { deliveredAt: 'asc' },
    });
    return tasks
      .filter((t) => t.events.length === 0)
      .map((t) => ({ taskId: t.id, number: orderOf(t).number, amount: cardAmount(t) }));
  }

  private async pendingCardHandover(courierId: string) {
    const rows = await this.prisma.deliveryTaskEvent.findMany({
      where: { courierId, type: CARD_HANDOVER, taskId: null },
      orderBy: { at: 'desc' },
      take: 5,
    });
    return rows.find((r) => (r.meta as CardHandoverMeta | null)?.status === 'PENDING') ?? null;
  }

  /** Блок «Картой» для экрана курьера и «Кассы» */
  async cardState(courierId: string) {
    const [orders, pending] = await Promise.all([this.cardOnHand(courierId), this.pendingCardHandover(courierId)]);
    const meta = pending?.meta as CardHandoverMeta | undefined;
    return {
      orders,
      amount: orders.reduce((s, o) => s + o.amount, 0),
      pending: pending && meta ? { id: pending.id, amount: meta.amount, orders: meta.orders, createdAt: pending.at.toISOString() } : null,
    };
  }

  /**
   * «Сдаю чеки картой»: карточка в чат кассы со списком заказов. Уже ждёт
   * сверки — новые заказы не добавляем, вторую карточку не шлём.
   */
  async requestCardHandover(tenantId: string, courier: Courier, source: CardHandoverMeta['source']) {
    try {
      if (await this.pendingCardHandover(courier.id)) {
        if (source === 'COURIER') throw new BadRequestException('Уже отправлено кассиру, ждём сверки');
        return null;
      }
      const orders = await this.cardOnHand(courier.id);
      if (orders.length === 0) {
        if (source === 'COURIER') throw new BadRequestException('Оплат картой на сдачу нет');
        return null;
      }
      const amount = orders.reduce((s, o) => s + o.amount, 0);
      const meta: CardHandoverMeta = { courierId: courier.id, orders, amount, status: 'PENDING', source };
      const ev = await this.prisma.deliveryTaskEvent.create({
        data: { tenantId, courierId: courier.id, type: CARD_HANDOVER, actor: source === 'COURIER' ? `COURIER:${courier.id}` : 'SYSTEM', meta },
      });
      await this.prisma.deliveryTaskEvent.createMany({
        data: orders.map((o) => ({
          tenantId,
          taskId: o.taskId,
          courierId: courier.id,
          type: CARD_CHECK.sent,
          actor: 'SYSTEM',
          meta: { handoverId: ev.id, total: o.amount },
        })),
      });
      // Кассир сверил сам в «Кассе» — карточка в чате не нужна
      const chat = source === 'CASHIER' ? null : await this.telegram.cashierTargetChat(tenantId);
      if (chat) {
        const lines = await this.telegram.linkOrders(tenantId, cardHandoverLines(orders));
        const { result } = await this.telegram.call(tenantId, 'sendMessage', {
          chat_id: chat,
          topic: 'money',
          parse_mode: 'HTML',
          text:
            `💳 <b>${esc(shortName(courier.fullName))} сдаёт оплаты картой: ${tenge(amount)}</b>\n${lines}\n` +
            (source === 'SHIFT_END'
              ? 'Смена закончена. Сверьте с терминалом и чеками и подтвердите.'
              : source === 'ARRIVAL'
                ? 'Курьер приехал. Сверьте с терминалом и чеками и подтвердите.'
                : 'Курьер нажал «Сдаю». Сверьте с терминалом и чеками и подтвердите.'),
          reply_markup: {
            inline_keyboard: [
              [
                { text: '✅ Всё сходится', callback_data: `${CB.slipOk}${ev.id}` },
                { text: '✖ Не сходится', callback_data: `${CB.slipNo}${ev.id}` },
              ],
            ],
          },
        });
        if (result?.message_id) {
          await this.prisma.deliveryTaskEvent.update({
            where: { id: ev.id },
            data: { meta: { ...meta, chatId: chat, messageId: result.message_id } },
          });
        }
      }
      if (source === 'ARRIVAL') {
        await this.assignment.sendToCourier(
          tenantId,
          courier.telegramUserId,
          `💳 Сдайте кассиру чеки по оплатам картой: ${tenge(amount)}. Кассир сверит у себя.`,
        );
      }
      return ev;
    } catch (e) {
      if (source === 'COURIER') throw e;
      this.logger.warn(`Сдача оплат картой: ${e instanceof Error ? e.message : e}`);
      return null;
    }
  }

  /**
   * «Всё сходится» — все заказы сдачи сверены. «Не сходится» — по каждому
   * заказу отдельная карточка «Оплата есть / нет»: кассир отметит, какого
   * не хватает, и руководство узнает, как сейчас.
   */
  async resolveCardHandover(tenantId: string, eventId: string, who: string, ok: boolean) {
    const ev = await this.prisma.deliveryTaskEvent.findFirst({ where: { id: eventId, tenantId, type: CARD_HANDOVER } });
    const meta = ev?.meta as CardHandoverMeta | null;
    if (!ev || !meta || meta.status !== 'PENDING') return false;
    const claimed = await this.prisma.deliveryTaskEvent.updateMany({
      where: { id: ev.id, meta: { equals: meta } },
      data: { meta: { ...meta, status: ok ? 'OK' : 'NO', by: who } },
    });
    if (claimed.count === 0) return false;
    const courier = await this.prisma.courier.findUnique({ where: { id: meta.courierId } });
    if (ok) {
      await this.prisma.deliveryTaskEvent.createMany({
        data: meta.orders.map((o) => ({
          tenantId,
          taskId: o.taskId,
          courierId: meta.courierId,
          type: CARD_CHECK.ok,
          actor: `CASHIER:${who}`,
          meta: { handoverId: ev.id },
        })),
      });
      await this.closeCard(tenantId, meta.chatId ?? null, meta.messageId ?? null, `✅ Сверил(а) ${tenge(meta.amount)}: ${esc(who)}`);
      if (courier) {
        await this.assignment.sendToCourier(tenantId, courier.telegramUserId, `Кассир сверил оплаты картой: ${tenge(meta.amount)}. Спасибо!`);
      }
      return true;
    }
    await this.closeCard(tenantId, meta.chatId ?? null, meta.messageId ?? null, `✖ Не сходится: ${esc(who)} — отметьте по каждому заказу ниже`);
    for (const o of meta.orders) {
      const r = await this.telegram.notifyCashier(
        tenantId,
        cardCheckText(courier?.fullName ?? 'Курьер', o.number, o.amount),
        [[
          { text: '✅ Оплата есть', callback_data: `${CB.cardOk}${o.taskId}` },
          { text: '✖ Оплаты нет', callback_data: `${CB.cardNo}${o.taskId}` },
        ]],
        { topic: 'money', links: false },
      );
      // Карточку заказа привязываем к его отметке «отправлено»: по ней
      // «Оплата есть / нет» закроет кнопки
      await this.prisma.deliveryTaskEvent.updateMany({
        where: { tenantId, taskId: o.taskId, type: CARD_CHECK.sent },
        data: { meta: { handoverId: ev.id, total: o.amount, chatId: r.chatId ?? null, messageId: r.messageId ?? null } },
      });
    }
    return true;
  }

  /** «Касса»: кассир сверил сам, без кнопки курьера */
  async acceptCard(tenantId: string, courierId: string, who: string) {
    const courier = await this.prisma.courier.findFirst({ where: { id: courierId, tenantId } });
    if (!courier) return false;
    const pending = await this.pendingCardHandover(courierId);
    if (pending) return this.resolveCardHandover(tenantId, pending.id, who, true);
    const ev = await this.requestCardHandover(tenantId, courier, 'CASHIER');
    return ev ? this.resolveCardHandover(tenantId, ev.id, who, true) : false;
  }

  private async cardPendingFor(tenantId: string, settlementId: string): Promise<boolean> {
    const s = await this.prisma.courierSettlement.findFirst({
      where: { id: settlementId, tenantId, status: 'PENDING' },
      select: { courierId: true },
    });
    return !!s && !!(await this.pendingCardHandover(s.courierId));
  }

  // ─── Сдача налички ─────────────────────────────────────────────

  /**
   * «Сдаю»: карточка в чате кассы с кнопками. `arrival` — курьер только
   * что отметился, и сдать попросила система (новичок или большая сумма).
   */
  async requestHandover(tenantId: string, courier: Courier, source: 'COURIER' | 'ARRIVAL' | 'SHIFT_END') {
    // Без заказов, которые ждут подтверждения «оплачен иначе»
    const amount = await this.onHand(courier.id);
    if (amount <= 0) {
      if (source === 'COURIER') throw new BadRequestException('Наличных на руках нет');
      return null;
    }
    let entry;
    try {
      entry = await this.prisma.courierCashEntry.create({
        data: {
          tenantId,
          courierId: courier.id,
          type: 'HANDED_IN',
          status: 'PENDING',
          amount: -amount,
          claimedAmount: amount,
          note:
            source === 'ARRIVAL'
              ? 'Попросила система при отметке'
              : source === 'SHIFT_END'
                ? 'Конец смены'
                : null,
        },
      });
    } catch (e) {
      // Уже ждёт подтверждения: вторую карточку не плодим
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') return null;
      throw e;
    }

    const name = shortName(courier.fullName);
    const chat = await this.telegram.cashierTargetChat(tenantId);
    if (chat) {
      // №357 — ссылка на карточку заказа в группе (чек Poster не ссылается)
      const orders = await this.telegram.linkOrders(
        tenantId,
        handoverLines(await this.cashByOrder(courier.id), amount),
      );
      const { result } = await this.telegram.call(tenantId, 'sendMessage', {
        chat_id: chat,
        topic: 'money',
        parse_mode: 'HTML',
        text:
          `💵 <b>${esc(name)} сдаёт ${tenge(amount)}</b>\n` +
          (orders ? `${orders}\n` : '') +
          (source === 'ARRIVAL'
            ? 'Курьер приехал. Заберите у него наличные и подтвердите.'
            : source === 'SHIFT_END'
              ? 'Смена закончена. Заберите все наличные и подтвердите. Оплата за доставки — карточкой ниже.'
              : 'Курьер нажал «Сдаю». Примите наличные и подтвердите.'),
        reply_markup: {
          inline_keyboard: [
            [
              { text: '✅ Принял', callback_data: `${CB.ok}${entry.id}` },
              { text: '✖ Не получил', callback_data: `${CB.no}${entry.id}` },
            ],
            [{ text: '✏️ Другая сумма', callback_data: `${CB.other}${entry.id}` }],
          ],
        },
      });
      if (result?.message_id) {
        await this.prisma.courierCashEntry.update({
          where: { id: entry.id },
          data: { cardChatId: chat, cardMessageId: result.message_id },
        });
      }
    }
    if (source === 'ARRIVAL') {
      await this.assignment.sendToCourier(
        tenantId,
        courier.telegramUserId,
        `💵 Сдайте кассиру ${tenge(amount)}. Кассир подтвердит у себя.`,
      );
    }
    return entry;
  }

  /**
   * Наличные по заказам за последние 36 часов, от новых к старым: сколько
   * курьер должен за каждый (оплата + сдача из кассы − «оплатил картой»).
   */
  private async cashByOrder(courierId: string): Promise<HandoverOrder[]> {
    const since = new Date(Date.now() - 36 * 3_600_000);
    const entries = await this.prisma.courierCashEntry.findMany({
      where: {
        courierId,
        taskId: { not: null },
        type: { in: ['COLLECTED', 'CHANGE_FLOAT', 'ADJUSTMENT'] },
        // Отметка, которая ждёт кассира, уже вычтена из суммы сдачи
        OR: [{ status: 'CONFIRMED' }, { status: 'PENDING', type: 'ADJUSTMENT' }],
        createdAt: { gte: since },
      },
      orderBy: { createdAt: 'desc' },
      include: { task: { select: { external: true, order: { select: { number: true } } } } },
    });
    const byTask = new Map<string, HandoverOrder>();
    // Порядок — по времени доставки: поздняя отметка «картой» не должна
    // поднимать старый заказ наверх, будто его наличные ещё на руках
    const ordered = [...entries.filter((e) => e.type !== 'ADJUSTMENT'), ...entries.filter((e) => e.type === 'ADJUSTMENT')];
    for (const e of ordered) {
      const row = byTask.get(e.taskId!) ?? {
        number: e.task ? orderOf(e.task).number : '—',
        external: !e.task?.order,
        order: 0,
        change: 0,
        owed: 0,
      };
      if (e.type === 'COLLECTED') row.order += e.amount;
      if (e.type === 'CHANGE_FLOAT') row.change += e.amount;
      row.owed += e.amount;
      byTask.set(e.taskId!, row);
    }
    return [...byTask.values()].filter((r) => r.order > 0 || r.change > 0);
  }

  /** При отметке «Я на месте»: новичок сдаёт всё, остальные — от порога */
  async onArrival(tenantId: string, tenantSettings: unknown, courier: Courier) {
    const cfg = courierSettings(tenantSettings);
    // Картой — по тому же правилу, что наличные: новичок сдаёт сразу,
    // остальные — от порога (Дом, 13.12.2026: «всё то же самое»)
    const card = await this.cardOnHand(courier.id);
    const cardSum = card.reduce((s, o) => s + o.amount, 0);
    if (cardSum > 0 && (courier.completedShifts < cfg.newbieShifts || cardSum >= cfg.cashRemindThreshold)) {
      await this.requestCardHandover(tenantId, courier, 'ARRIVAL');
    }
    const amount = await this.onHand(courier.id);
    if (amount <= 0) return;
    const newbie = courier.completedShifts < cfg.newbieShifts;
    if (newbie || amount >= cfg.cashRemindThreshold) {
      await this.requestHandover(tenantId, courier, 'ARRIVAL');
    }
  }

  // ─── Расчёт в конце смены ──────────────────────────────────────

  async createSettlement(
    tenantId: string,
    courier: Courier,
    shiftId: string | null,
    closedBy: 'COURIER' | 'DISPATCH' | 'AUTO' = 'COURIER',
  ) {
    await this.requestCardHandover(tenantId, courier, 'SHIFT_END');
    // Дом, 28.11.2026: сначала сдача всех наличных — своей карточкой,
    // потом отдельно оплата за доставки. Карточка «сдаёт» на всю сумму на
    // руках: старая на меньшую сумму заменяется новой.
    const onHand = Math.max(await this.onHand(courier.id), 0);
    const pending = await this.prisma.courierCashEntry.findMany({
      where: { courierId: courier.id, type: 'HANDED_IN', status: 'PENDING' },
    });
    for (const p of pending) {
      if ((p.claimedAmount ?? -p.amount) === onHand) continue;
      await this.prisma.courierCashEntry.update({
        where: { id: p.id },
        data: { status: 'REJECTED', resolvedBy: 'SYSTEM', resolvedAt: new Date(), note: 'Заменена сдачей в конце смены' },
      });
      await this.closeCard(tenantId, p.cardChatId, p.cardMessageId, '↪️ Сумма изменилась — новая карточка ниже');
    }
    if (onHand > 0) await this.requestHandover(tenantId, courier, 'SHIFT_END');

    const now = new Date();
    // Гарантия за смену (Дом, 16.12.2026): доплата строкой начисления до
    // расчёта, чтобы касса выдала всё одной суммой. Выключена — null
    const applied = this.guarantee ? await this.guarantee.apply(tenantId, courier, shiftId, now) : null;
    // Только этот день (Дом, 18.12.2026): вчерашнее закрыто концом дня, и
    // если что-то осталось — курьеру это уже отдали, второй раз не платим
    await this.dropOlderDays(tenantId, courier.id, shiftId, now);
    // Вторая смена за день, а первый расчёт кассир ещё не закрыл: одна
    // карточка на всё, старую убираем
    const stale = await this.prisma.courierSettlement.findMany({ where: { courierId: courier.id, status: 'PENDING' } });
    for (const st of stale) {
      const gone = await this.prisma.courierSettlement.deleteMany({ where: { id: st.id, status: 'PENDING' } });
      if (gone.count) await this.closeCard(tenantId, st.cardChatId, st.cardMessageId, '↪️ Сумма изменилась — новая карточка ниже');
    }
    const { earned, deliveries, breakdown } = await this.unsettled(courier.id, now);
    const cashHeld = onHand;
    if (earned === 0) return null;
    const courierPays = 0;
    const venuePays = earned;

    let settlement;
    try {
      settlement = await this.prisma.courierSettlement.create({
        data: {
          tenantId,
          courierId: courier.id,
          shiftId,
          earned,
          cashHeld,
          courierPays,
          venuePays,
          deliveries,
          createdAt: now,
        },
      });
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
        return this.prisma.courierSettlement.findFirst({
          where: { courierId: courier.id, status: 'PENDING' },
        });
      }
      throw e;
    }

    const name = shortName(courier.fullName);
    const body = settlementText({ name, deliveries, earned, cashHeld, courierPays, venuePays, breakdown, guarantee: applied?.line ?? null });
    const chat = await this.telegram.cashierTargetChat(tenantId);
    if (chat) {
      const { result } = await this.telegram.call(tenantId, 'sendMessage', {
        chat_id: chat,
        topic: 'money',
        parse_mode: 'HTML',
        text:
          closedBy === 'AUTO'
            ? `🧾 <b>Расчёт: ${esc(name)} не закрыл смену</b> — её закрыла система ночью\n${body}`
            : closedBy === 'DISPATCH'
              ? `🧾 <b>Расчёт: ${esc(name)}</b> — смену закрыла раздача\n${body}`
              : `🧾 <b>Расчёт: ${esc(name)} закончил смену</b>\n${body}`,
        reply_markup: {
          inline_keyboard: [
            [
              { text: '✅ Рассчитались', callback_data: `${CB.settleOk}${settlement.id}` },
              { text: '⚠️ Не сошлось', callback_data: `${CB.settleNo}${settlement.id}` },
            ],
          ],
        },
      });
      if (result?.message_id) {
        await this.prisma.courierSettlement.update({
          where: { id: settlement.id },
          data: { cardChatId: chat, cardMessageId: result.message_id },
        });
      }
    }
    await this.assignment.sendToCourier(
      tenantId,
      courier.telegramUserId,
      (closedBy === 'AUTO'
        ? '🧾 Вы не закрыли смену — система закрыла её сама.'
        : '🧾 Смена закончена.') +
        `\n${body}\n\n` +
        (cashHeld > 0
          ? `Подойдите к кассиру: сначала сдайте наличные ${tenge(cashHeld)}, потом получите оплату за доставки.`
          : 'Подойдите к кассиру для расчёта.'),
    );
    return settlement;
  }

  /** Невыплаченное до начала дня смены — уже не долг: списываем без выплаты */
  private async dropOlderDays(tenantId: string, courierId: string, shiftId: string | null, now: Date) {
    const tenant = await this.prisma.tenant.findUnique({ where: { id: tenantId }, select: { settings: true } });
    const { timezone } = this.availability.localTime(tenant?.settings, now);
    const shift = shiftId
      ? await this.prisma.courierShift.findUnique({ where: { id: shiftId }, select: { startedAt: true } })
      : null;
    const dayStart = localDayStartUtc(localYmd(shift?.startedAt ?? now, timezone), timezone);
    const dropped = await this.prisma.courierPayoutLine.updateMany({
      where: { courierId, settledAt: null, createdAt: { lt: dayStart } },
      data: { settledAt: now },
    });
    if (dropped.count) this.logger.warn(`Расчёт: ${dropped.count} строк с прошлых дней списаны без выплаты (курьер ${courierId})`);
  }

  // ─── Кнопки и ответы кассира ───────────────────────────────────

  async handle(tenantId: string, update: TgUpdate): Promise<boolean> {
    const cb = update.callback_query;
    if (cb?.data && /^(cash|settle|pay|card|slip):/.test(cb.data)) {
      await this.onButton(tenantId, cb);
      return true;
    }
    const m = update.message;
    if (m?.reply_to_message && m.text) return this.onAmountReply(tenantId, m);
    return false;
  }

  private async onButton(tenantId: string, cb: TgCallbackQuery) {
    const answer = (text: string) =>
      this.telegram.call(tenantId, 'answerCallbackQuery', { callback_query_id: cb.id, text });
    const staff = await this.telegram.staffChatIds(tenantId);
    if (!staff.includes(String(cb.message?.chat.id ?? ''))) return answer('Нет доступа');

    const data = cb.data!;
    const who = tgUserLabel(cb.from);
    const id = data.slice(data.lastIndexOf(':') + 1);

    if (data.startsWith(CB.settleOk) || data.startsWith(CB.settleNo)) {
      const ok = data.startsWith(CB.settleOk);
      // Сначала наличные, потом оплата (Дом, 28.11.2026)
      if (ok && (await this.handoverPendingFor(tenantId, id))) {
        return answer('Сначала примите наличные — карточка «сдаёт» выше');
      }
      if (ok && (await this.cardPendingFor(tenantId, id))) {
        return answer('Сначала сверьте оплаты картой — карточка выше');
      }
      const done = ok ? await this.confirmSettlement(tenantId, id, who) : await this.disputeSettlement(tenantId, id, who);
      return answer(done ? (ok ? 'Расчёт закрыт' : 'Отправлено руководству') : 'Уже обработано');
    }

    if (data.startsWith(CB.cardOk) || data.startsWith(CB.cardNo)) {
      const ok = data.startsWith(CB.cardOk);
      const done = await this.resolveCardCheck(tenantId, id, who, ok);
      return answer(done ? (ok ? 'Оплата есть' : 'Отправлено руководству') : 'Уже обработано');
    }

    if (data.startsWith(CB.slipOk) || data.startsWith(CB.slipNo)) {
      const ok = data.startsWith(CB.slipOk);
      const done = await this.resolveCardHandover(tenantId, id, who, ok);
      return answer(done ? (ok ? 'Сверено' : 'Карточки по заказам — ниже') : 'Уже обработано');
    }

    if (data.startsWith(CB.payOk) || data.startsWith(CB.payNo)) {
      const ok = data.startsWith(CB.payOk);
      const done = await this.resolvePaidOtherwise(tenantId, id, who, ok);
      return answer(done ? (ok ? 'Подтверждено' : 'Отмечено') : 'Уже обработано');
    }

    const entry = await this.prisma.courierCashEntry.findFirst({
      where: { id, tenantId, type: 'HANDED_IN' },
      include: { courier: true },
    });
    if (!entry || entry.status !== 'PENDING') return answer('Уже обработано');

    if (data.startsWith(CB.other)) {
      const { result } = await this.telegram.call(tenantId, 'sendMessage', {
        chat_id: cb.message!.chat.id,
        topic: 'money',
        parse_mode: 'HTML',
        text:
          `✏️ <a href="tg://user?id=${cb.from.id}">${esc(cb.from.first_name ?? 'Кассир')}</a>, ` +
          `сколько приняли от ${esc(shortName(entry.courier.fullName))}? Ответьте числом на это сообщение.`,
        reply_to_message_id: cb.message!.message_id,
        allow_sending_without_reply: true,
        reply_markup: { force_reply: true, selective: true },
      });
      if (result?.message_id) {
        await this.prisma.courierCashEntry.update({
          where: { id },
          data: { promptMessageId: result.message_id },
        });
      }
      return answer('Напишите сумму ответом');
    }

    const accepted = data.startsWith(CB.ok);
    const done = await this.resolveHandover(tenantId, id, who, accepted ? -entry.amount : null);
    return answer(done ? (accepted ? 'Принято' : 'Отмечено') : 'Уже обработано');
  }

  /** Ответ числом на «сколько приняли?» */
  private async onAmountReply(tenantId: string, m: TgMessage): Promise<boolean> {
    const entry = await this.prisma.courierCashEntry.findFirst({
      where: {
        tenantId,
        type: 'HANDED_IN',
        promptMessageId: m.reply_to_message!.message_id,
        cardChatId: String(m.chat.id),
      },
    });
    if (!entry) return false;
    const amount = Number(m.text!.replace(/[^\d]/g, ''));
    if (!Number.isFinite(amount) || amount <= 0 || amount > 10_000_000) {
      await this.telegram.call(tenantId, 'sendMessage', {
        chat_id: m.chat.id,
        topic: 'money',
        reply_to_message_id: m.message_id,
        text: 'Не понял сумму. Ответьте на подсказку одним числом, например 15000.',
      });
      return true;
    }
    const done = await this.resolveHandover(tenantId, entry.id, m.from ? tgUserLabel(m.from) : 'Кассир', amount);
    await this.telegram.call(tenantId, 'setMessageReaction', {
      chat_id: m.chat.id,
      message_id: m.message_id,
      reaction: [{ type: 'emoji', emoji: done ? '👍' : '🤷' }],
    });
    if (done) {
      await this.telegram.call(tenantId, 'deleteMessage', {
        chat_id: m.chat.id,
        message_id: entry.promptMessageId,
      });
    }
    return true;
  }

  /** received: сколько кассир принял; null — «Не получил» */
  async resolveHandover(tenantId: string, entryId: string, who: string, received: number | null) {
    const entry = await this.prisma.courierCashEntry.findFirst({
      where: { id: entryId, tenantId },
      include: { courier: true },
    });
    if (!entry) return false;
    const claimed = entry.claimedAmount ?? -entry.amount;
    const changed = await this.prisma.courierCashEntry.updateMany({
      where: { id: entryId, status: 'PENDING' },
      data:
        received === null
          ? { status: 'REJECTED', resolvedBy: who, resolvedAt: new Date() }
          : { status: 'CONFIRMED', amount: -received, resolvedBy: who, resolvedAt: new Date() },
    });
    if (changed.count === 0) return false;

    const left = await this.balance(entry.courierId);
    const verdict =
      received === null
        ? `✖ Не получил(а): ${esc(who)}`
        : `✅ Принял(а) ${tenge(received)}${received !== claimed ? ` из заявленных ${tenge(claimed)}` : ''}: ${esc(who)}`;
    await this.closeCard(tenantId, entry.cardChatId, entry.cardMessageId, verdict);
    await this.assignment.sendToCourier(
      tenantId,
      entry.courier.telegramUserId,
      received === null
        ? `Кассир отметил, что не получил ${tenge(claimed)}. Если это ошибка, сдайте ещё раз кнопкой «Сдаю».`
        : `Кассир принял ${tenge(received)}. На руках: ${tenge(left)}.`,
    );
    return true;
  }

  /**
   * Кассир сам отмечает «принял наличные» в «Кассе» (Дом, 29.11.2026):
   * кассир не нажала «Принял» в Telegram, и у курьеров с прошлой смены
   * повисли 8 520 и 5 150 ₸. Ждёт карточка «сдаёт» — закрываем её; нет —
   * записываем сдачу сразу подтверждённой.
   */
  async acceptCash(tenantId: string, courierId: string, received: number, who: string) {
    if (!Number.isInteger(received) || received <= 0) throw new BadRequestException('Укажите сумму');
    const pending = await this.prisma.courierCashEntry.findFirst({
      where: { tenantId, courierId, type: 'HANDED_IN', status: 'PENDING' },
    });
    if (pending) return this.resolveHandover(tenantId, pending.id, who, received);
    const courier = await this.prisma.courier.findFirst({ where: { id: courierId, tenantId } });
    if (!courier) return false;
    const onHand = await this.balance(courierId);
    await this.prisma.courierCashEntry.create({
      data: {
        tenantId,
        courierId,
        type: 'HANDED_IN',
        status: 'CONFIRMED',
        amount: -received,
        claimedAmount: onHand,
        resolvedBy: who,
        resolvedAt: new Date(),
        note: 'Принято в «Кассе»',
      },
    });
    await this.assignment.sendToCourier(
      tenantId,
      courier.telegramUserId,
      `Кассир принял ${tenge(received)}. На руках: ${tenge(Math.max(0, onHand - received))}.`,
    );
    return true;
  }

  /**
   * Списать старое (Дом, 01.12.2026): с курьером рассчитались вне системы —
   * невыплаченные доставки считаем выплаченными, наличные на руках
   * обнуляем ручной поправкой. Курьеру не пишем. Только без открытой смены.
   */
  async writeOffOld(tenantId: string, courierId: string, who: string) {
    const courier = await this.prisma.courier.findFirst({ where: { id: courierId, tenantId } });
    if (!courier) throw new BadRequestException('Курьер не найден');
    const open = await this.prisma.courierShift.count({ where: { courierId, endedAt: null } });
    if (open > 0) throw new BadRequestException('Курьер на смене — сначала закройте смену');
    const now = new Date();
    const { earned } = await this.unsettled(courierId);
    const held = await this.balance(courierId);
    await this.prisma.$transaction(async (tx) => {
      await tx.courierPayoutLine.updateMany({ where: { courierId, settledAt: null }, data: { settledAt: now } });
      if (held !== 0) {
        await tx.courierCashEntry.create({
          data: {
            tenantId, courierId, type: 'ADJUSTMENT', status: 'CONFIRMED', amount: -held,
            resolvedBy: who, resolvedAt: now, note: 'Рассчитались вне системы — списано',
          },
        });
      }
      await tx.courierSettlement.updateMany({
        where: { courierId, status: 'PENDING' },
        data: { status: 'CONFIRMED', resolvedBy: who, resolvedAt: now },
      });
    });
    this.logger.log(`Списано старое: ${courier.fullName}, выплаты ${earned} ₸, наличные ${held} ₸ (${who})`);
    return { earned, cash: held };
  }

  /**
   * Утром долгов быть не должно (Дом, 29.11.2026): кто с прошлых смен ещё
   * с наличными или ждёт расчёт — список кассирам и админам.
   */
  async debts(tenantId: string) {
    const couriers = await this.prisma.courier.findMany({
      where: { tenantId, status: { in: ['ACTIVE', 'DISABLED'] } },
      select: { id: true, fullName: true },
    });
    const out: { name: string; cash: number; settlement: boolean }[] = [];
    for (const c of couriers) {
      const [cash, settlement] = await Promise.all([
        this.onHand(c.id),
        this.prisma.courierSettlement.count({ where: { courierId: c.id, status: 'PENDING' } }),
      ]);
      if (cash > 0 || settlement > 0) out.push({ name: shortName(c.fullName), cash, settlement: settlement > 0 });
    }
    return out;
  }

  @Cron('0 30 4 * * *', { timeZone: 'UTC' }) // 09:30 по Экибастузу — до открытия
  async morningDebts() {
    try {
      const tenants = await this.prisma.tenant.findMany({
        where: { dispatchDevices: { some: { isActive: true } } },
        select: { id: true },
      });
      for (const t of tenants) {
        const list = await this.debts(t.id);
        if (!list.length) continue;
        const text =
          '⚠️ <b>Не рассчитаны с прошлых смен</b>\n' +
          list
            .map((d) => `${esc(d.name)}${d.cash > 0 ? ` — наличные ${tenge(d.cash)}` : ''}${d.settlement ? ', ждёт оплату за доставки' : ''}`)
            .join('\n') +
          '\n\nПримите наличные и рассчитайтесь: «Касса» → «Курьеры».';
        await this.telegram.notifyCashier(t.id, text, undefined, { topic: 'money', links: false });
        await this.telegram.notify(t.id, text, 'money');
      }
    } catch (e) {
      this.logger.error(`Утренняя проверка долгов: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /** У курьера этого расчёта ещё ждёт карточка «сдаёт» */
  private async handoverPendingFor(tenantId: string, settlementId: string): Promise<boolean> {
    const s = await this.prisma.courierSettlement.findFirst({
      where: { id: settlementId, tenantId, status: 'PENDING' },
      select: { courierId: true },
    });
    if (!s) return false;
    const pending = await this.prisma.courierCashEntry.count({
      where: { courierId: s.courierId, type: 'HANDED_IN', status: 'PENDING' },
    });
    return pending > 0;
  }

  async confirmSettlement(tenantId: string, id: string, who: string) {
    const s = await this.prisma.courierSettlement.findFirst({
      where: { id, tenantId },
      include: { courier: true },
    });
    if (!s) return false;
    const now = new Date();
    const done = await this.settle(s, who, now);
    if (!done) return false;
    await this.closeCard(tenantId, s.cardChatId, s.cardMessageId, `✅ Рассчитались: ${esc(who)}`);
    await this.assignment.sendToCourier(tenantId, s.courier.telegramUserId, '✅ Расчёт за смену закрыт. Спасибо!');
    try {
      const tenant = await this.prisma.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { settings: true } });
      const shift = s.shiftId && await this.prisma.courierShift.findUnique({
        where: { id: s.shiftId },
        select: { startedAt: true },
      });
      const { timezone } = this.availability.localTime(tenant.settings, now);
      await this.sendDailyReport(tenantId, tenant.settings, localYmd(shift ? shift.startedAt : s.createdAt, timezone), now);
    } catch (e) {
      this.logger.error(`Итог дня по курьерам: ${e instanceof Error ? e.message : String(e)}`);
    }
    return true;
  }

  async disputeSettlement(tenantId: string, id: string, who: string) {
    const s = await this.prisma.courierSettlement.findFirst({
      where: { id, tenantId },
      include: { courier: true },
    });
    if (!s) return false;
    const changed = await this.prisma.courierSettlement.updateMany({
      where: { id, status: 'PENDING' },
      data: { status: 'DISPUTED', resolvedBy: who, resolvedAt: new Date() },
    });
    if (changed.count === 0) return false;
    await this.closeCard(tenantId, s.cardChatId, s.cardMessageId, `⚠️ Не сошлось: ${esc(who)}. Передано руководству.`);
    const { breakdown } = await this.unsettled(s.courierId, s.createdAt);
    await this.telegram.notify(
      tenantId,
      `⚠️ <b>Расчёт с курьером не сошёлся</b>\n${esc(s.courier.fullName)}\n` +
        settlementText({ name: s.courier.fullName, ...s, breakdown }) +
        `\n\nОтметил(а): ${esc(who)}`, 'money',
    );
    return true;
  }

  // ─── Напоминания и итог дня ────────────────────────────────────

  @Cron('0 * * * * *')
  async remind() {
    try {
      const tenants = await this.prisma.tenant.findMany({
        where: { dispatchDevices: { some: { isActive: true } } },
        select: { id: true, settings: true },
      });
      for (const t of tenants) {
        const cfg = courierSettings(t.settings);
        const stale = await this.prisma.courierCashEntry.findMany({
          where: {
            tenantId: t.id,
            type: 'HANDED_IN',
            status: 'PENDING',
            remindedAt: null,
            createdAt: { lt: new Date(Date.now() - cfg.cashConfirmRemindMin * 60_000) },
          },
          include: { courier: true },
        });
        for (const e of stale) {
          await this.prisma.courierCashEntry.update({ where: { id: e.id }, data: { remindedAt: new Date() } });
          const amount = tenge(e.claimedAmount ?? -e.amount);
          if (e.cardChatId) {
            await this.telegram.call(t.id, 'sendMessage', {
              chat_id: e.cardChatId,
              topic: 'money',
              text: `⏰ Сдача ${amount} от ${shortName(e.courier.fullName)} всё ещё не подтверждена.`,
              reply_to_message_id: e.cardMessageId ?? undefined,
              allow_sending_without_reply: true,
            });
          }
          await this.assignment.sendToCourier(
            t.id,
            e.courier.telegramUserId,
            `⏰ Кассир ещё не подтвердил ваши ${amount}. Напомните ей.`,
          );
        }
      }
    } catch (e) {
      this.logger.error(`Напоминания о наличке: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /** Запасной проход на случай, если последний расчёт закрыли до конца работы или Telegram не ответил. */
  @Cron('0 * * * * *')
  async dailyReportTick(now = new Date()) {
    const tenants = await this.prisma.tenant.findMany({
      where: { dispatchDevices: { some: { isActive: true } } },
      select: { id: true, settings: true },
    });
    for (const t of tenants) {
      try {
        const { timezone, ymd } = this.availability.localTime(t.settings, now);
        await this.sendDailyReport(t.id, t.settings, ymd, now);
        // Последний расчёт или подтверждение сдачи иногда заканчивается после полуночи.
        if (now.getTime() - localDayStartUtc(ymd, timezone).getTime() < 6 * 3_600_000) {
          await this.sendDailyReport(t.id, t.settings, addDaysYmd(ymd, -1), now);
        }
      } catch (e) {
        this.logger.error(`Итог дня по курьерам: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  }

  private async sendDailyReport(tenantId: string, settings: unknown, date: string, now: Date) {
    const { timezone } = this.availability.localTime(settings, now);
    const cfg = courierSettings(settings);
    const since = localDayStartUtc(date, timezone);
    const end = localDayStartUtc(addDaysYmd(date, 1), timezone);
    const hours = this.availability.hoursOn(settings, new Date(since.getTime() + 12 * 3_600_000));
    const closing = hours.length
      ? Math.max(...hours.map(([, to]) => {
          const [h, m] = to.split(':').map(Number);
          return h * 60 + m;
        }))
      : cfg.dailyReportHour * 60;
    if (now.getTime() < since.getTime() + closing * 60_000) return;

    // Только админам (Дом, 06.12.2026): кассирам аналитика по курьерам ни к чему
    const admin = await this.telegram.adminChatId(tenantId);
    const chats = admin ? [admin] : [];
    if (chats.length === 0) return;
    const sent = await this.prisma.courierDayReport.findMany({
      where: { tenantId, date, chatId: { in: chats } },
      select: { chatId: true },
    });
    const remaining = chats.filter((chatId) => !sent.some((s) => s.chatId === chatId));
    if (remaining.length === 0) return;

    const shifts = await this.prisma.courierShift.findMany({
      where: { tenantId, startedAt: { gte: since, lt: end } },
      select: { id: true, courierId: true, endedAt: true },
    });
    if (!shifts.length || shifts.some((shift) => !shift.endedAt)) return;
    const shiftIds = shifts.map((shift) => shift.id);
    const courierIds = [...new Set(shifts.map((shift) => shift.courierId))];
    const during = { gte: since, lt: end };
    const [unpaid, unresolved, pendingCash] = await Promise.all([
      this.prisma.courierPayoutLine.count({
        where: { tenantId, settledAt: null, OR: [{ shiftId: { in: shiftIds } }, { shiftId: null, courierId: { in: courierIds }, createdAt: during }] },
      }),
      this.prisma.courierSettlement.count({
        where: {
          tenantId,
          status: 'PENDING',
          OR: [{ shiftId: { in: shiftIds } }, { shiftId: null, courierId: { in: courierIds }, createdAt: during }],
        },
      }),
      this.prisma.courierCashEntry.count({
        where: { tenantId, courierId: { in: courierIds }, type: 'HANDED_IN', status: 'PENDING' },
      }),
    ]);
    if (unpaid || unresolved || pendingCash) return;

    const report = await this.dailyReport(tenantId, since, end, shiftIds, date, cfg.deliveryTargetMin);
    if (!report) return;
    for (const chatId of remaining) {
      await this.prisma.$transaction(async (tx) => {
        const key = { tenantId, date, chatId };
        const lockKey = `courier-day-report:${tenantId}:${date}:${chatId}`;
        const [lock] = await tx.$queryRaw<{ locked: boolean }[]>`
          SELECT pg_try_advisory_xact_lock(hashtext(${lockKey})) AS locked
        `;
        if (!lock.locked || await tx.courierDayReport.findUnique({ where: { tenantId_date_chatId: key } })) return;
        const sent = await this.telegram.notify(tenantId, report, 'reports');
        if (sent.sent) await tx.courierDayReport.create({ data: key });
      }, { timeout: 20_000 });
    }
  }

  /**
   * Ночное автозакрытие (24.11.2026). Пока часть доставок идёт из старого
   * приложения, курьеры часто уезжают домой, не закрыв смену, и утром
   * продолжают вчерашнюю — расчёт за два дня смешивается. В час
   * `shiftAutoCloseHour` открытые смены закрываются, расчёт уходит кассиру
   * с пометкой. Смену с заказом на руках не трогаем: закроется в следующий раз.
   */
  @Cron('0 1 * * * *')
  async autoCloseTick(now = new Date()) {
    try {
      const tenants = await this.prisma.tenant.findMany({
        where: { dispatchDevices: { some: { isActive: true } } },
        select: { id: true, settings: true },
      });
      for (const t of tenants) {
        if (now.getHours() !== courierSettings(t.settings).shiftAutoCloseHour) continue;
        await this.autoCloseShifts(t.id, now);
      }
    } catch (e) {
      this.logger.error(`Автозакрытие смен: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  async autoCloseShifts(tenantId: string, now = new Date()): Promise<number> {
    const shifts = await this.prisma.courierShift.findMany({
      where: {
        tenantId,
        endedAt: null,
        tasks: { none: { status: { in: ['ASSIGNED', 'PICKED_UP'] } } },
      },
      include: { courier: true },
    });
    let closed = 0;
    for (const s of shifts) {
      const changed = await this.prisma.courierShift.updateMany({
        where: { id: s.id, endedAt: null },
        data: { endedAt: now, endedBy: 'AUTO', state: 'AWAY', pauseUntil: null },
      });
      if (changed.count === 0) continue;
      closed++;
      await this.prisma.courier.update({
        where: { id: s.courierId },
        data: { completedShifts: { increment: 1 } },
      });
      await this.prisma.deliveryTaskEvent.create({
        data: { tenantId, shiftId: s.id, courierId: s.courierId, type: 'SHIFT_END', actor: 'SYSTEM', meta: { auto: true } },
      });
      const settlement = await this.createSettlement(tenantId, s.courier, s.id, 'AUTO');
      if (!settlement) {
        await this.assignment.sendToCourier(
          tenantId,
          s.courier.telegramUserId,
          '🏁 Вы не закрыли смену — система закрыла её сама. Рассчитываться не за что.',
        );
      }
    }
    if (closed > 0) this.logger.log(`Автозакрытие: закрыто смен ${closed}`);
    return closed;
  }

  /**
   * Конец дня (Дом, 18.12.2026): каждый курьер вечером рассчитывается и
   * уходит в ноль. Не нажали «Рассчитались» — всё равно считаем, что
   * рассчитались: иначе долг переходит на завтра, и другой кассир выдаст
   * курьеру деньги, которые он уже получил. В `dayCloseHour` по местному
   * времени закрываем незакрытые смены (без заказа на руках), расчёты,
   * сдачу наличных и невыплаченные доставки. Руководству — одно сообщение,
   * по кому кнопку не нажали.
   */
  @Cron('0 5 * * * *')
  async dayCloseTick(now = new Date()) {
    try {
      const tenants = await this.prisma.tenant.findMany({
        where: { dispatchDevices: { some: { isActive: true } } },
        select: { id: true, settings: true },
      });
      for (const t of tenants) {
        const hour = courierSettings(t.settings).dayCloseHour;
        if (hour < 0 || Math.floor(this.availability.localTime(t.settings, now).minutes / 60) !== hour) continue;
        await this.closeDay(t.id, now);
      }
    } catch (e) {
      this.logger.error(`Конец дня по курьерам: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  async closeDay(tenantId: string, now = new Date()) {
    const who = 'автоматически в конце дня';
    // Смены, которые забыли закрыть. С заказом на руках — не трогаем
    const open = await this.prisma.courierShift.findMany({
      where: { tenantId, endedAt: null, tasks: { none: { status: { in: ['ASSIGNED', 'PICKED_UP'] } } } },
      select: { id: true, courierId: true },
    });
    for (const sh of open) {
      const changed = await this.prisma.courierShift.updateMany({
        where: { id: sh.id, endedAt: null },
        data: { endedAt: now, endedBy: 'AUTO', state: 'AWAY', pauseUntil: null },
      });
      if (changed.count === 0) continue;
      await this.prisma.courier.update({ where: { id: sh.courierId }, data: { completedShifts: { increment: 1 } } });
      await this.prisma.deliveryTaskEvent.create({
        data: { tenantId, shiftId: sh.id, courierId: sh.courierId, type: 'SHIFT_END', actor: 'SYSTEM', meta: { auto: true, dayClose: true } },
      });
      // Гарантия за смену — как при обычном закрытии (если включена)
      if (this.guarantee) {
        const courier = await this.prisma.courier.findUnique({ where: { id: sh.courierId } });
        if (courier) await this.guarantee.apply(tenantId, courier, sh.id, now);
      }
    }
    const stillOpen = new Set(
      (await this.prisma.courierShift.findMany({ where: { tenantId, endedAt: null }, select: { courierId: true } }))
        .map((x) => x.courierId),
    );
    const couriers = await this.prisma.courier.findMany({ where: { tenantId }, select: { id: true, fullName: true } });
    const report: { name: string; paid: number; cash: number; disputed: boolean }[] = [];
    for (const c of couriers) {
      if (stillOpen.has(c.id)) continue;
      const row = { name: shortName(c.fullName), paid: 0, cash: 0, disputed: false };
      // Карточки «сдаёт»: принято столько, сколько курьер заявил
      const cards = await this.prisma.courierCashEntry.findMany({
        where: { courierId: c.id, type: 'HANDED_IN', status: 'PENDING' },
      });
      for (const e of cards) {
        const claimed = e.claimedAmount ?? -e.amount;
        const changed = await this.prisma.courierCashEntry.updateMany({
          where: { id: e.id, status: 'PENDING' },
          data: { status: 'CONFIRMED', amount: -claimed, resolvedBy: who, resolvedAt: now },
        });
        if (changed.count === 0) continue;
        row.cash += claimed;
        await this.closeCard(tenantId, e.cardChatId, e.cardMessageId, `✅ Принято ${tenge(claimed)} — ${who}`);
      }
      // Расчёты без «Рассчитались»
      const pending = await this.prisma.courierSettlement.findMany({ where: { courierId: c.id, status: 'PENDING' } });
      for (const st of pending) {
        if (!(await this.settle(st, who, now))) continue;
        row.paid += st.venuePays;
        await this.closeCard(tenantId, st.cardChatId, st.cardMessageId, `✅ Рассчитались — ${who}`);
      }
      // Доставки, по которым расчёта не было вовсе: расчёт сразу закрытым
      const lines = await this.prisma.courierPayoutLine.findMany({
        where: { courierId: c.id, settledAt: null, createdAt: { lte: now } },
        select: { id: true, amount: true, type: true, shiftId: true, createdAt: true },
        orderBy: { createdAt: 'asc' },
      });
      if (lines.length) {
        const earned = lines.reduce((sum, l) => sum + l.amount, 0);
        const disputed = await this.prisma.courierSettlement.count({
          where: { courierId: c.id, status: 'DISPUTED', resolvedAt: { gt: new Date(now.getTime() - 24 * 3_600_000) } },
        });
        await this.prisma.$transaction(async (tx) => {
          await tx.courierPayoutLine.updateMany({ where: { id: { in: lines.map((l) => l.id) } }, data: { settledAt: now } });
          // «Не сошлось» разбирает руководство — второй расчёт не придумываем
          if (disputed || earned <= 0) return;
          await tx.courierSettlement.create({
            data: {
              tenantId, courierId: c.id, shiftId: lines[lines.length - 1].shiftId, earned, cashHeld: 0,
              courierPays: 0, venuePays: earned, status: 'CONFIRMED', resolvedBy: who, resolvedAt: now,
              deliveries: lines.filter((l) => l.type === 'DELIVERY' || l.type === 'EXTRA_TRIP').length,
              createdAt: now,
            },
          });
        });
        if (disputed) row.disputed = true;
        else if (earned > 0) row.paid += earned;
      }
      // Наличные без карточки: считаем сданными
      const held = await this.balance(c.id);
      if (held > 0) {
        await this.prisma.courierCashEntry.create({
          data: {
            tenantId, courierId: c.id, type: 'ADJUSTMENT', status: 'CONFIRMED', amount: -held,
            resolvedBy: who, resolvedAt: now, note: 'Конец дня — считаем сданными',
          },
        });
        row.cash += held;
      }
      if (row.paid || row.cash || row.disputed) report.push(row);
    }
    if (report.length) {
      const tenant = await this.prisma.tenant.findUnique({ where: { id: tenantId }, select: { settings: true } });
      const { timezone } = this.availability.localTime(tenant?.settings, now);
      const day = localYmd(new Date(now.getTime() - 6 * 3_600_000), timezone).split('-').reverse().join('.');
      const text =
        `🌙 <b>Конец дня ${day}: расчёты закрыты автоматически</b>\n` +
        'Кнопку «Рассчитались» или «Принял» не нажали — считаем, что рассчитались, на завтра долг не переходит:\n' +
        report
          .map((r) =>
            `• ${esc(r.name)} — ` +
            [
              r.paid ? `оплата за доставки ${tenge(r.paid)}` : '',
              r.cash ? `сдал наличные ${tenge(r.cash)}` : '',
              r.disputed ? '⚠️ было «Не сошлось» — разберитесь' : '',
            ].filter(Boolean).join(', '),
          )
          .join('\n');
      await this.telegram.notify(tenantId, text, 'money');
    }
    if (stillOpen.size) this.logger.warn(`Конец дня: смен с заказом на руках ${stillOpen.size} — не закрыты`);
    return report;
  }

  /** Закрыть расчёт: выплаченные доставки, зачёт и сдача наличных — как «Рассчитались» */
  private async settle(
    s: { id: string; tenantId: string; courierId: string; createdAt: Date; earned: number; venuePays: number; courierPays: number },
    who: string,
    now: Date,
  ) {
    return this.prisma.$transaction(async (tx) => {
      const changed = await tx.courierSettlement.updateMany({
        where: { id: s.id, status: 'PENDING' },
        data: { status: 'CONFIRMED', resolvedBy: who, resolvedAt: now },
      });
      if (changed.count === 0) return false;
      await tx.courierPayoutLine.updateMany({
        where: { courierId: s.courierId, settledAt: null, createdAt: { lte: s.createdAt } },
        data: { settledAt: now },
      });
      const offset = settlementOffset(s);
      const entries: Prisma.CourierCashEntryCreateManyInput[] = [];
      if (offset > 0) {
        entries.push({
          tenantId: s.tenantId, courierId: s.courierId, type: 'PAYOUT_OFFSET', status: 'CONFIRMED',
          amount: -offset, resolvedBy: who, resolvedAt: now, note: `Расчёт ${s.id}`,
        });
      }
      if (s.courierPays > 0) {
        entries.push({
          tenantId: s.tenantId, courierId: s.courierId, type: 'HANDED_IN', status: 'CONFIRMED',
          amount: -s.courierPays, resolvedBy: who, resolvedAt: now, note: `Расчёт ${s.id}`,
        });
      }
      if (entries.length) await tx.courierCashEntry.createMany({ data: entries });
      return true;
    });
  }

  async dailyReport(
    tenantId: string,
    since: Date,
    end: Date,
    shiftIds: string[],
    date: string,
    targetMin = COURIER_DEFAULTS.deliveryTargetMin,
  ) {
    const during = { gte: since, lt: end };
    const [couriers, tasks, payouts, settlements, taxis] = await Promise.all([
      this.prisma.courier.findMany({
        where: { tenantId, shifts: { some: { id: { in: shiftIds } } } },
        select: { id: true, fullName: true },
        orderBy: { fullName: 'asc' },
      }),
      this.prisma.deliveryTask.findMany({
        where: {
          tenantId,
          kind: { in: ['DELIVERY', 'EXTRA_TRIP'] },
          OR: [{ shiftId: { in: shiftIds } }, { shiftId: null, deliveredAt: during }],
          status: { in: ['DELIVERED', 'FAILED'] },
        },
        select: {
          kind: true, status: true, courierId: true, readyAt: true, pickedUpAt: true, deliveredAt: true,
          pickupMethod: true, handoffMethod: true,
          order: { select: { number: true, createdAt: true, scheduledAt: true } },
        },
      }),
      this.prisma.courierPayoutLine.findMany({
        where: { tenantId, OR: [{ shiftId: { in: shiftIds } }, { shiftId: null, createdAt: during }] },
        select: { courierId: true, amount: true, settledAt: true, type: true, note: true },
      }),
      this.prisma.courierSettlement.findMany({
        where: { tenantId, status: 'CONFIRMED', OR: [{ shiftId: { in: shiftIds } }, { shiftId: null, createdAt: during }] },
        select: { courierId: true, venuePays: true, earned: true },
      }),
      // Заказы, отправленные на такси (Дом, 20.12.2026)
      this.prisma.taxiTrip.findMany({
        where: { tenantId, cancelledAt: null, createdAt: during },
        select: { price: true, order: { select: { number: true } } },
        orderBy: { createdAt: 'asc' },
      }),
    ]);
    if (couriers.length === 0) return null;

    const delivered = tasks.filter((t) => t.kind === 'DELIVERY' && t.status === 'DELIVERED');
    const extras = tasks.filter((t) => t.kind === 'EXTRA_TRIP' && t.status === 'DELIVERED');
    const failed = tasks.filter((t) => t.status === 'FAILED').length;
    const withTiming = [...delivered, ...extras].filter((t) =>
      t.pickupMethod && t.pickupMethod !== 'DISPATCH' && t.handoffMethod !== 'DISPATCH'
      && t.pickedUpAt && t.deliveredAt && t.deliveredAt >= t.pickedUpAt,
    );
    const minutes = (ms: number) => Math.round(ms / 60_000);
    const rows = couriers.map((c) => {
      const count = delivered.filter((t) => t.courierId === c.id).length;
      const extraCount = extras.filter((t) => t.courierId === c.id).length;
      const earned = payouts.filter((p) => p.courierId === c.id).reduce((sum, p) => sum + p.amount, 0);
      const paid = settlements.filter((s) => s.courierId === c.id).reduce((sum, s) => sum + s.venuePays, 0);
      const intervals = withTiming.filter((t) => t.courierId === c.id)
        .map((t) => [t.pickedUpAt!.getTime(), t.deliveredAt!.getTime()] as const);
      // В среднем на одну доставку (Дом, 06.12.2026): «120 мин в пути» на
      // 5 заказов приходилось делить в уме. Связки считаются одной дорогой
      const perOrder = intervals.length
        ? `~${minutes(courierRoadTime(intervals) / intervals.length)} мин на доставку`
        : 'время не отмечено';
      const rates = payBreakdown(payouts.filter((p) => p.courierId === c.id));
      const money = earned === paid ? `оплачено ${tenge(paid)}` : `начислено ${tenge(earned)}, выдано ${tenge(paid)}`;
      const topUp = payouts.filter((p) => p.courierId === c.id && p.type === 'GUARANTEE').reduce((sum, p) => sum + p.amount, 0);
      return `• <b>${esc(shortName(c.fullName))}</b> · ${count} дост.${extraCount ? ` + ${extraCount} довоз.` : ''} · ` +
        `${perOrder} · ${money}${topUp ? ` (из них гарантия ${tenge(topUp)})` : ''}${rates ? ` · ${esc(rates)}` : ''}`;
    });
    // Без «по скольким заказам» (Дом, 18.12.2026): только как прошёл день.
    // Предзаказы не считаем — у них своё время. Где «Доставлен» нажала
    // раздача, а не курьер, момента вручения нет — такие тоже не считаем.
    const timing = (label: string, times: number[], unit: [string, string]) => {
      if (times.length === 0) return '';
      return `\n${label}: в среднем ${minutes(times.reduce((a, b) => a + b, 0) / times.length)} мин, ` +
        `${unit[0]} ${minutes(Math.min(...times))} мин, ${unit[1]} ${minutes(Math.max(...times))} мин`;
    };
    const timedDeliveries = withTiming.filter((t) => t.kind === 'DELIVERY');
    const roadTiming = timing('🚗 В дороге (от «Забрал» до «Доставлен»)',
      timedDeliveries.map((t) => t.deliveredAt!.getTime() - t.pickedUpAt!.getTime()),
      ['самая быстрая', 'самая долгая']);
    // Для всего заказа неважно, кто нажал «Забрал», важен момент вручения
    const handedByCourier = delivered.filter((t) => t.handoffMethod !== 'DISPATCH' && t.deliveredAt);
    const whole = handedByCourier.filter((t) => t.order && !t.order.scheduledAt && t.order.createdAt <= t.deliveredAt!);
    const orderTiming = timing('⏱ Весь заказ (от оформления до вручения)',
      whole.map((t) => t.deliveredAt!.getTime() - t.order!.createdAt.getTime()),
      ['самый быстрый', 'самый долгий']);
    const grade = gradeText(
      whole.map((t) => ({
        number: t.order!.number,
        createdAt: t.order!.createdAt,
        readyAt: t.readyAt,
        pickedUpAt: t.pickedUpAt,
        deliveredAt: t.deliveredAt!,
      })),
      targetMin,
    );
    const earned = payouts.reduce((sum, p) => sum + p.amount, 0);
    const due = payouts.filter((p) => !p.settledAt).reduce((sum, p) => sum + p.amount, 0);
    const paid = settlements.reduce((sum, s) => sum + s.venuePays, 0);
    const offset = settlements.reduce((sum, s) => sum + settlementOffset(s), 0);
    const guaranteed = payouts.filter((p) => p.type === 'GUARANTEE').reduce((sum, p) => sum + p.amount, 0);
    return `📊 <b>Курьеры за день · ${date.split('-').reverse().join('.')}</b>\n` +
      `Курьеров ${couriers.length} · доставок ${delivered.length}` +
      `${extras.length ? ` · довозов ${extras.length}` : ''}${failed ? ` · не вручено ${failed}` : ''}\n` +
      `${rows.join('\n')}\n\n` +
      (earned === paid ? `Курьерам выплачено ${tenge(paid)}` : `Курьерам: начислено ${tenge(earned)}, выдано ${tenge(paid)}`) +
      `${guaranteed ? ` · из них доплата по гарантии ${tenge(guaranteed)}` : ''}` +
      `${due ? ` · осталось выплатить ${tenge(due)}` : ''}${offset ? ` · зачтено ${tenge(offset)}` : ''}` +
      deliverySpendText(earned, delivered.length + extras.length, taxis) +
      `${roadTiming}${orderTiming}${grade}`;
  }

  // ─── Вспомогательное ───────────────────────────────────────────

  /** Убрать кнопки с карточки и дописать итог */
  private async closeCard(
    tenantId: string,
    chatId: string | null,
    messageId: number | null,
    verdict: string,
  ) {
    if (!chatId || !messageId) return;
    await this.telegram.call(tenantId, 'editMessageReplyMarkup', {
      chat_id: chatId,
      message_id: messageId,
      reply_markup: { inline_keyboard: [] },
    });
    await this.telegram.call(tenantId, 'sendMessage', {
      chat_id: chatId,
      topic: 'money',
      parse_mode: 'HTML',
      text: verdict,
      reply_to_message_id: messageId,
      allow_sending_without_reply: true,
    });
  }
}

/** Карточка кассе: заказ картой при получении — проверить на терминале */
export function cardCheckText(courierName: string, number: string, total: number | null) {
  return (
    `💳 <b>${esc(shortName(courierName))}: №${esc(number)} — оплата картой${total != null ? ` ${tenge(total)}` : ''}</b>\n` +
    'Курьер вернулся. Проверьте на терминале, что оплата прошла.'
  );
}
