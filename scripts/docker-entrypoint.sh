#!/bin/sh
set -eu

if [ "$(id -u)" = "0" ]; then
  if ! command -v gosu >/dev/null 2>&1; then
    echo "[mmh] gosu is missing; refusing to run the app process as root."
    exit 78
  fi
  mkdir -p /app/data
  if ! chown -R node:node /app/data; then
    echo "[mmh] failed to make /app/data writable by the node user."
    exit 78
  fi
  exec gosu node "$0" "$@"
fi

PGHOST="${PGHOST:-postgres}"
PGUSER="${POSTGRES_USER:-mmh-fs}"
PGDATABASE="${POSTGRES_DB:-mmh}"
PGPASSWORD="${PGPASSWORD:-${POSTGRES_PASSWORD:-}}"
export PGPASSWORD

psql_mmh() {
  psql -h "$PGHOST" -U "$PGUSER" -d "$PGDATABASE" "$@"
}

mmh_log() {
  echo "[mmh] $(date -u +%Y-%m-%dT%H:%M:%SZ) $*"
}

memory_limit_to_mb() {
  value="$(printf '%s' "${1:-}" | tr -d '[:space:]' | tr '[:upper:]' '[:lower:]')"
  [ -n "$value" ] && [ "$value" != "max" ] || return 1
  case "$value" in
    *gb|*g)
      number="${value%gb}"
      number="${number%g}"
      ;;
    *mb|*m)
      number="${value%mb}"
      number="${number%m}"
      ;;
    *kb|*k)
      number="${value%kb}"
      number="${number%k}"
      ;;
    *b)
      number="${value%b}"
      ;;
    *[!0-9]*)
      return 1
      ;;
    *)
      number="$value"
      ;;
  esac
  case "$number" in
    ""|*[!0-9]*) return 1 ;;
  esac
  case "$value" in
    *gb|*g) echo $((number * 1024)) ;;
    *kb|*k) echo $((number / 1024)) ;;
    *b) echo $((number / 1048576)) ;;
    *) echo "$number" ;;
  esac
}

detect_runtime_memory_limit_mb() {
  if runtime_limit="$(memory_limit_to_mb "${MMH_APP_MEMORY_LIMIT:-}")" && [ "$runtime_limit" -gt 0 ]; then
    echo "$runtime_limit"
    return 0
  fi

  host_total_mb=""
  if [ -r /proc/meminfo ]; then
    host_total_kb="$(awk '/^MemTotal:/ { print $2; exit }' /proc/meminfo 2>/dev/null || true)"
    case "$host_total_kb" in
      ""|*[!0-9]*) ;;
      *) host_total_mb=$((host_total_kb / 1024)) ;;
    esac
  fi

  for limit_file in /sys/fs/cgroup/memory.max /sys/fs/cgroup/memory/memory.limit_in_bytes; do
    if [ -r "$limit_file" ]; then
      raw_limit="$(cat "$limit_file" 2>/dev/null | tr -d '[:space:]')"
      case "$raw_limit" in
        ""|max|*[!0-9]*) ;;
        *)
          cgroup_limit_mb=$((raw_limit / 1048576))
          if [ "$cgroup_limit_mb" -gt 0 ] && { [ -z "$host_total_mb" ] || [ "$cgroup_limit_mb" -le $((host_total_mb * 2)) ]; }; then
            echo "$cgroup_limit_mb"
            return 0
          fi
          ;;
      esac
    fi
  done

  if [ -n "$host_total_mb" ] && [ "$host_total_mb" -gt 0 ]; then
    echo "$host_total_mb"
    return 0
  fi

  echo 0
}

recommended_node_old_space_mb() {
  runtime_limit_mb="$(detect_runtime_memory_limit_mb)"
  case "$runtime_limit_mb" in
    ""|*[!0-9]*|0) echo 768 ;;
    *)
      if [ "$runtime_limit_mb" -lt 1280 ]; then
        echo 384
      elif [ "$runtime_limit_mb" -lt 3072 ]; then
        echo 768
      elif [ "$runtime_limit_mb" -lt 6144 ]; then
        echo 1024
      else
        echo 1536
      fi
      ;;
  esac
}

apply_node_memory_limit() {
  MMH_NODE_MAX_OLD_SPACE_MB="${MMH_NODE_MAX_OLD_SPACE_MB:-auto}"
  case "$MMH_NODE_MAX_OLD_SPACE_MB" in
    auto|AUTO|Auto)
      MMH_NODE_MAX_OLD_SPACE_MB="$(recommended_node_old_space_mb)"
      ;;
    ""|*[!0-9]*)
      mmh_log "WARNING: invalid MMH_NODE_MAX_OLD_SPACE_MB; falling back to auto."
      MMH_NODE_MAX_OLD_SPACE_MB="$(recommended_node_old_space_mb)"
      ;;
  esac

  case "${NODE_OPTIONS:-}" in
    *--max-old-space-size*|*--max_old_space_size*)
      ;;
    *)
      NODE_OPTIONS="${NODE_OPTIONS:+$NODE_OPTIONS }--max-old-space-size=$MMH_NODE_MAX_OLD_SPACE_MB"
      ;;
  esac

  # 老版本给每个账户各写一条 `mmh_detail_pagination_*` cookie（一年有效），账户
  # 多的账簿浏览器每次请求要带几十 KB 的 Cookie 头；Node 默认 16KB 请求头上限会
  # 直接把整站回成 431。抬到 64KB，让这些浏览器还能打开页面、由前端清掉遗留
  # cookie（新写入已改为单个 `mmh_detail_prefs`）。
  case "${NODE_OPTIONS:-}" in
    *--max-http-header-size*)
      ;;
    *)
      NODE_OPTIONS="${NODE_OPTIONS:+$NODE_OPTIONS }--max-http-header-size=65536"
      ;;
  esac

  export MMH_NODE_MAX_OLD_SPACE_MB NODE_OPTIONS
}

apply_node_memory_limit

generate_secret() {
  if command -v node >/dev/null 2>&1; then
    node -e "process.stdout.write(require('node:crypto').randomBytes(32).toString('base64url'))"
    return 0
  fi
  if command -v openssl >/dev/null 2>&1; then
    openssl rand -base64 48 | tr -d '\n'
    return 0
  fi
  return 1
}

ensure_session_secret() {
  if [ -n "${MMH_SESSION_SECRET:-}" ]; then
    case "$MMH_SESSION_SECRET" in
      CHANGE_ME*)
        echo "[mmh] MMH_SESSION_SECRET is a placeholder; set a strong random value or leave it empty for automatic generation." >&2
        exit 78
        ;;
    esac
    if [ "${#MMH_SESSION_SECRET}" -lt 32 ]; then
      echo "[mmh] MMH_SESSION_SECRET must contain at least 32 characters." >&2
      exit 78
    fi
    return 0
  fi
  secret_file="/app/data/mmh-session-secret.txt"
  if [ -f "$secret_file" ]; then
    MMH_SESSION_SECRET="$(tr -d '[:space:]' < "$secret_file")"
  fi
  case "${MMH_SESSION_SECRET:-}" in
    CHANGE_ME*)
      MMH_SESSION_SECRET=""
      ;;
  esac
  if [ -n "${MMH_SESSION_SECRET:-}" ] && [ "${#MMH_SESSION_SECRET}" -lt 32 ]; then
    MMH_SESSION_SECRET=""
  fi
  if [ -z "${MMH_SESSION_SECRET:-}" ]; then
    umask 077
    MMH_SESSION_SECRET="$(generate_secret)"
    printf '%s\n' "$MMH_SESSION_SECRET" > "$secret_file"
  fi
  chmod 600 "$secret_file" 2>/dev/null || true
  export MMH_SESSION_SECRET
}

# PASSWORD_RESET_SECRET signs email verification codes (registration) and
# password-reset tokens. It is optional: an unset value merely disables those
# two features, so unlike MMH_SESSION_SECRET this never blocks startup. It must
# stay stable across restarts (issued codes/tokens must keep verifying), so it
# is persisted to a file exactly like the session secret.
ensure_password_reset_secret() {
  case "${PASSWORD_RESET_SECRET:-}" in
    ""|CHANGE_ME*)
      PASSWORD_RESET_SECRET=""
      ;;
  esac
  secret_file="/app/data/mmh-password-reset-secret.txt"
  if [ -f "$secret_file" ]; then
    PASSWORD_RESET_SECRET="$(tr -d '[:space:]' < "$secret_file")"
  fi
  case "${PASSWORD_RESET_SECRET:-}" in
    ""|CHANGE_ME*)
      PASSWORD_RESET_SECRET=""
      ;;
  esac
  if [ -z "${PASSWORD_RESET_SECRET:-}" ]; then
    umask 077
    PASSWORD_RESET_SECRET="$(generate_secret 2>/dev/null || true)"
    if [ -n "$PASSWORD_RESET_SECRET" ]; then
      printf '%s\n' "$PASSWORD_RESET_SECRET" > "$secret_file"
    fi
  fi
  [ -n "$PASSWORD_RESET_SECRET" ] && chmod 600 "$secret_file" 2>/dev/null || true
  export PASSWORD_RESET_SECRET
}

