import assert from 'node:assert/strict';
import test from 'node:test';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { DispatchBoardService, shortName } from '../src/couriers/dispatch-board.service';
import { QR_WINDOW_MS, createQrToken, verifyQrToken } from '../src/couriers/dispatch-qr';

const T0 = 1_800_000_000_000;

test('QR действует в своём и следующем окне, потом нет', () => {
  const { token } = createQrToken('venue1', T0);
  assert.equal(verifyQrToken(token, T0), 'venue1');
  assert.equal(verifyQrToken(token, T0 + QR_WINDOW_MS), 'venue1');
  assert.equal(verifyQrToken(token, T0 + 2 * QR_WINDOW_MS + 1), null);
});

test('подделанный или чужой QR не проходит', () => {
  const { token } = createQrToken('venue1', T0);
  const [p, , w, s] = token.split('.');
  assert.equal(verifyQrToken(`${p}.venue2.${w}.${s}`, T0), null);
  assert.equal(verifyQrToken(`${token}x`, T0), null);
  assert.equal(verifyQrToken('https://example.com', T0), null);
  // Код «из будущего» тоже не принимаем
  const future = createQrToken('venue1', T0 + 5 * QR_WINDOW_MS).token;
  assert.equal(verifyQrToken(future, T0), null);
});

test('короткое имя для плитки', () => {
  assert.equal(shortName('Иванов Иван Иванович'), 'Иван И.');
  assert.equal(shortName('Асхат'), 'Асхат');
});

function fixture(task: any) {
  const events: any[] = [];
  const prisma: any = {
    deliveryTask: {
      findFirst: async ({ where }: any) =>
        where.id === task.id && where.venueId === task.venueId ? { ...task } : null,
      updateMany: async ({ where, data }: any) => {
        const statusMatch = typeof where.status === 'object' ? where.status.in.includes(task.status) : !where.status || where.status === task.status;
        if (where.id !== task.id || !statusMatch || (where.kind && where.kind !== task.kind)) return { count: 0 };
        Object.assign(task, data);
        return { count: 1 };
      },
      update: async ({ data }: any) => Object.assign(task, data),
    },
    deliveryTaskEvent: { create: async ({ data }: any) => events.push(data) },
  };
  const device = { id: 'd1', tenantId: 't1', venueId: 'v1', name: 'Раздача' };
  const assigned: string[] = [];
  const assignment: any = {
    assignVenue: async (venueId: string) => {
      assigned.push(venueId);
      return 0;
    },
    unassign: async () => false,
  };
  return { service: new DispatchBoardService(prisma, assignment), device, task, events, assigned };
}

test('«Готов» переводит плитку и пишет событие; повтор не ломает', async () => {
  const f = fixture({ id: 'k1', venueId: 'v1', kind: 'DELIVERY', status: 'NEW', readyAt: null, orderId: 'o1' });
  const notices: string[] = [];
  const { prisma, assignment } = f.service as any;
  const service = new DispatchBoardService(prisma, assignment, null as any,
    undefined, undefined, undefined, undefined, {
      ready: async (id: string) => { notices.push(id); },
    } as any);
  await service.markReady(f.device, 'k1');
  assert.equal(f.task.status, 'READY');
  assert.ok(f.task.readyAt instanceof Date);
  await service.markReady(f.device, 'k1');
  assert.equal(f.events.filter((e) => e.type === 'READY').length, 1);
  assert.deepEqual(notices, ['k1']);
  // «Готов» сразу запускает раздачу заказов курьерам этой точки
  assert.deepEqual(f.assigned, ['v1']);
});

test('«Не готово» — и через минуту, пока курьер не забрал; после «Забрал» нельзя', async () => {
  const f = fixture({ id: 'k1', venueId: 'v1', kind: 'DELIVERY', status: 'NEW', readyAt: null });
  await f.service.markReady(f.device, 'k1');
  await f.service.undoReady(f.device, 'k1');
  assert.equal(f.task.status, 'NEW');
  assert.equal(f.task.readyAt, null);

  const late = fixture({
    id: 'k2', venueId: 'v1', kind: 'DELIVERY', status: 'READY',
    readyAt: new Date(Date.now() - 10 * 60_000),
  });
  await late.service.undoReady(late.device, 'k2');
  assert.equal(late.task.status, 'NEW');

  const gone = fixture({ id: 'k3', venueId: 'v1', kind: 'DELIVERY', status: 'PICKED_UP', readyAt: new Date() });
  await assert.rejects(() => gone.service.undoReady(gone.device, 'k3'), BadRequestException);
});

