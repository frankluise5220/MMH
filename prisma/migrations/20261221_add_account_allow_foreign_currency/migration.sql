-- 多币种信用卡开关（2026-12-21）：信用卡默认允许多币种，首次出现非本币消费/转入时
-- 才懒升级为「父账户 + 默认币种子户 + 新币种子户」；取消勾选后禁止外币消费与转入。
-- 存量账户一律默认开启，行为与升级前一致。
ALTER TABLE "Account" ADD COLUMN IF NOT EXISTS "allowForeignCurrency" BOOLEAN NOT NULL DEFAULT true;
