import { PrismaService } from '../prisma/prisma.service';
import { StaffRole } from '@prisma/client';
import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  Param,
  Patch,
  Post,
  Query,
  StreamableFile,
  UseGuards,
} from '@nestjs/common';
import { IsBoolean, IsIn, IsInt, IsOptional, IsString, Length, Max, Min } from 'class-validator';
import { CourierReportService } from '../couriers/courier-report.service';
import { DeliveryForecastService } from '../couriers/delivery-forecast.service';
import { CourierLiveService } from '../couriers/courier-live.service';
import { HousePointsService } from '../couriers/house-points';
import { CourierRatingService } from '../couriers/courier-rating.service';
import { CourierRouteService } from '../couriers/courier-route.service';
import { CourierRosterService } from '../couriers/courier-roster.service';
import { CourierActivityService } from '../couriers/courier-activity.service';
import { CourierGuaranteeService } from '../couriers/courier-guarantee';
import { CourierScheduleService } from '../couriers/courier-schedule.service';
import { DispatchBoardService } from '../couriers/dispatch-board.service';
import { AdminActor, AdminActorValue, AdminRoles } from './admin-actor';
import { AdminAuditService } from './admin-audit.service';
import { AdminGuard } from './admin.guard';
import { reportRange } from './admin.service';

class CreateDispatchDeviceDto {
  @IsString() @Length(1, 60) name: string;
  @IsOptional() @IsString() @Length(1, 40) venueId?: string;
}

class SetDispatchDeviceActiveDto {
  @IsBoolean() isActive: boolean;
}

/**
 * Планшеты раздачи. Только владелец (по умолчанию AdminGuard закрывает
 * маршруты от кассира): токен планшета — постоянный вход на доску.
 */
@Controller('admin/dispatch-devices')
@UseGuards(AdminGuard)
export class AdminDispatchController {
  constructor(
    private readonly board: DispatchBoardService,
    private readonly audit: AdminAuditService,
  ) {}

  @Get()
  list(@AdminActor() actor: AdminActorValue) {
    return this.board.listDevices(actor.tenantId);
  }

  @Post()
  async create(@AdminActor() actor: AdminActorValue, @Body() dto: CreateDispatchDeviceDto) {
    const device = await this.board.createDevice(actor.tenantId, dto.name, dto.venueId);
    await this.audit.record(actor, {
      action: 'DISPATCH_DEVICE_CREATED',
      entityType: 'DispatchDevice',
      entityId: device.id,
      summary: `Подключён планшет раздачи «${device.name}»`,
    });
    return device;
  }

  @Patch(':id')
  async setActive(
    @AdminActor() actor: AdminActorValue,
    @Param('id') id: string,
    @Body() dto: SetDispatchDeviceActiveDto,
  ) {
    const result = await this.board.setDeviceActive(actor.tenantId, id, dto.isActive);
    await this.audit.record(actor, {
      action: dto.isActive ? 'DISPATCH_DEVICE_ENABLED' : 'DISPATCH_DEVICE_DISABLED',
      entityType: 'DispatchDevice',
      entityId: id,
      summary: dto.isActive ? 'Планшет раздачи включён' : 'Планшет раздачи отключён',
    });
    return result;
  }
}

/** Отчёт по доставкам курьерского модуля: период, дни, часы, курьеры */
@Controller('admin/reports/deliveries')
@UseGuards(AdminGuard)
export class AdminDeliveryReportController {
  constructor(private readonly reports: CourierReportService) {}

  @Get()
  report(
    @AdminActor() actor: AdminActorValue,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    const range = reportRange(from, to);
    return this.reports.report(actor.tenantId, range.from, range.to);
  }
}

/**
 * Прогноз курьеров по часам на неделю (Дом, 28.11.2026) и загрузка
 * истории доставок из Poster, на которой он строится.
 */
@Controller('admin/forecast')
@UseGuards(AdminGuard)
export class AdminForecastController {
  constructor(private readonly forecast: DeliveryForecastService) {}

  /// Прогноз видят и кассиры с логином в админке: им по нему звать курьеров
  @Get()
  @AdminRoles(StaffRole.OWNER, StaffRole.CASHIER)
  get(@AdminActor() actor: AdminActorValue, @Query('days') days?: string) {
    const n = Math.min(14, Math.max(1, Number(days) || 7));
    return this.forecast.forecast(actor.tenantId, n);
  }

