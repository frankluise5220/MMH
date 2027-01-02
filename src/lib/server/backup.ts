import { isInvestmentCashIn } from "@/lib/invest/cash-direction";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { prisma, runSerialized } from "@/lib/db/prisma";
import { normalizeAiApiMode } from "@/lib/ai/config";
import { upsertEntryBusinessCashFlowLink } from "@/lib/server/entry-business-link";
import { INSTALLATION_ID_SETTING_KEY } from "@/lib/server/installation-id";
import {
  getOptionalPrismaDelegate,
  optionalPrismaDeleteMany,
  optionalPrismaFindMany,
  type OptionalPrismaRestoreDelegate,
} from "@/lib/server/optional-prisma-delegate";
import { createManySkipDuplicatesCompat } from "@/lib/server/prisma-create-many";
import { createSqliteBulkInserter } from "@/lib/server/sqlite-bulk-insert";
import {
  BUILTIN_LOAN_CATEGORIES,
  builtinLoanCategoryId,
  ensureBuiltinLoanCategories,
} from "@/lib/server/loan-category";
import { normalizeRestoreIdentity } from "@/lib/server/restore-identity";
import { defaultAllowForeignCurrency, supportsMultiCurrencyHierarchy } from "@/lib/account-kind-utils";
import {
  BACKUP_PAYLOAD_ENCODING,
  decodeBackupPayloadJson,
  decodeBackupSnapshotBytes,
  encodeBackupPayloadJson,
  encodeBackupPayloadJsonFromChunks,
  encodeBackupSnapshotBytes,
} from "@/lib/server/backup-package";
import { extractStatementLearningKeyword, normalizeStatementKeywordText } from "@/lib/statement/import-normalization";
import { DEFAULT_SESSION_DAYS, normalizeSessionDays } from "@/lib/session-days";
import {
  deleteHouseholdScopedSettings,
  ensureSystemSetting,
  getSystemSetting,
  householdScopedSettingKeys,
  HOUSEHOLD_SCOPED_SETTING_NAMES,
  setSystemSetting,
  systemSettingKey,
} from "@/lib/server/system-setting";
import type { CurrentUser } from "@/lib/server/auth";
import { logger } from "@/lib/logger";
import { preferenceRowData } from "@/lib/server/household-preferences";
import { preferencesFromRow, type PreferenceRow } from "@/lib/preferences";
import { BACKUP_FORMAT_VERSION } from "@/lib/backup-format";

export { BACKUP_FORMAT_VERSION };

/**
 * 5：备份文件一律 gzip（见 src/lib/server/backup-package.ts）。包内结构未变，
 * 恢复两种编码都能读，所以 4 → 5 只是文件编码升级，不是数据迁移。
 * 6：系统备份可携带 `households[]`（多账簿）。单账簿包的 `data` 结构一字未改，
 * 因此 5 及更早的包照旧能读，只是没有 `households` 那一段。
 */
/** 4：密文内容是 gzip 载荷（compress-then-encrypt）；3 及更早是明文 JSON 密文。 */
const ENCRYPTED_BACKUP_PACKAGE_VERSION = 4;
const ENCRYPTED_BACKUP_ALGORITHM = "aes-256-gcm";
const BACKUP_PACKAGE_KEY_SETTING = "backup_package_encryption_key";
const BACKUP_PASSPHRASE_KEY_SOURCE = "passphrase";
const BACKUP_PASSPHRASE_KDF = "pbkdf2-sha256";
const BACKUP_PASSPHRASE_KDF_ITERATIONS = 210_000;

type ExportedBy = Pick<CurrentUser, "id" | "name" | "role"> | null;
type BackupScope = "system" | "household";
type BackupPackageEncryptionOptions = {
  passphrase?: string | null;
  /**
   * Automatic backups historically encrypted with the deployment system key
   * when no user passphrase was configured. Manual exports leave this unset so
   * an empty passphrase produces a plain package.
   */
  useSystemKeyWhenNoPassphrase?: boolean;
};

/**
 * 多账簿系统备份里的一本「其余账簿」：结构与单账簿包的 `scope/counts/data` 完全一致，
 * 所以恢复端对每一组复用同一套写入逻辑，不需要第二份映射表。
 */
export type HouseholdBackupGroup = Pick<
  Awaited<ReturnType<typeof buildHouseholdBackupPayload>>,
  "scope" | "counts" | "data"
>;

export type HouseholdBackupPayload = Awaited<ReturnType<typeof buildHouseholdBackupPayload>> & {
  /**
   * 6 起：系统备份携带的其余账簿（当前账簿仍在 `data` 里）。
   * 单账簿包没有这个字段，恢复端按「一本账簿」处理，老包因此无需迁移。
   */
  households?: HouseholdBackupGroup[];
};
export type RestoreHouseholdBackupProgress = {
  stage: "preparing" | "clearing" | "importing" | "restoring" | "finalizing" | "done";
  percent: number;
  label: string;
  detail?: string;
};

function safeFilePart(value: string) {
  return (
    value
      .trim()
      .replace(/[\\/:*?"<>|]+/g, "-")
      .replace(/\s+/g, "-")
      .replace(/-+/g, "-")
      .replace(/^-|-$/g, "") || "mmh"
  );
}

function toIsoString(value: unknown) {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string") return value;
  if (value == null) return "";
  return String(value);
}

function toSheetCellValue(value: unknown): unknown {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "bigint") return value.toString();
  if (Array.isArray(value)) {
    return value.map((item) => toSheetCellValue(item)).join(", ");
  }
  if (value && typeof value === "object") {
    if (typeof (value as { toJSON?: () => unknown }).toJSON === "function") {
      return toSheetCellValue((value as { toJSON: () => unknown }).toJSON());
    }
    return JSON.stringify(value);
  }
  return value;
}

function toPlainRecord<T extends Record<string, unknown>>(record: T) {
  return Object.fromEntries(
    Object.entries(record).map(([key, value]) => {
      return [key, toSheetCellValue(value)];
    }),
  ) as Record<string, unknown>;
}

function summaryRows(payload: HouseholdBackupPayload) {
  return [
    { field: "app", value: payload.app },
    { field: "formatVersion", value: payload.formatVersion },
    { field: "exportedAt", value: toIsoString(payload.exportedAt) },
    { field: "householdName", value: payload.scope.householdName },
    { field: "householdId", value: payload.scope.householdId },
    { field: "exportedBy", value: payload.exportedBy?.name ?? "" },
    { field: "users", value: payload.counts.users },
    { field: "accounts", value: payload.counts.accounts },
    { field: "transactions", value: payload.counts.transactions },
    { field: "statementRecognitionRules", value: payload.counts.statementRecognitionRules },
    { field: "categories", value: payload.counts.categories },
    { field: "tags", value: payload.counts.tags },
    { field: "institutions", value: payload.counts.institutions },
    { field: "counterparties", value: payload.counts.counterparties },
    { field: "emailAccounts", value: payload.counts.emailAccounts },
    { field: "fundQueryApis", value: payload.counts.fundQueryApis },
    { field: "stockQuoteApis", value: payload.counts.stockQuoteApis },
    { field: "regularInvestPlans", value: payload.counts.regularInvestPlans },
    { field: "businessTransactions", value: payload.counts.businessTransactions },
    { field: "systemSettings", value: payload.counts.systemSettings },
    { field: "accessKeys", value: payload.counts.accessKeys },
    { field: "aiChannels", value: payload.counts.aiChannels },
    { field: "aiModels", value: payload.counts.aiModels },
    { field: "fundNavCaches", value: payload.counts.fundNavCaches },
    { field: "fundSnapshots", value: payload.counts.fundSnapshots },
    { field: "stockBrokerageCatalogs", value: payload.counts.stockBrokerageCatalogs },
    { field: "approvedCurrencies", value: payload.counts.approvedCurrencies },
    { field: "customCurrencyRequests", value: payload.counts.customCurrencyRequests },
    { field: "distillLogs", value: payload.counts.distillLogs },
    { field: "commandTestResults", value: payload.counts.commandTestResults },
    { field: "commandAliases", value: payload.counts.commandAliases },
    { field: "householdPreferences", value: payload.counts.householdPreferences },
  ];
}

function sheetRows<T extends Record<string, unknown>>(records: T[]) {
  return records.map((record) => toPlainRecord(record));
}

function omitRecordFields<T extends Record<string, unknown>>(records: T[], fields: Set<string>) {
  return records.map((record) =>
    Object.fromEntries(Object.entries(record).filter(([key]) => !fields.has(key))) as Record<string, unknown>,
  );
}

const TRANSACTION_BACKUP_DISPLAY_NAME_FIELDS = new Set([
  "accountName",
  "toAccountName",
  "categoryName",
  "fundName",
  "metalTypeName",
  "metalUnitName",
  "counterpartyInstitutionName",
  "locationName",
  "insuranceProductName",
]);

function transactionsForBackup<T extends Record<string, unknown>>(transactions: T[], omitDisplayNames: boolean) {
  return omitDisplayNames
    ? (omitRecordFields(transactions, TRANSACTION_BACKUP_DISPLAY_NAME_FIELDS) as T[])
    : transactions;
}

function restoredLookupName(
  id: string | null | undefined,
  names: Map<string, string>,
  fallback: unknown,
  emptyValue: string | null = null,
) {
  if (id && names.has(id)) {
    return names.get(id) ?? emptyValue;
  }
  if (fallback == null) return emptyValue;
  return String(fallback);
}

function restoredDisplayNameById(
  records: Array<Record<string, unknown>>,
  preferShortName = false,
) {
  return new Map(
    records.map((item) => {
      const shortName = preferShortName ? String(item.shortName ?? "").trim() : "";
      const name = String(item.name ?? "").trim();
      return [String(item.id), shortName || name];
    }),
  );
}

function buildAccountNameById(payload: HouseholdBackupPayload) {
  return new Map(payload.data.accounts.map((account) => [String(account.id), String(account.name ?? "")]));
}

function withGeneratedAccountNames(
  records: Record<string, unknown>[],
  accountNameById: Map<string, string>,
  fields: Array<{ idKey: string; nameKey: string }>,
) {
  return records.map((record) => {
    const next = { ...record };
    for (const field of fields) {
      const id = record[field.idKey] == null ? "" : String(record[field.idKey]);
      if (id && accountNameById.has(id)) {
        next[field.nameKey] = accountNameById.get(id) ?? "";
      }
    }
    return next;
  });
}

function backupText(value: unknown, fallback = "") {
  return value == null ? fallback : String(value);
}

function isPresent<T>(value: T | null | undefined): value is T {
  return value != null;
}

function backupDate(value: unknown) {
  return value ? new Date(String(value)) : new Date();
}

function cleanedRestoredKeyword(value: unknown, source: string) {
  const raw = backupText(value).trim();
  if (!raw || source === "system_default") return raw;
  return extractStatementLearningKeyword(raw) || raw;
}

function restoredStatementRecognitionRule(
  item: Record<string, unknown>,
  householdId: string,
  importedCategories: Set<string>,
  importedInstitutions: Set<string>,
  categoryNameById = new Map<string, string>(),
) {
  const targetType = backupText(item.targetType, "category");
  if (targetType !== "category" && targetType !== "institution" && targetType !== "field") return null;

  const source = backupText(item.source, "system_default");
  const transactionType = backupText(item.transactionType ?? item.type, "any");
  const keyword = cleanedRestoredKeyword(item.keyword ?? item.matchText, source);
  if (!keyword) return null;

  const normalizedKeyword = cleanedRestoredKeyword(item.normalizedKeyword ?? item.normalizedText ?? keyword, source)
    || normalizeStatementKeywordText(keyword);
  if (!normalizedKeyword) return null;

  const categoryId = item.categoryId && importedCategories.has(String(item.categoryId)) ? String(item.categoryId) : null;
  const categoryName = categoryId
    ? categoryNameById.get(categoryId) ?? backupText(item.categoryName)
    : item.categoryName == null ? null : String(item.categoryName);
  const institutionId = item.institutionId && importedInstitutions.has(String(item.institutionId)) ? String(item.institutionId) : null;
  if (targetType === "category" && !backupText(item.categoryName) && !categoryId) return null;
  if (targetType === "institution" && !backupText(item.institutionName) && !institutionId) return null;
  if (targetType === "field" && !backupText(item.fieldName)) return null;

  return {
    id: backupText(item.id, crypto.randomUUID()),
    householdId,
    targetType,
    transactionType,
    keyword,
    normalizedKeyword,
    categoryId,
    categoryName,
    institutionId,
    institutionName: item.institutionName == null ? null : String(item.institutionName),
    fieldName: item.fieldName == null ? null : String(item.fieldName),
    source,
    priority: Number(item.priority ?? (targetType === "category" ? 230 : 100)),
    isActive: item.isActive == null ? true : Boolean(item.isActive),
    hitCount: Number(item.hitCount ?? 0),
    lastSeenAt: item.lastSeenAt ? new Date(String(item.lastSeenAt)) : null,
    createdAt: backupDate(item.createdAt),
    updatedAt: backupDate(item.updatedAt),
  };
}

function restoredLegacyStatementCategoryRule(
  item: Record<string, unknown>,
  householdId: string,
  importedCategories: Set<string>,
  categoryNameById = new Map<string, string>(),
) {
  const source = backupText(item.source, "user_category_edit");
  const keyword = cleanedRestoredKeyword(item.matchText, source);
  if (!keyword) return null;
  const normalizedKeyword = cleanedRestoredKeyword(item.normalizedText ?? keyword, source) || normalizeStatementKeywordText(keyword);
  if (!normalizedKeyword) return null;
  const categoryId = item.categoryId && importedCategories.has(String(item.categoryId)) ? String(item.categoryId) : null;
  const categoryName = categoryId
    ? categoryNameById.get(categoryId) ?? backupText(item.categoryName)
    : backupText(item.categoryName);
  if (!backupText(item.categoryName) && !categoryId) return null;

  return {
    id: `recog_legacy_${backupText(item.id, crypto.randomUUID())}`,
    householdId,
    targetType: "category",
    transactionType: backupText(item.type, "expense"),
    keyword,
    normalizedKeyword,
    categoryId,
    categoryName,
    institutionId: null,
    institutionName: null,
    fieldName: null,
    source,
    priority: source === "system_default" ? 100 : 230,
    isActive: true,
    hitCount: Number(item.hitCount ?? 1),
    lastSeenAt: item.lastSeenAt ? new Date(String(item.lastSeenAt)) : null,
    createdAt: backupDate(item.createdAt),
    updatedAt: backupDate(item.updatedAt),
  };
}

const TRANSACTION_EXPORT_LABELS: Record<string, string> = {
  id: "记录ID",
  date: "日期",
  createdAt: "创建时间",
  updatedAt: "更新时间",
  dayOrder: "同日顺序",
  type: "类型",
  amount: "金额",
  accountId: "账户ID",
  accountName: "账户名称",
  toAccountId: "对手账户ID",
  toAccountName: "对手账户名称",
  categoryId: "分类ID",
  categoryName: "分类",
  note: "备注",
  toNote: "转账显示备注",
  counterpartyInstitutionId: "收支机构ID",
  counterpartyInstitutionName: "收支机构",
  statementMonth: "账单月份",
  source: "来源",
  fundCode: "基金代码",
  fundName: "基金名称",
  fundProductType: "产品类型",
  fundSubtype: "产品动作",
  fundUnits: "份额",
  fundNav: "净值",
  fundFee: "手续费",
  fundConfirmDate: "确认日期",
  fundArrivalDate: "到账日期",
  fundArrivalAmount: "到账金额",
  depositAnnualRate: "年化利率",
  depositInterest: "利息",
  depositSourceEntryId: "关联存单ID",
  depositMaturityAction: "到期处理",
  depositInterestPayoutFrequency: "取息周期",
  depositInterestCalcBasis: "计息方式",
  insuranceProductId: "保险产品ID",
  householdId: "账簿ID",
  deletedAt: "删除时间",
};

function labelTransactionRows(records: Record<string, unknown>[]) {
  return records.map((record) => {
    const plain = toPlainRecord(record);
    return Object.fromEntries(
      Object.entries(plain).map(([key, value]) => [TRANSACTION_EXPORT_LABELS[key] ?? key, value]),
    );
  });
}

function restoreError(message: string): never {
  throw new Error(message);
}

function ensureArray(value: unknown, label: string) {
  if (!Array.isArray(value)) {
    restoreError(`备份文件格式错误：${label} 不是数组`);
  }
  return value as Array<Record<string, unknown>>;
}

function ensureObject(value: unknown, label: string) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    restoreError(`备份文件格式错误：${label} 不是对象`);
  }
  return value as Record<string, unknown>;
}

function isLegacyFundProductType(value: unknown) {
  const productType = String(value ?? "");
  return !productType || productType === "fund" || productType === "money" || productType === "money_fund";
}

function normalizeLegacyFundProductType(value: unknown) {
  const productType = String(value ?? "");
  return productType === "money" || productType === "money_fund" ? "money" : "fund";
}

function normalizeLegacyFundSubtype(value: unknown) {
  const subtype = String(value ?? "buy");
  return subtype || "buy";
}

function isLegacyFundCashReceipt(item: Record<string, unknown>) {
  const subtype = normalizeLegacyFundSubtype(item.fundSubtype);
  return isInvestmentCashIn(subtype);
}

function isLegacyFundRefundRow(item: Record<string, unknown>) {
  return normalizeLegacyFundSubtype(item.fundSubtype) === "buy_failed" && String(item.source ?? "") === "regular_invest_refund";
}

function legacyFundAccountIdOf(item: Record<string, unknown>) {
  if (isLegacyFundCashReceipt(item) || isLegacyFundRefundRow(item)) return String(item.accountId ?? "");
  return String(item.toAccountId ?? item.accountId ?? "");
}

function legacyFundCashAccountIdOf(item: Record<string, unknown>, importedAccounts: Set<string>) {
  const raw = isLegacyFundCashReceipt(item) || isLegacyFundRefundRow(item) ? item.toAccountId : item.accountId;
  const id = raw == null ? "" : String(raw);
  return id && importedAccounts.has(id) ? id : null;
}

function legacyFundCashFlowKindOf(item: Record<string, unknown>) {
  const subtype = normalizeLegacyFundSubtype(item.fundSubtype);
  if (isLegacyFundRefundRow(item)) return "refund_in";
  if (subtype === "buy" || subtype === "buy_failed") return "buy_out";
  if (subtype === "redeem" || subtype === "switch_out") return "redeem_in";
  if (subtype === "dividend_cash") return "dividend_in";
  if (subtype === "dividend_reinvest") return "dividend_reinvest_internal";
  if (subtype === "switch_in") return "switch_in";
  return "other";
}

function absDecimalString(value: unknown) {
  const amount = Math.abs(Number(String(value ?? "0")));
  return Number.isFinite(amount) ? String(amount) : "0";
}

function legacyDate(value: unknown) {
  return value == null || value === "" ? null : new Date(String(value));
}

function normalizeRecordDates(record: Record<string, unknown>, nullDateKeys = new Set<string>()) {
  const normalized: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    const lowerKey = key.toLowerCase();
    const isDateField = key === "date" || lowerKey.endsWith("date") || lowerKey.endsWith("at");
    if (isDateField) {
      if (value == null || value === "") {
        normalized[key] = nullDateKeys.has(key) ? null : value;
      } else {
        normalized[key] = new Date(String(value));
      }
    } else {
      normalized[key] = value;
    }
  }
  return normalized;
}

/**
 * 兼容旧备份包：`FundNavCache.name` 已从模型删除，但 0.1.83 之前导出的包
 * 里每行都带这个字段。恢复时直接喂给 createMany 会报 `Unknown argument name`。
 */
function stripRetiredFundNavCacheFields(record: Record<string, unknown>) {
  if (!("name" in record)) return record;
  const { name: _retired, ...rest } = record;
  return rest;
}

async function createManyRecords(
  delegate: unknown,
  records: Record<string, unknown>[],
  nullDateKeys = new Set<string>(),
  tableName?: string,
) {
  if (records.length === 0) return;
  const target = delegate as { createMany: (args: { data: Record<string, unknown>[] }) => Promise<unknown> };
  const normalized = records.map((record) => normalizeRecordDates(record, nullDateKeys));
  const writeChunk = tableName ? createChunkedBulkInserter(tableName, target) : null;
  for (let index = 0; index < normalized.length; index += RESTORE_CREATE_MANY_BATCH_SIZE) {
    const chunk = normalized.slice(index, index + RESTORE_CREATE_MANY_BATCH_SIZE);
    if (writeChunk) {
      await writeChunk(chunk);
    } else {
      await target.createMany({ data: chunk });
    }
    await yieldToEventLoop();
  }
}

/**
 * 一批行优先走 SQLite 原生写入，失败则退回 Prisma 的 `createMany`。
 *
 * 原生路径每次失败都用 SAVEPOINT 回滚掉本批，所以回退不会撞主键。
 */
function createChunkedBulkInserter(tableName: string, delegate: unknown) {
  const bulkInsert = createSqliteBulkInserter(tableName);
  const target = delegate as { createMany: (args: { data: Record<string, unknown>[] }) => Promise<unknown> };
  return async (chunk: Record<string, unknown>[]) => {
    try {
      if (bulkInsert(chunk)) return;
    } catch (error) {
      logger.warn(
        `恢复：${tableName} 原生批量写入失败，回退 createMany`,
        error instanceof Error ? error.message : String(error),
      );
    }
    await target.createMany({ data: chunk });
  };
}

const RESTORE_CREATE_MANY_BATCH_SIZE = 500;

/** 交易明细走 `insertTransactionsViaJson`（一条 JSON 语句写一批）时的每批行数。 */
const RESTORE_FAST_INSERT_BATCH_SIZE = 2_000;

/**
 * 整个恢复是一个事务：从清空到写完关联数据，5 万多条交易的账簿实测要跑十几分钟。
 *
 * 旧代码写死的 `timeout: 300_000` 在 SQLite 上从来没生效过——事件循环被占死，计时器根本
 * 不会跑（实测跑满 14 分钟也没被掐断）。分段让步之后计时器会真的触发，所以必须给足时间，
 * 否则恢复会在第 5 分钟被 Prisma 主动回滚。需要调整时用 `MMH_RESTORE_TX_TIMEOUT_MS`。
 */
const RESTORE_TRANSACTION_TIMEOUT_MS = (() => {
  const parsed = Number(process.env.MMH_RESTORE_TX_TIMEOUT_MS ?? "");
  return Number.isFinite(parsed) && parsed >= 60_000 ? parsed : 30 * 60_000;
})();

/**
 * 把执行权交还给事件循环（切一次宏任务）。
 *
 * 恢复跑在**一个**大事务里，而 SQLite 走 better-sqlite3 同步驱动：每个 `await` 都由微任务
 * 立刻兑现，从不回到宏任务队列。一次 6 万条交易的恢复会让整个进程 15 分钟无法响应任何
 * HTTP 请求 —— 前端轮询拿不到新进度（界面定在最后一个百分比）、Prisma 的事务超时计时器
 * 也不会触发。分段写入后显式让出一次事件循环，轮询和定时器才有机会执行。
 */
function yieldToEventLoop() {
  return new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
}

/**
 * 按时间节流的事件循环让步：清库这种「很多条小语句」的阶段不必每条都切一次宏任务。
 */
function createYieldTicker(intervalMs = 75) {
  let lastYieldAt = Date.now();
  return async () => {
    const now = Date.now();
    if (now - lastYieldAt < intervalMs) return;
    lastYieldAt = now;
    await yieldToEventLoop();
  };
}

type RawExecuteClient = {
  $executeRawUnsafe: (query: string, ...values: unknown[]) => Promise<unknown>;
};

async function createMappedRecordsInChunks<T>(
  delegate: unknown,
  records: T[],
  mapper: (record: T) => Record<string, unknown> | null,
  options: {
    batchSize?: number;
    nullDateKeys?: Set<string>;
    afterChunk?: (completed: number, total: number) => void | Promise<void>;
    fastInsert?: (records: Record<string, unknown>[]) => Promise<void>;
  } = {},
) {
  if (records.length === 0) return;
  const batchSize = options.batchSize ?? RESTORE_CREATE_MANY_BATCH_SIZE;
  const nullDateKeys = options.nullDateKeys ?? new Set<string>();
  const target = delegate as { createMany: (args: { data: Record<string, unknown>[] }) => Promise<unknown> };
  let completed = 0;
  let batch: Record<string, unknown>[] = [];

  const flush = async () => {
    if (batch.length === 0) return;
    const normalized = batch.map((record) => normalizeRecordDates(record, nullDateKeys));
    if (options.fastInsert) {
      await options.fastInsert(normalized);
    } else {
      await target.createMany({ data: normalized });
    }
    batch = [];
    await options.afterChunk?.(completed, records.length);
    await yieldToEventLoop();
  };

  for (const record of records) {
    completed += 1;
    const mapped = mapper(record);
    if (mapped) {
      batch.push(mapped);
    }
    if (batch.length >= batchSize) {
      await flush();
    }
  }
  await flush();
}

type RestoredCategoryRecord = {
  id: string;
  name: string;
  type: string;
  icon: string | null;
  parentId: string | null;
  householdId: string;
  isSystem: boolean;
};

function buildRestoredCategoryBatches(items: Record<string, unknown>[], householdId: string) {
  const records: RestoredCategoryRecord[] = [];
  const seenIds = new Set<string>();

  for (const item of items) {
    const id = backupText(item.id).trim();
    if (!id || seenIds.has(id)) continue;
    seenIds.add(id);

    const parentId = backupText(item.parentId).trim();
    records.push({
      id,
      name: backupText(item.name).trim() || "未命名分类",
      type: backupText(item.type, "expense"),
      icon: item.icon == null ? null : String(item.icon),
      parentId: parentId || null,
      householdId,
      isSystem: Boolean(item.isSystem),
    });
  }

  const recordIds = new Set(records.map((record) => record.id));
  for (const record of records) {
    if (record.parentId === record.id || !recordIds.has(record.parentId ?? "")) {
      record.parentId = null;
    }
  }

  const recordById = new Map(records.map((record) => [record.id, record]));
  const usedNames = new Set<string>();
  for (const record of records) {
    let candidateName = record.name;
    if (usedNames.has(candidateName)) {
      const parentName = record.parentId ? recordById.get(record.parentId)?.name.trim() : "";
      const baseName = `${parentName || "分类"}·${record.name}`;
      let suffix = 2;
      candidateName = baseName;
      while (usedNames.has(candidateName)) {
        candidateName = `${baseName}（${suffix}）`;
        suffix += 1;
      }
    }
    record.name = candidateName;
    usedNames.add(candidateName);
  }

  const pending = new Map(records.map((record) => [record.id, record]));
  const inserted = new Set<string>();
  const batches: RestoredCategoryRecord[][] = [];

  while (pending.size > 0) {
    const batch: RestoredCategoryRecord[] = [];
    for (const record of pending.values()) {
      if (!record.parentId || inserted.has(record.parentId)) {
        batch.push(record);
      }
    }

    if (batch.length === 0) {
      const firstPending = pending.values().next().value;
      if (!firstPending) break;
      firstPending.parentId = null;
      continue;
    }

    batches.push(batch);
    for (const record of batch) {
      pending.delete(record.id);
      inserted.add(record.id);
    }
  }

  return batches;
}

function isSqliteRuntime() {
  const url = String(process.env.DATABASE_URL ?? "");
  return url === ":memory:" || url.startsWith("file:");
}

const TRANSACTION_RESTORE_COLUMNS = [
  { name: "id", select: 'x."id"' },
  { name: "date", select: "NULLIF(x.\"date\", '')::timestamptz" },
  // 入账日期没填的报表/旧备份行，恢复时同样替换成交易日期。
  { name: "postedAt", select: "COALESCE(NULLIF(x.\"postedAt\", '')::timestamptz, NULLIF(x.\"date\", '')::timestamptz)" },
  { name: "type", select: 'x."type"::"TransactionType"' },
  { name: "amount", select: "NULLIF(x.\"amount\", '')::numeric" },
  { name: "accountId", select: 'x."accountId"' },
  { name: "accountName", select: 'x."accountName"' },
  { name: "toAccountId", select: 'x."toAccountId"' },
  { name: "toAccountName", select: 'x."toAccountName"' },
  { name: "categoryId", select: 'x."categoryId"' },
  { name: "categoryName", select: 'x."categoryName"' },
  { name: "fundCode", select: 'x."fundCode"' },
  { name: "fundProductType", select: 'x."fundProductType"::"FundProductType"' },
  { name: "metalTypeId", select: 'x."metalTypeId"' },
  { name: "metalTypeName", select: 'x."metalTypeName"' },
  { name: "metalUnitId", select: 'x."metalUnitId"' },
  { name: "metalUnitName", select: 'x."metalUnitName"' },
  { name: "metalQuantity", select: "NULLIF(x.\"metalQuantity\", '')::numeric" },
  { name: "metalUnitPrice", select: "NULLIF(x.\"metalUnitPrice\", '')::numeric" },
  { name: "metalFee", select: "NULLIF(x.\"metalFee\", '')::numeric" },
  { name: "confirmDate", select: "NULLIF(x.\"confirmDate\", '')::timestamptz" },
  { name: "statementMonth", select: 'x."statementMonth"' },
  { name: "note", select: 'x."note"' },
  { name: "toNote", select: 'x."toNote"' },
  { name: "deletedAt", select: "NULLIF(x.\"deletedAt\", '')::timestamptz" },
  { name: "importBatchId", select: 'x."importBatchId"' },
  { name: "householdId", select: 'x."householdId"' },
  { name: "createdAt", select: "NULLIF(x.\"createdAt\", '')::timestamptz" },
  { name: "updatedAt", select: "NULLIF(x.\"updatedAt\", '')::timestamptz" },
  { name: "dayOrder", select: "NULLIF(x.\"dayOrder\", '')::integer" },
  { name: "currency", select: 'x."currency"' },
  { name: "paymentChannelId", select: 'x."paymentChannelId"' },
  { name: "paymentChannelName", select: 'x."paymentChannelName"' },
  { name: "counterpartyInstitutionId", select: 'x."counterpartyInstitutionId"' },
  { name: "counterpartyInstitutionName", select: 'x."counterpartyInstitutionName"' },
  { name: "status", select: 'x."status"::"TransactionStatus"' },
  { name: "fundArrivalAmount", select: "NULLIF(x.\"fundArrivalAmount\", '')::numeric" },
  { name: "fundArrivalDate", select: "NULLIF(x.\"fundArrivalDate\", '')::timestamptz" },
  { name: "depositAnnualRate", select: "NULLIF(x.\"depositAnnualRate\", '')::numeric" },
  { name: "depositInterest", select: "NULLIF(x.\"depositInterest\", '')::numeric" },
  { name: "depositSourceEntryId", select: 'x."depositSourceEntryId"' },
  { name: "depositMaturityAction", select: 'x."depositMaturityAction"' },
  { name: "depositInterestPayoutFrequency", select: 'x."depositInterestPayoutFrequency"' },
  { name: "depositInterestCalcBasis", select: 'x."depositInterestCalcBasis"' },
  { name: "fundSourceEntryId", select: 'x."fundSourceEntryId"' },
  { name: "principalAmount", select: "NULLIF(x.\"principalAmount\", '')::numeric" },
  { name: "interestAmount", select: "NULLIF(x.\"interestAmount\", '')::numeric" },
  { name: "feeAmount", select: "NULLIF(x.\"feeAmount\", '')::numeric" },
  { name: "fundConfirmDate", select: "NULLIF(x.\"fundConfirmDate\", '')::timestamptz" },
  { name: "fundFee", select: "NULLIF(x.\"fundFee\", '')::numeric" },
  { name: "fundNav", select: "NULLIF(x.\"fundNav\", '')::numeric" },
  { name: "fundSubtype", select: 'x."fundSubtype"::"FundSubtype"' },
  { name: "fundUnits", select: "NULLIF(x.\"fundUnits\", '')::numeric" },
  { name: "realizedProfit", select: "NULLIF(x.\"realizedProfit\", '')::numeric" },
  { name: "regularInvestPlanId", select: 'x."regularInvestPlanId"' },
  { name: "creditCardInstallmentPlanId", select: 'x."creditCardInstallmentPlanId"' },
  { name: "installmentNo", select: "NULLIF(x.\"installmentNo\", '')::integer" },
  { name: "installmentTotal", select: "NULLIF(x.\"installmentTotal\", '')::integer" },
  { name: "installmentPrincipal", select: "NULLIF(x.\"installmentPrincipal\", '')::numeric" },
  { name: "installmentInterest", select: "NULLIF(x.\"installmentInterest\", '')::numeric" },
  { name: "installmentRole", select: 'x."installmentRole"' },
  { name: "fundName", select: 'x."fundName"' },
  { name: "wealthProductId", select: 'x."wealthProductId"' },
  { name: "depositProductId", select: 'x."depositProductId"' },
  { name: "bondProductId", select: 'x."bondProductId"' },
  { name: "insuranceProductId", select: 'x."insuranceProductId"' },
  { name: "insuranceAction", select: 'x."insuranceAction"' },
  { name: "insuranceProductName", select: 'x."insuranceProductName"' },
  { name: "source", select: 'x."source"' },
  { name: "entryOrigin", select: 'x."entryOrigin"' },
  { name: "originalCurrency", select: 'x."originalCurrency"' },
  { name: "originalAmount", select: "NULLIF(x.\"originalAmount\", '')::numeric" },
  { name: "locationId", select: 'x."locationId"' },
  { name: "locationName", select: 'x."locationName"' },
  // 债券 / 报销差额 / 对账锁定：PostgreSQL 的快速插入路径是**独立的列白名单**，
  // 迁移映射补了字段却漏了这里，恢复照样静默丢列。
  { name: "bondSubtype", select: 'x."bondSubtype"::"FundSubtype"' },
  { name: "bondName", select: 'x."bondName"' },
  { name: "bondAnnualRate", select: "NULLIF(x.\"bondAnnualRate\", '')::numeric" },
  { name: "bondInterest", select: "NULLIF(x.\"bondInterest\", '')::numeric" },
  { name: "bondArrivalDate", select: "NULLIF(x.\"bondArrivalDate\", '')::timestamptz" },
  { name: "bondConfirmDate", select: "NULLIF(x.\"bondConfirmDate\", '')::timestamptz" },
  { name: "bondFee", select: "NULLIF(x.\"bondFee\", '')::numeric" },
  { name: "reimbursementDifferenceAmount", select: "NULLIF(x.\"reimbursementDifferenceAmount\", '')::numeric" },
  { name: "reimbursementDifferenceCategoryName", select: 'x."reimbursementDifferenceCategoryName"' },
  { name: "reconciledAt", select: "NULLIF(x.\"reconciledAt\", '')::timestamptz" },
  { name: "reconciledBalance", select: "NULLIF(x.\"reconciledBalance\", '')::numeric" },
  // 2026-11-21 券 / 包抵扣：主交易存 voucherAmount，券包 income 分录用
  // voucherSourceEntryId 指回主交易（恢复后要能反查回填编辑窗）。
  { name: "voucherAmount", select: "NULLIF(x.\"voucherAmount\", '')::numeric" },
  { name: "voucherSourceEntryId", select: 'x."voucherSourceEntryId"' },
  // 2026-12-02 合并还款批次：同一次还款的多笔转账共用一个 id，明细按它折叠成一行。
  { name: "transferGroupId", select: 'x."transferGroupId"' },
] as const;

