-- AlterTable
ALTER TABLE "Courier" ADD COLUMN     "isCore" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "weeklyTemplate" JSONB;

-- AlterTable
ALTER TABLE "CourierScheduleEntry" ADD COLUMN     "askedAt" TIMESTAMP(3),
ADD COLUMN     "dayAnswer" TEXT,
ADD COLUMN     "remindedAt" TIMESTAMP(3);