  /** История за год из Poster — в фоне, прогресс приходит в GET */
  @Post('backfill')
  backfill(@AdminActor() actor: AdminActorValue) {
    return this.forecast.startBackfill(actor.tenantId);
  }
}

class HandoverDto {
  /** Сколько принято, ₸; null — «Не получил» */
  @IsOptional() @IsInt() @Min(0) @Max(10_000_000) received?: number | null;
}

class AcceptCashDto {
  @IsInt() @Min(1) @Max(10_000_000) amount: number;
}

class DecisionDto {
  @IsBoolean() approve: boolean;
}

class VoidDto {
  @IsString() @Length(3, 200) reason: string;
}

class PauseDto {
  /** Последний день паузы YYYY-MM-DD; пусто — снять паузу */
  @IsOptional() @IsString() @Length(10, 10) until?: string | null;
}

/**
 * «Касса» → «Курьеры» (Дом, 28.11.2026): кто на смене и отработал,
 * наличные и расчёт, новые заявки. Кнопки — те же действия, что в
 * карточках Telegram; кто нажал — имя кассира.
 */
@Controller('admin/couriers')
@UseGuards(AdminGuard)
@AdminRoles(StaffRole.OWNER, StaffRole.CASHIER)
export class AdminCouriersController {
  constructor(
    private readonly roster: CourierRosterService,
    private readonly ratings: CourierRatingService,
    private readonly live: CourierLiveService,
    private readonly housePoints: HousePointsService,
    private readonly activity: CourierActivityService,
    private readonly guarantee: CourierGuaranteeService,
    private readonly prisma: PrismaService,
    private readonly routes: CourierRouteService,
  ) {}

  /** Поездки с крюком, стоянкой или долгим возвратом за N дней (только владелец) */
  @Get('trips')
  @AdminRoles(StaffRole.OWNER)
  trips(@AdminActor() actor: AdminActorValue, @Query('days') days?: string) {
    return this.routes.flagged(actor.tenantId, Math.min(Math.max(Number(days) || 7, 1), 60));
  }

  /** Маршрут поездки по заказу — для карты (только владелец) */
  @Get('trips/:taskId')
  @AdminRoles(StaffRole.OWNER)
  trip(@AdminActor() actor: AdminActorValue, @Param('taskId') taskId: string) {
    return this.routes.trip(actor.tenantId, taskId);
  }

  /** Гарантия за смену: кому включена и ставка (только владелец) */
  @Get('guarantee')
  @AdminRoles(StaffRole.OWNER)
  guaranteeConfig(@AdminActor() actor: AdminActorValue) {
    return this.guarantee.config(actor.tenantId);
  }

  /** Гарантия: выключена / основным / всем, ставка за час */
  @Post('guarantee')
  @HttpCode(200)
  @AdminRoles(StaffRole.OWNER)
  setGuarantee(@AdminActor() actor: AdminActorValue, @Body() dto: { mode?: string; rate?: number; maxMissed?: number }) {
    return this.guarantee.setMode(actor.tenantId, dto ?? {});
  }

  /** Гарантия отдельному курьеру: включить или выключить */
  @Post(':id/guarantee')
  @HttpCode(200)
  @AdminRoles(StaffRole.OWNER)
  setCourierGuarantee(@AdminActor() actor: AdminActorValue, @Param('id') id: string, @Body() dto: { on?: boolean }) {
    return this.guarantee.setCourier(actor.tenantId, id, dto?.on !== false);
  }

  /** Архив удалённых курьеров (только владелец) */
  @Get('archive')
  @AdminRoles(StaffRole.OWNER)
  archive(@AdminActor() actor: AdminActorValue) {
    return this.roster.archive(actor.tenantId);
  }

  /** Вернуть из архива */
  @Post(':id/restore')
  @HttpCode(200)
  @AdminRoles(StaffRole.OWNER)
  restore(@AdminActor() actor: AdminActorValue, @Param('id') id: string) {
    return this.activity.restore(actor.tenantId, id);
  }

  /** Пауза до даты: не звать и не ставить в график */
  @Post(':id/pause')
  @HttpCode(200)
  @AdminRoles(StaffRole.OWNER)
  pause(@AdminActor() actor: AdminActorValue, @Param('id') id: string, @Body() dto: PauseDto) {
    return this.activity.pause(actor.tenantId, id, dto.until ?? null, actor.displayName);
  }

