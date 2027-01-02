import {
  Body,
  BadRequestException,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Put,
  Post,
  Query,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { AdminGuard } from './admin.guard';
import { AdminService } from './admin.service';
import { MessagesService } from '../messages/messages.service';
import { RushService } from '../availability/rush.service';
import { UpsellService } from '../upsell/upsell.service';
import { OrderingService } from '../availability/ordering.service';
import { StaffRole } from '@prisma/client';
import { AdminActor, AdminActorValue, AdminRoles } from './admin-actor';
import { AdminAuditService } from './admin-audit.service';
import { WoltDriveService } from '../wolt-drive/wolt-drive.service';
import {
  CancelWoltDriveDto,
  RegisterWoltDriveWebhookDto,
  UpdateWoltDriveSettingsDto,
  WoltDriveQuoteDto,
} from '../wolt-drive/wolt-drive.dto';
import { TemporaryOrderingDto } from './admin-auth.dto';
import {
  PosterAccountDto,
  PromotionDto,
  ReorderDto,
  UpdateCategoryDto,
  UpdateProductDto,
  CreateAddressDto,
  CreateMessageDto,
  UpdateMessageDto,
  UpdateAddressDto,
  SetAddressPointDto,
  UpdateCancellationDto,
  UpdateMessagesDto,
  UpdateAppUpdateDto,
  UpdateRushDto,
  AddUpsellDto,
  LifetimeImportDto,
  UpdateLoyaltyLevelsDto,
  UpdateOrderingDto,
  UpdatePaymentsDto,
  UpdatePreorderDto,
  UpdateScheduleDto,
  UpdateDeliveryZonesDto,
  UpdateSettingsDto,
  UpdateOrderStatusDto,
  MarkShortageDto,
  StopItemDto,
  ReleaseStopDto,
  TelegramSettingsDto,
  AdjustLoyaltyDto,
  PublishLegalDto,
  CancelReasonDto,
  CancelOrderByAdminDto,
  RefundPaymentDto,
  UpdateCancelReasonDto,
} from './admin.dto';

@Controller('admin')
@UseGuards(AdminGuard)
export class AdminController {
  constructor(
    private readonly admin: AdminService,
    private readonly messages: MessagesService,
    private readonly rush: RushService,
    private readonly upsell: UpsellService,
    private readonly ordering: OrderingService,
    private readonly audit: AdminAuditService,
    private readonly woltDrive: WoltDriveService,
  ) {}

  @Get('storefront')
  @AdminRoles(StaffRole.OWNER, StaffRole.CASHIER)
  storefront(@Query('tenant') tenant?: string) {
    return this.admin.storefront(tenant);
  }

  @Patch('categories/:id')
  updateCategory(@Param('id') id: string, @Body() dto: UpdateCategoryDto) {
    return this.admin.updateCategory(id, dto);
  }

  @Post('categories/reorder')
  reorderCategories(@Body() dto: ReorderDto) {
    return this.admin.reorderCategories(dto.ids);
  }

  @Patch('products/:id')
  updateProduct(@Param('id') id: string, @Body() dto: UpdateProductDto) {
    return this.admin.updateProduct(id, dto);
  }

  @Post('products/:id/photo')
  @UseInterceptors(
    FileInterceptor('file', {
      limits: { fileSize: 10 * 1024 * 1024, files: 1 },
    }),
  )
  uploadProductPhoto(
    @Param('id') id: string,
    @UploadedFile() file?: Express.Multer.File,
  ) {
    if (!file) throw new BadRequestException('Выберите файл изображения');
    return this.admin.uploadProductPhoto(id, file);
  }

  @Post('products/reorder')
  reorderProducts(@Body() dto: ReorderDto) {
    return this.admin.reorderProducts(dto.ids);
  }

  @Get('dashboard')
  dashboard(@Query('date') date?: string) {
    return this.admin.dashboard(date);
  }

  @Get('customers')
  customers(
    @Query('search') search?: string,
    @Query('page') page?: string,
  ) {
    return this.admin.customers({ search, page: page ? Number(page) : 1 });
  }

  @Get('customers/:id')
  customerDetails(@Param('id') id: string) {
    return this.admin.customerDetails(id);
  }

  @Post('customers/:id/loyalty-adjust')
  adjustCustomerPoints(
    @Param('id') id: string,
    @Body() dto: AdjustLoyaltyDto,
  ) {
    return this.admin.adjustCustomerPoints(id, dto.amount, dto.comment);
  }

  @Get('orders')
  orders(
    @Query('date') date?: string,
    @Query('status') status?: string,
    @Query('number') number?: string,
  ) {
    const n = Number(number);
    return this.admin.orders({
      date,
      status,
      number: Number.isInteger(n) && n > 0 ? n : undefined,
    });
  }

  /**
   * Консоль кассира: заказы, по которым ещё есть что решать.
   *
   * Отдельно от ленты за день: кассир заходит сюда только когда чего-то
   * нет, и ей нужен короткий список живых заказов с составом, а не отчёт.
   */
  @Get('orders/queue')
  @AdminRoles(StaffRole.OWNER, StaffRole.CASHIER)
  orderQueue() {
    return this.admin.orderQueue();
  }

  /** «Этой позиции нет»: пустой список снимает пометку (DECISIONS §12.9) */
  @Post('orders/:id/shortage')
  @AdminRoles(StaffRole.OWNER, StaffRole.CASHIER)
  async markShortage(
    @AdminActor() actor: AdminActorValue,
    @Param('id') id: string,
    @Body() dto: MarkShortageDto,
  ) {
    const result = await this.admin.markShortage(id, dto.itemIds, actor.displayName);
    await this.audit.record(actor, {
      action: dto.itemIds.length ? 'ORDER_SHORTAGE_MARKED' : 'ORDER_SHORTAGE_CLEARED',
      entityType: 'Order', entityId: id,
      summary: dto.itemIds.length
        ? `Отмечено отсутствующих позиций: ${dto.itemIds.length}`
        : 'Пометка о нехватке снята',
      metadata: { itemIds: dto.itemIds },
    });
    return result;
  }

  @Patch('orders/:id/status')
  @AdminRoles(StaffRole.OWNER, StaffRole.CASHIER)
  async updateOrderStatus(
    @AdminActor() actor: AdminActorValue,
    @Param('id') id: string,
    @Body() dto: UpdateOrderStatusDto,
  ) {
    const result = await this.admin.updateOrderStatus(id, dto.status);
    await this.audit.record(actor, {
      action: 'ORDER_STATUS_CHANGED', entityType: 'Order', entityId: id,
      summary: `Статус заказа: ${dto.status}`,
    });
    return result;
  }

  /** Отмена оператором: причина обязательна, иначе отчёт неполон */
  @Patch('orders/:id/cancel')
  @AdminRoles(StaffRole.OWNER, StaffRole.CASHIER)
  async cancelOrder(
    @AdminActor() actor: AdminActorValue,
    @Param('id') id: string,
    @Body() dto: CancelOrderByAdminDto,
  ) {
    const result = await this.admin.cancelOrder(
      id,
      dto.reasonId,
      dto.comment,
      dto.refundMode,
      dto.refundAmount,
      actor.displayName,
    );
    await this.audit.record(actor, {
      action: 'ORDER_CANCELLED', entityType: 'Order', entityId: id,
      summary: `Заказ отменён${dto.comment ? `: ${dto.comment}` : ''}`,
      metadata: {
        reasonId: dto.reasonId,
        refundMode: dto.refundMode ?? 'FULL',
        refundAmount: dto.refundAmount,
      },
      notifyOwner: true,
    });
    return result;
  }

  /** Хронология заказа (Дом, 06.12.2026) */
  @Get('orders/:id/timeline')
  @AdminRoles(StaffRole.OWNER, StaffRole.CASHIER)
  orderTimeline(@Param('id') id: string) {
    return this.admin.orderTimeline(id);
  }

  /** Техническая карточка оплаты и всех попыток возврата. */
  @Get('orders/:id/payment')
  orderPayment(@Param('id') id: string) {
    return this.admin.orderPayment(id);
  }

  // ─── Wolt Drive: резервный курьер ──────────────────────────────

  @Get('orders/:id/wolt-drive')
  @AdminRoles(StaffRole.OWNER, StaffRole.CASHIER)
  woltDriveState(
    @AdminActor() actor: AdminActorValue,
    @Param('id') id: string,
  ) {
    return this.woltDrive.state(actor.tenantId, id);
  }

  /** Расчёт не вызывает курьера: он только сохраняет binding promise. */
  @Post('orders/:id/wolt-drive/quote')
  @AdminRoles(StaffRole.OWNER, StaffRole.CASHIER)
  woltDriveQuote(
    @AdminActor() actor: AdminActorValue,
    @Param('id') id: string,
    @Body() dto: WoltDriveQuoteDto,
  ) {
    return this.woltDrive.quote(
      actor.tenantId,
      id,
      dto.preparationTimeMinutes,
      dto.bagCount,
    );
  }

  /** Отдельное подтверждение защищает от случайного платного вызова. */
  @Post('orders/:id/wolt-drive/dispatch')
  @AdminRoles(StaffRole.OWNER, StaffRole.CASHIER)
  async woltDriveDispatch(
    @AdminActor() actor: AdminActorValue,
    @Param('id') id: string,
  ) {
    const result = await this.woltDrive.dispatch(actor.tenantId, id, actor.displayName);
    await this.audit.record(actor, {
      action: 'WOLT_DRIVE_DISPATCHED',
      entityType: 'Order',
      entityId: id,
      summary: 'Вызван резервный курьер Wolt Drive',
    });
    return result;
  }

  @Patch('orders/:id/wolt-drive/cancel')
  @AdminRoles(StaffRole.OWNER, StaffRole.CASHIER)
  async woltDriveCancel(
    @AdminActor() actor: AdminActorValue,
    @Param('id') id: string,
    @Body() dto: CancelWoltDriveDto,
  ) {
    const result = await this.woltDrive.cancel(actor.tenantId, id, dto.reason);
    await this.audit.record(actor, {
      action: 'WOLT_DRIVE_CANCELLED',
      entityType: 'Order',
      entityId: id,
      summary: `Вызов Wolt Drive отменён: ${dto.reason}`,
      notifyOwner: true,
    });
    return result;
  }

  /** Полный возврат по умолчанию; amount задаёт частичный. */
  @Post('orders/:id/refund')
  refundPayment(@Param('id') id: string, @Body() dto: RefundPaymentDto) {
    return this.admin.refundPayment(id, dto);
  }

  /** Ручной повтор после того, как автоматические попытки исчерпаны. */
  @Post('refunds/:id/retry')
  retryRefund(@Param('id') id: string) {
    return this.admin.retryRefund(id);
  }

  // ─── Стоп-листы со сроком (DECISIONS §12.3) ──────────────────

  /** Что сейчас на стопе + доступные сроки */
  @Get('stoplist')
  @AdminRoles(StaffRole.OWNER, StaffRole.CASHIER)
  stopList() {
    return this.admin.stopList();
  }

  /** Поставить позицию или категорию на стоп. Срок обязателен */
  @Post('stoplist')
  @AdminRoles(StaffRole.OWNER, StaffRole.CASHIER)
  async stopItem(@AdminActor() actor: AdminActorValue, @Body() dto: StopItemDto) {
    const result = await this.admin.stopItem(dto, actor.displayName);
    await this.audit.record(actor, {
      action: 'STOP_SET',
      entityType: dto.productId ? 'Product' : 'AppCategory',
      entityId: dto.productId ?? dto.appCategoryId,
      summary: `Стоп-лист: ${result.name}`,
      metadata: { preset: dto.preset, reason: dto.reason ?? '' },
    });
    return result;
  }

  /** Досрочно вернуть в продажу */
  @Post('stoplist/release')
  @AdminRoles(StaffRole.OWNER, StaffRole.CASHIER)
  async releaseStop(@AdminActor() actor: AdminActorValue, @Body() dto: ReleaseStopDto) {
    const result = await this.admin.releaseStop(dto);
    await this.audit.record(actor, {
      action: 'STOP_RELEASED',
      entityType: dto.productId ? 'Product' : 'AppCategory',
      entityId: dto.productId ?? dto.appCategoryId,
      summary: 'Позиция досрочно вернута в продажу',
      notifyOwner: true,
    });
    return result;
  }

  /** Ручной синк меню с Poster — не ждать четверть часа */
  @Post('poster-sync')
  syncPoster() {
    return this.admin.syncPoster();
  }

  // ─── Телеграм-канал руководства (DECISIONS §12.7) ────────────

  @Get('settings/telegram')
  telegramSettings() {
    return this.admin.telegramSettings();
  }

  @Patch('settings/telegram')
  updateTelegram(@Body() dto: TelegramSettingsDto) {
    return this.admin.updateTelegram(dto);
  }

  /** Определить чат по последнему сообщению боту */
  @Post('settings/telegram/detect-chat')
  telegramDetectChat() {
    return this.admin.telegramDetectChat();
  }

  /** Темы в группах (Дом, 13.12.2026): создать недостающие */
  @Post('settings/telegram/topics')
  telegramTopics(@Query('force') force?: string) {
    return this.admin.telegramTopics(force === '1');
  }

  @Post('settings/telegram/test')
  telegramTest(@Query('target') target?: string) {
    return this.admin.telegramTest(target === 'cashier' ? 'CASHIER' : 'OWNER');
  }

  @Get('settings/telegram/courier-link')
  telegramCourierLink() {
    return this.admin.telegramCourierLink();
  }

  @Get('promotions')
  promotions() {
    return this.admin.promotions();
  }

  @Post('promotions')
  createPromotion(@Body() dto: PromotionDto) {
    return this.admin.createPromotion(dto);
  }

  @Patch('promotions/:id')
  updatePromotion(@Param('id') id: string, @Body() dto: Partial<PromotionDto>) {
    return this.admin.updatePromotion(id, dto);
  }

  @Get('settings')
  settings() {
    return this.admin.settings();
  }

  @Patch('settings')
  updateSettings(@Body() dto: UpdateSettingsDto) {
    return this.admin.updateSettings(dto);
  }

  /** Аварийный режим приёма заказов */
  /** Зоны доставки с особой ценой; `houses` — сколько домов на каждой улице */
  @Get('settings/delivery-zones')
  deliveryZones() {
    return this.admin.deliveryZones();
  }

  /** Сколько заказов было в каждой зоне и в городе за последние дни */
  @Get('settings/delivery-zones/stats')
  deliveryZoneStats() {
    return this.admin.deliveryZoneStats();
  }

  @Put('settings/delivery-zones')
  updateDeliveryZones(@Body() dto: UpdateDeliveryZonesDto) {
    return this.admin.updateDeliveryZones(dto);
  }

  @Patch('settings/ordering')
  updateOrdering(@Body() dto: UpdateOrderingDto) {
    return this.admin.updateOrdering(dto);
  }

  /** Профили расписания (обычное, Рамадан, конец года) */
  @Patch('settings/schedule')
  updateSchedule(@Body() dto: UpdateScheduleDto) {
    return this.admin.updateSchedule(dto);
  }

  @Patch('settings/preorder')
  updatePreorder(@Body() dto: UpdatePreorderDto) {
    return this.admin.updatePreorder(dto);
  }

  @Patch('settings/payments')
  updatePayments(@Body() dto: UpdatePaymentsDto) {
    return this.admin.updatePayments(dto);
  }

  @Get('settings/wolt-drive')
  woltDriveSettings(@AdminActor() actor: AdminActorValue) {
    return this.woltDrive.publicSettings(actor.tenantId);
  }

  @Patch('settings/wolt-drive')
  async updateWoltDriveSettings(
    @AdminActor() actor: AdminActorValue,
    @Body() dto: UpdateWoltDriveSettingsDto,
  ) {
    const result = await this.woltDrive.updateSettings(actor.tenantId, dto);
    await this.audit.record(actor, {
      action: 'WOLT_DRIVE_SETTINGS_CHANGED',
      summary: `Wolt Drive: ${dto.mode}`,
      metadata: {
        mode: dto.mode,
        venueId: dto.venueId,
        city: dto.city,
        merchantKeyChanged: Boolean(dto.merchantKey?.trim()),
      },
    });
    return result;
  }

  @Post('settings/wolt-drive/webhook')
  async registerWoltDriveWebhook(
    @AdminActor() actor: AdminActorValue,
    @Body() dto: RegisterWoltDriveWebhookDto,
  ) {
    const result = await this.woltDrive.registerWebhook(
      actor.tenantId,
      dto.callbackUrl,
    );
    await this.audit.record(actor, {
      action: 'WOLT_DRIVE_WEBHOOK_REGISTERED',
      summary: 'Подключены статусы Wolt Drive',
      metadata: { callbackUrl: dto.callbackUrl },
    });
    return result;
  }

  // ─── Лента сообщений ─────────────────────────────────────────

  @Get('messages')
  listMessages() {
    return this.messages.list();
  }

  /** Создаёт сообщение; с sendPush — сразу рассылает всем устройствам */
  @Post('messages')
  createMessage(@Body() dto: CreateMessageDto) {
    return this.messages.create(dto);
  }

  @Patch('messages/:id')
  updateMessage(@Param('id') id: string, @Body() dto: UpdateMessageDto) {
    return this.messages.setPublished(id, dto.isPublished);
  }

  // ─── Адресный справочник города ──────────────────────────────

  @Get('addresses')
  addresses(
    @Query('q') q?: string,
    @Query('page') page?: string,
  ) {
    return this.admin.addresses(q ?? '', Number(page) || 1);
  }

  @Post('addresses')
  createAddress(@Body() dto: CreateAddressDto) {
    return this.admin.createAddress(dto);
  }

  @Patch('addresses/:id')
  updateAddress(@Param('id') id: string, @Body() dto: UpdateAddressDto) {
    return this.admin.updateAddress(id, dto);
  }

  /** Адреса заказов без точки: по ним связки собираются вслепую */
  @Get('addresses/missing-coords')
  missingCoords(@Query('days') days?: string) {
    return this.admin.missingCoords(Number(days) || 30);
  }

  /** Подсказка точки одного дома: для карты по ссылке из Telegram */
  @Get('addresses/point-hint')
  pointHint(@Query('street') street?: string, @Query('house') house?: string) {
    return this.admin.pointHint(street ?? '', house ?? '');
  }

  @Post('addresses/point')
  async setAddressPoint(@AdminActor() actor: AdminActorValue, @Body() dto: SetAddressPointDto) {
    const result = await this.admin.setAddressPoint(dto);
    await this.audit.record(actor, {
      action: 'ADDRESS_POINT_SET',
      entityType: 'Address',
      entityId: result.address.id,
      summary: `Точка дома ${result.address.street}, ${result.address.house}` + (result.created ? ' (дом заведён)' : ''),
      metadata: { lat: result.point.lat, lng: result.point.lng, created: result.created },
    });
    return result;
  }

  /** Заявки «моего адреса нет в списке» */
  @Get('address-requests')
  addressRequests(@Query('resolved') resolved?: string) {
    return this.admin.addressRequests(resolved === '1');
  }

  @Post('address-requests/:id/resolve')
  resolveAddressRequest(@Param('id') id: string) {
    return this.admin.resolveAddressRequest(id);
  }

  /** Лестница кэшбэка: 3% новичку … 6% постоянному */
  @Get('settings/loyalty-levels')
  loyaltyLevels() {
    return this.admin.loyaltyLevels();
  }

  @Put('settings/loyalty-levels')
  updateLoyaltyLevels(@Body() dto: UpdateLoyaltyLevelsDto) {
    return this.admin.updateLoyaltyLevels(dto);
  }

  /**
   * Сырая техкарта из Poster — чтобы увидеть, что там вообще есть.
   *
   * Диагностический маршрут: структура ответа у Poster отличается для
   * товара, блюда и техкарты, а документация рисуется скриптом и не
   * читается. Проще посмотреть на живом ответе, чем гадать.
   */
  @Get('poster/product/:id')
  posterProduct(@Param('id') id: string) {
    return this.admin.posterProductRaw(id);
  }

  /**
   * Перенос сумм покупок из старой системы (DECISIONS §12.28).
   *
   * Без `apply` только считает, что изменится, и ничего не пишет: массовая
   * правка пятнадцати тысяч профилей должна сначала показать себя.
   */
  @Post('loyalty/lifetime-import')
  importLifetimeSpent(
    @Body() dto: LifetimeImportDto,
    @Query('apply') apply?: string,
  ) {
    return this.admin.importLifetimeSpent(dto.rows, apply === '1');
  }

  // ─── Отзывы и обращения ──────────────────────────────────────

  @Get('reviews')
  reviews(@Query('from') from?: string, @Query('to') to?: string) {
    return this.admin.reviews({ from, to });
  }

  @Get('order-messages')
  orderMessages(@Query('from') from?: string, @Query('to') to?: string) {
    return this.admin.orderMessages({ from, to });
  }

  // ─── Допродажи ───────────────────────────────────────────────

  @Get('upsells')
  listUpsells() {
    return this.admin.listUpsells();
  }

  @Post('upsells')
  addUpsell(@Body() dto: AddUpsellDto) {
    return this.admin.addUpsell(dto);
  }

  @Delete('upsells/:id')
  removeUpsell(@Param('id') id: string) {
    return this.admin.removeUpsell(id);
  }

  @Patch('settings/rush')
  @AdminRoles(StaffRole.OWNER, StaffRole.CASHIER)
  async updateRush(
    @AdminActor() actor: AdminActorValue,
    @Body() dto: UpdateRushDto,
  ) {
    const result = await this.rush.set(dto.extraMinutes, new Date(), actor.displayName);
    await this.audit.record(actor, {
      action: 'RUSH_CHANGED',
      summary: dto.extraMinutes
        ? `Высокий спрос: +${dto.extraMinutes} минут`
        : 'Режим высокого спроса снят',
    });
    return result;
  }

  /** Короткий срез для единого экрана кассира. */
  @Get('cashier/state')
  @AdminRoles(StaffRole.OWNER, StaffRole.CASHIER)
  cashierState(@AdminActor() actor: AdminActorValue) {
    return this.ordering.current(actor.tenantId);
  }

  /** Кассир может ограничить приём только на заданный срок. */
  @Patch('cashier/ordering')
  @AdminRoles(StaffRole.OWNER, StaffRole.CASHIER)
  async temporaryOrdering(
    @AdminActor() actor: AdminActorValue,
    @Body() dto: TemporaryOrderingDto,
  ) {
    const result = await this.ordering.setTemporary(
      actor.tenantId,
      dto.mode,
      dto.durationMinutes,
      dto.reason ?? '',
      actor.displayName,
    );
    await this.audit.record(actor, {
      action: 'ORDERING_CHANGED',
      summary: dto.mode === 'ALL'
        ? 'Приём заказов возобновлён'
        : `${dto.mode === 'CLOSED' ? 'Приём заказов' : 'Доставка'} остановлена на ${dto.durationMinutes} минут`,
      metadata: { mode: dto.mode, durationMinutes: dto.durationMinutes, reason: dto.reason ?? '' },
    });
    return result;
  }

  @Patch('settings/cancellation')
  updateCancellation(@Body() dto: UpdateCancellationDto) {
    return this.admin.updateCancellation(dto);
  }

  @Patch('settings/messages')
  updateMessages(@Body() dto: UpdateMessagesDto) {
    return this.admin.updateMessages(dto);
  }

  @Patch('settings/app-update')
  updateAppUpdate(@Body() dto: UpdateAppUpdateDto) {
    return this.admin.updateAppUpdate(dto);
  }

  // ─── Юридические документы ───────────────────────────────────

  @Get('legal')
  legalDocuments() {
    return this.admin.legalDocuments();
  }

  /** Публикация новой редакции; старые версии сохраняются */
  @Post('legal')
  publishLegal(@Body() dto: PublishLegalDto) {
    return this.admin.publishLegal(dto);
  }

  // ─── Причины отмены ──────────────────────────────────────────

  @Get('cancel-reasons')
  @AdminRoles(StaffRole.OWNER, StaffRole.CASHIER)
  cancelReasons() {
    return this.admin.cancelReasons();
  }

  @Post('cancel-reasons')
  createCancelReason(@Body() dto: CancelReasonDto) {
    return this.admin.createCancelReason(dto);
  }

  @Patch('cancel-reasons/:id')
  updateCancelReason(
    @Param('id') id: string,
    @Body() dto: UpdateCancelReasonDto,
  ) {
    return this.admin.updateCancelReason(id, dto);
  }

  @Get('reports/promotions')
  promotionReport(@Query('from') from?: string, @Query('to') to?: string) {
    return this.admin.promotionReport(from, to);
  }

  @Get('reports/cancellations')
  cancellationReport(@Query('from') from?: string, @Query('to') to?: string) {
    return this.admin.cancellationReport(from, to);
  }

  @Post('poster-accounts')
  addPosterAccount(@Body() dto: PosterAccountDto) {
    return this.admin.addPosterAccount(dto);
  }
}
