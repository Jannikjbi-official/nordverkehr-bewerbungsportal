-- DMs geschlossen: Hinweis mit Frist, danach automatische Absage (nur neue, optionale Spalten)
ALTER TABLE "Application" ADD COLUMN "dmNoticeAt" TIMESTAMP(3);
ALTER TABLE "Application" ADD COLUMN "dmDeadlineAt" TIMESTAMP(3);
ALTER TABLE "Application" ADD COLUMN "dmNoticeThreadId" TEXT;
ALTER TABLE "Application" ADD COLUMN "dmNoticeManualAt" TIMESTAMP(3);
ALTER TABLE "Application" ADD COLUMN "dmProbeAt" TIMESTAMP(3);

CREATE INDEX "Application_dmDeadlineAt_idx" ON "Application"("dmDeadlineAt");
