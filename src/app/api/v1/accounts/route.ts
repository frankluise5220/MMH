import { NextRequest, NextResponse } from "next/server";
import { AccountKind, TransactionType, type Prisma } from "@prisma/client";
import { prisma } from "@/lib/db/prisma";
import { parseSettlementAgreementInput, upsertSettlementAgreementForAccount } from "@/lib/server/settlement-agreement";
import { formatDateUtc, parseDateInputToUtc, toNumber, todayDateBusinessYmd } from "@/lib/date-utils";
import { getHouseholdScope } from "@/lib/server/household-scope";
import { getHouseholdTimeZone } from "@/lib/server/household-preferences";
import { resolveLoanCategoryForWrite } from "@/lib/server/loan-category";
import { isAdmin } from "@/lib/server/auth";
import { getApiHouseholdScope } from "@/lib/server/api-auth";
import { verifySensitiveOperationPassword } from "@/lib/server/sensitive-operation-auth";
import { getOrCreateDefaultAccountGroupId } from "@/lib/server/account-group-default";
import { normalizeFundUnitsDecimals } from "@/lib/fund/unit-precision";
import { resolveTradingCalendarForAccount } from "@/lib/fund/trading-calendar";
import { ACCOUNT_PRODUCT_TYPES_ACCEPTED, supportsCostBasisMethod } from "@/lib/investment-config";
import {
  getCreditBillAccountIds,
  getCreditCardInstitutionDefaults,
  normalizeAccountCardRole,
  normalizeCreditBillMode,
  normalizeCreditBillingDayTxPeriod,
  syncCreditCardInstitutionSettings,
  unifyConsolidatedBillModeForAccount,
} from "@/lib/server/credit-card-institution-settings";
import { invalidateCreditCardCycleCacheForAccountIds } from "@/lib/server/credit-card-cycle-cache";
import {
  canChangeAccountKindWithRecords,
  defaultAllowForeignCurrency,
  isDepositAccount,
  isPureInvestmentAccount,
  normalizeUserFacingAccountKind,
  resolveRequestedUserFacingAccountKind,
  supportsMultiCurrencyHierarchy,
} from "@/lib/account-kind-utils";
import { computeInvestBalances } from "@/lib/invest-balance";
import { computeInsuranceAccountDisplayBalances } from "@/lib/insurance/balance";
import { getMaintainedAccountBalances, recalcAndSaveAccountBalance } from "@/lib/server/account-balance";
import {
  CREDIT_CARD_MAX_REPAYMENT_OFFSET_DAYS,
  CREDIT_CARD_MONTH_END_BILLING_DAY,
} from "@/lib/credit/billing";
import { loadCreditCardBillGroupBalances } from "@/lib/server/credit-card-display-balance";
import {
  accountSupportsNumberMasked,
  assertAccountIdentityUnique,
  isAccountIdentityUniqueError,
} from "@/lib/server/account-identity-unique";
import { revalidateAfterSettingsChange } from "@/lib/server/revalidate";
import {
  WALLET_LINKED_FUND_ERROR,
  WalletLinkedFundError,
  bindWalletLinkedFundSegment,
  closeWalletLinkedFundSegment,
} from "@/lib/server/wallet-linked-fund-periods";
import { recalcStockPositions } from "@/lib/stock/recalcPosition";
import { recalcFundPositions } from "@/lib/fund/recalcPosition";
import { logger } from "@/lib/logger";
import { BALANCE_INITIALIZATION_SOURCE, encodeBalanceReconcileTarget } from "@/lib/balance-reconcile";
import { ensureBrokerageCashAccountForStockAccount } from "@/lib/server/brokerage-cash-account";
import {
  ACCOUNT_INSTITUTION_REQUIRED_ERROR,
  ACCOUNT_INSTITUTION_TYPE_ERROR,
  STOCK_ACCOUNT_INSTITUTION_ERROR,
  accountInstitutionTypeIsAllowed,
  accountRequiresInstitution,
  isStockAccountInstitutionType,
  isStockInvestmentAccount,
} from "@/lib/account-institution-rules";
import { normalizeCurrency } from "@/lib/currency";
import { recomputeAggregateAccountBalance } from "@/lib/server/account-hierarchy";
import { normalizeFixedAssetType } from "@/lib/fixed-asset";
import { normalizeLiabilityDirection } from "@/lib/liability";
import { normalizeLoanType } from "@/lib/loan-type";
import { getHouseholdBaseCurrency } from "@/lib/server/fx-rates";
import {
  discardCreditBillStorageArtifacts,
  ensureInitialCreditCardBillingDayRules,
  loadCreditCardBillingRuleState,
  loadExistingCreditBillGroupSettings,
  migrateCreditBillStorageAccount,
  recordCreditCardBillingDayChange,
  seedCreditCardRepaymentIntoRules,
  syncCreditCardBillingDaysFromRules,
} from "@/lib/server/credit-card-billing-day-rules";
import {
  ensureInitialCreditCardCreditLimitRule,
  normalizeCreditLimitAmount,
  recordCreditCardCreditLimitChange,
  syncCreditCardCreditLimitsFromRules,
} from "@/lib/server/credit-card-credit-limit-rules";

export const runtime = "nodejs";

const costBasisMethods = ["moving_avg", "fifo", "lifo"] as const;

function normalizeFundProductType(raw: unknown) {
  const value = String(raw ?? "").trim();
  // 用接受列表（含已收口的 advisor）：残留投顾账户编辑时不能被静默转成 fund。
  return ACCOUNT_PRODUCT_TYPES_ACCEPTED.includes(value as (typeof ACCOUNT_PRODUCT_TYPES_ACCEPTED)[number]) ? value : "fund";
}

function normalizeCostBasisMethod(raw: unknown) {
  const value = String(raw ?? "").trim();
  return costBasisMethods.includes(value as (typeof costBasisMethods)[number]) ? value : "moving_avg";
}

function parseDay(raw: unknown) {
  if (raw === undefined) return undefined;
  const s = String(raw ?? "").trim();
  if (!s) return null;
  const n = Number(s);
  if (!Number.isInteger(n) || n < 1 || n > 31) return undefined;
  return n;
}

function parseBillingDay(raw: unknown) {
  if (raw === undefined) return undefined;
  const s = String(raw ?? "").trim().toLowerCase();
  if (s === "month_end" || s === "last_day" || s === "end_of_month") {
    return CREDIT_CARD_MONTH_END_BILLING_DAY;
  }
  return parseDay(raw);
}

function parseRepaymentOffsetDays(raw: unknown) {
  if (raw === undefined) return undefined;
  const s = String(raw ?? "").trim();
  if (!s) return null;
  const n = Number(s);
  if (!Number.isInteger(n) || n < 0 || n > CREDIT_CARD_MAX_REPAYMENT_OFFSET_DAYS) return undefined;
  return n;
}

function normalizeRepaymentDayMode(raw: unknown, fallbackOffsetDays?: number | null) {
  const value = String(raw ?? "").trim();
  if (value === "offset") return "offset";
  if (value === "fixed") return "fixed";
  return fallbackOffsetDays != null ? "offset" : "fixed";
}

function parseDateOnly(raw: unknown) {
  const value = String(raw ?? "").trim();
  if (!value) return new Date();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isNaN(date.getTime()) ? null : date;
}

function groupCreditCardIdsByBillingDay(rows: Array<{ id: string; billingDay: number | null }>) {
  const groups = new Map<number, string[]>();
  for (const row of rows) {
    if (row.billingDay == null) continue;
    const ids = groups.get(row.billingDay) ?? [];
    ids.push(row.id);
    groups.set(row.billingDay, ids);
  }
  return groups;
}

class SupplementaryCardError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

/**
 * 附属卡属性归一化 + 校验：卡别=附属卡（或历史账单模式=附属卡）才写这两个字段；
 * 主卡必须是同一 household 下的主卡信用卡。MIGRATION 前卡别/主卡失效时一律清空，
 * 避免留下半吊子的附属卡数据。账单模式与卡别并存，互不改写对方。
 */
async function resolveSupplementaryCardFields(args: {
  writer: typeof prisma | Prisma.TransactionClient;
  householdId: string;
  /** 附属卡所属机构：与 UI 的「先按机构筛选主卡」保持同一口径。 */
  institutionId: string | null;
  mode: ReturnType<typeof normalizeCreditBillMode>;
  cardRole: ReturnType<typeof normalizeAccountCardRole>;
  cardHolderName: unknown;
  primaryCardId: unknown;
  excludeAccountId?: string;
}): Promise<{
  cardHolderName: string | null;
  primaryCardId: string | null;
  /** 主卡上已有的账单属性：附属卡一律沿用，不再单独填写。 */
  primary: {
    billingDay: number | null;
    repaymentDay: number | null;
    repaymentOffsetDays: number | null;
    billingDayTxPeriod: string | null;
  } | null;
}> {
  if (args.cardRole !== "supplementary" && args.mode !== "supplementary") {
    return { cardHolderName: null, primaryCardId: null, primary: null };
  }
  const cardHolderName = String(args.cardHolderName ?? "").trim() || null;
  const primaryCardId = String(args.primaryCardId ?? "").trim();
  if (!primaryCardId) throw new SupplementaryCardError("PRIMARY_CARD_REQUIRED", "请选择主卡");
  if (args.excludeAccountId && primaryCardId === args.excludeAccountId) {
    throw new SupplementaryCardError("INVALID_PRIMARY_CARD", "主卡不能是附属卡自身");
  }
  const primary = await args.writer.account.findFirst({
    where: {
      id: primaryCardId,
      householdId: args.householdId,
      kind: AccountKind.bank_credit,
      // 不允许附属卡再挂附属卡（账单组只支持一层）；历史 billMode=附属卡的行也不作主卡。
      cardRole: "primary",
      creditBillMode: { not: "supplementary" },
    },
    select: {
      id: true,
      institutionId: true,
      billingDay: true,
      repaymentDay: true,
      repaymentOffsetDays: true,
      billingDayTxPeriod: true,
    },
  });
  if (!primary) {
    throw new SupplementaryCardError("INVALID_PRIMARY_CARD", "主卡必须是本账簿内的信用卡账户（且不能是附属卡）");
  }
  if (args.institutionId && primary.institutionId !== args.institutionId) {
    throw new SupplementaryCardError("INVALID_PRIMARY_CARD", "主卡必须与附属卡属于同一机构");
  }
  return {
    cardHolderName,
    primaryCardId,
    primary: {
      billingDay: primary.billingDay,
      repaymentDay: primary.repaymentDay,
      repaymentOffsetDays: primary.repaymentOffsetDays,
      billingDayTxPeriod: primary.billingDayTxPeriod,
    },
  };
}

function corsHeaders() {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET,POST,PUT,PATCH,DELETE,OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Api-Key",
  } as const;
}

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: corsHeaders() });
}