# Legacy SQL-file compat migrations were inlined into run_compat_migrations on
# 2026-09-18 when pre-0.1.52 prisma/migrations were pruned. Kept for images
# built before that date and for any future file-based compat migration:
run_sql_file() {
  file="$1"
  if [ ! -f "$file" ]; then
    mmh_log "WARNING: missing compatibility migration $file; continuing so MMH stays available."
    return 0
  fi
  mmh_log "applying $file"
  if ! psql_mmh -v ON_ERROR_STOP=1 -f "$file"; then
    mmh_log "WARNING: compatibility migration $file failed; continuing so MMH stays available."
  fi
}

fallback_debt_agreement_records() {
  mmh_log "applying DebtAgreement fallback: retaining legacy records without conflicting constraints..."
  if psql_mmh -v ON_ERROR_STOP=1 <<'SQL'; then
    ALTER TABLE "DebtAgreement" DROP CONSTRAINT IF EXISTS "DebtAgreement_accountId_fkey";
    ALTER TABLE "DebtAgreement" DROP CONSTRAINT IF EXISTS "DebtAgreement_entryId_fkey";
    DROP INDEX IF EXISTS "DebtAgreement_accountId_key";
    DROP INDEX IF EXISTS "DebtAgreement_entryId_key";
    ALTER TABLE "DebtAgreement" ADD COLUMN IF NOT EXISTS "accountId" TEXT;
    ALTER TABLE "DebtAgreement" ALTER COLUMN "accountId" DROP NOT NULL;
    ALTER TABLE "DebtAgreement" DROP COLUMN IF EXISTS "entryId";
SQL
    mmh_log "DebtAgreement fallback applied: records retained, conflicting constraints removed."
  else
    mmh_log "WARNING: DebtAgreement fallback cleanup failed; records were not deleted, but schema constraints may remain."
  fi
}

migrate_debt_agreement_rekey() {
  debt_agreement_table="$(psql_mmh -tAc "SELECT CASE WHEN EXISTS (SELECT 1 FROM information_schema.tables WHERE table_name = 'DebtAgreement') THEN '1' ELSE '0' END" | tr -d '[:space:]')"
  if [ "$debt_agreement_table" != "1" ]; then
    return 0
  fi

  legacy_entry_id="$(psql_mmh -tAc "SELECT CASE WHEN EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'DebtAgreement' AND column_name = 'entryId') THEN '1' ELSE '0' END" | tr -d '[:space:]')"
  if [ "$legacy_entry_id" != "1" ]; then
    return 0
  fi

  mmh_log "migrating legacy DebtAgreement.entryId to accountId..."
  if ! psql_mmh -v ON_ERROR_STOP=1 <<'SQL'; then
    ALTER TABLE "DebtAgreement" ADD COLUMN IF NOT EXISTS "accountId" TEXT;
    UPDATE "DebtAgreement" d
       SET "accountId" = t."accountId"
      FROM "transactions" t
     WHERE d."entryId" = t."id"
       AND d."accountId" IS NULL;
    ALTER TABLE "DebtAgreement" DROP CONSTRAINT IF EXISTS "DebtAgreement_entryId_fkey";
    DROP INDEX IF EXISTS "DebtAgreement_entryId_key";
    ALTER TABLE "DebtAgreement" DROP COLUMN IF EXISTS "entryId";
    ALTER TABLE "DebtAgreement" ADD CONSTRAINT "DebtAgreement_accountId_fkey"
      FOREIGN KEY ("accountId") REFERENCES "Account"("id") ON DELETE CASCADE ON UPDATE CASCADE;
    CREATE UNIQUE INDEX IF NOT EXISTS "DebtAgreement_accountId_key" ON "DebtAgreement"("accountId");
    CREATE INDEX IF NOT EXISTS "DebtAgreement_householdId_dueDate_idx" ON "DebtAgreement"("householdId", "dueDate");
SQL
    mmh_log "WARNING: legacy DebtAgreement rekey failed; applying record-preserving fallback..."
    fallback_debt_agreement_records
  fi
  mmh_log "legacy DebtAgreement rekey complete."
}

# 存款/债券到期日口径更正（2026-10-01 用户裁定）。
# 旧实现把「算头不算尾」错用到**到期日**上（2026-12-21 存 1 年 → 2027-12-20），
# 再靠 depositInterestDaysUtc 的 +1 补偿把利息修回 365 天 —— 结果是利息对、到期日早一天，
# 且与已定版的付息锚点口径（depositPayoutAnchorUtc：对应日、不提前一天）自相矛盾。
# 这里把「到期日 +1 天 == 起存日 + N 整年（N ≥ 1，闰日钳到月末）」的行推回周年。
# 幂等：迁移后到期日 == 周年，条件不再匹配，重复执行是 no-op。
# 注意：run_compat_migrations 跑在 `prisma db push` **之前**，全新库还没有 transactions
# 表，因此必须先做 to_regclass 存在性检查，否则会报错中断启动。
migrate_deposit_maturity_anniversary() {
  if [ "$(psql_mmh -tAc "SELECT CASE WHEN to_regclass('public.transactions') IS NULL THEN '0' ELSE '1' END" | tr -d '[:space:]')" = "1" ]; then
    mmh_log "normalizing deposit maturity dates to the calendar anniversary..."
    if ! psql_mmh -v ON_ERROR_STOP=1 <<'SQL'; then
UPDATE "transactions"
   SET "fundArrivalDate" = "fundArrivalDate" + INTERVAL '1 day'
 WHERE "type" = 'investment'
   AND "fundProductType" = 'deposit'
   AND "fundSubtype" = 'buy'
   AND "deletedAt" IS NULL
   AND "fundArrivalDate" IS NOT NULL
   AND "date" IS NOT NULL
   AND ROUND(("fundArrivalDate"::date - "date"::date) / 365.0) >= 1
   AND ("fundArrivalDate"::date + INTERVAL '1 day')::date
       = ("date"::date + (ROUND(("fundArrivalDate"::date - "date"::date) / 365.0)::int * INTERVAL '1 year'))::date;
SQL
      mmh_log "WARNING: deposit maturity anniversary migration failed; continuing so MMH stays available."
    fi
  fi

  if [ "$(psql_mmh -tAc "SELECT CASE WHEN to_regclass('public.bond_transactions') IS NULL THEN '0' ELSE '1' END" | tr -d '[:space:]')" = "1" ]; then
    mmh_log "normalizing bond maturity dates to the calendar anniversary..."
    if ! psql_mmh -v ON_ERROR_STOP=1 <<'SQL'; then
UPDATE "bond_transactions"
   SET "maturityDate" = "maturityDate" + INTERVAL '1 day'
 WHERE "action" = 'buy'
   AND "deletedAt" IS NULL
   AND "maturityDate" IS NOT NULL
   AND "tradeDate" IS NOT NULL
   AND ROUND(("maturityDate"::date - "tradeDate"::date) / 365.0) >= 1
   AND ("maturityDate"::date + INTERVAL '1 day')::date
       = ("tradeDate"::date + (ROUND(("maturityDate"::date - "tradeDate"::date) / 365.0)::int * INTERVAL '1 year'))::date;
SQL
      mmh_log "WARNING: bond maturity anniversary migration failed; continuing so MMH stays available."
    fi
  fi
}