const TRANSACTION_RESTORE_INSERT_SQL = `INSERT INTO "transactions" (${TRANSACTION_RESTORE_COLUMNS
  .map((column) => `"${column.name}"`)
  .join(", ")}) SELECT ${TRANSACTION_RESTORE_COLUMNS.map((column) => column.select).join(", ")} FROM jsonb_to_recordset($1::jsonb) AS x(${TRANSACTION_RESTORE_COLUMNS
  .map((column) => `"${column.name}" text`)
  .join(", ")})`;

async function insertTransactionsViaJson(delegate: RawExecuteClient, records: Record<string, unknown>[]) {
  if (records.length === 0) return;
  await delegate.$executeRawUnsafe(TRANSACTION_RESTORE_INSERT_SQL, JSON.stringify(records));
}

const SQLITE_STOCK_RESTORE_SCHEMA_SQL = [
  `CREATE TABLE IF NOT EXISTS "stock_securities" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "householdId" TEXT NOT NULL,
    "market" TEXT NOT NULL,
    "stockCode" TEXT NOT NULL,
    "stockName" TEXT NOT NULL,
    "currency" TEXT NOT NULL DEFAULT 'CNY',
    "exchange" TEXT,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "stock_securities_householdId_fkey" FOREIGN KEY ("householdId") REFERENCES "Household"("id") ON DELETE CASCADE ON UPDATE CASCADE
  )`,
  `CREATE TABLE IF NOT EXISTS "stock_holdings" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "householdId" TEXT NOT NULL,
    "accountId" TEXT NOT NULL,
    "securityId" TEXT NOT NULL,
    "market" TEXT NOT NULL,
    "stockCode" TEXT NOT NULL,
    "stockName" TEXT,
    "quantity" DECIMAL NOT NULL DEFAULT 0,
    "avgCost" DECIMAL NOT NULL DEFAULT 0,
    "cost" DECIMAL NOT NULL DEFAULT 0,
    "latestPrice" DECIMAL,
    "marketValue" DECIMAL NOT NULL DEFAULT 0,
    "historicalProfit" DECIMAL NOT NULL DEFAULT 0,
    "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "stock_holdings_householdId_fkey" FOREIGN KEY ("householdId") REFERENCES "Household"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "stock_holdings_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "Account"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "stock_holdings_securityId_fkey" FOREIGN KEY ("securityId") REFERENCES "stock_securities"("id") ON DELETE CASCADE ON UPDATE CASCADE
  )`,
  `CREATE TABLE IF NOT EXISTS "stock_transactions" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "householdId" TEXT NOT NULL,
    "stockAccountId" TEXT NOT NULL,
    "cashAccountId" TEXT,
    "cashEntryId" TEXT,
    "securityId" TEXT,
    "market" TEXT NOT NULL,
    "stockCode" TEXT NOT NULL,
    "stockName" TEXT,
    "action" TEXT NOT NULL,
    "source" TEXT DEFAULT 'manual',
    "tradeDate" DATETIME NOT NULL,
    "settleDate" DATETIME,
    "grossAmount" DECIMAL NOT NULL,
    "netAmount" DECIMAL,
    "quantity" DECIMAL,
    "price" DECIMAL,
    "fee" DECIMAL,
    "commission" DECIMAL,
    "stampTax" DECIMAL,
    "transferFee" DECIMAL,
    "exchangeFee" DECIMAL,
    "regulatoryFee" DECIMAL,
    "otherFee" DECIMAL,
    "realizedProfit" DECIMAL,
    "externalLinkId" TEXT,
    "brokerTradeId" TEXT,
    "note" TEXT,
    "deletedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "stock_transactions_householdId_fkey" FOREIGN KEY ("householdId") REFERENCES "Household"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "stock_transactions_stockAccountId_fkey" FOREIGN KEY ("stockAccountId") REFERENCES "Account"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "stock_transactions_cashAccountId_fkey" FOREIGN KEY ("cashAccountId") REFERENCES "Account"("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "stock_transactions_securityId_fkey" FOREIGN KEY ("securityId") REFERENCES "stock_securities"("id") ON DELETE SET NULL ON UPDATE CASCADE
  )`,
  `CREATE TABLE IF NOT EXISTS "stock_price_cache" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "securityId" TEXT,
    "market" TEXT NOT NULL,
    "stockCode" TEXT NOT NULL,
    "priceDate" DATETIME NOT NULL,
    "closePrice" DECIMAL NOT NULL,
    "currency" TEXT NOT NULL DEFAULT 'CNY',
    "source" TEXT NOT NULL DEFAULT 'manual',
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "stock_price_cache_securityId_fkey" FOREIGN KEY ("securityId") REFERENCES "stock_securities"("id") ON DELETE SET NULL ON UPDATE CASCADE
  )`,
  `CREATE TABLE IF NOT EXISTS "stock_fee_rules" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "accountId" TEXT NOT NULL,
    "securityId" TEXT,
    "market" TEXT,
    "stockCode" TEXT,
    "feeType" TEXT NOT NULL,
    "direction" TEXT NOT NULL DEFAULT 'both',
    "rate" DECIMAL,
    "amount" DECIMAL,
    "minAmount" DECIMAL,
    "currency" TEXT NOT NULL DEFAULT 'CNY',
    "effectiveDate" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "source" TEXT NOT NULL DEFAULT 'manual',
    "note" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "stock_fee_rules_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "Account"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "stock_fee_rules_securityId_fkey" FOREIGN KEY ("securityId") REFERENCES "stock_securities"("id") ON DELETE SET NULL ON UPDATE CASCADE
  )`,
  `CREATE TABLE IF NOT EXISTS "stock_market_fee_rules" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "householdId" TEXT,
    "market" TEXT NOT NULL,
    "stockCode" TEXT,
    "feeType" TEXT NOT NULL,
    "direction" TEXT NOT NULL DEFAULT 'both',
    "rate" DECIMAL,
    "amount" DECIMAL,
    "minAmount" DECIMAL,
    "currency" TEXT NOT NULL DEFAULT 'CNY',
    "effectiveDate" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "source" TEXT NOT NULL DEFAULT 'system',
    "sourceUrl" TEXT,
    "note" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "stock_market_fee_rules_householdId_fkey" FOREIGN KEY ("householdId") REFERENCES "Household"("id") ON DELETE CASCADE ON UPDATE CASCADE
  )`,
  `CREATE TABLE IF NOT EXISTS "stock_brokerage_catalog" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "name" TEXT NOT NULL,
    "shortName" TEXT,
    "aliases" TEXT,
    "registryCode" TEXT,
    "officialWebsite" TEXT,
    "source" TEXT NOT NULL DEFAULT 'manual',
    "sourceUrl" TEXT,
    "sourceUpdatedAt" DATETIME,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS "stock_securities_householdId_market_stockCode_key" ON "stock_securities"("householdId", "market", "stockCode")`,
  `CREATE INDEX IF NOT EXISTS "stock_securities_householdId_stockName_idx" ON "stock_securities"("householdId", "stockName")`,
  `CREATE INDEX IF NOT EXISTS "stock_securities_market_stockCode_idx" ON "stock_securities"("market", "stockCode")`,
  `CREATE UNIQUE INDEX IF NOT EXISTS "stock_holdings_accountId_securityId_key" ON "stock_holdings"("accountId", "securityId")`,
  `CREATE INDEX IF NOT EXISTS "stock_holdings_householdId_accountId_idx" ON "stock_holdings"("householdId", "accountId")`,
  `CREATE INDEX IF NOT EXISTS "stock_holdings_accountId_idx" ON "stock_holdings"("accountId")`,
  `CREATE INDEX IF NOT EXISTS "stock_holdings_securityId_idx" ON "stock_holdings"("securityId")`,
  `CREATE INDEX IF NOT EXISTS "stock_holdings_market_stockCode_idx" ON "stock_holdings"("market", "stockCode")`,
  `CREATE UNIQUE INDEX IF NOT EXISTS "stock_transactions_cashEntryId_key" ON "stock_transactions"("cashEntryId")`,
  `CREATE UNIQUE INDEX IF NOT EXISTS "stock_transactions_householdId_stockAccountId_externalLinkId_key" ON "stock_transactions"("householdId", "stockAccountId", "externalLinkId")`,
  `CREATE INDEX IF NOT EXISTS "stock_transactions_householdId_stockAccountId_tradeDate_idx" ON "stock_transactions"("householdId", "stockAccountId", "tradeDate")`,
  `CREATE INDEX IF NOT EXISTS "stock_transactions_cashAccountId_tradeDate_idx" ON "stock_transactions"("cashAccountId", "tradeDate")`,
  `CREATE INDEX IF NOT EXISTS "stock_transactions_securityId_tradeDate_idx" ON "stock_transactions"("securityId", "tradeDate")`,
  `CREATE INDEX IF NOT EXISTS "stock_transactions_market_stockCode_tradeDate_idx" ON "stock_transactions"("market", "stockCode", "tradeDate")`,
  `CREATE INDEX IF NOT EXISTS "stock_transactions_brokerTradeId_idx" ON "stock_transactions"("brokerTradeId")`,
  `CREATE INDEX IF NOT EXISTS "stock_transactions_deletedAt_idx" ON "stock_transactions"("deletedAt")`,
  `CREATE UNIQUE INDEX IF NOT EXISTS "stock_price_cache_market_stockCode_priceDate_key" ON "stock_price_cache"("market", "stockCode", "priceDate")`,
  `CREATE INDEX IF NOT EXISTS "stock_price_cache_securityId_priceDate_idx" ON "stock_price_cache"("securityId", "priceDate")`,
  `CREATE INDEX IF NOT EXISTS "stock_price_cache_priceDate_idx" ON "stock_price_cache"("priceDate")`,
  `CREATE INDEX IF NOT EXISTS "stock_fee_rules_accountId_feeType_direction_idx" ON "stock_fee_rules"("accountId", "feeType", "direction")`,
  `CREATE INDEX IF NOT EXISTS "stock_fee_rules_accountId_securityId_feeType_direction_idx" ON "stock_fee_rules"("accountId", "securityId", "feeType", "direction")`,
  `CREATE INDEX IF NOT EXISTS "stock_fee_rules_accountId_market_stockCode_feeType_direction_idx" ON "stock_fee_rules"("accountId", "market", "stockCode", "feeType", "direction")`,
  `CREATE INDEX IF NOT EXISTS "stock_fee_rules_effectiveDate_idx" ON "stock_fee_rules"("effectiveDate")`,
  `CREATE INDEX IF NOT EXISTS "stock_market_fee_rules_householdId_market_stockCode_feeType_direction_idx" ON "stock_market_fee_rules"("householdId", "market", "stockCode", "feeType", "direction")`,
  `CREATE INDEX IF NOT EXISTS "stock_market_fee_rules_market_stockCode_feeType_direction_idx" ON "stock_market_fee_rules"("market", "stockCode", "feeType", "direction")`,
  `CREATE INDEX IF NOT EXISTS "stock_market_fee_rules_effectiveDate_idx" ON "stock_market_fee_rules"("effectiveDate")`,
  `CREATE UNIQUE INDEX IF NOT EXISTS "stock_brokerage_catalog_name_key" ON "stock_brokerage_catalog"("name")`,
  `CREATE INDEX IF NOT EXISTS "stock_brokerage_catalog_shortName_idx" ON "stock_brokerage_catalog"("shortName")`,
  `CREATE INDEX IF NOT EXISTS "stock_brokerage_catalog_registryCode_idx" ON "stock_brokerage_catalog"("registryCode")`,
  `CREATE INDEX IF NOT EXISTS "stock_brokerage_catalog_isActive_idx" ON "stock_brokerage_catalog"("isActive")`,
] as const;

const SQLITE_PROPERTY_RESTORE_SCHEMA_SQL = [
  `CREATE TABLE IF NOT EXISTS "property_assets" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "householdId" TEXT NOT NULL,
    "accountId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "propertyType" TEXT,
    "address" TEXT,
    "currency" TEXT NOT NULL DEFAULT 'CNY',
    "purchaseDate" DATETIME,
    "purchasePrice" DECIMAL,
    "cost" DECIMAL NOT NULL DEFAULT 0,
    "marketValue" DECIMAL NOT NULL DEFAULT 0,
    "latestValuationDate" DATETIME,
    "status" TEXT NOT NULL DEFAULT 'active',
    "note" TEXT,
    "deletedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "property_assets_householdId_fkey" FOREIGN KEY ("householdId") REFERENCES "Household"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "property_assets_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "Account"("id") ON DELETE CASCADE ON UPDATE CASCADE
  )`,
  `CREATE TABLE IF NOT EXISTS "property_valuations" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "householdId" TEXT NOT NULL,
    "propertyAssetId" TEXT NOT NULL,
    "valuationDate" DATETIME NOT NULL,
    "marketValue" DECIMAL NOT NULL,
    "source" TEXT NOT NULL DEFAULT 'manual',
    "note" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "property_valuations_householdId_fkey" FOREIGN KEY ("householdId") REFERENCES "Household"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "property_valuations_propertyAssetId_fkey" FOREIGN KEY ("propertyAssetId") REFERENCES "property_assets"("id") ON DELETE CASCADE ON UPDATE CASCADE
  )`,
  `CREATE TABLE IF NOT EXISTS "property_asset_depreciations" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "householdId" TEXT NOT NULL,
    "propertyAssetId" TEXT NOT NULL,
    "periodMonth" DATETIME NOT NULL,
    "amount" DECIMAL NOT NULL,
    "accumulatedAfter" DECIMAL NOT NULL,
    "basisCost" DECIMAL NOT NULL,
    "basisSalvage" DECIMAL NOT NULL,
    "basisMonths" INTEGER NOT NULL,
    "method" TEXT NOT NULL DEFAULT 'straight_line',
    "note" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "property_asset_depreciations_householdId_fkey" FOREIGN KEY ("householdId") REFERENCES "Household"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "property_asset_depreciations_propertyAssetId_fkey" FOREIGN KEY ("propertyAssetId") REFERENCES "property_assets"("id") ON DELETE CASCADE ON UPDATE CASCADE
  )`,
  // 电子钱包的货基绑定区间（2026-11-19）：每段一个基金代码 + 起止日，换绑只关旧段。
  `CREATE TABLE IF NOT EXISTS "wallet_linked_funds" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "householdId" TEXT NOT NULL,
    "accountId" TEXT NOT NULL,
    "fundCode" TEXT NOT NULL,
    "fundName" TEXT,
    "startDate" DATETIME NOT NULL,
    "endDate" DATETIME,
    "note" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "wallet_linked_funds_householdId_fkey" FOREIGN KEY ("householdId") REFERENCES "Household"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "wallet_linked_funds_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "Account"("id") ON DELETE CASCADE ON UPDATE CASCADE
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS "wallet_linked_funds_accountId_startDate_key" ON "wallet_linked_funds"("accountId", "startDate")`,
  `CREATE INDEX IF NOT EXISTS "wallet_linked_funds_householdId_accountId_startDate_idx" ON "wallet_linked_funds"("householdId", "accountId", "startDate")`,
  `CREATE INDEX IF NOT EXISTS "wallet_linked_funds_householdId_fundCode_idx" ON "wallet_linked_funds"("householdId", "fundCode")`,
  `CREATE TABLE IF NOT EXISTS "property_transactions" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "householdId" TEXT NOT NULL,
    "accountId" TEXT NOT NULL,
    "cashAccountId" TEXT,
    "cashEntryId" TEXT,
    "propertyAssetId" TEXT NOT NULL,
    "action" TEXT NOT NULL DEFAULT 'purchase',
    "source" TEXT DEFAULT 'manual',
    "tradeDate" DATETIME NOT NULL,
    "settlementDate" DATETIME,
    "amount" DECIMAL NOT NULL,
    "fee" DECIMAL,
    "tax" DECIMAL,
    "realizedProfit" DECIMAL,
    "note" TEXT,
    "deletedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "property_transactions_householdId_fkey" FOREIGN KEY ("householdId") REFERENCES "Household"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "property_transactions_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "Account"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "property_transactions_cashAccountId_fkey" FOREIGN KEY ("cashAccountId") REFERENCES "Account"("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "property_transactions_propertyAssetId_fkey" FOREIGN KEY ("propertyAssetId") REFERENCES "property_assets"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "property_transactions_cashEntryId_fkey" FOREIGN KEY ("cashEntryId") REFERENCES "transactions"("id") ON DELETE SET NULL ON UPDATE CASCADE
  )`,
  `CREATE INDEX IF NOT EXISTS "property_assets_householdId_accountId_idx" ON "property_assets"("householdId", "accountId")`,
  `CREATE INDEX IF NOT EXISTS "property_assets_householdId_status_idx" ON "property_assets"("householdId", "status")`,
  `CREATE INDEX IF NOT EXISTS "property_assets_accountId_idx" ON "property_assets"("accountId")`,
  `CREATE INDEX IF NOT EXISTS "property_assets_deletedAt_idx" ON "property_assets"("deletedAt")`,
  `CREATE UNIQUE INDEX IF NOT EXISTS "property_asset_depreciations_propertyAssetId_periodMonth_key" ON "property_asset_depreciations"("propertyAssetId", "periodMonth")`,
  `CREATE INDEX IF NOT EXISTS "property_asset_depreciations_householdId_periodMonth_idx" ON "property_asset_depreciations"("householdId", "periodMonth")`,
  `CREATE INDEX IF NOT EXISTS "property_valuations_householdId_valuationDate_idx" ON "property_valuations"("householdId", "valuationDate")`,
  `CREATE INDEX IF NOT EXISTS "property_valuations_propertyAssetId_valuationDate_idx" ON "property_valuations"("propertyAssetId", "valuationDate")`,
  `CREATE UNIQUE INDEX IF NOT EXISTS "property_transactions_cashEntryId_key" ON "property_transactions"("cashEntryId") WHERE "cashEntryId" IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS "property_transactions_householdId_accountId_tradeDate_idx" ON "property_transactions"("householdId", "accountId", "tradeDate")`,
  `CREATE INDEX IF NOT EXISTS "property_transactions_cashAccountId_tradeDate_idx" ON "property_transactions"("cashAccountId", "tradeDate")`,
  `CREATE INDEX IF NOT EXISTS "property_transactions_propertyAssetId_tradeDate_idx" ON "property_transactions"("propertyAssetId", "tradeDate")`,
  `CREATE INDEX IF NOT EXISTS "property_transactions_deletedAt_idx" ON "property_transactions"("deletedAt")`,
] as const;

function quoteSqliteIdent(value: string) {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(value)) {
    throw new Error("Unsafe SQLite schema identifier");
  }
  return `"${value}"`;
}

async function ensureSqliteColumn(tableName: string, columnName: string, definition: string) {
  const columns = await prisma.$queryRawUnsafe<Array<{ name: string }>>(`PRAGMA table_info(${quoteSqliteIdent(tableName)})`);
  if (columns.length === 0 || columns.some((column) => column.name === columnName)) return;
  await prisma.$executeRawUnsafe(`ALTER TABLE ${quoteSqliteIdent(tableName)} ADD COLUMN ${quoteSqliteIdent(columnName)} ${definition}`);
}

type SqliteSchemaBackfillResult = {
  skippedColumns: string[];
};

function nativeInitSqlCandidates() {
  const candidates = new Set<string>();
  if (process.env.PRISMA_SCHEMA_PATH) {
    candidates.add(path.join(path.dirname(process.env.PRISMA_SCHEMA_PATH), "native-init.sql"));
  }
  candidates.add(path.join(process.cwd(), "prisma", "native-init.sql"));
  candidates.add(path.join(process.cwd(), "server", "prisma", "native-init.sql"));
  if (process.argv[1]) {
    candidates.add(path.join(path.dirname(process.argv[1]), "prisma", "native-init.sql"));
  }
  return [...candidates];
}

function findNativeInitSqlPath() {
  return nativeInitSqlCandidates().find((candidate) => fs.existsSync(candidate)) ?? null;
}

function splitSqlStatements(sql: string) {
  const statements: string[] = [];
  let current = "";
  let quote: string | null = null;
  for (let i = 0; i < sql.length; i += 1) {
    const char = sql[i];
    const next = sql[i + 1];
    current += char;
    if (quote) {
      if (char === quote) {
        if (next === quote) {
          current += next;
          i += 1;
        } else {
          quote = null;
        }
      }
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      continue;
    }
    if (char === ";") {
      const statement = current.slice(0, -1).trim();
      if (statement) statements.push(statement);
      current = "";
    }
  }
  const tail = current.trim();
  if (tail) statements.push(tail);
  return statements;
}

function splitSqlListItems(value: string) {
  const items: string[] = [];
  let current = "";
  let quote: string | null = null;
  let depth = 0;
  for (let i = 0; i < value.length; i += 1) {
    const char = value[i];
    const next = value[i + 1];
    if (quote) {
      current += char;
      if (char === quote) {
        if (next === quote) {
          current += next;
          i += 1;
        } else {
          quote = null;
        }
      }
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      current += char;
      continue;
    }
    if (char === "(") {
      depth += 1;
      current += char;
      continue;
    }
    if (char === ")") {
      depth = Math.max(0, depth - 1);
      current += char;
      continue;
    }
    if (char === "," && depth === 0) {
      const item = current.trim();
      if (item) items.push(item);
      current = "";
      continue;
    }
    current += char;
  }
  const tail = current.trim();
  if (tail) items.push(tail);
  return items;
}

function createTableNameFromStatement(statement: string) {
  const match = /^CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?"?([^"\s(]+)"?/i.exec(statement.trim());
  return match ? match[1] : "";
}

function createIndexTableNameFromStatement(statement: string) {
  const match = /^CREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:IF\s+NOT\s+EXISTS\s+)?"?[^"\s(]+"?\s+ON\s+"?([^"\s(]+)"?/i.exec(statement.trim());
  return match ? match[1] : "";
}

function createIndexStatementIfMissing(statement: string) {
  const trimmed = statement.trim();
  if (/^CREATE\s+(?:UNIQUE\s+)?INDEX\s+IF\s+NOT\s+EXISTS\s+/i.test(trimmed)) return trimmed;
  if (/^CREATE\s+UNIQUE\s+INDEX\s+/i.test(trimmed)) {
    return trimmed.replace(/^CREATE\s+UNIQUE\s+INDEX\s+/i, "CREATE UNIQUE INDEX IF NOT EXISTS ");
  }
  return trimmed.replace(/^CREATE\s+INDEX\s+/i, "CREATE INDEX IF NOT EXISTS ");
}

function createTableBodyFromStatement(statement: string) {
  const trimmed = statement.trim();
  const start = trimmed.indexOf("(");
  if (start < 0) return "";
  let body = "";
  let quote: string | null = null;
  let depth = 1;
  for (let i = start + 1; i < trimmed.length; i += 1) {
    const char = trimmed[i];
    const next = trimmed[i + 1];
    if (quote) {
      body += char;
      if (char === quote) {
        if (next === quote) {
          body += next;
          i += 1;
        } else {
          quote = null;
        }
      }
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      body += char;
      continue;
    }
    if (char === "(") {
      depth += 1;
      body += char;
      continue;
    }
    if (char === ")") {
      depth -= 1;
      if (depth === 0) return body;
      body += char;
      continue;
    }
    body += char;
  }
  return "";
}

function createTableColumnDefinitionsFromStatement(statement: string) {
  const columns: Array<{ name: string; definition: string }> = [];
  for (const item of splitSqlListItems(createTableBodyFromStatement(statement))) {
    const trimmed = item.trim();
    if (!trimmed || /^(?:CONSTRAINT|PRIMARY|FOREIGN|UNIQUE|CHECK)\b/i.test(trimmed)) continue;
    const quoted = /^"([^"]+)"\s+([\s\S]+)$/.exec(trimmed);
    if (quoted) {
      columns.push({ name: quoted[1], definition: quoted[2].trim() });
      continue;
    }
    const bare = /^([A-Za-z_][A-Za-z0-9_]*)\s+([\s\S]+)$/.exec(trimmed);
    if (bare) columns.push({ name: bare[1], definition: bare[2].trim() });
  }
  return columns;
}

function canAddColumnFromCreateTableDefinition(definition: string) {
  const upper = definition.toUpperCase();
  if (/\bPRIMARY\s+KEY\b|\bUNIQUE\b/.test(upper)) return false;
  if (/\bGENERATED\b|\bAS\s*\(/.test(upper)) return false;
  if (/\bNOT\s+NULL\b/.test(upper) && !/\bDEFAULT\b/.test(upper)) return false;
  if (/\bDEFAULT\s+(?:CURRENT_TIME|CURRENT_DATE|CURRENT_TIMESTAMP)\b/.test(upper)) return false;
  if (/\bDEFAULT\s*\(/.test(upper)) return false;
  return true;
}

async function sqliteTableExists(tableName: string) {
  const rows = await prisma.$queryRawUnsafe<Array<{ name: string }>>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
    tableName,
  );
  return rows.length > 0;
}

async function sqliteTableSql(tableName: string) {
  const rows = await prisma.$queryRawUnsafe<Array<{ sql: string | null }>>(
    "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?",
    tableName,
  );
  return rows[0]?.sql ?? "";
}

async function sqliteTableHasBrokenTxRecordCashEntryFk(tableName: string) {
  const sql = await sqliteTableSql(tableName);
  return /REFERENCES\s+"TxRecord"\s*\(\s*"id"\s*\)/i.test(sql);
}

async function rebuildSqliteTableWithoutBrokenTxRecordCashEntryFk(
  tableName: string,
  createSql: string,
) {
  if (!(await sqliteTableHasBrokenTxRecordCashEntryFk(tableName))) return;
  // A legacy table rebuild also drops its change triggers. Fall back to live
  // reports until native initialization reinstalls them and rotates the epoch.
  if (await sqliteTableExists("ReportSnapshot")) {
    await prisma.$executeRaw`DELETE FROM "ReportSnapshot" WHERE scope = '' AND slot = 'epoch'`;
  }
  const tempName = `${tableName}__txrecord_fk_fix`;
  const columns = [...(await sqliteColumnNames(tableName))];
  if (columns.length === 0) return;
  await prisma.$executeRawUnsafe(`DROP TABLE IF EXISTS ${quoteSqliteIdent(tempName)}`);
  await prisma.$executeRawUnsafe(
    `ALTER TABLE ${quoteSqliteIdent(tableName)} RENAME TO ${quoteSqliteIdent(tempName)}`,
  );
  await prisma.$executeRawUnsafe(createSql.replace(/CREATE TABLE IF NOT EXISTS/i, "CREATE TABLE"));
  const quotedColumns = columns.map((column) => quoteSqliteIdent(column)).join(", ");
  await prisma.$executeRawUnsafe(
    `INSERT INTO ${quoteSqliteIdent(tableName)} (${quotedColumns}) SELECT ${quotedColumns} FROM ${quoteSqliteIdent(tempName)}`,
  );
  await prisma.$executeRawUnsafe(`DROP TABLE ${quoteSqliteIdent(tempName)}`);
}

async function sqliteColumnNames(tableName: string) {
  const columns = await prisma.$queryRawUnsafe<Array<{ name: string }>>(`PRAGMA table_info(${quoteSqliteIdent(tableName)})`);
  return new Set(columns.map((column) => column.name));
}

async function sqliteIndexColumnsExist(tableName: string, columnNames: string[]) {
  if (!columnNames.length) return true;
  const existing = await sqliteColumnNames(tableName);
  return columnNames.every((columnName) => existing.has(columnName));
}

function createIndexColumnNamesFromStatement(statement: string) {
  const match = /\(([^()]*)\)\s*(?:WHERE\s+.*)?$/i.exec(statement.trim());
  if (!match) return [];
  const names: string[] = [];
  for (const item of splitSqlListItems(match[1])) {
    const normalized = item.trim().replace(/\s+(?:ASC|DESC)\s*$/i, "");
    const quoted = /^"([^"]+)"$/.exec(normalized);
    if (quoted) {
      names.push(quoted[1]);
      continue;
    }
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(normalized)) {
      names.push(normalized);
      continue;
    }
    return [];
  }
  return names;
}

async function applyNativeInitSqlSchemaBackfillForRestore(): Promise<SqliteSchemaBackfillResult> {
  const sqlPath = findNativeInitSqlPath();
  const result: SqliteSchemaBackfillResult = { skippedColumns: [] };
  if (!sqlPath) return result;

  const statements = splitSqlStatements(fs.readFileSync(sqlPath, "utf8"));
  for (const statement of statements) {
    if (!/^CREATE\s+TABLE\s+/i.test(statement)) continue;
    const tableName = createTableNameFromStatement(statement);
    if (!tableName || await sqliteTableExists(tableName)) continue;
    await prisma.$executeRawUnsafe(statement);
  }

  for (const statement of statements) {
    if (!/^CREATE\s+TABLE\s+/i.test(statement)) continue;
    const tableName = createTableNameFromStatement(statement);
    if (!tableName || !(await sqliteTableExists(tableName))) continue;
    const existingColumns = await sqliteColumnNames(tableName);
    for (const column of createTableColumnDefinitionsFromStatement(statement)) {
      if (existingColumns.has(column.name)) continue;
      const label = `${tableName}.${column.name}`;
      if (!canAddColumnFromCreateTableDefinition(column.definition)) {
        result.skippedColumns.push(label);
        continue;
      }
      try {
        await ensureSqliteColumn(tableName, column.name, column.definition);
        existingColumns.add(column.name);
      } catch {
        result.skippedColumns.push(label);
      }
    }
  }

  for (const statement of statements) {
    if (!/^CREATE\s+(?:UNIQUE\s+)?INDEX\s+/i.test(statement)) continue;
    const tableName = createIndexTableNameFromStatement(statement);
    if (!tableName || !(await sqliteTableExists(tableName))) continue;
    if (!(await sqliteIndexColumnsExist(tableName, createIndexColumnNamesFromStatement(statement)))) continue;
    try {
      await prisma.$executeRawUnsafe(createIndexStatementIfMissing(statement));
    } catch {
      // Compatible indexes are best-effort during restore preflight; data safety is guarded by table/column checks.
    }
  }

  return result;
}