// === Internal: POST (create) ===
export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const name = String(body.name ?? "").trim();
    const kind = (typeof body?.kind === "string" ? body.kind.trim() : "other") as any;
    const requestedGroupId = String(body.groupId ?? "").trim() || null;
    const requestedInstitutionId = String(body.institutionId ?? "").trim() || null;
    const requestedCounterpartyId = String(body.counterpartyId ?? "").trim() || null;
    const requestedUserId = String(body.userId ?? "").trim() || null;
    const rawIsConsumerLoan = body.isConsumerLoan === true || String(body.isConsumerLoan ?? "").trim().toLowerCase() === "true";
    let loanType = normalizeLoanType(body.loanType)
      ?? (kind === "loan" ? (rawIsConsumerLoan ? "consumer" : "home") : null);
    let isConsumerLoan = kind === "loan" && loanType === "consumer";
    const isInvestment = kind === "investment";
    const isCreditLike = kind === "bank_credit";
    const investProductType = isInvestment ? normalizeFundProductType(body.investProductType) : null;
    const fixedAssetType = isInvestment && investProductType === "property" ? normalizeFixedAssetType(body.fixedAssetType) : null;
    const tradingCalendar = resolveTradingCalendarForAccount(kind, investProductType, body.tradingCalendar);
    // 多币种父级账户不再手动创建（2026-12-22 用户裁定：取消父账户设置）：
    // 多币种由币种下拉表达，首次非本币记账/转入时自动懒升级并按币种建子户。
    const createAggregate = body.isAggregate === true || String(body.isAggregate ?? "").trim().toLowerCase() === "true";
    const requestedParentIdEarly = String(body.parentId ?? "").trim() || null;
    if (createAggregate || requestedParentIdEarly) {
      return NextResponse.json(
        {
          ok: false,
          code: "ACCOUNT_MANUAL_HIERARCHY_DISABLED",
          error: "Multi-currency sub-accounts are created automatically; manual parent/sub-account setup is no longer supported",
        },
        { status: 400 },
      );
    }
    const initialBalanceRaw = String(body.initialBalance ?? "").trim();
    const initialBalance = initialBalanceRaw ? Number(initialBalanceRaw) : null;
    const initialBalanceDate = initialBalanceRaw ? parseDateOnly(body.initialBalanceDate) : null;

    if (createAggregate && initialBalanceRaw) {
      return NextResponse.json(
        { ok: false, code: "ACCOUNT_AGGREGATE_INITIAL_BALANCE_FORBIDDEN", error: "A multi-currency parent account has no initial balance of its own" },
        { status: 400 },
      );
    }
    // 只有资金账户（现金/借记卡/电子钱包/信用卡）允许父子层级（2026-10-20 用户裁定）。
    // 存款、投资、固定资产、贷款、往来款、保险都不允许建父账户或挂上级。
    if ((createAggregate || String(body.parentId ?? "").trim()) && !supportsMultiCurrencyHierarchy(kind)) {
      return NextResponse.json(
        {
          ok: false,
          code: "ACCOUNT_HIERARCHY_KIND_NOT_ALLOWED",
          error: "Only cash, debit card and e-wallet accounts can have a parent account",
        },
        { status: 400 },
      );
    }

    if (isConsumerLoan && kind !== "loan") {
      return NextResponse.json({ ok: false, code: "CONSUMER_LOAN_KIND_REQUIRED", error: "Consumer loan accounts must use loan account kind" }, { status: 400 });
    }
    if (!name) return NextResponse.json({ ok: false, code: "NAME_REQUIRED", error: "Name is required" }, { status: 400 });
    if (initialBalanceRaw && !Number.isFinite(initialBalance)) {
      return NextResponse.json({ ok: false, code: "INVALID_BALANCE", error: "Initial balance must be a valid number" }, { status: 400 });
    }
    if (initialBalanceRaw && !initialBalanceDate) {
      return NextResponse.json({ ok: false, code: "INVALID_DATE_FORMAT", error: "Initial balance date must be YYYY-MM-DD" }, { status: 400 });
    }

    const { householdId } = await getHouseholdScope();
    // 2026-10-07：贷款类别（LoanCategory）。贷款账户一律落到一个类别上，口径（loanType）
    // 由类别的 baseType 派生；显式给了不存在的类别直接报错，不静默兜底。
    let loanCategoryId: string | null = null;
    if (kind === "loan") {
      const resolvedLoanCategory = await resolveLoanCategoryForWrite(prisma, householdId, {
        loanCategoryId: String(body.loanCategoryId ?? "").trim(),
        loanType,
        isConsumerLoan: rawIsConsumerLoan,
      });
      if (!resolvedLoanCategory) {
        return NextResponse.json(
          { ok: false, code: "LOAN_CATEGORY_NOT_FOUND", error: "Loan category not found in this household" },
          { status: 400 },
        );
      }
      loanCategoryId = resolvedLoanCategory.loanCategoryId;
      loanType = resolvedLoanCategory.loanType;
      isConsumerLoan = loanType === "consumer";
    }
    const currencyInput = String(body.currency ?? "").trim();
    // 父账户的币种就是统计币种：账簿本位币，忽略传入值（与升级/编辑同一口径）。
    const currency = createAggregate
      ? await getHouseholdBaseCurrency(householdId)
      : normalizeCurrency(currencyInput || await getHouseholdBaseCurrency(householdId));

    // 多币种父子层级（2026-10-18）：创建账户时允许指定已存在的父账户（isAggregate），
    // 口径与 PATCH 完全一致——父账户必须是本账簿的多币种父账户、只能是根、类型一致，
    // 且同一父账户下同币种只能有一个子户（DB 上同样有唯一约束）。
    const requestedParentId = String(body.parentId ?? "").trim() || null;
    if (requestedParentId && createAggregate) {
      return NextResponse.json(
        { ok: false, code: "ACCOUNT_AGGREGATE_CANNOT_HAVE_PARENT", error: "A multi-currency parent account cannot belong to another parent" },
        { status: 400 },
      );
    }
    if (requestedParentId) {
      const parentAccount = await prisma.account.findFirst({
        where: { id: requestedParentId, householdId },
        select: { id: true, kind: true, isAggregate: true, parentId: true },
      });
      if (!parentAccount) {
        return NextResponse.json(
          { ok: false, code: "ACCOUNT_PARENT_NOT_FOUND", error: "Parent account not found in this household" },
          { status: 404 },
        );
      }
      if (!parentAccount.isAggregate || parentAccount.parentId) {
        return NextResponse.json(
          { ok: false, code: "ACCOUNT_PARENT_NOT_AGGREGATE", error: "The selected parent account is not a multi-currency parent" },
          { status: 400 },
        );
      }
      if (parentAccount.kind !== kind) {
        return NextResponse.json(
          { ok: false, code: "ACCOUNT_PARENT_KIND_MISMATCH", error: "A sub-account must have the same type as its parent account" },
          { status: 400 },
        );
      }
      // 父账户本身必须仍是资金账户：历史遗留的非资金父账户不能再挂新子户。
      if (!supportsMultiCurrencyHierarchy(parentAccount.kind)) {
        return NextResponse.json(
          {
            ok: false,
            code: "ACCOUNT_PARENT_KIND_NOT_ALLOWED",
            error: "Only cash, debit card and e-wallet accounts can be parents",
          },
          { status: 400 },
        );
      }
      const existingSibling = await prisma.account.findFirst({
        where: { householdId, parentId: parentAccount.id, currency, isPlaceholder: { not: true } },
        select: { id: true },
      });
      if (existingSibling) {
        return NextResponse.json(
          { ok: false, code: "ACCOUNT_PARENT_CURRENCY_CONFLICT", error: "The parent account already has a sub-account in this currency" },
          { status: 409 },
        );
      }
    }

    const group = requestedGroupId
      ? await prisma.accountGroup.findFirst({ where: { id: requestedGroupId, householdId } })
      : await prisma.accountGroup.findFirst({ where: { householdId }, orderBy: [{ sortOrder: "asc" }, { name: "asc" }] });
    const ensuredGroup = group ?? { id: await getOrCreateDefaultAccountGroupId(prisma, householdId) };

    const institution = requestedInstitutionId
      ? await prisma.institution.findFirst({ where: { id: requestedInstitutionId, householdId } })
      : null;
    if (requestedInstitutionId && !institution) return NextResponse.json({ ok: false, code: "INSTITUTION_NOT_FOUND", error: "Institution not found in this household" }, { status: 400 });
    if (kind === "settlement" && requestedInstitutionId) {
      return NextResponse.json({ ok: false, code: "SETTLEMENT_INSTITUTION_FORBIDDEN", error: "Settlement accounts must be linked to a counterparty, not an institution" }, { status: 400 });
    }
    if (accountRequiresInstitution(kind, investProductType) && !institution) {
      return NextResponse.json({ ok: false, code: "ACCOUNT_INSTITUTION_REQUIRED", error: ACCOUNT_INSTITUTION_REQUIRED_ERROR }, { status: 400 });
    }
    // 口径（2026-09-13）：贷款窗口借入的账户挂往来对象时没有机构——消费贷要求
    // 「有 放款机构或有往来对象」之一即可（机构类型校验仍走下方白名单）。
    if (isConsumerLoan && !institution && !requestedCounterpartyId) {
      return NextResponse.json({ ok: false, code: "CONSUMER_LOAN_INSTITUTION_REQUIRED", error: "Consumer loan accounts must be linked to a lending institution" }, { status: 400 });
    }
    if (isStockInvestmentAccount(kind, investProductType) && !isStockAccountInstitutionType(institution?.type)) {
      return NextResponse.json({ ok: false, code: "STOCK_ACCOUNT_INSTITUTION_REQUIRED", error: STOCK_ACCOUNT_INSTITUTION_ERROR }, { status: 400 });
    }
    if (institution && !accountInstitutionTypeIsAllowed(kind, investProductType, institution.type, { includeLegacyLiabilityInstitution: true })) {
      return NextResponse.json({ ok: false, code: "ACCOUNT_INSTITUTION_TYPE_MISMATCH", error: ACCOUNT_INSTITUTION_TYPE_ERROR }, { status: 400 });
    }
    const counterparty = requestedCounterpartyId
      ? await prisma.counterparty.findFirst({ where: { id: requestedCounterpartyId, householdId } })
      : null;
    if (requestedCounterpartyId && !counterparty) return NextResponse.json({ ok: false, code: "COUNTERPARTY_NOT_FOUND", error: "Counterparty not found in this household" }, { status: 400 });
    if (kind === "settlement" && !counterparty) {
      return NextResponse.json({ ok: false, code: "SETTLEMENT_COUNTERPARTY_REQUIRED", error: "Settlement accounts must be linked to a counterparty" }, { status: 400 });
    }
    // 口径（2026-09-13 用户定版）：贷款窗口建的账户一律是贷款账户，不按机构属性判定，
    // 包括挂在往来款对象（person/organization）上的贷款账户。常用商户仍不允许。
    if (kind === "loan" && counterparty?.type === "merchant") {
      return NextResponse.json({ ok: false, code: "LOAN_COUNTERPARTY_MERCHANT_FORBIDDEN", error: "A merchant counterparty cannot be used as a loan account owner" }, { status: 400 });
    }
    // 用户定版：常用商户（merchant）不能作为往来款对象，即不能挂到往来款/结算账户上。
    if (kind === "settlement" && counterparty?.type === "merchant") {
      return NextResponse.json({ ok: false, code: "SETTLEMENT_COUNTERPARTY_MERCHANT_FORBIDDEN", error: "A merchant counterparty cannot be used as a settlement (advance) account owner" }, { status: 400 });
    }

    const owner = requestedUserId
      ? await prisma.user.findFirst({ where: { id: requestedUserId, householdId } })
      : null;
    if (requestedUserId && !owner) return NextResponse.json({ ok: false, code: "OWNER_NOT_FOUND", error: "Owner not found in this household" }, { status: 400 });

    const creditDefaults = isCreditLike
      ? await getCreditCardInstitutionDefaults(prisma, householdId, institution?.id, { groupId: ensuredGroup.id })
      : null;
    const requestedBillingDay = parseBillingDay(body.billingDay);
    const requestedRepaymentDay = parseDay(body.repaymentDay);
    const requestedRepaymentOffsetDays = parseRepaymentOffsetDays(body.repaymentOffsetDays);
    const repaymentDayMode = isCreditLike
      ? normalizeRepaymentDayMode(
          body.repaymentDayMode,
          requestedRepaymentOffsetDays !== undefined
            ? requestedRepaymentOffsetDays
            : creditDefaults?.repaymentOffsetDays ?? null,
        )
      : "fixed";
    if (isCreditLike && body.billingDay !== undefined && requestedBillingDay === undefined) {
      return NextResponse.json({ ok: false, code: "INVALID_BILLING_DAY", error: "Billing day must be a day between 1 and 31 or month_end" }, { status: 400 });
    }
    if (isCreditLike && repaymentDayMode === "fixed" && body.repaymentDay !== undefined && requestedRepaymentDay === undefined) {
      return NextResponse.json({ ok: false, code: "INVALID_REPAYMENT_DAY", error: "Repayment day must be an integer between 1 and 31" }, { status: 400 });
    }
    if (isCreditLike && repaymentDayMode === "offset" && body.repaymentOffsetDays !== undefined && requestedRepaymentOffsetDays === undefined) {
      return NextResponse.json({ ok: false, code: "INVALID_REPAYMENT_OFFSET_DAYS", error: `Repayment offset days must be an integer between 0 and ${CREDIT_CARD_MAX_REPAYMENT_OFFSET_DAYS}` }, { status: 400 });
    }
    const billingDay = isCreditLike
      ? requestedBillingDay ?? creditDefaults?.billingDay ?? null
      : null;
    const repaymentOffsetDays = isCreditLike && repaymentDayMode === "offset"
      ? requestedRepaymentOffsetDays ?? creditDefaults?.repaymentOffsetDays ?? null
      : null;
    if (isCreditLike && repaymentDayMode === "offset" && repaymentOffsetDays == null) {
      return NextResponse.json({ ok: false, code: "INVALID_REPAYMENT_OFFSET_DAYS", error: `Repayment offset days must be an integer between 0 and ${CREDIT_CARD_MAX_REPAYMENT_OFFSET_DAYS}` }, { status: 400 });
    }
    const repaymentDay = isCreditLike
      ? repaymentDayMode === "offset"
        ? null
        : requestedRepaymentDay ?? creditDefaults?.repaymentDay ?? null
      : null;
    const creditLimit = isCreditLike
      ? String(body.creditLimit ?? "").trim() || creditDefaults?.creditLimit || null
      : null;
    const cardRole = isCreditLike ? normalizeAccountCardRole(body.cardRole) : normalizeAccountCardRole(null);
    const requestedCreditBillMode: ReturnType<typeof normalizeCreditBillMode> = isCreditLike
      ? body.creditBillMode !== undefined
        ? normalizeCreditBillMode(body.creditBillMode)
        : creditDefaults?.creditBillMode ?? normalizeCreditBillMode(null)
      : normalizeCreditBillMode(null);
    // 附属卡无条件并入主卡账单，账单模式对附属卡不再可选：内部沿用 supplementary 作为
    // 账单口径（仅服务端使用，UI 不提供该选项）；主卡不允许再选这个内部口径。
    const creditBillMode: ReturnType<typeof normalizeCreditBillMode> = cardRole === "supplementary"
      ? "supplementary"
      : requestedCreditBillMode === "supplementary" ? "separate" : requestedCreditBillMode;
    const billingDayTxPeriod = isCreditLike
      ? body.billingDayTxPeriod !== undefined
        ? normalizeCreditBillingDayTxPeriod(body.billingDayTxPeriod)
        : creditDefaults?.billingDayTxPeriod ?? normalizeCreditBillingDayTxPeriod(null)
      : normalizeCreditBillingDayTxPeriod(null);
    // 合并账单：新卡并入同机构同所有人的已有账单组时，账单日 / 还款日 / 交易归属期
    // 一律沿用组里已有账单的那一份——后合并进来的卡不能改掉已合并卡的账单日。
    const billGroupMergeTarget =
      isCreditLike && creditBillMode === "consolidated" && cardRole !== "supplementary"
        ? await loadExistingCreditBillGroupSettings(prisma, {
            householdId,
            institutionId: institution?.id ?? null,
            groupId: ensuredGroup.id,
            currency,
          })
        : null;
    const supplementaryFields = await resolveSupplementaryCardFields({
      writer: prisma,
      householdId,
      institutionId: kind === "settlement" ? null : institution?.id ?? null,
      mode: creditBillMode,
      cardRole,
      cardHolderName: body.cardHolderName,
      primaryCardId: body.primaryCardId,
    });
    // 附属卡沿用主卡的账单日 / 还款日 / 交易归属期（账单本来就并进主卡）。
    // 额度是例外：总览按账单组求和额度，附属卡再记一份会重复计算，所以恒为 null。
    const inheritedCredit = cardRole === "supplementary" ? supplementaryFields.primary : null;
    let effectiveBillingDay = inheritedCredit ? inheritedCredit.billingDay : billingDay;
    let effectiveRepaymentDay = inheritedCredit ? inheritedCredit.repaymentDay : repaymentDay;
    let effectiveRepaymentOffsetDays = inheritedCredit ? inheritedCredit.repaymentOffsetDays : repaymentOffsetDays;
    let effectiveBillingDayTxPeriod = inheritedCredit
      ? normalizeCreditBillingDayTxPeriod(inheritedCredit.billingDayTxPeriod)
      : billingDayTxPeriod;
    if (billGroupMergeTarget) {
      // 已有账单有账单日时必须沿用；组里还没有账单日时，新卡填的账单日可以作为整组的初始值。
      if (billGroupMergeTarget.billingDay != null) effectiveBillingDay = billGroupMergeTarget.billingDay;
      effectiveRepaymentDay = billGroupMergeTarget.repaymentDay;
      effectiveRepaymentOffsetDays = billGroupMergeTarget.repaymentOffsetDays;
      if (billGroupMergeTarget.billingDayTxPeriod) {
        effectiveBillingDayTxPeriod = normalizeCreditBillingDayTxPeriod(billGroupMergeTarget.billingDayTxPeriod);
      }
    }
    const effectiveCreditLimit = cardRole === "supplementary" ? null : creditLimit;
    const numberMasked = accountSupportsNumberMasked(kind)
      ? String(body.numberMasked ?? "").trim() || null
      : null;
    const note = String(body.note ?? "").trim() || null;
    // 自定义分组标签（2026-11-13）：用户自己起的分类名，可空。
    const accountGroup = String(body.accountGroup ?? "").trim() || null;
    // 多币种开关（2026-12-22 用户裁定）：现金与信用卡默认开启，借记卡/电子钱包等默认本币；
    // 支持多币种的账户可按提交值开启/关闭，其他账户恒为关闭。
    const requestedAllowForeignCurrency = !(
      body.allowForeignCurrency === false ||
      String(body.allowForeignCurrency ?? "").trim().toLowerCase() === "false"
    );
    const allowForeignCurrencySubmitted = body.allowForeignCurrency !== undefined;
    const allowForeignCurrency = supportsMultiCurrencyHierarchy(kind)
      ? (allowForeignCurrencySubmitted ? requestedAllowForeignCurrency : defaultAllowForeignCurrency(kind))
      : false;

    await assertAccountIdentityUnique(prisma, {
      householdId,
      groupId: ensuredGroup.id,
      institutionId: kind === "settlement" ? null : institution?.id ?? null,
      // 口径（2026-09-13）：挂在往来对象上的账户（往来款/贷款窗口借入的贷款账户）
      // 判重不按分组——同一往来对象 + 同名 = 重复。
      counterpartyId: kind === "settlement" || kind === "loan" ? counterparty?.id ?? null : null,
      kind,
      name,
      numberMasked,
    });

    const requestedLiabilityDirection = body.liabilityDirection !== undefined ? normalizeLiabilityDirection(kind, body.liabilityDirection) : null;
    const supportsDefaultFundQueryApi = isInvestment && (investProductType === "fund" || investProductType === "money");
    const shouldCreateInitialBalance =
      !createAggregate &&
      !isInvestment &&
      !isDepositAccount({ kind, investProductType }) &&
      initialBalance != null &&
      initialBalance !== 0;
    let brokerageCashAccount: Awaited<ReturnType<typeof ensureBrokerageCashAccountForStockAccount>> = null;
    const account = await prisma.$transaction(async (tx) => {
      const createdAccount = await tx.account.create({
        data: {
          name,
          kind,
          liabilityDirection: kind === "bank_credit" || isConsumerLoan
            ? "payable"
            : kind === "loan" && !isConsumerLoan && (counterparty?.id || institution?.id)
              ? requestedLiabilityDirection ?? (institution?.id ? "payable" : "receivable")
              : kind === "settlement" && counterparty?.id
                ? requestedLiabilityDirection ?? "receivable"
                : null,
          isConsumerLoan,
          loanType,
          loanCategoryId,
          currency,
          groupId: ensuredGroup.id,
          institutionId: kind === "settlement" ? null : institution?.id ?? null,
          // 口径（2026-09-13）：贷款账户可以挂往来对象（贷款窗口借入），只禁常用商户。
          counterpartyId: kind === "settlement" || kind === "loan" ? counterparty?.id ?? null : null,
          userId: owner?.id ?? null,
          householdId,
          ...(requestedParentId ? { parentId: requestedParentId } : {}),
          // 多币种父账户：自身不记账，余额由子户折算汇总（初始 0）。
          isAggregate: createAggregate,
          isActive: true,
          billingDay: effectiveBillingDay,
          repaymentDay: effectiveRepaymentDay,
          repaymentOffsetDays: effectiveRepaymentOffsetDays,
          creditLimit: effectiveCreditLimit,
          creditBillMode,
          billingDayTxPeriod: effectiveBillingDayTxPeriod,
          cardRole,
          cardHolderName: supplementaryFields.cardHolderName,
          primaryCardId: supplementaryFields.primaryCardId,
          numberMasked,
          note,
          accountGroup,
          allowForeignCurrency,
          investProductType: investProductType as any,
          fixedAssetType: fixedAssetType as any,
          costBasisMethod: isInvestment && supportsCostBasisMethod(investProductType) ? normalizeCostBasisMethod(body.costBasisMethod) as any : null,
          ...(tradingCalendar ? { tradingCalendar: tradingCalendar as any } : {}),
          defaultFundQueryApiId: supportsDefaultFundQueryApi ? String(body.defaultFundQueryApiId ?? "").trim() || null : null,
          fundUnitsDecimals: isInvestment ? normalizeFundUnitsDecimals(body.fundUnitsDecimals, 2) : 2,
        },
        include: {
          AccountGroup: { select: { id: true, name: true } },
          Institution: { select: { id: true, name: true, shortName: true, type: true } },
          Counterparty: { select: { id: true, name: true, shortName: true, type: true } },
        },
      });

      if (createdAccount.kind === AccountKind.bank_credit && createdAccount.creditBillMode === "consolidated") {
        // 新建卡选了合并账单：同机构同所有人的既有卡一起转为合并账单，否则新卡仍是自己一组。
        const convertedPeerIds = await unifyConsolidatedBillModeForAccount(tx, createdAccount);
        if (billGroupMergeTarget) {
          // 已有账单组的规则 / 周期留在原账单主账户；解析器若改选了新卡或更早的卡当组内第一个，
          // 把原账单组的数据整套搬过去，并丢掉被并入卡原先作为独立账单的规则。
          const mergedBillIds = await getCreditBillAccountIds(tx, createdAccount);
          const mergedStorageId = mergedBillIds[0] ?? createdAccount.id;
          const ownerStorageId = billGroupMergeTarget.ownerStorageAccountId;
          if (mergedStorageId !== ownerStorageId) {
            await migrateCreditBillStorageAccount(tx, {
              fromAccountId: ownerStorageId,
              toAccountId: mergedStorageId,
            });
          }
          await discardCreditBillStorageArtifacts(
            tx,
            [createdAccount.id, ...convertedPeerIds].filter(
              (id) => id !== ownerStorageId && id !== mergedStorageId,
            ),
          );
        }
      }

      if (shouldCreateInitialBalance && initialBalanceDate) {
        const initialBalanceValue = initialBalance ?? 0;
        const isLiability = kind === "bank_credit" || kind === "loan" || kind === "settlement";
        const targetBalance = isLiability ? -Math.abs(initialBalanceValue) : initialBalanceValue;
        await tx.txRecord.create({
          data: {
            householdId,
            date: initialBalanceDate,
            type: TransactionType.income,
            accountId: createdAccount.id,
            accountName: createdAccount.name,
            amount: 0,
            categoryName: "初始余额",
            source: BALANCE_INITIALIZATION_SOURCE,
            note: null,
            toNote: encodeBalanceReconcileTarget(targetBalance),
            currency: createdAccount.currency,
          },
        });
      }

      if (createdAccount.kind === AccountKind.bank_credit) {
        await ensureInitialCreditCardBillingDayRules(tx, {
          accountIds: [createdAccount.id],
          billingDay: createdAccount.billingDay,
          repaymentDay: createdAccount.repaymentDay,
          repaymentOffsetDays: createdAccount.repaymentOffsetDays,
        });
        await ensureInitialCreditCardCreditLimitRule(tx, {
          accountIds: [createdAccount.id],
          creditLimit: createdAccount.creditLimit == null ? null : Number(createdAccount.creditLimit),
        });
      }

      if (createdAccount.kind === AccountKind.investment && createdAccount.investProductType === "stock") {
        brokerageCashAccount = await ensureBrokerageCashAccountForStockAccount(tx, createdAccount);
      }

      // 往来款「约定」：建立往来款账户时提交，挂在账户上（SettlementAgreement）
      if (createdAccount.kind === "settlement") {
        const agreement = parseSettlementAgreementInput({
          annualRate: body.agreementAnnualRate,
          termValue: body.agreementTermValue,
          dueDate: body.agreementDueDate,
        });
        await upsertSettlementAgreementForAccount(tx, { householdId, accountId: createdAccount.id, ...agreement });
      }
      return createdAccount;
    });
    if (shouldCreateInitialBalance) {
      await recalcAndSaveAccountBalance(account.id);
    }
    // 新子户挂到父账户后，父账户的折合余额必须立刻重算（否则统计页少一个子户）。
    if (requestedParentId) {
      await recomputeAggregateAccountBalance(prisma, requestedParentId)
        .catch(logger.catchLog("recompute parent balance after account create failed", "accounts/route.ts"));
    }
    if (isCreditLike) {
      // 只同步新卡所属的账单组（独立账单=新卡自己）：同机构其他独立卡各有各的账单周期。
      // 新卡选合并账单时，同组既有主卡已在建卡事务里一并转为合并账单。
      const billAccountIds = await getCreditBillAccountIds(prisma, account);
      await syncCreditCardInstitutionSettings(prisma, {
        householdId,
        accountIds: billAccountIds,
        repaymentDay: account.repaymentDay,
        repaymentOffsetDays: account.repaymentOffsetDays,
        creditBillMode: account.creditBillMode,
        cardRole: account.cardRole,
        billingDayTxPeriod: account.billingDayTxPeriod,
      });
      const billCards = await prisma.account.findMany({
        where: { id: { in: billAccountIds }, householdId, kind: "bank_credit" },
        select: {
          id: true,
          householdId: true,
          institutionId: true,
          groupId: true,
          kind: true,
          creditBillMode: true,
          cardRole: true,
          primaryCardId: true,
          billingDay: true,
          repaymentDay: true,
          repaymentOffsetDays: true,
        },
      });
      const billCardIds = billCards.map((item) => item.id);
      const creditRepaymentSubmitted =
        body.repaymentDay !== undefined ||
        body.repaymentOffsetDays !== undefined ||
        body.repaymentDayMode !== undefined;
      await prisma.$transaction(async (tx) => {
        // 每张卡各自补 1900 基线：沿用自己账户当前的账单日 / 还款日，不拿新卡的值覆盖别的卡。
        // 并入已有合并账单组时整组只认组里已有的账单日 / 还款日。
        for (const card of billCards) {
          await ensureInitialCreditCardBillingDayRules(tx, {
            accountIds: [card.id],
            billingDay: billGroupMergeTarget ? (billGroupMergeTarget.billingDay ?? account.billingDay) : card.billingDay,
            repaymentDay: billGroupMergeTarget ? billGroupMergeTarget.repaymentDay : card.repaymentDay,
            repaymentOffsetDays: billGroupMergeTarget
              ? billGroupMergeTarget.repaymentOffsetDays
              : card.repaymentOffsetDays,
          });
          await seedCreditCardRepaymentIntoRules(tx, {
            accountIds: [card.id],
            repaymentDay: billGroupMergeTarget ? billGroupMergeTarget.repaymentDay : card.repaymentDay,
            repaymentOffsetDays: billGroupMergeTarget
              ? billGroupMergeTarget.repaymentOffsetDays
              : card.repaymentOffsetDays,
          });
        }
        // 并入已有合并账单组时，新卡提交的账单日 / 还款日不能反过来改写组里已有账单。
        const changeTargetIds = body.billingDay !== undefined
          ? billCardIds
          : billCardIds.filter((id) => id !== account.id);
        if (!billGroupMergeTarget && body.billingDay !== undefined && account.billingDay != null && changeTargetIds.length > 0) {
          await recordCreditCardBillingDayChange(tx, {
            accountIds: changeTargetIds,
            billingDay: account.billingDay,
            timeZone: await getHouseholdTimeZone(householdId),
            ...(creditRepaymentSubmitted
              ? { repaymentDay: account.repaymentDay, repaymentOffsetDays: account.repaymentOffsetDays }
              : {}),
          });
        } else if (!billGroupMergeTarget && creditRepaymentSubmitted && changeTargetIds.length > 0) {
          // 只改了还款日：各卡保留自己的账单日，只把还款日写进各自账单的规则。
          const storageIds = new Set<string>();
          for (const card of billCards) {
            if (!changeTargetIds.includes(card.id)) continue;
            const billIds = await getCreditBillAccountIds(tx, card);
            storageIds.add(billIds[0] ?? card.id);
          }
          for (const storageId of storageIds) {
            const state = await loadCreditCardBillingRuleState(tx, storageId);
            if (state.billingDay == null) continue;
            await recordCreditCardBillingDayChange(tx, {
              accountIds: [storageId],
              billingDay: state.billingDay,
              timeZone: await getHouseholdTimeZone(householdId),
              repaymentDay: account.repaymentDay,
              repaymentOffsetDays: account.repaymentOffsetDays,
            });
          }
        }
        await syncCreditCardBillingDaysFromRules(tx, {
          accountIds: billCardIds,
        });
      });
      await invalidateCreditCardCycleCacheForAccountIds(billCardIds, { deleteManualCycles: !billGroupMergeTarget });
    }
    revalidateAfterSettingsChange();
    // Client-side handles page refresh
    return NextResponse.json({ ok: true, account, brokerageCashAccount });
  } catch (e) {
    if (isAccountIdentityUniqueError(e)) {
      return NextResponse.json({ ok: false, code: "ACCOUNT_IDENTITY_CONFLICT", error: e.message }, { status: e.status });
    }
    if (e instanceof SupplementaryCardError) {
      return NextResponse.json({ ok: false, code: e.code, error: e.message }, { status: e.status });
    }
    // 并发创建同币种子账户：DB 的 (parentId, currency) 唯一约束挡住时给出明确冲突码。
    if ((e as { code?: string })?.code === "P2002") {
      return NextResponse.json(
        { ok: false, code: "ACCOUNT_PARENT_CURRENCY_CONFLICT", error: "The parent account already has a sub-account in this currency" },
        { status: 409 },
      );
    }
    return NextResponse.json({ ok: false, code: "INTERNAL_ERROR", error: e instanceof Error ? e.message : "Create account failed" }, { status: 500 });
  }
}