# 基金资金腿「出处 + 去处」统一（2026-10-17 用户裁定）。
# 规则：买入 = 现金账户 → 基金账户（amount < 0）；退款 = 基金账户 → 现金账户（amount > 0）；
# 赎回/分红同退款方向。少数历史数据写成单腿（toAccountId 为空），这里一次性补齐，
# 与库里 66/68 条退款腿及全部赎回腿的既有形态一致。
# 幂等：补完后条件不再命中。余额不受影响（资金账户侧命中 toAccountId 时取 ABS(amount)，
# 与原 accountId 侧取值相同；基金账户余额走 Account.balance 缓存，不按流水折叠）。
# run_compat_migrations 跑在 prisma db push 之前，全新库没有这些表，必须先做存在性检查。
migrate_fund_cash_leg_accounts() {
  local tx_table link_table fund_table
  tx_table="$(psql_mmh -tAc "SELECT to_regclass('public.transactions') IS NOT NULL;" 2>/dev/null | tr -d '[:space:]')"
  link_table="$(psql_mmh -tAc "SELECT to_regclass('public.entry_business_links') IS NOT NULL;" 2>/dev/null | tr -d '[:space:]')"
  fund_table="$(psql_mmh -tAc "SELECT to_regclass('public.fund_transactions') IS NOT NULL;" 2>/dev/null | tr -d '[:space:]')"
  if [ "$tx_table" != "t" ] || [ "$link_table" != "t" ] || [ "$fund_table" != "t" ]; then
    return 0
  fi
  mmh_log "unifying fund cash-leg account pairs..."
  if ! psql_mmh -v ON_ERROR_STOP=1 <<'SQL'; then
-- 退款腿：资金账户 → 基金账户 改为 基金账户 → 资金账户（两侧都落库）
UPDATE "transactions" t
   SET "accountId"     = ft."fundAccountId",
       "accountName"   = COALESCE(NULLIF(fa."name", ''), t."accountName", ''),
       "toAccountId"   = ft."cashAccountId",
       "toAccountName" = COALESCE(NULLIF(ca."name", ''), t."accountName", '')
  FROM "entry_business_links" l
  JOIN "fund_transactions" ft ON ft."id" = l."fundTransactionId"
  LEFT JOIN "Account" fa ON fa."id" = ft."fundAccountId"
  LEFT JOIN "Account" ca ON ca."id" = ft."cashAccountId"
 WHERE l."cashEntryId" = t."id"
   AND l."deletedAt" IS NULL
   AND t."deletedAt" IS NULL
   AND t."source" = 'regular_invest_refund'
   AND t."toAccountId" IS NULL
   AND ft."fundAccountId" IS NOT NULL
   AND ft."cashAccountId" IS NOT NULL;

-- 买入腿：付款方已是现金账户，补齐收款方基金账户
UPDATE "transactions" t
   SET "toAccountId"   = ft."fundAccountId",
       "toAccountName" = COALESCE(NULLIF(fa."name", ''), '')
  FROM "entry_business_links" l
  JOIN "fund_transactions" ft ON ft."id" = l."fundTransactionId"
  LEFT JOIN "Account" fa ON fa."id" = ft."fundAccountId"
 WHERE l."cashEntryId" = t."id"
   AND l."deletedAt" IS NULL
   AND t."deletedAt" IS NULL
   AND t."type" = 'investment'
   AND t."toAccountId" IS NULL
   AND t."accountId" IS DISTINCT FROM ft."fundAccountId"
   AND ft."fundAccountId" IS NOT NULL;
SQL
    mmh_log "WARNING: fund cash-leg unification failed; continuing so MMH stays available."
  fi
}

# 2026-10-06 口径定版：贷款 = loan，往来款 = settlement，负债 = liability；
# `debt` 这个名字在库中释放。Docker 通道走 prisma db push（不跑 migration 文件），
# 所以必须在 push 之前把旧名字就地改完，否则 push 会按「删旧列 + 建新列」处理，
# 直接把历史数据丢掉（余额、本金、利息全在这里）。
# 幂等：全部按「旧对象在、新对象不在」判定。
ensure_liability_terminology() {
  if ! psql_mmh -v ON_ERROR_STOP=1 <<'SQL' >/dev/null 2>&1; then
DO $$
BEGIN
  IF to_regclass('public."DebtAgreement"') IS NOT NULL
     AND to_regclass('public."SettlementAgreement"') IS NULL THEN
    ALTER TABLE "DebtAgreement" RENAME TO "SettlementAgreement";
  END IF;
END
$$;

DO $$
BEGIN
  IF to_regclass('public."SettlementAgreement"') IS NOT NULL THEN
    IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'DebtAgreement_pkey') THEN
      ALTER TABLE "SettlementAgreement" RENAME CONSTRAINT "DebtAgreement_pkey" TO "SettlementAgreement_pkey";
    END IF;
    IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'DebtAgreement_accountId_fkey') THEN
      ALTER TABLE "SettlementAgreement" RENAME CONSTRAINT "DebtAgreement_accountId_fkey" TO "SettlementAgreement_accountId_fkey";
    END IF;
    IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'DebtAgreement_householdId_fkey') THEN
      ALTER TABLE "SettlementAgreement" RENAME CONSTRAINT "DebtAgreement_householdId_fkey" TO "SettlementAgreement_householdId_fkey";
    END IF;
    IF to_regclass('public."DebtAgreement_accountId_key"') IS NOT NULL THEN
      ALTER INDEX "DebtAgreement_accountId_key" RENAME TO "SettlementAgreement_accountId_key";
    END IF;
    IF to_regclass('public."DebtAgreement_householdId_dueDate_idx"') IS NOT NULL THEN
      ALTER INDEX "DebtAgreement_householdId_dueDate_idx" RENAME TO "SettlementAgreement_householdId_dueDate_idx";
    END IF;
  END IF;
END
$$;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_type WHERE typname = 'DebtDirection')
     AND NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'LiabilityDirection') THEN
    ALTER TYPE "DebtDirection" RENAME TO "LiabilityDirection";
  END IF;
END
$$;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'Account' AND column_name = 'debtDirection')
     AND NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'Account' AND column_name = 'liabilityDirection') THEN
    ALTER TABLE "Account" RENAME COLUMN "debtDirection" TO "liabilityDirection";
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'transactions' AND column_name = 'debtPrincipalAmount')
     AND NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'transactions' AND column_name = 'principalAmount') THEN
    ALTER TABLE "transactions" RENAME COLUMN "debtPrincipalAmount" TO "principalAmount";
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'transactions' AND column_name = 'debtInterestAmount')
     AND NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'transactions' AND column_name = 'interestAmount') THEN
    ALTER TABLE "transactions" RENAME COLUMN "debtInterestAmount" TO "interestAmount";
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'transactions' AND column_name = 'debtFeeAmount')
     AND NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'transactions' AND column_name = 'feeAmount') THEN
    ALTER TABLE "transactions" RENAME COLUMN "debtFeeAmount" TO "feeAmount";
  END IF;
END
$$;

UPDATE "transactions"
SET "source" = 'liability_' || substring("source" from 6)
WHERE "source" LIKE 'debt\_%' ESCAPE '\';

UPDATE "Institution" SET "type" = 'lender' WHERE "type" = 'debt';
SQL
    mmh_log "WARNING: liability terminology rename failed; schema sync may refuse to start on an upgraded database."
    return 1
  fi
  mmh_log "liability terminology rename complete (debt* -> liability*)."
  return 0
}

# 2026-10-07 贷款类别（LoanCategory）：表本身由 prisma db push 建，这里只做
# 「播种四个内置类别 + 存量贷款账户映射」，幂等（确定性 id + ON CONFLICT DO NOTHING）。
# 必须在 db push 之后执行，否则表还不存在。
ensure_loan_categories() {
  if ! psql_mmh -v ON_ERROR_STOP=1 <<'SQL' >/dev/null 2>&1; then
UPDATE "Account"
SET "loanType" = CASE WHEN "isConsumerLoan" = TRUE THEN 'consumer'::"LoanType" ELSE 'home'::"LoanType" END
WHERE "kind" = 'loan'::"AccountKind" AND "loanType" IS NULL;

INSERT INTO "LoanCategory" ("id", "householdId", "name", "baseType", "sortOrder", "isSystem", "isActive", "createdAt", "updatedAt")
SELECT
  'lc_' || h."id" || '_' || t.base_type,
  h."id",
  t.display_name,
  t.base_type::"LoanType",
  t.sort_order,
  TRUE,
  TRUE,
  CURRENT_TIMESTAMP,
  CURRENT_TIMESTAMP
FROM "Household" h
CROSS JOIN (
  VALUES
    ('房贷', 'home', 0),
    ('消费贷', 'consumer', 1),
    ('抵押贷', 'mortgage', 2),
    ('其他贷款', 'other', 3)
) AS t(display_name, base_type, sort_order)
ON CONFLICT ("id") DO NOTHING;

UPDATE "Account" a
SET "loanCategoryId" = 'lc_' || a."householdId" || '_' || a."loanType"::text
WHERE a."kind" = 'loan'::"AccountKind"
  AND a."loanCategoryId" IS NULL
  AND a."loanType" IS NOT NULL;
SQL
    mmh_log "WARNING: loan category backfill failed; continuing so MMH stays available."
    return 1
  fi
  mmh_log "loan category backfill complete."
  return 0
}

run_compat_migrations() {
  legacy_statement_category_rules="$(
    psql_mmh -tAc "SELECT CASE WHEN to_regclass('public.statement_category_rules') IS NULL THEN '0' ELSE '1' END" | tr -d '[:space:]'
  )"

  if [ "$legacy_statement_category_rules" = "1" ]; then
    mmh_log "migrating legacy statement category rules..."
    # Inlined from prisma/migrations/20260813_{add_statement_recognition_rules,
    # z_cleanup_statement_category_rule_institutions,zz_unify_statement_learning_rules},
  # which were removed when the migration floor moved to 0.1.52 (2026-09-18).
  # Docker images built before 2026-09-18 rely on the prisma/migrations copies.
  if psql_mmh -v ON_ERROR_STOP=1 <<'SQL'; then
