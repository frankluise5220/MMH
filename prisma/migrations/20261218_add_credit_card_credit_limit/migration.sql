-- 信用卡额度变更记录（2026-12-18）：
-- 银行调整额度时按生效日期记一条，当前额度取生效日期不晚于当天的最新一条；
-- Account.creditLimit 只是这份历史的派生缓存。creditLimit 可空（null = 无额度）。
CREATE TABLE IF NOT EXISTS "CreditCardCreditLimit" (
  "id" TEXT NOT NULL,
  "accountId" TEXT NOT NULL,
  "effectiveDate" TIMESTAMP(3) NOT NULL,
  "creditLimit" DECIMAL(18,2),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "CreditCardCreditLimit_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "CreditCardCreditLimit_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "Account"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS "CreditCardCreditLimit_accountId_effectiveDate_key"
  ON "CreditCardCreditLimit" ("accountId", "effectiveDate");

CREATE INDEX IF NOT EXISTS "CreditCardCreditLimit_accountId_idx"
  ON "CreditCardCreditLimit" ("accountId");

-- 存量账户回填初始基线：已有额度的信用卡把当前额度记在 1900-01-01 上。
INSERT INTO "CreditCardCreditLimit" ("id", "accountId", "effectiveDate", "creditLimit", "createdAt", "updatedAt")
SELECT 'cccl_' || "id" || '_19000101', "id", TIMESTAMP '1900-01-01 00:00:00', "creditLimit", CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
FROM "Account"
WHERE "kind" = 'bank_credit' AND "creditLimit" IS NOT NULL
ON CONFLICT ("accountId", "effectiveDate") DO NOTHING;