// === Internal: PUT (update) ===
export async function PUT(req: NextRequest) {
  try {
    const { householdId, user } = await getHouseholdScope();
    const body = await req.json();
    const id = String(body.id ?? "").trim();
    if (!id) return NextResponse.json({ ok: false, code: "MISSING_ID", error: "Missing account id" }, { status: 400 });

    const existing = await prisma.account.findUnique({ where: { id } });
    if (!existing) return NextResponse.json({ ok: false, code: "ACCOUNT_NOT_FOUND", error: "Account not found" }, { status: 404 });
    if (!isAdmin(user) && existing.householdId !== householdId) {
      return NextResponse.json({ ok: false, code: "FORBIDDEN", error: "Forbidden" }, { status: 403 });
    }

    const data: Record<string, unknown> = {};
    if (body.name !== undefined) data.name = String(body.name).trim();
    if (body.kind !== undefined) data.kind = String(body.kind).trim();
    if (body.currency !== undefined) {
      const currencyInput = String(body.currency ?? "").trim();
      data.currency = normalizeCurrency(currencyInput || await getHouseholdBaseCurrency(householdId));
    }
    // 多币种父账户是统计单元：它的币种就是账簿本位币，编辑时一律锁回本位币。
    if (existing.isAggregate) {
      data.currency = await getHouseholdBaseCurrency(householdId);
    }
    // Edit guard: once an account has active records, currency and investment
    // product type stay locked. Kind may still change among fund/cash family
    // kinds (debit/cash/ewallet/settlement/credit/other); cross-family changes
    // remain blocked. Soft-deleted leftover rows do not count.
    const requestedKind = body.kind !== undefined ? String(body.kind).trim() : null;
    const requestedInvestProductType = body.investProductType !== undefined
      ? String(body.investProductType ?? "").trim() || null
      : null;
    const existingUserFacingKind = normalizeUserFacingAccountKind(existing);
    const requestedUserFacingKind = requestedKind == null
      ? existingUserFacingKind
      : resolveRequestedUserFacingAccountKind({
        existing,
        requestedKind,
        requestedInvestProductType,
      });
    const kindChanging = requestedKind != null && requestedUserFacingKind !== existingUserFacingKind;
    // 父/子账户的类型必须一致，因此多币种父账户与币种子户都不允许改类型。
    const kindChangeAllowed = !kindChanging
      || (!existing.isAggregate && !existing.parentId && canChangeAccountKindWithRecords(existingUserFacingKind, requestedUserFacingKind));
    let currencyChanging = false;
    if (body.currency !== undefined) {
      const currencyInput = String(body.currency ?? "").trim();
      const requestedCurrency = normalizeCurrency(currencyInput || await getHouseholdBaseCurrency(householdId));
      currencyChanging = requestedCurrency !== existing.currency;
    }
    const investTypeChanging = existingUserFacingKind === "investment"
      && requestedUserFacingKind === "investment"
      && body.investProductType !== undefined
      && existing.investProductType != null
      && normalizeFundProductType(body.investProductType) !== existing.investProductType;
    if ((kindChanging && !kindChangeAllowed) || currencyChanging || investTypeChanging) {
      const activeRecordCount = await prisma.txRecord.count({
        where: { OR: [{ accountId: id }, { toAccountId: id }], deletedAt: null },
      });
      if (activeRecordCount > 0) {
        const [errorCode, error] = kindChanging && !kindChangeAllowed
          ? ["ACCOUNT_KIND_LOCKED", "This account already has records, so its type cannot change outside the cash/fund family."]
          : currencyChanging
            ? ["ACCOUNT_CURRENCY_LOCKED", "This account already has records, so its currency cannot change."]
            : ["ACCOUNT_INVEST_TYPE_LOCKED", "This account already has records, so its investment product type cannot change."];
        return NextResponse.json({ ok: false, code: errorCode, error }, { status: 409 });
      }
    }
    if (body.groupId !== undefined) data.groupId = String(body.groupId).trim() || null;
    if (body.institutionId !== undefined) data.institutionId = String(body.institutionId).trim() || null;
    if (body.counterpartyId !== undefined) data.counterpartyId = String(body.counterpartyId).trim() || null;
    // Reimbursable is an object-level field. Persist it with settlement-account
    // edits only when an explicit boolean is supplied, so other account paths
    // cannot change the object accidentally.
    const counterpartyReimbursableSubmitted = body.counterpartyReimbursable !== undefined;
    if (body.isConsumerLoan !== undefined) {
      data.isConsumerLoan = body.isConsumerLoan === true || String(body.isConsumerLoan ?? "").trim().toLowerCase() === "true";
    }
    if (body.note !== undefined) data.note = String(body.note ?? "").trim() || null;
    // 自定义分组标签（2026-11-13）：自由文本，清空即回到「未分组」。
    if (body.accountGroup !== undefined) data.accountGroup = String(body.accountGroup ?? "").trim() || null;

    if (body.fundUnitsDecimals !== undefined) {
      data.fundUnitsDecimals = normalizeFundUnitsDecimals(body.fundUnitsDecimals ?? existing.fundUnitsDecimals);
    }

    const nextKind = String(data.kind ?? existing.kind);
    // 货基绑定（2026-11-19 用户裁定 + 追加：绑定历史要留表）：电子钱包直接挂一只货基代码，
    // 不建货币基金账户、也不搬余额——钱包里的钱就是货基里的钱（面值 1 元），每天按万份收益
    // 记一条收益流水。这里只做参数校验；真正的区间写入在账户更新之后交给
    // wallet-linked-fund-periods 统一处理（同一钱包可以在不同时间绑不同的基金）。
    let linkedFundIntent: { code: string; startDateYmd: string } | null | undefined;
    if (body.linkedFundCode !== undefined) {
      const rawCode = String(body.linkedFundCode ?? "").trim();
      if (!rawCode) {
        linkedFundIntent = null;
      } else {
        if (nextKind !== "ewallet") {
          return NextResponse.json(
            { ok: false, code: "ACCOUNT_LINKED_FUND_KIND", error: "Only e-wallet accounts can link a money fund" },
            { status: 400 },
          );
        }
        if (!/^\d{6}$/.test(rawCode)) {
          return NextResponse.json(
            { ok: false, code: "ACCOUNT_LINKED_FUND_CODE", error: "Fund code must be 6 digits" },
            { status: 400 },
          );
        }
        const rawStartDate = String(body.linkedFundStartDate ?? "").trim();
        const startDateYmd = rawStartDate
          || todayDateBusinessYmd(await getHouseholdTimeZone(householdId));
        if (!parseDateInputToUtc(startDateYmd)) {
          return NextResponse.json(
            { ok: false, code: "ACCOUNT_LINKED_FUND_START_DATE", error: "Start date must be YYYY-MM-DD" },
            { status: 400 },
          );
        }
        // 换绑只能往后接：新段起始日必须晚于当前生效段（提前查，避免账户更新完才报错）。
        const openSegment = await prisma.walletLinkedFund.findFirst({
          where: { accountId: existing.id, endDate: null },
          orderBy: { startDate: "desc" },
          select: { startDate: true },
        });
        if (openSegment && parseDateInputToUtc(startDateYmd)! <= openSegment.startDate) {
          return NextResponse.json(
            {
              ok: false,
              code: "ACCOUNT_LINKED_FUND_OVERLAP",
              error: `Start date must be later than the current binding (${formatDateUtc(openSegment.startDate)})`,
            },
            { status: 409 },
          );
        }
        linkedFundIntent = { code: rawCode, startDateYmd };
      }
    }
    const rawNextIsConsumerLoan = data.isConsumerLoan === undefined ? existing.isConsumerLoan === true : data.isConsumerLoan === true;
    let nextIsConsumerLoan = false;
    if (nextKind === "loan") {
      // 2026-10-07：贷款类别优先。显式提交类别 → 以类别为准；否则沿用已有类别；
      // 两者都没有才按口径回退到内置类别。口径（loanType）始终由类别派生。
      const submittedLoanCategoryId = body.loanCategoryId === undefined
        ? existing.loanCategoryId
        : String(body.loanCategoryId ?? "").trim();
      const resolvedLoanCategory = await resolveLoanCategoryForWrite(prisma, householdId, {
        loanCategoryId: submittedLoanCategoryId,
        loanType: normalizeLoanType(body.loanType) ?? normalizeLoanType(existing.loanType),
        isConsumerLoan: rawNextIsConsumerLoan,
      });
      if (!resolvedLoanCategory) {
        return NextResponse.json(
          { ok: false, code: "LOAN_CATEGORY_NOT_FOUND", error: "Loan category not found in this household" },
          { status: 400 },
        );
      }
      data.loanCategoryId = resolvedLoanCategory.loanCategoryId;
      data.loanType = resolvedLoanCategory.loanType;
      nextIsConsumerLoan = resolvedLoanCategory.loanType === "consumer";
      data.isConsumerLoan = nextIsConsumerLoan;
    } else {
      data.loanCategoryId = null;
      data.loanType = null;
      data.isConsumerLoan = false;
    }
    // 口径（2026-09-13 用户定版）：贷款账户可以挂在往来对象上（贷款窗口借入），只禁常用商户。
    // counterpartyId 未显式提交时保留账户上已有的往来对象（settlement/loan 同一保留语义）。
    const nextCounterpartyId = nextKind === "settlement" || nextKind === "loan"
      ? data.counterpartyId === undefined
        ? existing.counterpartyId
        : data.counterpartyId
          ? String(data.counterpartyId)
          : null
      : null;
    const nextCounterparty = nextCounterpartyId
      ? await prisma.counterparty.findFirst({ where: { id: nextCounterpartyId, householdId } })
      : null;
    if (nextCounterpartyId && !nextCounterparty) return NextResponse.json({ ok: false, code: "COUNTERPARTY_NOT_FOUND", error: "Counterparty not found in this household" }, { status: 400 });
    if (nextKind === "settlement" && !nextCounterparty) {
      return NextResponse.json({ ok: false, code: "SETTLEMENT_COUNTERPARTY_REQUIRED", error: "Settlement accounts must be linked to a counterparty" }, { status: 400 });
    }
    // Ignore the switch when no valid object exists, such as after changing away
    // from a settlement account.
    if (counterpartyReimbursableSubmitted && nextCounterparty) {
      await prisma.counterparty.update({
        where: { id: nextCounterparty.id },
        data: { isReimbursable: body.counterpartyReimbursable === true || String(body.counterpartyReimbursable ?? "").trim().toLowerCase() === "true" },
      });
    }
    // 用户定版：常用商户（merchant）不能作为往来款对象，也不能挂到贷款账户上。
    if (nextCounterparty?.type === "merchant") {
      return NextResponse.json({ ok: false, code: "SETTLEMENT_COUNTERPARTY_MERCHANT_FORBIDDEN", error: "A merchant counterparty cannot be used as a settlement (advance) account owner" }, { status: 400 });
    }
    const requestedLiabilityDirection = body.liabilityDirection !== undefined ? normalizeLiabilityDirection(nextKind, body.liabilityDirection) : null;
    let nextCreditBillingDay: number | null = null;
    if (nextKind === "bank_credit") {
      const existingRule = existing.kind === "bank_credit"
        ? await (async () => {
            const billIds = await getCreditBillAccountIds(prisma, existing);
            return loadCreditCardBillingRuleState(prisma, billIds[0] ?? existing.id);
          })()
        : null;
      const baseBillingDay = existingRule?.billingDay ?? existing.billingDay;
      const baseRepaymentDay = existingRule?.repaymentDay ?? null;
      const baseRepaymentOffsetDays = existingRule?.repaymentOffsetDays ?? null;
      const nextBillingDay = body.billingDay !== undefined ? parseBillingDay(body.billingDay) : baseBillingDay;
      const nextRepaymentDay = body.repaymentDay !== undefined ? parseDay(body.repaymentDay) : baseRepaymentDay;
      const nextRepaymentOffsetDays = body.repaymentOffsetDays !== undefined
        ? parseRepaymentOffsetDays(body.repaymentOffsetDays)
        : baseRepaymentOffsetDays;
      const nextRepaymentDayMode = normalizeRepaymentDayMode(
        body.repaymentDayMode,
        body.repaymentOffsetDays !== undefined ? nextRepaymentOffsetDays : baseRepaymentOffsetDays,
      );
      if (body.billingDay !== undefined && nextBillingDay === undefined) {
        return NextResponse.json({ ok: false, code: "INVALID_BILLING_DAY", error: "Billing day must be a day between 1 and 31 or month_end" }, { status: 400 });
      }
      if (nextRepaymentDayMode === "fixed" && body.repaymentDay !== undefined && nextRepaymentDay === undefined) {
        return NextResponse.json({ ok: false, code: "INVALID_REPAYMENT_DAY", error: "Repayment day must be an integer between 1 and 31" }, { status: 400 });
      }
      if (nextRepaymentDayMode === "offset" && body.repaymentOffsetDays !== undefined && nextRepaymentOffsetDays === undefined) {
        return NextResponse.json({ ok: false, code: "INVALID_REPAYMENT_OFFSET_DAYS", error: `Repayment offset days must be an integer between 0 and ${CREDIT_CARD_MAX_REPAYMENT_OFFSET_DAYS}` }, { status: 400 });
      }
      if (nextRepaymentDayMode === "offset" && nextRepaymentOffsetDays == null) {
        return NextResponse.json({ ok: false, code: "INVALID_REPAYMENT_OFFSET_DAYS", error: `Repayment offset days must be an integer between 0 and ${CREDIT_CARD_MAX_REPAYMENT_OFFSET_DAYS}` }, { status: 400 });
      }
      nextCreditBillingDay = nextBillingDay ?? null;
      data.repaymentDay = nextRepaymentDayMode === "offset" ? null : nextRepaymentDay;
      data.repaymentOffsetDays = nextRepaymentDayMode === "offset" ? nextRepaymentOffsetDays : null;
      data.creditLimit = existing.creditLimit;
      data.numberMasked = body.numberMasked !== undefined ? (String(body.numberMasked ?? "").trim() || null) : existing.numberMasked;
      const nextCardRole = body.cardRole !== undefined
        ? normalizeAccountCardRole(body.cardRole)
        : normalizeAccountCardRole(existing.cardRole);
      const requestedMode = body.creditBillMode !== undefined
        ? normalizeCreditBillMode(body.creditBillMode)
        : existing.creditBillMode;
      // 附属卡无条件合并账单：账单模式由卡别推导，UI 不再提供 supplementary 选项。
      data.cardRole = nextCardRole;
      data.creditBillMode = nextCardRole === "supplementary"
        ? "supplementary"
        : requestedMode === "supplementary" ? "separate" : requestedMode;
      data.billingDayTxPeriod = body.billingDayTxPeriod !== undefined
        ? normalizeCreditBillingDayTxPeriod(body.billingDayTxPeriod)
        : existing.billingDayTxPeriod;
    } else {
      data.billingDay = null;
      data.repaymentDay = null;
      data.repaymentOffsetDays = null;
      data.creditLimit = null;
      data.numberMasked = accountSupportsNumberMasked(nextKind)
        ? body.numberMasked !== undefined
          ? String(body.numberMasked ?? "").trim() || null
          : existing.numberMasked
        : null;
      data.creditBillMode = normalizeCreditBillMode(null);
      data.cardRole = normalizeAccountCardRole(null);
      data.billingDayTxPeriod = normalizeCreditBillingDayTxPeriod(null);
    }
    // 附属卡属性与主卡校验：切回主卡（且账单模式也不是附属卡）时自动清空；
    // 留在附属卡时允许只改所有人或只改主卡（未提交的字段沿用原值）。
    const nextModeForSupplementary = (data.creditBillMode ?? existing.creditBillMode) as ReturnType<typeof normalizeCreditBillMode>;
    const nextCardRoleForSupplementary = (data.cardRole ?? existing.cardRole) as ReturnType<typeof normalizeAccountCardRole>;
    /** 切成附属卡时要跟主卡对齐的账单属性；主卡没配账单日时保持为空，不做任何推断。 */
    let inheritedSupplementaryCredit: {
      billingDay: number | null;
      repaymentDay: number | null;
      repaymentOffsetDays: number | null;
      billingDayTxPeriod: string | null;
    } | null = null;
    if (
      nextCardRoleForSupplementary === "supplementary" ||
      nextModeForSupplementary === "supplementary" ||
      existing.creditBillMode === "supplementary" ||
      existing.cardRole === "supplementary" ||
      body.cardHolderName !== undefined ||
      body.primaryCardId !== undefined
    ) {
      const resolved = await resolveSupplementaryCardFields({
        writer: prisma,
        householdId: existing.householdId,
        institutionId: data.institutionId !== undefined
          ? (data.institutionId == null ? null : String(data.institutionId))
          : existing.institutionId,
        mode: nextModeForSupplementary,
        cardRole: nextCardRoleForSupplementary,
        cardHolderName: body.cardHolderName !== undefined ? body.cardHolderName : existing.cardHolderName,
        primaryCardId: body.primaryCardId !== undefined ? body.primaryCardId : existing.primaryCardId,
        excludeAccountId: id,
      });
      data.cardHolderName = resolved.cardHolderName;
      data.primaryCardId = resolved.primaryCardId;
      if (nextKind === "bank_credit" && nextCardRoleForSupplementary === "supplementary" && resolved.primary) {
        inheritedSupplementaryCredit = resolved.primary;
        // 附属卡不单独持有账单日 / 还款日 / 额度：全部沿用主卡。
        data.repaymentDay = resolved.primary.repaymentDay;
        data.repaymentOffsetDays = resolved.primary.repaymentOffsetDays;
        data.billingDayTxPeriod = normalizeCreditBillingDayTxPeriod(resolved.primary.billingDayTxPeriod);
        data.creditLimit = null;
      }
    }
    if (nextKind === "settlement") {
      data.institutionId = null;
      data.counterpartyId = nextCounterparty?.id ?? null;
    } else {
      data.counterpartyId = null;
    }
    if (nextKind === "investment") {
      if (body.investProductType !== undefined || existing.kind !== "investment") data.investProductType = normalizeFundProductType(body.investProductType ?? existing.investProductType) as any;
      const nextInvestProductType = String(data.investProductType ?? existing.investProductType ?? "");
      data.costBasisMethod = supportsCostBasisMethod(nextInvestProductType)
        ? normalizeCostBasisMethod(body.costBasisMethod ?? existing.costBasisMethod) as any
        : null;
      if (body.tradingCalendar !== undefined || body.investProductType !== undefined || existing.kind !== "investment") {
        data.tradingCalendar = resolveTradingCalendarForAccount(nextKind, nextInvestProductType, body.tradingCalendar ?? existing.tradingCalendar) as any;
      }
      const supportsDefaultFundQueryApi = nextInvestProductType === "fund" || nextInvestProductType === "money";
      if (body.defaultFundQueryApiId !== undefined || !supportsDefaultFundQueryApi) {
        data.defaultFundQueryApiId = supportsDefaultFundQueryApi ? String(body.defaultFundQueryApiId ?? "").trim() || null : null;
      }
    } else {
      data.investProductType = null;
      data.costBasisMethod = null;
      data.tradingCalendar = null;
      data.defaultFundQueryApiId = null;
    }
    if (nextKind === "investment" && String(data.investProductType ?? existing.investProductType ?? "") === "property") {
      data.fixedAssetType = normalizeFixedAssetType(body.fixedAssetType ?? existing.fixedAssetType) as any;
    } else {
      data.fixedAssetType = null;
    }
    const nextInvestProductTypeForInstitution = nextKind === "investment"
      ? String(data.investProductType ?? existing.investProductType ?? "fund")
      : null;

    const hasNextName = Object.prototype.hasOwnProperty.call(data, "name");
    const hasNextNumberMasked = Object.prototype.hasOwnProperty.call(data, "numberMasked");
    const nextName = hasNextName ? String(data.name ?? "").trim() : existing.name;
    const nextNumberMasked = hasNextNumberMasked ? data.numberMasked : existing.numberMasked;
    if (!nextName) return NextResponse.json({ ok: false, code: "NAME_REQUIRED", error: "Name is required" }, { status: 400 });

    const nextGroupId = data.groupId === undefined ? existing.groupId : String(data.groupId ?? "");
    if (!nextGroupId) return NextResponse.json({ ok: false, code: "OWNER_REQUIRED", error: "Owner is required" }, { status: 400 });
    const nextInstitutionId = nextKind === "settlement"
      ? null
      : data.institutionId === undefined
        ? existing.institutionId
        : data.institutionId
          ? String(data.institutionId)
          : null;
    if (nextGroupId) {
      const group = await prisma.accountGroup.findFirst({ where: { id: nextGroupId, householdId } });
      if (!group) return NextResponse.json({ ok: false, code: "OWNER_NOT_FOUND", error: "Owner not found in this household" }, { status: 400 });
    }
    const nextInstitution = nextInstitutionId
      ? await prisma.institution.findFirst({ where: { id: nextInstitutionId, householdId } })
      : null;
    if (nextInstitutionId) {
      if (!nextInstitution) return NextResponse.json({ ok: false, code: "INSTITUTION_NOT_FOUND", error: "Institution not found in this household" }, { status: 400 });
    }
    if (accountRequiresInstitution(nextKind, nextInvestProductTypeForInstitution) && !nextInstitution) {
      return NextResponse.json({ ok: false, code: "ACCOUNT_INSTITUTION_REQUIRED", error: ACCOUNT_INSTITUTION_REQUIRED_ERROR }, { status: 400 });
    }
    // 口径（2026-09-13）：贷款账户挂往来对象（贷款窗口借入）时无机构也算合法消费贷。
    if (nextIsConsumerLoan && !nextInstitution && !nextCounterparty) {
      return NextResponse.json({ ok: false, code: "CONSUMER_LOAN_INSTITUTION_REQUIRED", error: "Consumer loan accounts must be linked to a lending institution" }, { status: 400 });
    }
    if (isStockInvestmentAccount(nextKind, nextInvestProductTypeForInstitution) && !isStockAccountInstitutionType(nextInstitution?.type)) {
      return NextResponse.json({ ok: false, code: "STOCK_ACCOUNT_INSTITUTION_REQUIRED", error: STOCK_ACCOUNT_INSTITUTION_ERROR }, { status: 400 });
    }
    if (nextInstitution && !accountInstitutionTypeIsAllowed(nextKind, nextInvestProductTypeForInstitution, nextInstitution.type, { includeLegacyLiabilityInstitution: true })) {
      return NextResponse.json({ ok: false, code: "ACCOUNT_INSTITUTION_TYPE_MISMATCH", error: ACCOUNT_INSTITUTION_TYPE_ERROR }, { status: 400 });
    }
    const hasLiabilityOwner = Boolean(nextCounterparty?.id || nextInstitution?.id);
    data.liabilityDirection = nextKind === "bank_credit" || nextIsConsumerLoan
      ? "payable"
      : nextKind === "loan" && hasLiabilityOwner
        ? requestedLiabilityDirection ?? existing.liabilityDirection ?? (nextInstitution?.id ? "payable" : "receivable")
        : nextKind === "settlement" && nextCounterparty?.id
          ? requestedLiabilityDirection ?? existing.liabilityDirection ?? "receivable"
          : null;
    await assertAccountIdentityUnique(prisma, {
      householdId,
      groupId: nextGroupId,
      institutionId: nextInstitutionId,
      // 口径（2026-09-13）：挂在往来对象上的账户（往来款/贷款窗口借入的贷款账户）
      // 没有「所有人」语义，判重不按分组——同一往来对象 + 同名 = 重复。
      counterpartyId: nextKind === "settlement" || nextKind === "loan" ? nextCounterparty?.id ?? null : null,
      kind: nextKind,
      name: nextName,
      numberMasked: nextNumberMasked,
      excludeId: existing.id,
    });

    // —— 多币种父子层级（归属）：2026-12-22 用户裁定取消手动设置父账户 ——
    // 层级只由首次非本币记账/转入时自动懒升级产生；编辑已有账户不再允许改挂上级。
    const previousParentId = existing.parentId ?? null;
    const nextParentId = body.parentId === undefined
      ? previousParentId
      : String(body.parentId ?? "").trim() || null;
    const parentChanging = nextParentId !== previousParentId;
    if (parentChanging) {
      return NextResponse.json(
        {
          ok: false,
          code: "ACCOUNT_MANUAL_HIERARCHY_DISABLED",
          error: "Manual parent account changes are no longer supported",
        },
        { status: 400 },
      );
    }

    // 合并账单：独立卡改成合并账单、并入同机构同所有人的已有账单组时，账单日 / 还款日 /
    // 交易归属期一律沿用组里已有账单的那一份——后合并进来的卡不能改掉已合并卡的账单日。
    const nextBillModeForMerge = (data.creditBillMode ?? existing.creditBillMode) as ReturnType<typeof normalizeCreditBillMode>;
    const isMergingIntoCreditBillGroup =
      nextKind === "bank_credit" &&
      nextBillModeForMerge === "consolidated" &&
      nextCardRoleForSupplementary !== "supplementary" &&
      String(existing.creditBillMode ?? "") !== "consolidated";
    const billGroupMergeTarget = isMergingIntoCreditBillGroup
      ? await loadExistingCreditBillGroupSettings(prisma, {
          householdId,
          institutionId: nextInstitutionId,
          groupId: nextGroupId,
          currency: String(data.currency ?? existing.currency ?? ""),
          excludeAccountId: existing.id,
        })
      : null;
    if (billGroupMergeTarget) {
      data.repaymentDay = billGroupMergeTarget.repaymentDay;
      data.repaymentOffsetDays = billGroupMergeTarget.repaymentOffsetDays;
      if (billGroupMergeTarget.billingDayTxPeriod) {
        data.billingDayTxPeriod = normalizeCreditBillingDayTxPeriod(billGroupMergeTarget.billingDayTxPeriod);
      }
      if (billGroupMergeTarget.billingDay != null) {
        nextCreditBillingDay = billGroupMergeTarget.billingDay;
      }
    }

    const creditCycleRuleChanged =
      nextKind === "bank_credit" &&
      (
        existing.kind !== "bank_credit" ||
        nextInstitutionId !== existing.institutionId ||
        (body.billingDay !== undefined && nextCreditBillingDay !== existing.billingDay) ||
        (body.repaymentDay !== undefined && data.repaymentDay !== existing.repaymentDay) ||
        (body.repaymentDayMode !== undefined && data.repaymentOffsetDays !== existing.repaymentOffsetDays) ||
        (body.repaymentOffsetDays !== undefined && data.repaymentOffsetDays !== existing.repaymentOffsetDays) ||
        (body.billingDayTxPeriod !== undefined && data.billingDayTxPeriod !== existing.billingDayTxPeriod) ||
        (body.creditBillMode !== undefined && data.creditBillMode !== existing.creditBillMode) ||
        (data.primaryCardId !== undefined && String(data.primaryCardId ?? "") !== String(existing.primaryCardId ?? ""))
      );
    const creditRepaymentSubmitted =
      nextKind === "bank_credit" &&
      !billGroupMergeTarget &&
      (body.repaymentDay !== undefined || body.repaymentOffsetDays !== undefined || body.repaymentDayMode !== undefined);
    const creditRepaymentChanged =
      creditRepaymentSubmitted &&
      (data.repaymentDay !== existing.repaymentDay || data.repaymentOffsetDays !== existing.repaymentOffsetDays);

    // 账单组在保存前后可能变化（切合并/独立账单、换主卡）：旧组也要刷新缓存与派生列。
    const previousBillAccountIds = existing.kind === "bank_credit"
      ? await getCreditBillAccountIds(prisma, existing)
      : [];
    // —— 多币种开关（2026-12-22 用户裁定）：所有支持多币种的资金账户通用 ——
    // 允许手动改成本币，但取消前必须没有外币子户/外币流水；关闭后该账户不能再做多币种操作。
    const allowForeignCurrencySubmitted = body.allowForeignCurrency !== undefined;
    const requestedAllowForeignCurrency = !(
      body.allowForeignCurrency === false ||
      String(body.allowForeignCurrency ?? "").trim().toLowerCase() === "false"
    );
    const nextSupportsMultiCurrency = supportsMultiCurrencyHierarchy(nextKind);
    let hierarchyRootId = existing.parentId ?? existing.id;
    if (nextSupportsMultiCurrency && allowForeignCurrencySubmitted) {
      if (!requestedAllowForeignCurrency) {
        const rootRow = existing.parentId
          ? await prisma.account.findUnique({
              where: { id: existing.parentId },
              select: { id: true, isAggregate: true, currency: true, createdAt: true },
            })
          : existing;
        if (!rootRow) {
          return NextResponse.json({ ok: false, code: "ACCOUNT_NOT_FOUND", error: "Parent account not found" }, { status: 404 });
        }
        hierarchyRootId = rootRow.id;
        const children = await prisma.account.findMany({
          where: { householdId: existing.householdId, parentId: rootRow.id },
          select: { id: true, currency: true, createdAt: true },
          orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        });
        const hierarchyIds = [rootRow.id, ...children.map((child) => child.id)];
        // 账户的默认币种 = 最早创建的账户（懒升级时原账户原地降级为默认币种子户）。
        const defaultCurrency = normalizeCurrency(
          rootRow.isAggregate ? children[0]?.currency ?? rootRow.currency : rootRow.currency,
        );
        const hasForeignChild = children.some((child) => normalizeCurrency(child.currency) !== defaultCurrency);
        const foreignRecordCount = await prisma.txRecord.count({
          where: {
            householdId: existing.householdId,
            deletedAt: null,
            OR: [{ accountId: { in: hierarchyIds } }, { toAccountId: { in: hierarchyIds } }],
            NOT: { currency: defaultCurrency },
          },
        });
        if (hasForeignChild || foreignRecordCount > 0) {
          return NextResponse.json(
            {
              ok: false,
              code: "ACCOUNT_FOREIGN_CURRENCY_IN_USE",
              error: "This account already has foreign-currency sub-accounts or transactions; handle them before disabling multi-currency",
            },
            { status: 409 },
          );
        }
      }
      data.allowForeignCurrency = requestedAllowForeignCurrency;
    } else if (!nextSupportsMultiCurrency) {
      data.allowForeignCurrency = false;
    } else if (kindChanging) {
      data.allowForeignCurrency = defaultAllowForeignCurrency(nextKind);
    }

    const updated = await prisma.$transaction(async (tx) => {
      const next = await tx.account.update({ where: { id }, data });
      if (body.creditBillMode !== undefined && next.kind === AccountKind.bank_credit && next.creditBillMode === "consolidated") {
        // 设为合并账单：同机构同所有人的其他信用卡一起转为合并账单（只改自己会独自成组）。
        const convertedPeerIds = await unifyConsolidatedBillModeForAccount(tx, next);
        if (billGroupMergeTarget) {
          // 已有账单组的规则 / 周期留在原账单主账户；解析器若改选了这张卡或更早的卡当组内
          // 第一个，把原账单组的数据整套搬过去，并丢掉被并入卡原先作为独立账单的规则。
          const mergedBillIds = await getCreditBillAccountIds(tx, next);
          const mergedStorageId = mergedBillIds[0] ?? next.id;
          const ownerStorageId = billGroupMergeTarget.ownerStorageAccountId;
          if (mergedStorageId !== ownerStorageId) {
            await migrateCreditBillStorageAccount(tx, {
              fromAccountId: ownerStorageId,
              toAccountId: mergedStorageId,
            });
          }
          await discardCreditBillStorageArtifacts(
            tx,
            [next.id, ...convertedPeerIds].filter(
              (accountId) => accountId !== ownerStorageId && accountId !== mergedStorageId,
            ),
          );
        }
      }
      // 多币种开关是账户级属性：父账户与所有币种子户一起改，避免子户仍停在旧值。
      if (nextSupportsMultiCurrency && allowForeignCurrencySubmitted) {
        await tx.account.updateMany({
          where: {
            householdId: existing.householdId,
            OR: [{ id: hierarchyRootId }, { parentId: hierarchyRootId }],
          },
          data: { allowForeignCurrency: requestedAllowForeignCurrency },
        });
      }
      // 往来款「约定」：与账户同事务写入（kind 变成 settlement 才收；转成别的类型则清掉）
      const agreementSubmitted =
        body.agreementAnnualRate !== undefined ||
        body.agreementTermValue !== undefined ||
        body.agreementDueDate !== undefined;
      if (next.kind === "settlement" && (agreementSubmitted || existing.kind === "settlement")) {
        const agreement = agreementSubmitted
          ? parseSettlementAgreementInput({
              annualRate: body.agreementAnnualRate,
              termValue: body.agreementTermValue,
              dueDate: body.agreementDueDate,
            })
          : null;
        if (agreement) {
          await upsertSettlementAgreementForAccount(tx, { householdId, accountId: next.id, ...agreement });
        } else if (existing.kind !== "settlement") {
          await tx.settlementAgreement.deleteMany({ where: { householdId, accountId: next.id } });
        }
      } else if (existing.kind === "settlement" && next.kind !== "settlement") {
        await tx.settlementAgreement.deleteMany({ where: { householdId, accountId: next.id } });
      }
      return next;
    });
    // When costBasisMethod changes (MMH-20260921123017-5KVC), recalculate existing
    // positions. Identical PUT values do not recalculate; failures are logged
    // without blocking the account save.
    const costBasisMethodChanged = nextKind === "investment"
      && supportsCostBasisMethod(nextInvestProductTypeForInstitution ?? "")
      && data.costBasisMethod !== undefined
      && data.costBasisMethod !== null
      && String(data.costBasisMethod) !== String(existing.costBasisMethod ?? "");
    if (costBasisMethodChanged) {
      if (updated.investProductType === "stock") {
        await recalcStockPositions(updated.id).catch(logger.catchLog("cost basis method change recalc failed", "accounts/route.ts"));
      } else if (updated.investProductType === "fund" || updated.investProductType === "money") {
        await recalcFundPositions(updated.id).catch(logger.catchLog("cost basis method change recalc failed", "accounts/route.ts"));
      }
    }
    const brokerageCashAccount =
      updated.kind === AccountKind.investment && updated.investProductType === "stock"
        ? await ensureBrokerageCashAccountForStockAccount(prisma, updated)
        : null;
    let affectedCreditAccountIds: string[] = [];
    let finalBillingDay = updated.billingDay;
    if (updated.kind === "bank_credit") {
      const nextBillAccountIds = await getCreditBillAccountIds(prisma, updated);
      affectedCreditAccountIds = Array.from(new Set([...previousBillAccountIds, ...nextBillAccountIds]));
      const affectedCreditAccounts = await prisma.account.findMany({
        where: { id: { in: affectedCreditAccountIds }, householdId: updated.householdId, kind: "bank_credit" },
        select: { id: true, billingDay: true },
      });
      const priorBillingDayRows = affectedCreditAccountIds.map((accountId) => ({
        id: accountId,
        billingDay: accountId === existing.id && existing.kind === "bank_credit"
          ? existing.billingDay
          : affectedCreditAccounts.find((account) => account.id === accountId)?.billingDay ?? null,
      }));
      // 只同步本次保存后所属的账单组：同机构其他独立卡不受影响（设为合并账单时同组
      // 其他主卡已在更新事务里一并转为合并账单，这里同步到的就是整个合并组）。
      await syncCreditCardInstitutionSettings(prisma, {
        householdId: updated.householdId,
        accountIds: nextBillAccountIds,
        repaymentDay: updated.repaymentDay,
        repaymentOffsetDays: updated.repaymentOffsetDays,
        creditBillMode: updated.creditBillMode,
        cardRole: updated.cardRole,
        billingDayTxPeriod: updated.billingDayTxPeriod,
      });
      await prisma.$transaction(async (tx) => {
        if (billGroupMergeTarget) {
          // 并入已有合并账单组：整组基线只认组里已有的账单日 / 还款日，
          // 不能用这张卡原先作为独立账单时的旧值补基线。
          const mergedIds = await getCreditBillAccountIds(tx, updated);
          if (billGroupMergeTarget.billingDay != null) {
            await ensureInitialCreditCardBillingDayRules(tx, {
              accountIds: mergedIds,
              billingDay: billGroupMergeTarget.billingDay,
              repaymentDay: billGroupMergeTarget.repaymentDay,
              repaymentOffsetDays: billGroupMergeTarget.repaymentOffsetDays,
            });
          }
          await seedCreditCardRepaymentIntoRules(tx, {
            accountIds: mergedIds,
            repaymentDay: billGroupMergeTarget.repaymentDay,
            repaymentOffsetDays: billGroupMergeTarget.repaymentOffsetDays,
          });
        } else {
          for (const [billingDay, accountIds] of groupCreditCardIdsByBillingDay(priorBillingDayRows)) {
            await ensureInitialCreditCardBillingDayRules(tx, { accountIds, billingDay });
          }
          // 老数据还款日只在账户列里：先迁进规则表，后续改动才不会被规则同步覆盖。
          await seedCreditCardRepaymentIntoRules(tx, {
            accountIds: affectedCreditAccountIds,
            repaymentDay: existing.repaymentDay,
            repaymentOffsetDays: existing.repaymentOffsetDays,
          });
        }
        if (
          inheritedSupplementaryCredit?.billingDay != null &&
          inheritedSupplementaryCredit.billingDay !== existing.billingDay
        ) {
          // 附属卡不持有自己的账单日：把主卡的账单日当成一次变更记进规则，
          // 随后 syncCreditCardBillingDaysFromRules 会把 account.billingDay 对齐到主卡。
          await recordCreditCardBillingDayChange(tx, {
            accountIds: [updated.id],
            billingDay: inheritedSupplementaryCredit.billingDay,
            repaymentDay: inheritedSupplementaryCredit.repaymentDay,
            repaymentOffsetDays: inheritedSupplementaryCredit.repaymentOffsetDays,
          });
        }
        const billingDayChanged =
          body.billingDay !== undefined &&
          nextCreditBillingDay !== existing.billingDay &&
          nextCreditBillingDay != null;
        const ruleChangeBillingDay = nextCreditBillingDay ?? existing.billingDay;
        // 并入已有合并账单组时，新卡提交的账单日 / 还款日不能反过来改写组里已有账单。
        if (!billGroupMergeTarget && (billingDayChanged || creditRepaymentChanged) && ruleChangeBillingDay != null) {
          await recordCreditCardBillingDayChange(tx, {
            accountIds: nextBillAccountIds,
            billingDay: ruleChangeBillingDay,
            ...(creditRepaymentChanged
              ? {
                  repaymentDay: data.repaymentDay as number | null,
                  repaymentOffsetDays: data.repaymentOffsetDays as number | null,
                }
              : {}),
          });
        }
        const syncedBillingDays = await syncCreditCardBillingDaysFromRules(tx, {
          accountIds: affectedCreditAccountIds,
        });
        if (syncedBillingDays.has(updated.id)) {
          finalBillingDay = syncedBillingDays.get(updated.id) ?? null;
        }
        // 额度历史是唯一真源：先给存量额度补基线，再记录本次调整，最后把当前生效值同步回账户列。
        const nextCardRole = (data.cardRole ?? existing.cardRole) as ReturnType<typeof normalizeAccountCardRole>;
        const nextBillMode = (data.creditBillMode ?? existing.creditBillMode) as ReturnType<typeof normalizeCreditBillMode>;
        if (nextCardRole !== "supplementary" && nextBillMode !== "supplementary") {
          await ensureInitialCreditCardCreditLimitRule(tx, {
            accountIds: [updated.id],
            creditLimit: existing.kind === "bank_credit" && existing.creditLimit != null
              ? Number(existing.creditLimit)
              : null,
          });
          if (body.creditLimit !== undefined) {
            const requestedLimit = normalizeCreditLimitAmount(body.creditLimit as string | number | null | undefined);
            if (requestedLimit !== undefined) {
              const previousLimit = existing.creditLimit == null ? null : Number(existing.creditLimit);
              if (existing.kind !== "bank_credit" || previousLimit !== requestedLimit) {
                await recordCreditCardCreditLimitChange(tx, {
                  accountIds: [updated.id],
                  creditLimit: requestedLimit,
                  timeZone: await getHouseholdTimeZone(householdId),
                });
              }
            }
          }
          await syncCreditCardCreditLimitsFromRules(tx, { accountIds: [updated.id] });
        }
      });
      await invalidateCreditCardCycleCacheForAccountIds(
        affectedCreditAccountIds,
        // 并入已有合并账单组不改整组账单日，不能顺手清掉已合并卡的手工账期锁。
        { deleteManualCycles: creditCycleRuleChanged && !billGroupMergeTarget },
      );
    }
    // 归属变化后两个父账户的折合余额都要重算：旧父少了一个子户、新父多了一个。
    // 失败不阻塞保存（余额列下次重算会自愈），但必须留日志。
    if (parentChanging) {
      if (previousParentId) {
        await recomputeAggregateAccountBalance(prisma, previousParentId)
          .catch(logger.catchLog("recompute previous parent balance after parent change failed", "accounts/route.ts"));
      }
      if (nextParentId) {
        await recomputeAggregateAccountBalance(prisma, nextParentId)
          .catch(logger.catchLog("recompute next parent balance after parent change failed", "accounts/route.ts"));
      }
    }
    // 货基绑定区间：绑定/换绑开新段并自动关旧段，解绑关当前段；快照字段由服务函数同步。
    if (linkedFundIntent !== undefined) {
      try {
        if (linkedFundIntent === null) {
          await closeWalletLinkedFundSegment({
            householdId,
            accountId: updated.id,
            todayYmd: todayDateBusinessYmd(await getHouseholdTimeZone(householdId)),
          }).catch(async (error: unknown) => {
            // 老数据只有 Account 快照、没有区间记录：直接清快照即可。
            if (error instanceof WalletLinkedFundError && error.code === WALLET_LINKED_FUND_ERROR.segmentMissing) {
              await prisma.account.update({
                where: { id: updated.id },
                data: { linkedFundCode: null, linkedFundStartDate: null },
              });
              return;
            }
            throw error;
          });
        } else {
          await bindWalletLinkedFundSegment({
            householdId,
            accountId: updated.id,
            fundCode: linkedFundIntent.code,
            startDate: linkedFundIntent.startDateYmd,
          });
        }
      } catch (error) {
        if (error instanceof WalletLinkedFundError) {
          return NextResponse.json({ ok: false, code: error.code, error: error.message }, { status: 400 });
        }
        throw error;
      }
    }
    revalidateAfterSettingsChange();
    return NextResponse.json({
      ok: true,
      data: {
        id: updated.id,
        parentId: updated.parentId ?? null,
        kind: updated.kind,
        billingDay: finalBillingDay,
        repaymentDay: updated.repaymentDay,
        repaymentOffsetDays: updated.repaymentOffsetDays,
        creditBillMode: updated.creditBillMode,
        billingDayTxPeriod: updated.billingDayTxPeriod,
        cardRole: updated.cardRole,
        cardHolderName: updated.cardHolderName,
        primaryCardId: updated.primaryCardId,
        institutionId: updated.institutionId,
        note: updated.note,
        brokerageCashAccountId: brokerageCashAccount?.id ?? null,
        affectedCreditAccountIds,
        creditCycleRuleChanged,
      },
    });
  } catch (e) {
    if (isAccountIdentityUniqueError(e)) {
      return NextResponse.json({ ok: false, code: "ACCOUNT_IDENTITY_CONFLICT", error: e.message }, { status: e.status });
    }
    if (e instanceof SupplementaryCardError) {
      return NextResponse.json({ ok: false, code: e.code, error: e.message }, { status: e.status });
    }
    return NextResponse.json({ ok: false, code: "INTERNAL_ERROR", error: e instanceof Error ? e.message : "Update account failed" }, { status: 500 });
  }
}