CREATE TABLE IF NOT EXISTS "statement_recognition_rules" (
  "id" TEXT NOT NULL,
  "householdId" TEXT NOT NULL,
  "targetType" TEXT NOT NULL,
  "transactionType" TEXT NOT NULL DEFAULT 'any',
  "keyword" TEXT NOT NULL,
  "normalizedKeyword" TEXT NOT NULL,
  "categoryId" TEXT,
  "categoryName" TEXT,
  "institutionId" TEXT,
  "institutionName" TEXT,
  "fieldName" TEXT,
  "source" TEXT NOT NULL DEFAULT 'system_default',
  "priority" INTEGER NOT NULL DEFAULT 100,
  "isActive" BOOLEAN NOT NULL DEFAULT true,
  "hitCount" INTEGER NOT NULL DEFAULT 0,
  "lastSeenAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "statement_recognition_rules_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "statement_recognition_rules_householdId_fkey" FOREIGN KEY ("householdId") REFERENCES "Household"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "statement_recognition_rules_categoryId_fkey" FOREIGN KEY ("categoryId") REFERENCES "Category"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "statement_recognition_rules_institutionId_fkey" FOREIGN KEY ("institutionId") REFERENCES "Institution"("id") ON DELETE SET NULL ON UPDATE CASCADE
);

ALTER TABLE "statement_recognition_rules"
  ADD COLUMN IF NOT EXISTS "fieldName" TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS "statement_recognition_rules_householdId_targetType_transactionType_normalizedKeyword_key"
  ON "statement_recognition_rules"("householdId", "targetType", "transactionType", "normalizedKeyword");

CREATE INDEX IF NOT EXISTS "statement_recognition_rules_householdId_targetType_idx"
  ON "statement_recognition_rules"("householdId", "targetType");

CREATE INDEX IF NOT EXISTS "statement_recognition_rules_categoryId_idx"
  ON "statement_recognition_rules"("categoryId");

CREATE INDEX IF NOT EXISTS "statement_recognition_rules_institutionId_idx"
  ON "statement_recognition_rules"("institutionId");

CREATE INDEX IF NOT EXISTS "statement_recognition_rules_isActive_idx"
  ON "statement_recognition_rules"("isActive");

UPDATE "statement_category_rules"
SET
  "counterpartyInstitutionName" = NULL,
  "paymentChannelName" = NULL,
  "updatedAt" = CURRENT_TIMESTAMP
WHERE "source" = 'system_default'
  AND ("counterpartyInstitutionName" IS NOT NULL OR "paymentChannelName" IS NOT NULL);

WITH legacy_category_rules AS (
  SELECT
    'recog_legacy_' || "id" AS "id",
    "householdId",
    "type",
    TRIM(
      CASE
        WHEN POSITION('有限责任公司' IN "matchText") > 0 THEN SUBSTRING("matchText" FROM 1 FOR POSITION('有限责任公司' IN "matchText") - 1)
        WHEN POSITION('股份有限公司' IN "matchText") > 0 THEN SUBSTRING("matchText" FROM 1 FOR POSITION('股份有限公司' IN "matchText") - 1)
        WHEN POSITION('集团有限公司' IN "matchText") > 0 THEN SUBSTRING("matchText" FROM 1 FOR POSITION('集团有限公司' IN "matchText") - 1)
        WHEN POSITION('有限公司' IN "matchText") > 0 THEN SUBSTRING("matchText" FROM 1 FOR POSITION('有限公司' IN "matchText") - 1)
        ELSE "matchText"
      END
    ) AS "keyword",
    TRIM(
      CASE
        WHEN POSITION('有限责任公司' IN "normalizedText") > 0 THEN SUBSTRING("normalizedText" FROM 1 FOR POSITION('有限责任公司' IN "normalizedText") - 1)
        WHEN POSITION('股份有限公司' IN "normalizedText") > 0 THEN SUBSTRING("normalizedText" FROM 1 FOR POSITION('股份有限公司' IN "normalizedText") - 1)
        WHEN POSITION('集团有限公司' IN "normalizedText") > 0 THEN SUBSTRING("normalizedText" FROM 1 FOR POSITION('集团有限公司' IN "normalizedText") - 1)
        WHEN POSITION('有限公司' IN "normalizedText") > 0 THEN SUBSTRING("normalizedText" FROM 1 FOR POSITION('有限公司' IN "normalizedText") - 1)
        ELSE "normalizedText"
      END
    ) AS "normalizedKeyword",
    "categoryId",
    "categoryName",
    "source",
    CASE WHEN "source" = 'system_default' THEN 100 ELSE 230 END AS "priority",
    "hitCount",
    "lastSeenAt",
    "createdAt",
    "updatedAt"
  FROM "statement_category_rules"
  WHERE "type" IN ('income', 'expense')
    AND "categoryName" IS NOT NULL
    AND "matchText" IS NOT NULL
    AND "normalizedText" IS NOT NULL
)
INSERT INTO "statement_recognition_rules" (
  "id", "householdId", "targetType", "transactionType", "keyword", "normalizedKeyword",
  "categoryId", "categoryName", "institutionId", "institutionName", "fieldName", "source", "priority",
  "isActive", "hitCount", "lastSeenAt", "createdAt", "updatedAt"
)
SELECT
  "id", "householdId", 'category', "type", "keyword", "normalizedKeyword",
  "categoryId", "categoryName", NULL, NULL, NULL, "source", "priority",
  true, "hitCount", "lastSeenAt", "createdAt", "updatedAt"
FROM legacy_category_rules
WHERE "keyword" <> ''
  AND "normalizedKeyword" <> ''
ON CONFLICT ("householdId", "targetType", "transactionType", "normalizedKeyword")
DO UPDATE SET
  "categoryId" = EXCLUDED."categoryId",
  "categoryName" = EXCLUDED."categoryName",
  "source" = EXCLUDED."source",
  "priority" = GREATEST("statement_recognition_rules"."priority", EXCLUDED."priority"),
  "isActive" = true,
  "hitCount" = "statement_recognition_rules"."hitCount" + EXCLUDED."hitCount",
  "lastSeenAt" = GREATEST(COALESCE("statement_recognition_rules"."lastSeenAt", EXCLUDED."lastSeenAt"), COALESCE(EXCLUDED."lastSeenAt", "statement_recognition_rules"."lastSeenAt")),
  "updatedAt" = CURRENT_TIMESTAMP,
  "keyword" = EXCLUDED."keyword";

CREATE TEMP TABLE "_mmh_statement_keyword_cleanup" AS
SELECT
  "id",
  "householdId",
  "targetType",
  "transactionType",
  TRIM(
    CASE
      WHEN POSITION('有限责任公司' IN "keyword") > 0 THEN SUBSTRING("keyword" FROM 1 FOR POSITION('有限责任公司' IN "keyword") - 1)
      WHEN POSITION('股份有限公司' IN "keyword") > 0 THEN SUBSTRING("keyword" FROM 1 FOR POSITION('股份有限公司' IN "keyword") - 1)
      WHEN POSITION('集团有限公司' IN "keyword") > 0 THEN SUBSTRING("keyword" FROM 1 FOR POSITION('集团有限公司' IN "keyword") - 1)
      WHEN POSITION('有限公司' IN "keyword") > 0 THEN SUBSTRING("keyword" FROM 1 FOR POSITION('有限公司' IN "keyword") - 1)
      ELSE "keyword"
    END
  ) AS "keyword",
  TRIM(
    CASE
      WHEN POSITION('有限责任公司' IN "normalizedKeyword") > 0 THEN SUBSTRING("normalizedKeyword" FROM 1 FOR POSITION('有限责任公司' IN "normalizedKeyword") - 1)
      WHEN POSITION('股份有限公司' IN "normalizedKeyword") > 0 THEN SUBSTRING("normalizedKeyword" FROM 1 FOR POSITION('股份有限公司' IN "normalizedKeyword") - 1)
      WHEN POSITION('集团有限公司' IN "normalizedKeyword") > 0 THEN SUBSTRING("normalizedKeyword" FROM 1 FOR POSITION('集团有限公司' IN "normalizedKeyword") - 1)
      WHEN POSITION('有限公司' IN "normalizedKeyword") > 0 THEN SUBSTRING("normalizedKeyword" FROM 1 FOR POSITION('有限公司' IN "normalizedKeyword") - 1)
      ELSE "normalizedKeyword"
    END
  ) AS "normalizedKeyword",
  "hitCount"
