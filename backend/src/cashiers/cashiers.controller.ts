import { Controller, Get, HttpCode, NotFoundException, Param, Post, UseGuards } from '@nestjs/common';
import { AdminActor, AdminActorValue } from '../admin/admin-actor';
import { AdminGuard } from '../admin/admin.guard';
import { DeliveryForecastService } from '../couriers/delivery-forecast.service';
import { PrismaService } from '../prisma/prisma.service';
import { TelegramService } from '../telegram/telegram.service';
import { CashierActor, CashierActorValue, CashierAuthGuard } from './cashier-auth.guard';
import { CashierRegistrationService } from './cashier-registration.service';

/** Mini App кассира (Дом, 28.11.2026): пока — прогноз курьеров на сегодня и завтра */
@Controller('cashier')
@UseGuards(CashierAuthGuard)
export class CashierAppController {
  constructor(private readonly forecast: DeliveryForecastService) {}

  @Get('me')
  me(@CashierActor() actor: CashierActorValue) {
    return { name: actor.cashier.fullName };
  }

  @Get('forecast')
  async getForecast(@CashierActor() actor: CashierActorValue) {
    const f = await this.forecast.forecast(actor.tenantId, 2);
    return { today: f.today, history: f.history, days: f.days };
  }
}

/** Кассиры в админке: список, ссылка регистрации, отключение */
@Controller('admin/cashiers')
@UseGuards(AdminGuard)
export class AdminCashiersController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly telegram: TelegramService,
    private readonly registration: CashierRegistrationService,
  ) {}

  @Get()
  async list(@AdminActor() actor: AdminActorValue) {
    const cashiers = await this.prisma.cashier.findMany({
      where: { tenantId: actor.tenantId, status: { not: 'DRAFT' } },
      orderBy: { createdAt: 'desc' },
      select: { id: true, fullName: true, phone: true, status: true, decidedBy: true, decidedAt: true, createdAt: true },
    });
    const link = await this.telegram.cashierLink(actor.tenantId).catch(() => null);
    return { link, cashiers };
  }

  @Post(':id/disable')
  @HttpCode(200)
  async disable(@AdminActor() actor: AdminActorValue, @Param('id') id: string) {
    const done = await this.registration.disable(actor.tenantId, id);
    if (!done) throw new NotFoundException('Кассир не найден');
    return done;
  }
}