// === Internal: PATCH (toggle active) ===
export async function PATCH(req: NextRequest) {
  try {
    const { householdId, user } = await getHouseholdScope();
    const body = await req.json();
    const id = String(body.id ?? "").trim();
    if (!id) return NextResponse.json({ ok: false, code: "MISSING_ID", error: "Missing account id" }, { status: 400 });

    const existing = await prisma.account.findUnique({ where: { id } });
    if (!existing) return NextResponse.json({ ok: false, code: "ACCOUNT_NOT_FOUND", error: "Account not found" }, { status: 404 });
    if (!isAdmin(user) && existing.householdId !== householdId) {
      return NextResponse.json({ ok: false, code: "FORBIDDEN", error: "Forbidden" }, { status: 403 });
    }

    await prisma.account.update({ where: { id }, data: { isActive: !existing.isActive } });
    revalidateAfterSettingsChange();
    return NextResponse.json({ ok: true });
  } catch (e) {
    return NextResponse.json({ ok: false, code: "INTERNAL_ERROR", error: e instanceof Error ? e.message : "Operation failed" }, { status: 500 });
  }
}

// === Internal: DELETE (permanent) ===
// Deletes the account permanently. When the account is referenced by records,
// the first DELETE without a password returns needPassword plus recordCount and
// toRecordCount; the caller then confirms by sending the admin password in the
// body, and the account, its records, and derived data are deleted permanently.
// id: Account.id
async function deleteAccountPermanently(accountId: string): Promise<{ deletedRecords: number }> {
  // Peer accounts whose balances change because their transactions referenced
  // the deleted account are recalculated after deletion.
  const referencingRows = await prisma.txRecord.findMany({
    where: { OR: [{ accountId }, { toAccountId: accountId }] },
    select: { accountId: true, toAccountId: true },
  });
  const peerAccountIds = new Set<string>();
  for (const row of referencingRows) {
    if (row.accountId && row.accountId !== accountId) peerAccountIds.add(row.accountId);
    if (row.toAccountId && row.toAccountId !== accountId) peerAccountIds.add(row.toAccountId);
  }

  const planIds = await prisma.regularInvestPlan.findMany({
    where: { accountId },
    select: { id: true },
  });

  await prisma.$transaction(async (tx) => {
    // Remove referencing transactions (cascades attachments, tags, installment sources).
    await tx.txRecord.deleteMany({ where: { accountId } });
    await tx.txRecord.deleteMany({ where: { toAccountId: accountId } });
    // Remove transactions generated by this account's regular invest plans.
    if (planIds.length > 0) {
      await tx.txRecord.deleteMany({
        where: { regularInvestPlanId: { in: planIds.map((plan) => plan.id) } },
      });
    }
    // cashAccountId has no cascade rule, so detach it before deleting the account.
    await tx.regularInvestPlan.updateMany({
      where: { cashAccountId: accountId },
      data: { cashAccountId: null },
    });
    await tx.regularInvestPlan.deleteMany({ where: { accountId } });
    // Derived data that is no longer meaningful.
    await tx.accountAlias.deleteMany({ where: { accountId } });
    await tx.creditCardCycle.deleteMany({ where: { accountId } });
    await tx.fundHolding.deleteMany({ where: { accountId } });
    await tx.preciousMetalHolding.deleteMany({ where: { accountId } });
    // Delete the account; remaining child tables cascade.
    await tx.account.delete({ where: { id: accountId } });
  });

  for (const peerId of peerAccountIds) {
    await recalcAndSaveAccountBalance(peerId).catch((error) => {
      console.error("recalc peer account balance after account delete failed", error);
    });
  }

  return { deletedRecords: referencingRows.length };
}