  /** Счёт наличных в минусе — обнулить после проверки */
  @Post(':id/cash/zero')
  @HttpCode(200)
  @AdminRoles(StaffRole.OWNER)
  zeroCash(@AdminActor() actor: AdminActorValue, @Param('id') id: string) {
    return this.roster.zeroNegative(actor.tenantId, id, actor.displayName);
  }

  /** История наличных курьера за 3 недели — разбор минуса */
  @Get(':id/cash/ledger')
  @AdminRoles(StaffRole.OWNER)
  cashLedger(@AdminActor() actor: AdminActorValue, @Param('id') id: string) {
    return this.roster.cashLedger(actor.tenantId, id);
  }

  /** Убрать дубль из счёта наличных */
  @Post('cash/:entryId/void')
  @HttpCode(200)
  @AdminRoles(StaffRole.OWNER)
  voidCash(@AdminActor() actor: AdminActorValue, @Param('entryId') entryId: string, @Body() dto: VoidDto) {
    return this.roster.voidCash(actor.tenantId, entryId, actor.displayName, dto.reason);
  }

  /** Кого бот спросил бы «Вы ещё работаете?» сейчас */
  @Get('activity/candidates')
  @AdminRoles(StaffRole.OWNER)
  async activityCandidates(@AdminActor() actor: AdminActorValue) {
    const list = await this.activity.candidates(actor.tenantId);
    return list.map((c) => ({ id: c.id, name: c.fullName, lastShiftAt: c.lastShiftAt, askedAt: c.activityAskedAt }));
  }

  /** Точки домов по отметкам курьеров: пересчитать сейчас (только владелец) */
  @Post('house-points/rebuild')
  @HttpCode(200)
  @AdminRoles(StaffRole.OWNER)
  rebuildHousePoints(@AdminActor() actor: AdminActorValue) {
    return this.housePoints.rebuildFor(actor.tenantId);
  }

  /** Сколько домов получили точку и где справочник спорит с курьерами */
  @Get('house-points/report')
  @AdminRoles(StaffRole.OWNER)
  housePointsReport(@AdminActor() actor: AdminActorValue) {
    return this.housePoints.reportFor(actor.tenantId);
  }

  /** Трансляция обязательна всем курьерам: включена ли (только владелец) */
  @Get('live-all')
  @AdminRoles(StaffRole.OWNER)
  liveAllConfig(@AdminActor() actor: AdminActorValue) {
    return this.live.liveAllConfig(actor.tenantId);
  }

  /** Трансляция обязательна всем: включить или выключить (только владелец) */
  @Post('live-all')
  @HttpCode(200)
  @AdminRoles(StaffRole.OWNER)
  setLiveAll(@AdminActor() actor: AdminActorValue, @Body() dto: { on?: boolean }) {
    return this.live.setLiveAll(actor.tenantId, dto?.on === true);
  }

  /** Правила курьеров: трансляция, автоотметки, уведомления клиентам (только владелец) */
  @Get('rules')
  @AdminRoles(StaffRole.OWNER)
  rules(@AdminActor() actor: AdminActorValue) {
    return this.live.rules(actor.tenantId);
  }

  @Post('rules')
  @HttpCode(200)
  @AdminRoles(StaffRole.OWNER)
  setRule(@AdminActor() actor: AdminActorValue, @Body() dto: { key?: string; on?: boolean }) {
    return this.live.setRule(actor.tenantId, String(dto?.key ?? ''), dto?.on === true);
  }

  /** Поездки на такси за N дней: когда, заказ, цена, кто отправил (только владелец) */
  @Get('taxi')
  @AdminRoles(StaffRole.OWNER)
  async taxi(@AdminActor() actor: AdminActorValue, @Query('days') days?: string) {
    const n = Math.min(Math.max(Number(days) || 7, 1), 90);
    const trips = await this.prisma.taxiTrip.findMany({
      where: { tenantId: actor.tenantId, createdAt: { gte: new Date(Date.now() - n * 86_400_000) } },
      orderBy: { createdAt: 'desc' },
      take: 300,
      select: {
        id: true,
        price: true,
        sentBy: true,
        createdAt: true,
        pickedUpAt: true,
        deliveredAt: true,
        cancelledAt: true,
        order: { select: { id: true, number: true, total: true } },
      },
    });
    const live = trips.filter((t) => !t.cancelledAt);
    return {
      days: n,
      trips,
      total: live.reduce((a, t) => a + (t.price ?? 0), 0),
      count: live.length,
      withoutPrice: live.filter((t) => t.price == null).length,
    };
  }

