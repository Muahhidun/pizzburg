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
  IsIn,
  IsNumber,
  IsOptional,
  IsString,
  Length,
  Max,
  Min,
} from 'class-validator';
import { CourierActor, CourierActorValue, CourierAuthGuard } from './courier-auth.guard';
import { CourierAppService } from './courier-app.service';

class QrDto {
  @IsString() @Length(10, 200) qr: string;
}

class PickedUpDto extends QrDto {
  /** Позиции, которые курьер отметил галочками */
  @IsOptional() @IsArray() @ArrayMaxSize(200) @IsString({ each: true }) items?: string[];
}

class DeliveredDto {
  @IsOptional() @IsNumber() @Min(-90) @Max(90) lat?: number;
  @IsOptional() @IsNumber() @Min(-180) @Max(180) lng?: number;
}

class PaidOtherwiseDto {
  @IsIn(['CARD', 'KASPI']) paidBy: 'CARD' | 'KASPI';
}

class FailedDto {
  @IsString() @Length(2, 300) reason: string;
}

/** API Mini App курьера. Вход — подписанные Telegram данные запуска */
@UseGuards(CourierAuthGuard)
@Controller('courier')
export class CourierAppController {
  constructor(private readonly app: CourierAppService) {}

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
    return this.app.delivered(actor, id, dto.lat, dto.lng);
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

  @Post('shift/end')
  @HttpCode(200)
  endShift(@CourierActor() actor: CourierActorValue) {
    return this.app.endShift(actor);
  }
}
