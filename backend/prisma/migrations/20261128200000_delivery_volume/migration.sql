-- CreateTable
CREATE TABLE "DeliveryVolume" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "hourStart" TIMESTAMP(3) NOT NULL,
    "count" INTEGER NOT NULL,
    "source" TEXT NOT NULL DEFAULT 'POSTER',
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "DeliveryVolume_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "DeliveryVolume_tenantId_hourStart_idx" ON "DeliveryVolume"("tenantId", "hourStart");

-- CreateIndex
CREATE UNIQUE INDEX "DeliveryVolume_tenantId_source_hourStart_key" ON "DeliveryVolume"("tenantId", "source", "hourStart");

-- AddForeignKey
ALTER TABLE "DeliveryVolume" ADD CONSTRAINT "DeliveryVolume_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

