import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { OrderStatus } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { OrdersService } from './orders.service';
import { ShortageService } from './shortage.service';
import { TelegramService } from '../telegram/telegram.service';
import { staleOrderKeyboard } from './order-keyboards';

/** Через сколько принятый заказ закрывается сам (см. DECISIONS §12.8) */
const AUTO_CLOSE_HOURS = 3;

/**
 * Раз в минуту подтягивает статусы активных заказов с планшетов Poster.
 * Смена агрегированного статуса проходит через OrdersService.setStatus,
 * где сохраняется статус, обрабатывается лояльность и отправляется FCM.
 */
/** На сколько заказ «занят» отправкой; упавшую отправку повторим после */
export const DISPATCH_LEASE_MS = 60_000;

@Injectable()
export class StatusPollerService {
  private readonly logger = new Logger(StatusPollerService.name);
  /** Идёт отправка по сроку: следующий круг крона её не дублирует */
  private dispatching = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly orders: OrdersService,
    private readonly shortage: ShortageService,
    private readonly telegram?: TelegramService,
  ) {}

  @Cron('*/1 * * * *')
  async poll() {
    const active = await this.prisma.order.findMany({
      where: {
        OR: [
          {
            status: { in: ['NEW', 'ACCEPTED', 'COOKING', 'READY', 'ON_WAY'] },
            createdAt: { gt: new Date(Date.now() - 24 * 60 * 60 * 1000) },
          },
          // Недавно отменённые опрашиваем тоже, и это не расточительство.
          // Отменить чек через API Poster нельзя, поэтому кассир отклоняет
          // его руками, а узнать, что она это сделала, можно только
          // спросив планшет. Без этого напоминание «отклоните чек» висело
          // бы в консоли и после того, как всё уже сделано, — и его бы
          // перестали читать.
          {
            status: 'CANCELLED',
            cancelledAt: { gt: new Date(Date.now() - 2 * 60 * 60 * 1000) },
            dispatches: {
              some: {
                OR: [{ posterStatus: null }, { posterStatus: { not: 'REJECTED' } }],
              },
            },
          },
        ],
        dispatches: {
          some: { status: 'SENT', posterOrderId: { not: 'dry-run' } },
        },
      },
      select: { id: true, number: true, status: true, tenantId: true },
    });
    // Раньше цикл молчал, пока статус не менялся, и «опрос не видит заказ»
    // выглядело в логах ровно как «Poster ещё не принял». Отличить одно от
    // другого было нечем, поэтому пишем сам факт круга и что ответил Poster
    // по каждой части.
    if (active.length === 0) return;
    this.logger.log(
      `Опрос: активных заказов ${active.length} (${active
        .map((o) => `№${o.number}/${o.status}`)
        .join(', ')})`,
    );
    for (const o of active) {
      try {
        const res = await this.orders.syncStatus(o.id);
        if (res.status !== o.status) {
          this.logger.log(
            `Заказ №${o.number}: ${o.status} → ${res.status}`,
          );
        } else {
          this.logger.log(
            `Заказ №${o.number}: без изменений (${res.parts
              .map((p) => `${p.department}=${p.posterStatus ?? 'нет ответа'}`)
              .join(', ')})`,
          );
        }
        // Отказ второго отдела на планшете — не отмена заказа, а нехватка
        // всех его позиций: клиента нужно спросить, везти ли остальное.
        // Проверка идемпотентна и стоит один запрос, поэтому висит на
        // каждом круге, а не на «статус изменился»: отказ мог приехать и
        // синхронизацией из приложения, между кругами опроса.
        await this.shortage.handleRejectedDepartments(o.id);
        // Касса WDrink нажала «Нет позиции» — тот же вопрос клиенту, что
        // и после пометки кассира (DECISIONS §15)
        if (res.unavailableItemIds?.length) {
          await this.wdrinkShortage(o, res.unavailableItemIds);
        }
      } catch (e) {
        this.logger.warn(`Poll failed for order ${o.id}: ${e}`);
      }
    }
  }

  /**
   * Нехватка с кассы WDrink. К уже отмеченным позициям добавляем новые
   * (пометка заменяет весь список), а если всё уже отмечено — молчим:
   * опрос идёт каждую минуту, и клиент не должен получать вопрос дважды.
   */
  private async wdrinkShortage(
    o: { id: string; number: number; tenantId: string },
    itemIds: string[],
  ) {
    const order = await this.prisma.order.findUnique({
      where: { id: o.id },
      select: { items: { select: { id: true, isUnavailable: true } } },
    });
    const marked = (order?.items ?? []).filter((i) => i.isUnavailable).map((i) => i.id);
    if (itemIds.every((id) => marked.includes(id))) return;
    try {
      await this.shortage.markUnavailable(
        o.tenantId,
        o.id,
        [...new Set([...marked, ...itemIds])],
        new Date(),
        'касса WeDrink',
      );
    } catch (e) {
      // Например, в заказе были только напитки и не осталось ничего:
      // решать с клиентом по телефону. Кассе пишем один раз.
      const claimed = await this.prisma.orderDispatch.updateMany({
        where: { orderId: o.id, posterStatus: 'SHORTAGE', error: null },
        data: { error: `Нет позиции на кассе WeDrink: ${String(e)}` },
      });
      if (claimed.count > 0) {
        await this.telegram?.notifyCashier(
          o.tenantId,
          `❗️ <b>Заказ №${o.number}</b>: на кассе WeDrink нет напитков из заказа, ` +
            'а без них в заказе ничего не остаётся. Свяжитесь с клиентом.', undefined, { topic: 'alerts' },
        );
      }
    }
  }

  /**
   * Отправляет в кассу заказы, у которых истекло окно отмены.
   *
   * Раз в 10 секунд, а не раз в минуту: задержка и так съедает у кухни
   * больше минуты, и добавлять к ней случайные полминуты нельзя — в час
   * пик это заметно.
   *
   * Отмена в окно отмены снимает срок вместе со статусом: отменённый
   * заказ сюда не попадает и на планшеты не уходит вовсе.
   */
  @Cron('*/10 * * * * *')
  async dispatchDue(now = new Date()) {
    // Двойная отправка №1035 (08.12.2026): Poster отвечал дольше 10 с,
    // следующий круг крона взял тот же заказ, пока первый ещё отправлял,
    // и в кассу ушло два чека и две карточки в Telegram.
    if (this.dispatching) return;
    this.dispatching = true;
    try {
      await this.dispatchDueOnce(now);
    } finally {
      this.dispatching = false;
    }
  }

  private async dispatchDueOnce(now: Date) {
    const due = await this.prisma.order.findMany({
      where: {
        dispatchAfter: { lte: now },
        status: { notIn: ['CANCELLED', 'DELIVERED'] },
        // Будущий онлайн-заказ не попадёт на планшет до Processed, даже
        // если срок отправки был выставлен ошибочно или вручную.
        OR: [
          { paymentMethod: { not: 'KASPI_ONLINE' } },
          { paymentStatus: { in: ['PAID', 'PARTIALLY_REFUNDED'] } },
        ],
      },
      select: { id: true, number: true, dispatchAfter: true },
    });
    for (const o of due) {
      // Забираем заказ одной операцией: срок сдвигается вперёд, и второй
      // контейнер или круг его уже не возьмёт. Если отправка упадёт, срок
      // истечёт через минуту и заказ уйдёт снова — как и раньше.
      const claimed = await this.prisma.order.updateMany({
        where: { id: o.id, dispatchAfter: o.dispatchAfter },
        data: { dispatchAfter: new Date(now.getTime() + DISPATCH_LEASE_MS) },
      });
      if (claimed.count === 0) continue;
      try {
        await this.orders.dispatchToPoster(o.id);
        // Снимаем срок только после отправки: если она упала, следующий
        // круг попробует снова, а не забудет заказ навсегда.
        await this.prisma.order.update({
          where: { id: o.id },
          data: { dispatchAfter: null },
        });
        this.logger.log(`Заказ №${o.number} отправлен в кассу: окно отмены истекло`);
      } catch (e) {
        this.logger.error(`Отправка заказа №${o.number} не удалась: ${e}`);
      }
    }
  }

  /**
   * Закрывает заказы, которые давно приняли и о которых больше никто не
   * отчитается.
   *
   * Poster сообщает только приём и отказ, курьерского модуля пока нет, и
   * «доставлен» не ставит никто. Из-за этого заказ оставался активным
   * навсегда: висел карточкой на главном экране и числился активным в
   * истории. Три часа с запасом перекрывают доставку даже в час пик.
   *
   * Отсчёт идёт от `updatedAt` — момента, когда статус стал ACCEPTED.
   * Отдельного `acceptedAt` в модели нет, а принятый заказ до закрытия
   * больше ничем не трогают, так что это то же самое время.
   *
   * Закрываем через `setStatus`, а не прямым апдейтом: там начисляется
   * кэшбэк. Владелец сознательно принял риск начислить его и за заказ,
   * отменённый по телефону, — недоначисление раздражает клиента сильнее.
   * Клиенту при этом ничего не отправляем: через три часа он давно поел,
   * и уведомление «заказ завершён» было бы шумом.
   */
  @Cron('*/5 * * * *')
  async closeStale() {
    const now = new Date();
    const threshold = new Date(now.getTime() - AUTO_CLOSE_HOURS * 60 * 60 * 1000);
    const stale = await this.prisma.order.findMany({
      where: {
        status: { in: ['NEW', 'ACCEPTED', 'COOKING', 'READY', 'ON_WAY'] },
        updatedAt: { lt: threshold },
        // Предзаказ №673: срок без движения отсчитываем также от времени
        // доставки, чтобы заказ не закрылся за ночь до начала готовки.
        OR: [{ scheduledAt: null }, { scheduledAt: { lt: threshold } }],
      },
      select: {
        id: true,
        number: true,
        tenantId: true,
        status: true,
        total: true,
        paymentMethod: true,
        paymentStatus: true,
        createdAt: true,
        scheduledAt: true,
      },
    });
    for (const o of stale) {
      // Оплаченный и так и не принятый — сами не отменяем. №357
      // (27.11.2026): кассир пробила чек вручную и отдала еду, а в системе
      // заказ остался «Новым», и в 2 ночи автомат вернул клиенту 6 610 ₸.
      // Отдали ли еду, знает только касса — спрашиваем её.
      if (o.status === 'NEW' && isPaidOnline(o)) {
        // Спрашиваем раз в 3 часа, но не дольше суток — дальше не шумим
        if (now.getTime() - (o.scheduledAt ?? o.createdAt).getTime() < 24 * 60 * 60 * 1000) {
          await this.askAboutStalePaid(o);
        }
        continue;
      }
      // Принятый заказ доехал — закрываем доставкой, с кэшбэком. А тот,
      // который кухня за три часа так и не приняла, никто не готовил и не
      // вёз: закрывать его доставкой значило бы начислить кэшбэк за еду,
      // которой не было. Такой заказ отменяем — заодно вернутся списанные
      // баллы.
      const delivered = o.status !== 'NEW';
      const next = (delivered ? 'DELIVERED' : 'CANCELLED') as OrderStatus;
      try {
        await this.orders.setStatus(o.id, next, o.tenantId, {
          notify: false,
          cancelledBy: "AUTO",
        });
        this.logger.log(
          `Заказ №${o.number} закрыт автоматически как ${next}: ` +
            `${AUTO_CLOSE_HOURS} ч без движения`,
        );
      } catch (e) {
        this.logger.warn(`Автозакрытие №${o.number} не удалось: ${e}`);
      }
    }
  }

  /**
   * Вопрос кассе по оплаченному непринятому заказу. `updatedAt` сдвигаем
   * на сейчас: следующий вопрос — через те же 3 часа, если не ответили,
   * и после перезапуска сервера не задаём его повторно сразу.
   */
  private async askAboutStalePaid(o: { id: string; number: number; tenantId: string; total: number }) {
    try {
      await this.prisma.order.update({ where: { id: o.id }, data: { updatedAt: new Date() } });
      await this.telegram?.notifyCashier(
        o.tenantId,
        `❓ <b>Заказ №${o.number} оплачен Kaspi (${o.total} ₸), но за ${AUTO_CLOSE_HOURS} ч его так и не приняли</b>\n` +
          'Еду клиенту отдали — закройте как выданный. Не отдавали — отмените, деньги вернутся клиенту.',
        staleOrderKeyboard(o.id), { topic: 'alerts' },
      );
      await this.telegram?.notify(
        o.tenantId,
        `❓ <b>Заказ №${o.number} (${o.total} ₸, Kaspi) не принят ${AUTO_CLOSE_HOURS} ч</b>\n` +
          'Деньги сами не возвращаем — спросили кассиров, отдали ли еду.', 'alerts',
      );
      this.logger.log(`Заказ №${o.number}: оплачен и не принят ${AUTO_CLOSE_HOURS} ч — спросили кассу`);
    } catch (e) {
      this.logger.warn(`Вопрос по №${o.number} не задан: ${e}`);
    }
  }
}

/** Деньги уже у нас: Kaspi оплачен (полностью или с частичным возвратом) */
export function isPaidOnline(o: { paymentMethod: string; paymentStatus: string }) {
  return o.paymentMethod === 'KASPI_ONLINE' && ['PAID', 'PARTIALLY_REFUNDED'].includes(o.paymentStatus);
}
