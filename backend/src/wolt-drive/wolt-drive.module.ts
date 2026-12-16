import { Module } from '@nestjs/common';
import { OrdersModule } from '../orders/orders.module';
import { WoltDriveProvider } from './wolt-drive.provider';
import { WoltDriveService } from './wolt-drive.service';
import { WoltDriveController } from './wolt-drive.controller';

@Module({
  // Статусы заказа для клиента по событиям Wolt (забрал, доставил)
  imports: [OrdersModule],
  controllers: [WoltDriveController],
  providers: [WoltDriveProvider, WoltDriveService],
  exports: [WoltDriveService],
})
export class WoltDriveModule {}
