-- 「期初建账」按钮显示开关：默认显示；用户可在个性化里关闭。
ALTER TABLE "HouseholdPreference"
  ADD COLUMN IF NOT EXISTS "showOpeningSetupButton" BOOLEAN NOT NULL DEFAULT true;
