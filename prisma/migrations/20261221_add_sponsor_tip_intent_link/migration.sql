-- Link self-reported sponsor tips to the corresponding tip-server intent so a
-- confirmed transfer can be tied back to the MMH user who reported it.
ALTER TABLE "SponsorTipIntent"
  ADD COLUMN "confirmedAt" TIMESTAMP(3),
  ADD COLUMN "tipIntentId" TEXT;

-- A tip-server intent is created for at most one local sponsor tip record.
CREATE UNIQUE INDEX IF NOT EXISTS "SponsorTipIntent_tipIntentId_key"
  ON "SponsorTipIntent"("tipIntentId");