export async function ensureSqliteRestoreCompatibilitySchema() {
  if (!isSqliteRuntime()) return;
  const propertyTransactionsCreateSql = SQLITE_PROPERTY_RESTORE_SCHEMA_SQL.find((statement) =>
    /CREATE TABLE IF NOT EXISTS "property_transactions"/i.test(statement),
  );
  if (propertyTransactionsCreateSql) {
    await rebuildSqliteTableWithoutBrokenTxRecordCashEntryFk(
      "property_transactions",
      propertyTransactionsCreateSql,
    );
  }
  for (const statement of [...SQLITE_STOCK_RESTORE_SCHEMA_SQL, ...SQLITE_PROPERTY_RESTORE_SCHEMA_SQL]) {
    await prisma.$executeRawUnsafe(statement);
  }
  const nativeSchemaBackfill = await applyNativeInitSqlSchemaBackfillForRestore();
  if (nativeSchemaBackfill.skippedColumns.length > 0) {
    restoreError(`当前 SQLite 数据库缺少无法自动补齐的字段：${nativeSchemaBackfill.skippedColumns.join("、")}。请先升级到包含显式数据库迁移的版本后再恢复。`);
  }
  await ensureSqliteColumn("UserSettings", "sessionDays", "INTEGER NOT NULL DEFAULT 30");
  await ensureSqliteColumn("entry_business_links", "stockTransactionId", "TEXT");
  await ensureSqliteColumn("entry_business_links", "propertyTransactionId", "TEXT");
  await ensureSqliteColumn("entry_business_links", "exchangeFundTransactionId", "TEXT");
  await prisma.$executeRawUnsafe(
    'CREATE TABLE IF NOT EXISTS "DepositProduct" ("id" TEXT NOT NULL PRIMARY KEY, "name" TEXT NOT NULL, "shortName" TEXT, "currency" TEXT NOT NULL DEFAULT \'CNY\', "annualRate" DECIMAL, "termDays" INTEGER, "note" TEXT, "isActive" BOOLEAN NOT NULL DEFAULT true, "householdId" TEXT NOT NULL, "institutionId" TEXT, "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP)',
  );
  await ensureSqliteColumn("DepositProduct", "institutionId", "TEXT");
  await prisma.$executeRawUnsafe('DROP INDEX IF EXISTS "DepositProduct_householdId_name_key"');
  await prisma.$executeRawUnsafe('CREATE UNIQUE INDEX IF NOT EXISTS "DepositProduct_householdId_institutionId_name_key" ON "DepositProduct"("householdId", "institutionId", "name")');
  await prisma.$executeRawUnsafe('CREATE INDEX IF NOT EXISTS "DepositProduct_householdId_isActive_name_idx" ON "DepositProduct"("householdId", "isActive", "name")');
  await prisma.$executeRawUnsafe('CREATE INDEX IF NOT EXISTS "DepositProduct_institutionId_idx" ON "DepositProduct"("institutionId")');
  await ensureSqliteColumn("transactions", "depositProductId", "TEXT");
  await ensureSqliteColumn("deposit_transactions", "depositProductId", "TEXT");
  await ensureSqliteColumn("transactions", "bondProductId", "TEXT");
  await ensureSqliteColumn("transactions", "transferGroupId", "TEXT");
  await prisma.$executeRawUnsafe(
    `CREATE INDEX IF NOT EXISTS "entry_business_links_stockTransactionId_idx" ON "entry_business_links"("stockTransactionId")`,
  );
  await prisma.$executeRawUnsafe(
    `CREATE INDEX IF NOT EXISTS "entry_business_links_propertyTransactionId_idx" ON "entry_business_links"("propertyTransactionId")`,
  );
}

function decodeBackupPackageKey(value: string) {
  const key = Buffer.from(value, "base64");
  if (key.length !== 32) {
    restoreError("当前系统备份加密密钥格式错误，无法处理加密备份");
  }
  return key;
}

async function getOrCreateBackupPackageKey() {
  const existing = await getSystemSetting(BACKUP_PACKAGE_KEY_SETTING);
  if (existing) {
    return decodeBackupPackageKey(existing);
  }

  const generatedValue = crypto.randomBytes(32).toString("base64");
  try {
    return decodeBackupPackageKey(await ensureSystemSetting(BACKUP_PACKAGE_KEY_SETTING, generatedValue));
  } catch {
    const retry = await getSystemSetting(BACKUP_PACKAGE_KEY_SETTING);
    if (retry) {
      return decodeBackupPackageKey(retry);
    }
    restoreError("当前系统无法创建备份加密密钥");
  }
}

async function getBackupPackageKey() {
  const existing = await getSystemSetting(BACKUP_PACKAGE_KEY_SETTING);
  if (!existing) {
    restoreError("当前系统缺少备份解密密钥，无法恢复该加密备份");
  }
  return decodeBackupPackageKey(existing);
}

function normalizeBackupPassphrase(value: string | null | undefined) {
  const passphrase = String(value ?? "").trim();
  return passphrase || null;
}

function deriveBackupPassphraseKey(passphrase: string, salt: Buffer, iterations: number) {
  return new Promise<Buffer>((resolve, reject) => {
    crypto.pbkdf2(passphrase, salt, iterations, 32, "sha256", (error, key) => {
      if (error) {
        reject(error);
        return;
      }
      resolve(key);
    });
  });
}

function backupPassphraseIterations(value: unknown) {
  const iterations = Number(value ?? BACKUP_PASSPHRASE_KDF_ITERATIONS);
  if (!Number.isInteger(iterations) || iterations < 100_000 || iterations > 1_000_000) {
    restoreError("备份加密参数错误");
  }
  return iterations;
}

function decodeBackupPassphraseSalt(value: unknown) {
  const salt = Buffer.from(String(value ?? ""), "base64");
  if (salt.length < 16) {
    restoreError("备份加密参数错误");
  }
  return salt;
}

async function getBackupEncryptionKey(options: BackupPackageEncryptionOptions = {}) {
  const passphrase = normalizeBackupPassphrase(options.passphrase);
  if (passphrase) {
    const salt = crypto.randomBytes(16);
    const iterations = BACKUP_PASSPHRASE_KDF_ITERATIONS;
    const key = await deriveBackupPassphraseKey(passphrase, salt, iterations);
    return {
      key,
      metadata: {
        keySource: BACKUP_PASSPHRASE_KEY_SOURCE,
        kdf: BACKUP_PASSPHRASE_KDF,
        iterations,
        salt: salt.toString("base64"),
      },
    };
  }

  const key = await getOrCreateBackupPackageKey();
  return {
    key,
    metadata: {
      keySource: BACKUP_PACKAGE_KEY_SETTING,
    },
  };
}

async function getBackupDecryptionKey(
  encryption: Record<string, unknown>,
  options: BackupPackageEncryptionOptions = {},
) {
  const keySource = String(encryption.keySource ?? "");
  if (keySource === BACKUP_PASSPHRASE_KEY_SOURCE) {
    if (String(encryption.kdf ?? "") !== BACKUP_PASSPHRASE_KDF) {
      restoreError("Unsupported backup passphrase encryption format");
    }
    const passphrase = normalizeBackupPassphrase(options.passphrase);
    if (!passphrase) {
      restoreError("Enter the backup passphrase used to create this encrypted backup");
    }
    return deriveBackupPassphraseKey(
      passphrase,
      decodeBackupPassphraseSalt(encryption.salt),
      backupPassphraseIterations(encryption.iterations),
    );
  }

  if (keySource === BACKUP_PACKAGE_KEY_SETTING) {
    try {
      return await getBackupPackageKey();
    } catch (error) {
      if (error instanceof Error && error.message.includes("缺少备份解密密钥")) {
        restoreError("This backup was encrypted with a legacy system key that this deployment no longer holds. Re-export it from the original system, or restore it on the system that still has the key.");
      }
      throw error;
    }
  }

  restoreError("Unsupported backup encryption key source");
}

/**
 * Builds the household backup package. With a passphrase the payload is
 * AES-256-GCM encrypted. Without one the payload is plain unless the caller
 * explicitly requests legacy system-key encryption.
 */
async function encryptCompressedBackupPayload(
  compressedPayload: Buffer,
  meta: { exportedAt: HouseholdBackupPayload["exportedAt"]; scope: HouseholdBackupPayload["scope"] },
  options: BackupPackageEncryptionOptions,
) {
  const iv = crypto.randomBytes(12);
  const { key, metadata } = await getBackupEncryptionKey(options);
  const cipher = crypto.createCipheriv(ENCRYPTED_BACKUP_ALGORITHM, key, iv);
  const ciphertext = Buffer.concat([cipher.update(compressedPayload), cipher.final()]);

  return {
    app: "MMH" as const,
    packageType: "encrypted-backup" as const,
    packageVersion: ENCRYPTED_BACKUP_PACKAGE_VERSION,
    encrypted: true,
    payloadEncoding: BACKUP_PAYLOAD_ENCODING,
    exportedAt: meta.exportedAt,
    scope: meta.scope,
    encryption: {
      algorithm: ENCRYPTED_BACKUP_ALGORITHM,
      ...metadata,
      iv: iv.toString("base64"),
      authTag: cipher.getAuthTag().toString("base64"),
    },
    ciphertext: ciphertext.toString("base64"),
  };
}

export async function encryptBackupPayload(
  payload: HouseholdBackupPayload,
  options: BackupPackageEncryptionOptions = {},
) {
  if (!normalizeBackupPassphrase(options.passphrase) && !options.useSystemKeyWhenNoPassphrase) {
    return {
      ...payload,
      encrypted: false,
    };
  }
  // 先压缩再加密：反过来密文是高熵字节，gzip 只能省掉 base64 的 33%（实测 120MB vs 6MB）。
  return encryptCompressedBackupPayload(encodeBackupPayloadJson(payload), {
    exportedAt: payload.exportedAt,
    scope: payload.scope,
  }, options);
}

/**
 * 流式版本的加密封装：载荷 JSON 分块产出、边压边加密，只有压缩后的密文（MB 级）
 * 进入内存，不再为整份载荷生成 100MB+ 的 JSON 字符串。产出的信封与 encryptBackupPayload 完全一致。
 */
export async function encryptBackupPayloadFromJsonChunks(
  jsonChunks: AsyncIterable<string>,
  meta: { exportedAt: HouseholdBackupPayload["exportedAt"]; scope: HouseholdBackupPayload["scope"] },
  options: BackupPackageEncryptionOptions = {},
) {
  if (!normalizeBackupPassphrase(options.passphrase) && !options.useSystemKeyWhenNoPassphrase) {
    throw new Error("encryptBackupPayloadFromJsonChunks requires a passphrase or system key encryption");
  }
  const compressedPayload = await encodeBackupPayloadJsonFromChunks(jsonChunks);
  return encryptCompressedBackupPayload(compressedPayload, meta, options);
}

export async function decryptBackupPackage(
  raw: unknown,
  options: BackupPackageEncryptionOptions = {},
) {
  const packageObject = ensureObject(raw, "payload");
  // Plain packages carry the payload directly, so nothing to decrypt.
  if (packageObject.encrypted !== true) return raw;
  if (packageObject.app !== "MMH" || packageObject.packageType !== "encrypted-backup") {
    restoreError("This is not an MMH encrypted backup file");
  }

  const encryption = ensureObject(packageObject.encryption, "encryption");
  if (encryption.algorithm !== ENCRYPTED_BACKUP_ALGORITHM) {
    restoreError("Unsupported backup encryption format");
  }

  const key = await getBackupDecryptionKey(encryption, options);
  try {
    const iv = Buffer.from(String(encryption.iv ?? ""), "base64");
    const authTag = Buffer.from(String(encryption.authTag ?? ""), "base64");
    const ciphertext = Buffer.from(String(packageObject.ciphertext ?? ""), "base64");
    const decipher = crypto.createDecipheriv(ENCRYPTED_BACKUP_ALGORITHM, key, iv);
    decipher.setAuthTag(authTag);
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    // 新包是「先压缩后加密」；没有 payloadEncoding 的是老包，密文里直接就是 JSON。
    if (packageObject.payloadEncoding === BACKUP_PAYLOAD_ENCODING) {
      return decodeBackupPayloadJson(plaintext);
    }
    return JSON.parse(plaintext.toString("utf8")) as unknown;
  } catch {
    if (String(encryption.keySource ?? "") === BACKUP_PASSPHRASE_KEY_SOURCE) {
      restoreError("Backup passphrase does not match. Check the passphrase set when the backup was created; legacy backups without one used the user password.");
    }
    restoreError("The backup file cannot be decrypted or is corrupted");
  }
}

/**
 * Builds the whole-database (SQLite snapshot) backup package. With a
 * passphrase the snapshot bytes are AES-256-GCM encrypted. Without one the
 * snapshot is plain unless the caller explicitly requests legacy system-key
 * encryption.
 */
export async function encryptBackupBytes(
  bytes: Buffer,
  scope: HouseholdBackupPayload["scope"] & { container?: "sqlite-snapshot" },
  exportedAt: Date,
  options: BackupPackageEncryptionOptions = {},
) {
  if (!normalizeBackupPassphrase(options.passphrase) && !options.useSystemKeyWhenNoPassphrase) {
    return {
      app: "MMH" as const,
      packageType: "sqlite-backup" as const,
      packageVersion: ENCRYPTED_BACKUP_PACKAGE_VERSION,
      encrypted: false,
      exportedAt,
      scope,
      sqlite: bytes.toString("base64"),
    };
  }
  const iv = crypto.randomBytes(12);
  const { key, metadata } = await getBackupEncryptionKey(options);
  const cipher = crypto.createCipheriv(ENCRYPTED_BACKUP_ALGORITHM, key, iv);
  // 先压再加密：快照是整库文件，直接加密后外层 gzip 只能省掉 base64 的 33%
  //（77.8MB 的库出包仍有 ~78MB）；先压后加密是 ~13MB。
  const ciphertext = Buffer.concat([cipher.update(encodeBackupSnapshotBytes(bytes)), cipher.final()]);

  return {
    app: "MMH" as const,
    packageType: "encrypted-sqlite-backup" as const,
    packageVersion: ENCRYPTED_BACKUP_PACKAGE_VERSION,
    encrypted: true,
    exportedAt,
    scope,
    /** 密文里是 gzip 过的快照；老包没有这个字段，密文里是裸快照。 */
    payloadEncoding: BACKUP_PAYLOAD_ENCODING,
    encryption: {
      algorithm: ENCRYPTED_BACKUP_ALGORITHM,
      ...metadata,
      iv: iv.toString("base64"),
      authTag: cipher.getAuthTag().toString("base64"),
    },
    ciphertext: ciphertext.toString("base64"),
  };
}

export async function decryptBackupBytes(
  raw: unknown,
  options: BackupPackageEncryptionOptions = {},
): Promise<Buffer> {
  const packageObject = ensureObject(raw, "payload");
  if (packageObject.encrypted !== true) {
    if (packageObject.app !== "MMH" || packageObject.packageType !== "sqlite-backup") {
      restoreError("This is not an MMH database backup file");
    }
    const bytes = Buffer.from(String(packageObject.sqlite ?? ""), "base64");
    if (bytes.length === 0) {
      restoreError("The database backup file is missing its snapshot content");
    }
    return bytes;
  }
  if (packageObject.app !== "MMH" || packageObject.packageType !== "encrypted-sqlite-backup") {
    restoreError("This is not an MMH database backup file");
  }

  const encryption = ensureObject(packageObject.encryption, "encryption");
  if (encryption.algorithm !== ENCRYPTED_BACKUP_ALGORITHM) {
    restoreError("Unsupported backup encryption format");
  }

  const key = await getBackupDecryptionKey(encryption, options);
  try {
    const iv = Buffer.from(String(encryption.iv ?? ""), "base64");
    const authTag = Buffer.from(String(encryption.authTag ?? ""), "base64");
    const ciphertext = Buffer.from(String(packageObject.ciphertext ?? ""), "base64");
    const decipher = crypto.createDecipheriv(ENCRYPTED_BACKUP_ALGORITHM, key, iv);
    decipher.setAuthTag(authTag);
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    // 新包是「先压缩后加密」；没有 payloadEncoding 的是老包，密文里直接就是快照字节。
    return packageObject.payloadEncoding === BACKUP_PAYLOAD_ENCODING
      ? decodeBackupSnapshotBytes(plaintext)
      : plaintext;
  } catch {
    if (String(encryption.keySource ?? "") === BACKUP_PASSPHRASE_KEY_SOURCE) {
      restoreError("Backup passphrase does not match. Check the passphrase set when the backup was created; legacy backups without one used the user password.");
    }
    restoreError("The backup file cannot be decrypted or is corrupted");
  }
}

const RESTORABLE_GLOBAL_SYSTEM_SETTING_KEYS = new Set([
  "access_password",
  "api_key_encryption_master",
  "backup_package_encryption_key",
  "ledger_creation_invite_code",
  "resend_config",
]);

const HOUSEHOLD_SETTING_NAME_PREFIXES = HOUSEHOLD_SCOPED_SETTING_NAMES.map((name) => `${name}:`);

/**
 * A household-scoped key that belongs to some other ledger — usually one that
 * has already been deleted. Such a row must never be exported: restoring it
 * cannot pick a target ledger (`remapHouseholdSystemSettingKey` only knows the
 * source and target ids), so it re-inserts the dead id verbatim.
 */
function belongsToAnotherHousehold(key: string, householdId: string) {
  const prefix = HOUSEHOLD_SETTING_NAME_PREFIXES.find((candidate) => key.startsWith(candidate));
  return prefix != null && key !== `${prefix}${householdId}`;
}

function settingsForBackup(
  settings: Array<{ key: string }>,
  backupScope: BackupScope,
  householdId: string,
  includeGlobals = true,
) {
  // The installation id identifies THIS deployment, so it is excluded even from
  // a full system backup: restoring that backup onto another deployment would
  // clone the id and the central registration service would merge the two
  // deployments' ledger inventories into one.
  const exportable = settings.filter(
    (setting) => setting.key !== INSTALLATION_ID_SETTING_KEY && !belongsToAnotherHousehold(setting.key, householdId),
  );
  if (backupScope === "system" && includeGlobals) return exportable;
  const householdKeys = new Set(householdScopedSettingKeys(householdId));
  return exportable.filter(
    (setting) =>
      householdKeys.has(setting.key) || (includeGlobals && RESTORABLE_GLOBAL_SYSTEM_SETTING_KEYS.has(setting.key)),
  );
}

function remapHouseholdSystemSettingKey(key: string, sourceHouseholdId: string, targetHouseholdId: string) {
  for (const name of HOUSEHOLD_SCOPED_SETTING_NAMES) {
    if (key === systemSettingKey(name, sourceHouseholdId) || key === systemSettingKey(name, targetHouseholdId)) {
      return systemSettingKey(name, targetHouseholdId);
    }
  }
  return null;
}

export function buildBackupFileName(householdName: string, exportedAt: Date, format: "json" | "xlsx" | "mmh-backup") {
  const suffix = format;
  return `${safeFilePart(householdName)}-backup-${exportedAt.toISOString().replace(/[:.]/g, "-")}.${suffix}`;
}

/**
 * 包文件字节一律由 src/lib/server/backup-package.ts 生成（gzip）。
 * 这里保留一个薄封装只是为了让调用方无需关心编码细节；**不要**在这里改回 JSON 字符串，
 * scripts/check-backup-package.cjs 会把绕过编码器的写法判红。
 */

function importBatchesForBackup<T extends { rawText?: string | null }>(importBatches: T[]) {
  return importBatches.map((item) => ({
    ...item,
    rawText: null,
  }));
}

export function buildTableExportFileName(householdName: string, exportedAt: Date) {
  return `${safeFilePart(householdName)}-table-export-${exportedAt.toISOString().replace(/[:.]/g, "-")}.xlsx`;
}

export async function buildHouseholdBackupPayload(
  householdId: string,
  exportedBy: ExportedBy,
  options: {
    ensureBackupPackageKey?: boolean;
    backupScope?: BackupScope;
    omitImportBatchRawText?: boolean;
    omitTransactionDisplayNames?: boolean;
    /**
     * 多账簿系统备份里的「其余账簿」分组：带上自己的用户和账簿级设置，
     * 但不重复带全局表（行情缓存、命令别名、系统设置……由主组带一次就够）。
     */
    groupOnly?: boolean;
    /**
     * 流式导出专用：不把三张按流水量线性增长的大表读进内存，返回空数组，
     * 由 create*BackupJsonStream 按批读取并直接写出 JSON 分块。
     */
    omitStreamedCollections?: boolean;
  } = {},
) {
  const backupScope: BackupScope = options.backupScope === "system" ? "system" : "household";
  const isSystemBackup = backupScope === "system";
  const includeGlobals = isSystemBackup && options.groupOnly !== true;
  const household = await prisma.household.findUnique({
    where: { id: householdId },
  });
  if (!household) {
    restoreError("当前账簿不存在");
  }

  if (options.ensureBackupPackageKey !== false) {
    await getOrCreateBackupPackageKey();
  }

  const [
    users,
    accountGroups,
    institutions,
    counterparties,
    categories,
    tags,
    insuranceProductMasters,
    wealthProducts,
    depositProducts,
    bondProducts,
    repoProductCustoms,
    accounts,
    regularInvestPlans,
    creditCardInstallmentPlans,
    creditCardBillingDays,
    creditCardCreditLimits,
    loanRateAdjustments,
    loanCategories,
    settlementAgreements,
    reimbursements,
    reimbursementBatches,
    reimbursementItems,
    reimbursementTransactions,
    reimbursementSettlements,
    reimbursementSettlementTransactions,
    fundQueryApis,
    stockQuoteApis,
    statementRecognitionRules,
    importBatches,
    transactions,
    emailAccounts,
    statementMailAutoImports,
    preciousMetalTypes,
    preciousMetalUnits,
    fxRates,
    fxConversions,
    insuranceProducts,
    fundTransactions,
    fundTransactionCashFlows,
    insuranceTransactions,
    wealthTransactions,
    depositTransactions,
    bondTransactions,
    preciousMetalTransactions,
    stockSecurities,
    stockHoldings,
    stockTransactions,
    stockPriceCache,
    exchangeFundSecurities,
    exchangeFundHoldings,
    exchangeFundTransactions,
    stockFeeRules,
    stockMarketFeeRules,
    propertyAssets,
    propertyAssetDepreciations,
    walletLinkedFunds,
    propertyValuations,
    propertyTransactions,
    entryBusinessLinks,
    fundNavCaches,
    stockBrokerageCatalogs,
    // 这 5 个名字必须与下面 Promise.all 的查询顺序一一对应（蒸馏日志 → 命令测试结果 →
    // 命令别名 → 自选币种 → 币种申请）。错开两格会让包里的全局表互相串位，
    // 恢复时报 `Argument \`code\` is missing`（0.1.79 及更早版本踩过）。
    distillLogs,
    commandTestResults,
    commandAliases,
    approvedCurrencies,
    customCurrencyRequests,
    systemSettings,
    accessKeys,
    aiChannels,
    aiModels,
  ] = await Promise.all([
    // 成员是账簿的一部分，账簿备份也带（以前只带系统备份的成员，恢复完成员全丢）。
    // 「恢复后谁还能登录」不在这里决定：恢复端会保留目标机的当前登录用户，
    // 见 restoreHouseholdBackup 的清空分支与整库快照路径的 login-user 保留。
    prisma.user.findMany({ where: { householdId }, orderBy: [{ createdAt: "asc" }] }),
    prisma.accountGroup.findMany({ where: { householdId }, orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }] }),
    prisma.institution.findMany({ where: { householdId }, orderBy: [{ name: "asc" }] }),
    prisma.counterparty.findMany({ where: { householdId }, orderBy: [{ createdAt: "asc" }] }),
    prisma.category.findMany({ where: { householdId }, orderBy: [{ type: "asc" }, { name: "asc" }] }),
    prisma.tag.findMany({ where: { householdId }, orderBy: [{ name: "asc" }] }),
    prisma.insuranceProductMaster.findMany({ where: { householdId }, orderBy: [{ createdAt: "asc" }] }),
    prisma.wealthProduct.findMany({ where: { householdId }, orderBy: [{ createdAt: "asc" }] }),
    prisma.depositProduct.findMany({ where: { householdId }, orderBy: [{ createdAt: "asc" }] }),
    prisma.bondProduct.findMany({ where: { householdId }, orderBy: [{ createdAt: "asc" }] }),
    prisma.repoProductCustom.findMany({ where: { householdId }, orderBy: [{ createdAt: "asc" }] }),
    runSerialized(() => prisma.account.findMany({ where: { householdId }, orderBy: [{ createdAt: "asc" }] })),
    prisma.regularInvestPlan.findMany({ where: { householdId }, orderBy: [{ createdAt: "asc" }] }),
    prisma.creditCardInstallmentPlan.findMany({ where: { householdId }, orderBy: [{ createdAt: "asc" }] }),
    prisma.creditCardBillingDay.findMany({
      where: { Account: { householdId } },
      orderBy: [{ accountId: "asc" }, { effectiveDate: "asc" }],
    }),
    prisma.creditCardCreditLimit.findMany({
      where: { Account: { householdId } },
      orderBy: [{ accountId: "asc" }, { effectiveDate: "asc" }],
    }),
    prisma.loanRateAdjustment.findMany({ where: { householdId }, orderBy: [{ effectiveDate: "asc" }] }),
    prisma.loanCategory.findMany({
      where: { householdId },
      orderBy: [{ sortOrder: "asc" }, { name: "asc" }],
    }),
    prisma.settlementAgreement.findMany({ where: { householdId }, orderBy: [{ createdAt: "asc" }] }),
    prisma.reimbursement.findMany({ where: { householdId }, orderBy: [{ createdAt: "asc" }] }),
    prisma.reimbursementBatch.findMany({ where: { householdId }, orderBy: [{ createdAt: "asc" }] }),
    prisma.reimbursementItem.findMany({ where: { Reimbursement: { householdId } }, orderBy: [{ createdAt: "asc" }] }),
    prisma.reimbursementTransaction.findMany({
      where: { Reimbursement: { householdId } },
      orderBy: [{ createdAt: "asc" }],
    }),
    prisma.reimbursementSettlement.findMany({
      where: { Reimbursement: { householdId } },
      orderBy: [{ createdAt: "asc" }],
    }),
    prisma.reimbursementSettlementTransaction.findMany({
      where: { Settlement: { Reimbursement: { householdId } } },
      orderBy: [{ createdAt: "asc" }],
    }),
    prisma.fundQueryApi.findMany({
      where: includeGlobals
        ? { OR: [{ householdId }, { householdId: null }] }
        : { householdId },
      orderBy: [{ createdAt: "asc" }],
    }),
    // 内置的东财 / 腾讯两行 householdId 为 null，由查询侧 ensureDefaultStockQuoteApis 自愈补齐，
    // 不随快照走：code 唯一，写回时会与目标实例的 seed 行撞键。用户自建的源完整往返。
    prisma.stockQuoteApi.findMany({
      where: { householdId },
      orderBy: [{ priority: "asc" }, { createdAt: "asc" }],
    }),
    prisma.statementRecognitionRule.findMany({ where: { householdId }, orderBy: [{ priority: "desc" }, { hitCount: "desc" }, { updatedAt: "desc" }] }),
    runSerialized(() => prisma.importBatch.findMany({ where: { householdId }, orderBy: [{ createdAt: "asc" }] })),
    options.omitStreamedCollections
      ? Promise.resolve([])
      : runSerialized(() => prisma.txRecord.findMany({ where: { householdId }, orderBy: [{ createdAt: "asc" }] })),
    prisma.emailAccount.findMany({ where: { householdId }, orderBy: [{ createdAt: "asc" }] }),
    prisma.statementMailAutoImport.findMany({ where: { householdId }, orderBy: [{ createdAt: "asc" }] }),
    prisma.preciousMetalType.findMany({ where: { householdId }, orderBy: [{ sortOrder: "asc" }, { name: "asc" }] }),
    prisma.preciousMetalUnit.findMany({ where: { householdId }, orderBy: [{ sortOrder: "asc" }, { name: "asc" }] }),
    prisma.fxRate.findMany({ where: { householdId }, orderBy: [{ rateDate: "asc" }] }),
    prisma.fxConversion.findMany({ where: { householdId }, orderBy: [{ createdAt: "asc" }] }),
    prisma.insuranceProduct.findMany({ where: { householdId }, orderBy: [{ createdAt: "asc" }] }),
    options.omitStreamedCollections
      ? Promise.resolve([])
      : prisma.fundTransaction.findMany({ where: { householdId }, orderBy: [{ createdAt: "asc" }] }),
    prisma.fundTransactionCashFlow.findMany({
      where: { FundTransaction: { householdId } },
      orderBy: [{ createdAt: "asc" }],
    }),
    prisma.insuranceTransaction.findMany({ where: { householdId }, orderBy: [{ createdAt: "asc" }] }),
    prisma.wealthTransaction.findMany({ where: { householdId }, orderBy: [{ createdAt: "asc" }] }),
    prisma.depositTransaction.findMany({ where: { householdId }, orderBy: [{ createdAt: "asc" }] }),
    prisma.bondTransaction.findMany({ where: { householdId }, orderBy: [{ createdAt: "asc" }] }),
    prisma.preciousMetalTransaction.findMany({ where: { householdId }, orderBy: [{ createdAt: "asc" }] }),
    optionalPrismaFindMany<Record<string, unknown>>(
      prisma,
      "stockSecurity",
      { where: { householdId }, orderBy: [{ market: "asc" }, { stockCode: "asc" }] },
      { tableNames: ["stock_securities"] },
    ),
    optionalPrismaFindMany<Record<string, unknown>>(
      prisma,
      "stockHolding",
      { where: { householdId }, orderBy: [{ accountId: "asc" }, { market: "asc" }, { stockCode: "asc" }] },
      { tableNames: ["stock_holdings"] },
    ),
    optionalPrismaFindMany<Record<string, unknown>>(
      prisma,
      "stockTransaction",
      { where: { householdId }, orderBy: [{ createdAt: "asc" }] },
      { tableNames: ["stock_transactions"] },
    ),
    optionalPrismaFindMany<Record<string, unknown>>(
      prisma,
      "stockPriceCache",
      { where: { StockSecurity: { is: { householdId } } }, orderBy: [{ priceDate: "asc" }, { market: "asc" }, { stockCode: "asc" }] },
      { tableNames: ["stock_price_cache", "stock_securities"] },
    ),
    optionalPrismaFindMany<Record<string, unknown>>(
      prisma,
      "exchangeFundSecurity",
      { where: { householdId }, orderBy: [{ market: "asc" }, { fundCode: "asc" }] },
      { tableNames: ["exchange_fund_securities"] },
    ),
    optionalPrismaFindMany<Record<string, unknown>>(
      prisma,
      "exchangeFundHolding",
      { where: { householdId }, orderBy: [{ accountId: "asc" }, { market: "asc" }, { fundCode: "asc" }] },
      { tableNames: ["exchange_fund_holdings"] },
    ),
    optionalPrismaFindMany<Record<string, unknown>>(
      prisma,
      "exchangeFundTransaction",
      { where: { householdId }, orderBy: [{ createdAt: "asc" }] },
      { tableNames: ["exchange_fund_transactions"] },
    ),
    optionalPrismaFindMany<Record<string, unknown>>(
      prisma,
      "stockFeeRule",
      { where: { Account: { householdId } }, orderBy: [{ accountId: "asc" }, { effectiveDate: "asc" }] },
      { tableNames: ["stock_fee_rules"] },
    ),
    optionalPrismaFindMany<Record<string, unknown>>(
      prisma,
      "stockMarketFeeRule",
      { where: { householdId }, orderBy: [{ market: "asc" }, { effectiveDate: "asc" }] },
      { tableNames: ["stock_market_fee_rules"] },
    ),
    optionalPrismaFindMany<Record<string, unknown>>(
      prisma,
      "propertyAsset",
      { where: { householdId }, orderBy: [{ createdAt: "asc" }] },
      { tableNames: ["property_assets"] },
    ),
    optionalPrismaFindMany<Record<string, unknown>>(
      prisma,
      "propertyAssetDepreciation",
      { where: { householdId }, orderBy: [{ periodMonth: "asc" }, { createdAt: "asc" }] },
      { tableNames: ["property_asset_depreciations"] },
    ),
    // 电子钱包的货基绑定区间（2026-11-19）：同一钱包不同时间绑不同基金的历史，
    // 丢了会让「某天该用哪只基金的万份收益」无从判断，必须随包导出。
    optionalPrismaFindMany<Record<string, unknown>>(
      prisma,
      "walletLinkedFund",
      { where: { householdId }, orderBy: [{ accountId: "asc" }, { startDate: "asc" }] },
      { tableNames: ["wallet_linked_funds"] },
    ),
    optionalPrismaFindMany<Record<string, unknown>>(
      prisma,
      "propertyValuation",
      { where: { householdId }, orderBy: [{ valuationDate: "asc" }, { createdAt: "asc" }] },
      { tableNames: ["property_valuations"] },
    ),
    optionalPrismaFindMany<Record<string, unknown>>(
      prisma,
      "propertyTransaction",
      { where: { householdId }, orderBy: [{ createdAt: "asc" }] },
      { tableNames: ["property_transactions"] },
    ),
    options.omitStreamedCollections
      ? Promise.resolve([])
      : runSerialized(() => prisma.entryBusinessLink.findMany({ where: { householdId }, orderBy: [{ createdAt: "asc" }] })),
    includeGlobals
      ? prisma.fundNavCache.findMany({ orderBy: [{ fundCode: "asc" }, { navDate: "asc" }] })
      : Promise.resolve([]),
    includeGlobals
      ? optionalPrismaFindMany<Record<string, unknown>>(
          prisma,
          "stockBrokerageCatalog",
          { orderBy: [{ name: "asc" }] },
          { tableNames: ["stock_brokerage_catalog"] },
        )
      : Promise.resolve([]),
    includeGlobals
      ? prisma.distillLog.findMany({ orderBy: [{ createdAt: "asc" }] })
      : Promise.resolve([]),
    includeGlobals
      ? prisma.commandTestResult.findMany({ orderBy: [{ createdAt: "asc" }] })
      : Promise.resolve([]),
    includeGlobals
      ? prisma.commandAlias.findMany({ orderBy: [{ category: "asc" }, { key: "asc" }] })
      : Promise.resolve([]),
    includeGlobals
      ? prisma.approvedCurrency.findMany({ orderBy: [{ code: "asc" }] })
      : Promise.resolve([]),
    includeGlobals
      ? prisma.customCurrencyRequest.findMany({ orderBy: [{ createdAt: "asc" }] })
      : Promise.resolve([]),
    prisma.systemSetting.findMany({ orderBy: [{ key: "asc" }] }),
    includeGlobals ? prisma.accessKey.findMany({ orderBy: [{ createdAt: "asc" }] }) : Promise.resolve([]),
    includeGlobals ? prisma.aiChannel.findMany({ orderBy: [{ createdAt: "asc" }] }) : Promise.resolve([]),
    includeGlobals ? prisma.aiModel.findMany({ orderBy: [{ createdAt: "asc" }] }) : Promise.resolve([]),
  ]);
  const exportedSystemSettings = settingsForBackup(systemSettings, backupScope, householdId, includeGlobals);

  const userIds = users.map((item) => item.id);
  const accountIds = accounts.map((item) => item.id);

  const [
    userSettings,
    accountAliases,
    billOverrides,
    creditCardCycles,
    fundConfirmDays,
    fundFeeRates,
    fundHoldings,
    preciousMetalHoldings,
    fundSnapshots,
    attachments,
    entryTags,
    householdPreferences,
  ] = await Promise.all([
    userIds.length > 0
      ? prisma.userSettings.findMany({ where: { userId: { in: userIds } }, orderBy: [{ createdAt: "asc" }] })
      : Promise.resolve([]),
    accountIds.length > 0
      ? prisma.accountAlias.findMany({ where: { accountId: { in: accountIds } }, orderBy: [{ createdAt: "asc" }] })
      : Promise.resolve([]),
    accountIds.length > 0
      ? prisma.billOverride.findMany({ where: { accountId: { in: accountIds } }, orderBy: [{ createdAt: "asc" }] })
      : Promise.resolve([]),
    accountIds.length > 0
      ? prisma.creditCardCycle.findMany({ where: { accountId: { in: accountIds } }, orderBy: [{ createdAt: "asc" }] })
      : Promise.resolve([]),
    accountIds.length > 0
      ? prisma.fundConfirmDays.findMany({ where: { accountId: { in: accountIds } }, orderBy: [{ createdAt: "asc" }] })
      : Promise.resolve([]),
    accountIds.length > 0
      ? prisma.fundFeeRate.findMany({ where: { accountId: { in: accountIds } }, orderBy: [{ createdAt: "asc" }] })
      : Promise.resolve([]),
    accountIds.length > 0
      ? prisma.fundHolding.findMany({ where: { accountId: { in: accountIds } }, orderBy: [{ accountId: "asc" }, { fundCode: "asc" }] })
      : Promise.resolve([]),
    accountIds.length > 0
      ? prisma.preciousMetalHolding.findMany({ where: { accountId: { in: accountIds } }, orderBy: [{ accountId: "asc" }, { metalTypeName: "asc" }] })
      : Promise.resolve([]),
    accountIds.length > 0
      ? prisma.fundSnapshot.findMany({ where: { accountId: { in: accountIds } }, orderBy: [{ accountId: "asc" }, { snapshotDate: "asc" }] })
      : Promise.resolve([]),
    runSerialized(() => prisma.attachment.findMany({ where: { transactions: { householdId } }, orderBy: [{ createdAt: "asc" }] })),
    runSerialized(() => prisma.entryTag.findMany({
      where: { transactions: { householdId } },
      orderBy: [{ entryId: "asc" }, { tagId: "asc" }],
    })),
    prisma.householdPreference.findMany({ where: { householdId }, orderBy: [{ createdAt: "asc" }] }),
  ]);

  const exportedAt = new Date();

  return {
    app: "MMH" as const,
    formatVersion: BACKUP_FORMAT_VERSION,
    exportedAt,
    exportedBy: isSystemBackup ? exportedBy : null,
    scope: {
      householdId: household.id,
      householdName: household.name,
      backupScope,
    },
    counts: {
      users: users.length,
      accounts: accounts.length,
      transactions: transactions.length,
      statementRecognitionRules: statementRecognitionRules.length,
      categories: categories.length,
      tags: tags.length,
      institutions: institutions.length,
      counterparties: counterparties.length,
      emailAccounts: emailAccounts.length,
      statementMailAutoImports: statementMailAutoImports.length,
      fundQueryApis: fundQueryApis.length,
      stockQuoteApis: stockQuoteApis.length,
      regularInvestPlans: regularInvestPlans.length,
      businessTransactions:
        fundTransactions.length +
        insuranceTransactions.length +
        wealthTransactions.length +
        depositTransactions.length +
        bondTransactions.length +
        preciousMetalTransactions.length +
        stockTransactions.length +
        propertyTransactions.length,
      systemSettings: exportedSystemSettings.length,
      accessKeys: accessKeys.length,
      aiChannels: aiChannels.length,
      aiModels: aiModels.length,
      fundNavCaches: fundNavCaches.length,
      fundSnapshots: fundSnapshots.length,
      stockBrokerageCatalogs: stockBrokerageCatalogs.length,
      approvedCurrencies: approvedCurrencies.length,
      customCurrencyRequests: customCurrencyRequests.length,
      distillLogs: distillLogs.length,
      commandTestResults: commandTestResults.length,
      commandAliases: commandAliases.length,
      householdPreferences: householdPreferences.length,
    },
    data: {
      household,
      systemSettings: exportedSystemSettings,
      accessKeys,
      aiChannels,
      aiModels,
      users,
      userSettings,
      householdPreferences,
      accountGroups,
      institutions,
      counterparties,
      categories,
      tags,
      insuranceProductMasters,
      wealthProducts,
      depositProducts,
      bondProducts,
      repoProductCustoms,
      accounts,
      accountAliases,
      billOverrides,
      creditCardCycles,
      creditCardInstallmentPlans,
      creditCardBillingDays,
      creditCardCreditLimits,
      fundConfirmDays,
      fundFeeRates,
      fundHoldings,
      preciousMetalTypes,
      preciousMetalUnits,
      preciousMetalHoldings,
      loanRateAdjustments,
      loanCategories,
      settlementAgreements,
      reimbursements,
      reimbursementBatches,
      reimbursementItems,
      reimbursementTransactions,
      reimbursementSettlements,
      reimbursementSettlementTransactions,
      fundQueryApis,
      stockQuoteApis,
      statementRecognitionRules,
      regularInvestPlans,
      importBatches: options.omitImportBatchRawText === false ? importBatches : importBatchesForBackup(importBatches),
      transactions: options.omitTransactionDisplayNames === false
        ? transactions
        : transactionsForBackup(transactions, true),
      fxRates,
      fxConversions,
      insuranceProducts,
      fundTransactions,
      fundTransactionCashFlows,
      insuranceTransactions,
      wealthTransactions,
      depositTransactions,
      bondTransactions,
      preciousMetalTransactions,
      stockSecurities,
      stockHoldings,
      stockTransactions,
      stockPriceCache,
      exchangeFundSecurities,
      exchangeFundHoldings,
      exchangeFundTransactions,
      stockFeeRules,
      stockMarketFeeRules,
      propertyAssets,
      propertyAssetDepreciations,
      walletLinkedFunds,
      propertyValuations,
      propertyTransactions,
      entryBusinessLinks,
      fundNavCaches,
      fundSnapshots,
      stockBrokerageCatalogs,
      approvedCurrencies,
      customCurrencyRequests,
      distillLogs,
      commandTestResults,
      commandAliases,
      attachments,
      entryTags,
      emailAccounts,
      statementMailAutoImports,
    },
  };
}

