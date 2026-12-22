import { NextResponse } from "next/server";
import { z } from "zod";
import { TransactionType, AccountKind } from "@prisma/client";
import { createHash } from "node:crypto";
import { prisma } from "@/lib/db/prisma";
import { addDaysUtc, parseDateTimeInputToUtc, parseFlexibleDateToYmd, resolvePostedAtUtc, toStatementMonth, businessTodayUtcStart } from "@/lib/date-utils";
import { getCurrentUser } from "@/lib/server/auth";
import { getHouseholdScope } from "@/lib/server/household-scope";
import { getHouseholdTimeZone } from "@/lib/server/household-preferences";
import { normalizeDefaultCategoryHierarchyForHousehold, resolveCategorySnapshot, type CategorySnapshot, type DefaultCategoryType } from "@/lib/default-categories";
import { normalizeCurrency, resolveSameCurrencyTransfer } from "@/lib/currency";
import {
  expandImportBankName,
  inferImportOwnerKeysFromText,
  isImportPaymentTailSourceHint,
  normalizeImportAccountMatchKey,
  parseImportAccountId,
  parseImportOwnedMoneyAccountCandidate,
  ownerNamesFromAccountGroup,
  resolveImportAccountFromList,
} from "@/lib/account-import-match";
import { INCOME_EXPENSE_INSTITUTION_TYPES } from "@/lib/institution-rules";
import { assertInstitutionDisplayNamesUnique } from "@/lib/server/institution-name-unique";
import { assertAccountIdentityUnique } from "@/lib/server/account-identity-unique";
import { defaultAllowForeignCurrency } from "@/lib/account-kind-utils";
import { resolveSettlementAccountByCounterpartyName, resolveSettlementAccountByLoosePersonName } from "@/lib/server/import-settlement-account";
import { importCounterKindFromCategory, type ImportCounterAccountKind } from "@/lib/account-import-match";
import { BALANCE_RECONCILE_SOURCE, encodeBalanceReconcileTarget } from "@/lib/balance-reconcile";
import { markAccountBalancesDirty, recalcAndSaveAccountBalance } from "@/lib/server/account-balance";
import { getCreditBillAccountIds } from "@/lib/server/credit-card-institution-settings";
import { invalidateCreditCardCycleCacheForAccountIds } from "@/lib/server/credit-card-cycle-cache";
import { prepareCreatedEntryUndo, saveEntryUndo } from "@/lib/server/entry-undo";
import { refreshCreditCardCycleCachesForAccountIds } from "@/lib/server/credit-bill-page-data";
import { revalidateAfterTxChange } from "@/lib/server/revalidate";
import {
  CREDIT_CARD_STATEMENT_IMPORT_CYCLE_LOCK_SOURCE,
  creditCardBillingDayFromCycleEndDate,
  mergeCreditCardCycleLockSources,
} from "@/lib/credit/billing";
import {
  ensureInitialCreditCardBillingDayRules,
  loadCreditCardBillingRuleState,
  normalizeCreditCardBillingDay,
  recordCreditCardBillingDayChange,
  seedCreditCardRepaymentIntoRules,
  syncCreditCardBillingDaysFromRules,
} from "@/lib/server/credit-card-billing-day-rules";
import {
  ensureInitialCreditCardCreditLimitRule,
  recordCreditCardCreditLimitChange,
  syncCreditCardCreditLimitsFromRules,
} from "@/lib/server/credit-card-credit-limit-rules";
import { upsertStatementCategoryRuleFromTx } from "@/lib/statement/category-rules";
import { upsertStatementInstitutionRuleFromUserEdit } from "@/lib/statement/recognition-rules";
import { ENTRY_ORIGIN_EMAIL_IMPORT, ENTRY_ORIGIN_EXCEL_IMPORT } from "@/lib/transaction-semantics";
import { getHouseholdBaseCurrency } from "@/lib/server/fx-rates";
import { parseTagNamesInput } from "@/lib/server/entry-tags";
import { readableTagWhere } from "@/lib/server/tag-scope";

export const runtime = "nodejs";

type Db = typeof prisma;

function corsHeaders() {
  return {
    "Access-Control-Allow-Methods": "POST,OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Api-Key",
  } as const;
}

function getProvidedApiKey(req: Request) {
  const auth = req.headers.get("authorization");
  if (auth && auth.toLowerCase().startsWith("bearer ")) return auth.slice(7).trim();
  const key = req.headers.get("x-api-key");
  return key?.trim() || null;
}

function requireApiKey(req: Request) {
  const required = (process.env.STATEMENT_API_KEY ?? "").trim();
  if (!required) return { ok: true as const };
  const provided = getProvidedApiKey(req);
  if (!provided || provided !== required) return { ok: false as const };
  return { ok: true as const };
}

const ParsedItemSchema = z.object({
  rawText: z.string(),
  type: z.enum(["expense", "income", "transfer", "investment"]),
  date: z.string().optional(),
  amount: z.number().finite().min(0),
  outflow: z.number().finite().min(0).optional(),
  inflow: z.number().finite().min(0).optional(),
  account: z.string().optional(),
  fromAccount: z.string().optional(),
  toAccount: z.string().optional(),
  category: z.string().optional(),
  categoryUserEdited: z.boolean().optional(),
  institutionUserEdited: z.boolean().optional(),
  remark: z.string().optional(),
  tags: z.string().optional(),
  counterparty: z.string().optional(),
  institution: z.string().optional(),
  postedDate: z.string().optional(),
  currency: z.string().optional(),
  originalCurrency: z.string().optional(),
  originalAmount: z.number().finite().optional(),
  transferDirection: z.enum(["in", "out"]).optional(),
  // 原始账户文本：account-id: 是预览里选中的账户 id，服务端要用原文复核归属。
  importSourceAccount: z.string().optional(),
  importSourceFromAccount: z.string().optional(),
  importSourceToAccount: z.string().optional(),
  importSourceStatementAccount: z.string().optional(),
  _meta: z.object({
    institutionName: z.string().optional(),
    ownerName: z.string().optional(),
    cardNumberMasked: z.string().optional(),
    statementCurrency: z.string().optional(),
    minimumPayment: z.number().finite().optional(),
    creditLimit: z.number().optional(),
    billingDay: z.number().int().min(1).max(31).optional(),
    repaymentDay: z.number().int().min(1).max(31).optional(),
    statementAmount: z.number().finite().optional(),
    /** 按币种拆分的账单摘要（人民币 / 外币各一份），用于分别写 BillOverride。 */
    statementSummaries: z.array(z.object({
      currency: z.string(),
      statementAmount: z.number().finite(),
      previousBalance: z.number().finite().optional(),
      paidAmount: z.number().finite().optional(),
      newCharges: z.number().finite().optional(),
      adjustments: z.number().finite().optional(),
      interest: z.number().finite().optional(),
    })).optional(),
    statementOutflowTotal: z.number().finite().optional(),
    statementInflowTotal: z.number().finite().optional(),
    statementPeriodStart: z.string().optional(),
    statementPeriodEnd: z.string().optional(),
    statementDueDate: z.string().optional(),
    /** 卡别：主卡/附属卡，解析器给出的权威判定。 */
    cardRole: z.enum(["primary", "supplementary"]).optional(),
    /** 附属卡所属主卡的卡号后四位。 */
    primaryCardMasked: z.string().optional(),
  }).optional(),
});

type ParsedItem = z.infer<typeof ParsedItemSchema>;
type ParsedItemMeta = NonNullable<ParsedItem["_meta"]>;
type ImportOptions = {
  autoCreateAccounts: boolean;
  createLiabilityAccounts?: boolean;
  forceCreateOwnedMoneyAccounts?: boolean;
  importBatchId?: string | null;
  createdAccounts?: Array<{ id: string; name: string; kind: string; institutionName?: string | null }>;
  accountGroups?: Array<{
    id: string;
    name: string;
    Institution?: { name: string | null; shortName: string | null } | null;
  }>;
  /**
   * Per-request lookup cache for bulk imports. The per-item loop repeats the
   * same account/category/institution lookups thousands of times; without the
   * cache each item costs 6-10 sequential DB round trips (~140ms/row, ~7min
   * for 3000 rows). Only successful resolutions are cached; accounts and
   * institutions created during the import are appended to the cached lists
   * so later items still see them.
   */
  lookupCache?: StatementImportLookupCache;
};

type ImportAccountListRow = {
  id: string;
  name: string;
  kind: string;
  numberMasked: string | null;
  Institution: { name: string; shortName: string | null } | null;
  AccountAlias: Array<{ alias: string }>;
  /** 所有人（分组 + 配对家庭成员）：简称与正名一样参与匹配。 */
  AccountGroup?: {
    name: string | null;
    Institution?: { name: string | null; shortName: string | null } | null;
  } | null;
  /** 结算/贷款账户挂的往来对象：泛名「往来款」账户靠它区分是哪个人的。 */
  Counterparty: { name: string; shortName: string | null } | null;
};

type StatementImportLookupCache = {
  institutionList: Array<{ id: string; name: string; shortName: string | null; type: string | null }> | null;
  importAccountList: ImportAccountListRow[] | null;
  resolvedAccountIdByName: Map<string, string>;
  accountBaseMetaById: Map<string, { name: string; kind: string; billingDay: number | null; currency: string | null } | null>;
  categorySnapshotByKey: Map<string, CategorySnapshot | null>;
  billAccountByCandidateKey: Map<string, Awaited<ReturnType<typeof loadStatementBillCandidateAccounts>>[number] | null>;
  billAccountIdsByAccountId: Map<string, string[]>;
};

function createStatementImportLookupCache(): StatementImportLookupCache {
  return {
    institutionList: null,
    importAccountList: null,
    resolvedAccountIdByName: new Map(),
    accountBaseMetaById: new Map(),
    categorySnapshotByKey: new Map(),
    billAccountByCandidateKey: new Map(),
    billAccountIdsByAccountId: new Map(),
  };
}

const MailSourceSchema = z.object({
  emailAccountId: z.string().min(1),
  uid: z.number().int().min(1),
  hash: z.string().min(16).max(128).optional(),
  subject: z.string().optional(),
  from: z.string().optional(),
  date: z.string().optional(),
});

type MailSource = z.infer<typeof MailSourceSchema>;

function buildMailImportNote(mailSource: Pick<MailSource, "emailAccountId" | "uid">) {
  return `email:${mailSource.emailAccountId}:${mailSource.uid}`;
}

function normalizeHash(value?: string | null) {
  const hash = String(value ?? "").trim().toLowerCase();
  return /^[a-f0-9]{32,128}$/.test(hash) ? hash : "";
}

function normalizeFingerprintPart(value: unknown) {
  return String(value ?? "").trim().replace(/\s+/g, " ").toLowerCase();
}

function buildStatementFingerprint(items: ParsedItem[], defaultAccountName?: string) {
  const firstMeta = items.find((item) => item._meta)?._meta;
  const cardNumberMasked =
    normalizeFingerprintPart(firstMeta?.cardNumberMasked) ||
    normalizeFingerprintPart(items.map((item) => [item.account, item.fromAccount, item.toAccount].join(" ")).join(" ").match(/(\d{4})(?!.*\d)/)?.[1]) ||
    normalizeFingerprintPart(defaultAccountName?.match(/(\d{4})(?!.*\d)/)?.[1]);
  const datedItems = items
    .map((item) => normalizeFingerprintPart(item.date).slice(0, 10))
    .filter((value) => /^\d{4}-\d{2}-\d{2}$/.test(value))
    .sort((a, b) => a.localeCompare(b));
  const metaStatementPeriod = firstMeta?.statementPeriodStart || firstMeta?.statementPeriodEnd
    ? `${normalizeFingerprintPart(firstMeta.statementPeriodStart)}~${normalizeFingerprintPart(firstMeta.statementPeriodEnd)}`
    : "";
  const statementPeriod = metaStatementPeriod || (datedItems.length > 0
    ? `${datedItems[0]}~${datedItems[datedItems.length - 1]}`
    : normalizeFingerprintPart(items.find((item) => item.postedDate)?.postedDate).slice(0, 7));
  const payload = {
    version: 2,
    institutionName: normalizeFingerprintPart(
      firstMeta?.institutionName ||
      items.find((item) => item._meta?.institutionName)?._meta?.institutionName ||
      items.find((item) => item.institution)?.institution,
    ),
    cardNumberMasked,
    statementPeriod,
  };
  return createHash("sha256").update(JSON.stringify(payload), "utf8").digest("hex");
}