  /** Проба трансляции геопозиции: включить курьеру (только владелец) */
  @Post(':id/live-pilot')
  @AdminRoles(StaffRole.OWNER)
  livePilot(@AdminActor() actor: AdminActorValue, @Param('id') id: string, @Body() dto: { on?: boolean }) {
    return this.live.setPilot(actor.tenantId, id, dto?.on !== false);
  }

  /** Точки трансляции курьера с `from` по `to` (ISO) — для разбора пробы */
  @Get(':id/live')
  @AdminRoles(StaffRole.OWNER)
  livePoints(
    @AdminActor() actor: AdminActorValue,
    @Param('id') id: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    const end = to ? new Date(to) : new Date();
    const start = from ? new Date(from) : new Date(end.getTime() - 24 * 60 * 60_000);
    return this.live.points(actor.tenantId, id, start, end);
  }

  /** Рейтинг скорости с числом поездок — для премий (только владелец) */
  @Get('rating')
  @AdminRoles(StaffRole.OWNER)
  rating(@AdminActor() actor: AdminActorValue, @Query('week') week?: string) {
    return this.ratings.rating(actor.tenantId, week === 'last' ? -1 : 0);
  }

  @Get('today')
  today(@AdminActor() actor: AdminActorValue) {
    return this.roster.today(actor.tenantId);
  }

  @Get(':id/photo')
  @Header('Cache-Control', 'private, max-age=3600')
  async photo(@AdminActor() actor: AdminActorValue, @Param('id') id: string) {
    const file = await this.roster.photo(actor.tenantId, id);
    return new StreamableFile(file.data, { type: file.type });
  }

  @Post(':id/decision')
  @HttpCode(200)
  async decision(@AdminActor() actor: AdminActorValue, @Param('id') id: string, @Body() dto: DecisionDto) {
    const done = await this.roster.decide(actor.tenantId, id, dto.approve, actor.displayName);
    if (!done) throw new BadRequestException('Заявку уже обработали');
    return { ok: true };
  }

  /** Принять отклонённую по ошибке заявку — те же права, что и решение по новой */
  @Post(':id/unreject')
  @HttpCode(200)
  async unreject(@AdminActor() actor: AdminActorValue, @Param('id') id: string) {
    const done = await this.roster.unreject(actor.tenantId, id, actor.displayName);
    if (!done) throw new BadRequestException('Заявку уже приняли');
    return { ok: true };
  }

  /** Удалить (отключить) курьера: из списков и вызовов, история остаётся */
  @Post(':id/remove')
  @HttpCode(200)
  @AdminRoles(StaffRole.OWNER)
  remove(@AdminActor() actor: AdminActorValue, @Param('id') id: string) {
    return this.roster.remove(actor.tenantId, id, actor.displayName);
  }

  /** Списать старое: рассчитались вне системы (только владелец) */
  @Post(':id/write-off')
  @HttpCode(200)
  @AdminRoles(StaffRole.OWNER)
  writeOff(@AdminActor() actor: AdminActorValue, @Param('id') id: string) {
    return this.roster.writeOffOld(actor.tenantId, id, actor.displayName);
  }

  /** Кассир сам отмечает «принял наличные» — без карточки «сдаёт» */
  @Post(':id/cash/accept')
  @HttpCode(200)
  async acceptCash(@AdminActor() actor: AdminActorValue, @Param('id') id: string, @Body() dto: AcceptCashDto) {
    const done = await this.roster.acceptCash(actor.tenantId, id, dto.amount, actor.displayName);
    if (!done) throw new BadRequestException('Курьер не найден');
    return { ok: true };
  }

  /** Кассир сверил оплаты картой курьера в «Кассе» */
  @Post(':id/card/accept')
  @HttpCode(200)
  async acceptCard(@AdminActor() actor: AdminActorValue, @Param('id') id: string) {
    const done = await this.roster.acceptCard(actor.tenantId, id, actor.displayName);
    if (!done) throw new BadRequestException('Оплат картой на сверку нет');
    return { ok: true };
  }

  /** «Всё сходится» / «Не сходится» по сдаче оплат картой */
  @Post('card/:eventId/handover')
  @HttpCode(200)
  async cardHandover(@AdminActor() actor: AdminActorValue, @Param('eventId') eventId: string, @Body() dto: DecisionDto) {
    const done = await this.roster.resolveCard(actor.tenantId, eventId, actor.displayName, dto.approve);
    if (!done) throw new BadRequestException('Сдачу уже обработали');
    return { ok: true };
  }