/**
 * 系统备份：当前账簿 + 其余全部账簿 + 全局表。
 *
 * 为什么不能只有一本账簿：系统备份的语义是「把这台设备整体搬回来」，
 * 多账簿部署换机时若只带当前账簿，其余账簿就得一本一本手动导出再导入，
 * 而且用户、行情缓存、命令别名、系统设置这些全局数据也没人承载。
 *
 * 全局表只在主组（当前账簿，仍在 `data` 里）出现一次，其余账簿各自成组放进
 * `households[]`，只带自己的流水与账簿级设置 —— 否则一份 1216 行的行情缓存
 * 会被复制 N 遍。
 */
export async function buildSystemBackupPayload(householdId: string, exportedBy: ExportedBy) {
  const households = await prisma.household.findMany({ orderBy: [{ createdAt: "asc" }] });
  const primary = await buildHouseholdBackupPayload(householdId, exportedBy, { backupScope: "system" });
  const groups: HouseholdBackupGroup[] = [];
  for (const household of households) {
    if (household.id === householdId) continue;
    const group = await buildHouseholdBackupPayload(household.id, exportedBy, {
      backupScope: "system",
      ensureBackupPackageKey: false,
      groupOnly: true,
    });
    groups.push({ scope: group.scope, counts: group.counts, data: group.data });
  }
  return { ...primary, households: groups };
}

/**
 * 流式备份导出：JSON 直接按块写出，大表（流水、基金交易、业务链接）按主键分批读取。
 *
 * 背景（2026-12-16 线上事故）：8 万笔流水时整份载荷对象约 550MB，再 JSON.stringify 出
 * 186MB 字符串，在 Node 端 768MB old-space 上限下直接 OOM，而失败状态没写回又导致
 * 重启后每次系统任务都重新尝试备份，容器进入崩溃循环。这里让数据峰值只与「单批行数」
 * 有关，不再随账簿规模线性增长；产物仍是同一份 JSON / gzip 包格式，恢复端无需改动。
 */
const STREAMED_BACKUP_COLLECTION_KEYS = new Set(["transactions", "fundTransactions", "entryBusinessLinks"]);
const BACKUP_STREAM_BATCH_SIZE = 500;
const BACKUP_STREAM_CHUNK_CHARS = 64 * 1024;

export type BackupJsonStreamHandle = {
  exportedAt: Date;
  scope: HouseholdBackupPayload["scope"];
  json: AsyncIterable<string>;
};

async function* bufferBackupJsonChunks(chunks: AsyncIterable<string>): AsyncGenerator<string> {
  let buffer = "";
  for await (const chunk of chunks) {
    if (!chunk) continue;
    buffer += chunk;
    if (buffer.length >= BACKUP_STREAM_CHUNK_CHARS) {
      yield buffer;
      buffer = "";
    }
  }
  if (buffer) yield buffer;
}

async function* streamBackupRowsById<T extends { id: string }>(
  fetchBatch: (cursor: string | undefined) => Promise<T[]>,
): AsyncGenerator<T> {
  let cursor: string | undefined;
  while (true) {
    const rows = await fetchBatch(cursor);
    if (rows.length === 0) return;
    for (const row of rows) yield row;
    if (rows.length < BACKUP_STREAM_BATCH_SIZE) return;
    cursor = rows[rows.length - 1].id;
  }
}

async function* streamBackupTransactions(householdId: string, stripDisplayNames: boolean) {
  const rows = streamBackupRowsById((cursor) =>
    runSerialized(() =>
      prisma.txRecord.findMany({
        where: { householdId },
        orderBy: { id: "asc" },
        take: BACKUP_STREAM_BATCH_SIZE,
        ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      }),
    ),
  );
  for await (const row of rows) {
    const record = row as unknown as Record<string, unknown>;
    if (stripDisplayNames) {
      for (const field of TRANSACTION_BACKUP_DISPLAY_NAME_FIELDS) delete record[field];
    }
    yield record;
  }
}

async function* streamBackupFundTransactions(householdId: string) {
  yield* streamBackupRowsById((cursor) =>
    runSerialized(() =>
      prisma.fundTransaction.findMany({
        where: { householdId },
        orderBy: { id: "asc" },
        take: BACKUP_STREAM_BATCH_SIZE,
        ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      }),
    ),
  );
}

async function* streamBackupEntryBusinessLinks(householdId: string) {
  yield* streamBackupRowsById((cursor) =>
    runSerialized(() =>
      prisma.entryBusinessLink.findMany({
        where: { householdId },
        orderBy: { id: "asc" },
        take: BACKUP_STREAM_BATCH_SIZE,
        ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      }),
    ),
  );
}

async function* streamBackupDataEntries(
  payload: HouseholdBackupPayload,
  householdId: string,
  options: { stripTransactionDisplayNames: boolean; counts: Record<string, number> },
): AsyncGenerator<string> {
  const data = payload.data as unknown as Record<string, unknown>;
  let firstKey = true;
  for (const [key, value] of Object.entries(data)) {
    if (!firstKey) yield ",";
    firstKey = false;
    if (!STREAMED_BACKUP_COLLECTION_KEYS.has(key)) {
      const serialized = JSON.stringify(value);
      yield `${JSON.stringify(key)}:${serialized ?? "null"}`;
      continue;
    }
    yield `${JSON.stringify(key)}:[`;
    let firstRow = true;
    let rowCount = 0;
    const emitRow = (row: unknown) => {
      const text = `${firstRow ? "" : ","}${JSON.stringify(row)}`;
      firstRow = false;
      rowCount += 1;
      return text;
    };
    if (key === "transactions") {
      for await (const row of streamBackupTransactions(householdId, options.stripTransactionDisplayNames)) {
        yield emitRow(row);
      }
      options.counts.transactions = rowCount;
    } else if (key === "fundTransactions") {
      for await (const row of streamBackupFundTransactions(householdId)) {
        yield emitRow(row);
      }
      options.counts.businessTransactions =
        (Number(options.counts.businessTransactions) || 0) + rowCount;
    } else {
      for await (const row of streamBackupEntryBusinessLinks(householdId)) {
        yield emitRow(row);
      }
    }
    yield "]";
  }
}

async function* streamHouseholdBackupObjectContent(
  payload: HouseholdBackupPayload,
  householdId: string,
  options: { includeEnvelope: boolean; stripTransactionDisplayNames: boolean },
): AsyncGenerator<string> {
  const counts: Record<string, number> = { ...payload.counts };
  if (options.includeEnvelope) {
    yield `{"app":${JSON.stringify(payload.app)},"formatVersion":${payload.formatVersion},"exportedAt":${JSON.stringify(payload.exportedAt)},"exportedBy":${JSON.stringify(payload.exportedBy)},"scope":${JSON.stringify(payload.scope)},"data":{`;
  } else {
    yield `{"scope":${JSON.stringify(payload.scope)},"data":{`;
  }
  yield* streamBackupDataEntries(payload, householdId, {
    stripTransactionDisplayNames: options.stripTransactionDisplayNames,
    counts,
  });
  // counts 放在 data 之后写出：大表行数在流式读取时累计，不必为了计数整表驻留内存。
  yield `},"counts":${JSON.stringify(counts)}`;
}

export async function createHouseholdBackupJsonStream(
  householdId: string,
  exportedBy: ExportedBy,
  options: {
    backupScope?: BackupScope;
    plainPackage?: boolean;
    omitTransactionDisplayNames?: boolean;
  } = {},
): Promise<BackupJsonStreamHandle> {
  const payload = await buildHouseholdBackupPayload(householdId, exportedBy, {
    backupScope: options.backupScope,
    omitStreamedCollections: true,
    omitTransactionDisplayNames: options.omitTransactionDisplayNames,
  });
  const stripTransactionDisplayNames = options.omitTransactionDisplayNames !== false;
  const json = bufferBackupJsonChunks(
    (async function* () {
      yield* streamHouseholdBackupObjectContent(payload, householdId, {
        includeEnvelope: true,
        stripTransactionDisplayNames,
      });
      if (options.plainPackage) yield `,"encrypted":false`;
      yield "}";
    })(),
  );
  return { exportedAt: payload.exportedAt, scope: payload.scope, json };
}

export async function createSystemBackupJsonStream(
  householdId: string,
  exportedBy: ExportedBy,
  options: { plainPackage?: boolean; omitTransactionDisplayNames?: boolean } = {},
): Promise<BackupJsonStreamHandle> {
  const households = await prisma.household.findMany({ orderBy: [{ createdAt: "asc" }] });
  const primary = await buildHouseholdBackupPayload(householdId, exportedBy, {
    backupScope: "system",
    omitStreamedCollections: true,
    omitTransactionDisplayNames: options.omitTransactionDisplayNames,
  });
  const stripTransactionDisplayNames = options.omitTransactionDisplayNames !== false;
  const otherHouseholds = households.filter((household) => household.id !== householdId);
  const json = bufferBackupJsonChunks(
    (async function* () {
      yield* streamHouseholdBackupObjectContent(primary, householdId, {
        includeEnvelope: true,
        stripTransactionDisplayNames,
      });
      yield `,"households":[`;
      let firstGroup = true;
      for (const household of otherHouseholds) {
        if (!firstGroup) yield ",";
        firstGroup = false;
        const groupPayload = await buildHouseholdBackupPayload(household.id, exportedBy, {
          backupScope: "system",
          ensureBackupPackageKey: false,
          groupOnly: true,
          omitStreamedCollections: true,
          omitTransactionDisplayNames: options.omitTransactionDisplayNames,
        });
        yield* streamHouseholdBackupObjectContent(groupPayload, household.id, {
          includeEnvelope: false,
          stripTransactionDisplayNames,
        });
        yield "}";
      }
      yield "]";
      if (options.plainPackage) yield `,"encrypted":false`;
      yield "}";
    })(),
  );
  return { exportedAt: primary.exportedAt, scope: primary.scope, json };
}

/**
 * Excel caps sheet names at 31 characters and rejects `[]:*?/\`. Model names
 * such as `ReimbursementSettlementTransactions` are longer than that, and
 * `book_append_sheet` throws, which used to fail the whole table export with
 * "Sheet names cannot exceed 31 chars". Clamp + de-duplicate here so adding a
 * long model later truncates a header instead of breaking the export.
 */
function excelSheetName(name: string, used: Set<string>) {
  const cleaned = name.replace(/[[\]:*?/\\]/g, "-");
  const base = cleaned.slice(0, 31) || "Sheet";
  let candidate = base;
  let suffix = 2;
  while (used.has(candidate)) {
    const marker = `~${suffix}`;
    candidate = `${base.slice(0, 31 - marker.length)}${marker}`;
    suffix += 1;
  }
  used.add(candidate);
  return candidate;
}

async function buildHouseholdBackupWorkbook(payload: HouseholdBackupPayload) {
  const XLSX = await import("xlsx");
  const workbook = XLSX.utils.book_new();

  const sheets: Array<[string, Record<string, unknown>[]]> = [
    ["Summary", summaryRows(payload)],
    ["SystemSettings", sheetRows(payload.data.systemSettings)],
    ["Users", sheetRows(payload.data.users)],
    ["UserSettings", sheetRows(payload.data.userSettings)],
    ["HouseholdPreferences", sheetRows(payload.data.householdPreferences)],
    ["AccountGroups", sheetRows(payload.data.accountGroups)],
    ["Institutions", sheetRows(payload.data.institutions)],
    ["Counterparties", sheetRows(payload.data.counterparties)],
    ["Categories", sheetRows(payload.data.categories)],
    ["Tags", sheetRows(payload.data.tags)],
    ["InsuranceProductMasters", sheetRows(payload.data.insuranceProductMasters)],
    ["WealthProducts", sheetRows(payload.data.wealthProducts)],
    ["DepositProducts", sheetRows(payload.data.depositProducts)],
    ["BondProducts", sheetRows(payload.data.bondProducts)],
    ["RepoProductCustoms", sheetRows(payload.data.repoProductCustoms)],
    ["Accounts", sheetRows(payload.data.accounts)],
    ["AccountAliases", sheetRows(payload.data.accountAliases)],
    ["BillOverrides", sheetRows(payload.data.billOverrides)],
    ["CreditCardCycles", sheetRows(payload.data.creditCardCycles)],
    ["CreditCardInstallmentPlans", sheetRows(payload.data.creditCardInstallmentPlans)],
    ["CreditCardBillingDays", sheetRows(payload.data.creditCardBillingDays)],
    ["CreditCardCreditLimits", sheetRows(payload.data.creditCardCreditLimits)],
    ["FundConfirmDays", sheetRows(payload.data.fundConfirmDays)],
    ["FundFeeRates", sheetRows(payload.data.fundFeeRates)],
    ["FundHoldings", sheetRows(payload.data.fundHoldings)],
    ["PreciousMetalTypes", sheetRows(payload.data.preciousMetalTypes)],
    ["PreciousMetalUnits", sheetRows(payload.data.preciousMetalUnits)],
    ["PreciousMetalHoldings", sheetRows(payload.data.preciousMetalHoldings)],
    ["LoanRateAdjustments", sheetRows(payload.data.loanRateAdjustments)],
    ["SettlementAgreements", sheetRows(payload.data.settlementAgreements)],
    ["Reimbursements", sheetRows(payload.data.reimbursements)],
    ["ReimbursementBatches", sheetRows(payload.data.reimbursementBatches)],
    ["ReimbursementItems", sheetRows(payload.data.reimbursementItems)],
    ["ReimbursementTransactions", sheetRows(payload.data.reimbursementTransactions)],
    ["ReimbursementSettlements", sheetRows(payload.data.reimbursementSettlements)],
    ["ReimbursementSettlementTransactions", sheetRows(payload.data.reimbursementSettlementTransactions)],
    ["FundQueryApis", sheetRows(payload.data.fundQueryApis)],
    ["StockQuoteApis", sheetRows(payload.data.stockQuoteApis)],
    ["StatementRecognitionRules", sheetRows(payload.data.statementRecognitionRules)],
    ["RegularInvestPlans", sheetRows(payload.data.regularInvestPlans)],
    ["ImportBatches", sheetRows(payload.data.importBatches)],
    ["Transactions", labelTransactionRows(payload.data.transactions as Record<string, unknown>[])],
    ["FxRates", sheetRows(payload.data.fxRates)],
    ["FxConversions", sheetRows(payload.data.fxConversions)],
    ["InsuranceProducts", sheetRows(payload.data.insuranceProducts)],
    ["FundTransactions", sheetRows(payload.data.fundTransactions)],
    ["FundTransactionCashFlows", sheetRows(payload.data.fundTransactionCashFlows)],
    ["InsuranceTransactions", sheetRows(payload.data.insuranceTransactions)],
    ["WealthTransactions", sheetRows(payload.data.wealthTransactions)],
    ["DepositTransactions", sheetRows(payload.data.depositTransactions)],
    ["BondTransactions", sheetRows(payload.data.bondTransactions)],
    ["PreciousMetalTransactions", sheetRows(payload.data.preciousMetalTransactions)],
    ["StockSecurities", sheetRows(payload.data.stockSecurities)],
    ["StockHoldings", sheetRows(payload.data.stockHoldings)],
    ["StockTransactions", sheetRows(payload.data.stockTransactions)],
    ["StockPriceCache", sheetRows(payload.data.stockPriceCache)],
    ["ExchangeFundSecurities", sheetRows(payload.data.exchangeFundSecurities)],
    ["ExchangeFundHoldings", sheetRows(payload.data.exchangeFundHoldings)],
    ["ExchangeFundTransactions", sheetRows(payload.data.exchangeFundTransactions)],
    ["StockFeeRules", sheetRows(payload.data.stockFeeRules)],
    ["StockMarketFeeRules", sheetRows(payload.data.stockMarketFeeRules)],
    ["PropertyAssets", sheetRows(payload.data.propertyAssets)],
    ["PropertyAssetDepreciations", sheetRows(payload.data.propertyAssetDepreciations)],
    ["WalletLinkedFunds", sheetRows(payload.data.walletLinkedFunds)],
    ["PropertyValuations", sheetRows(payload.data.propertyValuations)],
    ["PropertyTransactions", sheetRows(payload.data.propertyTransactions)],
    ["EntryBusinessLinks", sheetRows(payload.data.entryBusinessLinks)],
    ["FundNavCache", sheetRows(payload.data.fundNavCaches)],
    ["FundSnapshots", sheetRows(payload.data.fundSnapshots)],
    ["StockBrokerageCatalog", sheetRows(payload.data.stockBrokerageCatalogs)],
    ["ApprovedCurrencies", sheetRows(payload.data.approvedCurrencies)],
    ["CustomCurrencyRequests", sheetRows(payload.data.customCurrencyRequests)],
    ["DistillLogs", sheetRows(payload.data.distillLogs)],
    ["CommandTestResults", sheetRows(payload.data.commandTestResults)],
    ["CommandAliases", sheetRows(payload.data.commandAliases)],
    ["Attachments", sheetRows(payload.data.attachments)],
    ["EntryTags", sheetRows(payload.data.entryTags)],
    ["EmailAccounts", sheetRows(payload.data.emailAccounts)],
  ];

  const usedSheetNames = new Set<string>();
  for (const [sheetName, rows] of sheets) {
    const worksheet = XLSX.utils.json_to_sheet(rows.length > 0 ? rows : [{ empty: "" }]);
    XLSX.utils.book_append_sheet(workbook, worksheet, excelSheetName(sheetName, usedSheetNames));
  }

  return XLSX.write(workbook, { type: "buffer", bookType: "xlsx" }) as Buffer;
}

export async function buildHouseholdTableExportWorkbook(payload: HouseholdBackupPayload) {
  const XLSX = await import("xlsx");
  const workbook = XLSX.utils.book_new();
  const accountNameById = buildAccountNameById(payload);
  const tableTransactions = withGeneratedAccountNames(
    payload.data.transactions as Record<string, unknown>[],
    accountNameById,
    [
      { idKey: "accountId", nameKey: "accountName" },
      { idKey: "toAccountId", nameKey: "toAccountName" },
    ],
  );
  const tableRegularInvestPlans = withGeneratedAccountNames(
    payload.data.regularInvestPlans as Record<string, unknown>[],
    accountNameById,
    [
      { idKey: "accountId", nameKey: "accountName" },
      { idKey: "cashAccountId", nameKey: "cashAccountName" },
    ],
  );

  const sheets: Array<[string, Record<string, unknown>[]]> = [
    ["Summary", summaryRows(payload)],
    ["Users", sheetRows(omitRecordFields(payload.data.users, new Set(["passwordHash"])))],
    ["AccountGroups", sheetRows(payload.data.accountGroups)],
    ["Institutions", sheetRows(payload.data.institutions)],
    ["Counterparties", sheetRows(payload.data.counterparties)],
    ["Categories", sheetRows(payload.data.categories)],
    ["Tags", sheetRows(payload.data.tags)],
    ["InsuranceProductMasters", sheetRows(payload.data.insuranceProductMasters)],
    ["WealthProducts", sheetRows(payload.data.wealthProducts)],
    ["DepositProducts", sheetRows(payload.data.depositProducts)],
    ["BondProducts", sheetRows(payload.data.bondProducts)],
    ["RepoProductCustoms", sheetRows(payload.data.repoProductCustoms)],
    ["Accounts", sheetRows(payload.data.accounts)],
    ["AccountAliases", sheetRows(payload.data.accountAliases)],
    ["BillOverrides", sheetRows(payload.data.billOverrides)],
    ["CreditCardCycles", sheetRows(payload.data.creditCardCycles)],
    ["CreditCardInstallmentPlans", sheetRows(payload.data.creditCardInstallmentPlans)],
    ["CreditCardBillingDays", sheetRows(payload.data.creditCardBillingDays)],
    ["CreditCardCreditLimits", sheetRows(payload.data.creditCardCreditLimits)],
    ["FundConfirmDays", sheetRows(payload.data.fundConfirmDays)],
    ["FundFeeRates", sheetRows(payload.data.fundFeeRates)],
    ["FundHoldings", sheetRows(payload.data.fundHoldings)],
    ["PreciousMetalTypes", sheetRows(payload.data.preciousMetalTypes)],
    ["PreciousMetalUnits", sheetRows(payload.data.preciousMetalUnits)],
    ["PreciousMetalHoldings", sheetRows(payload.data.preciousMetalHoldings)],
    ["LoanRateAdjustments", sheetRows(payload.data.loanRateAdjustments)],
    ["SettlementAgreements", sheetRows(payload.data.settlementAgreements)],
    ["Reimbursements", sheetRows(payload.data.reimbursements)],
    ["ReimbursementBatches", sheetRows(payload.data.reimbursementBatches)],
    ["ReimbursementItems", sheetRows(payload.data.reimbursementItems)],
    ["ReimbursementTransactions", sheetRows(payload.data.reimbursementTransactions)],
    ["ReimbursementSettlements", sheetRows(payload.data.reimbursementSettlements)],
    ["ReimbursementSettlementTransactions", sheetRows(payload.data.reimbursementSettlementTransactions)],
    ["FundQueryApis", sheetRows(payload.data.fundQueryApis)],
    ["StockQuoteApis", sheetRows(payload.data.stockQuoteApis)],
    ["StatementRecognitionRules", sheetRows(payload.data.statementRecognitionRules)],
    ["RegularInvestPlans", sheetRows(tableRegularInvestPlans)],
    ["ImportBatches", sheetRows(payload.data.importBatches)],
    ["Transactions", labelTransactionRows(tableTransactions)],
    ["FxRates", sheetRows(payload.data.fxRates)],
    ["FxConversions", sheetRows(payload.data.fxConversions)],
    ["InsuranceProducts", sheetRows(payload.data.insuranceProducts)],
    ["FundTransactions", sheetRows(payload.data.fundTransactions)],
    ["FundTransactionCashFlows", sheetRows(payload.data.fundTransactionCashFlows)],
    ["InsuranceTransactions", sheetRows(payload.data.insuranceTransactions)],
    ["WealthTransactions", sheetRows(payload.data.wealthTransactions)],
    ["DepositTransactions", sheetRows(payload.data.depositTransactions)],
    ["BondTransactions", sheetRows(payload.data.bondTransactions)],
    ["PreciousMetalTransactions", sheetRows(payload.data.preciousMetalTransactions)],
    ["StockSecurities", sheetRows(payload.data.stockSecurities)],
    ["StockHoldings", sheetRows(payload.data.stockHoldings)],
    ["StockTransactions", sheetRows(payload.data.stockTransactions)],
    ["StockPriceCache", sheetRows(payload.data.stockPriceCache)],
    ["ExchangeFundSecurities", sheetRows(payload.data.exchangeFundSecurities)],
    ["ExchangeFundHoldings", sheetRows(payload.data.exchangeFundHoldings)],
    ["ExchangeFundTransactions", sheetRows(payload.data.exchangeFundTransactions)],
    ["StockFeeRules", sheetRows(payload.data.stockFeeRules)],
    ["StockMarketFeeRules", sheetRows(payload.data.stockMarketFeeRules)],
    ["PropertyAssets", sheetRows(payload.data.propertyAssets)],
    ["PropertyAssetDepreciations", sheetRows(payload.data.propertyAssetDepreciations)],
    ["WalletLinkedFunds", sheetRows(payload.data.walletLinkedFunds)],
    ["PropertyValuations", sheetRows(payload.data.propertyValuations)],
    ["PropertyTransactions", sheetRows(payload.data.propertyTransactions)],
    ["EntryBusinessLinks", sheetRows(payload.data.entryBusinessLinks)],
    ["Attachments", sheetRows(payload.data.attachments)],
    ["EntryTags", sheetRows(payload.data.entryTags)],
  ];

  const usedSheetNames = new Set<string>();
  for (const [sheetName, rows] of sheets) {
    const worksheet = XLSX.utils.json_to_sheet(rows.length > 0 ? rows : [{ empty: "" }]);
    XLSX.utils.book_append_sheet(workbook, worksheet, excelSheetName(sheetName, usedSheetNames));
  }

  return XLSX.write(workbook, { type: "buffer", bookType: "xlsx" }) as Buffer;
}

/**
 * 2026-10-06 口径定版：旧备份用 `debt*` 命名，恢复时必须映射到 liability 口径，
 * 否则列名对不上会报错、source 前缀对不上会让统计与余额静默算错。
 * - 字段：debtDirection / debtPrincipalAmount / debtInterestAmount / debtFeeAmount
 * - 值：source 前缀 debt_ → liability_；机构类型 debt → lender
 */
const LEGACY_LIABILITY_FIELD_MAP: Record<string, string> = {
  debtDirection: "liabilityDirection",
  debtPrincipalAmount: "principalAmount",
  debtInterestAmount: "interestAmount",
  debtFeeAmount: "feeAmount",
};