FROM "statement_recognition_rules"
WHERE "keyword" LIKE '%有限公司%'
   OR "normalizedKeyword" LIKE '%有限公司%';

UPDATE "statement_recognition_rules" AS target
SET
  "hitCount" = target."hitCount" + source."hitCount",
  "updatedAt" = CURRENT_TIMESTAMP
FROM "_mmh_statement_keyword_cleanup" AS source
WHERE target."householdId" = source."householdId"
  AND target."targetType" = source."targetType"
  AND target."transactionType" = source."transactionType"
  AND target."normalizedKeyword" = source."normalizedKeyword"
  AND target."id" <> source."id";

DELETE FROM "statement_recognition_rules" AS original
USING "_mmh_statement_keyword_cleanup" AS source
WHERE original."id" = source."id"
  AND EXISTS (
    SELECT 1
    FROM "statement_recognition_rules" AS target
    WHERE target."householdId" = source."householdId"
      AND target."targetType" = source."targetType"
      AND target."transactionType" = source."transactionType"
      AND target."normalizedKeyword" = source."normalizedKeyword"
      AND target."id" <> source."id"
  );

UPDATE "statement_recognition_rules" AS target
SET
  "keyword" = source."keyword",
  "normalizedKeyword" = source."normalizedKeyword",
  "updatedAt" = CURRENT_TIMESTAMP
FROM "_mmh_statement_keyword_cleanup" AS source
WHERE target."id" = source."id"
  AND source."keyword" <> ''
  AND source."normalizedKeyword" <> '';

DROP TABLE "_mmh_statement_keyword_cleanup";

DROP TABLE IF EXISTS "statement_category_rules";
SQL
    mmh_log "legacy statement category rules migrated."
    else
      mmh_log "WARNING: legacy statement category rules migration failed; continuing so MMH stays available."
    fi
  fi

  migrate_debt_agreement_rekey
  migrate_deposit_maturity_anniversary
  migrate_fund_cash_leg_accounts
}

until pg_isready -h "$PGHOST" -U "$PGUSER" -d "$PGDATABASE"; do
  mmh_log "waiting for postgres..."
  sleep 1
done

mmh_log "postgres ready, checking database schema..."

ensure_session_secret
ensure_password_reset_secret

get_build_version() {
  node -p "require('./package.json').version" 2>/dev/null || true
}

# Downgrade protection: refuse to start when the database was last written by
# a newer MMH image. Running an older binary against a newer schema makes
# "prisma db push" drop the newer columns and lose data.
ensure_schema_meta_table() {
  # The _mmh_schema_meta table MUST stay declared in prisma/schema.prisma
  # (model MmhSchemaMeta). "prisma db push" silently drops tables it does not
  # own; in 0.1.60-0.1.63 the DDL-only table was dropped on every boot, which
  # disabled downgrade protection for every Docker database.
  local err_file
  err_file="$(mktemp "${TMPDIR:-/tmp}/mmh-schema-meta-err.XXXXXX")"
  attempt=1
  while [ "$attempt" -le 3 ]; do
    if psql_mmh -v ON_ERROR_STOP=1 -c 'CREATE TABLE IF NOT EXISTS "_mmh_schema_meta" ("key" TEXT PRIMARY KEY, "value" TEXT NOT NULL);' >"$err_file" 2>&1; then
      rm -f "$err_file"
      return 0
    fi
    mmh_log "WARNING: schema meta table ensure attempt $attempt failed; retrying in 2s... (psql: $(head -n 1 "$err_file" | tr -d '\n'))"
    sleep 2
    attempt=$((attempt + 1))
  done
  rm -f "$err_file"
  mmh_log "WARNING: could not ensure _mmh_schema_meta table after retries; skipping schema downgrade protection check."
  return 1
}

refuse_if_schema_newer() {
  build_version="$(get_build_version)"
  if [ -z "$build_version" ]; then
    mmh_log "WARNING: could not determine image version; skipping schema downgrade protection check."
    return 0
  fi
  if ! ensure_schema_meta_table; then
    return 0
  fi
  stored_version="$(psql_mmh -tAc "SELECT value FROM \"_mmh_schema_meta\" WHERE key = 'schema_version'" | tr -d '[:space:]')"
  if [ -z "$stored_version" ]; then
    mmh_log "no schema version marker found (fresh or pre-guard database); will record $build_version after schema sync."
    return 0
  fi
  newest="$(printf '%s\n%s\n' "$stored_version" "$build_version" | sort -V | tail -n 1)"
  if [ "$newest" = "$stored_version" ] && [ "$stored_version" != "$build_version" ]; then
    mmh_log "REFUSING TO START: the database was last written by MMH $stored_version, which is newer than this image ($build_version)."
    mmh_log "Running an older image against a newer schema can drop columns and lose data. Deploy an image >= $stored_version or restore a database backup."
    exit 78
  fi
}

record_schema_version() {
  recorded_version="$1"
  local err_file
  err_file="$(mktemp "${TMPDIR:-/tmp}/mmh-schema-version-err.XXXXXX")"
  attempt=1
  while [ "$attempt" -le 3 ]; do
    if psql_mmh -v ON_ERROR_STOP=1 -c "INSERT INTO \"_mmh_schema_meta\" (\"key\", \"value\") VALUES ('schema_version', '$recorded_version') ON CONFLICT (\"key\") DO UPDATE SET \"value\" = EXCLUDED.\"value\";" >"$err_file" 2>&1; then
      rm -f "$err_file"
      mmh_log "recorded schema version $recorded_version"
      return 0
    fi
    mmh_log "WARNING: schema version record attempt $attempt failed; retrying in 2s... (psql: $(head -n 1 "$err_file" | tr -d '\n'))"
    sleep 2
    attempt=$((attempt + 1))
  done
  rm -f "$err_file"
  mmh_log "WARNING: could not record schema version after retries; downgrade protection cannot trigger for this database."
  mmh_log "WARNING: without the marker a DOWN-graded image cannot be detected. Re-run this image or record it manually:"
  mmh_log "  INSERT INTO \"_mmh_schema_meta\" (\"key\", \"value\") VALUES ('schema_version', '$recorded_version');"
  return 1
}

read_schema_version() {
  if ! ensure_schema_meta_table; then
    return 0
  fi
  psql_mmh -tAc "SELECT value FROM \"_mmh_schema_meta\" WHERE key = 'schema_version'" | tr -d '[:space:]'
}

ensure_auth_version_column() {
  # Fresh databases have no "User" table yet; prisma db push below creates
  # it with the column already defined. Pre-check so a missing table is a
  # silent no-op instead of a misleading warning.
  local user_table
  user_table="$(psql_mmh -tAc "SELECT to_regclass('public.\"User\"') IS NOT NULL;" 2>/dev/null | tr -d '[:space:]')"
  if [ "$user_table" != "t" ]; then
    return 0
  fi
  if psql_mmh -v ON_ERROR_STOP=1 -c 'ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "authVersion" INTEGER NOT NULL DEFAULT 1;' >/dev/null 2>&1; then
    mmh_log "ensured User.authVersion column"
    return 0
  fi
  mmh_log "WARNING: could not ensure User.authVersion column; login may return 503 until schema sync succeeds."
  return 1
}

ensure_account_balance_recomputed_at_column() {
  # The balance maintenance code reads Account.balanceRecomputedAt on every
  # account read. Fresh databases get the column from prisma db push below;
  # pre-check so a missing Account table is a silent no-op.
  local account_table
  account_table="$(psql_mmh -tAc "SELECT to_regclass('public.\"Account\"') IS NOT NULL;" 2>/dev/null | tr -d '[:space:]')"
  if [ "$account_table" != "t" ]; then
    return 0
  fi
  if psql_mmh -v ON_ERROR_STOP=1 -c 'ALTER TABLE "Account" ADD COLUMN IF NOT EXISTS "balanceRecomputedAt" TIMESTAMP(3);' >/dev/null 2>&1; then
    mmh_log "ensured Account.balanceRecomputedAt column"
    return 0
  fi
  mmh_log "WARNING: could not ensure Account.balanceRecomputedAt column; account balances may fall back to the cached value until schema sync succeeds."
  return 1
}

ensure_voucher_account_outflow() {
  # 2026-12-16 券 / 包收入腿（source=voucher）归属从到达账户改为资金流出账户：
  # 收入报表 / 全部收支按 accountId 归户，券包算作付款账户的收入。以
  # voucherSourceEntryId 指向的主交易为准，只更新归属不同的行（幂等）。
  # Fresh databases have no transactions table yet (prisma db push runs below);
  # old databases upgrading from before voucher columns have no voucher rows.
  local ready
  ready="$(psql_mmh -tAc "SELECT CASE WHEN to_regclass('public.transactions') IS NOT NULL AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'transactions' AND column_name = 'voucherSourceEntryId') THEN '1' ELSE '0' END" 2>/dev/null | tr -d '[:space:]')"
  if [ "$ready" != "1" ]; then
    return 0
  fi
  if psql_mmh -v ON_ERROR_STOP=1 <<'SQL'; then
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
SQL
    mmh_log "ensured voucher income legs are attributed to the outflow account"
    return 0
  fi
  mmh_log "WARNING: could not re-attribute voucher income legs to the outflow account; continuing."
  return 1
}