test('самовывоз «Готов» — клиенту пуш «Готов к выдаче»; «Не готово» — молча назад', async () => {
  const order = { id: 'o1', type: 'PICKUP', status: 'ACCEPTED' };
  const pushes: string[] = [];
  const f = fixture({ id: 'p1', venueId: 'v1', kind: 'PICKUP', status: 'NEW', readyAt: null, orderId: 'o1' });
  const prisma: any = (f.service as any).prisma;
  prisma.order = {
    updateMany: async ({ where, data }: any) => {
      const ok = where.id === order.id && (where.status?.in ? where.status.in.includes(order.status) : where.status === order.status);
      if (ok) Object.assign(order, data);
      return { count: ok ? 1 : 0 };
    },
  };
  const service = new DispatchBoardService(prisma, (f.service as any).assignment, null as any, undefined, undefined, {
    sendOrderStatus: async (_id: string, status: string) => pushes.push(status),
  } as any);
  await service.markReady(f.device, 'p1');
  assert.equal(order.status, 'READY');
  assert.deepEqual(pushes, ['READY']);
  await service.undoReady(f.device, 'p1');
  assert.equal(order.status, 'COOKING');
  assert.deepEqual(pushes, ['READY']);
});

test('самовывоз выдаётся и из «Нового», доставку так закрыть нельзя', async () => {
  const pickup = fixture({ id: 'p1', venueId: 'v1', kind: 'PICKUP', status: 'NEW', readyAt: null });
  await pickup.service.handOver(pickup.device, 'p1');
  assert.equal(pickup.task.status, 'HANDED_OVER');
  assert.ok(pickup.task.readyAt instanceof Date);

  const delivery = fixture({ id: 'k1', venueId: 'v1', kind: 'DELIVERY', status: 'READY', readyAt: new Date() });
  await assert.rejects(() => delivery.service.handOver(delivery.device, 'k1'), BadRequestException);
});

test('планшет другой точки не видит и не трогает чужие заказы', async () => {
  const f = fixture({ id: 'k1', venueId: 'v1', kind: 'DELIVERY', status: 'NEW', readyAt: null });
  const stranger = { ...f.device, venueId: 'v2' };
  await assert.rejects(() => f.service.markReady(stranger, 'k1'), NotFoundException);
  assert.equal(f.task.status, 'NEW');
});

test('«Готов» не по очереди: старый заказ на 15+ мин ещё «Новый» — админам сообщение (Дом, 06.12.2026)', async () => {
  const at = (m: number) => new Date(T0 + m * 60_000);
  const mine = { id: 'k9', venueId: 'v1', kind: 'DELIVERY', status: 'NEW', readyAt: null, order: { number: 902, createdAt: at(30), scheduledAt: null } };
  const older = { id: 'k1', venueId: 'v1', kind: 'DELIVERY', status: 'NEW', order: { number: 880, createdAt: at(8), scheduledAt: null } };
  const near = { id: 'k2', venueId: 'v1', kind: 'DELIVERY', status: 'NEW', order: { number: 899, createdAt: at(25), scheduledAt: null } };
  const events: any[] = [];
  const sent: string[] = [];
  const prisma: any = {
    deliveryTask: {
      findFirst: async () => ({ ...mine }),
      findUnique: async () => mine,
      // Как в базе: в выборку попадают только плитки последних 12 часов
      findMany: async ({ where }: any) => {
        assert.ok(where.createdAt?.gt instanceof Date, 'старые зависшие плитки не берём');
        return [older, near];
      },
      updateMany: async ({ data }: any) => (Object.assign(mine, data), { count: 1 }),
    },
    tenant: { findUnique: async () => ({ settings: {} }) },
    deliveryTaskEvent: {
      create: async ({ data }: any) => events.push(data),
      findFirst: async ({ where }: any) => events.find((e) => e.type === where.type && e.taskId === where.taskId) ?? null,
      findMany: async ({ where }: any) => events.filter((e) => e.type === where.type),
    },
  };
  const telegram: any = { notify: async (_t: string, text: string) => (sent.push(text), { sent: true }) };
  const service = new DispatchBoardService(prisma, { assignVenue: async () => 0 } as any, telegram);
  await service.markReady({ id: 'd1', tenantId: 't1', venueId: 'v1', name: '' } as any, 'k9');
  assert.equal(sent.length, 1);
  assert.match(sent[0], /№902 отмечен «Готов» не по очереди/);
  assert.match(sent[0], /№880 \(раньше на 22 мин\)/);
  assert.doesNotMatch(sent[0], /№899/);
  assert.ok(events.some((e) => e.type === 'READY_OUT_OF_ORDER'));

  // Следующий «Готов» при том же застрявшем №880 — второй раз не пишем
  Object.assign(mine, { id: 'k10', status: 'NEW', readyAt: null });
  await service.markReady({ id: 'd1', tenantId: 't1', venueId: 'v1', name: '' } as any, 'k10');
  assert.equal(events.filter((e) => e.type === 'READY_OUT_OF_ORDER').length, 2, 'в истории обоих заказов отметка есть');
  assert.equal(sent.length, 1);
});

