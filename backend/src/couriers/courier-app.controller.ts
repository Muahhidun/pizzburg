import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  Param,
  Post,
  StreamableFile,
  UseGuards,
} from '@nestjs/common';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  Length,
  Matches,
  Max,
  Min,
} from 'class-validator';
import { CourierActor, CourierActorValue, CourierAuthGuard } from './courier-auth.guard';
import { CourierAppService } from './courier-app.service';
import { CourierScheduleService } from './courier-schedule.service';
import { CourierRatingService } from './courier-rating.service';
import { CourierActivityService } from './courier-activity.service';

class QrDto {
  @IsString() @Length(10, 200) qr: string;
}

class PickedUpDto extends QrDto {
  /** Позиции, которые курьер отметил галочками */
  @IsOptional() @IsArray() @ArrayMaxSize(200) @IsString({ each: true }) items?: string[];
}

class ScheduleDayDto {
  @IsString() @Matches(/^\d{4}-\d{2}-\d{2}$/) date: string;
}

class ScheduleDto extends ScheduleDayDto {
  @IsInt() @Min(0) @Max(24) startHour: number;
  @IsInt() @Min(0) @Max(24) endHour: number;
}

class CallResponseDto {
  @IsBoolean() can: boolean;
  @IsOptional() @IsInt() @Min(0) @Max(24) startHour?: number;
  @IsOptional() @IsInt() @Min(0) @Max(24) endHour?: number;
}

class DeliveredDto {
  @IsOptional() @IsNumber() @Min(-90) @Max(90) lat?: number;
  @IsOptional() @IsNumber() @Min(-180) @Max(180) lng?: number;
  /** «Не получается отметить»: закрыть без проверки места, админам — уведомление */
  @IsOptional() @IsBoolean() unverified?: boolean;
}

class PaidOtherwiseDto {
  @IsIn(['CARD', 'KASPI']) paidBy: 'CARD' | 'KASPI';
}

class AwayDto {
  /** На сколько дней пауза; пусто — снять паузу */
  @IsOptional() @IsInt() @Min(1) @Max(90) days?: number | null;
}

class NewsSeenDto {
  @IsString() @Length(1, 40) id: string;
}

class FailedDto {
  @IsString() @Length(2, 300) reason: string;
}

/** API Mini App курьера. Вход — подписанные Telegram данные запуска */
@UseGuards(CourierAuthGuard)
@Controller('courier')
export class CourierAppController {
  constructor(
    private readonly app: CourierAppService,
    private readonly schedules: CourierScheduleService,
    private readonly ratings: CourierRatingService,
    private readonly activity: CourierActivityService,
  ) {}

  /** Пауза: «не могу выходить N дней» — сам, без кассира (Дом, 13.12.2026) */
  @Post('away')
  @HttpCode(200)
  away(@CourierActor() actor: CourierActorValue, @Body() dto: AwayDto) {
    return this.activity.selfPause(actor.tenantId, actor.courier, dto.days ?? null);
  }

  /** «Что нового» прочитано */
  @Post('news-seen')
  @HttpCode(200)
  newsSeen(@CourierActor() actor: CourierActorValue, @Body() dto: NewsSeenDto) {
    return this.activity.newsSeen(actor.courier.id, dto.id);
  }

  /** Рейтинг скорости: эта неделя и итог прошлой (Дом, 06.12.2026) */
  @Get('rating')
  rating(@CourierActor() actor: CourierActorValue) {
    return this.ratings.forCourier(actor);
  }

  /** Инструкция по трансляции — в чат с ботом, перед тем как Mini App закроется */
  @Post('live-howto')
  @HttpCode(200)
  liveHowto(@CourierActor() actor: CourierActorValue) {
    return this.app.liveHowto(actor);
  }

  @Get('me')
  me(@CourierActor() actor: CourierActorValue) {
    return this.app.me(actor);
  }

  /** Селфи коллеги на смене — для очереди с лицами */
  @Get('photo/:courierId')
  @Header('Cache-Control', 'private, max-age=3600')
  async photo(@CourierActor() actor: CourierActorValue, @Param('courierId') courierId: string) {
    const file = await this.app.photo(actor, courierId);
    return new StreamableFile(file.data, { type: file.type });
  }

  @Post('check-in')
  @HttpCode(200)
  checkIn(@CourierActor() actor: CourierActorValue, @Body() dto: QrDto) {
    return this.app.checkIn(actor, dto.qr);
  }

  @Post('tasks/:id/picked-up')
  @HttpCode(200)
  pickedUp(
    @CourierActor() actor: CourierActorValue,
    @Param('id') id: string,
    @Body() dto: PickedUpDto,
  ) {
    return this.app.pickedUp(actor, id, dto.qr, dto.items ?? []);
  }

