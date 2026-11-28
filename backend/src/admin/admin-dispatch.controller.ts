import { StaffRole } from '@prisma/client';
import { Body, Controller, Get, Param, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { IsBoolean, IsOptional, IsString, Length } from 'class-validator';
import { CourierReportService } from '../couriers/courier-report.service';
import { DeliveryForecastService } from '../couriers/delivery-forecast.service';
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