ensure_posted_at_backfill() {
  # 2026-12-16 入账日期（postedAt）落库兜底：未填 postedAt 的历史行回填为交易日期 date
  # （写库侧已统一保证 postedAt 缺失时按 date 落库；幂等）。
  # Fresh databases have no transactions table yet (prisma db push runs below).
  local ready
  ready="$(psql_mmh -tAc "SELECT CASE WHEN to_regclass('public.transactions') IS NOT NULL AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'transactions' AND column_name = 'postedAt') THEN '1' ELSE '0' END" 2>/dev/null | tr -d '[:space:]')"
  if [ "$ready" != "1" ]; then
    return 0
  fi
  if psql_mmh -v ON_ERROR_STOP=1 -c 'UPDATE "transactions" SET "postedAt" = "date" WHERE "postedAt" IS NULL AND "date" IS NOT NULL;' >/dev/null 2>&1; then
    mmh_log "ensured transactions.postedAt falls back to date"
    return 0
  fi
  mmh_log "WARNING: could not backfill transactions.postedAt from date; continuing."
  return 1
}

ensure_allow_foreign_currency_backfill() {
  # 2026-12-22 多币种开关泛化：Docker 通道走 prisma db push（不跑 prisma/migrations），
  # 而 0.2.06 的库没有 allowForeignCurrency 列。直接 db push 会按新 schema 以
  # DEFAULT false 加列，把存量现金/信用卡以及历史多币种父/子账户一起关掉。
  # 这里只在列缺失（本次升级）时补列并回填：现金/信用卡与父/子账户开启，其余关闭；
  # 列已存在则直接返回，避免每次重启覆盖用户在设置页手动改过的开关。
  # 注意调用顺序：UPDATE 用到 Account.parentId / isAggregate，0.1.52 的库还没有这两列
  # （0.1.75 才加），所以必须排在 ensure_account_parent_unique 之后，否则 UPDATE 报
  # 列不存在、回填被跳过，随后 push 按 DEFAULT false 加列，存量账户全部失去多币种。
  # Fresh databases have no Account table yet (prisma db push runs below).
  local state
  state="$(psql_mmh -tAc "SELECT CASE WHEN to_regclass('public.\"Account\"') IS NULL THEN 'no_table' WHEN EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'Account' AND column_name = 'allowForeignCurrency') THEN 'has_column' ELSE 'missing_column' END" 2>/dev/null | tr -d '[:space:]')"
  if [ "$state" != "missing_column" ]; then
    return 0
  fi
  if psql_mmh -1 -v ON_ERROR_STOP=1 <<'SQL' >/dev/null 2>&1; then
ALTER TABLE "Account" ADD COLUMN "allowForeignCurrency" BOOLEAN NOT NULL DEFAULT false;
UPDATE "Account"
   SET "allowForeignCurrency" = true
 WHERE "kind"::text IN ('cash', 'bank_credit')
    OR "isAggregate" = true
    OR "parentId" IS NOT NULL;
SQL
    mmh_log "ensured Account.allowForeignCurrency column and backfilled defaults"
    return 0
  fi
  mmh_log "WARNING: could not ensure Account.allowForeignCurrency backfill; continuing so MMH stays available."
  return 1
}

ensure_unique_index() {
  # Idempotent pre-creation of an additive unique constraint, so `prisma db
  # push` never has to plan it. Shared by every ensure_*_unique function below
  # because this failure mode repeats with every new @unique / @@unique.
  #
  # Why pre-creating matters: prisma db push prints the SAME
  # "There might be data loss" warning for "add a unique constraint" as it
  # does for a destructive drop, then exits 1 without --accept-data-loss.
  # push_would_change_existing_data() reads that warning as destructive and
  # exits 78, so the container crash-loops instead of upgrading
  # (migration-failure-ledger section 23, 2026-09-29).
  #
  # $1 table, $2 column DDL (nullable, may be empty), $3 unique index DDL.
  # A missing table is a silent no-op: on a fresh database prisma db push
  # creates it with every constraint already in place.
  local table="$1" column_ddl="${2:-}" index_ddl="$3"
  local table_exists
  table_exists="$(psql_mmh -tAc "SELECT to_regclass('public.\"${table}\"') IS NOT NULL;" 2>/dev/null | tr -d '[:space:]')"
  if [ "$table_exists" != "t" ]; then
    return 0
  fi
  if psql_mmh -v ON_ERROR_STOP=1 -c "${column_ddl}${index_ddl}" >/dev/null 2>&1; then
    return 0
  fi
  return 1
}

ensure_reimbursement_payment_tx_unique() {
  # 0.1.66 added Reimbursement.paymentTxRecordId String? @unique. The
  # reimbursements table already exists in every image since v0.1.60
  # (v0.1.52 has none), so without this the 0.1.66 push planned the column and
  # its unique constraint together and was refused. The column must stay
  # nullable: the app writes NULL for reimbursements with no payment yet.
  if ensure_unique_index "reimbursements" \
    'ALTER TABLE "reimbursements" ADD COLUMN IF NOT EXISTS "paymentTxRecordId" TEXT;' \
    'CREATE UNIQUE INDEX IF NOT EXISTS "reimbursements_paymentTxRecordId_key" ON "reimbursements"("paymentTxRecordId");'; then
    mmh_log "ensured Reimbursement.paymentTxRecordId column and unique index"
    return 0
  fi
  mmh_log "WARNING: could not ensure Reimbursement.paymentTxRecordId unique index; schema sync may refuse to start on an upgraded database."
  return 1
}

ensure_user_household_fn_uid_unique() {
  # 0.1.67 added User.fnosUid String? plus @@unique([householdId, fnosUid]).
  # Measured on a 0.1.66 database, the unassisted push printed exactly one
  # bullet - "A unique constraint covering the columns [householdId,fnosUid]
  # on the table User will be added" - and was refused, so 0.1.66 -> 0.1.67
  # would have failed on every existing Docker host. Existing rows all get a
  # NULL fnosUid, and PostgreSQL treats NULLs as distinct in a unique index,
  # so pre-creating the index cannot fail on legacy data.
  if ensure_unique_index "User" \
    'ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "fnosUid" TEXT;' \
    'CREATE UNIQUE INDEX IF NOT EXISTS "User_householdId_fnosUid_key" ON "User"("householdId","fnosUid");'; then
    mmh_log "ensured User.householdId/fnosUid unique index"
    return 0
  fi
  mmh_log "WARNING: could not ensure User.householdId/fnosUid unique index; schema sync may refuse to start on an upgraded database."
  return 1
}

ensure_account_parent_unique() {
  # 0.1.75 added Account.parentId / Account.isAggregate plus
  # @@unique([parentId, currency]). The Account table exists in every image
  # since v0.1.52, so an unassisted push plans "A unique constraint covering the
  # columns [parentId,currency] ... will be added" and
  # push_would_change_existing_data() refuses to start (the same failure class
  # as 0.1.66 and 0.1.67). Every legacy row keeps parentId NULL and PostgreSQL
  # treats NULLs as distinct, so pre-creating the index cannot collide.
  if ensure_unique_index "Account" \
    'ALTER TABLE "Account" ADD COLUMN IF NOT EXISTS "parentId" TEXT; ALTER TABLE "Account" ADD COLUMN IF NOT EXISTS "isAggregate" BOOLEAN NOT NULL DEFAULT false;' \
    'CREATE UNIQUE INDEX IF NOT EXISTS "Account_parentId_currency_key" ON "Account"("parentId","currency"); CREATE INDEX IF NOT EXISTS "Account_parentId_idx" ON "Account"("parentId");'; then
    mmh_log "ensured Account.parentId/isAggregate columns and unique index"
    return 0
  fi
  mmh_log "WARNING: could not ensure Account.parentId/currency unique index; schema sync may refuse to start on an upgraded database."
  return 1
}

