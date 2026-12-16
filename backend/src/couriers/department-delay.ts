import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { PrismaService } from '../prisma/prisma.service';
import { esc, TelegramService } from '../telegram/telegram.service';

/**
 * «Похоже, задержка в Sunday» (Дом, 16.12.2026).
 *
 * 15.12 суши-отдел не успевал: общие заказы (PizzBurg + Sunday) стояли
 * не «Готов», хотя наша кухня их уже сделала, и выглядело, будто тормозит
 * кухня. Стоп система сама не ставит — только предупреждает руководство,
 * стоп Дом ставит руками.
 *
 * Признак: несколько заказов с позициями отдела давно не «Готов», а заказы,
 * оформленные после них и без этого отдела, уже готовы. Значит, очередь
 * дошла, и ждут именно этот отдел. Какой заказ из какого отдела, видно по
 * чекам: каждая часть заказа уходит в Poster своего отдела.
 */

export type DeptOrder = {
  number: string;
  orderAt: Date;
  /// Раздача нажала «Готов» (или заказ уже дальше)
  ready: boolean;
  /// Отделы, куда ушли части заказа (имена аккаунтов Poster)
  departments: string[];
};

export type DeptDelay = { department: string; orders: { number: string; ageMin: number }[] };

/** Сколько минут заказ ждёт, чтобы считать его застрявшим */
export const DEPT_DELAY_MIN_AGE = 20;
/** Сколько застрявших заказов — уже закономерность, а не случайность */
export const DEPT_DELAY_MIN_COUNT = 2;
/** Повтор по тому же отделу не чаще */
export const DEPT_DELAY_REPEAT_MIN = 45;

export function departmentDelays(
  orders: DeptOrder[],
  now: Date,
  minAge = DEPT_DELAY_MIN_AGE,
  minCount = DEPT_DELAY_MIN_COUNT,
): DeptDelay[] {
  const departments = [...new Set(orders.flatMap((o) => o.departments))];
  // Отдел один — сравнивать не с чем, задержка там видна и так
  if (departments.length < 2) return [];
  const out: DeptDelay[] = [];
  for (const d of departments) {
    const stuck = orders
      .filter((o) => !o.ready && o.departments.includes(d))
      .filter((o) => (now.getTime() - o.orderAt.getTime()) / 60_000 >= minAge)
      .filter((o) => orders.some((later) => later.orderAt > o.orderAt && later.ready && !later.departments.includes(d)))
      .sort((a, b) => a.orderAt.getTime() - b.orderAt.getTime());
    if (stuck.length >= minCount) {
      out.push({
        department: d,
        orders: stuck.map((o) => ({ number: o.number, ageMin: Math.floor((now.getTime() - o.orderAt.getTime()) / 60_000) })),
      });
    }
  }
  return out;
}

export function deptDelayText(d: DeptDelay): string {
  const list = d.orders.map((o) => `№${o.number} — ${o.ageMin} мин`).join(', ');
  return (
    `🍣 <b>Похоже, задержка в отделе ${esc(d.department)}</b>\n` +
    `Не готовы заказы с позициями ${esc(d.department)} (${d.orders.length}): ${list}. ` +
    'Заказы, оформленные позже и без них, уже готовы.\n' +
    'Если нужно — поставьте позиции отдела на стоп вручную.'
  );
}

export const DEPT_DELAY_EVENT = 'DEPT_DELAY';

@Injectable()
export class DepartmentDelayService {
  private readonly logger = new Logger(DepartmentDelayService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly telegram: TelegramService,
  ) {}

  @Cron('30 */5 * * * *', { waitForCompletion: true })
  async tick() {
    try {
      await this.check();
    } catch (e) {
      this.logger.warn(`Проверка задержки отделов не прошла: ${e instanceof Error ? e.message : e}`);
    }
  }

  async check(now = new Date()) {
    // Окно в 3 часа: старее — уже не очередь, а забытая плитка
    const since = new Date(now.getTime() - 3 * 3_600_000);
    const tasks = await this.prisma.deliveryTask.findMany({
      where: { createdAt: { gte: since }, orderId: { not: null }, status: { notIn: ['CANCELLED', 'FAILED'] } },
      select: {
        tenantId: true,
        status: true,
        readyAt: true,
        order: {
          select: {
            number: true,
            createdAt: true,
            scheduledAt: true,
            dispatches: { where: { status: { not: 'VOID' } }, select: { posterAccount: { select: { name: true } } } },
          },
        },
      },
    });
    const byTenant = new Map<string, DeptOrder[]>();
    for (const t of tasks) {
      const o = t.order;
      // Предзаказ готовят к сроку клиента — в очередь не входит
      if (!o || o.scheduledAt) continue;
      const list = byTenant.get(t.tenantId) ?? [];
      list.push({
        number: String(o.number),
        orderAt: o.createdAt,
        ready: !!t.readyAt || t.status !== 'NEW',
        departments: o.dispatches.map((d) => d.posterAccount.name),
      });
      byTenant.set(t.tenantId, list);
    }
    let sent = 0;
    for (const [tenantId, orders] of byTenant) {
      for (const d of departmentDelays(orders, now)) {
        const told = await this.prisma.deliveryTaskEvent.findMany({
          where: { tenantId, type: DEPT_DELAY_EVENT, at: { gte: new Date(now.getTime() - DEPT_DELAY_REPEAT_MIN * 60_000) } },
          select: { meta: true },
        });
        if (told.some((e) => (e.meta as { department?: string } | null)?.department === d.department)) continue;
        await this.prisma.deliveryTaskEvent.create({
          data: { tenantId, type: DEPT_DELAY_EVENT, actor: 'SYSTEM', meta: { department: d.department, orders: d.orders.map((o) => o.number) } },
        });
        await this.telegram.notify(tenantId, deptDelayText(d), 'alerts');
        sent++;
      }
    }
    return sent;
  }
}
