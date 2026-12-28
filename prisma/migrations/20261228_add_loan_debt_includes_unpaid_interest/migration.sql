-- 个性化设置：贷款欠款显示口径是否包含未来未付利息。
-- 默认 false（只按剩余本金），与资产侧当前余额/市值及 stats.assetFlow.note 一致。
ALTER TABLE "HouseholdPreference"
  ADD COLUMN IF NOT EXISTS "loanDebtIncludesUnpaidInterest" BOOLEAN NOT NULL DEFAULT false;
