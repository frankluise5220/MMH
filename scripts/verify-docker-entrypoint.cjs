#!/usr/bin/env node

const fs = require("node:fs");
const path = require("node:path");

const root = path.resolve(__dirname, "..");
const entrypoint = fs.readFileSync(path.join(root, "scripts", "docker-entrypoint.sh"), "utf8");
const dockerfile = fs.readFileSync(path.join(root, "Dockerfile"), "utf8");
const updaterDockerfile = fs.readFileSync(path.join(root, "Dockerfile.updater"), "utf8");
const updaterBootstrap = fs.readFileSync(path.join(root, "scripts", "updater-bootstrap.sh"), "utf8");
const rootCompose = fs.readFileSync(path.join(root, "docker-compose.yml"), "utf8");
const nasCompose = fs.readFileSync(path.join(root, "deploy", "nas", "docker-compose.yml"), "utf8");
const nasEnvExample = fs.readFileSync(path.join(root, "deploy", "nas", "env.example"), "utf8");
const workflow = fs.readFileSync(path.join(root, ".github", "workflows", "docker-build.yml"), "utf8");
const upgradeSim = fs.readFileSync(path.join(root, ".github", "workflows", "docker-upgrade-sim.yml"), "utf8");
const healthRoute = fs.readFileSync(path.join(root, "src", "app", "api", "health", "route.ts"), "utf8");
const prismaDb = fs.readFileSync(path.join(root, "src", "lib", "db", "prisma.ts"), "utf8");
const prismaSchema = fs.readFileSync(path.join(root, "prisma", "schema.prisma"), "utf8");
const standaloneStart = fs.readFileSync(path.join(root, "scripts", "start-standalone.cjs"), "utf8");
const systemUpdateRoute = fs.readFileSync(path.join(root, "src", "app", "api", "v1", "settings", "system-update", "route.ts"), "utf8");
// 2026-11-16 起升级判定收敛到 service.ts（route.ts 只剩薄壳）：镜像回退顺序、
// /releases/latest 与 git ls-remote 都在 service 里。断言必须看实现文件，否则
// 代码搬走后会以「用了 main 分支」的名义假红（2026-11-18 发布前遇到）。
const systemUpdateService = fs.readFileSync(path.join(root, "src", "lib", "server", "system-update", "service.ts"), "utf8");
const systemUpdateSource = systemUpdateRoute + "\n" + systemUpdateService;
const updaterServer = fs.readFileSync(path.join(root, "scripts", "mmh-updater-server.mjs"), "utf8");
const systemUpdatePage = fs.readFileSync(
  path.join(root, "src", "app", "(sidebar)", "settings", "system-update", "page.tsx"),
  "utf8",
);
const i18nCore = fs.readFileSync(path.join(root, "src", "lib", "i18n-core.ts"), "utf8");
const failures = [];

function expect(condition, message) {
  if (!condition) failures.push(message);
}

// Cross-channel base-path contract: this image is served from the ORIGIN ROOT
// (http://host:<port>/); only the fnOS gateway package carries /app/mmh. Next
// inlines basePath at build time, so inheriting a leftover MMH_BASE_PATH from
// the build host would ship an image whose every route 404s with no visible
// cause. Declare the empty value instead of relying on the default.
expect(
  /ENV MMH_BASE_PATH=""/m.test(dockerfile),
  'Dockerfile must declare MMH_BASE_PATH="" so the root-served image never inherits a gateway prefix from the build environment.',
);
expect(
  !/ENV MMH_BASE_PATH="\/app\/mmh"/.test(dockerfile),
  "Dockerfile must not bake the fnOS gateway prefix /app/mmh; that prefix belongs to scripts/build-fnos-app.cjs exclusively.",
);
expect(
  !/MMH_BASE_PATH:/.test(rootCompose) && !/MMH_BASE_PATH:/.test(nasCompose),
  "Compose files must not set MMH_BASE_PATH at runtime; the Docker build already bakes empty and Next cannot change it afterwards.",
);

// 底座必须钉死在 0.1.81：它是最后一个全量构建、只有 19 层的版本，所有存量用户
// 本地都有这些层。改成任何后发布的版本都会把「每版 +13 层」的历史带回来——
// 0.1.89 就是以 0.1.88 为底座长到 135 层，超过 overlay2 的 128 层硬限，
// `docker pull` 直接 max depth exceeded，整版 Docker 渠道不可用。
expect(
  /^ARG BASE_IMAGE=ghcr\.io\/[\w-]+\/mmh:0\.1\.81\s*$/m.test(dockerfile) &&
    (dockerfile.match(/^FROM \$\{BASE_IMAGE\}/gm) || []).length === 1,
  "Dockerfile must build FROM the fixed 0.1.81 anchor and use it exactly once: it is the last full build (19 layers) every installed host already has, so its layers are skipped by digest. Any newer anchor reintroduces the per-release layer stacking that broke 0.1.89.",
);
expect(/COPY --chown=node:node --from=build/.test(dockerfile), "Dockerfile must copy app files as node-owned files.");
expect(/ensure_session_secret/.test(entrypoint), "Docker entrypoint must generate and persist MMH_SESSION_SECRET when it is not configured.");

expect(/_mmh_schema_meta/.test(entrypoint) && /refuse_if_schema_newer/.test(entrypoint), "Docker entrypoint must run the schema downgrade protection check before touching the database schema.");
expect(/REFUSING TO START/.test(entrypoint) && /exit 78/.test(entrypoint), "Docker entrypoint must refuse to start when the database schema is newer than the image.");
expect(
  /model MmhSchemaMeta/.test(prismaSchema) && /@@map\("_mmh_schema_meta"\)/.test(prismaSchema),
  "prisma/schema.prisma must declare the _mmh_schema_meta table; 'prisma db push' silently drops tables it does not own, which broke the downgrade-protection marker in 0.1.60-0.1.63.",
);
expect(/record_schema_version "\$\(get_build_version\)"/.test(entrypoint), "Docker entrypoint must record the image schema version after a successful schema sync.");
expect(
  /attempt=1/.test(entrypoint) && /while \[ "\$attempt" -le 3 \]/.test(entrypoint) && entrypoint.includes("record_schema_version"),
  "Docker entrypoint must retry the schema meta table ensure and version record (a transient DB timeout on 2026-09-14 silently disabled downgrade protection on a production deployment).",
);
const schemaGuardIndex = entrypoint.indexOf("refuse_if_schema_newer\nrun_compat_migrations");
const dbPushIndex = entrypoint.indexOf("prisma db push >");
expect(schemaGuardIndex >= 0 && dbPushIndex >= 0 && schemaGuardIndex < dbPushIndex, "Docker entrypoint must check for a newer database schema before any schema sync runs.");

