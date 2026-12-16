-- 券 / 包收入腿（source=voucher）归属从到达账户改为资金流出账户（2026-12-16 用户口径）：
-- 收入报表 / 全部收支按 accountId 归户，券包算作付款账户的收入；到达账户仍由主交易
-- voucherAmount 体现「实付 + 券包」全额。以 voucherSourceEntryId 指向的主交易为准，
-- 只更新归属与主交易不同的行，幂等。
UPDATE "transactions" AS v
SET "accountId" = m."accountId",
    "accountName" = m."accountName"
FROM "transactions" AS m
WHERE v."source" = 'voucher'
  AND v."voucherSourceEntryId" IS NOT NULL
  AND m."id" = v."voucherSourceEntryId"
  AND (
    v."accountId" IS DISTINCT FROM m."accountId"
    OR v."accountName" IS DISTINCT FROM m."accountName"
  );
