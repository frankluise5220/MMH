-- 入账日期（postedAt）落库兜底（2026-12-16 用户裁定）：
-- 用户没填写入账日期时，写库统一按交易日期 date 落库；存量历史行在此一次性补齐，幂等。
UPDATE "transactions"
SET "postedAt" = "date"
WHERE "postedAt" IS NULL
  AND "date" IS NOT NULL;