function normalizeLegacyLiabilityRecord(raw: unknown) {
  const row = ensureObject(raw, "backup row");
  let next: Record<string, unknown> = row;
  const patch = (key: string, value: unknown) => {
    if (next === row) next = { ...row };
    next[key] = value;
  };
  for (const [legacy, current] of Object.entries(LEGACY_LIABILITY_FIELD_MAP)) {
    if (legacy in row) {
      if (!(current in row)) patch(current, row[legacy]);
      if (next === row) next = { ...row };
      delete next[legacy];
    }
  }
  if (typeof row.source === "string" && row.source.startsWith("debt_")) {
    patch("source", `liability_${row.source.slice("debt_".length)}`);
  }
  if (row.type === "debt") patch("type", "lender");
  return next;
}

function ensureLiabilityArray(value: unknown, label: string) {
  return ensureArray(value, label).map((row) => normalizeLegacyLiabilityRecord(row) as Record<string, unknown>);
}

type GlobalTableSlot =
  | "approvedCurrencies"
  | "customCurrencyRequests"
  | "distillLogs"
  | "commandTestResults"
  | "commandAliases";

const GLOBAL_TABLE_SLOTS: GlobalTableSlot[] = [
  "approvedCurrencies",
  "customCurrencyRequests",
  "distillLogs",
  "commandTestResults",
  "commandAliases",
];

/**
 * 每张全局表的「字段指纹」：用来判断包里的某个数组到底属于哪张表。
 *
 * `forbidden` 是必需的：自选币种和币种申请都有 code/nameZh/nameEn，
 * 只有 requesterId 能把它们区分开。
 */
const GLOBAL_TABLE_SHAPE: Record<GlobalTableSlot, { required: string[]; forbidden?: string[] }> = {
  approvedCurrencies: { required: ["code", "nameZh", "nameEn"], forbidden: ["requesterId"] },
  customCurrencyRequests: { required: ["code", "nameZh", "requesterId"] },
  distillLogs: { required: ["rawInput", "source"] },
  commandTestResults: { required: ["index", "rawResponse", "input"] },
  commandAliases: { required: ["key", "value", "category"] },
};

function arrayFitsGlobalTableSlot(rows: Record<string, unknown>[], slot: GlobalTableSlot) {
  const shape = GLOBAL_TABLE_SHAPE[slot];
  return rows.every((row) =>
    shape.required.every((field) => field in row) &&
    (shape.forbidden ?? []).every((field) => !(field in row)),
  );
}

/**
 * 修正旧版本导出的「全局表串位」备份包。
 *
 * 0.1.79 及更早的导出让出顺序和解构变量错开了两格，导致自选币种、币种申请、蒸馏日志、
 * 命令测试结果、命令别名这 5 张全局表的数组被写到了彼此相邻的键上。这类包直接恢复会在
 * `approvedCurrency.createMany()` 上炸掉（Argument `code` is missing），可用户手里可能
 * 只有这一份包，所以按字段指纹把数组认领回正确的表，而不是让他重新导出。
 *
 * 只有在「当前键的数组明显不属于这个键」且「正确归属唯一」时才重排；有歧义就报错，
 * 不猜。
 */
function reconcileLegacyGlobalTableShift<T extends Record<string, unknown>>(data: T): T {
  const arrays = {} as Record<GlobalTableSlot, Record<string, unknown>[]>;
  for (const slot of GLOBAL_TABLE_SLOTS) {
    const value = data[slot];
    arrays[slot] = Array.isArray(value) ? (value as Record<string, unknown>[]) : [];
  }

  const misaligned = GLOBAL_TABLE_SLOTS.some((slot) => !arrayFitsGlobalTableSlot(arrays[slot], slot));
  if (!misaligned) return data;

  const sources = GLOBAL_TABLE_SLOTS.filter((slot) => arrays[slot].length > 0);
  const candidates = new Map<GlobalTableSlot, GlobalTableSlot[]>();
  for (const source of sources) {
    candidates.set(
      source,
      GLOBAL_TABLE_SLOTS.filter((target) => arrayFitsGlobalTableSlot(arrays[source], target)),
    );
  }

  const taken = new Set<GlobalTableSlot>();
  const current: Array<[GlobalTableSlot, GlobalTableSlot]> = [];
  let solutionCount = 0;
  let solution: Array<[GlobalTableSlot, GlobalTableSlot]> = [];
  const search = (index: number) => {
    if (solutionCount > 1) return;
    if (index === sources.length) {
      solutionCount += 1;
      solution = [...current];
      return;
    }
    for (const target of candidates.get(sources[index]) ?? []) {
      if (taken.has(target)) continue;
      taken.add(target);
      current.push([sources[index], target]);
      search(index + 1);
      current.pop();
      taken.delete(target);
    }
  };
  search(0);

  if (solutionCount !== 1) {
    restoreError(
      "备份包里的全局数据（自选币种、币种申请、蒸馏日志、命令测试结果、命令别名）字段与目标表不匹配，可能来自有问题的旧版本导出，请升级后用同一套数据重新导出再恢复。",
    );
  }

  const repaired = {} as Record<GlobalTableSlot, Record<string, unknown>[]>;
  for (const slot of GLOBAL_TABLE_SLOTS) repaired[slot] = [];
  for (const [source, target] of solution) repaired[target] = arrays[source];

  logger.warn(
    "备份包里的全局表串位（旧版本导出缺陷），已按字段指纹修正",
    solution.map(([source, target]) => `${source}->${target}`).join(", "),
  );

  return { ...data, ...repaired };
}

export function parseBackupPayload(raw: unknown) {
  const payload = ensureObject(raw, "payload");
  if (payload.app !== "MMH") {
    restoreError("这不是 MMH 备份文件");
  }
  const data = ensureObject(payload.data, "data");
  const scope = ensureObject(payload.scope, "scope");

  return {
    app: String(payload.app),
    formatVersion: Number(payload.formatVersion ?? 0),
    exportedAt: payload.exportedAt,
    exportedBy: payload.exportedBy ?? null,
    scope: {
      householdId: String(scope.householdId ?? ""),
      householdName: String(scope.householdName ?? "恢复账簿"),
      backupScope: scope.backupScope === "household" ? "household" : "system",
    },
    counts: ensureObject(payload.counts ?? {}, "counts"),
    data: reconcileLegacyGlobalTableShift({
      household: ensureObject(data.household ?? {}, "data.household"),
      systemSettings: ensureArray(data.systemSettings ?? [], "data.systemSettings"),
      accessKeys: ensureArray(data.accessKeys ?? [], "data.accessKeys"),
      aiChannels: ensureArray(data.aiChannels ?? [], "data.aiChannels"),
      aiModels: ensureArray(data.aiModels ?? [], "data.aiModels"),
      users: ensureArray(data.users ?? [], "data.users"),
      userSettings: ensureArray(data.userSettings ?? [], "data.userSettings"),
      householdPreferences: ensureArray(data.householdPreferences ?? [], "data.householdPreferences"),
      accountGroups: ensureArray(data.accountGroups ?? [], "data.accountGroups"),
      institutions: ensureLiabilityArray(data.institutions ?? [], "data.institutions"),
      counterparties: ensureArray(data.counterparties ?? [], "data.counterparties"),
      categories: ensureArray(data.categories ?? [], "data.categories"),
      tags: ensureArray(data.tags ?? [], "data.tags"),
      insuranceProductMasters: ensureArray(data.insuranceProductMasters ?? [], "data.insuranceProductMasters"),
      wealthProducts: ensureArray(data.wealthProducts ?? [], "data.wealthProducts"),
      depositProducts: ensureArray(data.depositProducts ?? [], "data.depositProducts"),
      bondProducts: ensureArray(data.bondProducts ?? [], "data.bondProducts"),
      repoProductCustoms: ensureArray(data.repoProductCustoms ?? [], "data.repoProductCustoms"),
      accounts: ensureLiabilityArray(data.accounts ?? [], "data.accounts"),
      accountAliases: ensureArray(data.accountAliases ?? [], "data.accountAliases"),
      billOverrides: ensureArray(data.billOverrides ?? [], "data.billOverrides"),
      creditCardCycles: ensureArray(data.creditCardCycles ?? [], "data.creditCardCycles"),
      creditCardInstallmentPlans: ensureArray(data.creditCardInstallmentPlans ?? [], "data.creditCardInstallmentPlans"),
      creditCardBillingDays: ensureArray(data.creditCardBillingDays ?? [], "data.creditCardBillingDays"),
      creditCardCreditLimits: ensureArray(data.creditCardCreditLimits ?? [], "data.creditCardCreditLimits"),
      fundConfirmDays: ensureArray(data.fundConfirmDays ?? [], "data.fundConfirmDays"),
      fundFeeRates: ensureArray(data.fundFeeRates ?? [], "data.fundFeeRates"),
      fundHoldings: ensureArray(data.fundHoldings ?? [], "data.fundHoldings"),
      preciousMetalTypes: ensureArray(data.preciousMetalTypes ?? [], "data.preciousMetalTypes"),
      preciousMetalUnits: ensureArray(data.preciousMetalUnits ?? [], "data.preciousMetalUnits"),
      preciousMetalHoldings: ensureArray(data.preciousMetalHoldings ?? [], "data.preciousMetalHoldings"),
      loanRateAdjustments: ensureArray(data.loanRateAdjustments ?? [], "data.loanRateAdjustments"),
      loanCategories: ensureArray(data.loanCategories ?? [], "data.loanCategories"),
      // 旧备份的键名是 data.debtAgreements（2026-10-06 口径定版前的命名）。
      settlementAgreements: ensureLiabilityArray(
        data.settlementAgreements ?? data.debtAgreements ?? [],
        "data.settlementAgreements",
      ),
      reimbursements: ensureArray(data.reimbursements ?? [], "data.reimbursements"),
      reimbursementBatches: ensureArray(data.reimbursementBatches ?? [], "data.reimbursementBatches"),
      reimbursementItems: ensureArray(data.reimbursementItems ?? [], "data.reimbursementItems"),
      reimbursementTransactions: ensureArray(data.reimbursementTransactions ?? [], "data.reimbursementTransactions"),
      reimbursementSettlements: ensureArray(data.reimbursementSettlements ?? [], "data.reimbursementSettlements"),
      reimbursementSettlementTransactions: ensureArray(
        data.reimbursementSettlementTransactions ?? [],
        "data.reimbursementSettlementTransactions",
      ),
      fundQueryApis: ensureArray(data.fundQueryApis ?? [], "data.fundQueryApis"),
      stockQuoteApis: ensureArray(data.stockQuoteApis ?? [], "data.stockQuoteApis"),
      statementRecognitionRules: ensureArray(data.statementRecognitionRules ?? [], "data.statementRecognitionRules"),
      statementCategoryRules: ensureArray(data.statementCategoryRules ?? [], "data.statementCategoryRules"),
      regularInvestPlans: ensureArray(data.regularInvestPlans ?? [], "data.regularInvestPlans"),
      importBatches: ensureArray(data.importBatches ?? [], "data.importBatches"),
      transactions: ensureLiabilityArray(data.transactions ?? [], "data.transactions"),
      fxRates: ensureArray(data.fxRates ?? [], "data.fxRates"),
      fxConversions: ensureArray(data.fxConversions ?? [], "data.fxConversions"),
      insuranceProducts: ensureArray(data.insuranceProducts ?? [], "data.insuranceProducts"),
      fundTransactions: ensureArray(data.fundTransactions ?? [], "data.fundTransactions"),
      fundTransactionCashFlows: ensureArray(data.fundTransactionCashFlows ?? [], "data.fundTransactionCashFlows"),
      insuranceTransactions: ensureArray(data.insuranceTransactions ?? [], "data.insuranceTransactions"),
      wealthTransactions: ensureArray(data.wealthTransactions ?? [], "data.wealthTransactions"),
      depositTransactions: ensureArray(data.depositTransactions ?? [], "data.depositTransactions"),
      bondTransactions: ensureArray(data.bondTransactions ?? [], "data.bondTransactions"),
      preciousMetalTransactions: ensureArray(data.preciousMetalTransactions ?? [], "data.preciousMetalTransactions"),
      stockSecurities: ensureArray(data.stockSecurities ?? [], "data.stockSecurities"),
      stockHoldings: ensureArray(data.stockHoldings ?? [], "data.stockHoldings"),
      stockTransactions: ensureArray(data.stockTransactions ?? [], "data.stockTransactions"),
      stockPriceCache: ensureArray(data.stockPriceCache ?? [], "data.stockPriceCache"),
      exchangeFundSecurities: ensureArray(data.exchangeFundSecurities ?? [], "data.exchangeFundSecurities"),
      exchangeFundHoldings: ensureArray(data.exchangeFundHoldings ?? [], "data.exchangeFundHoldings"),
      exchangeFundTransactions: ensureArray(data.exchangeFundTransactions ?? [], "data.exchangeFundTransactions"),
      stockFeeRules: ensureArray(data.stockFeeRules ?? [], "data.stockFeeRules"),
      stockMarketFeeRules: ensureArray(data.stockMarketFeeRules ?? [], "data.stockMarketFeeRules"),
      propertyAssets: ensureArray(data.propertyAssets ?? [], "data.propertyAssets"),
      propertyAssetDepreciations: ensureArray(data.propertyAssetDepreciations ?? [], "data.propertyAssetDepreciations"),
      walletLinkedFunds: ensureArray(data.walletLinkedFunds ?? [], "data.walletLinkedFunds"),
      propertyValuations: ensureArray(data.propertyValuations ?? [], "data.propertyValuations"),
      propertyTransactions: ensureArray(data.propertyTransactions ?? [], "data.propertyTransactions"),
      entryBusinessLinks: ensureArray(data.entryBusinessLinks ?? [], "data.entryBusinessLinks"),
      fundNavCaches: ensureArray(data.fundNavCaches ?? [], "data.fundNavCaches"),
      fundSnapshots: ensureArray(data.fundSnapshots ?? [], "data.fundSnapshots"),
      stockBrokerageCatalogs: ensureArray(data.stockBrokerageCatalogs ?? [], "data.stockBrokerageCatalogs"),
      approvedCurrencies: ensureArray(data.approvedCurrencies ?? [], "data.approvedCurrencies"),
      customCurrencyRequests: ensureArray(data.customCurrencyRequests ?? [], "data.customCurrencyRequests"),
      distillLogs: ensureArray(data.distillLogs ?? [], "data.distillLogs"),
      commandTestResults: ensureArray(data.commandTestResults ?? [], "data.commandTestResults"),
      commandAliases: ensureArray(data.commandAliases ?? [], "data.commandAliases"),
      attachments: ensureArray(data.attachments ?? [], "data.attachments"),
      entryTags: ensureArray(data.entryTags ?? [], "data.entryTags"),
      emailAccounts: ensureArray(data.emailAccounts ?? [], "data.emailAccounts"),
      statementMailAutoImports: ensureArray(data.statementMailAutoImports ?? [], "data.statementMailAutoImports"),
    }),
  };
}

/**
 * 恢复「一组」账簿数据：单账簿包就是全部内容，多账簿系统包则由
 * `restoreHouseholdBackup` 逐组调用。
 *
 * `skipGlobalReset` 为真时只清本账簿的数据与账簿级设置，不碰全局表 ——
 * 全局表（行情缓存、命令别名、系统设置、accessKey、AI 通道）只在主组里存在，
 * 每组都清一遍会把上一组刚写进去的内容删掉。
 */