test('«Готов» не по очереди: предзаказы не сравниваем — их готовят ко времени (Дом, 13.12.2026)', async () => {
  const at = (m: number) => new Date(T0 + m * 60_000);
  const sent: string[] = [];
  const run = async (mine: any, others: any[]) => {
    const prisma: any = {
      deliveryTask: {
        findFirst: async () => ({ ...mine }),
        findUnique: async () => mine,
        findMany: async () => others,
        updateMany: async ({ data }: any) => (Object.assign(mine, data), { count: 1 }),
      },
      tenant: { findUnique: async () => ({ settings: {} }) },
      deliveryTaskEvent: { create: async () => undefined, findFirst: async () => null },
    };
    const telegram: any = { notify: async (_t: string, text: string) => (sent.push(text), { sent: true }) };
    const service = new DispatchBoardService(prisma, { assignVenue: async () => 0 } as any, telegram);
    await service.markReady({ id: 'd1', tenantId: 't1', venueId: 'v1', name: '' } as any, mine.id);
  };
  // Утренний предзаказ на вечер ещё «Новый», вечерний заказ готов — молчим
  const preorder = { id: 'p1', venueId: 'v1', kind: 'DELIVERY', status: 'NEW', order: { number: 870, createdAt: at(-480), scheduledAt: at(20) } };
  await run({ id: 'k9', venueId: 'v1', kind: 'DELIVERY', status: 'NEW', readyAt: null, order: { number: 902, createdAt: at(30), scheduledAt: null } }, [preorder]);
  // Предзаказ отмечен готовым, обычные ещё «Новые» — тоже молчим
  await run({ id: 'p2', venueId: 'v1', kind: 'DELIVERY', status: 'NEW', readyAt: null, order: { number: 871, createdAt: at(-300), scheduledAt: at(120) } },
    [{ id: 'k1', venueId: 'v1', kind: 'DELIVERY', status: 'NEW', order: { number: 880, createdAt: at(8), scheduledAt: null } }]);
  assert.equal(sent.length, 0);
});

test('история на планшете: время готов/забрал/отдан и курьер, без адресов (Дом, 06.12.2026)', async () => {
  const at = (m: number) => new Date(T0 + m * 60_000);
  const prisma: any = {
    tenant: { findUnique: async () => ({ settings: {} }) },
    deliveryTask: {
      findMany: async () => [{
        id: 'k1', kind: 'DELIVERY', status: 'DELIVERED', readyAt: at(20), pickedUpAt: at(22), deliveredAt: at(35),
        extraReason: null, external: null, courier: { fullName: 'Силуянов Александр Максимович' },
        order: { number: 540, createdAt: at(0), scheduledAt: null, address: { street: 'Ауэзова', house: '83' } },
      }],
    },
  };
  const service = new DispatchBoardService(prisma, {} as any, {} as any);
  const [row] = await service.history({ id: 'd', tenantId: 't', venueId: 'v', name: '' } as any, at(60));
  assert.equal(row.number, '540');
  assert.equal(row.courier, 'Александр С.');
  assert.equal(row.pickedUpAt, at(22).toISOString());
  assert.ok(!JSON.stringify(row).includes('Ауэзова'));
});
