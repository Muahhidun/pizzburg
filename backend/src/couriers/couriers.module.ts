import { CourierActivityService } from './courier-activity.service';
import { CourierGuaranteeService } from './courier-guarantee';
import { Module } from '@nestjs/common';
import { NotificationsModule } from '../notifications/notifications.module';
import { PosterModule } from '../poster/poster.module';
import { AssignmentService } from './assignment.service';
import { CourierAppController } from './courier-app.controller';
import { CourierAppService } from './courier-app.service';
import { CourierAlertsService } from './courier-alerts.service';
import { CourierAuthGuard } from './courier-auth.guard';
import { CourierCashService } from './courier-cash.service';
import { CourierPhotoService } from './courier-photo.service';
import { CourierReportService } from './courier-report.service';
import { PosterImportService } from './poster-import.service';
import { CourierRegistrationService } from './courier-registration.service';
import { DispatchBoardService } from './dispatch-board.service';
import { DispatchDeviceGuard } from './dispatch-device.guard';
import { DispatchController } from './dispatch.controller';

import { OrdersModule } from '../orders/orders.module';
import { CustomerNoticesService } from './customer-notices.service';
import { DeliveryForecastService } from './delivery-forecast.service';
import { CourierRosterService } from './courier-roster.service';
import { CourierScheduleService } from './courier-schedule.service';
import { CourierLiveCallService } from './courier-live-call';
import { HousePointsService } from './house-points';
import { CourierLiveService } from './courier-live.service';
import { CourierRatingService } from './courier-rating.service';
import { CourierRouteService } from './courier-route.service';
/**
 * Курьерский модуль (docs/COURIER_SYSTEM_SPEC.md, DECISIONS §14).
 * Telegram и Prisma глобальные, поэтому импортов не нужно.
 */
@Module({
  imports: [PosterModule, NotificationsModule, OrdersModule],
  controllers: [DispatchController, CourierAppController],
  providers: [
    CourierActivityService,
    AssignmentService,
    CourierAppService,
    CourierAlertsService,
    CourierAuthGuard,
    CourierCashService,
    CourierPhotoService,
    CourierReportService,
    CustomerNoticesService,
    DeliveryForecastService,
    CourierRosterService,
    CourierScheduleService,
    CourierLiveCallService,
    HousePointsService,
    CourierRatingService,
    CourierRouteService,
    CourierLiveService,
    PosterImportService,
    CourierRegistrationService,
    DispatchBoardService,
    DispatchDeviceGuard,
    CourierGuaranteeService,
  ],
  exports: [
    CourierActivityService,
    CourierGuaranteeService,
    HousePointsService,
    CourierLiveService,
    CourierRatingService,
    CourierRouteService,
    CourierRegistrationService,
    DispatchBoardService,
    CourierReportService,
    DeliveryForecastService,
    CourierRosterService,
    CourierScheduleService,
  ],
})
export class CouriersModule {}