async function restoreSingleHouseholdBackup(
  rawPayload: unknown,
  options: {
    householdId: string;
    fallbackAdmin?: {
      name: string;
      role: string;
      isSystem: boolean;
      email?: string | null;
      passwordHash?: string | null;
    } | null;
    onProgress?: (progress: RestoreHouseholdBackupProgress) => void | Promise<void>;
    skipGlobalReset?: boolean;
  },
) {
  const startedAt = Date.now();
  let lastLoggedPercent = -1;
  const reportProgress = async (progress: RestoreHouseholdBackupProgress) => {
    // SQLite 上整个导入是一个阻塞事件循环的大事务，这行日志是事后唯一能回答
    // 「时间花在哪个阶段」的证据；每 5 个百分点记一次，避免日志被交易分块刷爆。
    if (progress.percent >= 100 || progress.percent - lastLoggedPercent >= 5) {
      lastLoggedPercent = progress.percent;
      logger.info(
        `restore ${progress.percent}% ${progress.label}${progress.detail ? ` (${progress.detail})` : ""} +${Math.round((Date.now() - startedAt) / 1000)}s`,
        "backup-restore",
      );
    }
    await options.onProgress?.(progress);
  };
  await reportProgress({ stage: "preparing", percent: 45, label: "读取备份", detail: "正在校验备份结构" });
  const payload = parseBackupPayload(rawPayload);
  const data = payload.data;
  const householdId = options.householdId;
  // 便携性契约：备份来自另一个版本/另一台设备时，任何「从来源环境派生」的标识都必须在
  // 写入前重算成目标环境的标识（见 restore-identity.ts）。放在这里而不是写入现场，
  // 是为了让下面的写入阶段只做逐列映射，兼容性判断不散落在各处。
  normalizeRestoreIdentity(payload, householdId);
  await reportProgress({ stage: "preparing", percent: 48, label: "兼容检查", detail: "正在检查数据库表结构" });
  await ensureSqliteRestoreCompatibilitySchema();
  await reportProgress({ stage: "preparing", percent: 50, label: "准备导入", detail: "正在建立恢复索引" });

  const isSystemRestore = payload.scope.backupScope !== "household";
  const importedUsers = data.users.map((item) => String(item.id));
  const importedUserSet = new Set(importedUsers);
  const importedAccountGroups = new Set(data.accountGroups.map((item) => String(item.id)));
  const importedInstitutions = new Set(data.institutions.map((item) => String(item.id)));
  const importedCounterparties = new Set(data.counterparties.map((item) => String(item.id)));
  const importedFundQueryApis = new Set(data.fundQueryApis.map((item) => String(item.id)));
  const importedAccounts = new Set(data.accounts.map((item) => String(item.id)));
  const restoredCategoryBatches = buildRestoredCategoryBatches(data.categories, householdId);
  const restoredCategories = restoredCategoryBatches.flat();
  const importedCategories = new Set(restoredCategories.map((item) => item.id));
  const restoredCategoryNameById = new Map(restoredCategories.map((item) => [item.id, item.name]));
  const importedImportBatches = new Set(data.importBatches.map((item) => String(item.id)));
  const importedTransactions = new Set(data.transactions.map((item) => String(item.id)));
  const importedTags = new Set(data.tags.map((item) => String(item.id)));
  const importedInsuranceProductMasters = new Set(data.insuranceProductMasters.map((item) => String(item.id)));
  const importedInsuranceProducts = new Set(data.insuranceProducts.map((item) => String(item.id)));
  const importedWealthProducts = new Set(data.wealthProducts.map((item) => String(item.id)));
  const importedDepositProducts = new Set((data.depositProducts ?? []).map((item) => String(item.id)));
  const importedBondProducts = new Set((data.bondProducts ?? []).map((item) => String(item.id)));
  const importedCreditCardInstallmentPlans = new Set(data.creditCardInstallmentPlans.map((item) => String(item.id)));
  const importedPreciousMetalTypes = new Set(data.preciousMetalTypes.map((item) => String(item.id)));
  const importedPreciousMetalUnits = new Set(data.preciousMetalUnits.map((item) => String(item.id)));
  const restoredAccountNameById = restoredDisplayNameById(data.accounts);
  const restoredInstitutionNameById = restoredDisplayNameById(data.institutions);
  const restoredCounterpartyNameById = restoredDisplayNameById(data.counterparties, true);
  const restoredMetalTypeNameById = restoredDisplayNameById(data.preciousMetalTypes);
  const restoredMetalUnitNameById = restoredDisplayNameById(data.preciousMetalUnits);
  const restoredInsuranceProductNameById = restoredDisplayNameById(data.insuranceProducts);
  const importedReimbursements = new Set(data.reimbursements.map((item) => String(item.id)));
  const importedReimbursementBatches = new Set(data.reimbursementBatches.map((item) => String(item.id)));
  const importedReimbursementSettlements = new Set(data.reimbursementSettlements.map((item) => String(item.id)));
  const importedFundTransactions = new Set(data.fundTransactions.map((item) => String(item.id)));
  const importedStockSecurities = new Set(data.stockSecurities.map((item) => String(item.id)));
  const importedStockTransactions = new Set(
    data.stockTransactions
      .filter(
        (item) =>
          importedAccounts.has(String(item.stockAccountId)) &&
          (!item.cashAccountId || importedAccounts.has(String(item.cashAccountId))) &&
          (!item.securityId || importedStockSecurities.has(String(item.securityId))),
      )
      .map((item) => String(item.id)),
  );
  const importedExchangeFundSecurities = new Set(data.exchangeFundSecurities.map((item) => String(item.id)));
  const importedExchangeFundTransactions = new Set(
    data.exchangeFundTransactions
      .filter(
        (item) =>
          importedAccounts.has(String(item.fundAccountId)) &&
          (!item.cashAccountId || importedAccounts.has(String(item.cashAccountId))) &&
          (!item.securityId || importedExchangeFundSecurities.has(String(item.securityId))),
      )
      .map((item) => String(item.id)),
  );
  const importedPropertyAssets = new Set(
    data.propertyAssets
      .filter((item) => importedAccounts.has(String(item.accountId)))
      .map((item) => String(item.id)),
  );
  const importedPropertyTransactions = new Set(
    data.propertyTransactions
      .filter(
        (item) =>
          importedAccounts.has(String(item.accountId)) &&
          importedPropertyAssets.has(String(item.propertyAssetId)) &&
          (!item.cashAccountId || importedAccounts.has(String(item.cashAccountId))),
      )
      .map((item) => String(item.id)),
  );
  const importedInsuranceTransactions = new Set(data.insuranceTransactions.map((item) => String(item.id)));
  const importedWealthTransactions = new Set(data.wealthTransactions.map((item) => String(item.id)));
  const importedDepositTransactions = new Set(data.depositTransactions.map((item) => String(item.id)));
  const importedBondTransactions = new Set((data.bondTransactions ?? []).map((item) => String(item.id)));
  const importedPreciousMetalTransactions = new Set(data.preciousMetalTransactions.map((item) => String(item.id)));
  const importedAiChannels = new Set(data.aiChannels.map((item) => String(item.id)));
  const hasIndependentFundTransactions = data.fundTransactions.length > 0;
  const isSplitFundProjection = (item: Record<string, unknown>) => {
    const productType = String(item.fundProductType ?? "");
    return (
      item.fundCode != null && isLegacyFundProductType(item.fundProductType)
    ) || (
      hasIndependentFundTransactions &&
      (
      productType === "fund" ||
      productType === "money" ||
      productType === "money_fund"
      )
    );
  };
  const legacyFundRows = hasIndependentFundTransactions
    ? []
    : data.transactions.filter((item) => (
        item.fundCode != null &&
        isLegacyFundProductType(item.fundProductType) &&
        importedAccounts.has(String(item.accountId))
      ));
  const legacyMainFundRows = legacyFundRows.filter((item) => !isLegacyFundRefundRow(item));
  const legacyMainFundIds = new Set(legacyMainFundRows.map((item) => String(item.id)));
  const legacyRefundRows = legacyFundRows.filter((item) => (
    isLegacyFundRefundRow(item) &&
    item.fundSourceEntryId != null &&
    legacyMainFundIds.has(String(item.fundSourceEntryId))
  ));
  const backupContainsPropertyData =
    data.propertyAssets.length > 0 ||
    data.propertyAssetDepreciations.length > 0 ||
    data.propertyValuations.length > 0 ||
    data.propertyTransactions.length > 0;
  const backupContainsWalletLinkedFundData = data.walletLinkedFunds.length > 0;
  const backupContainsStockData =
    data.stockSecurities.length > 0 ||
    data.stockHoldings.length > 0 ||
    data.stockTransactions.length > 0 ||
    data.stockPriceCache.length > 0 ||
    data.stockFeeRules.length > 0 ||
    data.stockMarketFeeRules.length > 0 ||
    data.entryBusinessLinks.some((item) => item.stockTransactionId != null);
  const backupContainsExchangeFundData =
    data.exchangeFundSecurities.length > 0 ||
    data.exchangeFundHoldings.length > 0 ||
    data.exchangeFundTransactions.length > 0 ||
    data.entryBusinessLinks.some((item) => item.exchangeFundTransactionId != null);

  await prisma.$transaction(async (tx) => {
    // 事务内是同步 SQLite 驱动：不显式让出事件循环，这个事务会独占到提交为止。
    const yieldRestoreLoop = createYieldTicker();
    await reportProgress({ stage: "clearing", percent: 55, label: "清空当前账簿", detail: "正在移除当前账簿旧数据" });
    const currentUsers = await tx.user.findMany({
      where: { householdId },
      select: { id: true },
    });
    const currentAccounts = await tx.account.findMany({
      where: { householdId },
      select: { id: true },
    });

    const currentUserIds = currentUsers.map((item) => item.id);
    const currentAccountIds = currentAccounts.map((item) => item.id);
    const propertyAssetDelegate = getOptionalPrismaDelegate<OptionalPrismaRestoreDelegate>(tx, "propertyAsset");
    const propertyAssetDepreciationDelegate = getOptionalPrismaDelegate<OptionalPrismaRestoreDelegate>(tx, "propertyAssetDepreciation");
    const propertyValuationDelegate = getOptionalPrismaDelegate<OptionalPrismaRestoreDelegate>(tx, "propertyValuation");
    const propertyTransactionDelegate = getOptionalPrismaDelegate<OptionalPrismaRestoreDelegate>(tx, "propertyTransaction");
    // 电子钱包货基绑定区间表：老版本库里没有这张表，缺失时按空处理，不阻断恢复。
    const walletLinkedFundDelegate = getOptionalPrismaDelegate<OptionalPrismaRestoreDelegate>(tx, "walletLinkedFund");

    if (isSystemRestore && !options.skipGlobalReset) {
      // The installation id is this deployment's own identity, not backup data,
      // so preserve the LOCAL value across the wipe: it is never taken from the
      // file (that id belongs to the deployment the backup came from), and a
      // restore must not make the central registration service see a brand-new
      // installation while retiring a live one.
      const localInstallationId = await getSystemSetting(INSTALLATION_ID_SETTING_KEY, { db: tx });
      await tx.systemSetting.deleteMany({});
      if (localInstallationId?.trim()) {
        await setSystemSetting(INSTALLATION_ID_SETTING_KEY, localInstallationId, { db: tx });
      }
      await tx.accessKey.deleteMany({});
      await tx.aiModel.deleteMany({});
      await tx.aiChannel.deleteMany({});
    } else {
      await deleteHouseholdScopedSettings(householdId, tx);
    }
    await yieldRestoreLoop();
    await tx.attachment.deleteMany({ where: { transactions: { householdId } } });
    await tx.entryTag.deleteMany({ where: { transactions: { householdId } } });
    await tx.entryBusinessLink.deleteMany({ where: { householdId } });
    await yieldRestoreLoop();
    await tx.fundTransactionCashFlow.deleteMany({ where: { FundTransaction: { householdId } } });
    await tx.fxConversion.deleteMany({ where: { householdId } });
    await tx.fundTransaction.deleteMany({ where: { householdId } });
    await tx.insuranceTransaction.deleteMany({ where: { householdId } });
    await tx.wealthTransaction.deleteMany({ where: { householdId } });
    await tx.depositTransaction.deleteMany({ where: { householdId } });
    await tx.bondTransaction.deleteMany({ where: { householdId } });
    await tx.preciousMetalTransaction.deleteMany({ where: { householdId } });
    await yieldRestoreLoop();
    const stockTransactionsDeleted = await optionalPrismaDeleteMany(
      tx,
      "stockTransaction",
      { where: { householdId } },
      { tableNames: ["stock_transactions"] },
    );
    const propertyTransactionsDeleted = await optionalPrismaDeleteMany(
      tx,
      "propertyTransaction",
      { where: { householdId } },
      { tableNames: ["property_transactions"] },
    );
    const propertyValuationsDeleted = await optionalPrismaDeleteMany(
      tx,
      "propertyValuation",
      { where: { householdId } },
      { tableNames: ["property_valuations"] },
    );
    const propertyAssetDepreciationsDeleted = await optionalPrismaDeleteMany(
      tx,
      "propertyAssetDepreciation",
      { where: { householdId } },
      { tableNames: ["property_asset_depreciations"] },
    );
    const propertyAssetsDeleted = await optionalPrismaDeleteMany(
      tx,
      "propertyAsset",
      { where: { householdId } },
      { tableNames: ["property_assets"] },
    );
    const walletLinkedFundsDeleted = await optionalPrismaDeleteMany(
      tx,
      "walletLinkedFund",
      { where: { householdId } },
      { tableNames: ["wallet_linked_funds"] },
    );
    if (backupContainsWalletLinkedFundData && !walletLinkedFundsDeleted) {
      restoreError("当前系统版本不支持电子钱包关联货基的绑定记录，请先更新并完成数据库迁移后再恢复。");
    }
    if (
      backupContainsPropertyData &&
      (!propertyTransactionsDeleted ||
        !propertyValuationsDeleted ||
        !propertyAssetDepreciationsDeleted ||
        !propertyAssetsDeleted)
    ) {
      restoreError("当前系统版本不支持房产数据，请先更新并完成数据库迁移后再恢复。");
    }
    const stockPriceCacheDeleted = await optionalPrismaDeleteMany(
      tx,
      "stockPriceCache",
      { where: { StockSecurity: { is: { householdId } } } },
      { tableNames: ["stock_price_cache", "stock_securities"] },
    );
    const stockFeeRulesDeleted = await optionalPrismaDeleteMany(
      tx,
      "stockFeeRule",
      { where: { Account: { householdId } } },
      { tableNames: ["stock_fee_rules"] },
    );
    const stockMarketFeeRulesDeleted = await optionalPrismaDeleteMany(
      tx,
      "stockMarketFeeRule",
      { where: { householdId } },
      { tableNames: ["stock_market_fee_rules"] },
    );
    const stockHoldingsDeleted = await optionalPrismaDeleteMany(
      tx,
      "stockHolding",
      { where: { householdId } },
      { tableNames: ["stock_holdings"] },
    );
    const stockSecuritiesDeleted = await optionalPrismaDeleteMany(
      tx,
      "stockSecurity",
      { where: { householdId } },
      { tableNames: ["stock_securities"] },
    );
    if (
      backupContainsStockData &&
      (
        !stockTransactionsDeleted ||
        !stockPriceCacheDeleted ||
        !stockFeeRulesDeleted ||
        !stockMarketFeeRulesDeleted ||
        !stockHoldingsDeleted ||
        !stockSecuritiesDeleted
      )
    ) {
      restoreError("当前系统版本不支持股票数据，请先更新并完成数据库迁移后再恢复。");
    }
    const exchangeFundTransactionsDeleted = await optionalPrismaDeleteMany(
      tx,
      "exchangeFundTransaction",
      { where: { householdId } },
      { tableNames: ["exchange_fund_transactions"] },
    );
    const exchangeFundHoldingsDeleted = await optionalPrismaDeleteMany(
      tx,
      "exchangeFundHolding",
      { where: { householdId } },
      { tableNames: ["exchange_fund_holdings"] },
    );
    const exchangeFundSecuritiesDeleted = await optionalPrismaDeleteMany(
      tx,
      "exchangeFundSecurity",
      { where: { householdId } },
      { tableNames: ["exchange_fund_securities"] },
    );
    if (
      backupContainsExchangeFundData &&
      (
        !exchangeFundTransactionsDeleted ||
        !exchangeFundHoldingsDeleted ||
        !exchangeFundSecuritiesDeleted
      )
    ) {
      restoreError("当前系统版本不支持场内基金数据，请先更新并完成数据库迁移后再恢复。");
    }
    await yieldRestoreLoop();
    await tx.creditCardInstallmentPlan.deleteMany({ where: { householdId } });
    await tx.loanRateAdjustment.deleteMany({ where: { householdId } });
    await tx.settlementAgreement.deleteMany({ where: { householdId } });
    await tx.reimbursementSettlementTransaction.deleteMany({
      where: { Settlement: { Reimbursement: { householdId } } },
    });
    await tx.reimbursementSettlement.deleteMany({ where: { Reimbursement: { householdId } } });
    await tx.reimbursementTransaction.deleteMany({ where: { Reimbursement: { householdId } } });
    await tx.reimbursementItem.deleteMany({ where: { Reimbursement: { householdId } } });
    await tx.reimbursement.deleteMany({ where: { householdId } });
    // Reimbursements are gone by now, so the batch rows they pointed at are safe to drop.
    await tx.reimbursementBatch.deleteMany({ where: { householdId } });
    await yieldRestoreLoop();

    if (currentAccountIds.length > 0) {
      await tx.fundSnapshot.deleteMany({ where: { accountId: { in: currentAccountIds } } });
      await tx.regularInvestPlan.deleteMany({
        where: {
          OR: [{ householdId }, { accountId: { in: currentAccountIds } }, { cashAccountId: { in: currentAccountIds } }],
        },
      });
      await tx.fundHolding.deleteMany({ where: { accountId: { in: currentAccountIds } } });
      await tx.preciousMetalHolding.deleteMany({ where: { accountId: { in: currentAccountIds } } });
      await optionalPrismaDeleteMany(
        tx,
        "stockHolding",
        { where: { accountId: { in: currentAccountIds } } },
        { tableNames: ["stock_holdings"] },
      );
      await optionalPrismaDeleteMany(
        tx,
        "stockFeeRule",
        { where: { accountId: { in: currentAccountIds } } },
        { tableNames: ["stock_fee_rules"] },
      );
      await tx.fundConfirmDays.deleteMany({ where: { accountId: { in: currentAccountIds } } });
      await tx.fundFeeRate.deleteMany({ where: { accountId: { in: currentAccountIds } } });
      await tx.billOverride.deleteMany({ where: { accountId: { in: currentAccountIds } } });
      await tx.creditCardCycle.deleteMany({ where: { accountId: { in: currentAccountIds } } });
      await tx.accountAlias.deleteMany({ where: { accountId: { in: currentAccountIds } } });
    }

    // Scoped through Account rather than currentAccountIds, so stale billing-day
    // history is cleared even when the current database has no accounts left.
    await tx.creditCardBillingDay.deleteMany({ where: { Account: { householdId } } });
    await tx.creditCardCreditLimit.deleteMany({ where: { Account: { householdId } } });

    await yieldRestoreLoop();
    await tx.undoOperation.deleteMany({ where: { householdId } });
    await tx.txRecord.deleteMany({ where: { householdId } });
    await yieldRestoreLoop();
    await tx.account.deleteMany({ where: { householdId } });
    // 账户先删（账户引用类别，链上 onDelete: SetNull 会静默置空，所以顺序反过来删更干净）
    await tx.loanCategory.deleteMany({ where: { householdId } });
    await tx.insuranceProduct.deleteMany({ where: { householdId } });
    await tx.insuranceProductMaster.deleteMany({ where: { householdId } });
    await tx.wealthProduct.deleteMany({ where: { householdId } });
    await tx.depositProduct.deleteMany({ where: { householdId } });
    await tx.bondProduct.deleteMany({ where: { householdId } });
    await tx.repoProductCustom.deleteMany({ where: { householdId } });
    await tx.importBatch.deleteMany({ where: { householdId } });
    if (isSystemRestore && !options.skipGlobalReset) {
      await tx.fundQueryApi.deleteMany({ where: { OR: [{ householdId }, { householdId: null }] } });
    } else {
      await tx.fundQueryApi.deleteMany({ where: { householdId } });
    }
    // 只清 household 自建的行情源；内置两行（householdId=null）留给 ensureDefaultStockQuoteApis 自愈。
    await tx.stockQuoteApi.deleteMany({ where: { householdId } });
    await tx.preciousMetalType.deleteMany({ where: { householdId } });
    await tx.preciousMetalUnit.deleteMany({ where: { householdId } });
    await tx.fxRate.deleteMany({ where: { householdId } });
    await tx.statementMailAutoImportJob.deleteMany({ where: { householdId } });
    await tx.statementMailAutoImport.deleteMany({ where: { householdId } });
    await tx.emailAccount.deleteMany({ where: { householdId } });
    await tx.tag.deleteMany({ where: { householdId } });
    await tx.statementRecognitionRule.deleteMany({ where: { householdId } });
    await tx.category.deleteMany({ where: { householdId } });
    await tx.counterparty.deleteMany({ where: { householdId } });
    await tx.institution.deleteMany({ where: { householdId } });
    await tx.accountGroup.deleteMany({ where: { householdId } });
    await yieldRestoreLoop();

    if (isSystemRestore) {
      if (currentUserIds.length > 0) {
        await tx.userSettings.deleteMany({ where: { userId: { in: currentUserIds } } });
        await tx.passwordResetToken.deleteMany({ where: { userId: { in: currentUserIds } } });
      }
      await tx.user.deleteMany({ where: { householdId } });
    } else {
      for (const id of currentUserIds) {
        importedUserSet.add(id);
      }
    }
    // 老备份里没有 `householdPreferences`（该表 2026-10-24 才有）：这种备份
    // 不碰目标账簿的显示设置，否则恢复一次旧包就把时区/语言全打回默认值。
    if (data.householdPreferences.length > 0) {
      await tx.householdPreference.deleteMany({ where: { householdId } });
    }
    if (isSystemRestore && !options.skipGlobalReset) {
      await tx.fundNavCache.deleteMany({});
      await tx.commandAlias.deleteMany({});
      await optionalPrismaDeleteMany(
        tx,
        "stockBrokerageCatalog",
        {},
        { tableNames: ["stock_brokerage_catalog"] },
      );
      await optionalPrismaDeleteMany(
        tx,
        "approvedCurrency",
        {},
        { tableNames: ["approved_currencies"] },
      );
      await optionalPrismaDeleteMany(
        tx,
        "customCurrencyRequest",
        {},
        { tableNames: ["custom_currency_requests"] },
      );
      await tx.distillLog.deleteMany({});
      await tx.commandTestResult.deleteMany({});
    }
    await yieldRestoreLoop();
    await reportProgress({ stage: "importing", percent: 60, label: "导入基础数据", detail: "正在写入用户、账户和分类" });

    // 多账簿系统包里「其余账簿」可能在目标设备上还不存在（换机恢复），
    // 所以这里用 upsert：同名 id 存在就改名/改本位币，不存在就按原 id 建一本。
    await tx.household.upsert({
      where: { id: householdId },
      create: {
        id: householdId,
        name: String(data.household.name ?? payload.scope.householdName ?? "恢复账簿"),
        baseCurrency: String(data.household.baseCurrency ?? "CNY"),
      },
      update: {
        name: String(data.household.name ?? payload.scope.householdName ?? "恢复账簿"),
        baseCurrency: String(data.household.baseCurrency ?? "CNY"),
      },
    });

    for (const item of data.systemSettings) {
      const rawKey = String(item.key ?? "");
      // Never import another deployment's installation id (a backup written
      // before this key was excluded may still contain one).
      if (rawKey === INSTALLATION_ID_SETTING_KEY) continue;
      const key = remapHouseholdSystemSettingKey(rawKey, payload.scope.householdId, householdId) ?? rawKey;
      if (!key) continue;
      const value = String(item.value ?? "");
      // Raw upsert: restore replays archived keys verbatim (including their
      // original `updatedAt`) and cannot route through `setSystemSetting`.
      await tx.systemSetting.upsert({
        where: { key },
        create: { key, value, updatedAt: item.updatedAt ? new Date(String(item.updatedAt)) : new Date() },
        update: { value, updatedAt: item.updatedAt ? new Date(String(item.updatedAt)) : new Date() },
      });
    }

    for (const item of data.accessKeys) {
      const id = String(item.id ?? "");
      if (!id) continue;
      const record = {
        id,
        name: String(item.name ?? ""),
        key: String(item.key ?? ""),
        createdAt: item.createdAt ? new Date(String(item.createdAt)) : new Date(),
        updatedAt: item.updatedAt ? new Date(String(item.updatedAt)) : new Date(),
      };
      await tx.accessKey.upsert({
        where: { id },
        create: record,
        update: {
          name: record.name,
          key: record.key,
          createdAt: record.createdAt,
          updatedAt: record.updatedAt,
        },
      });
    }

    for (const item of data.aiChannels) {
      const id = String(item.id ?? "");
      if (!id) continue;
      const record = {
        id,
        name: String(item.name ?? ""),
        channelType: String(item.channelType ?? "custom"),
        baseUrl: String(item.baseUrl ?? ""),
        apiKey: item.apiKey == null ? null : String(item.apiKey),
        createdAt: item.createdAt ? new Date(String(item.createdAt)) : new Date(),
        updatedAt: item.updatedAt ? new Date(String(item.updatedAt)) : new Date(),
      };
      await tx.aiChannel.upsert({
        where: { id },
        create: record,
        update: {
          name: record.name,
          channelType: record.channelType,
          baseUrl: record.baseUrl,
          apiKey: record.apiKey,
          createdAt: record.createdAt,
          updatedAt: record.updatedAt,
        },
      });
    }

    for (const item of data.aiModels.filter((model) => importedAiChannels.has(String(model.channelId)))) {
      const id = String(item.id ?? "");
      if (!id) continue;
      const record = {
        id,
        model: String(item.model ?? ""),
        name: item.name == null ? null : String(item.name),
        channelId: String(item.channelId),
        vision: Boolean(item.vision),
        apiMode: normalizeAiApiMode(item.apiMode == null ? undefined : String(item.apiMode)),
        active: Boolean(item.active),
        createdAt: item.createdAt ? new Date(String(item.createdAt)) : new Date(),
        updatedAt: item.updatedAt ? new Date(String(item.updatedAt)) : new Date(),
      };
      await tx.aiModel.upsert({
        where: { id },
        create: record,
        update: {
          model: record.model,
          name: record.name,
          channelId: record.channelId,
          vision: record.vision,
          apiMode: record.apiMode,
          active: record.active,
          createdAt: record.createdAt,
          updatedAt: record.updatedAt,
        },
      });
    }

    if (isSystemRestore && data.fundNavCaches.length > 0) {
      await createManyRecords(tx.fundNavCache, data.fundNavCaches.map(stripRetiredFundNavCacheFields));
    }

    if (isSystemRestore && data.stockBrokerageCatalogs.length > 0) {
      const stockBrokerageCatalogDelegate = getOptionalPrismaDelegate<OptionalPrismaRestoreDelegate>(
        tx,
        "stockBrokerageCatalog",
      );
      if (!stockBrokerageCatalogDelegate) {
        restoreError("当前系统版本不支持证券公司目录数据，请先升级后再恢复。");
      }
      await createManyRecords(stockBrokerageCatalogDelegate, data.stockBrokerageCatalogs);
    }

    if (isSystemRestore && data.approvedCurrencies.length > 0) {
      const approvedCurrencyDelegate = getOptionalPrismaDelegate<OptionalPrismaRestoreDelegate>(
        tx,
        "approvedCurrency",
      );
      if (!approvedCurrencyDelegate) {
        restoreError("当前系统版本不支持自选币种数据，请先升级后再恢复。");
      }
      await createManyRecords(approvedCurrencyDelegate, data.approvedCurrencies);
    }

    if (isSystemRestore && data.customCurrencyRequests.length > 0) {
      const customCurrencyRequestDelegate = getOptionalPrismaDelegate<OptionalPrismaRestoreDelegate>(
        tx,
        "customCurrencyRequest",
      );
      if (!customCurrencyRequestDelegate) {
        restoreError("当前系统版本不支持自选币种申请记录，请先升级后再恢复。");
      }
      await createManyRecords(customCurrencyRequestDelegate, data.customCurrencyRequests);
    }

    if (isSystemRestore && data.distillLogs.length > 0) {
      await createManyRecords(tx.distillLog, data.distillLogs);
    }

    if (isSystemRestore && data.commandTestResults.length > 0) {
      await createManyRecords(tx.commandTestResult, data.commandTestResults);
    }

    if (isSystemRestore && data.commandAliases.length > 0) {
      await createManyRecords(tx.commandAlias, data.commandAliases);
    }

    if (data.users.length > 0) {
      // 账簿恢复不清空现有用户（见上面的 else 分支）：包里的成员落在现有用户旁边，
      // 目标机的当前登录用户因此还能继续用。同机恢复时包里的成员 id 与现有用户相同，
      // 用容错写入把它当成「同一个人」跳过，不能让一条重复主键把整次恢复打断。
      await createManySkipDuplicatesCompat(
        tx.user,
        data.users.map((item) => ({
          id: String(item.id),
          name: String(item.name ?? "user"),
          email: item.email == null ? null : String(item.email),
          role: String(item.role ?? "user"),
          isSystem: Boolean(item.isSystem),
          passwordHash: item.passwordHash == null ? null : String(item.passwordHash),
          // Backups made before authVersion existed restore at version 1.
          authVersion: item.authVersion == null ? 1 : Number(item.authVersion) || 1,
          householdId,
          createdAt: item.createdAt ? new Date(String(item.createdAt)) : new Date(),
          updatedAt: item.updatedAt ? new Date(String(item.updatedAt)) : new Date(),
        })),
      );
    }

    if (data.userSettings.length > 0) {
      await createManySkipDuplicatesCompat(
        tx.userSettings,
        data.userSettings
          .filter((item) => importedUserSet.has(String(item.userId)))
          .map((item) => ({
            id: String(item.id),
            userId: String(item.userId),
            emailHost: item.emailHost == null ? null : String(item.emailHost),
            emailPort: item.emailPort == null ? null : Number(item.emailPort),
            emailSecure: item.emailSecure == null ? true : Boolean(item.emailSecure),
            emailUser: item.emailUser == null ? null : String(item.emailUser),
            emailPassword: item.emailPassword == null ? null : String(item.emailPassword),
            emailMailbox: item.emailMailbox == null ? "INBOX" : String(item.emailMailbox),
            smtpHost: item.smtpHost == null ? null : String(item.smtpHost),
            smtpPort: item.smtpPort == null ? null : Number(item.smtpPort),
            smtpSecure: item.smtpSecure == null ? true : Boolean(item.smtpSecure),
            smtpUser: item.smtpUser == null ? null : String(item.smtpUser),
            smtpPass: item.smtpPass == null ? null : String(item.smtpPass),
            smtpFrom: item.smtpFrom == null ? null : String(item.smtpFrom),
            resendApiKey: item.resendApiKey == null ? null : String(item.resendApiKey),
            resendFrom: item.resendFrom == null ? null : String(item.resendFrom),
            passwordResetEnabled: item.passwordResetEnabled == null ? true : Boolean(item.passwordResetEnabled),
            sessionDays: normalizeSessionDays(item.sessionDays, DEFAULT_SESSION_DAYS),
            colorScheme: item.colorScheme == null ? "red_up_green_down" : String(item.colorScheme),
            createdAt: item.createdAt ? new Date(String(item.createdAt)) : new Date(),
            updatedAt: item.updatedAt ? new Date(String(item.updatedAt)) : new Date(),
          })),
      );
    }

    if (data.householdPreferences.length > 0) {
      const source = data.householdPreferences[0];
      // 走过一遍 `preferencesFromRow` 再写：老备份里可能缺字段或存着非法时区，
      // 直接照抄会把无效 IANA 名写进库，业务日计算随之处处落空。
      const preferences = preferencesFromRow(source as unknown as PreferenceRow);
      await tx.householdPreference.createMany({
        data: [
          {
            householdId,
            ...preferenceRowData(preferences),
            createdAt: source.createdAt ? new Date(String(source.createdAt)) : new Date(),
            updatedAt: source.updatedAt ? new Date(String(source.updatedAt)) : new Date(),
          },
        ],
      });
    }

    if (data.accountGroups.length > 0) {
      await tx.accountGroup.createMany({
        data: data.accountGroups.map((item) => ({
          id: String(item.id),
          name: String(item.name ?? ""),
          sortOrder: Number(item.sortOrder ?? 0),
          householdId,
          createdAt: item.createdAt ? new Date(String(item.createdAt)) : new Date(),
          updatedAt: item.updatedAt ? new Date(String(item.updatedAt)) : new Date(),
        })),
      });
    }

    if (data.institutions.length > 0) {
      await tx.institution.createMany({
        data: data.institutions.map((item) => ({
          id: String(item.id),
          name: String(item.name ?? ""),
          shortName: item.shortName == null ? null : String(item.shortName),
          type: item.type == null ? null : String(item.type),
          householdId,
        })),
      });
    }

    if (data.counterparties.length > 0) {
      await createManyRecords(
        tx.counterparty,
        data.counterparties.map((item) => ({
          ...item,
          householdId,
          sourceInstitutionId:
            item.sourceInstitutionId && importedInstitutions.has(String(item.sourceInstitutionId))
              ? String(item.sourceInstitutionId)
              : null,
        })),
      );
    }

    for (const categoryBatch of restoredCategoryBatches) {
      await tx.category.createMany({ data: categoryBatch });
    }

    if (data.tags.length > 0) {
      await tx.tag.createMany({
        data: data.tags.map((item) => ({
          id: String(item.id),
          name: String(item.name ?? ""),
          color: item.color == null ? null : String(item.color),
          householdId,
        })),
      });
    }

    const statementRecognitionRules = [
      ...data.statementRecognitionRules
        .map((item) =>
          restoredStatementRecognitionRule(
            item,
            householdId,
            importedCategories,
            importedInstitutions,
            restoredCategoryNameById,
          )
        )
        .filter(isPresent),
      ...data.statementCategoryRules
        .map((item) => restoredLegacyStatementCategoryRule(item, householdId, importedCategories, restoredCategoryNameById))
        .filter(isPresent),
    ];
    if (statementRecognitionRules.length > 0) {
      await createManySkipDuplicatesCompat(tx.statementRecognitionRule, statementRecognitionRules);
    }

    if (data.insuranceProductMasters.length > 0) {
      await createManyRecords(
        tx.insuranceProductMaster,
        data.insuranceProductMasters
          .filter((item) => importedInstitutions.has(String(item.institutionId)))
          .map((item) => ({ ...item, householdId })),
      );
    }

    if (data.wealthProducts.length > 0) {
      await createManyRecords(
        tx.wealthProduct,
        data.wealthProducts.map((item) => ({
          ...item,
          householdId,
          institutionId:
            item.institutionId && importedInstitutions.has(String(item.institutionId))
              ? String(item.institutionId)
              : null,
        })),
      );
    }

    if ((data.depositProducts ?? []).length > 0) {
      await createManyRecords(
        tx.depositProduct,
        data.depositProducts.map((item) => ({
          ...item,
          householdId,
          institutionId:
            item.institutionId && importedInstitutions.has(String(item.institutionId))
              ? String(item.institutionId)
              : null,
        })),
      );
    }

    if ((data.bondProducts ?? []).length > 0) {
      await createManyRecords(
        tx.bondProduct,
        data.bondProducts.map((item) => ({
          ...item,
          householdId,
          institutionId:
            item.institutionId && importedInstitutions.has(String(item.institutionId))
              ? String(item.institutionId)
              : null,
        })),
      );
    }

    if ((data.repoProductCustoms ?? []).length > 0) {
      await createManyRecords(
        tx.repoProductCustom,
        data.repoProductCustoms.map((item) => ({ ...item, householdId })),
      );
    }

    if (data.fundQueryApis.length > 0) {
      // `code` 是全局唯一键（全局内置源与各账簿自建源共用），备份里的行可能与目标库
      // 已有行撞键：账簿备份恢复时目标库仍保留全局默认源；多账簿系统备份逐组恢复时
      // 后续组仍能看到前一组写入的行；老版本自建源还可能占了默认源的 code。
      // 直接 createMany 会因 P2002 让整包回滚，这里给撞键的行分配新 code，保留行本身
      // （账户的 defaultFundQueryApiId 指向 id，不依赖 code）。
      // 老备份没有 parser 列，那时 code 本身就是解析器标识：code 被改名时要把原 code
      // 固化进 parser，否则解析器回退到新 code 会找不到实现。
      const existingFundQueryApis = await tx.fundQueryApi.findMany({
        select: { code: true },
      });
      const takenFundQueryApiCodes = new Set(existingFundQueryApis.map((row) => row.code));
      const allocateFundQueryApiCode = (rawCode: string) => {
        let candidate = rawCode;
        let suffix = 2;
        while (takenFundQueryApiCodes.has(candidate)) {
          candidate = `${rawCode}_${suffix}`;
          suffix += 1;
        }
        takenFundQueryApiCodes.add(candidate);
        return candidate;
      };
      await tx.fundQueryApi.createMany({
        data: data.fundQueryApis.map((item) => {
          const rawCode = String(item.code ?? "");
          const code = allocateFundQueryApiCode(rawCode);
          const renamed = code !== rawCode;
          return {
            id: String(item.id),
            name: String(item.name ?? ""),
            code,
            baseUrl: String(item.baseUrl ?? ""),
            apiKey: item.apiKey == null ? null : String(item.apiKey),
            parser:
              item.parser == null
                ? renamed ? rawCode : null
                : String(item.parser),
            parserConfig: item.parserConfig ?? undefined,
            priority: Number(item.priority ?? 0),
            isActive: item.isActive == null ? true : Boolean(item.isActive),
            householdId: isSystemRestore && item.householdId == null ? null : householdId,
            createdAt: item.createdAt ? new Date(String(item.createdAt)) : new Date(),
            updatedAt: item.updatedAt ? new Date(String(item.updatedAt)) : new Date(),
          };
        }),
      });
    }

    if (data.stockQuoteApis.length > 0) {
      await tx.stockQuoteApi.createMany({
        data: data.stockQuoteApis.map((item) => ({
          id: String(item.id),
          name: String(item.name ?? ""),
          code: String(item.code ?? ""),
          market: String(item.market ?? "CN"),
          baseUrl: String(item.baseUrl ?? ""),
          apiKey: item.apiKey == null ? null : String(item.apiKey),
          parser: item.parser == null ? null : String(item.parser),
          parserConfig: item.parserConfig ?? undefined,
          priority: Number(item.priority ?? 0),
          isActive: item.isActive == null ? true : Boolean(item.isActive),
          builtin: Boolean(item.builtin),
          householdId,
          createdAt: item.createdAt ? new Date(String(item.createdAt)) : new Date(),
          updatedAt: item.updatedAt ? new Date(String(item.updatedAt)) : new Date(),
        })),
      });
    }

    if (data.preciousMetalTypes.length > 0) {
      await createManySkipDuplicatesCompat(
        tx.preciousMetalType,
        data.preciousMetalTypes.map((item) => ({
          id: String(item.id),
          code: String(item.code ?? ""),
          name: String(item.name ?? ""),
          shortName: item.shortName == null ? null : String(item.shortName),
          sortOrder: Number(item.sortOrder ?? 0),
          isActive: item.isActive == null ? true : Boolean(item.isActive),
          isSystem: Boolean(item.isSystem),
          householdId,
          createdAt: item.createdAt ? new Date(String(item.createdAt)) : new Date(),
          updatedAt: item.updatedAt ? new Date(String(item.updatedAt)) : new Date(),
        })),
      );
    }

    if (data.preciousMetalUnits.length > 0) {
      await createManySkipDuplicatesCompat(
        tx.preciousMetalUnit,
        data.preciousMetalUnits.map((item) => ({
          id: String(item.id),
          code: String(item.code ?? ""),
          name: String(item.name ?? ""),
          symbol: item.symbol == null ? null : String(item.symbol),
          decimals: Number(item.decimals ?? 3),
          sortOrder: Number(item.sortOrder ?? 0),
          isActive: item.isActive == null ? true : Boolean(item.isActive),
          isSystem: Boolean(item.isSystem),
          householdId,
          createdAt: item.createdAt ? new Date(String(item.createdAt)) : new Date(),
          updatedAt: item.updatedAt ? new Date(String(item.updatedAt)) : new Date(),
        })),
      );
    }

    if (data.loanCategories.length > 0) {
      // 内置类别的 id 已由 normalizeRestoreIdentity 重算到目标账簿，这里只做逐列映射。
      await tx.loanCategory.createMany({
        data: data.loanCategories.map((item) => ({
          id: String(item.id),
          householdId,
          name: String(item.name ?? ""),
          baseType: String(item.baseType ?? "other") as never,
          sortOrder: Number(item.sortOrder ?? 0),
          isSystem: item.isSystem == null ? false : Boolean(item.isSystem),
          isActive: item.isActive == null ? true : Boolean(item.isActive),
          createdAt: item.createdAt ? new Date(String(item.createdAt)) : new Date(),
          updatedAt: item.updatedAt ? new Date(String(item.updatedAt)) : new Date(),
        })),
      });
    }

    if (data.accounts.length > 0) {
      await tx.account.createMany({
        data: data.accounts.map((item) => ({
          id: String(item.id),
          name: String(item.name ?? ""),
          balance: item.balance == null ? "0" : String(item.balance),
          kind: String(item.kind ?? "other") as never,
          liabilityDirection: item.liabilityDirection == null ? null : (String(item.liabilityDirection) as never),
          // 2026-10-06 修复：以下 6 个业务字段此前不在恢复白名单里，恢复后一律落到列
          // 默认值（NULL / false / current），再被启动回填统一写成 home —— 表现就是
          // 「消费贷分组消失、所有贷款变房贷」，同时固定资产细分类型、抵押物、
          // 信用卡还款偏移与账单日口径也一起被清掉。备份里有的值必须原样带回来。
          loanType: item.loanType == null ? null : (String(item.loanType) as never),
          isConsumerLoan: item.isConsumerLoan == null ? false : Boolean(item.isConsumerLoan),
          loanCategoryId: item.loanCategoryId == null ? null : String(item.loanCategoryId),
          collateralAssetId: item.collateralAssetId == null ? null : String(item.collateralAssetId),
          fixedAssetType: item.fixedAssetType == null ? null : (String(item.fixedAssetType) as never),
          repaymentOffsetDays: item.repaymentOffsetDays == null ? null : Number(item.repaymentOffsetDays),
          billingDayTxPeriod:
            item.billingDayTxPeriod == null ? "current" : (String(item.billingDayTxPeriod) as never),
          balanceRecomputedAt:
            item.balanceRecomputedAt == null ? null : new Date(String(item.balanceRecomputedAt)),
          currency: item.currency == null ? "CNY" : String(item.currency),
          // 2026-12-22 多币种开关泛化：旧备份没有该列时按账户类型给默认值；
          // 非多币种账户一律视为关闭，避免历史默认 true 被误判为多币种。
          // 历史多币种父/子账户（isAggregate 或 parentId）保留开启，与迁移口径一致。
          allowForeignCurrency: item.allowForeignCurrency == null
            ? defaultAllowForeignCurrency(String(item.kind ?? "other"))
              || (supportsMultiCurrencyHierarchy(String(item.kind ?? "other"))
                && (Boolean(item.isAggregate) || Boolean(item.parentId)))
            : supportsMultiCurrencyHierarchy(String(item.kind ?? "other")) && Boolean(item.allowForeignCurrency),
          isActive: item.isActive == null ? true : Boolean(item.isActive),
          isPlaceholder: item.isPlaceholder == null ? false : Boolean(item.isPlaceholder),
          // 多币种父账户（2026-10-18）：parentId 是自引用外键，父行可能排在子行
          // 后面，createMany 里直接写会撞外键 —— 这里先全部建成根账户，紧接着的
          // 补挂循环再按备份里的层级挂回去（漏挂等于层级静默丢失）。
          parentId: null,
          isAggregate: item.isAggregate == null ? false : Boolean(item.isAggregate),
          investProductType: item.investProductType == null ? null : (String(item.investProductType) as never),
          creditLimit: item.creditLimit == null ? null : String(item.creditLimit),
          billingDay: item.billingDay == null ? null : Number(item.billingDay),
          repaymentDay: item.repaymentDay == null ? null : Number(item.repaymentDay),
          creditBillMode: item.creditBillMode == null ? "separate" : (String(item.creditBillMode) as never),
          // 卡别（2026-11-22）：与账单模式并存的主卡 / 附属卡属性。
          cardRole: item.cardRole == null ? "primary" : (String(item.cardRole) as never),
          // 附属卡（2026-11-22）：所有人直接恢复；主卡是自引用外键，和 parentId
          // 一样先留空，等全部账户建完再补挂（见下面的补挂循环）。
          cardHolderName: item.cardHolderName == null ? null : String(item.cardHolderName),
          primaryCardId: null,
          numberMasked: item.numberMasked == null ? null : String(item.numberMasked),
          routeKey: item.routeKey == null ? null : String(item.routeKey),
          note: item.note == null ? null : String(item.note),
          // 账户自定义分组标签（2026-11-13）：不显式恢复会静默落回 null，
          // 恢复后侧边栏/下拉的分组全变「未分组」。
          accountGroup: item.accountGroup == null ? null : String(item.accountGroup),
          linkedFundCode: item.linkedFundCode == null ? null : String(item.linkedFundCode),
          // 轻量货基模式的计息起始日（2026-11-19）：漏写会让恢复后的钱包丢掉日期，
          // 要么不计息、要么从「今天」重新开始算，历史收益行还在、基数却变了。
          linkedFundStartDate: item.linkedFundStartDate == null ? null : new Date(String(item.linkedFundStartDate)),
          usageCount: Number(item.usageCount ?? 0),
          lastUsedAt: item.lastUsedAt == null ? null : new Date(String(item.lastUsedAt)),
          householdId,
          institutionId:
            item.institutionId && importedInstitutions.has(String(item.institutionId)) ? String(item.institutionId) : null,
          counterpartyId:
            item.counterpartyId && importedCounterparties.has(String(item.counterpartyId)) ? String(item.counterpartyId) : null,
          userId: item.userId && importedUserSet.has(String(item.userId)) ? String(item.userId) : null,
          groupId:
            item.groupId && importedAccountGroups.has(String(item.groupId))
              ? String(item.groupId)
              : restoreError(`备份文件缺少账户分组：${String(item.groupId ?? "")}`),
          createdAt: item.createdAt ? new Date(String(item.createdAt)) : new Date(),
          updatedAt: item.updatedAt ? new Date(String(item.updatedAt)) : new Date(),
          costBasisMethod: item.costBasisMethod == null ? null : (String(item.costBasisMethod) as never),
          defaultConfirmDays: item.defaultConfirmDays == null ? null : Number(item.defaultConfirmDays),
          defaultArrivalDays: item.defaultArrivalDays == null ? null : Number(item.defaultArrivalDays),
          tradingCalendar: item.tradingCalendar == null ? null : (String(item.tradingCalendar) as never),
          defaultFundQueryApiId:
            item.defaultFundQueryApiId && importedFundQueryApis.has(String(item.defaultFundQueryApiId))
              ? String(item.defaultFundQueryApiId)
              : null,
          fundUnitsDecimals: item.fundUnitsDecimals == null ? 2 : Number(item.fundUnitsDecimals),
        })),
      });
    }

    // 多币种父账户层级补挂（见上面 createMany 里的注释）：父行必须已经存在，
    // 且只认本次恢复进来的账户，指向不存在/自身的 parentId 一律按根账户处理。
    if (data.accounts.length > 0) {
      const importedAccountIds = new Set(data.accounts.map((item) => String(item.id)));
      for (const item of data.accounts) {
        const accountId = String(item.id);
        const parentId = item.parentId == null ? "" : String(item.parentId);
        if (!parentId || parentId === accountId || !importedAccountIds.has(parentId)) continue;
        await tx.account.update({ where: { id: accountId }, data: { parentId } });
      }
      // 附属卡主卡补挂：只认本次恢复进来的账户，指向自身 / 不存在的一律脱钩。
      for (const item of data.accounts) {
        const accountId = String(item.id);
        const primaryCardId = item.primaryCardId == null ? "" : String(item.primaryCardId);
        if (!primaryCardId || primaryCardId === accountId || !importedAccountIds.has(primaryCardId)) continue;
        await tx.account.update({ where: { id: accountId }, data: { primaryCardId } });
      }
    }

    // 旧备份（2026-10-07 之前）没有贷款类别：补齐四个内置类别，并把没有类别的贷款按口径
    // 映射过去（loanType 缺失时按 isConsumerLoan 兜底），否则恢复后贷款会没有类别。
    await ensureBuiltinLoanCategories(tx, householdId);
    await tx.account.updateMany({
      where: { householdId, kind: "loan", loanType: null, isConsumerLoan: true },
      data: { loanType: "consumer" },
    });
    await tx.account.updateMany({
      where: { householdId, kind: "loan", loanType: null },
      data: { loanType: "home" },
    });
    // 回填用的类别 id 以库里实际存在的行为准：上面的写入已把内置行重算到本账簿，
    // 但老库里可能残留同名不同 id 的内置行（ensure 不会再插），此时按派生 id 写会指向
    // 不存在的行，触发外键错误。
    const builtinLoanCategoryRows = await tx.loanCategory.findMany({
      where: { householdId, baseType: { in: BUILTIN_LOAN_CATEGORIES.map((category) => category.baseType) } },
      select: { id: true, baseType: true },
      orderBy: { sortOrder: "asc" },
    });
    for (const builtinCategory of BUILTIN_LOAN_CATEGORIES) {
      const loanCategoryId =
        builtinLoanCategoryRows.find((row) => row.baseType === builtinCategory.baseType)?.id ??
        builtinLoanCategoryId(householdId, builtinCategory.baseType);
      await tx.account.updateMany({
        where: { householdId, kind: "loan", loanCategoryId: null, loanType: builtinCategory.baseType },
        data: { loanCategoryId },
      });
    }

    if (data.accountAliases.length > 0) {
      await tx.accountAlias.createMany({
        data: data.accountAliases
          .filter((item) => importedAccounts.has(String(item.accountId)))
          .map((item) => ({
            id: String(item.id),
            alias: String(item.alias ?? ""),
            accountId: String(item.accountId),
            createdAt: item.createdAt ? new Date(String(item.createdAt)) : new Date(),
            updatedAt: item.updatedAt ? new Date(String(item.updatedAt)) : new Date(),
          })),
      });
    }

    if (data.fundSnapshots.length > 0) {
      await createManyRecords(
        tx.fundSnapshot,
        data.fundSnapshots.filter((item) => importedAccounts.has(String(item.accountId))),
      );
    }

    if (data.billOverrides.length > 0) {
      await tx.billOverride.createMany({
        data: data.billOverrides
          .filter((item) => importedAccounts.has(String(item.accountId)))
          .map((item) => ({
            id: String(item.id),
            accountId: String(item.accountId),
            statementMonth: String(item.statementMonth ?? ""),
            currency: item.currency == null || String(item.currency).trim() === "" ? "CNY" : String(item.currency).trim().toUpperCase(),
            amount: item.amount == null ? "0" : String(item.amount),
            previousBalance: item.previousBalance == null ? null : String(item.previousBalance),
            paidAmount: item.paidAmount == null ? null : String(item.paidAmount),
            newCharges: item.newCharges == null ? null : String(item.newCharges),
            adjustments: item.adjustments == null ? null : String(item.adjustments),
            interest: item.interest == null ? null : String(item.interest),
            note: item.note == null ? null : String(item.note),
            createdAt: item.createdAt ? new Date(String(item.createdAt)) : new Date(),
            updatedAt: item.updatedAt ? new Date(String(item.updatedAt)) : new Date(),
          })),
      });
    }

    if (data.creditCardCycles.length > 0) {
      await tx.creditCardCycle.createMany({
        data: data.creditCardCycles
          .filter((item) => importedAccounts.has(String(item.accountId)))
          .map((item) => ({
            id: String(item.id),
            accountId: String(item.accountId),
            statementMonth: String(item.statementMonth ?? ""),
            periodStart: new Date(String(item.periodStart)),
            periodEnd: new Date(String(item.periodEnd)),
            dueDate: item.dueDate == null ? null : new Date(String(item.dueDate)),
            expenseAbs: item.expenseAbs == null ? "0" : String(item.expenseAbs),
            income: item.income == null ? "0" : String(item.income),
            paid: item.paid == null ? "0" : String(item.paid),
            rawBill: item.rawBill == null ? "0" : String(item.rawBill),
            effectiveBill: item.effectiveBill == null ? "0" : String(item.effectiveBill),
            cumulativeRemain: item.cumulativeRemain == null ? "0" : String(item.cumulativeRemain),
            cumulativeOverpaid: item.cumulativeOverpaid == null ? "0" : String(item.cumulativeOverpaid),
            isCurrentCycle: item.isCurrentCycle == null ? false : Boolean(item.isCurrentCycle),
            isLocked: item.isLocked == null ? false : Boolean(item.isLocked),
            lockSource: item.lockSource == null ? null : String(item.lockSource),
            createdAt: item.createdAt ? new Date(String(item.createdAt)) : new Date(),
            updatedAt: item.updatedAt ? new Date(String(item.updatedAt)) : new Date(),
          })),
      });
    }

    if (data.creditCardBillingDays.length > 0) {
      await tx.creditCardBillingDay.createMany({
        data: data.creditCardBillingDays
          .filter((item) => importedAccounts.has(String(item.accountId)))
          .map((item) => ({
            id: String(item.id),
            accountId: String(item.accountId),
            effectiveDate: new Date(String(item.effectiveDate)),
            billingDay: Number(item.billingDay ?? 0),
            // 还款日跟着账单日记录一起走；旧备份没有这两列 → null（回退账户级设置）。
            repaymentDay: item.repaymentDay == null || String(item.repaymentDay).trim() === ""
              ? null
              : Number(item.repaymentDay),
            repaymentOffsetDays: item.repaymentOffsetDays == null || String(item.repaymentOffsetDays).trim() === ""
              ? null
              : Number(item.repaymentOffsetDays),
            createdAt: item.createdAt ? new Date(String(item.createdAt)) : new Date(),
            updatedAt: item.updatedAt ? new Date(String(item.updatedAt)) : new Date(),
          })),
      });
    }

    if (data.creditCardCreditLimits.length > 0) {
      await tx.creditCardCreditLimit.createMany({
        data: data.creditCardCreditLimits
          .filter((item) => importedAccounts.has(String(item.accountId)))
          .map((item) => ({
            id: String(item.id),
            accountId: String(item.accountId),
            effectiveDate: new Date(String(item.effectiveDate)),
            creditLimit: item.creditLimit == null || String(item.creditLimit).trim() === ""
              ? null
              : String(item.creditLimit),
            createdAt: item.createdAt ? new Date(String(item.createdAt)) : new Date(),
            updatedAt: item.updatedAt ? new Date(String(item.updatedAt)) : new Date(),
          })),
      });
    }

    if (data.fundConfirmDays.length > 0) {
      await tx.fundConfirmDays.createMany({
        data: data.fundConfirmDays
          .filter((item) => importedAccounts.has(String(item.accountId)))
          .map((item) => ({
            id: String(item.id),
            accountId: String(item.accountId),
            fundCode: String(item.fundCode ?? ""),
            days: Number(item.days ?? 0),
            redeemCostDays: Number(item.redeemCostDays ?? 1),
            arrivalDays: Number(item.arrivalDays ?? 0),
            manualOverride: Boolean(item.manualOverride),
            createdAt: item.createdAt ? new Date(String(item.createdAt)) : new Date(),
            updatedAt: item.updatedAt ? new Date(String(item.updatedAt)) : new Date(),
            effectiveDate: item.effectiveDate ? new Date(String(item.effectiveDate)) : new Date(),
          })),
      });
    }

    if (data.fundFeeRates.length > 0) {
      await tx.fundFeeRate.createMany({
        data: data.fundFeeRates
          .filter((item) => importedAccounts.has(String(item.accountId)))
          .map((item) => ({
            id: String(item.id),
            accountId: String(item.accountId),
            fundCode: String(item.fundCode ?? ""),
            rate: item.rate == null ? "0" : String(item.rate),
            effectiveDate: item.effectiveDate ? new Date(String(item.effectiveDate)) : new Date(),
            createdAt: item.createdAt ? new Date(String(item.createdAt)) : new Date(),
            updatedAt: item.updatedAt ? new Date(String(item.updatedAt)) : new Date(),
            feeType: String(item.feeType ?? "buy") as never,
          })),
      });
    }

    if (data.fundHoldings.length > 0) {
      await tx.fundHolding.createMany({
        data: data.fundHoldings
          .filter((item) => importedAccounts.has(String(item.accountId)))
          .map((item) => ({
            id: String(item.id),
            accountId: String(item.accountId),
            fundCode: String(item.fundCode ?? ""),
            fundName: item.fundName == null ? null : String(item.fundName),
            units: item.units == null ? "0" : String(item.units),
            avgCost: item.avgCost == null ? "0" : String(item.avgCost),
            cost: item.cost == null ? "0" : String(item.cost),
            nav: item.nav == null ? null : String(item.nav),
            pendingCost: item.pendingCost == null ? "0" : String(item.pendingCost),
            updatedAt: item.updatedAt ? new Date(String(item.updatedAt)) : new Date(),
            historicalProfit: item.historicalProfit == null ? "0" : String(item.historicalProfit),
          })),
      });
    }

    if (data.stockSecurities.length > 0) {
      await createManySkipDuplicatesCompat(
        tx.stockSecurity,
        data.stockSecurities.map((item) => ({
          id: String(item.id),
          householdId,
          market: String(item.market ?? "CN"),
          stockCode: String(item.stockCode ?? ""),
          stockName: String(item.stockName ?? item.stockCode ?? ""),
          currency: item.currency == null ? "CNY" : String(item.currency),
          exchange: item.exchange == null ? null : String(item.exchange),
          isActive: item.isActive == null ? true : Boolean(item.isActive),
          createdAt: item.createdAt ? new Date(String(item.createdAt)) : new Date(),
          updatedAt: item.updatedAt ? new Date(String(item.updatedAt)) : new Date(),
        })),
      );
    }

    if (data.stockHoldings.length > 0) {
      await createManySkipDuplicatesCompat(
        tx.stockHolding,
        data.stockHoldings
          .filter((item) => importedAccounts.has(String(item.accountId)) && importedStockSecurities.has(String(item.securityId)))
          .map((item) => ({
            id: String(item.id),
            householdId,
            accountId: String(item.accountId),
            securityId: String(item.securityId),
            market: String(item.market ?? "CN"),
            stockCode: String(item.stockCode ?? ""),
            stockName: item.stockName == null ? null : String(item.stockName),
            quantity: item.quantity == null ? "0" : String(item.quantity),
            avgCost: item.avgCost == null ? "0" : String(item.avgCost),
            cost: item.cost == null ? "0" : String(item.cost),
            latestPrice: item.latestPrice == null ? null : String(item.latestPrice),
            marketValue: item.marketValue == null ? "0" : String(item.marketValue),
            historicalProfit: item.historicalProfit == null ? "0" : String(item.historicalProfit),
            updatedAt: item.updatedAt ? new Date(String(item.updatedAt)) : new Date(),
          })),
      );
    }

    if (data.stockPriceCache.length > 0) {
      await createManySkipDuplicatesCompat(
        tx.stockPriceCache,
        data.stockPriceCache
          .filter((item) => !item.securityId || importedStockSecurities.has(String(item.securityId)))
          .map((item) => ({
            id: String(item.id),
            securityId: item.securityId && importedStockSecurities.has(String(item.securityId)) ? String(item.securityId) : null,
            market: String(item.market ?? "CN"),
            stockCode: String(item.stockCode ?? ""),
            priceDate: item.priceDate ? new Date(String(item.priceDate)) : new Date(),
            closePrice: item.closePrice == null ? "0" : String(item.closePrice),
            currency: item.currency == null ? "CNY" : String(item.currency),
            source: item.source == null ? "manual" : String(item.source),
            createdAt: item.createdAt ? new Date(String(item.createdAt)) : new Date(),
            updatedAt: item.updatedAt ? new Date(String(item.updatedAt)) : new Date(),
          })),
      );
    }

    if (data.stockFeeRules.length > 0) {
      await createManySkipDuplicatesCompat(
        tx.stockFeeRule,
        data.stockFeeRules
          .filter((item) => importedAccounts.has(String(item.accountId)) && (!item.securityId || importedStockSecurities.has(String(item.securityId))))
          .map((item) => ({
            id: String(item.id),
            accountId: String(item.accountId),
            securityId: item.securityId && importedStockSecurities.has(String(item.securityId)) ? String(item.securityId) : null,
            market: item.market == null ? null : String(item.market),
            stockCode: item.stockCode == null ? null : String(item.stockCode),
            feeType: String(item.feeType ?? "commission") as never,
            direction: String(item.direction ?? "both") as never,
            rate: item.rate == null ? null : String(item.rate),
            amount: item.amount == null ? null : String(item.amount),
            minAmount: item.minAmount == null ? null : String(item.minAmount),
            currency: item.currency == null ? "CNY" : String(item.currency),
            effectiveDate: item.effectiveDate ? new Date(String(item.effectiveDate)) : new Date(),
            source: item.source == null ? "manual" : String(item.source),
            note: item.note == null ? null : String(item.note),
            createdAt: item.createdAt ? new Date(String(item.createdAt)) : new Date(),
            updatedAt: item.updatedAt ? new Date(String(item.updatedAt)) : new Date(),
          })),
      );
    }

    if (data.stockMarketFeeRules.length > 0) {
      await createManySkipDuplicatesCompat(
        tx.stockMarketFeeRule,
        data.stockMarketFeeRules.map((item) => ({
          id: String(item.id),
          householdId,
          market: String(item.market ?? "CN"),
          stockCode: item.stockCode == null ? null : String(item.stockCode),
          feeType: String(item.feeType ?? "commission") as never,
          direction: String(item.direction ?? "both") as never,
          rate: item.rate == null ? null : String(item.rate),
          amount: item.amount == null ? null : String(item.amount),
          minAmount: item.minAmount == null ? null : String(item.minAmount),
          currency: item.currency == null ? "CNY" : String(item.currency),
          effectiveDate: item.effectiveDate ? new Date(String(item.effectiveDate)) : new Date(),
          source: item.source == null ? "manual" : String(item.source),
          sourceUrl: item.sourceUrl == null ? null : String(item.sourceUrl),
          note: item.note == null ? null : String(item.note),
          createdAt: item.createdAt ? new Date(String(item.createdAt)) : new Date(),
          updatedAt: item.updatedAt ? new Date(String(item.updatedAt)) : new Date(),
        })),
      );
    }

    if (data.preciousMetalHoldings.length > 0) {
      await createManySkipDuplicatesCompat(
        tx.preciousMetalHolding,
        data.preciousMetalHoldings
          .filter((item) => importedAccounts.has(String(item.accountId)))
          .map((item) => ({
            id: String(item.id),
            accountId: String(item.accountId),
            householdId,
            metalTypeId: String(item.metalTypeId ?? ""),
            metalTypeName: String(item.metalTypeName ?? ""),
            metalUnitId: String(item.metalUnitId ?? ""),
            metalUnitName: String(item.metalUnitName ?? ""),
            quantity: item.quantity == null ? "0" : String(item.quantity),
            avgCost: item.avgCost == null ? "0" : String(item.avgCost),
            cost: item.cost == null ? "0" : String(item.cost),
            unitPrice: item.unitPrice == null ? null : String(item.unitPrice),
            marketValue: item.marketValue == null ? "0" : String(item.marketValue),
            historicalProfit: item.historicalProfit == null ? "0" : String(item.historicalProfit),
            updatedAt: item.updatedAt ? new Date(String(item.updatedAt)) : new Date(),
          })),
      );
    }

    if (propertyAssetDelegate) {
      await createManyRecords(
        propertyAssetDelegate,
        data.propertyAssets
          .filter((item) => importedAccounts.has(String(item.accountId)))
          .map((item) => ({
            ...item,
            householdId,
            accountId: String(item.accountId),
            name: String(item.name ?? ""),
            currency: item.currency == null ? "CNY" : String(item.currency),
            purchasePrice: item.purchasePrice == null ? null : String(item.purchasePrice),
            cost: item.cost == null ? "0" : String(item.cost),
            marketValue: item.marketValue == null ? "0" : String(item.marketValue),
            status: item.status == null ? "active" : String(item.status),
          })),
        new Set(["purchaseDate", "latestValuationDate", "deletedAt"]),
      );
    }

    if (propertyAssetDepreciationDelegate) {
      await createManyRecords(
        propertyAssetDepreciationDelegate,
        data.propertyAssetDepreciations
          .filter((item) => importedPropertyAssets.has(String(item.propertyAssetId)))
          .map((item) => ({
            ...item,
            householdId,
            propertyAssetId: String(item.propertyAssetId),
            amount: item.amount == null ? "0" : String(item.amount),
            accumulatedAfter: item.accumulatedAfter == null ? "0" : String(item.accumulatedAfter),
            basisCost: item.basisCost == null ? "0" : String(item.basisCost),
            basisSalvage: item.basisSalvage == null ? "0" : String(item.basisSalvage),
            basisMonths: Number(item.basisMonths ?? 0),
            method: item.method == null ? "straight_line" : String(item.method),
          })),
        new Set(["periodMonth"]),
      );
    }

    if (walletLinkedFundDelegate) {
      // 绑定区间是钱包账户的从属数据：账户没进这次恢复的，行也不能留，
      // 否则会挂到不存在（或别人的）账户 id 上。
      await createManyRecords(
        walletLinkedFundDelegate,
        data.walletLinkedFunds
          .filter((item) => importedAccounts.has(String(item.accountId)) && item.startDate != null && item.startDate !== "")
          .map((item) => ({
            ...item,
            householdId,
            accountId: String(item.accountId),
            fundCode: String(item.fundCode ?? ""),
            fundName: item.fundName == null ? null : String(item.fundName),
            note: item.note == null ? null : String(item.note),
          })),
        new Set(["endDate"]),
        "wallet_linked_funds",
      );
    }

    if (propertyValuationDelegate) {
      await createManyRecords(
        propertyValuationDelegate,
        data.propertyValuations
          .filter((item) => importedPropertyAssets.has(String(item.propertyAssetId)))
          .map((item) => ({
            ...item,
            householdId,
            propertyAssetId: String(item.propertyAssetId),
            marketValue: item.marketValue == null ? "0" : String(item.marketValue),
            source: item.source == null ? "manual" : String(item.source),
          })),
      );
    }

    await createManyRecords(
      tx.fxRate,
      data.fxRates.map((item) => ({ ...item, householdId })),
    );

    await createManyRecords(
      tx.insuranceProduct,
      data.insuranceProducts
        .filter((item) => importedAccounts.has(String(item.accountId)))
        .map((item) => ({
          ...item,
          householdId,
          productMasterId:
            item.productMasterId && importedInsuranceProductMasters.has(String(item.productMasterId))
              ? String(item.productMasterId)
              : null,
          institutionId:
            item.institutionId && importedInstitutions.has(String(item.institutionId))
              ? String(item.institutionId)
              : null,
          ownerGroupId:
            item.ownerGroupId && importedAccountGroups.has(String(item.ownerGroupId))
              ? String(item.ownerGroupId)
              : null,
          policyholderPersonId:
            item.policyholderPersonId && importedInstitutions.has(String(item.policyholderPersonId))
              ? String(item.policyholderPersonId)
              : null,
          insuredUserId:
            item.insuredUserId && importedUserSet.has(String(item.insuredUserId))
              ? String(item.insuredUserId)
              : null,
          insuredPersonId:
            item.insuredPersonId && importedInstitutions.has(String(item.insuredPersonId))
              ? String(item.insuredPersonId)
              : null,
        })),
      new Set(["startDate", "effectiveDate", "maturityDate"]),
    );

    const installmentSourceEntries = new Map(
      data.creditCardInstallmentPlans.map((item) => [String(item.id), item.sourceEntryId]),
    );
    await createManyRecords(
      tx.creditCardInstallmentPlan,
      data.creditCardInstallmentPlans
        .filter((item) => importedAccounts.has(String(item.accountId)))
        .map((item) => ({ ...item, householdId, sourceEntryId: null })),
    );

    if (data.importBatches.length > 0) {
      await tx.importBatch.createMany({
        data: data.importBatches.map((item) => ({
          id: String(item.id),
          source: item.source == null ? null : String(item.source),
          note: item.note == null ? null : String(item.note),
          rawText: item.rawText == null ? null : String(item.rawText),
          householdId,
          createdAt: item.createdAt ? new Date(String(item.createdAt)) : new Date(),
        })),
      });
    }
    await reportProgress({ stage: "importing", percent: 68, label: "导入交易明细", detail: "正在写入交易记录" });

    if (data.transactions.length > 0) {
      await createMappedRecordsInChunks(
        tx.txRecord,
        data.transactions,
        (item) => {
            if (!importedAccounts.has(String(item.accountId))) return null;
            const categoryId = item.categoryId && importedCategories.has(String(item.categoryId))
              ? String(item.categoryId)
              : null;
            const date = new Date(String(item.date));
            const postedAtRaw = item.postedAt == null ? "" : String(item.postedAt).trim();
            return {
              id: String(item.id),
              date,
              postedAt: postedAtRaw ? new Date(postedAtRaw) : date,
              type: String(item.type ?? "expense") as never,
              amount: item.amount == null ? "0" : String(item.amount),
              accountId: String(item.accountId),
              accountName: restoredLookupName(String(item.accountId), restoredAccountNameById, item.accountName, "") ?? "",
              toAccountId: item.toAccountId && importedAccounts.has(String(item.toAccountId)) ? String(item.toAccountId) : null,
              toAccountName: restoredLookupName(
                item.toAccountId && importedAccounts.has(String(item.toAccountId)) ? String(item.toAccountId) : null,
                restoredAccountNameById,
                item.toAccountName,
              ),
              categoryId,
              categoryName: restoredLookupName(categoryId, restoredCategoryNameById, item.categoryName),
              fundCode: null,
              fundProductType: isSplitFundProjection(item) || item.fundProductType == null ? null : (String(item.fundProductType) as never),
              metalTypeId:
                item.metalTypeId && importedPreciousMetalTypes.has(String(item.metalTypeId))
                  ? String(item.metalTypeId)
                  : null,
              metalTypeName: restoredLookupName(
                item.metalTypeId && importedPreciousMetalTypes.has(String(item.metalTypeId))
                  ? String(item.metalTypeId)
                  : null,
                restoredMetalTypeNameById,
                item.metalTypeName,
              ),
              metalUnitId:
                item.metalUnitId && importedPreciousMetalUnits.has(String(item.metalUnitId))
                  ? String(item.metalUnitId)
                  : null,
              metalUnitName: restoredLookupName(
                item.metalUnitId && importedPreciousMetalUnits.has(String(item.metalUnitId))
                  ? String(item.metalUnitId)
                  : null,
                restoredMetalUnitNameById,
                item.metalUnitName,
              ),
              metalQuantity: item.metalQuantity == null ? null : String(item.metalQuantity),
              metalUnitPrice: item.metalUnitPrice == null ? null : String(item.metalUnitPrice),
              metalFee: item.metalFee == null ? null : String(item.metalFee),
              confirmDate: item.confirmDate == null ? null : new Date(String(item.confirmDate)),
              statementMonth: item.statementMonth == null ? null : String(item.statementMonth),
              note: item.note == null ? null : String(item.note),
              toNote: item.toNote == null ? null : String(item.toNote),
              deletedAt: item.deletedAt == null ? null : new Date(String(item.deletedAt)),
              importBatchId:
                item.importBatchId && importedImportBatches.has(String(item.importBatchId)) ? String(item.importBatchId) : null,
              householdId,
              createdAt: item.createdAt ? new Date(String(item.createdAt)) : new Date(),
              updatedAt: item.updatedAt ? new Date(String(item.updatedAt)) : new Date(),
              dayOrder: Number(item.dayOrder ?? 0),
              currency: item.currency == null ? "CNY" : String(item.currency),
              paymentChannelId: item.paymentChannelId == null ? null : String(item.paymentChannelId),
              paymentChannelName: item.paymentChannelName == null ? null : String(item.paymentChannelName),
              counterpartyInstitutionId:
                item.counterpartyInstitutionId && importedInstitutions.has(String(item.counterpartyInstitutionId))
                  ? String(item.counterpartyInstitutionId)
                  : null,
              counterpartyInstitutionName: restoredLookupName(
                item.counterpartyInstitutionId && importedInstitutions.has(String(item.counterpartyInstitutionId))
                  ? String(item.counterpartyInstitutionId)
                  : null,
                restoredInstitutionNameById,
                item.counterpartyInstitutionName,
              ),
              status: String(item.status ?? "posted") as never,
              fundArrivalAmount: isSplitFundProjection(item) || item.fundArrivalAmount == null ? null : String(item.fundArrivalAmount),
              fundArrivalDate: isSplitFundProjection(item) || item.fundArrivalDate == null ? null : new Date(String(item.fundArrivalDate)),
              depositAnnualRate: item.depositAnnualRate == null ? null : String(item.depositAnnualRate),
              depositInterest: item.depositInterest == null ? null : String(item.depositInterest),
              depositSourceEntryId:
                item.depositSourceEntryId && importedTransactions.has(String(item.depositSourceEntryId))
                  ? String(item.depositSourceEntryId)
                  : null,
              depositMaturityAction:
                item.depositMaturityAction == null ? null : String(item.depositMaturityAction),
              depositInterestPayoutFrequency:
                item.depositInterestPayoutFrequency == null ? null : String(item.depositInterestPayoutFrequency),
              depositInterestCalcBasis:
                item.depositInterestCalcBasis == null ? null : String(item.depositInterestCalcBasis),
              fundSourceEntryId:
                item.fundSourceEntryId && importedTransactions.has(String(item.fundSourceEntryId))
                  ? String(item.fundSourceEntryId)
                  : null,
              principalAmount: item.principalAmount == null ? null : String(item.principalAmount),
              interestAmount: item.interestAmount == null ? null : String(item.interestAmount),
              feeAmount: item.feeAmount == null ? null : String(item.feeAmount),
              fundConfirmDate: isSplitFundProjection(item) || item.fundConfirmDate == null ? null : new Date(String(item.fundConfirmDate)),
              fundFee: isSplitFundProjection(item) || item.fundFee == null ? null : String(item.fundFee),
              fundNav: isSplitFundProjection(item) || item.fundNav == null ? null : String(item.fundNav),
              fundSubtype: isSplitFundProjection(item) || item.fundSubtype == null ? null : (String(item.fundSubtype) as never),
              fundUnits: isSplitFundProjection(item) || item.fundUnits == null ? null : String(item.fundUnits),
              realizedProfit: item.realizedProfit == null ? null : String(item.realizedProfit),
              regularInvestPlanId: item.regularInvestPlanId == null ? null : String(item.regularInvestPlanId),
              creditCardInstallmentPlanId:
                item.creditCardInstallmentPlanId && importedCreditCardInstallmentPlans.has(String(item.creditCardInstallmentPlanId))
                  ? String(item.creditCardInstallmentPlanId)
                  : null,
              installmentNo: item.installmentNo == null ? null : Number(item.installmentNo),
              installmentTotal: item.installmentTotal == null ? null : Number(item.installmentTotal),
              installmentPrincipal: item.installmentPrincipal == null ? null : String(item.installmentPrincipal),
              installmentInterest: item.installmentInterest == null ? null : String(item.installmentInterest),
              installmentRole: item.installmentRole == null ? null : String(item.installmentRole),
              fundName: isSplitFundProjection(item) || item.fundName == null ? null : String(item.fundName),
              wealthProductId:
                item.wealthProductId && importedWealthProducts.has(String(item.wealthProductId))
                  ? String(item.wealthProductId)
                  : null,
              depositProductId:
                item.depositProductId && importedDepositProducts.has(String(item.depositProductId))
                  ? String(item.depositProductId)
                  : null,
              insuranceProductId:
                item.insuranceProductId && importedInsuranceProducts.has(String(item.insuranceProductId))
                  ? String(item.insuranceProductId)
                  : null,
              bondProductId:
                item.bondProductId && importedBondProducts.has(String(item.bondProductId))
                  ? String(item.bondProductId)
                  : null,
              insuranceAction: item.insuranceAction == null ? null : String(item.insuranceAction),
              insuranceProductName: restoredLookupName(
                item.insuranceProductId && importedInsuranceProducts.has(String(item.insuranceProductId))
                  ? String(item.insuranceProductId)
                  : null,
                restoredInsuranceProductNameById,
                item.insuranceProductName,
              ),
              source: item.source == null ? null : String(item.source),
              entryOrigin: item.entryOrigin == null ? "manual" : String(item.entryOrigin),
              originalCurrency: item.originalCurrency == null ? null : String(item.originalCurrency),
              originalAmount: item.originalAmount == null ? null : String(item.originalAmount),
              locationId: item.locationId == null ? null : String(item.locationId),
              locationName: restoredLookupName(
                item.locationId == null ? null : String(item.locationId),
                restoredCounterpartyNameById,
                item.locationName,
              ),
              // 债券专用列：此前导出有值、恢复却整列不写，恢复后债券交易会丢掉期限/利率/费用。
              bondSubtype: item.bondSubtype == null ? null : (String(item.bondSubtype) as never),
              bondName: item.bondName == null ? null : String(item.bondName),
              bondAnnualRate: item.bondAnnualRate == null ? null : String(item.bondAnnualRate),
              bondInterest: item.bondInterest == null ? null : String(item.bondInterest),
              bondArrivalDate:
                item.bondArrivalDate == null ? null : new Date(String(item.bondArrivalDate)),
              bondConfirmDate:
                item.bondConfirmDate == null ? null : new Date(String(item.bondConfirmDate)),
              bondFee: item.bondFee == null ? null : String(item.bondFee),
              // 报销差额：恢复后报销差额字段为空的同一类静默丢字段。
              reimbursementDifferenceAmount:
                item.reimbursementDifferenceAmount == null
                  ? null
                  : String(item.reimbursementDifferenceAmount),
              reimbursementDifferenceCategoryName:
                item.reimbursementDifferenceCategoryName == null
                  ? null
                  : String(item.reimbursementDifferenceCategoryName),
              // 对账锁定：reconciledAt 非空表示已对账（不可删改）；reconciledBalance 为历史字段。
              reconciledAt: item.reconciledAt == null ? null : new Date(String(item.reconciledAt)),
              reconciledBalance:
                item.reconciledBalance == null ? null : String(item.reconciledBalance),
              voucherAmount:
                item.voucherAmount == null ? null : String(item.voucherAmount),
              voucherSourceEntryId:
                item.voucherSourceEntryId == null ? null : String(item.voucherSourceEntryId),
              // 合并还款批次 id：丢了以后明细里那几笔会从「一行汇总」散回多行。
              transferGroupId:
                item.transferGroupId == null ? null : String(item.transferGroupId),
            };
          },
        {
          ...(isSqliteRuntime()
            ? {
                // SQLite 走原生预编译语句：Prisma 的 createMany 在这一层是「逐行建 query
                // graph」，实测 900 行/秒，5.6 万条要 62 秒；换成 better-sqlite3 直接 bind
                // 后同样数据 1 秒级。写失败则回退 createMany，不赌正确性。
                batchSize: RESTORE_FAST_INSERT_BATCH_SIZE,
                fastInsert: createChunkedBulkInserter("transactions", tx.txRecord),
              }
            : {
                // 一次 5.6 万行拼进单条 INSERT 会同时做三件慢事：映射 5.6 万个对象、
                // 拼出几十 MB 的 JSON 参数、再让数据库一次吃下整条语句（实测这一条语句
                // 占掉了整个恢复 143 秒里的 100 秒，中间事件循环完全没法呼吸）。
                batchSize: RESTORE_FAST_INSERT_BATCH_SIZE,
                fastInsert: (batch: Record<string, unknown>[]) =>
                  insertTransactionsViaJson(tx as RawExecuteClient, batch),
              }),
          afterChunk: async (completed, total) => {
            const percent = 68 + Math.round((Math.min(completed, total) / Math.max(total, 1)) * 12);
            await reportProgress({
              stage: "importing",
              percent,
              label: "导入交易明细",
              detail: `正在写入交易记录 ${Math.min(completed, total)} / ${total}`,
            });
          },
        },
      );
    }

    if (legacyMainFundRows.length > 0) {
      const legacyFundTransactions: Record<string, unknown>[] = legacyMainFundRows
        .flatMap((item) => {
          const fundAccountId = legacyFundAccountIdOf(item);
          if (!fundAccountId || !importedAccounts.has(fundAccountId)) return [];
          const cashAccountId = legacyFundCashAccountIdOf(item, importedAccounts);
          const subtype = normalizeLegacyFundSubtype(item.fundSubtype);
          const cashReceipt = isLegacyFundCashReceipt(item);
          return [{
            id: String(item.id),
            householdId,
            fundAccountId,
            cashAccountId,
            cashEntryId: importedTransactions.has(String(item.id)) ? String(item.id) : null,
            fundCode: String(item.fundCode),
            fundName: item.fundName == null ? null : String(item.fundName),
            fundProductType: normalizeLegacyFundProductType(item.fundProductType),
            fundSubtype: subtype,
            source: item.source == null ? null : String(item.source),
            applyDate: new Date(String(item.date)),
            confirmDate: legacyDate(item.fundConfirmDate),
            arrivalDate: legacyDate(item.fundArrivalDate),
            grossAmount: absDecimalString(item.amount),
            refundAmount: "0",
            arrivalAmount: item.fundArrivalAmount == null && !cashReceipt ? null : absDecimalString(item.fundArrivalAmount ?? item.amount),
            fee: item.fundFee == null ? null : String(item.fundFee),
            nav: item.fundNav == null ? null : String(item.fundNav),
            units: item.fundUnits == null ? null : String(item.fundUnits),
            realizedProfit: item.realizedProfit == null ? null : String(item.realizedProfit),
            regularInvestPlanId: item.regularInvestPlanId == null ? null : String(item.regularInvestPlanId),
            note: item.note == null ? null : String(item.note),
            deletedAt: legacyDate(item.deletedAt),
            createdAt: item.createdAt ? new Date(String(item.createdAt)) : new Date(),
            updatedAt: item.updatedAt ? new Date(String(item.updatedAt)) : new Date(),
          }];
        });

      await createManyRecords(
        tx.fundTransaction,
        legacyFundTransactions,
        new Set(["confirmDate", "arrivalDate", "deletedAt"]), "fund_transactions",
      );
      for (const item of legacyFundTransactions) importedFundTransactions.add(String(item.id));

      const legacyCashFlows = [
        ...legacyMainFundRows
          .filter((item) => legacyMainFundIds.has(String(item.id)))
          .map((item) => ({
            id: `cff_${String(item.id)}`,
            fundTransactionId: String(item.id),
            txRecordId: String(item.id),
            kind: legacyFundCashFlowKindOf(item),
            amount: absDecimalString(item.fundArrivalAmount ?? item.amount),
            flowDate: isLegacyFundCashReceipt(item)
              ? legacyDate(item.fundArrivalDate) ?? new Date(String(item.date))
              : new Date(String(item.date)),
            accountId: legacyFundCashAccountIdOf(item, importedAccounts),
          })),
        ...legacyRefundRows.map((item) => ({
          id: `cfr_${String(item.id)}`,
          fundTransactionId: String(item.fundSourceEntryId),
          txRecordId: String(item.id),
          kind: "refund_in",
          amount: absDecimalString(item.fundArrivalAmount ?? item.amount),
          flowDate: legacyDate(item.fundArrivalDate) ?? new Date(String(item.date)),
          accountId: legacyFundCashAccountIdOf(item, importedAccounts),
        })),
      ].filter((item) => importedFundTransactions.has(String(item.fundTransactionId)));

      await createManyRecords(tx.fundTransactionCashFlow, legacyCashFlows, new Set(), "fund_transaction_cash_flows");

      const refundSummary = new Map<string, { amount: number; arrivalDate: Date | null }>();
      for (const refund of legacyRefundRows) {
        const sourceId = String(refund.fundSourceEntryId);
        if (!importedFundTransactions.has(sourceId)) continue;
        const current = refundSummary.get(sourceId) ?? { amount: 0, arrivalDate: null };
        current.amount += Number(absDecimalString(refund.fundArrivalAmount ?? refund.amount));
        const arrivalDate = legacyDate(refund.fundArrivalDate) ?? legacyDate(refund.date);
        if (arrivalDate && (!current.arrivalDate || arrivalDate > current.arrivalDate)) current.arrivalDate = arrivalDate;
        refundSummary.set(sourceId, current);
      }
      for (const [fundTransactionId, summary] of refundSummary.entries()) {
        await tx.fundTransaction.updateMany({
          where: { id: fundTransactionId, householdId },
          data: {
            refundAmount: String(summary.amount),
            arrivalDate: summary.arrivalDate,
          },
        });
      }

      for (const flow of legacyCashFlows) {
        await upsertEntryBusinessCashFlowLink(tx, {
          householdId,
          cashEntryId: String(flow.txRecordId),
          fundTransactionId: String(flow.fundTransactionId),
          businessType: "fund",
          cashFlowDirection: String(flow.kind) === "buy_out" ? "outflow" : String(flow.kind) === "dividend_reinvest_internal" ? "internal" : "inflow",
          source: "backup_restore_legacy",
          note: "Restored legacy fund cash flow link",
          metadata: {
            splitRecord: true,
            independentBusinessTransaction: true,
            restoredFromLegacyTxRecord: true,
          },
        });
      }
    }

    for (const [planId, sourceEntryId] of installmentSourceEntries.entries()) {
      if (sourceEntryId && importedTransactions.has(String(sourceEntryId))) {
        await tx.creditCardInstallmentPlan.updateMany({
          where: { id: planId, householdId },
          data: { sourceEntryId: String(sourceEntryId) },
        });
      }
    }

    await createManyRecords(
      tx.fxConversion,
      data.fxConversions
        .filter(
          (item) =>
            importedTransactions.has(String(item.fromEntryId)) &&
            importedTransactions.has(String(item.toEntryId)) &&
            importedAccounts.has(String(item.fromAccountId)) &&
            importedAccounts.has(String(item.toAccountId)),
        )
        .map((item) => ({ ...item, householdId })),
    );

    await createManyRecords(
      tx.fundTransaction,
      data.fundTransactions
        .filter((item) => importedAccounts.has(String(item.fundAccountId)))
        .map((item) => ({
          ...item,
          householdId,
          cashAccountId:
            item.cashAccountId && importedAccounts.has(String(item.cashAccountId))
              ? String(item.cashAccountId)
              : null,
          cashEntryId:
            item.cashEntryId && importedTransactions.has(String(item.cashEntryId))
              ? String(item.cashEntryId)
              : null,
          regularInvestPlanId: item.regularInvestPlanId == null ? null : String(item.regularInvestPlanId),
        })),
      new Set(["confirmDate", "arrivalDate", "deletedAt"]), "fund_transactions",
    );

    await createManyRecords(
      tx.insuranceTransaction,
      data.insuranceTransactions
        .filter(
          (item) =>
            importedAccounts.has(String(item.accountId)) &&
            importedInsuranceProducts.has(String(item.insuranceProductId)),
        )
        .map((item) => ({
          ...item,
          householdId,
          cashAccountId:
            item.cashAccountId && importedAccounts.has(String(item.cashAccountId))
              ? String(item.cashAccountId)
              : null,
          cashEntryId:
            item.cashEntryId && importedTransactions.has(String(item.cashEntryId))
              ? String(item.cashEntryId)
              : null,
        })),
      new Set(["postedAt", "arrivalDate", "deletedAt"]), "insurance_transactions",
    );

    await createManyRecords(
      tx.wealthTransaction,
      data.wealthTransactions
        .filter((item) => importedAccounts.has(String(item.accountId)))
        .map((item) => ({
          ...item,
          householdId,
          cashAccountId:
            item.cashAccountId && importedAccounts.has(String(item.cashAccountId))
              ? String(item.cashAccountId)
              : null,
          cashEntryId:
            item.cashEntryId && importedTransactions.has(String(item.cashEntryId))
              ? String(item.cashEntryId)
              : null,
          wealthProductId:
            item.wealthProductId && importedWealthProducts.has(String(item.wealthProductId))
              ? String(item.wealthProductId)
              : null,
        })),
      new Set(["confirmDate", "arrivalDate", "deletedAt"]), "wealth_transactions",
    );

    await createManyRecords(
      tx.depositTransaction,
      data.depositTransactions
        .filter((item) => importedAccounts.has(String(item.accountId)))
        .map((item) => ({
          ...item,
          householdId,
          cashAccountId:
            item.cashAccountId && importedAccounts.has(String(item.cashAccountId))
              ? String(item.cashAccountId)
              : null,
          cashEntryId:
            item.cashEntryId && importedTransactions.has(String(item.cashEntryId))
              ? String(item.cashEntryId)
              : null,
          sourceDepositTransactionId:
            item.sourceDepositTransactionId && importedDepositTransactions.has(String(item.sourceDepositTransactionId))
              ? String(item.sourceDepositTransactionId)
              : null,
          depositProductId:
            item.depositProductId && importedDepositProducts.has(String(item.depositProductId))
              ? String(item.depositProductId)
              : null,
        })),
      new Set(["maturityDate", "arrivalDate", "deletedAt"]), "deposit_transactions",
    );

    await createManyRecords(
      tx.bondTransaction,
      data.bondTransactions
        .filter((item) => importedAccounts.has(String(item.accountId)))
        .map((item) => ({
          ...item,
          householdId,
          cashAccountId:
            item.cashAccountId && importedAccounts.has(String(item.cashAccountId))
              ? String(item.cashAccountId)
              : null,
          cashEntryId:
            item.cashEntryId && importedTransactions.has(String(item.cashEntryId))
              ? String(item.cashEntryId)
              : null,
          sourceBondTransactionId:
            item.sourceBondTransactionId && importedBondTransactions.has(String(item.sourceBondTransactionId))
              ? String(item.sourceBondTransactionId)
              : null,
          bondProductId:
            item.bondProductId && importedBondProducts.has(String(item.bondProductId))
              ? String(item.bondProductId)
              : null,
        })),
      new Set(["tradeDate", "confirmDate", "arrivalDate", "maturityDate", "firstPayoutDate", "deletedAt"]), "bond_transactions",
    );

    await createManyRecords(
      tx.preciousMetalTransaction,
      data.preciousMetalTransactions
        .filter(
          (item) =>
            importedAccounts.has(String(item.accountId)) &&
            importedPreciousMetalTypes.has(String(item.metalTypeId)) &&
            importedPreciousMetalUnits.has(String(item.metalUnitId)),
        )
        .map((item) => ({
          ...item,
          householdId,
          cashAccountId:
            item.cashAccountId && importedAccounts.has(String(item.cashAccountId))
              ? String(item.cashAccountId)
              : null,
          cashEntryId:
            item.cashEntryId && importedTransactions.has(String(item.cashEntryId))
              ? String(item.cashEntryId)
              : null,
        })),
      new Set(["deletedAt"]), "precious_metal_transactions",
    );

    await createManyRecords(
      tx.stockTransaction,
      data.stockTransactions
        .filter(
          (item) =>
            importedAccounts.has(String(item.stockAccountId)) &&
            (!item.cashAccountId || importedAccounts.has(String(item.cashAccountId))) &&
            (!item.securityId || importedStockSecurities.has(String(item.securityId))),
        )
        .map((item) => ({
          ...item,
          householdId,
          stockAccountId: String(item.stockAccountId),
          cashAccountId:
            item.cashAccountId && importedAccounts.has(String(item.cashAccountId))
              ? String(item.cashAccountId)
              : null,
          cashEntryId:
            item.cashEntryId && importedTransactions.has(String(item.cashEntryId))
              ? String(item.cashEntryId)
              : null,
          securityId:
            item.securityId && importedStockSecurities.has(String(item.securityId))
              ? String(item.securityId)
              : null,
          market: String(item.market ?? "CN"),
          stockCode: String(item.stockCode ?? ""),
          stockName: item.stockName == null ? null : String(item.stockName),
          action: String(item.action ?? "buy") as never,
          source: item.source == null ? "manual" : String(item.source),
          grossAmount: item.grossAmount == null ? "0" : String(item.grossAmount),
          netAmount: item.netAmount == null ? null : String(item.netAmount),
          quantity: item.quantity == null ? null : String(item.quantity),
          price: item.price == null ? null : String(item.price),
          fee: item.fee == null ? null : String(item.fee),
          commission: item.commission == null ? null : String(item.commission),
          stampTax: item.stampTax == null ? null : String(item.stampTax),
          transferFee: item.transferFee == null ? null : String(item.transferFee),
          exchangeFee: item.exchangeFee == null ? null : String(item.exchangeFee),
          regulatoryFee: item.regulatoryFee == null ? null : String(item.regulatoryFee),
          otherFee: item.otherFee == null ? null : String(item.otherFee),
          realizedProfit: item.realizedProfit == null ? null : String(item.realizedProfit),
          externalLinkId: item.externalLinkId == null ? null : String(item.externalLinkId),
          brokerTradeId: item.brokerTradeId == null ? null : String(item.brokerTradeId),
          note: item.note == null ? null : String(item.note),
        })),
      new Set(["settleDate", "deletedAt"]), "stock_transactions",
    );

    if (data.exchangeFundSecurities.length > 0) {
      await createManyRecords(
        tx.exchangeFundSecurity,
        data.exchangeFundSecurities.map((item) => ({
          id: String(item.id),
          householdId,
          market: String(item.market ?? "CN"),
          fundCode: String(item.fundCode ?? ""),
          fundName: String(item.fundName ?? item.fundCode ?? ""),
          variant: String(item.variant ?? "etf") as never,
          currency: item.currency == null ? "CNY" : String(item.currency),
          exchange: item.exchange == null ? null : String(item.exchange),
          isActive: item.isActive == null ? true : Boolean(item.isActive),
          createdAt: item.createdAt ? new Date(String(item.createdAt)) : new Date(),
          updatedAt: item.updatedAt ? new Date(String(item.updatedAt)) : new Date(),
        })),
        new Set(),
        "exchange_fund_securities",
      );
    }

    if (data.exchangeFundHoldings.length > 0) {
      await createManyRecords(
        tx.exchangeFundHolding,
        data.exchangeFundHoldings
          .filter((item) => importedAccounts.has(String(item.accountId)) && importedExchangeFundSecurities.has(String(item.securityId)))
          .map((item) => ({
            id: String(item.id),
            householdId,
            accountId: String(item.accountId),
            securityId: String(item.securityId),
            market: String(item.market ?? "CN"),
            fundCode: String(item.fundCode ?? ""),
            fundName: item.fundName == null ? null : String(item.fundName),
            variant: String(item.variant ?? "etf") as never,
            quantity: item.quantity == null ? "0" : String(item.quantity),
            avgCost: item.avgCost == null ? "0" : String(item.avgCost),
            cost: item.cost == null ? "0" : String(item.cost),
            latestPrice: item.latestPrice == null ? null : String(item.latestPrice),
            latestPriceDate: item.latestPriceDate ? new Date(String(item.latestPriceDate)) : null,
            marketValue: item.marketValue == null ? "0" : String(item.marketValue),
            historicalProfit: item.historicalProfit == null ? "0" : String(item.historicalProfit),
            updatedAt: item.updatedAt ? new Date(String(item.updatedAt)) : new Date(),
          })),
        new Set(["latestPriceDate"]),
        "exchange_fund_holdings",
      );
    }

    if (data.exchangeFundTransactions.length > 0) {
      await createManyRecords(
        tx.exchangeFundTransaction,
        data.exchangeFundTransactions
          .filter(
            (item) =>
              importedAccounts.has(String(item.fundAccountId)) &&
              (!item.cashAccountId || importedAccounts.has(String(item.cashAccountId))) &&
              (!item.securityId || importedExchangeFundSecurities.has(String(item.securityId))),
          )
          .map((item) => ({
            ...item,
            householdId,
            fundAccountId: String(item.fundAccountId),
            cashAccountId:
              item.cashAccountId && importedAccounts.has(String(item.cashAccountId))
                ? String(item.cashAccountId)
                : null,
            cashEntryId:
              item.cashEntryId && importedTransactions.has(String(item.cashEntryId))
                ? String(item.cashEntryId)
                : null,
            securityId:
              item.securityId && importedExchangeFundSecurities.has(String(item.securityId))
                ? String(item.securityId)
                : null,
            market: String(item.market ?? "CN"),
            fundCode: String(item.fundCode ?? ""),
            fundName: item.fundName == null ? null : String(item.fundName),
            variant: String(item.variant ?? "etf") as never,
            action: String(item.action ?? "buy") as never,
            source: item.source == null ? "manual" : String(item.source),
            entryOrigin: item.entryOrigin == null ? "manual" : String(item.entryOrigin),
            grossAmount: item.grossAmount == null ? "0" : String(item.grossAmount),
            netAmount: item.netAmount == null ? null : String(item.netAmount),
            quantity: item.quantity == null ? null : String(item.quantity),
            price: item.price == null ? null : String(item.price),
            fee: item.fee == null ? null : String(item.fee),
            commission: item.commission == null ? null : String(item.commission),
            stampTax: item.stampTax == null ? null : String(item.stampTax),
            transferFee: item.transferFee == null ? null : String(item.transferFee),
            otherFee: item.otherFee == null ? null : String(item.otherFee),
            realizedProfit: item.realizedProfit == null ? null : String(item.realizedProfit),
            note: item.note == null ? null : String(item.note),
          })),
        new Set(["settleDate", "deletedAt"]),
        "exchange_fund_transactions",
      );
    }

    if (propertyTransactionDelegate) {
      await createManyRecords(
        propertyTransactionDelegate,
        data.propertyTransactions
          .filter(
            (item) =>
              importedAccounts.has(String(item.accountId)) &&
              importedPropertyAssets.has(String(item.propertyAssetId)) &&
              (!item.cashAccountId || importedAccounts.has(String(item.cashAccountId))),
          )
          .map((item) => ({
            ...item,
            householdId,
            accountId: String(item.accountId),
            cashAccountId:
              item.cashAccountId && importedAccounts.has(String(item.cashAccountId))
                ? String(item.cashAccountId)
                : null,
            cashEntryId:
              item.cashEntryId && importedTransactions.has(String(item.cashEntryId))
                ? String(item.cashEntryId)
                : null,
            propertyAssetId: String(item.propertyAssetId),
            action: String(item.action ?? "purchase") as never,
            source: item.source == null ? "manual" : String(item.source),
            amount: item.amount == null ? "0" : String(item.amount),
            fee: item.fee == null ? null : String(item.fee),
            tax: item.tax == null ? null : String(item.tax),
            realizedProfit: item.realizedProfit == null ? null : String(item.realizedProfit),
            note: item.note == null ? null : String(item.note),
          })),
        new Set(["settlementDate", "deletedAt"]),
      );
    }

    await createManyRecords(
      tx.fundTransactionCashFlow,
      data.fundTransactionCashFlows
        .filter(
          (item) =>
            importedFundTransactions.has(String(item.fundTransactionId)) &&
            importedTransactions.has(String(item.txRecordId)),
        )
        .map((item) => ({
          ...item,
          accountId:
            item.accountId && importedAccounts.has(String(item.accountId))
              ? String(item.accountId)
              : null,
        })),
      new Set(),
      "fund_transaction_cash_flows",
    );

    await reportProgress({ stage: "importing", percent: 86, label: "导入关联数据", detail: "正在写入交易关联和附件" });

    await createManyRecords(
      tx.entryBusinessLink,
      data.entryBusinessLinks.map((item) => ({
        ...item,
        householdId,
        cashEntryId:
          item.cashEntryId && importedTransactions.has(String(item.cashEntryId))
            ? String(item.cashEntryId)
            : null,
        businessEntryId:
          item.businessEntryId && importedTransactions.has(String(item.businessEntryId))
            ? String(item.businessEntryId)
            : null,
        fundTransactionId:
          item.fundTransactionId && importedFundTransactions.has(String(item.fundTransactionId))
            ? String(item.fundTransactionId)
            : null,
        insuranceTransactionId:
          item.insuranceTransactionId && importedInsuranceTransactions.has(String(item.insuranceTransactionId))
            ? String(item.insuranceTransactionId)
            : null,
        wealthTransactionId:
          item.wealthTransactionId && importedWealthTransactions.has(String(item.wealthTransactionId))
            ? String(item.wealthTransactionId)
            : null,
        depositTransactionId:
          item.depositTransactionId && importedDepositTransactions.has(String(item.depositTransactionId))
            ? String(item.depositTransactionId)
            : null,
        preciousMetalTransactionId:
          item.preciousMetalTransactionId && importedPreciousMetalTransactions.has(String(item.preciousMetalTransactionId))
            ? String(item.preciousMetalTransactionId)
            : null,
        // The `...item` spread above keeps the original value whenever the
        // referenced row is not part of this restore, which violates the
        // foreign key; set these columns explicitly instead.
        bondTransactionId:
          item.bondTransactionId && importedBondTransactions.has(String(item.bondTransactionId))
            ? String(item.bondTransactionId)
            : null,
        stockTransactionId:
          item.stockTransactionId && importedStockTransactions.has(String(item.stockTransactionId))
            ? String(item.stockTransactionId)
            : null,
        propertyTransactionId:
          item.propertyTransactionId && importedPropertyTransactions.has(String(item.propertyTransactionId))
            ? String(item.propertyTransactionId)
            : null,
      })),
      new Set(["deletedAt"]),
      "entry_business_links",
    );

    if (data.attachments.length > 0) {
      await createMappedRecordsInChunks(
        tx.attachment,
        data.attachments,
        (item) =>
          importedTransactions.has(String(item.entryId))
            ? {
            id: String(item.id),
            name: item.name == null ? null : String(item.name),
            mimeType: item.mimeType == null ? null : String(item.mimeType),
            url: item.url == null ? null : String(item.url),
            createdAt: item.createdAt ? new Date(String(item.createdAt)) : new Date(),
            entryId: String(item.entryId),
            updatedAt: item.updatedAt ? new Date(String(item.updatedAt)) : new Date(),
              }
            : null,
        { fastInsert: createChunkedBulkInserter("Attachment", tx.attachment) },
      );
    }

    if (data.entryTags.length > 0) {
      await createMappedRecordsInChunks(
        tx.entryTag,
        data.entryTags,
        (item) =>
          importedTransactions.has(String(item.entryId)) && importedTags.has(String(item.tagId))
            ? {
            entryId: String(item.entryId),
            tagId: String(item.tagId),
              }
            : null,
        { fastInsert: createChunkedBulkInserter("EntryTag", tx.entryTag) },
      );
    }

    if (data.regularInvestPlans.length > 0) {
      await tx.regularInvestPlan.createMany({
        data: data.regularInvestPlans
          .filter((item) => importedAccounts.has(String(item.accountId)))
          .map((item) => ({
            id: String(item.id),
            accountId: String(item.accountId),
            cashAccountId:
              item.cashAccountId && importedAccounts.has(String(item.cashAccountId)) ? String(item.cashAccountId) : null,
            fundCode: String(item.fundCode ?? ""),
            fundName: item.fundName == null ? null : String(item.fundName),
            amount: item.amount == null ? "0" : String(item.amount),
            intervalUnit: String(item.intervalUnit ?? "month") as never,
            intervalValue: Number(item.intervalValue ?? 1),
            nextRunDate: new Date(String(item.nextRunDate)),
            lastRunDate: item.lastRunDate == null ? null : new Date(String(item.lastRunDate)),
            feeRate: item.feeRate == null ? null : String(item.feeRate),
            confirmDays: item.confirmDays == null ? null : Number(item.confirmDays),
            arrivalDays: item.arrivalDays == null ? 2 : Number(item.arrivalDays),
            createdAt: item.createdAt ? new Date(String(item.createdAt)) : new Date(),
            updatedAt: item.updatedAt ? new Date(String(item.updatedAt)) : new Date(),
            accountName: restoredLookupName(String(item.accountId), restoredAccountNameById, item.accountName, "") ?? "",
            cashAccountName: restoredLookupName(
              item.cashAccountId && importedAccounts.has(String(item.cashAccountId)) ? String(item.cashAccountId) : null,
              restoredAccountNameById,
              item.cashAccountName,
            ),
            endDate: item.endDate == null ? null : new Date(String(item.endDate)),
            executedRuns: Number(item.executedRuns ?? 0),
            fundProductType: item.fundProductType == null ? null : (String(item.fundProductType) as never),
            taskType: item.taskType == null ? null : String(item.taskType),
            planName: item.planName == null ? null : String(item.planName),
            targetName: item.targetName == null ? null : String(item.targetName),
            insuranceProductName: item.insuranceProductName == null ? null : String(item.insuranceProductName),
            memo: item.memo == null ? null : String(item.memo),
            startDate: new Date(String(item.startDate)),
            status: String(item.status ?? "active") as never,
            totalRuns: item.totalRuns == null ? null : Number(item.totalRuns),
            executionDay: item.executionDay == null ? null : Number(item.executionDay),
            secondaryExecutionDay: item.secondaryExecutionDay == null ? null : Number(item.secondaryExecutionDay),
            skipPendingPreceding: item.skipPendingPreceding == null ? true : Boolean(item.skipPendingPreceding),
            householdId,
          })),
      });
    }

    await createManyRecords(
      tx.loanRateAdjustment,
      data.loanRateAdjustments
        .filter((item) => importedAccounts.has(String(item.accountId)))
        .map((item) => ({
          ...item,
          householdId,
          regularInvestPlanId:
            item.regularInvestPlanId && data.regularInvestPlans.some((plan) => String(plan.id) === String(item.regularInvestPlanId))
              ? String(item.regularInvestPlanId)
              : null,
        })),
    );

    await createManyRecords(
      tx.settlementAgreement,
      data.settlementAgreements
        .filter((item) => importedTransactions.has(String(item.entryId)))
        .map((item) => ({
          ...item,
          householdId,
        })),
    );

    // Batches must land before reimbursements, because reimbursements.batchId
    // points at them.
    await createManyRecords(
      tx.reimbursementBatch,
      data.reimbursementBatches.map((item) => ({
        ...item,
        householdId,
      })),
      new Set(["startDate", "endDate"]),
    );

    await createManyRecords(
      tx.reimbursement,
      data.reimbursements.map((item) => ({
        ...item,
        householdId,
        // Both real foreign keys are gated on the rows that actually made it into
        // this restore, so a partial backup cannot violate
        // reimbursements_batchId_fkey or reimbursements_paymentTxRecordId_fkey.
        batchId:
          item.batchId && importedReimbursementBatches.has(String(item.batchId))
            ? String(item.batchId)
            : null,
        paymentTxRecordId:
          item.paymentTxRecordId && importedTransactions.has(String(item.paymentTxRecordId))
            ? String(item.paymentTxRecordId)
            : null,
      })),
      new Set(["approvalDate", "travelStartDate", "travelEndDate", "reimbursedDate", "deletedAt"]),
    );

    await createManyRecords(
      tx.reimbursementItem,
      data.reimbursementItems
        .filter((item) => importedReimbursements.has(String(item.reimbursementId)))
        .map((item) => ({
          ...item,
          // txRecordId is optional here, so a link that did not survive the
          // restore must clear the column instead of dropping the expense line.
          txRecordId:
            item.txRecordId && importedTransactions.has(String(item.txRecordId))
              ? String(item.txRecordId)
              : null,
        })),
    );

    await createManyRecords(
      tx.reimbursementTransaction,
      data.reimbursementTransactions
        .filter(
          (item) =>
            importedReimbursements.has(String(item.reimbursementId)) &&
            importedTransactions.has(String(item.txRecordId)),
        )
        .map((item) => ({ ...item })),
    );

    await createManyRecords(
      tx.reimbursementSettlement,
      data.reimbursementSettlements
        .filter((item) => importedReimbursements.has(String(item.reimbursementId)))
        .map((item) => ({ ...item })),
    );

    await createManyRecords(
      tx.reimbursementSettlementTransaction,
      data.reimbursementSettlementTransactions
        .filter(
          (item) =>
            importedReimbursementSettlements.has(String(item.settlementId)) &&
            importedTransactions.has(String(item.txRecordId)),
        )
        .map((item) => ({ ...item })),
    );

    if (data.emailAccounts.length > 0) {
      await tx.emailAccount.createMany({
        data: data.emailAccounts.map((item) => ({
          id: String(item.id),
          householdId,
          label: String(item.label ?? ""),
          username: String(item.username ?? ""),
          imapHost: String(item.imapHost ?? ""),
          imapPort: Number(item.imapPort ?? 993),
          imapSecure: item.imapSecure == null ? true : Boolean(item.imapSecure),
          outboundType: String(item.outboundType ?? "smtp"),
          smtpHost: item.smtpHost == null ? null : String(item.smtpHost),
          smtpPort: item.smtpPort == null ? null : Number(item.smtpPort),
          smtpSecure: item.smtpSecure == null ? null : Boolean(item.smtpSecure),
          smtpFrom: item.smtpFrom == null ? null : String(item.smtpFrom),
          resendApiKey: item.resendApiKey == null ? null : String(item.resendApiKey),
          resendFrom: item.resendFrom == null ? null : String(item.resendFrom),
          password: String(item.password ?? ""),
          mailbox: item.mailbox == null ? "INBOX" : String(item.mailbox),
          createdAt: item.createdAt ? new Date(String(item.createdAt)) : new Date(),
          updatedAt: item.updatedAt ? new Date(String(item.updatedAt)) : new Date(),
        })),
      });
    }

    const importedEmailAccounts = new Set(data.emailAccounts.map((item) => String(item.id)));
    if (data.statementMailAutoImports.length > 0) {
      await tx.statementMailAutoImport.createMany({
        data: data.statementMailAutoImports
          // 邮箱账户按原 id 重建；引用不到的直接丢弃，避免外键失败。
          .filter((item) => importedEmailAccounts.has(String(item.emailAccountId)))
          .map((item) => ({
            id: String(item.id),
            householdId,
            emailAccountId: String(item.emailAccountId),
            accountId: item.accountId && importedAccounts.has(String(item.accountId)) ? String(item.accountId) : null,
            accountName: item.accountName == null ? null : String(item.accountName),
            fromIncludes: item.fromIncludes == null ? null : String(item.fromIncludes),
            subjectIncludes: item.subjectIncludes == null ? null : String(item.subjectIncludes),
            dayOfMonth: Number(item.dayOfMonth ?? 1),
            hourOfDay: Number(item.hourOfDay ?? 9),
            enabled: item.enabled == null ? true : Boolean(item.enabled),
            lastRunAt: item.lastRunAt ? new Date(String(item.lastRunAt)) : null,
            lastError: item.lastError == null ? null : String(item.lastError),
            nextRunAt: item.nextRunAt ? new Date(String(item.nextRunAt)) : new Date(),
            createdAt: item.createdAt ? new Date(String(item.createdAt)) : new Date(),
            updatedAt: item.updatedAt ? new Date(String(item.updatedAt)) : new Date(),
          })),
      });
    }

    const hasAdmin = await tx.user.count({ where: { householdId, role: "admin" } });
    if (!hasAdmin && options.fallbackAdmin) {
      await tx.user.create({
        data: {
          name: options.fallbackAdmin.name,
          role: options.fallbackAdmin.role || "admin",
          isSystem: options.fallbackAdmin.isSystem,
          email: options.fallbackAdmin.email ?? null,
          passwordHash: options.fallbackAdmin.passwordHash ?? null,
          householdId,
        },
      });
    }
  }, { maxWait: 30_000, timeout: RESTORE_TRANSACTION_TIMEOUT_MS });

  await reportProgress({ stage: "finalizing", percent: 96, label: "收尾处理", detail: "正在刷新恢复后的加密缓存" });
  const { clearMasterKeyCache } = await import("@/lib/auth/encrypt");
  clearMasterKeyCache();
  await reportProgress({ stage: "done", percent: 100, label: "恢复完成", detail: "备份数据已写入当前账簿" });

  return {
    householdName: payload.scope.householdName,
    counts: {
      users: data.users.length,
      accounts: data.accounts.length,
      transactions: data.transactions.length,
      statementRecognitionRules: data.statementRecognitionRules.length + data.statementCategoryRules.length,
      categories: importedCategories.size,
      tags: data.tags.length,
      institutions: data.institutions.length,
      emailAccounts: data.emailAccounts.length,
      regularInvestPlans: data.regularInvestPlans.length,
    },
  };
}

