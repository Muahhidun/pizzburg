-- CreateTable
CREATE TABLE "CourierScheduleEntry" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "courierId" TEXT NOT NULL,
    "date" TEXT NOT NULL,
    "startHour" INTEGER NOT NULL,
    "endHour" INTEGER NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'SIGNED',
    "source" TEXT NOT NULL DEFAULT 'COURIER',
    "decidedBy" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CourierScheduleEntry_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CourierCall" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "date" TEXT NOT NULL,
    "startHour" INTEGER NOT NULL,
    "endHour" INTEGER NOT NULL,
    "needed" INTEGER NOT NULL,
    "createdBy" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "closedAt" TIMESTAMP(3),

    CONSTRAINT "CourierCall_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CourierCallResponse" (
    "id" TEXT NOT NULL,
    "callId" TEXT NOT NULL,
    "courierId" TEXT NOT NULL,
    "answer" TEXT NOT NULL,
    "startHour" INTEGER,
    "endHour" INTEGER,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "decidedBy" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CourierCallResponse_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "CourierScheduleEntry_tenantId_date_idx" ON "CourierScheduleEntry"("tenantId", "date");

-- CreateIndex
CREATE UNIQUE INDEX "CourierScheduleEntry_courierId_date_key" ON "CourierScheduleEntry"("courierId", "date");

-- CreateIndex
CREATE INDEX "CourierCall_tenantId_date_idx" ON "CourierCall"("tenantId", "date");

-- CreateIndex
CREATE UNIQUE INDEX "CourierCallResponse_callId_courierId_key" ON "CourierCallResponse"("callId", "courierId");

-- AddForeignKey
ALTER TABLE "CourierScheduleEntry" ADD CONSTRAINT "CourierScheduleEntry_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CourierScheduleEntry" ADD CONSTRAINT "CourierScheduleEntry_courierId_fkey" FOREIGN KEY ("courierId") REFERENCES "Courier"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CourierCall" ADD CONSTRAINT "CourierCall_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CourierCallResponse" ADD CONSTRAINT "CourierCallResponse_callId_fkey" FOREIGN KEY ("callId") REFERENCES "CourierCall"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CourierCallResponse" ADD CONSTRAINT "CourierCallResponse_courierId_fkey" FOREIGN KEY ("courierId") REFERENCES "Courier"("id") ON DELETE CASCADE ON UPDATE CASCADE;

