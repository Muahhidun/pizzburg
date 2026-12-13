-- CreateTable
CREATE TABLE "HousePoint" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "street" TEXT NOT NULL,
    "house" TEXT NOT NULL,
    "lat" DOUBLE PRECISION NOT NULL,
    "lng" DOUBLE PRECISION NOT NULL,
    "samples" INTEGER NOT NULL,
    "spreadM" INTEGER NOT NULL,
    "total" INTEGER NOT NULL,
    "bookDistM" INTEGER,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "HousePoint_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "HousePoint_tenantId_key_key" ON "HousePoint"("tenantId", "key");

-- AddForeignKey
ALTER TABLE "HousePoint" ADD CONSTRAINT "HousePoint_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;