ensure_category_type_name_unique() {
  # 0.1.82 把 Category 的唯一性从 (householdId,name) 放宽到
  # (householdId,type,name)：收入与支出是两棵独立的分类树。
  # SQLite 通道（fnOS / 群晖 / 桌面）由迁移 20261105_category_name_per_type 处理，
  # Docker 通道走 prisma db push，必须在这里预先改索引。
  # 不预处理时，升级库上的 push 只打印一条 bullet
  #   "A unique constraint covering the columns [householdId,type,name] on the
  #    table Category will be added"
  # 然后以 "Use the --accept-data-loss flag" 退出 1，重试 4 次后 exit 78。
  # 2026-11-05 v0.1.82 的 Docker 升级模拟就是这么红的（fresh-install 反而 PASS，
  # 因为空库没有旧索引要替换）。
  # 新索引比旧索引宽松，旧约束已保证 (householdId,name) 唯一，故不可能冲突；
  # 旧索引必须同时删掉，否则同一约束留两套索引，push 仍会规划删除。
  if ensure_unique_index "Category" \
    '' \
    'DROP INDEX IF EXISTS "Category_householdId_name_key"; CREATE UNIQUE INDEX IF NOT EXISTS "Category_householdId_type_name_key" ON "Category"("householdId","type","name");'; then
    mmh_log "ensured Category unique index is (householdId,type,name)"
    return 0
  fi
  mmh_log "WARNING: could not ensure Category.householdId/type/name unique index; schema sync may refuse to start on an upgraded database."
  return 1
}

ensure_bill_override_currency_unique() {
  # 0.2.07 信用卡账单按币种分开：BillOverride 新增 currency 列，唯一键从
  # (accountId, statementMonth) 扩成 (accountId, statementMonth, currency)。
  # 0.2.06 与 0.1.52 的库都已有 BillOverride 与旧唯一索引
  # BillOverride_accountId_statementMonth_key。不预处理时，升级库上的 push 只打印
  #   "A unique constraint covering the columns [accountId,statementMonth,currency]
  #    on the table BillOverride will be added"
  # 然后以 "Use the --accept-data-loss flag" 退出 1，重试 4 次后 exit 78
  # （2026-12-22 preflight-docker-upgrade 实测 0.2.06 / 0.1.52 -> 0.2.07 均红）。
  # 新索引比旧索引宽松，旧约束已保证 (accountId, statementMonth) 唯一，不会冲突；
  # 旧索引必须同时删掉，否则同一约束留两套索引，push 仍会规划删除。
  if ensure_unique_index "BillOverride" \
    "ALTER TABLE \"BillOverride\" ADD COLUMN IF NOT EXISTS \"currency\" TEXT NOT NULL DEFAULT 'CNY'; ALTER TABLE \"BillOverride\" ADD COLUMN IF NOT EXISTS \"previousBalance\" DECIMAL(18, 2); ALTER TABLE \"BillOverride\" ADD COLUMN IF NOT EXISTS \"paidAmount\" DECIMAL(18, 2); ALTER TABLE \"BillOverride\" ADD COLUMN IF NOT EXISTS \"newCharges\" DECIMAL(18, 2); ALTER TABLE \"BillOverride\" ADD COLUMN IF NOT EXISTS \"adjustments\" DECIMAL(18, 2); ALTER TABLE \"BillOverride\" ADD COLUMN IF NOT EXISTS \"interest\" DECIMAL(18, 2);" \
    'DROP INDEX IF EXISTS "BillOverride_accountId_statementMonth_key"; CREATE UNIQUE INDEX IF NOT EXISTS "BillOverride_accountId_statementMonth_currency_key" ON "BillOverride"("accountId","statementMonth","currency");'; then
    mmh_log "ensured BillOverride.currency column and unique index"
    return 0
  fi
  mmh_log "WARNING: could not ensure BillOverride accountId/statementMonth/currency unique index; schema sync may refuse to start on an upgraded database."
  return 1
}

ensure_sponsor_tip_intent_link_unique() {
  # 0.2.07 赞赏记录关联 tip-server 的 intent：SponsorTipIntent 新增
  # confirmedAt / tipIntentId 与 @@unique([tipIntentId])。该表在 0.2.06 已存在，
  # 不预先建索引的话 push 会打印
  #   "A unique constraint covering the columns [tipIntentId] on the table
  #    SponsorTipIntent will be added"
  # 并以 "Use the --accept-data-loss flag" 退出 1（2026-12-22 preflight 实测
  # 0.2.06 -> 0.2.07 红；0.1.52 没有这张表，push 直接新建所以不触发）。
  # 存量行的 tipIntentId 全为 NULL，PostgreSQL 把 NULL 视为互不相同，不会冲突。
  if ensure_unique_index "SponsorTipIntent" \
    'ALTER TABLE "SponsorTipIntent" ADD COLUMN IF NOT EXISTS "confirmedAt" TIMESTAMP(3); ALTER TABLE "SponsorTipIntent" ADD COLUMN IF NOT EXISTS "tipIntentId" TEXT;' \
    'CREATE UNIQUE INDEX IF NOT EXISTS "SponsorTipIntent_tipIntentId_key" ON "SponsorTipIntent"("tipIntentId");'; then
    mmh_log "ensured SponsorTipIntent.tipIntentId column and unique index"
    return 0
  fi
  mmh_log "WARNING: could not ensure SponsorTipIntent.tipIntentId unique index; schema sync may refuse to start on an upgraded database."
  return 1
}

list_prisma_copy_tables() {
  psql_mmh -tAc "SELECT quote_ident(n.nspname) || '.' || quote_ident(c.relname) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relname ~* '_copy';"
}

drop_empty_prisma_copy_tables() {
  tables="$(list_prisma_copy_tables || true)"
  [ -n "$tables" ] || return 0
  for table in $tables; do
    row_count="$(psql_mmh -tAc "SELECT COUNT(*) FROM ${table}" | tr -d '[:space:]')"
    if [ "$row_count" = "0" ]; then
      mmh_log "dropping empty Prisma leftover table ${table}"
      if ! psql_mmh -v ON_ERROR_STOP=1 -c "DROP TABLE IF EXISTS ${table};" >/dev/null 2>&1; then
        mmh_log "WARNING: could not drop empty leftover table ${table}"
      fi
    else
      mmh_log "WARNING: leaving nonempty Prisma leftover table ${table} (${row_count:-unknown} rows); refusing to drop it."
    fi
  done
}

has_nonempty_prisma_copy_tables() {
  tables="$(list_prisma_copy_tables || true)"
  [ -n "$tables" ] || return 1
  for table in $tables; do
    row_count="$(psql_mmh -tAc "SELECT COUNT(*) FROM ${table}" | tr -d '[:space:]')"
    case "$row_count" in
      ""|0) ;;
      *) return 0 ;;
    esac
  done
  return 1
}

push_would_change_existing_data() {
  # Classify by the destructive *bullets*, never by the warning header.
  # prisma db push prints "There might be data loss when applying the changes:"
  # for purely additive @unique / @@unique constraints too, and its hint line
  # tells you to pass --accept-data-loss for both. Matching those strings (the
  # original implementation) therefore reported a harmless "add a unique
  # constraint" as data loss. Measured bullets:
  #   benign     : A unique constraint covering the columns [...] will be added.
  #   destructive: You are about to drop the `x` table, which is not empty (N rows).
  # (migration-failure-ledger section 23, 2026-09-29.)
  grep -Eq "about to drop|will be dropped|would be dropped|would be recreated|which is not empty|which still contains|non-null values|it is not possible to execute this step|dropped_variants|invalid input value for enum" "$1"
}

# 「库 → 镜像 schema」的差异种类：决定版本号相同时能不能跳过 push。
# 只看版本号相等是不够的 —— 0.1.78 曾有一支「版本号已经写成 0.1.78、schema 里
# 还没有 HouseholdPreference.detailWindowYears」的构建，它把 schema_version 记成
# 0.1.78 之后，正式 0.1.78 启动就跳过 push，列永远补不上，页面直接
# P2022 ColumnNotFound（2026-10-27 用户升级报错）。四种结果四种处置：
#   NONE        库与镜像一致          -> 跳过（保留原来的快启动路径）
#   ADDITIVE    只差补列 / 补表        -> 照常 push，这正是要修的故障
#   DESTRUCTIVE 镜像会删改库里的对象    -> 保持跳过。这类差异通常是用户库里遗留的
#               备份表（_bak_*）或更高版本镜像写过的对象；真去 push 会被
#               push_would_change_existing_data 拦成 exit 78，容器直接起不来，
#               比「少一列」更难恢复。
#   UNKNOWN     拿不到差异            -> 保守跳过，日志写明无法验证。
SCHEMA_DRIFT_NONE=0
SCHEMA_DRIFT_ADDITIVE=1
SCHEMA_DRIFT_DESTRUCTIVE=2
SCHEMA_DRIFT_UNKNOWN=3