const nodeLimitCallIndex = entrypoint.indexOf("\napply_node_memory_limit\n");
const prismaPushIndex = entrypoint.indexOf("prisma db push");
const appFinalStage = dockerfile.slice(dockerfile.lastIndexOf("\nFROM ") + 1);
expect(
  !/^RUN apt-get/m.test(appFinalStage) && !/^RUN npm install/m.test(appFinalStage),
  "The final stage must inherit baseline runtime settings (MMH_NODE_MAX_OLD_SPACE_MB / PG_POOL_MAX / TZ) instead of re-running apt-get or npm install: any new base layer changes the digest and breaks layer reuse for installed users.",
);
expect(
  /apply_node_memory_limit/.test(entrypoint) &&
    /MMH_NODE_MAX_OLD_SPACE_MB="\$\{MMH_NODE_MAX_OLD_SPACE_MB:-auto\}"/.test(entrypoint) &&
    /recommended_node_old_space_mb/.test(entrypoint) &&
    /detect_runtime_memory_limit_mb/.test(entrypoint) &&
    /--max-old-space-size=\$MMH_NODE_MAX_OLD_SPACE_MB/.test(entrypoint) &&
    nodeLimitCallIndex >= 0 &&
    prismaPushIndex >= 0 &&
    nodeLimitCallIndex < prismaPushIndex,
  "Docker entrypoint must apply the Node old-space guardrail before Prisma schema sync and app start.",
);
// 0.1.82 为了「只让用户下载变化文件」，改成以上一版镜像为底座、把差异文件塞进
// 16 个分片。它满足了单层体积，却让层数每版 +13，到 0.1.89 撞死 128 层上限。
// 现在层的内容由文件路径决定：固定 96 个桶，层数恒为 19 + 96。
// 桶数、hash 公式、两条体积阈值任何一个被改，层复用或镜像站兼容性就断了。
const bucketCopies = (
  dockerfile.match(/^COPY --chown=node:node --from=build \/app\/buckets\/b\d+\/ \/app\//gm) || []
).length;
expect(
  /^ARG BUCKET_COUNT=96$/m.test(dockerfile) &&
    bucketCopies === 96 &&
    // 分桶只认相对路径的 sha1，不允许掺入版本号、时间戳或「本版是否变化」——
    // 一旦掺入，所有桶每版都会换 digest，增量复用立刻失效。
    /printf '%s' "\$rel" \| sha1sum \| cut -c1-8/.test(dockerfile) &&
    /0x\$fhash % BUCKET_COUNT/.test(dockerfile) &&
    // 0.1.87: pdf-parse 的 web/pdf.worker.mjs.map 单个 5.27 MB，直接越过单文件阈值，
    // Build and push 在 diff 步骤 exit 1。源码映射运行时不加载，构建后必须删掉，
    // 不要把 3.5 MB 上限放大到能装下 map。
    /find \.next\/standalone \.next\/static -type f -name '\*\.map' -delete/.test(dockerfile) &&
    // 阈值必须按压缩后体积判：registry 里存的是 gzip blob，sharp 的
    // libvips-cpp.so 有 8 MB，压完 2.7 MB，按未压缩大小判会误杀正常文件。
    /gzip -6 -c \| wc -c/.test(dockerfile) &&
    // 镜像站实测卡在 8.75 MB 的 blob（下到 100% 后不落盘），上限取 4608 KB。
    /"\$worst" -gt 4608/.test(dockerfile),
  "Dockerfile must ship the app as 96 path-hashed buckets (one COPY per bucket): layer content follows the file path, so unchanged buckets keep their digest and only the changed buckets are downloaded. Keep the 3.5 MB per-file and 4.5 MB per-bucket limits.",
);
expect(
  !/prisma-split/.test(dockerfile) && !/standalone-split/.test(dockerfile) && !/studio-core\/dist\/ui/.test(dockerfile),
  "Dockerfile must not reintroduce the 0.1.82 pruning/splitting stages: they changed every baseline layer digest and made installed users re-download the whole image.",
);
for (const [name, compose] of [
  ["repo docker-compose.yml", rootCompose],
  ["NAS docker-compose.yml", nasCompose],
]) {
  expect(/mem_limit:\s*\$\{MMH_APP_MEMORY_LIMIT:-1536m\}/.test(compose), `${name} must cap mmh-app memory by default.`);
  expect(/MMH_APP_MEMORY_LIMIT:\s*\$\{MMH_APP_MEMORY_LIMIT:-1536m\}/.test(compose), `${name} must pass the app memory limit into the health diagnostics.`);
  expect(/MMH_NODE_MAX_OLD_SPACE_MB:\s*\$\{MMH_NODE_MAX_OLD_SPACE_MB:-auto\}/.test(compose), `${name} must expose the auto Node old-space limit.`);
  expect(/PG_POOL_MAX:\s*\$\{PG_POOL_MAX:-16\}/.test(compose), `${name} must expose a NAS-friendly PostgreSQL pool size.`);
  expect(
    /healthcheck:/.test(compose) &&
      /\/api\/health/.test(compose) &&
      /start_period:\s*90s/.test(compose),
    `${name} must define an app healthcheck against /api/health with a startup grace period.`,
  );
  expect(
    /\$\{MMH_HOST_PORT:-7777\}:7777/.test(compose),
    `${name} must expose a configurable host port while keeping the container port fixed at 7777.`,
  );
}
for (const [name, compose] of [
  ["repo docker-compose.yml", rootCompose],
  ["NAS docker-compose.yml", nasCompose],
]) {
  expect(/^name:\s*mmh\s*$/m.test(compose), `${name} must pin the Compose project name to mmh.`);
}
expect(/COMPOSE_PROJECT_NAME="mmh"/.test(nasEnvExample), "NAS env.example must pin COMPOSE_PROJECT_NAME to mmh.");
expect(/MMH_COMPOSE_PROJECT="mmh"/.test(nasEnvExample), "NAS env.example must pin MMH_COMPOSE_PROJECT to mmh.");
expect(/MMH_HOST_PORT="7777"/.test(nasEnvExample), "NAS env.example must expose the configurable host port.");
expect(
  /if \[ ! -f \$\{quotedWorkdir\}\/docker-compose\.yml \]; then cp/.test(updaterServer) &&
    /保留用户 docker-compose\.yml/.test(updaterServer),
  "The updater must preserve an existing user docker-compose.yml instead of overwriting host ports and local registry settings.",
);
expect(/MMH_APP_MEMORY_LIMIT="1536m"/.test(nasEnvExample), "NAS env.example must expose the Docker app memory limit.");
expect(/MMH_NODE_MAX_OLD_SPACE_MB="auto"/.test(nasEnvExample), "NAS env.example must expose the auto Node old-space limit.");
expect(/PG_POOL_MAX="16"/.test(nasEnvExample), "NAS env.example must expose the PostgreSQL pool size.");
expect(
  /process\.memoryUsage/.test(healthRoute) &&
    /getHeapStatistics/.test(healthRoute) &&
    /totalmem/.test(healthRoute) &&
    /freemem/.test(healthRoute) &&
    /constrainedMemory/.test(healthRoute) &&
    /getConfiguredPgPoolMax/.test(healthRoute) &&
    /dbPool:\s*getPrismaPoolStats\(\)/.test(healthRoute) &&
    /runtime:\s*runtimeDiagnostics\(\)/.test(healthRoute) &&
    /status:\s*db === "ok" \? 200 : 503/.test(healthRoute),
  "/api/health must report runtime memory diagnostics without failing readiness solely on memory pressure.",
);
expect(
  /const defaultNodeMaxOldSpaceMb = "auto"/.test(standaloneStart) &&
    /recommendedNodeMaxOldSpaceMb/.test(standaloneStart) &&
    /processConstrainedMemoryMb/.test(standaloneStart) &&
    /os\.totalmem/.test(standaloneStart),
  "Standalone start must derive the Node old-space limit from process or host memory when set to auto.",
);
expect(
  /export function getConfiguredPgPoolMax/.test(prismaDb) &&
    /Number\.isInteger\(configured\) && configured > 0/.test(prismaDb) &&
    /max:\s*getConfiguredPgPoolMax\(\)/.test(prismaDb),
  "Prisma PostgreSQL pool size must use a validated NAS-friendly default when PG_POOL_MAX is absent or invalid.",
);
expect(
  /function defaultPgPoolMax\(\)\s*\{\s*return 16;/.test(prismaDb) &&
    /PG_MAX_LIFETIME_SECONDS \?\? 60/.test(prismaDb),
  "Prisma PostgreSQL pool must default to 16 connections and recycle connections after 60s so stale sockets cannot squat the pool.",
);

expect(
  /'consumer'::\\"LoanType\\"/.test(entrypoint) && /'home'::\\"LoanType\\"/.test(entrypoint),
  "Docker Account.loanType backfill must cast CASE branches to the PostgreSQL LoanType enum.",
);

expect(
  /"kind\\" = 'loan'::\\"AccountKind\\"/.test(entrypoint) && /"kind\\" = 'settlement'::\\"AccountKind\\"/.test(entrypoint),
  "Docker account-kind compatibility updates must cast AccountKind enum values explicitly.",
);

expect(
  /"institutionId\\" = NULL/.test(entrypoint) &&
    /WHERE \\"kind\\" = 'loan'::\\"AccountKind\\" AND \\"counterpartyId\\" IS NOT NULL/.test(entrypoint),
  "Docker settlement-account cleanup must normalize every legacy counterparty loan account and clear institution links.",
);

expect(
  /migrate_debt_agreement_rekey/.test(entrypoint) &&
    /ADD COLUMN IF NOT EXISTS "accountId"/.test(entrypoint) &&
    /DROP COLUMN IF EXISTS "entryId"/.test(entrypoint),
  "Docker entrypoint must rekey legacy DebtAgreement.entryId to accountId before db push so schema sync never refuses on the rekey.",
);

expect(
  /fallback_debt_agreement_records/.test(entrypoint) &&
    /records retained, conflicting constraints removed/.test(entrypoint) &&
    /DROP INDEX IF EXISTS "DebtAgreement_accountId_key"/.test(entrypoint),
  "Docker entrypoint must preserve DebtAgreement records and strip conflicting constraints when the rekey fails.",
);

expect(
  /ensure_loan_categories/.test(entrypoint) &&
    /ensure_loan_categories \|\| true/.test(entrypoint) &&
    /INSERT INTO "LoanCategory"/.test(entrypoint) &&
    /'lc_' \|\| h\."id"/.test(entrypoint) &&
    /"loanCategoryId" IS NULL/.test(entrypoint),
  "Docker entrypoint must seed the four built-in loan categories and map existing loan accounts after db push.",
);

expect(
  /ensure_liability_terminology/.test(entrypoint) &&
    /RENAME COLUMN "debtPrincipalAmount" TO "principalAmount"/.test(entrypoint) &&
    /RENAME COLUMN "debtDirection" TO "liabilityDirection"/.test(entrypoint) &&
    /SET "type" = 'lender' WHERE "type" = 'debt'/.test(entrypoint) &&
    /ensure_liability_terminology \|\| true/.test(entrypoint),
  "Docker entrypoint must rename debt* storage to liability semantics before prisma db push, otherwise push would drop the principal/interest columns as data loss.",
);

expect(
  /PUSH_ATTEMPTS=5/.test(entrypoint) &&
    /retrying in 3s/.test(entrypoint) &&
    /ERROR: prisma db push failed after retries; refusing to start/.test(entrypoint) &&
    /ERROR: database schema sync would modify existing data; refusing to start/.test(entrypoint) &&
    /exit 78/.test(entrypoint) &&
    !/starting anyway so MMH stays available/.test(entrypoint),
  "Docker entrypoint must retry prisma db push and then fail loudly when schema sync fails, so the app never runs against a stale schema.",
);

expect(
  /schema already at \$build_version; skipping prisma db push/.test(entrypoint) &&
    /drop_empty_prisma_copy_tables/.test(entrypoint) &&
    entrypoint.indexOf("drop_empty_prisma_copy_tables") < entrypoint.indexOf("schema already at $build_version; skipping prisma db push."),
  "Docker entrypoint must drop empty Prisma leftover copy tables even when the schema version already matches.",
);

expect(
  /schema_drift_kind\(\)/.test(entrypoint) &&
    /--from-config-datasource/.test(entrypoint) &&
    /--to-schema prisma\/schema\.prisma/.test(entrypoint) &&
    /SCHEMA_DRIFT_ADDITIVE/.test(entrypoint) &&
    /SCHEMA_DRIFT_DESTRUCTIVE/.test(entrypoint) &&
    /running prisma db push to converge/.test(entrypoint) &&
    entrypoint.indexOf("schema_drift_kind()") < entrypoint.indexOf("schema already at $build_version; skipping prisma db push."),
  "Docker entrypoint must verify real schema drift before skipping prisma db push on a matching schema_version: a build whose version string reached 0.1.78 before HouseholdPreference.detailWindowYears existed recorded schema_version=0.1.78, so the real 0.1.78 image skipped push forever and every /overview page died with P2022 ColumnNotFound (2026-10-27). Additive drift must still push; destructive drift must keep skipping so the container can boot.",
);

expect(
  /2>"\$err"/.test(entrypoint) && !/--script >"\$out" 2>&1/.test(entrypoint),
  "Docker entrypoint drift detection must not merge prisma migrate diff stderr into the SQL stream: the CLI prints 'Loaded Prisma config from ...' on stderr, which used to count as a statement and turn an empty diff into a false ADDITIVE drift. Every restart then re-ran prisma db push instead of the fast skip path (2026-10-30 upgrade simulation timed out waiting for 'skipping prisma db push').",
);

expect(
  /leaving nonempty Prisma leftover table/.test(entrypoint) &&
    /refusing to drop it/.test(entrypoint) &&
    /nonempty Prisma leftover copy tables exist; refusing to run schema sync/.test(entrypoint) &&
    /MMH will not start until those leftover tables are reviewed/.test(entrypoint) &&
    !/DROP TABLE IF EXISTS \$\{table\};[\s\S]*row_count/.test(entrypoint.replace(/if \[ "\$row_count" = "0" \]; then[\s\S]*DROP TABLE IF EXISTS \$\{table\};/, "")),
  "Docker entrypoint must never drop nonempty Prisma leftover copy tables, and must refuse to start while they remain.",
);

expect(
  /ensure_auth_version_column/.test(entrypoint) &&
    /ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "authVersion"/.test(entrypoint) &&
    entrypoint.indexOf("ensure_auth_version_column") > entrypoint.indexOf("run_compat_migrations") &&
    entrypoint.indexOf("ensure_auth_version_column") < entrypoint.indexOf("prisma db push >"),
  "Docker entrypoint must ensure User.authVersion after compatibility migrations and before schema sync.",
);

expect(
  /ensure_account_balance_recomputed_at_column/.test(entrypoint) &&
    /ALTER TABLE "Account" ADD COLUMN IF NOT EXISTS "balanceRecomputedAt"/.test(entrypoint) &&
    entrypoint.indexOf("ensure_account_balance_recomputed_at_column") > entrypoint.indexOf("run_compat_migrations") &&
    entrypoint.indexOf("ensure_account_balance_recomputed_at_column") < entrypoint.indexOf("prisma db push >"),
  "Docker entrypoint must ensure Account.balanceRecomputedAt after compatibility migrations and before schema sync.",
);

expect(
  /ensure_reimbursement_payment_tx_unique/.test(entrypoint) &&
    /ADD COLUMN IF NOT EXISTS "paymentTxRecordId" TEXT/.test(entrypoint) &&
    /CREATE UNIQUE INDEX IF NOT EXISTS "reimbursements_paymentTxRecordId_key"/.test(entrypoint) &&
    entrypoint.indexOf("ensure_reimbursement_payment_tx_unique") > entrypoint.indexOf("run_compat_migrations") &&
    entrypoint.indexOf("ensure_reimbursement_payment_tx_unique") < entrypoint.indexOf("prisma db push >"),
  "Docker entrypoint must pre-create Reimbursement.paymentTxRecordId and its unique index before schema sync: a purely additive @unique makes prisma db push print the data-loss warning and exit 78, which broke the 0.1.65 -> 0.1.66 Docker upgrade (migration-failure-ledger section 23).",
);

expect(
  /ensure_user_household_fn_uid_unique/.test(entrypoint) &&
    /ADD COLUMN IF NOT EXISTS "fnosUid" TEXT/.test(entrypoint) &&
    /CREATE UNIQUE INDEX IF NOT EXISTS "User_householdId_fnosUid_key"/.test(entrypoint) &&
    /ON "User"\("householdId","fnosUid"\)/.test(entrypoint) &&
    entrypoint.indexOf("ensure_user_household_fn_uid_unique") > entrypoint.indexOf("run_compat_migrations") &&
    entrypoint.indexOf("ensure_user_household_fn_uid_unique") < entrypoint.indexOf("prisma db push >"),
  "Docker entrypoint must pre-create the User.(householdId,fnosUid) unique index before schema sync: without it the 0.1.66 -> 0.1.67 push emits the same data-loss bullet and exits 78 (migration-failure-ledger section 23, second occurrence).",
);

expect(
  /ensure_unique_index\(\)/.test(entrypoint) &&
    /to_regclass\('public\.\\"\$\{table\}\\"'\) IS NOT NULL/.test(entrypoint) &&
    (entrypoint.match(/ensure_unique_index "/g) || []).length >= 2,
  "Docker entrypoint must route every additive unique-constraint pre-creation through the shared, table-existence-guarded ensure_unique_index helper so a missing table stays a silent no-op.",
);

expect(
  /ensure_bill_override_currency_unique/.test(entrypoint) &&
    /ADD COLUMN IF NOT EXISTS \\"currency\\" TEXT NOT NULL DEFAULT 'CNY'/.test(entrypoint) &&
    /DROP INDEX IF EXISTS "BillOverride_accountId_statementMonth_key"/.test(entrypoint) &&
    /CREATE UNIQUE INDEX IF NOT EXISTS "BillOverride_accountId_statementMonth_currency_key"/.test(entrypoint) &&
    /ON "BillOverride"\("accountId","statementMonth","currency"\)/.test(entrypoint) &&
    /ensure_bill_override_currency_unique \|\| true/.test(entrypoint) &&
    entrypoint.indexOf("ensure_bill_override_currency_unique || true") > entrypoint.indexOf("run_compat_migrations") &&
    entrypoint.indexOf("ensure_bill_override_currency_unique || true") < entrypoint.indexOf("prisma db push >"),
  "Docker entrypoint must pre-create BillOverride.currency and swap the (accountId,statementMonth) unique index for (accountId,statementMonth,currency) before schema sync: 0.2.06 / 0.1.52 databases already carry the old index, so without this prisma db push prints the data-loss bullet and exits 78 (2026-12-22 preflight-docker-upgrade measured both bases failing).",
);

expect(
  entrypoint.indexOf("ensure_account_parent_unique || true") > 0 &&
    entrypoint.indexOf("ensure_account_parent_unique || true") <
      entrypoint.indexOf("ensure_allow_foreign_currency_backfill || true"),
  "Docker entrypoint must run ensure_account_parent_unique before ensure_allow_foreign_currency_backfill: the backfill UPDATE references Account.parentId / isAggregate, which 0.1.52 lacks until the parent-unique step adds them, otherwise the backfill is skipped and push adds allowForeignCurrency with DEFAULT false, stripping multi-currency from every legacy account.",
);

expect(
  /ensure_sponsor_tip_intent_link_unique/.test(entrypoint) &&
    /ADD COLUMN IF NOT EXISTS "confirmedAt" TIMESTAMP\(3\)/.test(entrypoint) &&
    /ADD COLUMN IF NOT EXISTS "tipIntentId" TEXT/.test(entrypoint) &&
    /CREATE UNIQUE INDEX IF NOT EXISTS "SponsorTipIntent_tipIntentId_key"/.test(entrypoint) &&
    /ON "SponsorTipIntent"\("tipIntentId"\)/.test(entrypoint) &&
    /ensure_sponsor_tip_intent_link_unique \|\| true/.test(entrypoint) &&
    entrypoint.indexOf("ensure_sponsor_tip_intent_link_unique || true") > entrypoint.indexOf("run_compat_migrations") &&
    entrypoint.indexOf("ensure_sponsor_tip_intent_link_unique || true") < entrypoint.indexOf("prisma db push >"),
  "Docker entrypoint must pre-create SponsorTipIntent.tipIntentId and its unique index before schema sync: SponsorTipIntent already exists in 0.2.06, so without this the 0.2.06 -> 0.2.07 push prints the data-loss bullet and exits 78 (2026-12-22 preflight-docker-upgrade measured it after the BillOverride fix).",
);

expect(
  /fetch-tags:\s*true/.test(upgradeSim) &&
    /fetch-depth:\s*0/.test(upgradeSim) &&
    !/git describe --tags/.test(upgradeSim) &&
    /git ls-remote --tags --refs origin/.test(upgradeSim) &&
    /No published tag below/.test(upgradeSim),
  "Docker upgrade simulation must resolve the previous release tag from the remote tag list and fetch tags, so the base is the real previous release instead of silently degrading to the 0.1.52 floor (migration-failure-ledger section 23).",
);

expect(
  /push_would_change_existing_data/.test(entrypoint) &&
    /not retrying/.test(entrypoint) &&
    /would change existing data; not retrying/.test(entrypoint),
  "Docker entrypoint must not retry prisma db push when the plan would change or drop existing data.",
);

const guardMatch = entrypoint.match(/push_would_change_existing_data\(\) \{[\s\S]*?\n\}/);
const guardBody = guardMatch ? guardMatch[0] : "";
// The guard's only executed statement is its grep; strip the explanatory
// comment lines so the assertions below test the pattern, not the prose.
const guardPattern = guardBody
  .split("\n")
  .filter((line) => !/^\s*#/.test(line))
  .join("\n");
expect(
  guardPattern.includes("about to drop") &&
    guardPattern.includes("which is not empty") &&
    guardPattern.includes("non-null values") &&
    guardPattern.includes("grep -Eq"),
  "Docker entrypoint data-loss guard must classify destructive plans by their bullets (about to drop / which is not empty / non-null values).",
);
expect(
  !/accept-data-loss/.test(guardPattern) && !/data loss/i.test(guardPattern),
  "Docker entrypoint data-loss guard must never match the warning header or the --accept-data-loss hint: prisma db push prints the same 'There might be data loss' header for an additive unique constraint, which is how the 0.1.65 -> 0.1.66 upgrade was refused (migration-failure-ledger section 23).",
);

expect(/npm run check:docker/.test(workflow), "Docker image workflow must run check:docker before publishing images.");
expect(/tags:\s*\n\s*-\s*"v\*"/.test(workflow), "Docker image workflow must run on v* tag pushes.");
// Since 2026-10-27 `latest` / the version tag belong to `release: published`
// only; see the tag-ownership expectation further down for the v0.1.78 reason.
expect(
  (workflow.split("type=raw,value=main,enable=${{ steps.branch.outputs.publish_main == 'true' }}").length - 1) === 2 &&
    /concurrency:\s*\n\s*group:\s*docker-build-\$\{\{\s*github\.event_name == 'push' && github\.sha \|\| github\.run_id\s*\}\}/.test(workflow),
  "Docker workflow must publish main snapshots without moving latest, and collapse same-sha push runs via concurrency.",
);

expect(
  /\/releases\/latest/.test(systemUpdateSource) &&
    /git ls-remote --tags/.test(systemUpdateSource) &&
    /IMAGE_FALLBACK_ORDER = \["fnvps", "dockerproxy", "nju", "ghcr", "daocloud", "custom"\]/.test(systemUpdateSource) &&
    !/raw\.githubusercontent\.com\/frankluise5220\/MMH\/main\/package\.json/.test(systemUpdateSource) &&
    !/refs\/heads\/main/.test(systemUpdateSource),
  "Docker update version checks must use the latest GitHub Release/tag and image mirrors, not the main branch.",
);

expect(
  /const autoImageSourceOrder = \["fnvps", "dockerproxy", "nju", "ghcr", "daocloud"\]/.test(updaterServer) &&
    updaterServer.indexOf("if [ -f /updater/deploy/docker-compose.yml ]; then") >= 0 &&
    updaterServer.indexOf("git -C ${quotedWorkdir} pull --ff-only;") >
      updaterServer.indexOf("if [ -f /updater/deploy/docker-compose.yml ]; then"),
  "Docker updater must prefer release-bundled deploy files before falling back to git pull.",
);

expect(
  /\.mmh-used-images\.json/.test(updaterServer) &&
    /recordRunningMmhImages/.test(updaterServer) &&
    /recordPulledImages/.test(updaterServer) &&
    /imageIdsToRemove/.test(updaterServer) &&
    /docker rmi/.test(updaterServer) &&
    !/docker image prune/.test(updaterServer) &&
    !/docker rmi -f/.test(updaterServer) &&
    /未能确认新镜像 ID，跳过历史镜像清理/.test(updaterServer),
  "Docker updater must record MMH image IDs and delete only those historical IDs after a successful update, never prune all unused host images.",
);

// A failed update must restore the application AND the database together.
// Rolling the image back on its own is not enough: docker-entrypoint.sh exits 78
// when `_mmh_schema_meta.schema_version` is newer than the image, so an
// app-only rollback crash-loops forever under `restart: unless-stopped`.
const pipeline = updaterServer.slice(updaterServer.indexOf("async function runUpdatePipeline()"));
const snapshotCallIndex = pipeline.indexOf("await takePreUpdateSnapshot()");
const syncDeployCallIndex = pipeline.indexOf("syncDeployFilesCommand()");
// The pull step moved into pullImagesWithFallback (multi-mirror retry), so the
// pipeline body no longer holds the literal compose call. Anchor on the helper
// invocation instead, and keep asserting that the helper itself really pulls,
// and that the snapshot still runs before both the deploy files and the pull.
const pullCallIndex = pipeline.indexOf("pullImagesWithFallback(");
expect(
  /async function takePreUpdateSnapshot/.test(updaterServer) &&
    /pg_dump -Fc/.test(updaterServer) &&
    /pg_restore/.test(updaterServer) &&
    /rollbackImageTag/.test(updaterServer) &&
    /async function pullImagesWithFallback/.test(updaterServer) &&
    /async function pullAppImage/.test(updaterServer) &&
    snapshotCallIndex >= 0 &&
    syncDeployCallIndex >= 0 &&
    pullCallIndex >= 0 &&
    snapshotCallIndex < syncDeployCallIndex &&
    snapshotCallIndex < pullCallIndex,
  "Docker updater must snapshot the running image, the deploy files and a pg_dump before the deploy files are overwritten or any image is pulled.",
);
// `compose pull updater app` made the executor image (18-24 MB base layers on a
// throttled mirror) a prerequisite for the app upgrade, which is how a single
// stuck blob turned into "升级卡住". The app image is now the only blocking
// pull, and the executor pull may fail without failing the task.
expect(
  /async function pullUpdaterImage/.test(updaterServer) &&
    /updaterReady/.test(updaterServer) &&
    !/composeCommand\("pull/.test(updaterServer) &&
    !/pull updater app/.test(updaterServer),
  "Docker updater must pull the app image on its own and keep the executor image pull non-blocking.",
);

// 解耦只能救「新执行器已经在跑」的用户；存量 0.1.81 用户跑的是旧二进制，第一步仍然是
// 耦合的 `compose pull updater app`，所以执行器镜像本身必须每一层都能被国内镜像站拉下来。
// 镜像站按单个 blob 断线（约 10–12 MB 以上必然重试到失败），实测 0.1.82 的
// `apk add git nodejs` 就是一层 24.31 MB，且每次重建都换 digest —— 老用户必须重下，必卡。
// 现在的形态：node 运行时 tar.gz 后 split 成固定块数（当前 12 块，每块 2.44 MB），
// 各占一层，由 ENTRYPOINT 在启动时合并。任何把块合并回一条 COPY、或把 node 装回
// RUN apk add 的改动都会让这个类别的故障复发。
const updaterPartCopies = (
  updaterDockerfile.match(/^COPY --from=nodebundle \/node-parts\/part\.\d\d /gm) || []
).length;
const declaredPartCount = Number(
  (updaterDockerfile.match(/split -n (\d+) -d -a 2 \/node-runtime\.tgz/) || [])[1] || 0,
);
const updaterRuntimeStage = updaterDockerfile
  .slice(updaterDockerfile.lastIndexOf("\nFROM ") + 1)
  .split(/\r?\n/)
  .filter((line) => !line.trimStart().startsWith("#"))
  .join("\n");
expect(
  declaredPartCount >= 8 && updaterPartCopies === declaredPartCount,
  `Dockerfile.updater must COPY the split node runtime as ${declaredPartCount || "N"} separate layers (one COPY per split chunk); a single directory COPY collapses them back into one oversized layer.`,
);
expect(
  !/^COPY --from=nodebundle \/node-parts\/? /m.test(updaterDockerfile) &&
    !/^COPY --from=nodebundle \/node-parts\/\* /m.test(updaterDockerfile),
  "Dockerfile.updater must not copy /node-parts as one source: that produces a single ~25 MB layer, which is exactly the blob the mirror drops.",
);
expect(
  /^FROM docker:28\.5\.2-cli\s*$/m.test(updaterDockerfile) && !/^FROM docker:28-cli\s*$/m.test(updaterDockerfile),
  "Dockerfile.updater must pin the executor base to docker:28.5.2-cli (same amd64 digest as the docker:28-cli every 0.1.81 host already has, so its 18-21 MB layers are skipped); a rolling docker:28-cli tag re-downloads them on every release.",
);
expect(
  typeof updaterRuntimeStage === "string" ? !/apk add/.test(updaterRuntimeStage) : true,
  "Dockerfile.updater runtime stage must not install nodejs with apk: that emits a fresh ~24 MB layer on every rebuild.",
);
expect(
  /^ENTRYPOINT \["\/opt\/mmh\/bootstrap\.sh"\]$/m.test(updaterDockerfile) &&
    /exec "\$@"/.test(updaterBootstrap) &&
    /tar -xzf "\$tmp_tgz" -C \//.test(updaterBootstrap) &&
    /ls \$parts_glob/.test(updaterBootstrap),
  "Dockerfile.updater must merge the split node runtime from its ENTRYPOINT (compose `command:` only overrides CMD, so an entrypoint is the only place that runs for existing users' compose files), and updater-bootstrap.sh must reassemble the parts before exec-ing the command.",
);
// 裁掉 apt 静态库、studio-core/dist/ui 等确实是「把镜像做小」，但它同时改掉了
// 0.1.81 的早期层 digest —— 存量用户不再复用那些层，反而要重下 30 层 76 MB。
// 现在这些层原样继承，唯一要钉死的是「门禁必须按用户基线判定，且阈值足够小」：
// 8.75 MB 的 blob 在 148 和 5.149 两台独立网络的机器上都会在
// "Download complete" 之后停住，900 秒也不落盘。
const layerGate = fs.readFileSync(path.join(root, "scripts", "check-image-layer-sizes.mjs"), "utf8");
// 门禁的核心判据必须是「总层数」而不是「新增层数」：0.1.89 每一层都不大，
// 单层体积全绿，但 135 层照样让所有 Docker 用户 pull 失败。层数是结构约束。
expect(
  /^const HARD_LIMIT_MB = 4\.5;/m.test(layerGate) &&
    /^const MAX_TOTAL_LAYERS = 120;/m.test(layerGate) &&
    /all\.count > MAX_TOTAL_LAYERS/.test(layerGate) &&
    /MAX_FRESH_LAYERS/.test(layerGate),
  "The layer gate must hard-fail on total layer count (overlay2 stops at 128), not only on per-layer size and fresh-layer count: 0.1.89 passed the size checks and still made the image unpullable.",
);
// 多架构（2026-12-22，issue #34）：镜像同时发布 linux/amd64 与 linux/arm64。
// 0.1.81 锚点只有 amd64 子 manifest，arm64 无法 FROM 它，必须走独立的
// Dockerfile.anchor 底座；底座缺了 prisma CLI / dotenv / 本平台 schema-engine，
// entrypoint 的 `prisma db push` 在 arm64 容器里就会直接失败。
const anchorDockerfile = fs.readFileSync(path.join(root, "Dockerfile.anchor"), "utf8");
const upgradeSimScript = fs.readFileSync(path.join(root, "scripts", "docker-upgrade-sim.sh"), "utf8");
expect(
  /^ARG ARM64_BASE_IMAGE=ghcr\.io\/[\w-]+\/mmh:anchor-arm64\s*$/m.test(dockerfile) &&
    /^FROM \$\{BASE_IMAGE\}$/m.test(dockerfile) &&
    /^ARG BASE_IMAGE=ghcr\.io\/[\w-]+\/mmh:0\.1\.81\s*$/m.test(dockerfile),
  "Dockerfile must keep the fixed 0.1.81 anchor for amd64 and declare ARM64_BASE_IMAGE=...:anchor-arm64 for arm64; 0.1.81 has no arm64 manifest.",
);
expect(
  /^ARG NODE_RUNTIME_IMAGE=node:20-bookworm-slim$/m.test(anchorDockerfile) &&
    /postgresql-client openssl ca-certificates gosu/.test(anchorDockerfile) &&
    /npm install --omit=dev --ignore-scripts --no-package-lock "prisma@\$\{PRISMA_CLI_VERSION\}" "dotenv@\$\{DOTENV_VERSION\}"/.test(anchorDockerfile) &&
    /node node_modules\/@prisma\/engines\/dist\/scripts\/postinstall\.js/.test(anchorDockerfile) &&
    /test -n "\$\(ls node_modules\/@prisma\/engines\/schema-engine-\* 2>\/dev\/null\)"/.test(anchorDockerfile) &&
    /COPY --chown=node:node --from=prisma-deps \/opt\/prisma-runtime\/node_modules \.\/node_modules/.test(anchorDockerfile),
  "Dockerfile.anchor must mirror the 0.1.81 runtime: node:20-bookworm-slim, postgresql-client/gosu/openssl/ca-certificates, prisma CLI + dotenv, and the arm64 schema-engine binary; the standalone tree does not carry them and the entrypoint runs `prisma db push` on boot.",
);
expect(
  /^ENV NODE_ENV=production$/m.test(dockerfile) &&
    /^ENV TZ=Asia\/Shanghai$/m.test(dockerfile) &&
    /^ENV PORT=7777$/m.test(dockerfile) &&
    /^ENV HOSTNAME=0\.0\.0\.0$/m.test(dockerfile),
  "Dockerfile final stage must declare its runtime ENV (NODE_ENV/TZ/PORT/HOSTNAME) instead of relying on the 0.1.81 base, so the arm64 anchor has the same runtime defaults.",
);
expect(
  /arch: amd64[\s\S]*?runner: ubuntu-latest[\s\S]*?base_tag: 0\.1\.81/.test(workflow) &&
    /arch: arm64[\s\S]*?runner: ubuntu-22\.04-arm[\s\S]*?base_tag: anchor-arm64/.test(workflow) &&
    /push-by-digest=true/.test(workflow) &&
    /docker buildx imagetools create/.test(workflow) &&
    /--file Dockerfile\.anchor/.test(workflow) &&
    /--arch amd64 --since "\$baseline"/.test(workflow) &&
    /--arch arm64 --since "\$anchor_tag"/.test(workflow) &&
    /--arch arm64 --since-image "\$updater_base"/.test(workflow),
  "docker-build.yml must build amd64 (ubuntu-latest) and arm64 (ubuntu-22.04-arm) as separate platform manifests, merge them with `docker buildx imagetools create`, and run the layer gate on both architectures against their own baselines.",
);
expect(
  /arch: arm64[\s\S]*?runner: ubuntu-22\.04-arm/.test(upgradeSim) &&
    /"architecture":"arm64"/.test(upgradeSim) &&
    /No published tag below \$\{image_tag\} with a linux\/\$\{ARCH\} image/.test(upgradeSim),
  "docker-upgrade-sim.yml must run an arm64 job on a native arm64 runner and only pick base tags whose GHCR manifest actually contains a linux/arm64 image (none existed before 0.2.07).",
);
expect(
  /if \[ "\$\{BASE_TAGS:-\}" = "none" \]; then/.test(upgradeSimScript),
  'scripts/docker-upgrade-sim.sh must accept BASE_TAGS="none" to run only the fresh-install case for a new architecture.',
);
expect(
  /--arch/.test(layerGate) && /--since-image/.test(layerGate) && /function parseImageReference/.test(layerGate),
  "check-image-layer-sizes.mjs must support --arch and --since-image so arm64 images can be gated against anchor-arm64 and Docker Hub base images.",
);
expect(
  /dropdb --force -U/.test(updaterServer) &&
    /dropdb --if-exists -U/.test(updaterServer) &&
    /createdb -U/.test(updaterServer) &&
    /ALTER DATABASE .* RENAME TO/.test(updaterServer) &&
    /rollbackSwapSuffix/.test(updaterServer),
  "Database rollback must restore into a staging database and swap it in only after a successful pg_restore, so a failed restore can never leave an empty live database.",
);
expect(
  /failUpdate/.test(updaterServer) &&
    /rollbackUpdate/.test(updaterServer) &&
    /status = "rolledback"/.test(updaterServer) &&
    /MMH_APP_IMAGE: rollbackImageTag/.test(updaterServer) &&
    /await waitForAppReady\(3 \* 60 \* 1000\)/.test(updaterServer),
  "Docker updater must roll back on failure, pin MMH_APP_IMAGE to the replaced image, and re-verify the app after the rollback instead of leaving the update in a failed terminal state.",
);
expect(
  /appRecreateStarted/.test(updaterServer) &&
    /本次失败发生在应用容器重建之前，应用与数据库均未被改动/.test(updaterServer),
  "Docker updater must only roll back after the app container was recreated; before that point neither the running image nor the database changed.",
);
expect(
  /MMH_UPDATE_ALLOW_NO_SNAPSHOT/.test(updaterServer) &&
    /MMH_UPDATE_ALLOW_NO_SNAPSHOT/.test(nasEnvExample),
  "The no-snapshot escape hatch must exist in the updater and be documented in the NAS env example.",
);

// The compose project that owns the containers is not necessarily the one in
// `.env`: a `-p` flag, a NAS stack name or a renamed install directory leaves
// `MMH_COMPOSE_PROJECT=mmh` pointing at nothing. All three container_names are
// fixed, so `docker compose -p <env value> up -d --force-recreate app` tries to
// create a name that is still in use, and the rollback — same `-p` — fails the
// same way, leaving a half-applied update that only the host shell can fix.
// The project must therefore come from the updater's own container label.
expect(
  /com\.docker\.compose\.project/.test(updaterServer) &&
    /let composeProject =/.test(updaterServer) &&
    /async function resolveComposeProject/.test(updaterServer) &&
    updaterServer.indexOf("await resolveComposeProject()") > 0 &&
    updaterServer.indexOf("await resolveComposeProject()") <
      updaterServer.indexOf("await takePreUpdateSnapshot()"),
  "The Docker updater must resolve the Compose project from its own `com.docker.compose.project` label before touching the stack, and keep `MMH_COMPOSE_PROJECT` only as a fallback: a mismatch makes both the recreate and the rollback collide with the fixed container names.",
);
expect(
  /rolledback/.test(systemUpdatePage) &&
    /"settings.systemUpdate.rolledBack"/.test(i18nCore) &&
    /"settings.systemUpdate.rolledBackPartial"/.test(i18nCore) &&
    /"settings.systemUpdate.rollbackFailed"/.test(i18nCore),
  "The settings page must render the rolledback status, and the rollback strings must exist in every locale.",
);

// Image tag ownership: a v* tag push may build, but it must never make an
// image pullable by name before the release is published. v0.1.78 shipped
// `latest` + `0.1.78` from the tag push on 2026-10-25 22:48, ~27h before
// publication, and commits in between had no HouseholdPreference.detailWindowYears;
// every Docker user who pulled then recorded schema_version=0.1.78 against a
// table missing the column, and the real 0.1.78 image then skipped
// `prisma db push` (same version string) and served P2022 ColumnNotFound.
//
// 2026-11-05 v0.1.82 例外：那个 release 的 git tag 指向 b15e8f68，entrypoint 缺
// ensure_category_type_name_unique，升级库上 db push 要求 --accept-data-loss 后
// exit 78。重新 publish 那个 release 只会重建坏镜像（checkout 的仍是旧 tag），
// 所以允许 dispatch + publish_tag 从 main 重发同名版本。首次发布仍然只有
// release: published 能写 latest / 版本标签，重发入口自带两条硬约束：
// publish_tag 必须等于 package.json 的 version、GITHUB_REF 必须是 refs/heads/main。
const republishVersion =
  "type=raw,value=${{ steps.package.outputs.version }},enable=${{ github.event_name == 'release' }}";
const republishLatest =
  "type=raw,value=latest,enable=${{ github.event_name == 'release' || steps.republish.outputs.enabled == 'true' }}";
expect(
  /release:\s*\n\s*types:\s*\[published\]/.test(workflow) &&
    !/type=raw,value=latest,enable=\$\{\{ startsWith\(github\.ref, 'refs\/tags\/v'\) \}\}/.test(workflow) &&
    (workflow.split(republishLatest).length - 1) === 2 &&
    /type=raw,value=\$\{\{ steps\.republish\.outputs\.tag \}\},enable=\$\{\{ steps\.republish\.outputs\.enabled == 'true' \}\}/.test(workflow) &&
    (workflow.split(republishVersion).length - 1) === 2 &&
    !/type=semver,pattern=\{\{version\}\}/.test(workflow) &&
    /workflow_dispatch:\s*\n\s*inputs:\s*\n\s*publish_tag:/.test(workflow) &&
    /if \[ "\$TAG" != "\$VERSION" \]/.test(workflow) &&
    /if \[ "\$\{GITHUB_REF\}" != "refs\/heads\/main" \]/.test(workflow),
  "docker-build.yml must only write `latest` / the version tag on `release: published`, or through the constrained `publish_tag` republish input (it must equal package.json version and build from main); a v* tag push may build sha-<commit> snapshots only. Otherwise a draft-stage image becomes pullable by name and users upgrade to an intermediate commit whose schema is not the shipped one (v0.1.78, 2026-10-27).",
);
expect(
  /target_image=ghcr\.io\/\$\{\{ github\.repository_owner \}\}\/mmh:sha-\$\{head_sha:0:7\}/.test(upgradeSim) &&
    /MMH_TARGET_IMAGE="\$\{\{ steps\.resolve\.outputs\.target_image \}\}"/.test(upgradeSim),
  "docker-upgrade-sim.yml must pull the sha-<commit> image built by the tag push (the version tag no longer exists before publication), otherwise the pre-release Docker gate goes red for the wrong reason.",
);

if (failures.length > 0) {
  console.error("Docker entrypoint check failed:");
  for (const failure of failures) console.error(`- ${failure}`);
  process.exit(1);
}

console.log("Docker entrypoint check passed.");