  /** «Забрал без скана» — засчитывается с пометкой */
  @Post('tasks/:id/picked-up-manual')
  @HttpCode(200)
  pickedUpManual(@CourierActor() actor: CourierActorValue, @Param('id') id: string) {
    return this.app.pickedUp(actor, id, null);
  }

  @Post('tasks/:id/delivered')
  @HttpCode(200)
  delivered(
    @CourierActor() actor: CourierActorValue,
    @Param('id') id: string,
    @Body() dto: DeliveredDto,
  ) {
    return this.app.delivered(actor, id, dto.lat, dto.lng, dto.unverified === true);
  }

  /** «Я на месте»: геолокация сверяется с адресом клиента */
  @Post('tasks/:id/arrived')
  @HttpCode(200)
  arrived(
    @CourierActor() actor: CourierActorValue,
    @Param('id') id: string,
    @Body() dto: DeliveredDto,
  ) {
    return this.app.arrived(actor, id, dto.lat, dto.lng);
  }

  @Post('tasks/:id/failed')
  @HttpCode(200)
  failed(@CourierActor() actor: CourierActorValue, @Param('id') id: string, @Body() dto: FailedDto) {
    return this.app.failed(actor, id, dto.reason);
  }

  /** «Ещё везу» в ответ на «вы уже долго в пути» */
  @Post('tasks/:id/still-on-way')
  @HttpCode(200)
  stillOnWay(@CourierActor() actor: CourierActorValue, @Param('id') id: string) {
    return this.app.stillOnWay(actor, id);
  }

  /** «Ещё жду» в ответ на «вы всё ещё ждёте клиента?» */
  @Post('tasks/:id/still-waiting')
  @HttpCode(200)
  stillWaiting(@CourierActor() actor: CourierActorValue, @Param('id') id: string) {
    return this.app.stillWaiting(actor, id);
  }

  /** Номер клиента — сообщением от бота: там он нажимается всегда */
  @Post('tasks/:id/phone')
  @HttpCode(200)
  phone(@CourierActor() actor: CourierActorValue, @Param('id') id: string) {
    return this.app.sendPhone(actor, id);
  }

  @Post('pause')
  @HttpCode(200)
  pause(@CourierActor() actor: CourierActorValue) {
    return this.app.pause(actor);
  }

  @Post('resume')
  @HttpCode(200)
  resume(@CourierActor() actor: CourierActorValue) {
    return this.app.resume(actor);
  }

  /** «Сдаю кассиру»: карточка с кнопками в чат кассы */
  @Post('cash/hand-in')
  @HttpCode(200)
  handIn(@CourierActor() actor: CourierActorValue) {
    return this.app.handIn(actor);
  }

  /** «Сдаю чеки картой»: кассир сверяет с терминалом */
  @Post('cash/card-hand-in')
  @HttpCode(200)
  handInCard(@CourierActor() actor: CourierActorValue) {
    return this.app.handInCard(actor);
  }

  /** «Клиент оплатил иначе» (картой, Kaspi): подтверждает кассир */
  @Post('tasks/:id/paid-otherwise')
  @HttpCode(200)
  paidOtherwise(
    @CourierActor() actor: CourierActorValue,
    @Param('id') id: string,
    @Body() dto: PaidOtherwiseDto,
  ) {
    return this.app.paidOtherwise(actor, id, dto.paidBy);
  }

  // ─── График (Дом, 28.11.2026) ─────────────────────────────────

  /** Свои записи на неделю и открытые вызовы — чужих не видно */
  @Get('schedule')
  schedule(@CourierActor() actor: CourierActorValue) {
    return this.schedules.myWeek(actor);
  }

  @Post('schedule')
  @HttpCode(200)
  setSchedule(@CourierActor() actor: CourierActorValue, @Body() dto: ScheduleDto) {
    return this.schedules.setMine(actor, dto.date, dto.startHour, dto.endHour);
  }

  /** Основной: отмеченные дни — админам на подтверждение (Дом, 11.12.2026) */
  @Post('schedule/submit')
  @HttpCode(200)
  submitSchedule(@CourierActor() actor: CourierActorValue) {
    return this.schedules.submitCore(actor);
  }

  @Post('schedule/cancel')
  @HttpCode(200)
  cancelSchedule(@CourierActor() actor: CourierActorValue, @Body() dto: ScheduleDayDto) {
    return this.schedules.cancelMine(actor, dto.date);
  }

  /** Ответ на «Нужен курьер» из приложения (часть часов) */
  @Post('calls/:id/respond')
  @HttpCode(200)
  async respond(@CourierActor() actor: CourierActorValue, @Param('id') id: string, @Body() dto: CallResponseDto) {
    await this.schedules.respond(actor.tenantId, actor.courier.id, id, dto.can, dto.startHour, dto.endHour);
    return this.schedules.myWeek(actor);
  }

  @Post('shift/end')
  @HttpCode(200)
  endShift(@CourierActor() actor: CourierActorValue) {
    return this.app.endShift(actor);
  }
}
