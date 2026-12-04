-- 「合并还款」批次标识（2026-12-02）：一次还款用多个资金账户时，各笔转账写同一个
-- transferGroupId，被还款账户明细据此把它们折叠成一行展示。账务仍是一笔一个资金账户，
-- 余额 / 账单 / 撤销口径不变。存量流水为 NULL，不需要回填。
ALTER TABLE "transactions" ADD COLUMN "transferGroupId" TEXT;

CREATE INDEX IF NOT EXISTS "transactions_transferGroupId_idx" ON "transactions"("transferGroupId");
