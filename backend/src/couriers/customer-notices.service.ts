import { Injectable, Logger, Optional } from '@nestjs/common';
import { OrderStatus } from '@prisma/client';
import { NotificationsService } from '../notifications/notifications.service';
import { OrdersService } from '../orders/orders.service';
import { PrismaService } from '../prisma/prisma.service';

/**
 * Статусы доставки для клиента от курьерского модуля (Дом, 28.11.2026).
 *
 * Уведомления доставки: «Принят» (от кассы), «Готов»,
 * «Курьер забрал ваш заказ и едет к вам» и «Курьер приехал». «Доставлен» —
 * тихо: заказ закрывается, кэшбэк начисляется сразу, а клиент и так знает,
 * что получил еду. Раньше заказ на доставку закрывался сам через три часа.
 *
 * Второй в связке получает «едет к вам» только после «Доставлен» по
 * первому: иначе человек ждёт 10 минут, а потом ещё 15.
 *
 * Заказы старого приложения (из Poster, без нашего Order) пропускаем —
 * у нас нет их клиентов. Выключается `settings.couriers.customerNotices = false`.
 */
@Injectable()
export class CustomerNoticesService {
  private readonly logger = new Logger(CustomerNoticesService.name);

  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly orders?: OrdersService,
    @Optional() private readonly notifications?: NotificationsService,
  ) {}

  /** «Готов» на раздаче. Сам экран заказа читает готовность из плитки. */
  async ready(taskId: string) {
    await this.safe(async () => {
      const task = await this.load(taskId);
      if (!task || !this.on(task) || !['READY', 'ASSIGNED'].includes(task.status)) return;
      const order = await this.prisma.order.findUnique({
        where: { id: task.orderId! },
        select: { status: true },
      });
      if (order?.status === 'ACCEPTED' || order?.status === 'COOKING') {
        await this.notifications?.sendOrderStatus(task.orderId!, 'READY');
      }
    }, taskId);
  }

  /** «Забрал»: курьер едет — кроме второго в связке, пока первый в пути */
  async pickedUp(taskIds: string[]) {
    for (const id of taskIds) await this.safe(() => this.onWay(id), id);
  }

  /** «Я на месте»: громко, статус не меняется */
  async arrived(taskId: string) {
    await this.safe(async () => {
      const task = await this.load(taskId);
      if (!task || !this.on(task)) return;
      await this.notifications?.sendOrderEvent(
        task.orderId!,
        (lang) => ({
          title: lang === 'kk' ? 'Курьер келді' : 'Курьер приехал',
          body:
            lang === 'kk'
              ? 'Қазір есігіңізде болады — байланыста болыңыз'
              : 'Скоро будет у вашей двери — будьте на связи',
        }),
        { type: 'order_courier_arrived' },
      );
    }, taskId);
  }

  /**
   * Заказ закрыт курьером или раздачей. «Доставлен» — заказ закрываем
   * тихо. В любом случае следующий в связке теперь едет к своему клиенту.
   */
  async closed(taskId: string) {
    await this.safe(async () => {
      const task = await this.load(taskId);
      if (!task) return;
      if (task.status === 'DELIVERED' && this.on(task)) {
        await this.move(task.orderId!, task.tenantId, 'DELIVERED', false);
      }
      if (!task.batchId) return;
      const next = await this.prisma.deliveryTask.findMany({
        where: { batchId: task.batchId, status: 'PICKED_UP', batchSeq: { gt: task.batchSeq ?? 0 } },
        select: { id: true },
      });
      for (const n of next) await this.onWay(n.id);
    }, taskId);
  }

  /** Везёт не наш курьер (такси): клиенту — то же «курьер едет» */
  async carrierOnWay(orderId: string, tenantId: string) {
    await this.safe(() => this.move(orderId, tenantId, 'ON_WAY', true), orderId);
  }

  /** Такси довезло: заказ закрывается тихо, как после «Доставлен» */
  async carrierDelivered(orderId: string, tenantId: string) {
    await this.safe(() => this.move(orderId, tenantId, 'DELIVERED', false), orderId);
  }

  private async onWay(taskId: string) {
    const task = await this.load(taskId);
    if (!task || task.status !== 'PICKED_UP' || !this.on(task)) return;
    if (task.batchId && (task.batchSeq ?? 0) >= 2) {
      const ahead = await this.prisma.deliveryTask.count({
        where: {
          batchId: task.batchId,
          batchSeq: { lt: task.batchSeq! },
          status: { in: ['ASSIGNED', 'PICKED_UP'] },
        },
      });
      if (ahead > 0) return;
    }
    await this.move(task.orderId!, task.tenantId, 'ON_WAY', true);
  }

  /** Касса ещё не приняла в Poster, а курьер уже везёт — принимаем молча */
  private async move(orderId: string, tenantId: string, next: OrderStatus, notify: boolean) {
    if (!this.orders) return;
    const order = await this.prisma.order.findUnique({ where: { id: orderId }, select: { status: true } });
    if (!order || order.status === 'CANCELLED' || order.status === 'DELIVERED') return;
    if (order.status === next) return;
    if (order.status === 'NEW') await this.orders.setStatus(orderId, 'ACCEPTED', tenantId, { notify: false });
    await this.orders.setStatus(orderId, next, tenantId, { notify });
  }

  private on(task: { orderId: string | null; kind: string; tenant: { settings: unknown } }) {
    const enabled = (task.tenant.settings as any)?.couriers?.customerNotices !== false;
    return enabled && !!task.orderId && task.kind === 'DELIVERY';
  }

  private load(taskId: string) {
    return this.prisma.deliveryTask.findUnique({
      where: { id: taskId },
      select: {
        id: true,
        tenantId: true,
        orderId: true,
        kind: true,
        status: true,
        batchId: true,
        batchSeq: true,
        tenant: { select: { settings: true } },
      },
    });
  }

  private async safe(fn: () => Promise<void>, taskId: string) {
    try {
      await fn();
    } catch (e) {
      // Статус для клиента — побочный канал: курьерская отметка уже
      // сохранена и откатываться из-за него не должна
      this.logger.warn(`Статус клиенту по задаче ${taskId} не обновлён: ${e instanceof Error ? e.message : e}`);
    }
  }
}
