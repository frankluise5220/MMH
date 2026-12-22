-- 2026-12-22 多币种开关泛化为资金账户通用能力：
-- 现金账户（cash）与信用卡（bank_credit）默认多币种，其余账户默认本币。
-- 20261221 之前 allowForeignCurrency 只对信用卡有意义且列默认 true，
-- 这里把存量非现金/非信用卡的单账户回填为关闭；历史手动创建的多币种父/子账户
-- （isAggregate = true 或 parentId 非空）保留开启，避免丢失已有层级。
UPDATE "Account"
SET "allowForeignCurrency" = false
WHERE "allowForeignCurrency" = true
  AND "kind" NOT IN ('cash', 'bank_credit')
  AND "isAggregate" = false
  AND "parentId" IS NULL;

-- 新账户默认关闭，现金/信用卡等由应用层按账户类型显式写入 true。
ALTER TABLE "Account" ALTER COLUMN "allowForeignCurrency" SET DEFAULT false;
