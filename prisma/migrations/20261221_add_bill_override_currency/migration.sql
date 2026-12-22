-- 信用卡账单按币种分开（2026-12-21）：华夏等银行的对账单同时给出人民币账务信息与
-- 美元账务信息，账单页要把总账单拆成人民币账单 / 外币账单两块，外币按库内最新汇率
-- 折人民币并入总账单与余额。
-- 存量覆盖记录全部是人民币账单，currency 默认 'CNY'；唯一键从 (accountId, statementMonth)
-- 扩成 (accountId, statementMonth, currency)。
-- 同时记录该币种账务摘要的其余数字（上期账单 / 本期已还 / 本期账单 / 调整 / 利息）。
ALTER TABLE "BillOverride" ADD COLUMN IF NOT EXISTS "currency" TEXT NOT NULL DEFAULT 'CNY';
ALTER TABLE "BillOverride" ADD COLUMN IF NOT EXISTS "previousBalance" DECIMAL(18, 2);
ALTER TABLE "BillOverride" ADD COLUMN IF NOT EXISTS "paidAmount" DECIMAL(18, 2);
ALTER TABLE "BillOverride" ADD COLUMN IF NOT EXISTS "newCharges" DECIMAL(18, 2);
ALTER TABLE "BillOverride" ADD COLUMN IF NOT EXISTS "adjustments" DECIMAL(18, 2);
ALTER TABLE "BillOverride" ADD COLUMN IF NOT EXISTS "interest" DECIMAL(18, 2);

DROP INDEX IF EXISTS "BillOverride_accountId_statementMonth_key";
CREATE UNIQUE INDEX IF NOT EXISTS "BillOverride_accountId_statementMonth_currency_key"
  ON "BillOverride"("accountId", "statementMonth", "currency");
