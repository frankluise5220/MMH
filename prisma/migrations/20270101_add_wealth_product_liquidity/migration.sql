-- 理财产品的赎回规则（通行口径）：
-- liquidityType: open=随时可赎 / cash=现金管理类 / min_hold=最短持有期 / periodic=定期开放 / closed=封闭式
ALTER TABLE "WealthProduct"
  ADD COLUMN IF NOT EXISTS "liquidityType" TEXT NOT NULL DEFAULT 'open',
  ADD COLUMN IF NOT EXISTS "holdDays" INTEGER,
  ADD COLUMN IF NOT EXISTS "openDayOfMonth" INTEGER,
  ADD COLUMN IF NOT EXISTS "openEveryMonths" INTEGER,
  ADD COLUMN IF NOT EXISTS "maturityDate" TIMESTAMP(3);