/**
 * 恢复入口。
 *
 * 单账簿包（没有 `households` 字段）就是一组，行为和以前完全一致；
 * 多账簿系统包则逐组恢复：第一组（`data`）并入当前账簿，其余各按包内原 id 落库。
 *
 * 为什么其余账簿保留原 id 而不是重新分配：系统备份是「整机搬迁」语义，
 * 账簿 id 已经写进了附件路径、用户、跨账簿引用里，换 id 等于让它们全部失联；
 * 目标设备上有同 id 就覆盖，没有就新建（写入阶段的 `household.upsert`）。
 */
export async function restoreHouseholdBackup(
  rawPayload: unknown,
  options: {
    householdId: string;
    fallbackAdmin?: {
      name: string;
      role: string;
      isSystem: boolean;
      email?: string | null;
      passwordHash?: string | null;
    } | null;
    onProgress?: (progress: RestoreHouseholdBackupProgress) => void | Promise<void>;
  },
) {
  const primary = parseBackupPayload(rawPayload);
  // 逐组跑 `parseBackupPayload`（它做完整校验），所以这里只负责搬运，类型跟随解析结果。
  type RestoreGroup = {
    scope: typeof primary.scope;
    counts: typeof primary.counts;
    data: typeof primary.data;
    primary: boolean;
  };
  const groups: RestoreGroup[] = [
    { scope: primary.scope, counts: primary.counts, data: primary.data, primary: true },
  ];

  const rawHouseholds = (rawPayload as { households?: unknown } | null)?.households;
  if (rawHouseholds != null) {
    if (!Array.isArray(rawHouseholds)) restoreError("data.households 不是数组");
    rawHouseholds.forEach((item, index) => {
      if (!item || typeof item !== "object") restoreError(`data.households[${index}] 不是对象`);
      const group = item as { scope?: Record<string, unknown>; counts?: unknown; data?: unknown };
      const groupHouseholdId = String(group.scope?.householdId ?? "");
      if (!groupHouseholdId) restoreError(`data.households[${index}] 缺少账簿 ID`);
      groups.push({
        scope: {
          householdId: groupHouseholdId,
          householdName: String(group.scope?.householdName ?? `账簿 ${index + 2}`),
          backupScope: primary.scope.backupScope,
        },
        counts: (group.counts ?? {}) as RestoreGroup["counts"],
        data: (group.data ?? {}) as RestoreGroup["data"],
        primary: false,
      });
    });
  }

  // 同一个 id 在包里出现两次时只恢复一次，否则后一组会先把前一组写好的数据删掉。
  const seen = new Set<string>();
  const queue = groups.filter((group) => {
    if (seen.has(group.scope.householdId)) return false;
    seen.add(group.scope.householdId);
    return true;
  });

  let totalTransactions = 0;
  let primaryName = primary.scope.householdName;
  for (const [index, group] of queue.entries()) {
    const targetHouseholdId = group.primary ? options.householdId : group.scope.householdId;
    const summary = await restoreSingleHouseholdBackup(
      { ...primary, scope: group.scope, counts: group.counts, data: group.data },
      {
        ...options,
        householdId: targetHouseholdId,
        skipGlobalReset: !group.primary,
        // 每组内部进度都是 45→100，直接透传会让进度条恢复一本归零一次；
        // 按组数切成均等的窗口，界面看到的是一条只往前的进度。
        onProgress: options.onProgress
          ? async (progress) => {
              const local = Math.max(0, Math.min(100, progress.percent)) / 100;
              const percent = Math.min(100, Math.round(((index + local) / queue.length) * 100));
              const label =
                queue.length > 1 && !group.primary
                  ? `恢复账簿 ${index + 1}/${queue.length}：${progress.label}`
                  : progress.label;
              await options.onProgress?.({ ...progress, percent, label });
            }
          : undefined,
      },
    );
    totalTransactions += summary.counts.transactions;
    if (group.primary) primaryName = summary.householdName;
  }

  return {
    householdName: queue.length > 1 ? `${primaryName} 等 ${queue.length} 本账簿` : primaryName,
    counts: { transactions: totalTransactions },
  };
}
