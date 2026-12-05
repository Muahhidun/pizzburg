CREATE TABLE "CourierDayReport" (
    "tenantId" TEXT NOT NULL,
    "date" TEXT NOT NULL,
    "chatId" TEXT NOT NULL,
    "sentAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "CourierDayReport_pkey" PRIMARY KEY ("tenantId", "date", "chatId")
);

ALTER TABLE "CourierDayReport" ADD CONSTRAINT "CourierDayReport_tenantId_fkey"
    FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;