function parseDate(date?: string) {
  const raw = String(date ?? "").trim();
  if (!raw) return new Date();
  const parsed = parseDateTimeInputToUtc(raw);
  if (parsed) return parsed;
  // Lenient fallback for day-first ("26-02-2026") and other shapes that the
  // year-first parser misses; avoids silently mapping invalid dates to
  // "today".
  const ymd = parseFlexibleDateToYmd(raw);
  if (ymd) {
    const [ry, rm, rd] = ymd.split("-").map(Number);
    return new Date(Date.UTC(ry, rm - 1, rd));
  }
  return new Date();
}

function normalizeDateOnlyText(value?: string | null) {
  const raw = value == null ? "" : String(value).trim();
  const rawOnly = raw.replace(/\s+.*$/, "");
  const match = rawOnly.match(/^(\d{4})[-\/.年](\d{1,2})[-\/.月](\d{1,2})(?:日)?/);
  if (match) return `${match[1]}-${match[2].padStart(2, "0")}-${match[3].padStart(2, "0")}`;
  return parseFlexibleDateToYmd(rawOnly) ?? "";
}

function parseDateOnlyUtc(value?: string | null) {
  const normalized = normalizeDateOnlyText(value);
  const match = normalized.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
  return date;
}

function billingDayFromStatementMeta(meta?: ParsedItemMeta | null) {
  const direct = normalizeCreditCardBillingDay(meta?.billingDay);
  const periodEnd = parseDateOnlyUtc(meta?.statementPeriodEnd);
  const periodEndBillingDay = periodEnd ? creditCardBillingDayFromCycleEndDate(periodEnd) : null;
  if (periodEnd && periodEndBillingDay === 31 && direct === periodEnd.getUTCDate()) {
    return periodEndBillingDay;
  }
  return direct ?? periodEndBillingDay;
}

function billingDayEffectiveDateFromStatementMeta(meta?: ParsedItemMeta | null) {
  return parseDateOnlyUtc(meta?.statementPeriodStart) ?? parseDateOnlyUtc(meta?.statementPeriodEnd);
}

