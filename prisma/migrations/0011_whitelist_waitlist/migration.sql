-- AlterEnum
ALTER TYPE "OutboxType" ADD VALUE 'WEBHOOK';

-- AlterTable
ALTER TABLE "Position" ADD COLUMN     "acceptExtraRoleIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN     "acceptRemoveRoleIds" TEXT[] DEFAULT ARRAY[]::TEXT[];

-- AlterTable
ALTER TABLE "Application" ADD COLUMN     "applicantReminderJobId" TEXT,
ADD COLUMN     "waitlistPromotedAt" TIMESTAMP(3),
ADD COLUMN     "waitlistedAt" TIMESTAMP(3);

-- CreateIndex
CREATE INDEX "Application_waitlistedAt_idx" ON "Application"("waitlistedAt");
