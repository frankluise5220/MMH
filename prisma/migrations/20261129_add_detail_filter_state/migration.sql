-- 明细表头筛选从 URL 搬到服务端（2026-11-29 用户裁定：筛选条件不依赖 URL）。
-- 每个 (household, user, 作用域) 一行；payload 是 { display, server } 两套口径的 JSON。
CREATE TABLE IF NOT EXISTS "DetailFilterState" (
  "id" TEXT NOT NULL,
  "householdId" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "scopeKey" TEXT NOT NULL,
  "payload" TEXT NOT NULL,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "DetailFilterState_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "DetailFilterState_householdId_userId_scopeKey_key"
  ON "DetailFilterState" ("householdId", "userId", "scopeKey");

CREATE INDEX IF NOT EXISTS "DetailFilterState_updatedAt_idx"
  ON "DetailFilterState" ("updatedAt");
