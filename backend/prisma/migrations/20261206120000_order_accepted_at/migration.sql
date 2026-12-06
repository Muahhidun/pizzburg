-- Когда касса приняла заказ: хронология в админке (06.12.2026)
ALTER TABLE "Order" ADD COLUMN "acceptedAt" TIMESTAMP(3);
