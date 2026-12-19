-- Адрес забора, который вернул Wolt при расчёте (19.12.2026: курьер поехал не туда)
ALTER TABLE "WoltDriveDelivery" ADD COLUMN "promisePickup" JSONB;