export async function DELETE(req: NextRequest) {
  try {
    const { householdId, user } = await getHouseholdScope();
    const id = req.nextUrl.searchParams.get("id");
    if (!id) return NextResponse.json({ ok: false, code: "MISSING_ID", error: "Missing account id" }, { status: 400 });

    const existing = await prisma.account.findUnique({ where: { id } });
    if (!existing) return NextResponse.json({ ok: false, code: "ACCOUNT_NOT_FOUND", error: "Account not found" }, { status: 404 });
    if (!isAdmin(user) && existing.householdId !== householdId) {
      return NextResponse.json({ ok: false, code: "FORBIDDEN", error: "Forbidden" }, { status: 403 });
    }

    // 至少保留一个现金账户和一个借记卡账户：删除最后一个同类账户会被拒绝。
    if (existing.kind === "cash" || existing.kind === "bank_debit") {
      const sameKindCount = await prisma.account.count({
        where: {
          householdId: existing.householdId,
          kind: existing.kind,
          isPlaceholder: { not: true },
          id: { not: id },
        },
      });
      if (sameKindCount === 0) {
        const isCash = existing.kind === "cash";
        return NextResponse.json({
          ok: false,
          code: isCash ? "LAST_CASH_ACCOUNT_DELETE_BLOCKED" : "LAST_DEBIT_ACCOUNT_DELETE_BLOCKED",
          error: isCash ? "不能删除最后一个现金账户" : "不能删除最后一个借记卡账户",
        }, { status: 409 });
      }
    }

    // Only active records require password confirmation. Soft-deleted history
    // is already removed from normal views and must not block account cleanup.
    const [recordCount, toRecordCount, plans] = await Promise.all([
      prisma.txRecord.count({ where: { accountId: id, deletedAt: null } }),
      prisma.txRecord.count({ where: { toAccountId: id, deletedAt: null } }),
      prisma.regularInvestPlan.findMany({ where: { accountId: id }, select: { id: true } }),
    ]);
    // 计划任务及其已生成的记录（还款/定投/存款到期等）会随账户一并删除，
    // 删除确认弹窗需要把这个级联范围展示给用户（2026-09-15）。
    const planGeneratedRecordCount = plans.length > 0
      ? await prisma.txRecord.count({
          where: { regularInvestPlanId: { in: plans.map((plan) => plan.id) }, deletedAt: null },
        })
      : 0;
    const planCount = plans.length;

    // preview=1：只返回删除影响范围，不执行删除。供删除确认弹窗展示级联范围。
    if (req.nextUrl.searchParams.get("preview") === "1") {
      return NextResponse.json({
        ok: true,
        data: { recordCount, toRecordCount, planCount, planGeneratedRecordCount },
      });
    }

    let body: { password?: string } | null = null;
    try { body = await req.json(); } catch { /* no body */ }
    const password = (body?.password ?? "").trim();

    if (recordCount === 0 && toRecordCount === 0) {
      await deleteAccountPermanently(id);
      revalidateAfterSettingsChange();
      return NextResponse.json({ ok: true });
    }

    if (!password) {
      return NextResponse.json({
        ok: false,
        code: "PASSWORD_REQUIRED_FOR_DELETE",
        error: "This account has records. Enter your password to delete the account and its records permanently.",
        needPassword: true,
        recordCount,
        toRecordCount,
        planCount,
        planGeneratedRecordCount,
      }, { status: 409 });
    }

    if (!user) return NextResponse.json({ ok: false, code: "UNAUTHORIZED", error: "Not signed in" }, { status: 401 });
    const verification = await verifySensitiveOperationPassword(password);
    if (!verification.ok) {
      return NextResponse.json({ ok: false, code: verification.code ?? "AUTH_VERIFICATION_FAILED", error: verification.error }, { status: verification.status });
    }

    await deleteAccountPermanently(id);
    revalidateAfterSettingsChange();
    return NextResponse.json({ ok: true });
  } catch (e) {
    return NextResponse.json({ ok: false, code: "INTERNAL_ERROR", error: e instanceof Error ? e.message : "Delete failed" }, { status: 500 });
  }
}