  @Post('cash/:entryId/handover')
  @HttpCode(200)
  async handover(@AdminActor() actor: AdminActorValue, @Param('entryId') entryId: string, @Body() dto: HandoverDto) {
    const done = await this.roster.acceptHandover(actor.tenantId, entryId, actor.displayName, dto.received ?? null);
    if (!done) throw new BadRequestException('Сдачу уже обработали');
    return { ok: true };
  }

  @Post('settlements/:id/confirm')
  @HttpCode(200)
  async confirm(@AdminActor() actor: AdminActorValue, @Param('id') id: string) {
    const done = await this.roster.confirmSettlement(actor.tenantId, id, actor.displayName);
    if (!done) throw new BadRequestException('Расчёт уже закрыт');
    return { ok: true };
  }

  @Post('settlements/:id/dispute')
  @HttpCode(200)
  async dispute(@AdminActor() actor: AdminActorValue, @Param('id') id: string) {
    const done = await this.roster.disputeSettlement(actor.tenantId, id, actor.displayName);
    if (!done) throw new BadRequestException('Расчёт уже закрыт');
    return { ok: true };
  }
}

class ScheduleStatusDto {
  @IsIn(['CONFIRMED', 'RESERVE', 'CANCELLED']) status: 'CONFIRMED' | 'RESERVE' | 'CANCELLED';
}

class CallDto {
  @IsString() @Length(10, 10) date: string;
  @IsInt() @Min(0) @Max(24) startHour: number;
  @IsInt() @Min(0) @Max(24) endHour: number;
  @IsInt() @Min(1) @Max(30) needed: number;
}

class AcceptDto {
  @IsBoolean() accept: boolean;
}

class CoreDto {
  @IsBoolean() isCore: boolean;
  /// { "mon": [12, 18], ... } — нет дня, выходной
  @IsOptional() template?: Record<string, [number, number]>;
}

/**
 * «Касса» → «График» (Дом, 28.11.2026): нужно / записались по часам,
 * в график / в запас, «Подтвердить день», «Вызвать курьеров» и ответы.
 */
@Controller('admin/schedule')
@UseGuards(AdminGuard)
@AdminRoles(StaffRole.OWNER, StaffRole.CASHIER)
export class AdminScheduleController {
  constructor(private readonly schedule: CourierScheduleService) {}

  @Get('week')
  week(@AdminActor() actor: AdminActorValue) {
    return this.schedule.week(actor.tenantId);
  }

  @Post('entries/:id/status')
  @HttpCode(200)
  status(@AdminActor() actor: AdminActorValue, @Param('id') id: string, @Body() dto: ScheduleStatusDto) {
    return this.schedule.setStatus(actor.tenantId, id, dto.status, actor.displayName);
  }

  @Post('days/:date/confirm')
  @HttpCode(200)
  confirmDay(@AdminActor() actor: AdminActorValue, @Param('date') date: string) {
    return this.schedule.confirmDay(actor.tenantId, date, actor.displayName);
  }

  @Post('calls')
  @HttpCode(200)
  call(@AdminActor() actor: AdminActorValue, @Body() dto: CallDto) {
    return this.schedule.call(actor.tenantId, dto.date, dto.startHour, dto.endHour, dto.needed, actor.displayName);
  }

  /** Всем курьерам — «запишитесь в график» с кнопкой «Мой график» */
  @Post('invite')
  @HttpCode(200)
  invite(@AdminActor() actor: AdminActorValue) {
    return this.schedule.inviteSignup(actor.tenantId);
  }

  @Post('calls/:id/close')
  @HttpCode(200)
  closeCall(@AdminActor() actor: AdminActorValue, @Param('id') id: string) {
    return this.schedule.closeCall(actor.tenantId, id);
  }

  /** Основной курьер и его обычная неделя — сама ставится в график */
  @Post('couriers/:id/core')
  @AdminRoles(StaffRole.OWNER)
  @HttpCode(200)
  core(@AdminActor() actor: AdminActorValue, @Param('id') id: string, @Body() dto: CoreDto) {
    return this.schedule.setCore(actor.tenantId, id, dto.isCore, dto.template ?? {});
  }

  @Post('responses/:id/decision')
  @HttpCode(200)
  decide(@AdminActor() actor: AdminActorValue, @Param('id') id: string, @Body() dto: AcceptDto) {
    return this.schedule.decideResponse(actor.tenantId, id, dto.accept, actor.displayName);
  }
}
