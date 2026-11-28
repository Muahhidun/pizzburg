import { Module } from '@nestjs/common';
import { CouriersModule } from '../couriers/couriers.module';
import { CashierAuthGuard } from './cashier-auth.guard';
import { CashierRegistrationService } from './cashier-registration.service';
import { AdminCashiersController, CashierAppController } from './cashiers.controller';

/**
 * Кассиры в Telegram (Дом, 28.11.2026): регистрация в боте с одобрением
 * в группе админов и Mini App кассира. Telegram и Prisma глобальные.
 */
@Module({
  imports: [CouriersModule],
  controllers: [CashierAppController, AdminCashiersController],
  providers: [CashierRegistrationService, CashierAuthGuard],
  exports: [CashierRegistrationService],
})
export class CashiersModule {}
