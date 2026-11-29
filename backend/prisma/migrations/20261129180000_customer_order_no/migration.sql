-- AlterTable
ALTER TABLE "Customer" ADD COLUMN     "legacyOrders" INTEGER NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "Order" ADD COLUMN     "customerOrderNo" INTEGER;