function formatDateUtc(date?: Date | null) {
  if (!date) return null;
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}-${String(date.getUTCDate()).padStart(2, "0")}`;
}

async function statementMonthForAccountId(tx: Db, accountId: string | null, date: Date, cache?: StatementImportLookupCache) {
  if (!accountId) return null;
  const meta = await getAccountBaseMetaCached(tx, accountId, cache);
  if (!meta) return null;
  if (meta.kind !== AccountKind.bank_credit && meta.kind !== AccountKind.loan) return null;
  if (meta.billingDay == null) return null;
  return toStatementMonth(date, meta.billingDay);
}

async function getAccountBaseMetaCached(tx: Db, accountId: string | null, cache?: StatementImportLookupCache) {
  if (!accountId) return null;
  if (cache) {
    const cached = cache.accountBaseMetaById.get(accountId);
    if (cached !== undefined) return cached;
  }
  const account = await tx.account.findUnique({
    where: { id: accountId },
    select: { name: true, kind: true, billingDay: true, currency: true },
  });
  const meta = account
    ? { name: account.name, kind: account.kind, billingDay: account.billingDay, currency: account.currency }
    : null;
  if (cache) cache.accountBaseMetaById.set(accountId, meta);
  return meta;
}

type StatementBillLock = {
  storageAccountId: string;
  billAccountIds: string[];
  statementMonth: string;
  /** 账单币种：CNY 走 CreditCardCycle + BillOverride；外币只写 BillOverride。 */
  currency: string;
  amount?: number;
  previousBalance?: number;
  paidAmount?: number;
  newCharges?: number;
  adjustments?: number;
  interest?: number;
  periodStart?: Date | null;
  periodEnd?: Date | null;
  dueDate?: Date | null;
};

async function loadStatementBillCandidateAccounts(tx: Db, householdId: string, candidateIds: string[]) {
  return tx.account.findMany({
    where: {
      id: { in: candidateIds },
      householdId,
      kind: AccountKind.bank_credit,
      billingDay: { not: null },
    },
    select: {
      id: true,
      householdId: true,
      institutionId: true,
      kind: true,
      billingDay: true,
      creditBillMode: true,
      cardRole: true,
      primaryCardId: true,
    },
  });
}

async function statementBillLockForImportedRecord(tx: Db, householdId: string, item: ParsedItem, record: { accountId: string | null; toAccountId: string | null }, cache?: StatementImportLookupCache): Promise<StatementBillLock[]> {
  const periodStart = parseDateOnlyUtc(item._meta?.statementPeriodStart);
  const periodEnd = parseDateOnlyUtc(item._meta?.statementPeriodEnd);
  const dueDate = parseDateOnlyUtc(item._meta?.statementDueDate);
  const summaries: Array<{
    currency: string;
    statementAmount?: number;
    previousBalance?: number;
    paidAmount?: number;
    newCharges?: number;
    adjustments?: number;
    interest?: number;
  }> = (item._meta?.statementSummaries ?? [])
    .filter((summary) => summary && Number.isFinite(summary.statementAmount))
    .map((summary) => ({
      currency: normalizeCurrency(summary.currency || "CNY"),
      statementAmount: summary.statementAmount,
      previousBalance: Number.isFinite(summary.previousBalance) ? summary.previousBalance : undefined,
      paidAmount: Number.isFinite(summary.paidAmount) ? summary.paidAmount : undefined,
      newCharges: Number.isFinite(summary.newCharges) ? summary.newCharges : undefined,
      adjustments: Number.isFinite(summary.adjustments) ? summary.adjustments : undefined,
      interest: Number.isFinite(summary.interest) ? summary.interest : undefined,
    }));
  if (summaries.length === 0 && Number.isFinite(item._meta?.statementAmount)) {
    summaries.push({ currency: "CNY", statementAmount: item._meta?.statementAmount });
  }
  if (summaries.length === 0 && !periodStart && !periodEnd && !dueDate) return [];
  const candidateIds = [record.toAccountId, record.accountId].filter((id): id is string => Boolean(id));
  if (candidateIds.length === 0) return [];
  const candidateKey = candidateIds.join("|");
  let account: Awaited<ReturnType<typeof loadStatementBillCandidateAccounts>>[number] | null = null;
  if (cache) {
    const cached = cache.billAccountByCandidateKey.get(candidateKey);
    if (cached !== undefined) {
      account = cached;
    } else {
      const accounts = await loadStatementBillCandidateAccounts(tx, householdId, candidateIds);
      const accountById = new Map(accounts.map((row) => [row.id, row]));
      account = candidateIds.map((id) => accountById.get(id)).find(Boolean) ?? null;
      cache.billAccountByCandidateKey.set(candidateKey, account);
    }
  } else {
    const accounts = await loadStatementBillCandidateAccounts(tx, householdId, candidateIds);
    const accountById = new Map(accounts.map((row) => [row.id, row]));
    account = candidateIds.map((id) => accountById.get(id)).find(Boolean) ?? null;
  }
  if (!account?.billingDay) return [];

  let billAccountIds: string[] | undefined = cache?.billAccountIdsByAccountId.get(account.id);
  if (!billAccountIds) {
    billAccountIds = await getCreditBillAccountIds(tx, account);
    cache?.billAccountIdsByAccountId.set(account.id, billAccountIds);
  }
  // 账单月份以对账单周期结束日所在月为准（信用卡账期命名即「账单结束日所在月」）。
  // 不能套用当前的 account.billingDay：历史账单日的变更（如 6147 的 2018 年账单
  // 结束于 11 日/27 日，而账户现在的账单日是 8 日）会把月份推到下一期。
  const statementMonth = periodEnd
    ? `${periodEnd.getUTCFullYear()}-${String(periodEnd.getUTCMonth() + 1).padStart(2, "0")}`
    : toStatementMonth(postedDateForStatement(item, parseDate(item.date)), account.billingDay);
  const storageAccountId = billAccountIds[0] ?? account.id;
  const base = { storageAccountId, billAccountIds, statementMonth, periodStart, periodEnd, dueDate };
  if (summaries.length === 0) {
    return [{ ...base, currency: "CNY" }];
  }
  return summaries.map((summary) => ({
    ...base,
    currency: summary.currency,
    amount: summary.statementAmount,
    previousBalance: summary.previousBalance,
    paidAmount: summary.paidAmount,
    newCharges: summary.newCharges,
    adjustments: summary.adjustments,
    interest: summary.interest,
  }));
}

async function lockImportedStatementBills(tx: Db, locks: StatementBillLock[]) {
  const latestByKey = new Map<string, StatementBillLock>();
  for (const lock of locks) {
    const key = `${lock.storageAccountId}:${lock.statementMonth}:${lock.currency}`;
    const existing = latestByKey.get(key);
    latestByKey.set(key, {
      ...existing,
      ...lock,
      billAccountIds: Array.from(new Set([...(existing?.billAccountIds ?? []), ...lock.billAccountIds])),
      amount: lock.amount ?? existing?.amount,
      previousBalance: lock.previousBalance ?? existing?.previousBalance,
      paidAmount: lock.paidAmount ?? existing?.paidAmount,
      newCharges: lock.newCharges ?? existing?.newCharges,
      adjustments: lock.adjustments ?? existing?.adjustments,
      interest: lock.interest ?? existing?.interest,
      periodStart: lock.periodStart ?? existing?.periodStart,
      periodEnd: lock.periodEnd ?? existing?.periodEnd,
      dueDate: lock.dueDate ?? existing?.dueDate,
    });
  }
  const uniqueLocks = Array.from(latestByKey.values());
  for (const lock of uniqueLocks) {
    // 账单周期（CreditCardCycle）只承载人民币账单，外币账单不建周期。
    if (lock.currency === "CNY" && lock.periodStart && lock.periodEnd) {
      const existingCycle = await tx.creditCardCycle.findUnique({
        where: {
          accountId_statementMonth: {
            accountId: lock.storageAccountId,
            statementMonth: lock.statementMonth,
          },
        },
        select: { lockSource: true, dueDate: true },
      });
      const now = new Date();
      const isCurrentCycle = now >= lock.periodStart && now < addDaysUtc(lock.periodEnd, 1);
      const lockSource = mergeCreditCardCycleLockSources(
        existingCycle?.lockSource,
        CREDIT_CARD_STATEMENT_IMPORT_CYCLE_LOCK_SOURCE,
      );
      await tx.creditCardCycle.upsert({
        where: {
          accountId_statementMonth: {
            accountId: lock.storageAccountId,
            statementMonth: lock.statementMonth,
          },
        },
        create: {
          accountId: lock.storageAccountId,
          statementMonth: lock.statementMonth,
          periodStart: lock.periodStart,
          periodEnd: lock.periodEnd,
          dueDate: lock.dueDate ?? null,
          expenseAbs: "0",
          income: "0",
          paid: "0",
          rawBill: "0",
          effectiveBill: "0",
          cumulativeRemain: "0",
          cumulativeOverpaid: "0",
          isCurrentCycle,
          isLocked: true,
          lockSource,
        },
        update: {
          periodStart: lock.periodStart,
          periodEnd: lock.periodEnd,
          dueDate: lock.dueDate ?? existingCycle?.dueDate ?? null,
          isCurrentCycle,
          isLocked: true,
          lockSource,
        },
      });
    }

    if (lock.amount !== undefined && Number.isFinite(lock.amount)) {
      const summaryFields = {
        ...(lock.previousBalance !== undefined ? { previousBalance: String(lock.previousBalance) } : {}),
        ...(lock.paidAmount !== undefined ? { paidAmount: String(lock.paidAmount) } : {}),
        ...(lock.newCharges !== undefined ? { newCharges: String(lock.newCharges) } : {}),
        ...(lock.adjustments !== undefined ? { adjustments: String(lock.adjustments) } : {}),
        ...(lock.interest !== undefined ? { interest: String(lock.interest) } : {}),
      };
      await tx.billOverride.upsert({
        where: {
          accountId_statementMonth_currency: {
            accountId: lock.storageAccountId,
            statementMonth: lock.statementMonth,
            currency: lock.currency,
          },
        },
        create: {
          accountId: lock.storageAccountId,
          statementMonth: lock.statementMonth,
          currency: lock.currency,
          amount: String(lock.amount),
          ...summaryFields,
          note: "statement_import",
        },
        update: {
          amount: String(lock.amount),
          ...summaryFields,
          note: "statement_import",
        },
      });
    }
  }
  await invalidateCreditCardCycleCacheForAccountIds(uniqueLocks.flatMap((lock) => lock.billAccountIds));
  return uniqueLocks;
}

async function accountCurrencyMeta(tx: Db, accountId: string | null, cache?: StatementImportLookupCache) {
  if (!accountId) return null;
  const meta = await getAccountBaseMetaCached(tx, accountId, cache);
  return meta ? { name: meta.name, currency: meta.currency } : null;
}

function postedDateForStatement(item: ParsedItem, fallbackDate: Date) {
  const postedDateText = normalizeDateOnlyText(item.postedDate);
  const postedDate = postedDateText ? parseDate(postedDateText) : null;
  if (!postedDate || Number.isNaN(postedDate.getTime())) return fallbackDate;
  // A statement posting date is date-only; keep the trade clock so both dates
  // still participate in same-day ordering.
  return resolvePostedAtUtc(fallbackDate, postedDate);
}

function normalizeAccountCell(value?: string) {
  const v = (value ?? "").trim();
  if (!v) return "";
  if (v === "无" || v === "-" || v.toLowerCase() === "none") return "";
  if (v === "未识别账户") return "";
  return v;
}

function pickAccountName(value?: string, defaultAccountName?: string) {
  const normalized = normalizeAccountCell(value);
  if (normalized) return normalized;
  const fallback = normalizeAccountCell(defaultAccountName);
  return fallback;
}

async function resolveAccountId(tx: Db, householdId: string, accountName?: string) {
  if (!accountName) return null;
  const found = await tx.account.findFirst({ where: { householdId, name: accountName } });
  return found?.id ?? null;
}

function stripOwnerPrefix(value: string) {
  const match = value.trim().match(/^(.+?)的(.+)$/);
  return match?.[2]?.trim() || value.trim();
}

function creditAccountNameCore(meta?: ParsedItemMeta) {
  const bank = String(meta?.institutionName ?? "").trim();
  if (!bank) return "";
  const last4 = String(meta?.cardNumberMasked ?? "").trim();
  return `${bank}信用卡${last4 ? `(${last4})` : ""}`;
}

function creditAccountNameCandidates(accountName: string, meta?: ParsedItemMeta) {
  const names = new Set<string>();
  const name = normalizeAccountCell(accountName);
  if (name) {
    names.add(name);
    names.add(stripOwnerPrefix(name));
  }
  const core = creditAccountNameCore(meta);
  if (core) {
    names.add(core);
    const ownerName = String(meta?.ownerName ?? "").trim();
    if (ownerName) names.add(`${ownerName}的${core}`);
  }
  return Array.from(names).filter(Boolean);
}

function inferCardLast4(accountName: string, meta?: ParsedItemMeta) {
  const fromMeta = String(meta?.cardNumberMasked ?? "").trim();
  if (fromMeta) return fromMeta;
  const match = String(accountName ?? "").match(/(\d{4})(?!.*\d)/);
  return match?.[1] ?? "";
}

function isCreditAccountText(value?: string | null) {
  return /信用卡|贷记卡/i.test(String(value ?? ""));
}

async function ensureDefaultAccountGroupId(tx: Db, householdId: string) {
  const existing = await tx.accountGroup.findFirst({ where: { householdId, name: "未指定" } });
  if (existing?.id) return existing.id;
  const legacy = await tx.accountGroup.findFirst({ where: { householdId, name: "默认" } });
  if (legacy?.id) {
    try {
      await tx.accountGroup.update({ where: { id: legacy.id }, data: { name: "未指定" } });
    } catch {}
    return legacy.id;
  }
  try {
    const created = await tx.accountGroup.create({
      data: {
        name: "未指定",
        sortOrder: 0,
        householdId,
      },
    });
    return created.id;
  } catch {
    const retry = await tx.accountGroup.findFirst({ where: { householdId, name: "未指定" } });
    return retry?.id ?? null;
  }
}

function normalizeInstitutionKey(value: string) {
  return normalizeImportAccountMatchKey(value);
}

async function loadIncomeExpenseInstitutions(tx: Db, householdId: string, cache?: StatementImportLookupCache) {
  if (!cache) {
    return tx.institution.findMany({
      where: { householdId, type: { in: [...INCOME_EXPENSE_INSTITUTION_TYPES] } },
      select: { id: true, name: true, shortName: true, type: true },
    });
  }
  cache.institutionList = cache.institutionList ?? await tx.institution.findMany({
    where: { householdId, type: { in: [...INCOME_EXPENSE_INSTITUTION_TYPES] } },
    select: { id: true, name: true, shortName: true, type: true },
  });
  return cache.institutionList;
}

function appendInstitutionToLookupCache(cache: StatementImportLookupCache | undefined, created: { id: string; name: string; type: string | null }) {
  if (!cache || !created.name) return;
  cache.institutionList = cache.institutionList ?? [];
  cache.institutionList.push({ id: created.id, name: created.name, shortName: null, type: created.type });
}

async function findInstitution(tx: Db, householdId: string, institutionName?: string, cache?: StatementImportLookupCache) {
  const name = String(institutionName ?? "").trim();
  if (!name) return null;
  const institutions = await loadIncomeExpenseInstitutions(tx, householdId, cache);
  const targetKeys = expandImportBankName(name).map(normalizeInstitutionKey).filter(Boolean);
  const key = normalizeInstitutionKey(name);
  if (!targetKeys.includes(key)) targetKeys.push(key);
  const exactKey = normalizeInstitutionKey(name);
  const exact = institutions.find((item) => {
    const nameKey = normalizeInstitutionKey(item.name);
    const shortKey = normalizeInstitutionKey(item.shortName ?? "");
    return nameKey === exactKey || (!!shortKey && shortKey === exactKey);
  });
  if (exact) return exact;
  return institutions.find((item) => {
    const itemKeys = [
      item.name,
      item.shortName ?? "",
      ...expandImportBankName(item.name),
      ...expandImportBankName(item.shortName ?? ""),
    ].map(normalizeInstitutionKey).filter(Boolean);
    return targetKeys.some((targetKey) =>
      itemKeys.some((itemKey) => itemKey === targetKey || itemKey.includes(targetKey) || targetKey.includes(itemKey)),
    );
  }) ?? null;
}

async function loadImportAccountList(tx: Db, householdId: string, cache?: StatementImportLookupCache): Promise<ImportAccountListRow[]> {
  if (cache) {
    if (!cache.importAccountList) {
      cache.importAccountList = await tx.account.findMany({
        where: {
          householdId,
          isPlaceholder: { not: true },
        },
        select: {
          id: true,
          name: true,
          kind: true,
          numberMasked: true,
          Institution: { select: { name: true, shortName: true } },
          AccountGroup: {
            select: {
              name: true,
              Institution: { select: { name: true, shortName: true } },
            },
          },
          AccountAlias: { select: { alias: true } },
          Counterparty: { select: { name: true, shortName: true } },
        },
      });
    }
    return cache.importAccountList;
  }
  return tx.account.findMany({
    where: {
      householdId,
      isPlaceholder: { not: true },
    },
    select: {
      id: true,
      name: true,
      kind: true,
      numberMasked: true,
      Institution: { select: { name: true, shortName: true } },
      AccountGroup: {
        select: {
          name: true,
          Institution: { select: { name: true, shortName: true } },
        },
      },
      AccountAlias: { select: { alias: true } },
      Counterparty: { select: { name: true, shortName: true } },
    },
  });
}

async function findExistingImportAccount(tx: Db, householdId: string, accountName: string, cache?: StatementImportLookupCache) {
  const accounts = await loadImportAccountList(tx, householdId, cache);
  return resolveImportAccountFromList(accountName, accounts);
}

async function ensureBankInstitutionId(tx: Db, householdId: string, institutionName?: string, cache?: StatementImportLookupCache) {
  const name = String(institutionName ?? "").trim();
  if (!name) return null;
  const existing = await findInstitution(tx, householdId, name, cache);
  if (existing) return existing.id;
  await assertInstitutionDisplayNamesUnique(tx, { householdId, name });
  const created = await tx.institution.create({
    data: {
      name,
      shortName: null,
      type: "bank",
      householdId,
    },
  });
  appendInstitutionToLookupCache(cache, created);
  return created.id;
}

async function ensureOwnedMoneyInstitutionId(
  tx: Db,
  householdId: string,
  institutionName: string | undefined,
  kind: "bank_debit" | "ewallet" | "cash" | "investment",
  cache?: StatementImportLookupCache,
) {
  const name = String(institutionName ?? "").trim();
  if (!name || kind === "cash") return null;
  const existing = await findInstitution(tx, householdId, name, cache);
  if (existing) return existing.id;
  await assertInstitutionDisplayNamesUnique(tx, { householdId, name });
  const created = await tx.institution.create({
    data: {
      name,
      shortName: null,
      type: kind === "ewallet" ? "payment" : "bank",
      householdId,
    },
    select: { id: true, name: true, type: true },
  });
  appendInstitutionToLookupCache(cache, created);
  return created.id;
}

async function resolveUserIdByName(tx: Db, householdId: string, ownerName?: string) {
  const name = String(ownerName ?? "").trim();
  if (!name) return null;
  const user = await tx.user.findFirst({
    where: { householdId, name },
    select: { id: true },
  });
  return user?.id ?? null;
}

async function loadImportAccountGroups(tx: Db, householdId: string, options: ImportOptions) {
  if (options.accountGroups) return options.accountGroups;
  options.accountGroups = await tx.accountGroup.findMany({
    where: { householdId },
    // 家庭成员简称与分组名一样是「所有人」的写法（2026-11-05）：
    // 「墨的零钱」要和「墨斗鱼的零钱」解析出同一个所有人。
    select: { id: true, name: true, Institution: { select: { name: true, shortName: true } } },
    orderBy: [{ sortOrder: "asc" }, { name: "asc" }],
  });
  return options.accountGroups;
}

async function createOwnedMoneyAccountFromImportName(
  tx: Db,
  householdId: string,
  accountName: string,
  options: ImportOptions,
) {
  if (!options.forceCreateOwnedMoneyAccounts) return null;
  const groups = await loadImportAccountGroups(tx, householdId, options);
  const candidate = parseImportOwnedMoneyAccountCandidate(
    accountName,
    groups.flatMap((group) => ownerNamesFromAccountGroup(group)),
  );
  if (!candidate) return null;
  const group = groups.find((item) =>
    ownerNamesFromAccountGroup(item).some(
      (name) => normalizeImportAccountMatchKey(name) === normalizeImportAccountMatchKey(candidate.ownerName),
    ),
  );
  if (!group?.id) return null;
  const institutionId = await ensureOwnedMoneyInstitutionId(tx, householdId, candidate.institutionName, candidate.kind, options.lookupCache);
  await assertAccountIdentityUnique(tx, {
    householdId,
    groupId: group.id,
    institutionId,
    kind: candidate.kind,
    name: candidate.accountName,
    numberMasked: candidate.numberMasked,
  });
  const currency = await getHouseholdBaseCurrency(householdId);
  const created = await tx.account.create({
    data: {
      name: candidate.accountName,
      kind: candidate.kind,
      currency,
      groupId: group.id,
      institutionId,
      numberMasked: candidate.numberMasked ?? null,
      investProductType: candidate.kind === "investment" ? candidate.investProductType ?? "fund" : undefined,
      householdId,
      isActive: true,
      allowForeignCurrency: defaultAllowForeignCurrency(candidate.kind),
    },
    select: { id: true, name: true, kind: true, Institution: { select: { name: true } } },
  });
  if (options.lookupCache) options.lookupCache.importAccountList = null;
  options.createdAccounts?.push({
    id: created.id,
    name: created.name,
    kind: created.kind,
    institutionName: created.Institution?.name ?? null,
  });
  return created.id;
}

async function findCreditAccount(tx: Db, householdId: string, accountName: string, meta?: ParsedItemMeta, cache?: StatementImportLookupCache) {
  const last4 = inferCardLast4(accountName, meta);
  const bank = await findInstitution(tx, householdId, meta?.institutionName, cache);
  const exactName = normalizeAccountCell(accountName);
  const sharedCandidates = await tx.account.findMany({
    where: {
      householdId,
      kind: AccountKind.bank_credit,
      isPlaceholder: { not: true },
    },
    select: {
      id: true,
      name: true,
      kind: true,
      institutionId: true,
      userId: true,
      numberMasked: true,
      currency: true,
      creditLimit: true,
      billingDay: true,
      repaymentDay: true,
      updatedAt: true,
      Institution: { select: { name: true, shortName: true } },
      AccountAlias: { select: { alias: true } },
    },
  });
  const sharedMatch = resolveImportAccountFromList(
    creditAccountNameCandidates(accountName, meta)[0] ?? accountName,
    sharedCandidates,
  );
  if (sharedMatch) return sharedMatch;

  if (exactName && (!last4 || exactName !== last4)) {
    const exact = await tx.account.findFirst({
      where: {
        householdId,
        name: exactName,
        kind: AccountKind.bank_credit,
        ...(bank?.id ? { institutionId: bank.id } : {}),
        ...(last4 ? {
          OR: [
            { numberMasked: last4 },
            { name: last4 },
            { name: { contains: last4 } },
          ],
        } : {}),
      },
      select: {
        id: true,
        name: true,
        kind: true,
        institutionId: true,
        userId: true,
        numberMasked: true,
        currency: true,
        creditLimit: true,
        billingDay: true,
        repaymentDay: true,
        updatedAt: true,
      },
    });
    if (exact) return exact;
  }

  if (last4) {
    const matches = await tx.account.findMany({
      where: {
        householdId,
        kind: AccountKind.bank_credit,
        ...(bank?.id ? { institutionId: bank.id } : {}),
        OR: [
          { numberMasked: last4 },
          { name: last4 },
          { name: { contains: last4 } },
        ],
      },
      select: {
        id: true,
        name: true,
        kind: true,
        institutionId: true,
        userId: true,
        numberMasked: true,
        creditLimit: true,
        billingDay: true,
        repaymentDay: true,
        updatedAt: true,
      },
      orderBy: [
        { updatedAt: "desc" },
      ],
      take: 10,
    });
    const ranked = matches.sort((a, b) => {
      const score = (item: (typeof matches)[number]) =>
        (item.numberMasked === last4 ? 100 : 0) +
        (item.name === last4 ? -20 : 0) +
        (bank?.id && item.institutionId === bank.id ? 10 : 0);
      const byScore = score(b) - score(a);
      if (byScore !== 0) return byScore;
      return b.updatedAt.getTime() - a.updatedAt.getTime();
    });
    if (bank?.id) return ranked[0] ?? null;
    if (ranked.length === 1 || ranked[0]?.numberMasked === last4) return ranked[0] ?? null;
  }

  const names = creditAccountNameCandidates(accountName, meta);
  if (names.length > 0) {
    const byName = await tx.account.findFirst({
      where: { householdId, name: { in: names } },
      select: {
        id: true,
        name: true,
        kind: true,
        institutionId: true,
        userId: true,
        numberMasked: true,
        creditLimit: true,
        billingDay: true,
        repaymentDay: true,
        updatedAt: true,
      },
    });
    if (byName) return byName;
  }

  if (!last4) return null;
  const matches = await tx.account.findMany({
    where: {
      householdId,
      kind: AccountKind.bank_credit,
      ...(bank?.id ? { institutionId: bank.id } : {}),
      OR: [
        { numberMasked: last4 },
        { name: last4 },
        { name: { contains: last4 } },
      ],
    },
    select: {
      id: true,
      name: true,
      kind: true,
      institutionId: true,
      userId: true,
      numberMasked: true,
      currency: true,
      creditLimit: true,
      billingDay: true,
      repaymentDay: true,
      updatedAt: true,
    },
    take: 2,
  });
  if (bank?.id) return matches[0] ?? null;
  return matches.length === 1 ? matches[0] : null;
}

async function updateCreditAccountMeta(tx: Db, householdId: string, accountId: string, meta?: ParsedItemMeta, cache?: StatementImportLookupCache) {
  if (!meta) return;
  const existing = await tx.account.findUnique({
    where: { id: accountId },
    select: {
      id: true,
      kind: true,
      householdId: true,
      institutionId: true,
      groupId: true,
      creditBillMode: true,
      cardRole: true,
      primaryCardId: true,
      userId: true,
      numberMasked: true,
      currency: true,
      creditLimit: true,
      billingDay: true,
      repaymentDay: true,
      repaymentOffsetDays: true,
    },
  });
  if (!existing) return;

  const data: any = {};
  if (existing.kind !== AccountKind.bank_credit && (meta.institutionName || meta.cardNumberMasked)) {
    data.kind = AccountKind.bank_credit;
    data.liabilityDirection = "payable";
  }
  if (!existing.institutionId && meta.institutionName) {
    data.institutionId = await ensureBankInstitutionId(tx, householdId, meta.institutionName, cache);
  }
  if (!existing.userId && meta.ownerName) {
    data.userId = await resolveUserIdByName(tx, householdId, meta.ownerName);
  }
  if (!existing.numberMasked && meta.cardNumberMasked) data.numberMasked = meta.cardNumberMasked;
  if (!existing.currency && meta.statementCurrency) data.currency = normalizeCurrency(meta.statementCurrency);

  const filtered = Object.fromEntries(Object.entries(data).filter(([, value]) => value != null && value !== ""));
  if (Object.keys(filtered).length > 0) {
    await tx.account.update({ where: { id: accountId }, data: filtered });
    // kind/billingDay/currency feed the cached account base meta; drop the
    // stale entry so later items compute statement months from fresh values.
    cache?.accountBaseMetaById.delete(accountId);
  }

  const becomesCreditCard = existing.kind === AccountKind.bank_credit || data.kind === AccountKind.bank_credit;
  if (
    becomesCreditCard &&
    meta.creditLimit != null &&
    Number(existing.creditLimit ?? NaN) !== meta.creditLimit &&
    existing.cardRole !== "supplementary" &&
    existing.creditBillMode !== "supplementary"
  ) {
    // 账单上的额度变化记进额度历史（以账单周期起始/结束日为生效日期），再同步账户列。
    await ensureInitialCreditCardCreditLimitRule(tx, {
      accountIds: [accountId],
      creditLimit: existing.creditLimit == null ? null : Number(existing.creditLimit),
    });
    const limitEffectiveDate = billingDayEffectiveDateFromStatementMeta(meta);
    await recordCreditCardCreditLimitChange(tx, {
      accountIds: [accountId],
      creditLimit: meta.creditLimit,
      ...(limitEffectiveDate ? { effectiveDate: limitEffectiveDate } : {}),
      timeZone: await getHouseholdTimeZone(householdId),
    });
    await syncCreditCardCreditLimitsFromRules(tx, { accountIds: [accountId] });
  }
  const billingDay = billingDayFromStatementMeta(meta);
  const metaRepaymentDay = meta.repaymentDay ?? null;
  if (becomesCreditCard && (billingDay || metaRepaymentDay != null)) {
    // 当前账单日 / 还款日只从规则表读（账户列仅为派生缓存）。
    const billIds = await getCreditBillAccountIds(tx, existing);
    const storageAccountId = billIds[0] ?? accountId;
    const currentRule = await loadCreditCardBillingRuleState(tx, storageAccountId);
    const ruleBillingDay = billingDay ?? currentRule.billingDay ?? normalizeCreditCardBillingDay(existing.billingDay) ?? 1;
    const effectiveDate = billingDayEffectiveDateFromStatementMeta(meta);
    const currentRuleHasRepayment =
      currentRule.repaymentDay != null || currentRule.repaymentOffsetDays != null;
    // 老账户的还款日只在账户列里：规则表还没有还款日时以账户列为基线，随后迁进规则表。
    const baselineRepaymentDay = currentRuleHasRepayment
      ? currentRule.repaymentDay
      : normalizeCreditCardBillingDay(existing.repaymentDay);
    const baselineRepaymentOffsetDays = currentRuleHasRepayment
      ? currentRule.repaymentOffsetDays
      : existing.repaymentOffsetDays;
    await ensureInitialCreditCardBillingDayRules(tx, {
      accountIds: [accountId],
      billingDay: ruleBillingDay,
      repaymentDay: baselineRepaymentDay,
      repaymentOffsetDays: baselineRepaymentOffsetDays,
    });
    // 老账户的还款日只在账户列里：先迁进规则表，后续同步才不会被清掉。
    await seedCreditCardRepaymentIntoRules(tx, {
      accountIds: [accountId],
      repaymentDay: baselineRepaymentDay,
      repaymentOffsetDays: baselineRepaymentOffsetDays,
    });
    if (effectiveDate) {
      await recordCreditCardBillingDayChange(tx, {
        accountIds: [accountId],
        billingDay: ruleBillingDay,
        effectiveDate,
        ...(metaRepaymentDay != null ? { repaymentDay: metaRepaymentDay, repaymentOffsetDays: null } : {}),
      });
    } else if (metaRepaymentDay != null && metaRepaymentDay !== baselineRepaymentDay) {
      await recordCreditCardBillingDayChange(tx, {
        accountIds: [accountId],
        billingDay: ruleBillingDay,
        repaymentDay: metaRepaymentDay,
        repaymentOffsetDays: null,
      });
    }
    await syncCreditCardBillingDaysFromRules(tx, { accountIds: [accountId] });
  }
}

async function ensureAccountId(
  tx: Db,
  householdId: string,
  accountName?: string,
  _meta?: ParsedItemMeta,
  options: ImportOptions = { autoCreateAccounts: true },
  counterKindHint?: ImportCounterAccountKind,
  allowBarePersonSettlement?: boolean,
) {
  const name = normalizeAccountCell(accountName);
  if (!name) return null;
  const cache = options.lookupCache;
  if (cache) {
    // Meta fields influence account matching (card last-4, bank, owner), so
    // different metas resolve independently instead of sharing one cached id.
    const memoKey = `${name}|${_meta ? JSON.stringify(_meta) : ""}|${counterKindHint ?? ""}|${allowBarePersonSettlement ? 1 : 0}`;
    const cached = cache.resolvedAccountIdByName.get(memoKey);
    if (cached != null) return cached;
    const resolved = await ensureAccountIdUncached(tx, householdId, name, _meta, options, counterKindHint, allowBarePersonSettlement);
    if (resolved) cache.resolvedAccountIdByName.set(memoKey, resolved);
    return resolved;
  }
  return ensureAccountIdUncached(tx, householdId, name, _meta, options, counterKindHint, allowBarePersonSettlement);
}

async function ensureAccountIdUncached(
  tx: Db,
  householdId: string,
  accountName?: string,
  _meta?: ParsedItemMeta,
  options: ImportOptions = { autoCreateAccounts: true },
  counterKindHint?: ImportCounterAccountKind,
  allowBarePersonSettlement?: boolean,
) {
  const name = normalizeAccountCell(accountName);
  if (!name) return null;
  const cache = options.lookupCache;
  const directAccountId = parseImportAccountId(name);
  if (directAccountId) {
    const found = await tx.account.findFirst({
      where: { id: directAccountId, householdId },
      select: { id: true },
    });
    if (found?.id) return found.id;
    throw new Error(`账户不存在：${name}`);
  }
  if (isImportPaymentTailSourceHint(name)) {
    const matchedTailAccount = await findExistingImportAccount(tx, householdId, name, cache);
    if (matchedTailAccount?.id) return matchedTailAccount.id;
    throw new Error(`未找到付款尾号对应账户：${name}`);
  }
  // When the account name matches the counterparty settlement naming convention and a Counterparty exists,
  // resolve or create the loan account linked to that counterparty.
  const liabilityAccountId = await resolveSettlementAccountByCounterpartyName(tx, householdId, name, {
    createCounterparty: options.createLiabilityAccounts === true,
    createAccount: options.createLiabilityAccounts === true,
    createdAccounts: options.createdAccounts,
  });
  if (liabilityAccountId) return liabilityAccountId;
  // 活动类型提示的账户类型（信用卡还款→信用卡、网贷收回→贷款）：强制走对应匹配/建账，跳过人名归属。
  const isCreditCard = !!(counterKindHint === "credit" || _meta?.cardNumberMasked || isCreditAccountText(name));
  const inferredLast4 = inferCardLast4(name, _meta);
  const existingCredit = isCreditCard ? await findCreditAccount(tx, householdId, name, _meta, cache) : null;
  if (existingCredit?.id) {
    await updateCreditAccountMeta(tx, householdId, existingCredit.id, _meta, cache);
    return existingCredit.id;
  }

  const matchedAccount = await findExistingImportAccount(tx, householdId, name, cache);
  if (matchedAccount?.id) {
    if (isCreditCard) await updateCreditAccountMeta(tx, householdId, matchedAccount.id, _meta, cache);
    return matchedAccount.id;
  }

  const existingId = await resolveAccountId(tx, householdId, name);
  if (existingId) {
    if (isCreditCard) await updateCreditAccountMeta(tx, householdId, existingId, _meta, cache);
    return existingId;
  }

  const forcedOwnedMoneyAccountId = await createOwnedMoneyAccountFromImportName(tx, householdId, name, options);
  if (forcedOwnedMoneyAccountId) return forcedOwnedMoneyAccountId;

  // 活动类型提示（信用卡还款/网贷收回）优先——对向侧按提示建信用卡/贷款账户，不走人名归属。
  if (options.createLiabilityAccounts === true && !counterKindHint) {
    const loosePersonAccountId = await resolveSettlementAccountByLoosePersonName(tx, householdId, name, {
      createCounterparty: true,
      createAccount: true,
      createdAccounts: options.createdAccounts,
      allowBarePersonName: allowBarePersonSettlement === true,
    });
    if (loosePersonAccountId) return loosePersonAccountId;
  }

  // 活动类型提示的对向账户（信用卡还款→信用卡、网贷收回→贷款）即使转账默认不自动建账，
  // 勾选"创建往来款账户"时也按提示类型创建。
  const allowHintedCreate =
    (counterKindHint === "credit" || counterKindHint === "loan") && options.createLiabilityAccounts === true;
  if (!options.autoCreateAccounts && !allowHintedCreate) {
    throw new Error(`账户不存在：${name}`);
  }

  const groupId = await ensureDefaultAccountGroupId(tx, householdId);
  if (!groupId) return null;

  const accountData: any = { name, householdId, groupId };
  const parsedBillingDay = billingDayFromStatementMeta(_meta);

  if (isCreditCard) {
    accountData.kind = AccountKind.bank_credit;
    accountData.liabilityDirection = "payable";
    accountData.institutionId = await ensureBankInstitutionId(tx, householdId, _meta?.institutionName, cache);
    accountData.userId = await resolveUserIdByName(tx, householdId, _meta?.ownerName);
    accountData.numberMasked = inferredLast4 || null;
    accountData.currency = normalizeCurrency(_meta?.statementCurrency);
    accountData.creditLimit = _meta?.creditLimit != null ? String(_meta.creditLimit) : null;
    accountData.billingDay = parsedBillingDay ?? null;
    accountData.repaymentDay = _meta?.repaymentDay ?? null;
  } else if (counterKindHint === "loan") {
    // 网贷收回|X → 对向侧建贷款类型账户；机构、所有人暂不填（用户口径）。
    accountData.kind = AccountKind.loan;
    accountData.liabilityDirection = "payable";
    accountData.currency = "CNY";
  }
  accountData.allowForeignCurrency = defaultAllowForeignCurrency(accountData.kind);

  try {
    const created = await tx.account.create({ data: accountData });
    // New accounts must be visible to later in-request lookups.
    if (cache) cache.importAccountList = null;
    if (isCreditCard && _meta?.creditLimit != null) {
      await ensureInitialCreditCardCreditLimitRule(tx, {
        accountIds: [created.id],
        creditLimit: _meta.creditLimit,
      });
      await syncCreditCardCreditLimitsFromRules(tx, { accountIds: [created.id] });
    }
    if (isCreditCard && parsedBillingDay) {
      await ensureInitialCreditCardBillingDayRules(tx, {
        accountIds: [created.id],
        billingDay: parsedBillingDay,
        repaymentDay: _meta?.repaymentDay ?? null,
        repaymentOffsetDays: null,
      });
      const effectiveDate = billingDayEffectiveDateFromStatementMeta(_meta);
      if (effectiveDate) {
        await recordCreditCardBillingDayChange(tx, {
          accountIds: [created.id],
          billingDay: parsedBillingDay,
          effectiveDate,
          ...(_meta?.repaymentDay != null ? { repaymentDay: _meta.repaymentDay, repaymentOffsetDays: null } : {}),
        });
      }
      await syncCreditCardBillingDaysFromRules(tx, { accountIds: [created.id] });
    }
    options.createdAccounts?.push({
      id: created.id,
      name: created.name,
      kind: created.kind,
      institutionName: _meta?.institutionName ?? null,
    });
    return created.id;
  } catch {
    return (await resolveAccountId(tx, householdId, name)) ?? null;
  }
}

async function resolveInstitution(tx: Db, householdId: string, institutionName?: string, cache?: StatementImportLookupCache) {
  const name = String(institutionName ?? "").trim();
  if (!name) return { id: null as string | null, name: null as string | null };
  const found = await findInstitution(tx, householdId, name, cache);
  return { id: found?.id ?? null, name: found?.name ?? null };
}

/**
 * Read-only memoized wrapper around `resolveCategorySnapshot`. Category
 * resolution is repeated for every row with the same name+type in bulk
 * imports; the underlying snapshot never changes mid-import.
 */
async function resolveCategorySnapshotCached(
  tx: Db,
  householdId: string,
  input: { categoryId?: string | null; categoryName?: string | null; type?: DefaultCategoryType | null },
  cache?: StatementImportLookupCache,
) {
  if (!cache) return resolveCategorySnapshot(tx, householdId, input);
  const key = `${input.categoryId ?? ""}|${input.categoryName ?? ""}|${input.type ?? ""}`;
  const cached = cache.categorySnapshotByKey.get(key);
  if (cached !== undefined) return cached;
  const snapshot = await resolveCategorySnapshot(tx, householdId, input);
  cache.categorySnapshotByKey.set(key, snapshot);
  return snapshot;
}

function sourceKeywordForInstitutionLearning(item: ParsedItem) {
  return String(item.counterparty ?? item.remark ?? item.rawText ?? "").trim();
}

function buildNote(item: ParsedItem) {
  const base = (item.remark ?? item.rawText ?? "").trim();
  const postedDate = normalizeDateOnlyText(item.postedDate);
  const tradeDate = normalizeDateOnlyText(item.date);
  if (postedDate && postedDate !== tradeDate && !base.includes("入账日") && !base.includes("入账日期") && !base.includes("记账日")) {
    return `${base}（入账日期 ${postedDate}）`;
  }
  return base;
}

/**
 * 批量快路径判定（2026-11-04 用户：「有没有新方案能提升导入速度，不用一行一行的添加」）。
 * 普通「支出/收入」与「转账」都可以整批写入，只有投资行（要按账户类型补基金字段）走逐行路径。
 *
 * 2026-12-10（用户：「慢的原因是一条一条地导入」）：转账行也纳入批量。实测该账簿 60 天内
 * excel_import 的转账行 3816 条，普通支出只有 815 条 —— 越像「银行流水」的账单，逐行写的
 * 占比越高。逐行的代价不是 SQL 本身，而是每行一次数据库往返（局域网单次 5-10ms），
 * 200 行实测 2831ms，同规模的普通收支行只要 465ms。
 */
function canFastPathItem(item: ParsedItem) {
  return item.type === "expense" || item.type === "income" || item.type === "transfer";
}

/**
 * 快路径 data 构造 —— 与 createTransactionFromItem 的普通「支出/收入」分支 **1:1**，
 * 两处改动必须同步（这里刻意不抽公共函数，避免把逐行分支复杂化）。
 * 调用前先预热 lookupCache（账户/机构/分类各查一次），此后每行 0 次查询，
 * 整批由调用方 createManyAndReturn 一次插入（返回 id，供标签整批挂载）。
 */
async function buildPlainExpenseIncomeData(
  tx: Db,
  householdId: string,
  item: ParsedItem,
  defaultAccountName: string | undefined,
  options: ImportOptions,
): Promise<Record<string, unknown>> {
  const date = parseDate(item.date);
  const confirmDate = postedDateForStatement(item, date);
  const lookupCache = options.lookupCache;
  const counterpartyInstitution = await resolveInstitution(tx, householdId, item.institution, lookupCache);
  const accountName = pickAccountName(item.account, defaultAccountName);
  const [accountId, category] = await Promise.all([
    ensureAccountId(tx, householdId, accountName, item._meta, options),
    resolveCategorySnapshotCached(tx, householdId, {
      categoryName: item.category,
      type: item.type === "income" ? "income" : item.type === "expense" ? "expense" : null,
    }, lookupCache),
  ]);
  if (!accountId) {
    throw new Error("Account is required and must match an existing account");
  }
  const statementMonth = await statementMonthForAccountId(tx, accountId, confirmDate, lookupCache);
  const currencyMeta = await accountCurrencyMeta(tx, accountId, lookupCache);
  const effectiveRecordCurrency = normalizeCurrency(currencyMeta?.currency) || "CNY";
  const rowCurrency = normalizeCurrency(item.currency ?? "");
  const rowCurrencyIsForeign = Boolean(rowCurrency && rowCurrency !== effectiveRecordCurrency);
  const itemOriginalCurrency = normalizeCurrency(item.originalCurrency ?? "") || (rowCurrencyIsForeign ? rowCurrency : "");
  const itemOriginalAmount = Number.isFinite(item.originalAmount) && item.originalAmount
    ? Math.abs(item.originalAmount)
    : (rowCurrencyIsForeign && Number.isFinite(item.amount) && item.amount ? Math.abs(item.amount) : null);
  const settlementCurrency = itemOriginalCurrency && itemOriginalCurrency !== effectiveRecordCurrency ? itemOriginalCurrency : null;
  const amountAbs = Number.isFinite(item.amount) ? Math.abs(item.amount) : 0;
  const inflowAbs = Number.isFinite(item.inflow) ? Math.abs(item.inflow ?? 0) : 0;
  const outflowAbs = Number.isFinite(item.outflow) ? Math.abs(item.outflow ?? 0) : 0;
  const isExpenseRefund = item.type === "expense" && inflowAbs > 0 && outflowAbs <= 0;
  const sign = item.type === "income" || isExpenseRefund ? 1 : -1;
  // 外币行（对账单直接以美元记账、账户是人民币卡）：按 fxPostingV2 口径落库——
  // 人民币金额记 0，原币金额留在 originalCurrency/originalAmount，等人民币入账再补。
  const useRowCurrencyAsOriginal = rowCurrencyIsForeign && !item.originalCurrency && (item.type === "expense" || item.type === "income");
  const settlementAmount = settlementCurrency && itemOriginalAmount && (useRowCurrencyAsOriginal || Math.abs(itemOriginalAmount - amountAbs) > 0.005)
    ? (useRowCurrencyAsOriginal ? sign : -1) * itemOriginalAmount
    : null;
  const amount = sign * (useRowCurrencyAsOriginal ? 0 : (amountAbs || inflowAbs || outflowAbs));
  return {
    type: item.type,
    date,
    postedAt: confirmDate,
    amount,
    accountId,
    accountName: currencyMeta?.name || accountName || "未识别账户",
    categoryId: category?.id ?? null,
    categoryName: category?.name ?? null,
    toAccountId: null,
    toAccountName: null,
    householdId,
    note: buildNote(item),
    confirmDate: item.postedDate ? confirmDate : undefined,
    counterpartyInstitutionId: counterpartyInstitution.id,
    counterpartyInstitutionName: counterpartyInstitution.name,
    statementMonth,
    importBatchId: options.importBatchId ?? undefined,
    source: options.importBatchId ? "statement_import" : "manual",
    entryOrigin: options.importBatchId ? ENTRY_ORIGIN_EMAIL_IMPORT : ENTRY_ORIGIN_EXCEL_IMPORT,
    currency: normalizeCurrency(currencyMeta?.currency),
    originalCurrency: settlementCurrency,
    originalAmount: settlementAmount,
  };
}

/**
 * 快路径的「转账」data 构造 —— 与 createTransactionFromItem 的 shouldUseDoubleEntry 分支
 * **1:1**（两处改动必须同步）。转账只写一条带 toAccountId 的记录，不生成第二条分录。
 *
 * 与逐行分支唯一的差别是副作用：逐行分支在 create 之后会补做学习规则，这里交给调用方
 * 插入后统一处理（applyUserEditLearningRules），顺序不影响结果。
 */
async function buildTransferData(
  tx: Db,
  householdId: string,
  item: ParsedItem,
  defaultAccountName: string | undefined,
  options: ImportOptions,
): Promise<Record<string, unknown>> {
  const date = parseDate(item.date);
  const confirmDate = postedDateForStatement(item, date);
  const lookupCache = options.lookupCache;
  const counterpartyInstitution = await resolveInstitution(tx, householdId, item.institution, lookupCache);
  const note = buildNote(item);
  const amountAbs = Number.isFinite(item.amount) ? Math.abs(item.amount) : 0;
  const fromAccountName = normalizeAccountCell(item.fromAccount);
  const toAccountName = pickAccountName(item.toAccount, pickAccountName(item.account, defaultAccountName));
  // 转账不自动建账户（银行流水里的转入/转出必须对得上已有账户），勾选「创建往来款账户」时
  // 只允许按活动类型提示建信用卡/贷款。
  const transferAccountOptions = { ...options, autoCreateAccounts: false };
  const counterKindHint = item.type === "transfer" ? importCounterKindFromCategory(item.category) : null;
  const fromKindHint = item.transferDirection === "in" ? counterKindHint ?? undefined : undefined;
  const toKindHint = item.transferDirection === "out" ? counterKindHint ?? undefined : undefined;

  const [fromAccountId, toAccountId] = await Promise.all([
    ensureAccountId(tx, householdId, fromAccountName, undefined, transferAccountOptions, fromKindHint, true),
    ensureAccountId(tx, householdId, toAccountName, undefined, transferAccountOptions, toKindHint, true),
  ]);
  if (!fromAccountId || !toAccountId) {
    throw new Error("转账账户未匹配，不能导入");
  }

  const statementMonth = await statementMonthForAccountId(tx, fromAccountId, confirmDate, lookupCache);
  const [fromCurrencyMeta, toCurrencyMeta] = await Promise.all([
    accountCurrencyMeta(tx, fromAccountId, lookupCache),
    accountCurrencyMeta(tx, toAccountId, lookupCache),
  ]);
  const transactionCurrency = fromCurrencyMeta && toCurrencyMeta
    ? resolveSameCurrencyTransfer(fromCurrencyMeta, toCurrencyMeta)
    : normalizeCurrency(fromCurrencyMeta?.currency ?? toCurrencyMeta?.currency);

  return {
    type: item.type,
    date,
    postedAt: confirmDate,
    amount: -amountAbs,
    accountId: fromAccountId,
    accountName: fromAccountName || "未识别账户",
    toAccountId,
    toAccountName: toAccountName || "未识别账户",
    householdId,
    note,
    confirmDate: item.postedDate ? confirmDate : undefined,
    counterpartyInstitutionId: counterpartyInstitution.id,
    counterpartyInstitutionName: counterpartyInstitution.name,
    statementMonth: statementMonth ?? undefined,
    importBatchId: options.importBatchId ?? undefined,
    source: options.importBatchId ? "statement_import" : "manual",
    entryOrigin: options.importBatchId ? ENTRY_ORIGIN_EMAIL_IMPORT : ENTRY_ORIGIN_EXCEL_IMPORT,
    currency: transactionCurrency,
  };
}

/**
 * 批量快路径插入后，为「预览里改过分类/机构」的行补做学习规则（与 createTransactionFromItem
 * 的逐行副作用 1:1）。只对 edited 行生效，普通行零额外写；规则写失败只记日志，不能否定
 * 已经落库的流水。
 */
async function applyUserEditLearningRules(
  tx: Db,
  householdId: string,
  item: ParsedItem,
  data: Record<string, unknown>,
) {
  try {
    const categoryId = (data.categoryId as string | null) ?? null;
    const categoryName = (data.categoryName as string | null) ?? null;
    if (item.categoryUserEdited && categoryId && categoryName && (item.type === "income" || item.type === "expense")) {
      await upsertStatementCategoryRuleFromTx(tx, {
        householdId,
        type: item.type,
        categoryId,
        categoryName,
        counterpartyInstitutionName: (data.counterpartyInstitutionName as string | null) ?? null,
        paymentChannelName: null,
        source: "user_statement_preview_edit",
        note: (data.note as string | null) ?? null,
      });
    }
    const institutionId = (data.counterpartyInstitutionId as string | null) ?? null;
    const institutionName = (data.counterpartyInstitutionName as string | null) ?? null;
    if (item.institutionUserEdited && institutionId && institutionName) {
      await upsertStatementInstitutionRuleFromUserEdit(tx, {
        householdId,
        institutionId,
        institutionName,
        keyword: sourceKeywordForInstitutionLearning(item),
        transactionType: item.type === "income" || item.type === "expense" ? item.type : "any",
        source: "user_statement_preview_institution_edit",
      });
    }
  } catch (error) {
    console.warn("Failed to learn statement rules after bulk import:", error);
  }
}

async function createTransactionFromItem(tx: Db, householdId: string, item: ParsedItem, defaultAccountName?: string, options: ImportOptions = { autoCreateAccounts: true }) {
  const date = parseDate(item.date);
  const confirmDate = postedDateForStatement(item, date);
  const meta = item._meta;
  const lookupCache = options.lookupCache;
  const counterpartyInstitution = await resolveInstitution(tx, householdId, item.institution, lookupCache);
  const note = buildNote(item);

  if (item.type === "transfer") {
    const from = normalizeAccountCell(item.fromAccount);
    const to = pickAccountName(item.toAccount, pickAccountName(item.account, defaultAccountName));
    if (!from || !to) {
      throw new Error("转账缺少转出/转入账户");
    }
  }

  const shouldUseDoubleEntry =
    item.type === "transfer" ||
    (item.type === "investment" && !!item.fromAccount && !!item.toAccount);

  const amountAbs = Number.isFinite(item.amount) ? Math.abs(item.amount) : 0;

  if (shouldUseDoubleEntry) {
    const fromAccountName = normalizeAccountCell(item.fromAccount);
    const toAccountName = pickAccountName(item.toAccount, pickAccountName(item.account, defaultAccountName));
    const transferAccountOptions = item.type === "transfer"
      ? { ...options, autoCreateAccounts: false }
      : options;
    // 财智活动类型前缀（信用卡还款|X → 信用卡、网贷收回|X → 贷款）决定对向侧账户类型；
    // transferDirection=in 时对向在 from 侧，=out 时对向在 to 侧。
    const counterKindHint = item.type === "transfer"
      ? importCounterKindFromCategory(item.category)
      : null;
    const fromKindHint = item.transferDirection === "in" ? counterKindHint ?? undefined : undefined;
    const toKindHint = item.transferDirection === "out" ? counterKindHint ?? undefined : undefined;

    const [fromAccountId, toAccountId] = await Promise.all([
      ensureAccountId(tx, householdId, fromAccountName, undefined, transferAccountOptions, fromKindHint, true),
      ensureAccountId(tx, householdId, toAccountName, undefined, transferAccountOptions, toKindHint, true),
    ]);
    if (item.type === "transfer" && (!fromAccountId || !toAccountId)) {
      throw new Error("转账账户未匹配，不能导入");
    }

    const fromStatementMonth = await statementMonthForAccountId(tx, fromAccountId, confirmDate, lookupCache);
    const [fromCurrencyMeta, toCurrencyMeta] = await Promise.all([
      accountCurrencyMeta(tx, fromAccountId, lookupCache),
      accountCurrencyMeta(tx, toAccountId, lookupCache),
    ]);
    const transactionCurrency = item.type === "transfer" && fromCurrencyMeta && toCurrencyMeta
      ? resolveSameCurrencyTransfer(fromCurrencyMeta, toCurrencyMeta)
      : normalizeCurrency(fromCurrencyMeta?.currency ?? toCurrencyMeta?.currency);

    // For investment type, query account kinds to determine fund fields
    let fundCode: string | null = null;
    let investAccId: string | null = null;
    let investAccName: string | null = null;

    if (item.type === "investment") {
      const rawText = item.rawText ?? "";
      const fundCodeMatch = rawText.match(/\b(\d{6})\b/);
      fundCode = fundCodeMatch ? fundCodeMatch[1] : null;
      const fromAccKind: any = await tx.account.findUnique({ where: { id: fromAccountId! } });
      const toAccKind: any = await tx.account.findUnique({ where: { id: toAccountId! } });
      const isFromInvest = fromAccKind?.kind === "investment";
      const isToInvest = toAccKind?.kind === "investment";
      investAccId = isToInvest ? toAccountId : isFromInvest ? fromAccountId : null;
      investAccName = isToInvest ? toAccountName : isFromInvest ? fromAccountName : null;
    }

    const txRecord = await tx.txRecord.create({
      data: {
        type: item.type as any,
        date,
        postedAt: confirmDate,
        amount: -amountAbs,
        accountId: fromAccountId ?? undefined,
        accountName: fromAccountName || "未识别账户",
        toAccountId: investAccId || toAccountId || undefined,
        toAccountName: investAccName || toAccountName || "未识别账户",
        householdId,
        note,
        confirmDate: item.postedDate ? confirmDate : undefined,
        counterpartyInstitutionId: counterpartyInstitution.id,
        counterpartyInstitutionName: counterpartyInstitution.name,
        statementMonth: fromStatementMonth ?? undefined,
        importBatchId: options.importBatchId ?? undefined,
        source: options.importBatchId ? "statement_import" : "manual",
        entryOrigin: options.importBatchId ? ENTRY_ORIGIN_EMAIL_IMPORT : ENTRY_ORIGIN_EXCEL_IMPORT,
        currency: transactionCurrency,
      } as any,
    });

    // 账单 CSV 的「标签」列：不再在行内逐条找/建（每行 3-5 次查询），
    // 由 POST 主循环收集 entryId 后整批一次解析 + 一次 createMany（2026-11-04 提速）。
    return txRecord;
  }

  const accountName = pickAccountName(item.account, defaultAccountName);
  const [accountId, category] = await Promise.all([
    ensureAccountId(tx, householdId, accountName, meta, options),
    resolveCategorySnapshotCached(tx, householdId, {
      categoryName: item.category,
      type: item.type === "income" ? "income" : item.type === "expense" ? "expense" : null,
    }, lookupCache),
  ]);
  if (!accountId) {
    throw new Error("Account is required and must match an existing account");
  }
  const statementMonth = await statementMonthForAccountId(tx, accountId, confirmDate, lookupCache);
  const currencyMeta = await accountCurrencyMeta(tx, accountId, lookupCache);
  // Settlement facts from the bank statement row: keep the original foreign
  // spend when it differs from the posted (local) amount.
  const effectiveRecordCurrency = normalizeCurrency(currencyMeta?.currency) || "CNY";
  const rowCurrency = normalizeCurrency(item.currency ?? "");
  const rowCurrencyIsForeign = Boolean(rowCurrency && rowCurrency !== effectiveRecordCurrency);
  const itemOriginalCurrency = normalizeCurrency(item.originalCurrency ?? "") || (rowCurrencyIsForeign ? rowCurrency : "");
  const itemOriginalAmount = Number.isFinite(item.originalAmount) && item.originalAmount
    ? Math.abs(item.originalAmount)
    : (rowCurrencyIsForeign && Number.isFinite(item.amount) && item.amount ? Math.abs(item.amount) : null);
  const settlementCurrency = itemOriginalCurrency && itemOriginalCurrency !== effectiveRecordCurrency ? itemOriginalCurrency : null;

  const inflowAbs = Number.isFinite(item.inflow) ? Math.abs(item.inflow ?? 0) : 0;
  const outflowAbs = Number.isFinite(item.outflow) ? Math.abs(item.outflow ?? 0) : 0;
  const isExpenseRefund = item.type === "expense" && inflowAbs > 0 && outflowAbs <= 0;
  const sign = item.type === "income" || isExpenseRefund ? 1 : -1;
  const useRowCurrencyAsOriginal = rowCurrencyIsForeign && !item.originalCurrency && (item.type === "expense" || item.type === "income");
  const settlementAmount = settlementCurrency && itemOriginalAmount && (useRowCurrencyAsOriginal || Math.abs(itemOriginalAmount - amountAbs) > 0.005)
    ? (useRowCurrencyAsOriginal ? sign : -1) * itemOriginalAmount
    : null;
  const amount = sign * (useRowCurrencyAsOriginal ? 0 : (amountAbs || inflowAbs || outflowAbs));

  // For investment type, query account kind to determine fund fields
  let fundCode: string | null = null;
  let isInvestAccount = false;
  let investAccountName: string | null = null;

  if (item.type === "investment" && accountId) {
    const rawText = item.rawText ?? "";
    const fundCodeMatch = rawText.match(/\b(\d{6})\b/);
    fundCode = fundCodeMatch ? fundCodeMatch[1] : null;
    const acc = await tx.account.findUnique({ where: { id: accountId }, select: { kind: true, name: true } });
    isInvestAccount = acc?.kind === "investment";
    investAccountName = acc?.name ?? null;
  }

  const txRecord = await tx.txRecord.create({
    data: {
      type: item.type as any,
      date,
      postedAt: confirmDate,
      amount,
      accountId: accountId ?? "",
      accountName: currencyMeta?.name || accountName || "未识别账户",
      categoryId: category?.id ?? null,
      categoryName: category?.name ?? null,
      toAccountId: isInvestAccount ? accountId : null,
      toAccountName: isInvestAccount ? investAccountName : null,
      householdId,
      note,
      confirmDate: item.postedDate ? confirmDate : undefined,
      counterpartyInstitutionId: counterpartyInstitution.id,
      counterpartyInstitutionName: counterpartyInstitution.name,
      statementMonth,
      importBatchId: options.importBatchId ?? undefined,
      source: options.importBatchId ? "statement_import" : "manual",
      entryOrigin: options.importBatchId ? ENTRY_ORIGIN_EMAIL_IMPORT : ENTRY_ORIGIN_EXCEL_IMPORT,
      currency: normalizeCurrency(currencyMeta?.currency),
      originalCurrency: settlementCurrency,
      originalAmount: settlementAmount,
    },
  });

  if (item.categoryUserEdited && category?.id && category.name && (item.type === "income" || item.type === "expense")) {
    await upsertStatementCategoryRuleFromTx(tx, {
      householdId,
      type: item.type,
      categoryId: category.id,
      categoryName: category.name,
      counterpartyInstitutionName: counterpartyInstitution.name,
      paymentChannelName: null,
      source: "user_statement_preview_edit",
      note,
    });
  }

  if (item.institutionUserEdited && counterpartyInstitution.id && counterpartyInstitution.name) {
    await upsertStatementInstitutionRuleFromUserEdit(tx, {
      householdId,
      institutionId: counterpartyInstitution.id,
      institutionName: counterpartyInstitution.name,
      keyword: sourceKeywordForInstitutionLearning(item),
      transactionType: item.type === "income" || item.type === "expense" ? item.type : "any",
      source: "user_statement_preview_institution_edit",
    });
  }

  return txRecord;
}

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: corsHeaders() });
}

/** 余额校准支持的账户类型（与 /api/v1/accounts/balance-reconcile 一致）。 */
const BALANCE_RECONCILABLE_ACCOUNT_KINDS = [
  AccountKind.cash,
  AccountKind.bank_debit,
  AccountKind.ewallet,
  AccountKind.settlement,
  AccountKind.loan,
];

/** 余额校准锚点日期：当天 23:59:59（与余额校准接口一致，锚点位于当天末尾）。 */
function parseBalanceReconcileDate(value: string | undefined, timeZone: string): Date {
  const raw = String(value ?? "").trim();
  const match = raw.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  // 与余额校准接口一致：UTC 口径的当天末尾，不能本地构造。
  if (match) return new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]), 23, 59, 59, 999));
  const today = businessTodayUtcStart(timeZone);
  return new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate(), 23, 59, 59, 999));
}

/**
 * POST /api/v1/statement/import
 * Import parsed transaction items from bill recognition, quick add, or credit-card mail.
 *
 * Body: { items, defaultAccountName?, autoCreateAccounts?, createLiabilityAccounts?,
 * forceCreateOwnedMoneyAccounts?, mailSource? }
 * - item.type is one of expense/income/transfer/investment.
 * - item.amount is the absolute display amount for statement-import callers.
 * - item.inflow/item.outflow may carry account-side direction. For an original-spend
 *   refund, send { type: "expense", amount, inflow: amount } so the row offsets the
 *   original expense category while increasing the account balance.
 * - item.categoryUserEdited=true means the user manually changed the preview
 *   category; only these confirmed income/expense rows are learned into
 *   statement category rules and mirrored into
 *   statement_recognition_rules(targetType="category").
 * - item.institutionUserEdited=true means the user manually filled/selected
 *   a counterparty institution; only values that match the Institution table
 *   are saved and learned. Unmatched institutions are left blank.
 * - transfer rows use fromAccount/toAccount and may carry transferDirection.
 *   Both sides must resolve to an account. With createLiabilityAccounts=true, the
 *   settlement-account naming pattern may create/reuse the needed Counterparty
 *   and account. With forceCreateOwnedMoneyAccounts=true, unmatched cash/debit/
 *   e-wallet/fund investment account text that names an existing owner may create that account.
 *   Incomplete or otherwise unmatched transfers are skipped.
 * - item._meta may carry statementAmount, statementPeriodStart,
 *   statementPeriodEnd, statementDueDate, and creditLimit from a bank statement.
 *
 * Returns: { ok: true, createdCount, skippedCount, ids, importBatchId?, lockedStatementBills?, createdAccounts?, errors }
 * - lockedStatementBills items may include amount, periodStart, periodEnd, and dueDate.
 */
/**
 * account-id: 是预览里选中的账户 id，服务端不能无条件信任它：
 * 原始账户文本写明所有人时，必须与选中账户的归属一致，否则
 * 带所有人前缀的「XX·支付宝·余额宝」会整批落到另一个人名下的余额宝。
 */
async function findImportAccountIdentityConflict(items: ParsedItem[], householdId: string): Promise<string | null> {
  const refs = items.flatMap((item) => [
    { value: item.account, original: item.importSourceAccount || item.importSourceStatementAccount, label: "账户" },
    { value: item.fromAccount, original: item.importSourceFromAccount, label: "转出账户" },
    { value: item.toAccount, original: item.importSourceToAccount, label: "转入账户" },
  ]).flatMap(({ value, original, label }) => {
    const id = value ? parseImportAccountId(String(value).trim()) : null;
    if (!id || !original) return [];
    return [{ id, original: String(original).trim(), label }];
  });
  if (refs.length === 0) return null;
  const [accounts, groups] = await Promise.all([
    prisma.account.findMany({
      where: { householdId, id: { in: Array.from(new Set(refs.map((ref) => ref.id))) } },
      select: {
        id: true,
        name: true,
        AccountGroup: {
          select: { name: true, Institution: { select: { name: true, shortName: true } } },
        },
      },
    }),
    prisma.accountGroup.findMany({
      where: { householdId },
      select: { name: true, Institution: { select: { name: true, shortName: true } } },
    }),
  ]);
  const ownerNames = Array.from(new Set(groups.flatMap((group) => ownerNamesFromAccountGroup(group))));
  const byId = new Map(accounts.map((account) => [account.id, account]));
  for (const ref of refs) {
    const selected = byId.get(ref.id);
    if (!selected) continue;
    const inferred = inferImportOwnerKeysFromText(ref.original, ownerNames);
    const selectedOwnerKeys = ownerNamesFromAccountGroup(selected.AccountGroup).map(normalizeImportAccountMatchKey);
    if (inferred.length > 0 && selectedOwnerKeys.length > 0 && !inferred.some((key) => selectedOwnerKeys.includes(key))) {
      return `${ref.label}「${selected.name}」的归属与导入原始账户「${ref.original}」不一致，请重新选择匹配账户`;
    }
  }
  return null;
}

export async function POST(req: Request) {
  const currentUser = await getCurrentUser();
  if (!currentUser && !requireApiKey(req).ok) {
    return NextResponse.json(
      { ok: false, code: "UNAUTHORIZED", error: "未授权" },
      { status: 401, headers: corsHeaders() },
    );
  }

  const body = (await req.json().catch(() => null)) as null | {
    items?: unknown;
    defaultAccountName?: unknown;
    autoCreateAccounts?: unknown;
    createLiabilityAccounts?: unknown;
    forceCreateOwnedMoneyAccounts?: unknown;
    mailSource?: unknown;
    balanceAdjustments?: unknown;
    isLastBatch?: unknown;
    skipUndoRegistration?: unknown;
  };

  const parse = z
    .object({
      items: z.array(ParsedItemSchema).min(1),
      defaultAccountName: z.string().optional(),
      autoCreateAccounts: z.boolean().optional().default(true),
      createLiabilityAccounts: z.boolean().optional().default(false),
      forceCreateOwnedMoneyAccounts: z.boolean().optional().default(false),
      mailSource: MailSourceSchema.optional(),
      // 客户端把导入拆成 10 批顺序提交。余额重算只在
      // 末批做一次 —— 每批都算会把同一批账户的流水重复扫 10 遍。缺省为 true：单次
      // 调用方（邮件导入、脚本）不传这个字段，也必须重算。
      isLastBatch: z.boolean().optional().default(true),
      // Excel 分批导入由前端在 10 批结束后汇总登记唯一一条撤销记录；单请求调用方
      // （邮件导入、脚本）不传这个字段，由服务端登记，同样一次确认一条。
      skipUndoRegistration: z.boolean().optional().default(false),
      balanceAdjustments: z
        .array(
          z.object({
            date: z.string().optional(),
            balance: z.number().finite(),
          }),
        )
        .optional()
        .default([]),
    })
    .safeParse(body);
  if (!parse.success) {
    return NextResponse.json(
      { ok: false, code: "INVALID_ITEMS_FORMAT", error: "items 格式不正确" },
      { status: 400, headers: corsHeaders() },
    );
  }

  const items = parse.data.items;
  const defaultAccountName = parse.data.defaultAccountName;
  const options: ImportOptions = {
    autoCreateAccounts: parse.data.autoCreateAccounts,
    createLiabilityAccounts: parse.data.createLiabilityAccounts,
    forceCreateOwnedMoneyAccounts: parse.data.forceCreateOwnedMoneyAccounts,
    createdAccounts: [],
    lookupCache: createStatementImportLookupCache(),
  };
  const undoScope = await getHouseholdScope();
  const { householdId } = undoScope;
  await normalizeDefaultCategoryHierarchyForHousehold(prisma, householdId);
  const identityConflict = await findImportAccountIdentityConflict(items, householdId);
  if (identityConflict) {
    return NextResponse.json(
      { ok: false, code: "ACCOUNT_IDENTITY_CONFLICT", error: identityConflict },
      { status: 400, headers: corsHeaders() },
    );
  }

  const created: { id: string }[] = [];
  const touchedAccountIds = new Set<string>();
  const errors: Array<{ index: number; rawText: string; error: string }> = [];
  const statementBillLocks: StatementBillLock[] = [];
  const mailSource = parse.data.mailSource;
  // 账单期金额锁定只认「完整的邮件账单导入」：mailSource 标识邮件账单，且该行必须带
  // 本期应还金额（summary 完整解析才拿得到）。Excel / 手工上传文件（含 PDF/CSV）没有
  // 完整账单摘要，无法确定本期应还金额，不能写入 BillOverride / 锁账期。
  const canLockStatementBill = (item: ParsedItem) =>
    Boolean(mailSource)
    && (Number.isFinite(item._meta?.statementAmount) || (item._meta?.statementSummaries?.length ?? 0) > 0);
  const statementFingerprint = mailSource ? buildStatementFingerprint(items, defaultAccountName) : "";
  let importBatchId: string | null = null;

  // 重复交易只在导入前的 /api/v1/statement/import/duplicates 判一次（按日期整组比对
  // 笔数与金额）；导入接口不再自带第二套「账单期内手工记录」覆盖逻辑。

  if (mailSource) {
    const mailHash = normalizeHash(mailSource.hash);
    const importBatch = await prisma.importBatch.create({
      data: {
        source: "credit_bill_mail",
        note: buildMailImportNote(mailSource),
        rawText: JSON.stringify({
          emailAccountId: mailSource.emailAccountId,
          uid: mailSource.uid,
          mailHash,
          statementFingerprint,
          subject: mailSource.subject ?? "",
          from: mailSource.from ?? "",
          date: mailSource.date ?? "",
        }),
        householdId,
      },
      select: { id: true },
    });
    importBatchId = importBatch.id;
    options.importBatchId = importBatch.id;
  }

  // 账单「标签」列批量化：行内只收集 entryId + 名称，循环结束后整批一次找/建标签、
  // 一次 createMany 挂 EntryTag（原先每行 3-5 次查询，400 行实测 ~29ms/行）。
  const pendingTagLinks: Array<{ entryId: string; names: string[] }> = [];
  const pushCreatedRecord = (item: ParsedItem, createdRecord: { id: string; accountId: string | null; toAccountId: string | null }) => {
    created.push({ id: createdRecord.id });
    if (item.tags && item.tags.trim()) {
      pendingTagLinks.push({ entryId: createdRecord.id, names: parseTagNamesInput(item.tags) });
    }
    if (createdRecord.accountId) touchedAccountIds.add(createdRecord.accountId);
    if (createdRecord.toAccountId) touchedAccountIds.add(createdRecord.toAccountId);
  };

  // 批量快路径（2026-11-04 用户：「不用一行一行的添加」）：普通支出/收入/转账行预热缓存后
  // 整批 createManyAndReturn 一次插入（返回 id，标签仍整批挂）。投资行走原逐行路径。
  // 2026-12-10：把「用户改过分类/机构」的普通行也纳入批量（以前整批逐行 create 是导入慢的
  // 主因），两个学习规则副作用改在插入后补做（applyUserEditLearningRules）。
  // 关键：预热/构造逐行隔离 —— 单行解析失败只把该行退回慢路径，不再从 0 整批回退；
  // 只有整块 createManyAndReturn 一条语句失败（=整块未插入）时才把该块整体退回逐行。
  // 邮件账单（mailSource）同样走快路径：行数据与逐行分支 1:1。
  const slowIdx: number[] = [];
  {
    const fastIdx: number[] = [];
    for (let i = 0; i < items.length; i++) (canFastPathItem(items[i]) ? fastIdx : slowIdx).push(i);
    if (fastIdx.length > 0) {
      const FAST_CHUNK = 500;
      for (let start = 0; start < fastIdx.length; start += FAST_CHUNK) {
        const chunk = fastIdx.slice(start, start + FAST_CHUNK);
        const datas: Record<string, unknown>[] = [];
        const chunkIdx: number[] = [];
        for (const i of chunk) {
          const item = items[i];
          try {
            if (item.type === "transfer") {
              // 转账两侧账户/账单月/币种解析都走同一个 lookupCache，逐行只剩纯 JS。
              datas.push(await buildTransferData(prisma, householdId, item, defaultAccountName, options));
              chunkIdx.push(i);
              continue;
            }
            // 预热缓存：账户/机构/分类按去重键各查一次，随后每行 0 次查询。
            await resolveInstitution(prisma, householdId, item.institution, options.lookupCache);
            await ensureAccountId(prisma, householdId, pickAccountName(item.account, defaultAccountName), item._meta, options);
            await resolveCategorySnapshotCached(prisma, householdId, {
              categoryName: item.category,
              type: item.type === "income" ? "income" : item.type === "expense" ? "expense" : null,
            }, options.lookupCache);
            datas.push(await buildPlainExpenseIncomeData(prisma, householdId, item, defaultAccountName, options));
            chunkIdx.push(i);
          } catch {
            // 单行解析/建账户失败：交给下方慢路径逐行处理并回报该行错误，不影响本块其它行。
            slowIdx.push(i);
          }
        }
        if (datas.length === 0) continue;

        let inserted: Array<{ id: string }>;
        try {
          inserted = await prisma.txRecord.createManyAndReturn({
            data: datas as any,
            select: { id: true },
          });
        } catch {
          // 整块一条语句失败 = 这一块一行都没插入，安全地整块退回逐行（保留逐行错误上报）。
          for (const i of chunkIdx) slowIdx.push(i);
          continue;
        }
        inserted.forEach((row: { id: string }, k: number) => {
          const item = items[chunkIdx[k]];
          // 转账的 toAccountId 也要报给客户端（否则对手账户余额不刷新），与逐行分支一致。
          pushCreatedRecord(item, {
            id: row.id,
            accountId: (datas[k].accountId as string) ?? null,
            toAccountId: (datas[k].toAccountId as string) ?? null,
          });
        });
        // 账单期锁定与插库解耦：插入是整批一条语句，锁只按「账户 + 账单月」去重后由
        // lockImportedStatementBills 统一 upsert；学习规则只对 edited 行补做。
        // 非邮件导入（canLockStatementBill=false）不落任何锁；这两步在行已插入
        // 之后，失败只记日志，不能让整个导入 500（否则数据已入库却报错）。
        for (let k = 0; k < chunkIdx.length; k += 1) {
          const item = items[chunkIdx[k]];
          try {
            if (canLockStatementBill(item)) {
              const statementBillLock = await statementBillLockForImportedRecord(prisma, householdId, item, {
                accountId: (datas[k].accountId as string) ?? null,
                toAccountId: (datas[k].toAccountId as string) ?? null,
              }, options.lookupCache);
              if (statementBillLock.length > 0) statementBillLocks.push(...statementBillLock);
            }
            await applyUserEditLearningRules(prisma, householdId, item, datas[k]);
          } catch (error) {
            console.warn("Failed to compute statement bill lock / learning rule after bulk import:", error);
          }
        }
      }
    }
  }

  for (const i of slowIdx) {
    const item = items[i];
    try {
      const createdRecord = await createTransactionFromItem(prisma, householdId, item, defaultAccountName, options);
      pushCreatedRecord(item, createdRecord);
      if (canLockStatementBill(item)) {
        const statementBillLock = await statementBillLockForImportedRecord(prisma, householdId, item, {
          accountId: createdRecord.accountId,
          toAccountId: createdRecord.toAccountId,
        }, options.lookupCache);
        if (statementBillLock.length > 0) statementBillLocks.push(...statementBillLock);
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : "导入失败";
      errors.push({ index: i, rawText: item.rawText, error: msg });
    }
  }

  {
    const allTagNames = [...new Set(pendingTagLinks.flatMap((link) => link.names))];
    if (allTagNames.length > 0) {
      const existingTags = await prisma.tag.findMany({
        where: { name: { in: allTagNames }, ...readableTagWhere(householdId) },
        select: { id: true, name: true },
      });
      const tagIdByName = new Map(existingTags.map((tag) => [tag.name, tag.id]));
      for (const name of allTagNames) {
        if (!tagIdByName.has(name)) {
          const createdTag = await prisma.tag.create({ data: { name, householdId } });
          tagIdByName.set(name, createdTag.id);
        }
      }
      const pairs = new Map<string, { entryId: string; tagId: string }>();
      for (const link of pendingTagLinks) {
        for (const name of link.names) {
          const tagId = tagIdByName.get(name);
          if (tagId) pairs.set(`${link.entryId}:${tagId}`, { entryId: link.entryId, tagId });
        }
      }
      if (pairs.size > 0) {
        await prisma.entryTag.createMany({ data: [...pairs.values()] });
      }
    }
  }

  // 财智「余额调整」→ 余额校准：把指定日期的账户余额校正为目标值。
  // 只对可校准账户（现金/借记卡/电子零钱/往来款/贷款）生效；同账户同日期已存在校准锚点时跳过（幂等）。
  const appliedBalanceAdjustments: Array<{ accountId: string; date: string; balance: number; entryId: string }> = [];
  // 只有「本次新建」的余额校准锚点才属于可撤销的新增行；复用已有锚点不能进撤销快照，
  // 否则撤销导入会把导入前就存在的行删掉。
  const createdAnchorIds: string[] = [];
  if (parse.data.balanceAdjustments.length > 0) {
    const targetAccountName = defaultAccountName ?? "";
    const targetAccountId = targetAccountName
      ? await ensureAccountId(prisma, householdId, targetAccountName, undefined, {
          ...options,
          autoCreateAccounts: false,
          createLiabilityAccounts: false,
          forceCreateOwnedMoneyAccounts: false,
        })
      : null;
    const targetAccount = targetAccountId
      ? await prisma.account.findFirst({
          where: { id: targetAccountId, householdId, kind: { in: BALANCE_RECONCILABLE_ACCOUNT_KINDS }, isPlaceholder: { not: true } },
          select: { id: true, name: true },
        })
      : null;
    if (targetAccount) {
      for (const adjust of parse.data.balanceAdjustments) {
        const balance = Number(adjust.balance);
        if (!Number.isFinite(balance)) continue;
        const adjustDate = parseBalanceReconcileDate(adjust.date, await getHouseholdTimeZone(householdId));
        const existing = await prisma.txRecord.findFirst({
          where: {
            householdId,
            accountId: targetAccount.id,
            source: BALANCE_RECONCILE_SOURCE,
            date: adjustDate,
            deletedAt: null,
          },
          select: { id: true },
        });
        if (existing) {
          appliedBalanceAdjustments.push({ accountId: targetAccount.id, date: adjustDate.toISOString().slice(0, 10), balance, entryId: existing.id });
          continue;
        }
        const anchor = await prisma.txRecord.create({
          data: {
            householdId,
            type: TransactionType.income,
            date: adjustDate,
            amount: 0,
            accountId: targetAccount.id,
            accountName: targetAccount.name,
            categoryName: "\u4f59\u989d\u6821\u51c6",
            source: BALANCE_RECONCILE_SOURCE,
            toNote: encodeBalanceReconcileTarget(balance),
            importBatchId,
          },
          select: { id: true },
        });
        appliedBalanceAdjustments.push({ accountId: targetAccount.id, date: adjustDate.toISOString().slice(0, 10), balance, entryId: anchor.id });
        createdAnchorIds.push(anchor.id);
        touchedAccountIds.add(targetAccount.id);
      }
      // 校准账户已并入 touchedAccountIds，由下方「末批统一重算」兜底，这里不再单独算
      // （避免同一账户重算两遍）。
    }
  }

  const lockedStatementBills = statementBillLocks.length > 0
    ? await lockImportedStatementBills(prisma, statementBillLocks)
    : [];

  // 导入结束后对全部受影响账户做一次余额重算。
  //
  // 为什么必须做：顶部/侧边栏的「上余额」读的是 Account.balance 存储列
  // （getMaintainedAccountBalances 只回读，不现算），而导入只写 TxRecord。
  // 不重算的话，余额要等 system-task 的后台全量重算轮到它才追上 ——
  // 用户看到的就是「导入完了余额还是旧的」。明细页行内的「左余额」由明细接口
  // 现算（截断在余额锚点），不需要重算，但需要客户端重新取数。
  let recalculatedAccountCount = 0;
  if (touchedAccountIds.size > 0) {
    if (parse.data.isLastBatch) {
      for (const accountId of touchedAccountIds) {
        const saved = await recalcAndSaveAccountBalance(accountId).catch((error) => {
          console.error("Failed to recalculate balance after statement import:", error);
          return false;
        });
        if (saved) recalculatedAccountCount += 1;
      }
    } else {
      // 非末批：流水已经落库，但不能假定后面一定还有一批提交成功的「末批」。
      // 上传中断、最后一批校验失败、用户关页面都会让账户永远等不到重算，而旧的
      // 后台任务只从「已算到哪天」往后推，看不见这批补录的历史行——余额就永久
      // 停在导入前的值。这里统一标脏，交给后台全量重算，末批再直接算一遍。
      await markAccountBalancesDirty(touchedAccountIds);
    }
  }

  // 信用卡周期缓存重算要扫该卡全部历史流水：客户端一次导入拆成 10 批，
  // 每批都全量重算等于把同一份账单算 10 遍（实测单卡 2000 行是秒级）。
  // 非末批只失效缓存（下次读取时按需重算），末批再全量算一次把最终结果落稳。
  if (parse.data.isLastBatch) {
    await refreshCreditCardCycleCachesForAccountIds({
      householdId,
      accountIds: touchedAccountIds,
    }).catch((error) => {
      console.error("Failed to refresh credit-card cycles after statement import:", error);
    });
  } else {
    await invalidateCreditCardCycleCacheForAccountIds(touchedAccountIds);
  }

  if (importBatchId && created.length === 0) {
    await prisma.importBatch.delete({ where: { id: importBatchId } }).catch(() => null);
    importBatchId = null;
  }

  // Client-side handles page refresh
  revalidateAfterTxChange();

  // 一次「确认导入」= 一条撤销记录。Excel 的 10 个分批请求由前端汇总后统一登记，
  // 这里跳过；单请求导入（邮件 / 脚本）直接登记，仍只写一条。登记失败不影响已落账结果。
  if (!parse.data.skipUndoRegistration) {
    try {
      const undo = await prepareCreatedEntryUndo(prisma, householdId, [
        ...created.map((row) => row.id),
        ...createdAnchorIds,
      ]);
      if (undo) {
        await saveEntryUndo(prisma, undoScope, undo, "batch_create", `导入 ${undo.entryIds.length} 条明细`);
      }
    } catch (error) {
      console.error("[statement-import] failed to register undo", error);
    }
  }

  return NextResponse.json({
    ok: true,
    createdCount: created.length,
    skippedCount: errors.length,
    ids: created.map((t) => t.id),
    createdAnchorIds,
    importBatchId,
    // 本次导入真正碰过的账户（含转账对手账户、余额校准账户）。客户端必须拿它去
    // 触发刷新 —— 只刷「当前打开的那个账户」会漏掉对手账户的余额。
    accountIds: Array.from(touchedAccountIds),
    recalculatedAccountCount,
    lockedStatementBills: lockedStatementBills.map((lock) => ({
      accountId: lock.storageAccountId,
      billAccountIds: lock.billAccountIds,
      statementMonth: lock.statementMonth,
      amount: lock.amount,
      periodStart: formatDateUtc(lock.periodStart),
      periodEnd: formatDateUtc(lock.periodEnd),
      dueDate: formatDateUtc(lock.dueDate),
    })),
    createdAccounts: options.createdAccounts ?? [],
    balanceAdjustments: appliedBalanceAdjustments,
    errors,
  }, { headers: corsHeaders() });
}
