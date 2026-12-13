-- AlterTable
ALTER TABLE "Courier" ADD COLUMN "pausedUntil" TIMESTAMP(3),
ADD COLUMN "activityAskedAt" TIMESTAMP(3),
ADD COLUMN "activityAnswer" TEXT,
ADD COLUMN "activityAnsweredAt" TIMESTAMP(3),
ADD COLUMN "newsSeen" TEXT;
