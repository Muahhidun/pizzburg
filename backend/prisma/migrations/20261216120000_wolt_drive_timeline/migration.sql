-- Время этапов Wolt Drive для аналитики (16.12.2026)
ALTER TABLE "WoltDriveDelivery" ADD COLUMN "calledAt" TIMESTAMP(3);
ALTER TABLE "WoltDriveDelivery" ADD COLUMN "courierArrivedAt" TIMESTAMP(3);
ALTER TABLE "WoltDriveDelivery" ADD COLUMN "pickedUpAt" TIMESTAMP(3);
ALTER TABLE "WoltDriveDelivery" ADD COLUMN "dropoffArrivedAt" TIMESTAMP(3);

CREATE INDEX "WoltDriveDelivery_tenantId_calledAt_idx" ON "WoltDriveDelivery"("tenantId", "calledAt");

-- Уже созданные доставки: время из журнала событий Wolt.
-- Вызов — первое событие Wolt, иначе время расчёта.
UPDATE "WoltDriveDelivery" d SET
  "calledAt" = COALESCE(
    (SELECT MIN(e."dispatchedAt") FROM "WoltDriveWebhookEvent" e WHERE e."deliveryId" = d."id"),
    d."createdAt"
  ),
  "courierArrivedAt" = (SELECT MIN(e."dispatchedAt") FROM "WoltDriveWebhookEvent" e
    WHERE e."deliveryId" = d."id" AND e."type" IN ('order.pickup_arrival')),
  "pickedUpAt" = (SELECT MIN(e."dispatchedAt") FROM "WoltDriveWebhookEvent" e
    WHERE e."deliveryId" = d."id" AND e."type" IN ('order.picked_up')),
  "dropoffArrivedAt" = (SELECT MIN(e."dispatchedAt") FROM "WoltDriveWebhookEvent" e
    WHERE e."deliveryId" = d."id" AND e."type" IN ('order.dropoff_arrival')),
  "deliveredAt" = COALESCE(d."deliveredAt", (SELECT MIN(e."dispatchedAt") FROM "WoltDriveWebhookEvent" e
    WHERE e."deliveryId" = d."id" AND e."type" IN ('order.dropoff_completed', 'order.delivered')))
WHERE d."woltOrderReferenceId" IS NOT NULL;