schema_drift_kind() {
  local out err statements
  out="$(mktemp "${TMPDIR:-/tmp}/mmh-schema-drift.XXXXXX")"
  err="$(mktemp "${TMPDIR:-/tmp}/mmh-schema-drift-err.XXXXXX")"
  # stderr 必须单独收：Prisma CLI 把 "Loaded Prisma config from ..." /
  # "Prisma schema loaded from ..." 这类提示写到 stderr。之前用 2>&1 合并，
  # 这些提示行被当成 SQL 语句，导致空差异也判成 ADDITIVE —— 每次重启都白跑
  # 一遍 prisma db push，且永不打印 "skipping prisma db push"（2026-10-30
  # 升级演练第二次启动超时，就是被这行假差异卡住）。
  if ! ./node_modules/.bin/prisma migrate diff \
    --from-config-datasource \
    --to-schema prisma/schema.prisma \
    --script >"$out" 2>"$err"; then
    mmh_log "WARNING: prisma migrate diff failed: $(head -n 2 "$err" | tr '\n' ' ')"
    rm -f "$out" "$err"
    return "$SCHEMA_DRIFT_UNKNOWN"
  fi
  rm -f "$err"
  # 空差异时 Prisma 只打印一行注释（-- This is an empty migration.），
  # 所以「没有语句」= 一致。再把 CLI 日志行滤掉，防止 Prisma 版本变更后
  # 把这些提示改到 stdout 又制造一次假 ADDITIVE。
  statements="$(grep -Ev '^[[:space:]]*(--.*)?$' "$out" | grep -Ev '^(Loaded|Prisma|Environment variables loaded)' || true)"
  rm -f "$out"
  if [ -z "$statements" ]; then
    return "$SCHEMA_DRIFT_NONE"
  fi
  if printf '%s\n' "$statements" | grep -Eqi 'DROP |TRUNCATE |SET DATA TYPE|SET NOT NULL'; then
    return "$SCHEMA_DRIFT_DESTRUCTIVE"
  fi
  return "$SCHEMA_DRIFT_ADDITIVE"
}

should_skip_schema_push() {
  build_version="$(get_build_version)"
  stored_version="$(read_schema_version || true)"
  drop_empty_prisma_copy_tables
  if [ -n "$build_version" ] && [ -n "$stored_version" ] && [ "$stored_version" = "$build_version" ]; then
    drift_kind="$SCHEMA_DRIFT_NONE"
    schema_drift_kind || drift_kind=$?
    case "$drift_kind" in
      "$SCHEMA_DRIFT_ADDITIVE")
        mmh_log "schema_version is $build_version but the database still lacks additive changes from this image; running prisma db push to converge."
        ;;
      "$SCHEMA_DRIFT_DESTRUCTIVE")
        mmh_log "WARNING: schema_version is $build_version, but this image would drop or rewrite existing database objects; skipping prisma db push so the container can start. If pages report missing columns, reconcile the schema by hand and record the version again."
        return 0
        ;;
      "$SCHEMA_DRIFT_UNKNOWN")
        mmh_log "WARNING: could not verify schema drift (prisma migrate diff failed); trusting schema_version $build_version and skipping prisma db push."
        return 0
        ;;
      *)
        mmh_log "schema already at $build_version; skipping prisma db push."
        return 0
        ;;
    esac
  fi
  if has_nonempty_prisma_copy_tables; then
    mmh_log "ERROR: nonempty Prisma leftover copy tables exist; refusing to run schema sync to avoid dropping user data or running out of memory."
    mmh_log "ERROR: MMH will not start until those leftover tables are reviewed. Existing data was not dropped."
    exit 78
  fi
  return 1
}

refuse_if_schema_newer
run_compat_migrations
# 2026-10-06 口径定版：debt* → liability* 必须在 prisma db push 之前完成，
# 否则 push 会按「删旧列 / 建新列」执行并丢掉本金与利息数据。
ensure_liability_terminology || true
# Best effort by design: if the function still fails (e.g. a transient DB
# error), swallow the status. Under `set -e` a top-level failing call would
# kill the entrypoint before the schema sync ever runs (the fresh-install
# crash loop shipped in 0.1.63).
ensure_auth_version_column || true
ensure_account_balance_recomputed_at_column || true
ensure_voucher_account_outflow || true
ensure_posted_at_backfill || true
# Additive-only @unique / @@unique constraints must be pre-created here:
# prisma db push prints the same "There might be data loss" warning for
# "add a unique constraint" as for a destructive drop, and the guard below
# refuses to start on either (migration-failure-ledger section 23). Every new
# unique constraint on an existing table needs its own ensure_*_unique call.
ensure_reimbursement_payment_tx_unique || true
ensure_user_household_fn_uid_unique || true
ensure_account_parent_unique || true
# allowForeignCurrency 回填的 UPDATE 引用 Account.parentId / isAggregate，
# 必须先等 ensure_account_parent_unique 把 0.1.52 缺失的两列补上。
ensure_allow_foreign_currency_backfill || true
# 0.1.82 放宽了 Category 的唯一约束（新增 type 列），必须先替换索引，
# 否则 db push 会要求 --accept-data-loss，升级库上直接拒绝启动。
ensure_category_type_name_unique || true
# 0.2.07 把 BillOverride 的唯一键从 (accountId, statementMonth) 扩成
# (accountId, statementMonth, currency)，同样必须先替换索引。
ensure_bill_override_currency_unique || true
# 0.2.07 SponsorTipIntent 新增 tipIntentId @unique，表在 0.2.06 已存在。
ensure_sponsor_tip_intent_link_unique || true

PUSH_OUTPUT="$(mktemp)"
PUSH_OK=0
PUSH_ATTEMPTS=5
attempt=1
if should_skip_schema_push; then
  : >"$PUSH_OUTPUT"
else
  while [ "$attempt" -le "$PUSH_ATTEMPTS" ]; do
    if ./node_modules/.bin/prisma db push >"$PUSH_OUTPUT" 2>&1; then
      PUSH_OK=1
      break
    fi
    if push_would_change_existing_data "$PUSH_OUTPUT"; then
      mmh_log "prisma db push refused because it would change existing data; not retrying."
      break
    fi
    if [ "$attempt" -lt "$PUSH_ATTEMPTS" ]; then
      mmh_log "prisma db push attempt $attempt failed; retrying in 3s..."
      sleep 3
    fi
    attempt=$((attempt + 1))
  done

  cat "$PUSH_OUTPUT" 2>/dev/null || true

  if [ "$PUSH_OK" = "1" ]; then
    if ! psql_mmh -v ON_ERROR_STOP=1 -c "UPDATE \"Account\" SET \"loanType\" = CASE WHEN \"isConsumerLoan\" = TRUE THEN 'consumer'::\"LoanType\" ELSE 'home'::\"LoanType\" END WHERE \"kind\" = 'loan'::\"AccountKind\" AND \"loanType\" IS NULL;"; then
      mmh_log "WARNING: account loanType backfill failed; continuing so MMH stays available."
    fi
    if ! psql_mmh -v ON_ERROR_STOP=1 -c "UPDATE \"Account\" SET \"kind\" = 'settlement'::\"AccountKind\", \"institutionId\" = NULL, \"loanType\" = NULL, \"isConsumerLoan\" = FALSE WHERE \"kind\" = 'loan'::\"AccountKind\" AND \"counterpartyId\" IS NOT NULL; UPDATE \"Account\" SET \"institutionId\" = NULL, \"loanType\" = NULL, \"isConsumerLoan\" = FALSE WHERE \"kind\" = 'settlement'::\"AccountKind\";"; then
      mmh_log "WARNING: settlement account backfill failed; continuing so MMH stays available."
    fi
    mmh_log "account-kind compatibility backfill complete."
    # 2026-10-07 贷款类别：表由 db push 建好后播种四个内置类别并映射存量贷款。
    ensure_loan_categories || true
    if ! record_schema_version "$(get_build_version)"; then
      mmh_log "ERROR: database schema synced but schema version marker could not be recorded. Refusing to start so future upgrades cannot be misreported."
      rm -f "$PUSH_OUTPUT"
      exit 78
    fi
  else
    if push_would_change_existing_data "$PUSH_OUTPUT"; then
      mmh_log "ERROR: database schema sync would modify existing data; refusing to start. Deploy the matching newer image or restore a database backup."
    else
      mmh_log "ERROR: prisma db push failed after retries; refusing to start so MMH does not run against a stale schema."
    fi
    rm -f "$PUSH_OUTPUT"
    exit 78
  fi
fi

rm -f "$PUSH_OUTPUT"
# db push creates the table but cannot express the invalidation triggers.
# Only install them on schemas that include the derived table.
if [ "$(psql_mmh -At -c "SELECT count(*) FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = 'ReportSnapshot'")" = "1" ]; then
  psql_mmh -v ON_ERROR_STOP=1 -1 -f prisma/migrations/20270101_report_snapshots/migration.sql
fi
mmh_log "starting app..."
exec node server.js
