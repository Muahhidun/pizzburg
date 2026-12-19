-- Заказы, отправленные на такси (Дом, 20.12.2026)
CREATE TABLE "TaxiTrip" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "price" INTEGER,
    "sentBy" TEXT NOT NULL,
    "sentByTgId" TEXT NOT NULL,
    "chatId" TEXT NOT NULL,
    "promptMessageId" INTEGER,
    "pickedUpAt" TIMESTAMP(3),
    "deliveredAt" TIMESTAMP(3),
    "cancelledAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "TaxiTrip_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "TaxiTrip_orderId_key" ON "TaxiTrip"("orderId");
CREATE INDEX "TaxiTrip_tenantId_createdAt_idx" ON "TaxiTrip"("tenantId", "createdAt");

ALTER TABLE "TaxiTrip" ADD CONSTRAINT "TaxiTrip_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "TaxiTrip" ADD CONSTRAINT "TaxiTrip_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE CASCADE ON UPDATE CASCADE;
