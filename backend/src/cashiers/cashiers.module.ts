import { Module } from '@nestjs/common';
import { CashierRegistrationService } from './cashier-registration.service';
import { AdminCashiersController } from './cashiers.controller';

/**
 * Кассиры в Telegram (Дом, 28.11.2026): регистрация в боте с одобрением
 * в группе админов и Mini App кассира. Telegram и Prisma глобальные.
 */
@Module({
  controllers: [AdminCashiersController],
  providers: [CashierRegistrationService],
  exports: [CashierRegistrationService],
})
export class CashiersModule {}
