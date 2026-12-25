-- 「交易明细单击即复选」开关：默认开，保持既有行为；关闭后单击行不再勾选。
ALTER TABLE "HouseholdPreference"
  ADD COLUMN IF NOT EXISTS "detailSelectOnRowClick" BOOLEAN NOT NULL DEFAULT true;