// === External: GET (summaries, supports cookie session and API key fallback) ===
export async function GET(req: Request) {
  let scope;
  try {
    scope = await getApiHouseholdScope(req);
  } catch (e) {
    return NextResponse.json({ ok: false, code: "UNAUTHORIZED", error: e instanceof Error ? e.message : "Unauthorized" }, { status: 401, headers: corsHeaders() });
  }

  const rows = await prisma.account.findMany({
    where: {
      ...scope.hidFilter,
      isActive: true,
      isPlaceholder: { not: true },
    },
    include: {
      AccountGroup: { select: { name: true } },
      Institution: { select: { name: true } },
    },
    orderBy: [{ kind: "asc" }, { name: "asc" }],
  });
  const [investBalByAccountId, displayBalanceByAccountId, creditBillGroup, insuranceDisplayBalanceByAccountId] = await Promise.all([
    computeInvestBalances(scope),
    getMaintainedAccountBalances(
      rows
        .filter((account) => !isPureInvestmentAccount(account))
        .map((account) => ({
          id: account.id,
          kind: account.kind,
          investProductType: account.investProductType,
          billingDay: account.billingDay,
        })),
      scope.hidFilter,
    ),
    loadCreditCardBillGroupBalances(
      rows.filter((account) => account.kind === AccountKind.bank_credit).map((account) => account.id),
    ),
    computeInsuranceAccountDisplayBalances(
      rows.filter((account) => account.kind === AccountKind.insurance).map((account) => account.id),
      scope.hidFilter,
    ),
  ]);
  const currentCreditBalanceByAccountId = creditBillGroup.balanceByAccountId;
  const creditBillStorageIdByAccountId = creditBillGroup.billStorageIdByAccountId;

  const accounts = rows
    .map((account) => ({
      id: account.id,
      name: account.name,
      parentId: account.parentId ?? null,
      isAggregate: account.isAggregate === true,
      balance: isPureInvestmentAccount(account)
        ? investBalByAccountId.get(account.id)?.marketValue ?? 0
        : account.kind === AccountKind.insurance
          ? insuranceDisplayBalanceByAccountId.get(account.id) ?? 0
          : account.kind === AccountKind.bank_credit
            ? currentCreditBalanceByAccountId.get(account.id) ?? toNumber(account.balance)
            : displayBalanceByAccountId.get(account.id) ?? toNumber(account.balance),
      count: 0,
      kind: account.kind,
      investProductType: account.investProductType,
      fixedAssetType: account.fixedAssetType,
      liabilityDirection: account.liabilityDirection,
      note: account.note,
      accountGroup: account.accountGroup,
      linkedFundCode: account.linkedFundCode,
      // 轻量货基模式：钱包直接挂代码后的计息起始日（编辑窗回填用）。
      linkedFundStartDate: account.linkedFundStartDate ? formatDateUtc(account.linkedFundStartDate) : null,
      // 卡别与附属卡属性（编辑窗回填用）；loadCommonData 已带出全部列，无需额外查询。
      cardRole: account.cardRole,
      cardHolderName: account.cardHolderName,
      primaryCardId: account.primaryCardId,
      allowForeignCurrency: supportsMultiCurrencyHierarchy(account.kind) && account.allowForeignCurrency !== false,
      currency: account.currency,
      groupName: account.kind === AccountKind.loan || account.kind === AccountKind.settlement ? "" : account.AccountGroup?.name ?? "",
      institutionName: account.Institution?.name ?? "",
      usageCount: account.usageCount,
      lastUsedAt: account.lastUsedAt ? account.lastUsedAt.toISOString() : null,
      // 合并账单组的去重键：组内每张卡余额相同，客户端求和同键只应计一次。
      creditBillStorageId: account.kind === AccountKind.bank_credit
        ? creditBillStorageIdByAccountId.get(account.id) ?? account.id
        : null,
    }))
    // Most frequently used accounts first, then alphabetical, so entry forms
    // (Web and Android) surface the accounts the user actually uses.
    .sort((a, b) => (b.usageCount - a.usageCount) || a.name.localeCompare(b.name, "zh-Hans-CN"));

  return NextResponse.json({ ok: true, accounts }, { headers: corsHeaders() });
}

/**
 * Android-friendly investment account list.
 * Returns real Account ids so native clients can call investment/fund APIs that require accountId.
 */
export async function HEAD() {
  return new NextResponse(null, { status: 405, headers: corsHeaders() });
}
