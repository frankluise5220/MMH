-- 标签停用（2026-12-04）：停用的标签不再出现在选择列表里，历史记录上的关联保留。
-- 存量标签默认启用。
ALTER TABLE "Tag" ADD COLUMN IF NOT EXISTS "isActive" BOOLEAN NOT NULL DEFAULT true;
