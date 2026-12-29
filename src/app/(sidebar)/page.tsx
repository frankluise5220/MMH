import { redirect } from "next/navigation";
// 名字不能叫 dynamic：本文件底部导出了路由段配置 `export const dynamic`。
import nextDynamic from "next/dynamic";
import { prisma } from "@/lib/db/prisma";
import { getRequestTimeZone } from "@/lib/server/business-time-zone";
import { connection } from "next/server";
import { cookies } from "next/headers";
import { AccountKind,   TransactionType, FundSubtype, RegularInvestStatus } from "@prisma/client";
import { institutionTypeLabel, isSettlementCounterpartyType, isInstitutionTypeOf, LOAN_DIALOG_INSTITUTION_TYPE_VALUES } from "@/lib/account-kinds";
import { institutionFullName } from "@/lib/institution-display";
import { getServerAccountDropdownRestrictType } from "@/lib/server/account-dropdown-restrict";
import { TransactionFormModal } from "@/components/TransactionFormModal";
import { MobileTransactionForm } from "@/components/mobile/MobileTransactionForm";
import { InvestmentFormModal } from "@/components/InvestmentFormModal";
import { StockTransactionFormModal } from "@/components/StockTransactionFormModal";
import { OpeningSetupModal } from "@/components/OpeningSetupModal";
import { ExchangeFundEntryHost } from "@/components/ExchangeFundEntryHost";
import { PropertyFormModal } from "@/components/PropertyFormModal";
import { WealthFormModal } from "@/components/WealthFormModal";
import { BondFormModal } from "@/components/BondFormModal";
import { DepositFormModal } from "@/components/DepositFormModal";
import { InsuranceFormModal } from "@/components/InsuranceFormModal";
import { InsuranceEntryEditBridge } from "@/components/InsuranceEntryEditBridge";
import { LiabilityTransactionModal } from "@/components/LiabilityTransactionModal";
import { RegularInvestForm } from "@/components/RegularInvestForm";
import { DashboardOverview } from "@/components/DashboardOverview";
import { UnifiedEntryLauncher } from "@/components/UnifiedEntryLauncher";
import { MoneyFundHeaderButton } from "@/components/accounts/MoneyFundHeaderButton";
import type { DetailEntry } from "@/components/DetailViewClient";
import { BasicDetailPanel } from "@/components/BasicDetailPanel";
import { ResizableVerticalSplit } from "@/components/ResizableVerticalSplit";
import type { BondShellEntry } from "@/components/BondShell";

/**
 * 视图壳子按需加载。它们各自只服务一个 view（投资/债券/存款/保险/固定资产/
 * 往来款/股票/账单），却在根路由里被静态 import，于是手机第一次打开「全部收支
 * 记录」也要把基金走势（recharts）和七个壳子的代码全下载下来。改成
 * `next/dynamic` 后：首屏只带当前视图用得到的那一个，切到别的视图时再按需取。
 * 默认 ssr 仍为 true，服务端照旧渲染出完整 HTML，没有「先空后填」。
 */
const FundShell = nextDynamic(() => import("@/components/FundShell").then((m) => m.FundShell));
const StockHoldingsPanel = nextDynamic(() => import("@/components/StockHoldingsPanel").then((m) => m.StockHoldingsPanel));
const ExchangeFundShell = nextDynamic(() => import("@/components/ExchangeFundShell").then((m) => m.ExchangeFundShell));
const PropertyShell = nextDynamic(() => import("@/components/PropertyShell").then((m) => m.PropertyShell));
const LiabilityShell = nextDynamic(() => import("@/components/LiabilityShell").then((m) => m.LiabilityShell));
const BondShell = nextDynamic(() => import("@/components/BondShell").then((m) => m.BondShell));
const DepositShell = nextDynamic(() => import("@/components/DepositShell").then((m) => m.DepositShell));
const InsuranceShell = nextDynamic(() => import("@/components/InsuranceShell").then((m) => m.InsuranceShell));
const CreditBillSummaryTable = nextDynamic(() =>
  import("@/components/CreditBillSummaryTable").then((m) => m.CreditBillSummaryTable),
);
const CreditBillDetailPanel = nextDynamic(() =>
  import("@/components/CreditBillDetailPanel").then((m) => m.CreditBillDetailPanel),
);


import { calculateWealthCashDividendProfit, recalcWealthPositions } from "@/lib/wealth-position";
import { computeDepositCashValueByAccount } from "@/lib/server/deposit-lot-balance";
import { computeDepositNonCertificateBalances, getMaintainedAccountBalances } from "@/lib/server/account-balance";
import { resolveStockFundingAccount } from "@/lib/server/brokerage-cash-account";
import { computeLiabilityDisplaySummary } from "@/lib/server/liability-display-summary";
import { loadLiabilityDbChain, type LiabilityDbChain } from "@/lib/server/liability-db-chain";
import {
  applyLiabilityRowEntryMetrics,
  buildLiabilityDetailEntriesViewData,
  buildLiabilityRepaymentScheduleRows,
  buildLiabilityRowsViewData,
} from "@/lib/server/liability-view-data";
import { loadCreditBillPageData } from "@/lib/server/credit-bill-page-data";
import {
  EMPTY_CREDIT_BILL_ENTRY_CHANNEL,
  creditBillScopeKey,
  loadCreditBillEntryChannel,
} from "@/lib/server/credit-bill-entry-channel";
import { readableTagWhere } from "@/lib/server/tag-scope";
import { prepareEntryUndo, saveEntryUndo } from "@/lib/server/entry-undo";
import { getCreditBillAccountIds, getCreditBillFamilyAccountIds } from "@/lib/server/credit-card-institution-settings";
import { formatCurrencyMoney, formatMoney } from "@/lib/format";
import { pnlClassFromRedUp } from "@/lib/client/colors";
import { getServerAccountDropdownGroupBy } from "@/lib/server/account-dropdown-group-by";
import { LiveAccountBalance } from "@/components/LiveAccountBalance";
import { AccountFxRateInline } from "@/components/AccountFxRateInline";
import { createFundTransactionWithCashFlows, detachFundTransactionCashFlow, findFundTransactionForEntryId, syncFundTransactionsFromTxRecords, upsertFundTransactionRefundCashFlow, type FundCashFlowInput } from "@/lib/fund/transactions";
import { getCachedHouseholdScope } from "@/lib/server/household-scope";
import { getHouseholdPreferences } from "@/lib/server/household-preferences";
import { attachEntryTags, replaceEntryTags } from "@/lib/server/entry-tags";
import { buildEntryBusinessLinkSummary, entryBusinessLinkSummaryInclude } from "@/lib/server/entry-business-link";
import {
  loadBondTransactionEntryLike,
  loadDepositTransactionDetailLike,
  loadInsuranceTransactionDetailLike,
  loadWealthTransactionEntryLike,
} from "@/lib/server/business-transaction-entries";
import { getInsuranceDetailCategoryName, getInsuranceDetailNote } from "@/lib/insurance/detail-display";
import { systemCategoryLabel } from "@/lib/system-category-labels";
import { repoCategoryLabel } from "@/lib/bond-entry-display";
import { compareCategoryOrder, sortCategorySources } from "@/components/categorySmartSelect";
import { computeInsuranceAccountDisplayBalances } from "@/lib/insurance/balance";
import { getInsuranceAction, insuranceCashValueDelta, isInsuranceCashInAction } from "@/lib/insurance/transaction";
import { loadCommonData, loadSelectedAccount, loadEntriesForAccount, loadEntriesPageForAccount, loadInvestAccountData, loadInvestBalances, loadFixedAssetPositionDisplay, loadFixedAssetTransactionEntries } from "@/lib/server/cached-data";
import { locateDetailEntryPage } from "@/lib/server/detail-page-query";
import { parseDetailDateRange } from "@/lib/server/detail-query-filters";
import { loadBondShellData, loadBondLotOptions, bondSubtypeLabelKey } from "@/lib/server/bond-shell-data";
import { loadRepoShellData } from "@/lib/server/repo-shell-data";
import { computePositionDisplay } from "@/lib/invest-balance";
import { loadExchangeFundShellData } from "@/lib/server/exchange-fund-shell";
import type { SmartSelectOption } from "@/components/SmartSelect";
import { revalidateAfterInvestChange, revalidateAfterTxChange } from "@/lib/server/revalidate";
import { compareDetailEntriesAsc, compareDetailEntriesDescBy, getDetailEntryDisplayDate } from "@/lib/detail-entry-order";
import { detailFilterScopeKey, loadDetailFilterState } from "@/lib/server/detail-filter-state";
import { rowWithLinkedInvestmentDisplayDate } from "@/lib/entry-reorder";
import { loadEntryLinkedInvestmentDisplay } from "@/lib/server/entry-business-display";
import { SIDEBAR_CREDIT_CARD_LABEL_TEMPLATE,
  buildAccountDisplayOption,
  buildFlatAccountOptions,
  normalizeCreditCardLabelTemplate,
  resolveAccountTableLabel,
  stripVisibleHoverParts, accountRenderSettings } from "@/lib/account-display";
import { getInvestmentAccountView, isCashLedgerAccount, isDepositAccount, isIncomeExpensePostingAccount, isIncomeExpenseOptionSourceAccount, isInsuranceCashAccount, isLoanOrSettlementAccountKind, isPureInvestmentAccount, isTransferOptionSourceAccount } from "@/lib/account-kind-utils";
import { ALL_CASH_DETAIL_SCOPE_ID, cashLedgerAccountIdsOf, cashLedgerFlowAccountId } from "@/lib/all-cash-entries";
import { normalizeLoanType, resolveLoanTypeValue } from "@/lib/loan-type";
import { resolveQuantityDecimals } from "@/lib/fund/unit-precision";
import { regularInvestFormAction } from "@/lib/server/sidebar-actions/regular-invest-actions";
import { fillFundNavFromCache } from "@/lib/server/sidebar-actions/fund-actions";
import { extractMetalToFixedAsset } from "@/lib/server/sidebar-actions/metal-actions";
import { createLiabilityTransaction } from "@/lib/server/sidebar-actions/liability-actions";
import {
  createReimbursement,
  deleteReimbursement,
  getReimbursementOverview,
  reimburseReimbursement,
  updateReimbursement,
  updateReimbursementItem,
  updateReimbursementItemInvoice,
} from "@/lib/server/sidebar-actions/reimbursement-actions";
import { createTransaction, editInvestment, updateTransactionFromDialog, renewDeposit, payDepositInterest } from "@/lib/server/sidebar-actions/transaction-actions";
import {
  listLoanRateAdjustmentsByAccountIds,
} from "@/lib/server/loan-rate-adjustments";
import { getInsuranceDisplayTypeLabel, getInsuranceMetricLabel, getInsuranceMetricMode } from "@/lib/insurance/display";
import { BALANCE_INITIALIZATION_SOURCE, BALANCE_RECONCILE_SOURCE, applyBalanceReconcileEntry, effectiveAmountForAccount, getBalanceReconcileTarget } from "@/lib/balance-reconcile";
import {  isCreditCardRepaymentTransfer, isFundBuyRefundCashLeg, TRANSACTION_SOURCE_MONEY_INCOME } from "@/lib/transaction-semantics";
import { ensureSettlementTransferCategory, resolveCategorySnapshot, resolveCreditCardRepaymentCategory } from "@/lib/default-categories";
import { getInvestmentCategoryName } from "@/lib/investment-category";
import { buildWealthCashFlowNote } from "@/lib/wealth-cash-note";
import { buildWealthHoldingOptions } from "@/lib/wealth-holdings";
import { linkExpenseToFixedAsset, syncLinkedFixedAssetTransactionFromCashEntry } from "@/lib/property/transactions";
import { normalizeCurrency } from "@/lib/currency";
import { shouldPreferLoanAutoDebitPlan, shouldPreferLoanScheduledPlan } from "@/lib/scheduled-task";
import { convertCurrencyAmounts, getHouseholdBaseCurrency } from "@/lib/server/fx-rates";
import { txRecordAccountScopeWhere } from "@/lib/transaction-account-scope";
import {
  DETAIL_ALL_FIRST_VIEWPORT_PAGE_SIZE,
  DETAIL_ALL_PAGE_SIZE,
  DETAIL_LAST_FIT_ROWS_COOKIE,
  DETAIL_PAGED_FIRST_FETCH_ROWS,
  DETAIL_PREFERENCES_COOKIE,
  decodeDetailPaginationPreference,
  normalizeDetailPage,
  normalizeDetailPageSize,
  readDetailPaginationPreferenceCookieValue,
} from "@/lib/detail-pagination-preference";
import { ACCOUNT_LABEL_FIELDS_COOKIE, accountLabelFieldsFromCookieValue } from "@/lib/server/account-label-fields";
import { getServerT } from "@/lib/server/i18n";
import { AccountTypeQuickEdit, type AccountQuickEditValue } from "@/components/AccountTypeQuickEdit";

export const dynamic = "force-dynamic";

import { formatDateUtc, toNumber, parseDateInputToUtc, todayDateBusinessYmd } from "@/lib/date-utils";
import { resolveHouseholdTimeZone } from "@/lib/server/business-time-zone";
import { parseDepositInterestPayout } from "@/lib/deposit-interest-payout";
import { depositSegmentInterest } from "@/lib/deposit-maturity";
import {
  buildCategoryExportLabels,
  buildDetailExportRows,
  detailExportHeader,
  exportAccountLabel,
  formatTransactionTypeLabel as formatType,
  type DetailExportEntryLike,
} from "@/lib/detail-export-rows";

/**
 * 投资族视图（由账户的 investProductType 决定的那几个）。
 * URL 里这几个值如果与账户自身类型不符，一律以账户为准，见下方 normalizedViewParam。
 */
const INVEST_FAMILY_VIEWS = new Set<string>([
  "investfund",
  "investmoney",
  "investwealth",
  "investbond",
  "investstock",
  "investexchange",
  "investproperty",
]);




type AccountQuickEditSource = {
  id: string;
  name: string;
  kind: unknown;
  currency?: string | null;
  note?: string | null;
  groupId?: string | null;
  institutionId?: string | null;
  counterpartyId?: string | null;
  liabilityDirection?: string | null;
  isConsumerLoan?: boolean | null;
  loanType?: string | null;
  billingDay?: number | null;
  repaymentDay?: number | null;
  repaymentOffsetDays?: number | null;
  creditLimit?: unknown;
  creditBillMode?: "separate" | "consolidated" | "supplementary" | null;
  cardRole?: "primary" | "supplementary" | null;
  cardHolderName?: string | null;
  primaryCardId?: string | null;
  numberMasked?: string | null;
  investProductType?: string | null;
  costBasisMethod?: string | null;
  fundUnitsDecimals?: number | null;
  tradingCalendar?: string | null;
  fixedAssetType?: string | null;
  /** 仅当查询带出该关系时才回填约定（undefined = 没查，语义上不能当作「清空」） */
  SettlementAgreement?: { annualRate?: unknown; termValue?: unknown; dueDate?: Date | null } | null;
};

function toAccountQuickEditValue(account: AccountQuickEditSource): AccountQuickEditValue {
  return {
    id: account.id,
    name: account.name,
    kind: String(account.kind),
    currency: account.currency,
    note: account.note,
    groupId: account.groupId,
    institutionId: account.institutionId,
    counterpartyId: account.counterpartyId,
    liabilityDirection: account.liabilityDirection,
    isConsumerLoan: account.isConsumerLoan,
    loanType: account.loanType,
    billingDay: account.billingDay,
    repaymentDay: account.repaymentDay,
    repaymentOffsetDays: account.repaymentOffsetDays,
    creditLimit: account.creditLimit == null ? null : String(account.creditLimit),
    creditBillMode: account.creditBillMode,
    cardRole: account.cardRole,
    numberMasked: account.numberMasked,
    investProductType: account.investProductType,
    costBasisMethod: account.costBasisMethod,
    fundUnitsDecimals: account.fundUnitsDecimals,
    tradingCalendar: account.tradingCalendar,
    fixedAssetType: account.fixedAssetType,
    ...(account.SettlementAgreement !== undefined
      ? {
          agreementAnnualRate: account.SettlementAgreement?.annualRate == null ? "" : String(account.SettlementAgreement.annualRate),
          agreementTermValue: account.SettlementAgreement?.termValue == null ? "" : String(account.SettlementAgreement.termValue),
          agreementDueDate: account.SettlementAgreement?.dueDate ? formatDateUtc(account.SettlementAgreement.dueDate) : "",
        }
      : {}),
  };
}


import { subtypeDisplay } from "@/lib/investment-config";

type DetailFilterColumn = "date" | "flow" | "type" | "category" | "related" | "remark";

const DETAIL_FILTER_SEPARATOR = "\u001F";

function parseDetailFilterParam(value: string | undefined) {
  if (!value) return [];
  return value.split(DETAIL_FILTER_SEPARATOR).map((v) => v.trim()).filter(Boolean);
}

function fundSubtypeInfo(
  t: (key: string, params?: Record<string, string | number>) => string,
  subtype: string | null | undefined,
  source: string | null | undefined,
  _amount: number,
  fundProductType?: string | null,
) {
  const base = subtypeDisplay(subtype, source);
  const baseLabel = { label: t(base.labelKey), cls: base.cls, textCls: base.textCls };
  if (fundProductType === "deposit") {
    if (subtype === "buy") return { label: t("deposit.subtype.buy"), cls: "bg-blue-50 text-blue-600" };
    if (subtype === "redeem") return { label: t("deposit.subtype.redeem"), cls: "bg-orange-50 text-orange-600" };
  }
  // Source-based overrides for the buy subtype (auto-invest / dividend reinvest / switch in).
  if (subtype === "buy" && source) {
    const srcLabels: Record<string, { label: string; cls: string; textCls?: string }> = {
      regular_invest: { label: t("fund.subtype.regular_invest"), cls: "bg-blue-50 text-blue-600" },
      dividend: { label: t("fund.subtype.dividend"), cls: "bg-emerald-50 text-emerald-600", textCls: "text-emerald-600" },
      switch: { label: t("fund.subtype.switch"), cls: "bg-blue-50 text-blue-600" },
    };
    return srcLabels[source] ?? baseLabel;
  }
  return baseLabel;
}

const ymdUtc = formatDateUtc;

function toValidDate(value: unknown): Date | null {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value;
  }
  if (typeof value === "string" || typeof value === "number") {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date;
  }
  return null;
}

function toIsoOrNull(value: unknown) {
  const date = toValidDate(value);
  return date ? date.toISOString() : null;
}

function toDateOnlyLocalOrNull(value: unknown) {
  const date = toValidDate(value);
  return date ? formatDateUtc(date) : null;
}

function toYmdOrNull(value: unknown) {
  const date = toValidDate(value);
  return date ? ymdUtc(date) : null;
}

/**
 * 存款存单的「预计利息」= 全期利息（起存日 → 到期日），与债券视图的
 * 「存续期预计利息总额」口径一致（见 bond-shell-data.ts）。已取走的部分看
 * 「已取利息」列，不在此扣减。公式与执行器保持一致：
 *   - 按月均分（monthly 计息基础 + 月付息周期）→ 本金 × 年利率 ÷ 12 × 期数，
 *     期数 = 全期覆盖的付息周期数（同 autoAccruePeriodicInterest）；
 *   - 其余走共享分段规则：整月跨度按 N/12，否则按存入日计息天数 / 365。
 * 缺少到期日或必要输入时返回 null。
 */
function calcDepositTotalInterest(params: {
  principal: number;
  annualRate: number | null | undefined;
  startDate: string | null | undefined;
  maturityDate: string | null | undefined;
  interestCalcBasis: string | null | undefined;
  payoutFrequency: string | null | undefined;
}): number | null {
  const { principal, annualRate, startDate, maturityDate, interestCalcBasis, payoutFrequency } = params;
  if (!(principal > 0) || annualRate == null || annualRate <= 0 || !startDate || !maturityDate) return null;
  const startUtc = parseDateInputToUtc(startDate);
  const maturityUtc = parseDateInputToUtc(maturityDate);
  if (!startUtc || !maturityUtc || maturityUtc <= startUtc) return null;
  const frequency = parseDepositInterestPayout(payoutFrequency);
  // 按月均分：每期固定 本金×年利率÷12，期数=全期覆盖的付息周期数（与执行器同式）。
  if (interestCalcBasis === "monthly" && frequency.kind === "periodic" && frequency.unit === "month") {
    const months = (maturityUtc.getUTCFullYear() - startUtc.getUTCFullYear()) * 12 + (maturityUtc.getUTCMonth() - startUtc.getUTCMonth());
    const periods = Math.max(1, Math.floor(months / frequency.interval));
    return Number(((principal * (annualRate / 100) * frequency.interval * periods) / 12).toFixed(2));
  }
  // 其余按分段规则：整月跨度按 N/12，否则存入日计息天数 / 365。
  const interest = depositSegmentInterest({
    principal,
    annualRatePercent: annualRate,
    startDate: startUtc,
    endDate: maturityUtc,
  });
  return interest > 0 ? interest : null;
}

function buildCategoryPathLabels(categories: Array<{ id: string; name: string; type: string; parentId: string | null }>) {
  const labelById = new Map<string, string>();
  for (const c of categories) {
    labelById.set(c.id, c.name);
  }
  return labelById;
}











export default async function Home({
  searchParams,
}: {
  searchParams: Promise<{
    account?: string;
    accountId?: string;
    tagId?: string;
    view?: string;
    /** 股票视图页签：`repo` = 直接落在逆回购页签（胶囊菜单入口用）。 */
    stockTab?: string;
    /** 绑定货基的钱包明细：1 = 表头「收益」开关勾上，列出货基收益行。 */
    showMoneyIncome?: string;
    // 表头筛选（第三层结果集）不再走 URL：URL 只留视图 / 时间轴 / 页码，筛选状态存在
    // `DetailFilterState`（按账簿 + 用户 + 作用域）。老链接上残留的 filters / tableFilters
    // 一律忽略，客户端第一次改筛选时会把它们从地址栏清掉。
    billMonth?: string;
    hideZeroBills?: string;
    hideSettledBills?: string;
    billPage?: string;
    pageSize?: string;
    detailPage?: string;
    symbol?: string;
    fundCode?: string;
    wealthProductId?: string;
    fundSort?: string;
    fundSortDir?: string;
    fundPageSize?: string;
    fundPage?: string;
    showCleared?: string;
    fixedAssetType?: string;
    liabilityPerson?: string;
    loanType?: string;
    /** Legacy alias of `loanType` (pre-2026-10-06 terminology). */
    debtLoanType?: string;
    detailAll?: string;
    _detailCache?: string;
    detailFilterDate?: string;
    detailFilterFlow?: string;
    detailFilterType?: string;
    detailFilterCategory?: string;
    detailFilterRelated?: string;
    detailFilterRemark?: string;
    detailDateFrom?: string;
    detailDateTo?: string;
    detailInFrom?: string;
    detailInTo?: string;
    detailOutFrom?: string;
    detailOutTo?: string;
    focusEntryId?: string;
    guide?: string;
  }>;
}) {
  const t = await getServerT();
  const params = await searchParams;
  await connection();
  // 2026-10-06 口径定版：视图参数值 debt → liability，旧值 view=debt 永久保留为别名。
  const rawViewParamValue = typeof params.view === "string" ? params.view.trim() : "";
  const viewParamValue = rawViewParamValue === "debt" ? "liability" : rawViewParamValue;
  const accountId = typeof params?.accountId === "string" ? params.accountId.trim() : "";
  const accountName = typeof params?.account === "string" ? params.account.trim() : "";
  const tagIdParam = typeof params?.tagId === "string" ? params.tagId.trim() : "";
  const fixedAssetTypeParam = typeof params?.fixedAssetType === "string" ? params.fixedAssetType.trim() : "";
  // If no account is selected, default to the overview page.
  if (!accountId && !accountName && !tagIdParam && viewParamValue !== "liability" && viewParamValue !== "investproperty" && viewParamValue !== "allcash") {
    redirect("/overview");
  }
  const viewParam = tagIdParam
    ? "detail"
    : viewParamValue === "bill"
      ? "bill"
      : viewParamValue === "detail"
        ? "detail"
        : viewParamValue === "allcash"
          ? "allcash"
        : viewParamValue === "investfund"
          ? "investfund"
        : viewParamValue === "investmoney"
          ? "investmoney"
          : viewParamValue === "investwealth"
            ? "investwealth"
            : viewParamValue === "investbond"
              ? "investbond"
            : viewParamValue === "investstock"
              ? "investstock"
              : viewParamValue === "investexchange"
                ? "investexchange"
              : viewParamValue === "investproperty"
                ? "investproperty"
                : viewParamValue === "regularinvest"
                  ? "regularinvest"
                  : viewParamValue === "liability"
                    ? "liability"
                    : viewParamValue === "deposit"
                      ? "deposit"
                      : "";
  const liabilityPersonParam = typeof params?.liabilityPerson === "string" ? params.liabilityPerson.trim() : "";
  // 2026-10-06 口径定版：贷款类型参数 debtLoanType → loanType，旧值永久保留为别名。
  const liabilityLoanTypeParam = normalizeLoanType(
    typeof params?.loanType === "string"
      ? params.loanType
      : typeof params?.debtLoanType === "string"
        ? params.debtLoanType
        : "",
  );
  const billMonthParam = typeof params?.billMonth === "string" ? params.billMonth.trim() : "";
  const billPageParam = typeof params?.billPage === "string" ? parseInt(params.billPage, 10) : 1;
  const billPage = Number.isFinite(billPageParam) && billPageParam >= 1 ? billPageParam : 1;

  // Read the cookie preference. The pagination cookie preserves the detail-table
  // context after an edit refresh.
  const cookieStore = await cookies();  // 「账户下拉按类型筛选」设置（默认开）。关掉时所有账户下拉都应显示全部账户 —— 用户定版「要关就关全面」。
  // 注意：只放宽【类型类】条件；占位符 / 停用 / 同所有人 这类条件仍须保留。
  const restrictAccountTypes = await getServerAccountDropdownRestrictType();
  const accountLabelFields = accountLabelFieldsFromCookieValue(cookieStore.get(ACCOUNT_LABEL_FIELDS_COOKIE)?.value);
  const isAllCashViewParam = viewParamValue === "allcash";
  const detailPaginationPref = decodeDetailPaginationPreference(
    readDetailPaginationPreferenceCookieValue(
      cookieStore.get(DETAIL_PREFERENCES_COOKIE)?.value,
      isAllCashViewParam ? ALL_CASH_DETAIL_SCOPE_ID : accountId,
    ),
  );
  // 该账户还没有自己的落地值时（新账户 / 清过 cookie），用这台设备最近一次
  // 自适应量到的行数当首屏兜底。同一窗口里所有账户能放的行数是一样的，比写死
  // 的 40 接近得多：1080p 窗口下 40 行会先溢小半屏，等浏览器量完才收缩。
  const lastFitRowsFallback = Math.min(
    Math.max(
      normalizeDetailPageSize(cookieStore.get(DETAIL_LAST_FIT_ROWS_COOKIE)?.value, 40),
      8,
    ),
    120,
  );
  // 「自适应」下 URL 里的 `pageSize` 只是历史遗留（旧版本会把落地值写进地址栏）：
  // 它不反映当前窗口，照它铺首屏就会先多出/少掉一截。自适应时以 cookie 里的
  // 落地值为准（其次用这台设备最近一次量到的行数），只有手选固定行数时才认 URL。
  const autoFitMode = detailPaginationPref?.autoFit !== false;
  const urlPageSizeParam = typeof params?.pageSize === "string" ? parseInt(params.pageSize, 10) : NaN;
  const pageSizeParam = !autoFitMode && Number.isFinite(urlPageSizeParam)
    ? urlPageSizeParam
    : detailPaginationPref?.pageSize ?? lastFitRowsFallback;
  const pageSize = normalizeDetailPageSize(pageSizeParam);
  const detailPageParam = typeof params?.detailPage === "string"
    ? parseInt(params.detailPage, 10)
    : detailPaginationPref?.detailPage ?? 1;
  const detailPage = normalizeDetailPage(detailPageParam);
  const detailAll = tagIdParam
    ? true
    : params?.detailAll === "1"
    ? true
    : typeof params?.detailAll === "string"
      ? false
      : detailPaginationPref?.detailAll ?? false;
  const detailDateFrom = typeof params?.detailDateFrom === "string" ? params.detailDateFrom.trim() : "";
  const detailDateTo = typeof params?.detailDateTo === "string" ? params.detailDateTo.trim() : "";
  const detailInFrom = typeof params?.detailInFrom === "string" ? params.detailInFrom.trim() : "";
  const detailInTo = typeof params?.detailInTo === "string" ? params.detailInTo.trim() : "";
  const detailOutFrom = typeof params?.detailOutFrom === "string" ? params.detailOutFrom.trim() : "";
  const detailOutTo = typeof params?.detailOutTo === "string" ? params.detailOutTo.trim() : "";
  const focusEntryId = typeof params?.focusEntryId === "string" ? params.focusEntryId.trim() : "";
  const guideParam = typeof params?.guide === "string" ? params.guide.trim() : "";
  const detailColumnFilters: Record<DetailFilterColumn, string[]> = {
    date: parseDetailFilterParam(params?.detailFilterDate),
    flow: parseDetailFilterParam(params?.detailFilterFlow),
    type: parseDetailFilterParam(params?.detailFilterType),
    category: parseDetailFilterParam(params?.detailFilterCategory),
    related: parseDetailFilterParam(params?.detailFilterRelated),
    remark: parseDetailFilterParam(params?.detailFilterRemark),
  };
  const hasDetailFilters =
    !!(detailDateFrom || detailDateTo || detailInFrom || detailInTo || detailOutFrom || detailOutTo) ||
    Object.values(detailColumnFilters).some((values) => values.length > 0);
  const rawFundCodeParam = typeof params?.fundCode === "string" ? params.fundCode.trim() : "";
  const wealthProductIdParam = typeof params?.wealthProductId === "string" ? params.wealthProductId.trim() : "";
  const fundSortParam = typeof params?.fundSort === "string" ? params.fundSort.trim() : "marketValue";
  const fundSortDirParam = params?.fundSortDir === "asc" ? "asc" : "desc";
  const fundPageSizeParam = typeof params?.fundPageSize === "string" ? parseInt(params.fundPageSize, 10) : 20;
  const fundPageSize = [10, 20, 40].includes(fundPageSizeParam) ? fundPageSizeParam : 20;
  const fundPageParam = typeof params?.fundPage === "string" ? parseInt(params.fundPage, 10) : 1;
  const fundPage = Number.isFinite(fundPageParam) && fundPageParam >= 1 ? fundPageParam : 1;
  const showCleared = params?.showCleared === "1";
  // 胶囊菜单「股票」直接落在逆回购界面：URL 用 `stockTab=repo` 表达这个页签状态，
  // 由 `StockHoldingsPanel` 在首屏读它（并在切页签时同步回 URL，见该组件 switchToRepo）。
  const stockTabRepo = params?.stockTab === "repo";

  // Read the up/down color scheme.
  const colorScheme = (cookieStore.get("colorScheme")?.value ?? "red_up_green_down") as "red_up_green_down" | "green_up_red_down";
  const creditCardLabelMode = cookieStore.get("mmh_credit_card_label_mode")?.value === "full_name" ? "full_name" : "short_last4";
  const creditCardLabelTemplate = normalizeCreditCardLabelTemplate(
    cookieStore.get("mmh_credit_card_label_template")?.value,
    creditCardLabelMode,
  );
  const creditBillHideZeroPref = cookieStore.get("mmh_credit_hide_zero_bills")?.value;
  const creditBillHideSettledPref = cookieStore.get("mmh_credit_hide_settled_bills")?.value;
  const hideZeroBills =
    typeof params?.hideZeroBills === "string"
      ? params.hideZeroBills === "1"
      : creditBillHideZeroPref === "1" || creditBillHideZeroPref === "true";
  const hideSettledBills =
    typeof params?.hideSettledBills === "string"
      ? params.hideSettledBills === "1"
      : creditBillHideSettledPref === "1" || creditBillHideSettledPref === "true";
  const isRedUp = colorScheme === "red_up_green_down";
  const ctx = await getCachedHouseholdScope();
  const { hidFilter, householdId } = ctx;
  const baseCurrency = await getHouseholdBaseCurrency(householdId);
  // 明细默认观测窗口（设置 → 显示，单位年；0 = 不限）。
  const { detailWindowYears } = await getHouseholdPreferences(householdId);
  // Color helper.
  const pnlCls = (n: number) => pnlClassFromRedUp(n, isRedUp);
  // Common data: shared across accounts, cached across requests.
  const common = await loadCommonData(hidFilter);
  const { categories, tags, groups, institutions, counterparties, preciousMetalDictionaries } = common;
  const metalTypes = preciousMetalDictionaries.types;
  const metalUnits = preciousMetalDictionaries.units;
  // Account balance/active state changes frequently and drives financial totals.
  // Read accounts fresh so sidebar, liability view, and detail pages use one source of truth.
  const accounts = await prisma.account.findMany({
    where: { isPlaceholder: { not: true }, ...hidFilter },
    include: {
      Institution: true,
      Counterparty: true,
      AccountGroup: true,
      SettlementAgreement: { select: { annualRate: true, termValue: true, dueDate: true } },
    },
    orderBy: [{ isActive: "desc" }, { name: "asc" }],
  });
  // selectedAccount: per-account, deduplicated at request level.
  const selectedAccount = await loadSelectedAccount(accountId || undefined, hidFilter);
  const fundUnitsDecimals = resolveQuantityDecimals(
    selectedAccount?.investProductType,
    selectedAccount?.fundUnitsDecimals,
  );
  const isBillAccount =
    (selectedAccount?.kind === AccountKind.bank_credit || selectedAccount?.kind === AccountKind.loan) ||
    !!selectedAccount?.billingDay;
  const billAccountIds = selectedAccount && isBillAccount
    ? await getCreditBillAccountIds(prisma, selectedAccount)
    : [];
  const billStorageAccountId = billAccountIds[0] ?? selectedAccount?.id ?? "";
  // 多币种信用卡的父壳/子户视图：通道要覆盖整张卡族（父壳+全部币种子户），否则跨币种
  // 消费/还款行两侧都不在账单组里，外币结转链与明细都看不到（2026-12-21 报障）。
  // 卡族是账单组的**扩展**而不是替换：合并账单组里其它卡（同机构同所有人同币种）
  // 的明细必须保留——卡族并集（2026-12-22 用户报障：2615 华夏合并账单看不到其它卡明细）。
  const billFamilyAccountIds = selectedAccount && isBillAccount
    ? await getCreditBillFamilyAccountIds(prisma, selectedAccount)
    : [];
  const billChannelAccountIds = [...new Set([...billAccountIds, ...billFamilyAccountIds])];
  const isLiabilityAccount = isLoanOrSettlementAccountKind(selectedAccount?.kind);
  const isInvestAccount = selectedAccount ? isPureInvestmentAccount(selectedAccount) : false;
  // 电子钱包视图表头的货基入口（2026-11-19 用户裁定：设定属于这只钱包，入口就放在
  // 这只钱包的视图表头上）。弹窗只针对当前这只钱包，不再给账户下拉框。
  const isWalletView = selectedAccount?.kind === AccountKind.ewallet;
  const moneyFundWallet = selectedAccount && isWalletView
    ? {
        id: selectedAccount.id,
        name: selectedAccount.name,
        kind: selectedAccount.kind,
        institutionName: selectedAccount.Institution?.name ?? null,
        institutionShortName: selectedAccount.Institution?.shortName ?? null,
        numberMasked: selectedAccount.numberMasked ?? null,
        currency: selectedAccount.currency ?? null,
        isActive: selectedAccount.isActive,
        linkedFundCode: selectedAccount.linkedFundCode ?? null,
        linkedFundStartDate: selectedAccount.linkedFundStartDate
          ? new Date(selectedAccount.linkedFundStartDate).toISOString()
          : null,
      }
    : null;
  const isDepositView = selectedAccount ? isDepositAccount(selectedAccount) : false;
  const isOverview = !viewParam && !accountId && !accountName;
  const isInsuranceView = selectedAccount?.kind === AccountKind.insurance;
  // 投资族视图只能由账户自身的 investProductType 决定，URL 里的陈旧值不得覆盖：
  // 旧版本（债券还没有 investbond 视图时）会给债券账户生成 view=investfund，
  // 用户留在标签页/收藏里的旧 URL 一刷新就会把债券账户渲染成基金视图。
  // 只有账户类型明确（investProductType 非空）时才纠正，避免影响历史脏数据。
  const accountInvestProductType = selectedAccount?.investProductType ?? "";
  const normalizedViewParam =
    viewParam && INVEST_FAMILY_VIEWS.has(viewParam) && isInvestAccount && accountInvestProductType
      ? getInvestmentAccountView(selectedAccount)
      : viewParam;
  const view: "bill" | "detail" | "allcash" | "investfund" | "investmoney" | "investwealth" | "investbond" | "investstock" | "investexchange" | "investproperty" | "regularinvest" | "liability" | "overview" | "deposit" | "insurance" =
    isLiabilityAccount
      ? "liability"
      : normalizedViewParam
        ? normalizedViewParam
        : isBillAccount
          ? "bill"
          : isDepositView
            ? "deposit"
          : isInsuranceView
            ? "insurance"
          : isInvestAccount
            ? getInvestmentAccountView(selectedAccount)
            : isOverview
              ? "overview"
          : "detail";
  const selectedWealthProductIdParam = view === "investwealth"
    ? (wealthProductIdParam || rawFundCodeParam)
    : "";
  const fundCodeParam = view === "investwealth" ? "" : rawFundCodeParam;
  const isAllCashView = view === "allcash";
  const cashLedgerAccountIds = isAllCashView ? cashLedgerAccountIdsOf(accounts) : [];
  const cashLedgerIdSet = new Set(cashLedgerAccountIds);
  const detailScopeAccountId = isAllCashView ? ALL_CASH_DETAIL_SCOPE_ID : accountId;
  // 「收益」开关（默认不显示货基每日结转行）出现在两处：①绑了货基的电子钱包视图
  // ——设定属于这只钱包；②「全部收支记录」——这份列表里同样混着那些钱包的收益行
  // （2026-11-26 用户要求）。账簿里一只绑货基的钱包都没有时，两个视图都不出现开关。
  const ledgerHasMoneyFundWallet = !!moneyFundWallet?.linkedFundCode
    || accounts.some((item) => item.kind === AccountKind.ewallet && !!item.linkedFundCode);
  const showMoneyIncomeToggle = !!moneyFundWallet?.linkedFundCode || (isAllCashView && ledgerHasMoneyFundWallet);
  const needsDetailEntries = view === "detail" || view === "allcash" || view === "deposit" || view === "insurance" || (view === "bill" && isBillAccount);

  // 账单视图只走一个读取通道：整卡流水读一次，月份列表 / 当期明细 / 还款汇总 /
  // 周期失效判定全部从这一份派生（见 `credit-bill-entry-channel.ts`）。
  // `loadCreditBillEntryChannel` 是 React `cache()`，同一次渲染里再取是同一个对象。
  const billEntryChannel =
    view === "bill" && isBillAccount && billChannelAccountIds.length > 0
      ? await loadCreditBillEntryChannel(householdId, creditBillScopeKey(billChannelAccountIds))
      : EMPTY_CREDIT_BILL_ENTRY_CHANNEL;

  const hid = { householdId };

  // 往来款/贷款视图的 DB 链（还款计划、LPR 折扣流水、全部负债流水、标签、报销关联）
  // 只依赖 accounts + householdId，与余额计算互不依赖。提前并发启动，让这几段查询与
  // getMaintainedAccountBalances 等并行执行——此前它们全部串行叠在余额之后，是切换
  // 往来对象时服务端耗时的大头；在负债段（liabilityAccounts 附近）await 回来。
  // 查询本体在 src/lib/server/liability-db-chain.ts，与 /api/v1/liability/detail 共用同一口径。
  const liabilityDbChainPromise: Promise<LiabilityDbChain | null> =
    view === "liability" ? loadLiabilityDbChain({ householdId, accounts }) : Promise.resolve(null);
  // 链在后台并发执行；若中途失败而主流程尚未 await 到它，先标记已处理，避免误报 unhandledRejection。
  liabilityDbChainPromise.catch(() => {});

  const where = isAllCashView
    ? cashLedgerAccountIds.length > 0
      ? {
          ...txRecordAccountScopeWhere(cashLedgerAccountIds),
          deletedAt: null,
          ...hid,
          // 「全部记录」默认不列出余额校准行；它仍是合法余额锚点，
          // 单账户明细照常显示，这里只裁多账户表的显示层。
          AND: [{ OR: [{ source: null }, { source: { not: BALANCE_RECONCILE_SOURCE } }] }],
        }
      : { id: { in: [] as string[] } }
    : accountId
    ? {
        ...txRecordAccountScopeWhere(accountId),
        deletedAt: null,
        ...hid,
      }
    : accountName
      ? { accountName: accountName, deletedAt: null, ...hid }
      : tagIdParam
        ? {
            deletedAt: null,
            ...hid,
            EntryTag: { some: { tagId: tagIdParam } },
          }
      : {
          deletedAt: null,
          account: {
            OR: [
              { kind: { not: AccountKind.investment } },
              { kind: AccountKind.investment, investProductType: "deposit" as any },
            ],
            ...hidFilter,
          },
        };

  const insuranceProductsForAccount =
    view === "insurance" && selectedAccount
      ? await prisma.insuranceProduct.findMany({
          where: { ...hidFilter, accountId: selectedAccount.id },
          include: { OwnerGroup: true, InsuredUser: true, InsuredPerson: true, PolicyholderPerson: true },
          orderBy: [{ name: "asc" }],
        })
      : [];
  const insuranceProductIdsForAccount = insuranceProductsForAccount.map((product) => product.id);

  // detailAll 也走分页查询：服务端只要一页，剩余的由客户端按块补齐
  // （BasicDetailPanel 的 reloadDetailPage）。服务端若按 detailAll 全量渲染，
  // 「全部收支记录」一次要塞 4 万多行 × 全部关联进 RSC payload —— 实测首页
  // HTML 122MB、首屏 30s+，表现就是「点全部交易记录打不开/失败」。
  const usePagedDetailEntries =
    needsDetailEntries &&
    ((view === "detail" && !!accountId) || (isAllCashView && cashLedgerAccountIds.length > 0)) &&
    !hasDetailFilters;
  // 导出只按视图（第一层）重取整份数据：表格即使因为表头筛选关掉了服务端分页，
  // 导出仍走服务端按账户 / 全部收支重取，不继承时间轴与表头筛选。
  const canServerLoadDetailExport =
    needsDetailEntries &&
    ((view === "detail" && !!accountId) || (isAllCashView && cashLedgerAccountIds.length > 0));
  // Sidebar may opt into the browser's completed snapshot. In that case
  // the client will render cached rows and revalidate them, so repeating the
  // full-ledger page query here only delays the route transition.
  // 「全部收支记录」同理：那份整份缓存在模块仓库里，RSC 再跑一遍几万行的分页
  // CTE 只是让路由切换多等 2-3 秒（实测 2.7s），客户端随后就用缓存把表格换掉了。
  // 「全部」模式也认这个提示：行本来就不从 RSC 取（由客户端分块补齐），
  // 服务端那页查询对它是纯浪费。
  const useClientDetailCache =
    params?._detailCache === "1" &&
    ((view === "detail" && !!accountId) || (isAllCashView && cashLedgerAccountIds.length > 0)) &&
    usePagedDetailEntries;
  // 明细的默认观测窗口：`设置 → 显示 → 明细默认观测窗口`（年，0 = 不限）。
  // 这不是 URL 筛选，但必须**在服务端就算进查询**：首屏那一页、`共 N 条`、页码
  // 总数都要是范围口径，否则 chip 说「近 3 年」、表头却报全量 4 万多条，进「全部」
  // 还会按全量去拉块 —— 时间轴就等于没掌控住全局。
  // 有表头筛选时不再叠加默认范围（用户明确要看哪一段就看哪一段）。
  const initialDetailDateRange = (() => {
    if (hasDetailFilters) return null;
    // 用户在时间轴里选过的范围（按视图单独存，见 `detailPaginationPref`）优先：
    // 刷新页面、切走再回来都按这段取首屏，不会「先按默认窗口取一页、客户端再
    // 重取一次」那种闪烁。
    const storedRange = detailPaginationPref?.range;
    if (storedRange) return { from: storedRange.from, to: storedRange.to };
    if (detailWindowYears <= 0) return null;
    const [year, month, day] = todayDateBusinessYmd().split("-");
    // 「N 年前的今天」可能不存在（2 月 29 日），落到 2 月 28 日。
    const from = `${Number(year) - detailWindowYears}-${month}-${day === "02-29" ? "28" : day}`;
    return { from, to: "" };
  })();
  const initialDetailRangeStr = initialDetailDateRange
    ? `${initialDetailDateRange.from}~${initialDetailDateRange.to}`
    : "";
  // 「全部」不定位页码（下面固定第 1 页），少跑一次定位查询；定位到具体记录由
  // 客户端在全量列表里滚动完成（`focusEntryId` → DetailViewClient）。
  const focusedDetailLocation = usePagedDetailEntries && focusEntryId && !detailAll
    ? await locateDetailEntryPage({
        accountIds: isAllCashView ? cashLedgerAccountIds : [accountId],
        householdId,
        entryId: focusEntryId,
        pageSize,
        sortAccountId: isAllCashView ? undefined : accountId,
        dateRange: parseDetailDateRange(initialDetailRangeStr),
      })
    : null;
  // 「全部」的首屏页永远是第 1 页：客户端进入「全部」后按第 1 页（`rowNumber`
  // 区间）开始补全量，页码偏好（cookie 里的 detailPage）在「全部」下没有意义。
  // 这里若跟着 detailPage=3 取第 3 页，首屏显示的就是第 121~180 行，和客户端随后
  // 补上的全量列表对不上，会先闪一下别的行。
  const pagedDetailPage = detailAll
    ? 1
    : focusedDetailLocation && focusedDetailLocation.index >= 0
      ? focusedDetailLocation.page
      : detailPage;
  // 「全部」首屏（服务端直出那一页）必须够填满一屏：分块补全量要几秒，若这一页
  // 只有 URL 里的 pageSize=18 行，底部就会空出几行白块（见
  // `DETAIL_ALL_FIRST_VIEWPORT_PAGE_SIZE`）。分页模式仍然严格按 pageSize 取。
  const pagedDetailPageSize = detailAll
    ? Math.max(pageSize, DETAIL_ALL_FIRST_VIEWPORT_PAGE_SIZE)
    : pageSize;
  // 分页模式首屏同样至少取一屏半（`DETAIL_PAGED_FIRST_FETCH_ROWS`）：页码 /
  // 总数仍按 pageSize 算，多取的行只让客户端有东西可显示 —— 「自适应」的落地
  // 行数要等浏览器量完才知道，服务端只能按 cookie 里的旧值取数，窗口变大后
  // 那个旧值偏小，首屏就会空一大片，只能等一次重取。多取几行后客户端本地切片
  // 即可，第一帧就铺满。
  const pagedDetailFetchRows = detailAll
    ? pagedDetailPageSize
    : Math.max(pageSize, DETAIL_PAGED_FIRST_FETCH_ROWS);
  // 首屏那一页也要按显示层口径排除余额校准行，否则「共 N 条」和页码会把
  // 隐藏的行算进去，翻页时还会冒出来。导出不走这里，仍是整份口径。
  // 表头筛选（第三层结果集）不再走 URL：服务端按 (账簿, 用户, 作用域) 从
  // `DetailFilterState` 读最新一份。URL 里残留的 filters / tableFilters 一律忽略。
  const detailFilterScope = detailFilterScopeKey(detailScopeAccountId, isInvestAccount);
  const detailFilterState = await loadDetailFilterState(ctx.user?.id ?? "", householdId, detailFilterScope);
  const pagedDetailScopedFilters = detailFilterState?.server ?? {};
  // 默认隐藏口径（收益 / 余额校准）要保留在分母里；表头筛选不能进分母。
  const implicitDetailHiddenOrigins = Array.from(new Set([
    ...(showMoneyIncomeToggle && params?.showMoneyIncome !== "1"
      ? [TRANSACTION_SOURCE_MONEY_INCOME]
      : []),
    ...(isAllCashView ? [BALANCE_RECONCILE_SOURCE] : []),
  ]));
  const pagedDetailHiddenOrigins = Array.from(new Set([
    ...(pagedDetailScopedFilters.entryOriginNot ?? []),
    ...implicitDetailHiddenOrigins,
  ]));
  // 表头徽标的分母 = 当前视图/时间范围下未做表头筛选的总数。深链接直接带筛选时
  // 首屏的 totalCount 已经是分子，所以按「只带默认隐藏口径」的谓词再数一遍 ——
  // 但**不再整份重取一次首屏**（那等于把全量账本 CTE + 排序 + 取 1 行算第二遍，
  // 筛选态首屏实测多花 0.7–1s）。分母随这一页的查询一起回来，见
  // `queryDetailPage` 的 `unfilteredCountFilters`。
  const hasPagedDetailTableFilters = Object.keys(pagedDetailScopedFilters).length > 0;
  const pagedDetailUnfilteredCountFilters = usePagedDetailEntries && !useClientDetailCache && hasPagedDetailTableFilters
    ? (implicitDetailHiddenOrigins.length > 0
        ? { entryOriginNot: implicitDetailHiddenOrigins }
        : {})
    : undefined;
  const pagedDetailData = usePagedDetailEntries && !useClientDetailCache
    ? await loadEntriesPageForAccount(
        isAllCashView ? cashLedgerAccountIds : accountId,
        // 绑货基的钱包 / 全部收支记录：「收益」开关没勾就在 SQL 显示层排除货基
        // 收益行；余额折叠链不过滤，收益仍然计入账户余额（只是不在表里列出）。
        //
        // 表头列筛选（分页模式下推）来自 `DetailFilterState`（按账簿/用户/作用域
        // 存的那一份，已不再写 URL）：首屏第一页就是按「时间轴范围内的全部记录」
        // 筛过的结果，`total` 也是筛选后的总数。
        JSON.stringify({
          ...hidFilter,
          filters: {
            ...pagedDetailScopedFilters,
            ...(pagedDetailHiddenOrigins.length > 0
              ? { entryOriginNot: pagedDetailHiddenOrigins }
              : {}),
          },
        }),
        pagedDetailPage,
        pagedDetailPageSize,
        initialDetailRangeStr,
        pagedDetailFetchRows,
        pagedDetailUnfilteredCountFilters,
      )
    : null;

  const rawEntries = useClientDetailCache
    ? []
    : pagedDetailData
    ? pagedDetailData.entries
    : needsDetailEntries
    ? accountId
      ? view === "insurance" && selectedAccount
        ? await prisma.txRecord.findMany({
            where: {
              ...hid,
              deletedAt: null,
              type: "investment",
              AND: [
                { OR: [{ source: "insurance" }, { source: "opening", insuranceProductId: { not: null } }] },
                {
                  OR: [
                    { accountId },
                    { toAccountId: accountId },
                    ...(insuranceProductIdsForAccount.length > 0
                      ? [{ insuranceProductId: { in: insuranceProductIdsForAccount } }]
                      : []),
                  ],
                },
              ],
            },
            include: {
              EntryTag: { include: { Tag: true } },
              Attachment: { select: { id: true, name: true, mimeType: true, url: true } },
              ...entryBusinessLinkSummaryInclude,
              account: { include: { Institution: { select: { name: true, shortName: true } }, AccountGroup: { select: { name: true } } } },
              toAccount: { include: { Institution: { select: { name: true, shortName: true } }, AccountGroup: { select: { name: true } } } },
            },
            orderBy: [{ date: "desc" }, { createdAt: "desc" }],
            take: DETAIL_ALL_PAGE_SIZE,
          })
        : view === "bill" && isBillAccount && billAccountIds.length > 0
          // 账单明细只有两种来源：单月用 `creditCardBillDetails.details`（账单页数据
          // 已经用同一条通道按当期筛过），只有 `billMonth=all` 才需要把整卡流水精装成
          // `DetailEntry`。月份模式若也在这里精装整卡，就是拿整卡几千行去渲染一期十几行。
          ? billMonthParam === "all"
            ? await billEntryChannel.loadDetailRows(
                billEntryChannel.activeRows.map((row) => row.id),
              )
            : []
          : await loadEntriesForAccount(accountId, JSON.stringify(hidFilter))
      : await prisma.txRecord.findMany({
          where,
          include: {
            EntryTag: { include: { Tag: true } },
            Attachment: { select: { id: true, name: true, mimeType: true, url: true } },
            ...entryBusinessLinkSummaryInclude,
            account: { include: { Institution: { select: { name: true, shortName: true } }, AccountGroup: { select: { name: true } } } },
            toAccount: { include: { Institution: { select: { name: true, shortName: true } }, AccountGroup: { select: { name: true } } } },
          },
          orderBy: [{ date: "desc" }, { createdAt: "desc" }],
          take: DETAIL_ALL_PAGE_SIZE,
        })
    : [];
  const flowAccountIdOf = (e: { accountId?: string | null; toAccountId?: string | null }) =>
    isAllCashView ? cashLedgerFlowAccountId(e, cashLedgerIdSet) : accountId;
  // 明细表口径：全部交易记录里每行按「流出方」展示，有对手方（转账 / 投资买卖 / 赎回）
  // 的金额恒为负；普通收支保留原符号。排序、筛选、导出必须与表格列一致。
  const detailFlowAmountOf = (e: { amount: unknown; accountId?: string | null; toAccountId?: string | null }) =>
    isAllCashView && e.toAccountId ? -Math.abs(toNumber(e.amount)) : effectiveAmountForAccount(e, flowAccountIdOf(e));
  // 明细表「账户」列用的那一侧：全部交易记录取流出方（与 DetailViewClient 同口径），
  // 其它视图仍是当前账户的资金侧。
  const detailFlowAccountIdOf = (e: { amount: unknown; accountId?: string | null; toAccountId?: string | null }) => {
    if (!isAllCashView || !e.toAccountId) return flowAccountIdOf(e);
    const fromIsCash = !!e.accountId && cashLedgerIdSet.has(e.accountId);
    const toIsCash = !!e.toAccountId && cashLedgerIdSet.has(e.toAccountId);
    return fromIsCash && toIsCash && toNumber(e.amount) >= 0 ? e.toAccountId : e.accountId;
  };
  // 基金 / 理财独立交易的 TxRecord 上没有 fundSubtype / fundArrivalDate（业务事实
  // 只存在 fund_transactions / wealth_transactions），展示接口会回填这几个字段；
  // 明细排序、日期筛选与导出必须用同一份兜底，否则赎回行会按申请日而不是到账日排
  // （现象：资金 10-08 才到账，却排在 09-24）。detail-page-query 的
  // fund_candidates / wealth_candidates 只覆盖了 SQL 一侧，这里补齐 JS 一侧。
  const linkedInvestmentDisplay = await loadEntryLinkedInvestmentDisplay(
    rawEntries.filter((entry) => entry.type === TransactionType.investment).map((entry) => entry.id),
    householdId,
  );
  const displayEntryOf = <T extends (typeof rawEntries)[number]>(entry: T) =>
    rowWithLinkedInvestmentDisplayDate(
      entry,
      linkedInvestmentDisplay.fund.get(entry.id) ?? null,
      linkedInvestmentDisplay.wealth.get(entry.id) ?? null,
    );
  const entryDisplayDate = (e: (typeof rawEntries)[number]) => {
    const row = displayEntryOf(e);
    return getDetailEntryDisplayDate(row, flowAccountIdOf(row));
  };
  // 多账户（全部收支记录）里每一行的资金账户不同，必须逐行解析生效日。
  const entries = [...rawEntries]
    .map((entry) => displayEntryOf(entry))
    .sort((a, b) => compareDetailEntriesDescBy(a, b, (row) => getDetailEntryDisplayDate(row, flowAccountIdOf(row))));
  const accountMetaById = new Map(accounts.map((account) => [account.id, account]));
  const isSettlementLiabilityAccountId = (id?: string | null) => {
    if (!id) return false;
    const account = accountMetaById.get(id);
    if (!account) return false;
    return account.kind === AccountKind.settlement || (account.kind === AccountKind.loan && !!account.counterpartyId);
  };
  const isCreditCardRepaymentForDisplay = (e: DetailExportEntryLike) => {
    if (isSettlementLiabilityAccountId(e.accountId) || isSettlementLiabilityAccountId(e.toAccountId)) return false;
    return isCreditCardRepaymentTransfer({
      type: e.type,
      accountKind: e.account?.kind ?? accountMetaById.get(e.accountId ?? "")?.kind ?? null,
      toAccountKind: e.toAccount?.kind ?? accountMetaById.get(e.toAccountId ?? "")?.kind ?? null,
    });
  };
  const getEntryDisplayNote = (e: DetailExportEntryLike) => {
    const fromNote = (e.note ?? "").trim();
    const receiverNote = (e.toNote ?? "").trim();
    const displayNote = !flowAccountIdOf(e)
      ? fromNote
      : e.toAccountId === flowAccountIdOf(e) ? (receiverNote || fromNote) : fromNote;
    return getInsuranceDetailNote({
      source: e.source,
      fundName: e.fundName,
      fundSubtype: e.fundSubtype,
      note: displayNote,
    });
  };
  const getDetailFilterColumnValue = (e: (typeof entries)[number], column: DetailFilterColumn) => {
    const amount = toNumber(e.amount);
    const effectiveAmount = detailFlowAmountOf(e);
    const balanceTarget = getBalanceReconcileTarget(e);
    if (column === "date") return entryDisplayDate(e).toISOString().slice(0, 10);
    if (column === "flow" && balanceTarget != null && e.source === BALANCE_INITIALIZATION_SOURCE) return t("detailView.initialBalance");
    if (column === "flow" && e.source === BALANCE_RECONCILE_SOURCE) return t("detailView.balanceReconcile");
    if (column === "flow") return effectiveAmount >= 0 ? t("detail.column.inflow") : t("detail.column.outflow");
    if (column === "type" && balanceTarget != null && e.source === BALANCE_INITIALIZATION_SOURCE) return t("detailView.initialBalance");
    if (column === "type" && e.source === BALANCE_RECONCILE_SOURCE) return t("detailView.balanceReconcile");
    if (column === "type") {
      if (e.source === "opening") return t("openingSetup.button");
      if (e.source === "insurance") return getInsuranceDetailCategoryName(e);
      if ((e.source === "advance" || e.source === "reimbursement") && e.type !== TransactionType.expense) return t("txForm.advance");
      if (e.type === "investment" && e.fundProductType === "deposit") {
        // Deposits read as transfers + interest income, never as 投资.
        const subtype = String(e.fundSubtype ?? "");
        if (subtype === "dividend_cash" || subtype === "dividend_reinvest") return t("deposit.subtype.dividend");
        if (subtype === "redeem" || subtype === "switch_out") return t("detailView.depositWithdraw");
        if (subtype === "buy") return t("txForm.depositIn");
        return t("detailView.deposit");
      }
      return e.type === "investment" && e.fundSubtype ? (fundSubtypeInfo(t, e.fundSubtype, e.source, amount, e.fundProductType)?.label ?? formatType(t, e.type)) : formatType(t, e.type);
    }
    if (column === "category") {
      if (isCreditCardRepaymentForDisplay(e)) return t("transaction.category.creditCardRepayment");
      // 逆回购行按逆回购自己的分类显示，不能沿用落库时的「城投债…」分类名。
      const repoLabel = repoCategoryLabel(e, t);
      if (repoLabel) return repoLabel;
      const categoryLabel = systemCategoryLabel(e.categoryName, t);
      if (categoryLabel) return categoryLabel;
      if (e.type === TransactionType.income && e.source === "advance") {
        return t("systemCategory.reimbursement");
      }
      if (e.type === TransactionType.investment) {
        if (e.source === "opening") return t("openingSetup.button");
        if (e.source === "insurance") return getInsuranceDetailCategoryName(e);
        return e.categoryName || getInvestmentCategoryName(e) || t("detail.emptyValue");
      }
      return getInsuranceDetailCategoryName(e) || t("detail.emptyValue");
    }
    if (column === "related") {
      // 全部交易记录里「账户」列固定是流出方，关联账户固定是收入方 toAccount；
      // 单账户明细才按当前账户判断本行属于哪一侧（与 DetailViewClient 同口径）。
      const flowId = flowAccountIdOf(e);
      const related = isAllCashView
        ? (e.toAccountName ?? "")
        : (flowId && e.toAccountId === flowId ? (e.accountName ?? "") : (e.toAccountName ?? ""));
      return related.trim() || t("detail.emptyValue");
    }
    return getEntryDisplayNote(e) || t("detail.emptyValue");
  };
  const detailDateInRange = (v: string) => {
    let f = detailDateFrom;
    let t = detailDateTo;
    if (f && t && f > t) {
      const tmp = f; f = t; t = tmp;
    }
    if (!f && !t) return true;
    if (!v) return false;
    if (f && v < f) return false;
    if (t && v > t) return false;
    return true;
  };

  const parseRangeNumber = (v: string) => {
    const n = parseFloat(v);
    return Number.isFinite(n) ? n : null;
  };
  const detailInFromN = parseRangeNumber(detailInFrom);
  const detailInToN = parseRangeNumber(detailInTo);
  const detailOutFromN = parseRangeNumber(detailOutFrom);
  const detailOutToN = parseRangeNumber(detailOutTo);

  const detailNumberInRange = (n: number, fromN: number | null, toN: number | null) => {
    let f = fromN;
    let t = toN;
    if (f != null && t != null && f > t) {
      const tmp = f; f = t; t = tmp;
    }
    if (f != null && n < f) return false;
    if (t != null && n > t) return false;
    return true;
  };

  const filteredEntries = entries.filter((e) => (Object.keys(detailColumnFilters) as DetailFilterColumn[]).every((column) => {
    const allowedValues = detailColumnFilters[column];
    const v = getDetailFilterColumnValue(e, column);
    if (allowedValues.length > 0 && !allowedValues.includes(v)) return false;
    if (column === "date" && (detailDateFrom || detailDateTo) && !detailDateInRange(v)) return false;
    return true;
  }));
  const filteredEntries2 = filteredEntries.filter((e) => {
    const effectiveAmount = detailFlowAmountOf(e);
    const inflow = effectiveAmount > 0 ? effectiveAmount : null;
    const outflow = effectiveAmount < 0 ? -effectiveAmount : null;
    if ((detailInFromN != null || detailInToN != null)) {
      if (inflow == null) return false;
      if (!detailNumberInRange(inflow, detailInFromN, detailInToN)) return false;
    }
    if ((detailOutFromN != null || detailOutToN != null)) {
      if (outflow == null) return false;
      if (!detailNumberInRange(outflow, detailOutFromN, detailOutToN)) return false;
    }
    return true;
  });
  const detailFilteredCount = pagedDetailData?.totalCount ?? filteredEntries2.length;
  const detailOriginalCount = pagedDetailData?.unfilteredTotalCount
    ?? pagedDetailData?.totalCount
    ?? entries.length;
  const detailTotalPages = Math.max(1, Math.ceil(detailFilteredCount / pageSize));
  const focusEntryIndex = focusEntryId
    ? filteredEntries2.findIndex((entry) => entry.id === focusEntryId)
    : -1;
  const focusDetailPage = focusEntryIndex >= 0
    ? Math.floor(focusEntryIndex / pageSize) + 1
    : null;
  const safeDetailPage = detailAll
    ? 1
    : Math.min(focusDetailPage ?? pagedDetailData?.page ?? detailPage, detailTotalPages);
  const categoryLabels = buildCategoryPathLabels(categories);
  // 导出行的唯一生成点（`@/lib/detail-export-rows`）：按交易日期范围重新取数的那条
  // 导出路径也走同一个生成器，两条路径的列必须逐字一致。
  const normalExportEntryRows = buildDetailExportRows(filteredEntries2, {
    t,
    categoryExportLabels: buildCategoryExportLabels(t, categories),
    isCreditCardRepayment: isCreditCardRepaymentForDisplay,
    flowAccountIdOf,
    tableAccountIdOf: detailFlowAccountIdOf,
    flowAmountOf: detailFlowAmountOf,
    dateOf: (e) => entryDisplayDate(e).toISOString().slice(0, 10),
    accountLabelOf: (id) => exportAccountLabel(accountMetaById.get(id ?? "")),
  });
  const normalExportRows = [detailExportHeader(t), ...normalExportEntryRows.map((item) => item.row)];
  const normalExportRowsByEntryId = Object.fromEntries(normalExportEntryRows.map((item) => [item.id, item.row]));
  const normalExportFilename = t("sidebar.export.filename", {
    name: isAllCashView ? t("nav.allCashEntries") : selectedAccount?.name || accountName || t("statistics.allAccounts"),
  });

  const expenseCategories = categories
    .filter((c) => c.type === "expense")
    .map((c) => ({ ...c, label: categoryLabels.get(c.id) ?? c.name }))
    .sort(compareCategoryOrder);
  const incomeCategories = categories
    .filter((c) => c.type === "income")
    .map((c) => ({ ...c, label: categoryLabels.get(c.id) ?? c.name }))
    .sort(compareCategoryOrder);
  const advanceCategories = categories
    .filter((c) => c.type === "advance")
    .map((c) => ({ ...c, label: categoryLabels.get(c.id) ?? c.name }))
    .sort(compareCategoryOrder);
  const categoryBatchReplaceOptions = (() => {
    const typeLabels: Record<string, string> = {
      expense: t("stats.expenseCategories"),
      income: t("categoryType.income"),
      advance: t("categoryType.advance"),
      transfer: t("categoryType.transfer"),
      investment: t("categoryType.investment"),
    };
    const typeOrder = ["expense", "income", "advance", "transfer", "investment"];
    const options: Array<{
      value: string;
      label: string;
      subLabel?: string;
      parentId?: string;
      isHeader?: boolean;
      isGroup?: boolean;
      categoryType?: string;
    }> = [];
    const indent = "　";

    for (const type of typeOrder) {
      const typedCategories = categories.filter((category) => category.type === type);
      if (typedCategories.length === 0) continue;

      const childrenByParentId = new Map<string | null, typeof typedCategories>();
      for (const category of typedCategories) {
        const key = category.parentId ?? null;
        const list = childrenByParentId.get(key) ?? [];
        list.push(category);
        childrenByParentId.set(key, list);
      }
      for (const [parentId, list] of childrenByParentId) {
        childrenByParentId.set(parentId, sortCategorySources(list));
      }

      const headerId = `category-type:${type}`;
      options.push({ value: headerId, label: typeLabels[type] ?? type, isHeader: true, categoryType: type });

      function walk(parentId: string | null, level: number, parentOptionId: string) {
        const children = childrenByParentId.get(parentId) ?? [];
        for (const child of children) {
          const hasChildren = (childrenByParentId.get(child.id) ?? []).length > 0;
          options.push({
            value: child.id,
            label: `${indent.repeat(level)}${systemCategoryLabel(child.name, t)}`,
            subLabel: typeLabels[type] ?? type,
            parentId: parentOptionId,
            isGroup: hasChildren,
            categoryType: type,
          });
          if (hasChildren) walk(child.id, level + 1, child.id);
        }
      }

      walk(null, 0, headerId);
    }

      return options;
  })();
  const tagBatchReplaceOptions = tags.map((tag) => ({
    value: tag.id,
    label: tag.name,
    color: tag.color,
  }));

  const [cashDisplayBalanceByAccountId, insuranceDisplayBalanceByAccountId, liabilityDisplaySummary, investBalances] = await Promise.all([
    getMaintainedAccountBalances(
      accounts
        .filter((account) => !isPureInvestmentAccount(account) && account.kind !== AccountKind.insurance)
        .map((account) => ({
          id: account.id,
          kind: account.kind,
          investProductType: account.investProductType,
          billingDay: account.billingDay,
        })),
      hidFilter,
    ),
    computeInsuranceAccountDisplayBalances(
      accounts
        .filter((account) => account.kind === AccountKind.insurance)
        .map((account) => account.id),
      hidFilter,
    ),
    computeLiabilityDisplaySummary(ctx),
    loadInvestBalances(JSON.stringify(hidFilter)),
  ]);
  const investBalByAccountId = new Map(Object.entries(investBalances));

  const accountDisplayValueById = new Map<string, number>();
  for (const account of accounts) {
    // 信用卡余额来自账单周期，这份汇总里一律不计（与单卡口径一致，见
    // getMaintainedAccountBalances）；多币种信用卡父卡也不能退到 account.balance，
    // 否则升级后净值会凭空多出一份欠款。
    const value = account.kind === AccountKind.bank_credit
      ? 0
      // 父账户（聚合账户）没有明细：余额只能用子户按本位币折算后维护进去的
      // `account.balance`，明细口径会把它算成 0（2026-10-18）。
      : account.isAggregate
      ? toNumber(account.balance)
      // 投资账户没有「余额」这回事（2026-12-09 用户口径）：资金账户才有余额，
      // 投资账户一律是市值。`Account.balance` 对投资账户没有意义，绝不能兜底，
      // 否则一个历史残值会以「市值」的面目出现在表头（曾出现 ¥15,283,349.26）。
      : isPureInvestmentAccount(account)
      ? investBalByAccountId.get(account.id)?.marketValue ?? 0
      : account.kind === AccountKind.insurance
        ? insuranceDisplayBalanceByAccountId.get(account.id) ?? 0
        : isLoanOrSettlementAccountKind(account.kind)
          ? liabilityDisplaySummary.balanceByAccountId.get(account.id) ?? cashDisplayBalanceByAccountId.get(account.id) ?? toNumber(account.balance)
          : cashDisplayBalanceByAccountId.get(account.id) ?? toNumber(account.balance);
    accountDisplayValueById.set(account.id, value);
  }
  const netWorthConversion = await convertCurrencyAmounts({
    householdId,
    // 只统计根账户：子账户已被父账户代表，计入就是双计（2026-10-18 用户裁定）。
    amounts: accounts
      .filter((account) => !account.parentId)
      .map((account) => ({
        amount: accountDisplayValueById.get(account.id) ?? 0,
        currency: account.currency,
      })),
    toCurrency: baseCurrency,
    refreshMissing: true,
  });
  const fxRateByCurrency = new Map(netWorthConversion.rates.map((rate) => [rate.fromCurrency, rate]));
  const convertedAccountValueById = new Map<string, number | null>();
  for (const account of accounts) {
    const rate = fxRateByCurrency.get(normalizeCurrency(account.currency));
    convertedAccountValueById.set(
      account.id,
      rate?.rate == null ? null : (accountDisplayValueById.get(account.id) ?? 0) * rate.rate,
    );
  }
  const totalNetWorthValue = netWorthConversion.total;
  const missingFxCurrencies = netWorthConversion.missingCurrencies;
  const monthGrowthValue = 0; // TODO: Real calculation

  const balanceByEntryId = new Map<string, number>();
  if (pagedDetailData?.runningBalanceById) {
    for (const [id, value] of Object.entries(pagedDetailData.runningBalanceById)) {
      balanceByEntryId.set(id, value);
    }
  } else if (where) {
    const asc = [...rawEntries]
      .map((entry) => displayEntryOf(entry))
      .sort((a, b) => compareDetailEntriesAsc(a, b, accountId));
    let running = 0;
    for (const e of asc) {
      running = applyBalanceReconcileEntry(running, e, accountId);
      balanceByEntryId.set(e.id, running);
    }
  }

  // 账户下拉的分组维度（2026-11-13，owner / accountGroup / institution）。
  // 本页是服务端组件，只能从 cookie 镜像里读，不能在渲染中碰客户端偏好模块。
  const accountDropdownGroupBy = await getServerAccountDropdownGroupBy();

  const accountOptions = accounts
    .filter(a => a.name !== "未指定账户")
    .map((a) => {
    const display = buildAccountDisplayOption({
      id: a.id,
      name: a.name,
      kind: a.kind,
      numberMasked: a.numberMasked,
      groupId: a.groupId,
      investProductType: a.investProductType,
      currency: a.currency,
      Institution: a.Institution,
      AccountGroup: a.AccountGroup,
      Counterparty: a.Counterparty,
    }, creditCardLabelTemplate, accountRenderSettings(accountLabelFields, baseCurrency));
    return {
      id: a.id,
      name: a.name,
      kind: a.kind,
      numberMasked: a.numberMasked,
      label: display.selectorLabel,
      // 导出/导入模板用的账户身份串（所有人·机构·尾号/名称·类型）：模板示例行与
      // 明细导出共用这一份写法，同名账户回导时才能唯一匹配。
      exportLabel: exportAccountLabel(a),
      // Table cells render `listLabel`, which follows the configured display
      // fields (owner and account kind included); `label`/`selectorLabel` stay
      // the dropdown labels so pickers keep their existing shape.
      listLabel: display.listLabel,
      fullLabel: display.fullLabel,
      title: display.hoverTitle,
      hoverTitle: display.hoverTitle,
      tableHoverTitle: display.tableHoverTitle,
      groupId: display.groupId,
      groupName: display.groupName,
      // 自定义分组标签（2026-11-13）：首页账户下拉「按分组标签」维度靠它切节。
      accountGroupName: display.accountGroupName,
      institutionName: display.institutionName,
      // 下拉标签用机构简称（招行·2758），但用户会按全称打拼音（zsyh = 招商银行）：
      // 全称只进搜索别名，不显示。
      institutionFullName: display.institutionFullName,
      institutionId: a.institutionId ?? "",
      institutionType: a.Institution?.type ?? "",
      counterpartyId: a.counterpartyId ?? "",
      // 往来款/贷款账户的对象名：记账弹窗的账户下拉要靠它把「张三·欠款」拼出来，
      // 否则下拉里只剩账户名，「张三」搜不到（SmartSelect 只匹配 label/subLabel/title）。
      counterpartyName: a.Counterparty?.shortName?.trim() || a.Counterparty?.name?.trim() || "",
      isSettlementAccount: a.kind === AccountKind.settlement || (a.kind === AccountKind.loan && !!a.counterpartyId),
      isConsumerLoan: a.isConsumerLoan === true,
      investProductType: a.investProductType,
      fixedAssetType: a.fixedAssetType ?? null,
      liabilityDirection: a.liabilityDirection ?? null,
      billingDay: a.billingDay ?? null,
      subLabel: display.subLabel,
      currency: a.currency ?? "CNY",
      // 多币种父账户不能记账：落账候选一律靠这个字段过滤掉（见 isIncomeExpensePostingAccount /
      // isTransferDropdownAccount）。
      isAggregate: a.isAggregate === true,
      // 账户层级父 id（与下拉分组头的 parentId 无关）：转账表单靠它认出
      // 「转入账户已经是子账户」，避免再问「是否创建子账户」（2026-10-18）。
      accountParentId: a.parentId ?? null,
      linkedFundCode: a.linkedFundCode ?? null,
      allowForeignCurrency: a.allowForeignCurrency !== false,
    };
  });

  // Build hierarchical SmartSelect options: grouped by AccountGroup (isHeader),
  // ungrouped accounts shown flat with institution as subLabel
  type SSOpt = { id: string; label: string; subLabel?: string; title?: string; isHeader?: boolean; isGroup?: boolean; parentId?: string; accountParentId?: string | null; kind?: string | null; investProductType?: string | null; liabilityDirection?: string | null; institutionId?: string | null; institutionName?: string | null; institutionType?: string | null; counterpartyId?: string | null; counterpartyName?: string | null; isSettlementAccount?: boolean | null; isConsumerLoan?: boolean | null; billingDay?: number | null; currency?: string | null; isAggregate?: boolean | null; linkedFundCode?: string | null; allowForeignCurrency?: boolean | null; searchAliases?: string[] };
  /** 只进搜索、不显示的别名：机构全称（标签里只有简称，见 SmartSelectOption.searchAliases）。 */
  const accountSSSearchAliases = (a: { institutionFullName?: string | null; institutionName?: string | null }) =>
    Array.from(new Set([a.institutionFullName?.trim(), a.institutionName?.trim()].filter((value): value is string => !!value)));
  const joinSSSubLabel = (parts: Array<string | null | undefined>) => {
    const result: string[] = [];
    const seen = new Set<string>();
    for (const part of parts) {
      const text = part?.trim();
      if (!text || seen.has(text)) continue;
      seen.add(text);
      result.push(text);
    }
    return result.join(" · ");
  };
  function buildAccountSSOptions(filter?: (a: typeof accountOptions[number]) => boolean, sourceAccounts?: typeof accountOptions): SSOpt[] {
    const baseAccounts = sourceAccounts ?? accountOptions;
    const filtered = filter && restrictAccountTypes ? baseAccounts.filter(filter) : baseAccounts;

    // 2026-11-13：分组维度可切换（设置 → 显示 → 账户下拉分组）。owner 保持历史行为，
    // 另外两档按自定义分组标签 / 机构切节，未设置该维度的账户排到列表尾部（无表头）。
    const dropdownGroupBy = accountDropdownGroupBy;
    if (dropdownGroupBy !== "owner") {
      const headerPrefix = dropdownGroupBy === "accountGroup" ? "group:ag:" : "group:in:";
      const headerOf = (a: typeof accountOptions[number]) =>
        (dropdownGroupBy === "accountGroup" ? a.accountGroupName : a.institutionName).trim();
      const headerLabels = Array.from(new Set(filtered.map(headerOf).filter(Boolean)))
        .sort((x, y) => x.localeCompare(y, "zh-Hans-CN"));
      const items: SSOpt[] = [...filtered]
        .sort((x, y) => (headerOf(x) + x.label).localeCompare(headerOf(y) + y.label, "zh-Hans-CN"))
        .map(a => ({
          id: a.id,
          label: a.label,
          subLabel: joinSSSubLabel(
            [a.groupName, a.subLabel].filter(part => !!part && !a.label.includes(part)),
          ),
          title: stripVisibleHoverParts(a.hoverTitle, [a.groupName]),
          parentId: headerOf(a) ? `${headerPrefix}${headerOf(a)}` : undefined,
          kind: a.kind,
          investProductType: a.investProductType ?? null,
          liabilityDirection: a.liabilityDirection ?? null,
          institutionId: a.institutionId || null,
          // 合并还款按「往来对象」分组时，机构名是贷款账户唯一可读的对象名。
          institutionName: a.institutionName || null,
          institutionType: a.institutionType || null,
          counterpartyId: a.counterpartyId || null,
          counterpartyName: a.counterpartyName || null,
          isSettlementAccount: a.isSettlementAccount ?? null,
          isConsumerLoan: a.isConsumerLoan ?? null,
          billingDay: a.billingDay ?? null,
          currency: a.currency ?? null,
          isAggregate: a.isAggregate === true,
          accountParentId: a.accountParentId ?? null,
          linkedFundCode: a.linkedFundCode ?? null,
          allowForeignCurrency: a.allowForeignCurrency !== false,
          searchAliases: accountSSSearchAliases(a),
        }));
      return [
        ...headerLabels.map(label => ({ id: `${headerPrefix}${label}`, label, isHeader: true })),
        ...items,
      ];
    }

    const grouped = filtered.filter(a => a.groupId);
    const ungrouped = filtered.filter(a => !a.groupId);

    // Build group header entries — exclude the unspecified group (stored group name is user data).
    const groupHeaders: SSOpt[] = groups
      .filter(g => g.name !== "未指定")
      .filter(g => grouped.some(a => a.groupId === g.id))
      .map(g => ({ id: `group:${g.id}`, label: g.name, isHeader: true }));

    // Build grouped account entries (parentId → group header)
    // Also exclude accounts belonging to excluded groups
    const excludedGroupIds = new Set(groups.filter(g => g.name === "未指定").map(g => g.id));
    const groupedItems: SSOpt[] = grouped
      .filter(a => !excludedGroupIds.has(a.groupId))
      .map(a => ({
        id: a.id,
        label: a.label,
        // 主标签里已经出现的元素（所有人/类型/币种）不再重复到右侧，
        // 与 ADT 表格同一口径（2026-10-18）。
        subLabel: joinSSSubLabel(
          [a.groupName, a.subLabel].filter(part => !!part && !a.label.includes(part)),
        ),
        // 悬浮只补行里看不到的：右侧已经显示的元素不再重复。
        title: stripVisibleHoverParts(a.hoverTitle, [a.groupName]),
        parentId: `group:${a.groupId}`,
        kind: a.kind,
        investProductType: a.investProductType ?? null,
        liabilityDirection: a.liabilityDirection ?? null,
        institutionId: a.institutionId || null,
        institutionName: a.institutionName || null,
        institutionType: a.institutionType || null,
        counterpartyId: a.counterpartyId || null,
        counterpartyName: a.counterpartyName || null,
        isSettlementAccount: a.isSettlementAccount ?? null,
        isConsumerLoan: a.isConsumerLoan ?? null,
        billingDay: a.billingDay ?? null,
        currency: a.currency ?? null,
        isAggregate: a.isAggregate === true,
        accountParentId: a.accountParentId ?? null,
        linkedFundCode: a.linkedFundCode ?? null,
        allowForeignCurrency: a.allowForeignCurrency !== false,
        searchAliases: accountSSSearchAliases(a),
      }));

    // Build ungrouped account entries (no parentId)
    const ungroupedItems: SSOpt[] = ungrouped.map(a => ({
      id: a.id,
      label: a.label,
      subLabel: joinSSSubLabel(
        [a.groupName, a.subLabel].filter(part => !!part && !a.label.includes(part)),
      ),
      title: stripVisibleHoverParts(a.hoverTitle, [a.groupName]),
      kind: a.kind,
      investProductType: a.investProductType ?? null,
      liabilityDirection: a.liabilityDirection ?? null,
      institutionId: a.institutionId || null,
      institutionName: a.institutionName || null,
      institutionType: a.institutionType || null,
      counterpartyId: a.counterpartyId || null,
      counterpartyName: a.counterpartyName || null,
      isSettlementAccount: a.isSettlementAccount ?? null,
      isConsumerLoan: a.isConsumerLoan ?? null,
      billingDay: a.billingDay ?? null,
      currency: a.currency ?? null,
      isAggregate: a.isAggregate === true,
      accountParentId: a.accountParentId ?? null,
      linkedFundCode: a.linkedFundCode ?? null,
      allowForeignCurrency: a.allowForeignCurrency !== false,
      searchAliases: accountSSSearchAliases(a),
    }));

    return [...groupHeaders, ...groupedItems, ...ungroupedItems];
  }

  const spendingAccountOptions = accounts
    .filter(isIncomeExpenseOptionSourceAccount)
    .map((a) => {
      const display = buildAccountDisplayOption({
        id: a.id,
        name: a.name,
        kind: a.kind,
        numberMasked: a.numberMasked,
        groupId: a.groupId,
        investProductType: a.investProductType,
        // 币种只在非本位币时出现在标签里（2026-10-18）；本位币由 baseCurrency 判定。
        currency: a.currency,
        Institution: a.Institution,
        AccountGroup: a.AccountGroup,
        Counterparty: a.Counterparty,
      }, creditCardLabelTemplate, accountRenderSettings(accountLabelFields, baseCurrency));
      return {
        id: a.id,
        name: a.name,
        kind: a.kind,
        label: display.selectorLabel,
        // Table cells render `listLabel`; see the note on `accountOptions`.
        listLabel: display.listLabel,
        title: display.hoverTitle,
        hoverTitle: display.hoverTitle,
        groupId: display.groupId,
        groupName: display.groupName,
        institutionId: a.institutionId ?? "",
        institutionType: a.Institution?.type ?? "",
        counterpartyId: a.counterpartyId ?? "",
        counterpartyName: a.Counterparty?.shortName?.trim() || a.Counterparty?.name?.trim() || "",
        investProductType: a.investProductType,
        liabilityDirection: a.liabilityDirection ?? null,
        billingDay: a.billingDay ?? null,
        subLabel: display.subLabel,
        currency: a.currency ?? "CNY",
        isAggregate: a.isAggregate === true,
        accountParentId: a.parentId ?? null,
        allowForeignCurrency: a.allowForeignCurrency !== false,
      };
    });
  const investmentAccountOptions = accounts
    // 父账户（聚合账户）不能作为投资/存款落账账户，明细只能记在币种子账户上。
    .filter((a) => a.isAggregate !== true && (isPureInvestmentAccount(a) || isDepositAccount(a)))
    .map((a) => {
      const display = buildAccountDisplayOption({
        id: a.id,
        name: a.name,
        kind: a.kind,
        numberMasked: a.numberMasked,
        groupId: a.groupId,
        investProductType: a.investProductType,
        // 币种只在非本位币时出现在标签里（2026-10-18）；本位币由 baseCurrency 判定。
        currency: a.currency,
        Institution: a.Institution,
        AccountGroup: a.AccountGroup,
      }, creditCardLabelTemplate, accountRenderSettings(accountLabelFields, baseCurrency));
      return {
        id: a.id,
        name: a.name,
        kind: a.kind,
        label: display.selectorLabel,
        // Table cells render `listLabel`; see the note on `accountOptions`.
        listLabel: display.listLabel,
        title: display.hoverTitle,
        hoverTitle: display.hoverTitle,
        groupId: display.groupId,
        groupName: display.groupName,
        institutionId: a.institutionId ?? "",
        institutionType: a.Institution?.type ?? "",
        investProductType: a.investProductType,
        subLabel: display.subLabel,
        currency: a.currency ?? "CNY",
        isAggregate: a.isAggregate === true,
      };
    });
  // Account-name table cells render `listLabel`, which follows the configured
  // 「系统设置 - 显示 - 账户显示格式」fields (owner / kind included when picked).
  // `label` is the dropdown (selector) label and intentionally drops owner/kind,
  // so using it here silently un-configured every table column.
  const accountLabelById = new Map(accountOptions.map((a) => [a.id, a.listLabel]));
  // Hover titles for account-name table cells: only the fields the cell label
  // does not already show (owner / account kind); falls back to the full label.
  const accountTitleById = new Map(accountOptions.map((a) => [a.id, a.tableHoverTitle]));
  // 客户端组件（保险等）会在浏览器里重新拉明细并重拼账户标签，RSC 边界不能传 Map，
  // 所以再导出一份可序列化的映射，保证服务端首屏与客户端刷新结果一致。
  const accountLabelRecords = Object.fromEntries(accountLabelById) as Record<string, string>;
  const accountTitleRecords = Object.fromEntries(accountTitleById) as Record<string, string>;
  const accountTableLabelLookup = {
    labels: accountLabelRecords,
    titles: accountTitleRecords,
  };
  const investmentProductTypeByAccountId = new Map(investmentAccountOptions.map((a) => [a.id, a.investProductType]));
  const investmentProductTypeByAccountIdObj = Object.fromEntries(investmentProductTypeByAccountId);
  const defaultFundInvestmentAccountId =
    selectedAccount && isPureInvestmentAccount(selectedAccount) && (selectedAccount.investProductType === "fund" || selectedAccount.investProductType === "money")
      ? selectedAccount.id
      : investmentAccountOptions.find((account) => account.investProductType === "fund" || account.investProductType === "money")?.id ?? "";
  const defaultMetalInvestmentAccountId =
    selectedAccount && isPureInvestmentAccount(selectedAccount) && selectedAccount.investProductType === "metal"
      ? selectedAccount.id
      : investmentAccountOptions.find((account) => account.investProductType === "metal")?.id ?? "";
  const stockAccountOptions = investmentAccountOptions.filter((account) => account.investProductType === "stock");
  const defaultStockInvestmentAccountId =
    selectedAccount && isPureInvestmentAccount(selectedAccount) && selectedAccount.investProductType === "stock"
      ? selectedAccount.id
      : stockAccountOptions[0]?.id ?? "";
  const exchangeFundAccountOptions = investmentAccountOptions.filter((account) => account.investProductType === "exchange_fund");
  const defaultExchangeFundInvestmentAccountId =
    selectedAccount && isPureInvestmentAccount(selectedAccount) && selectedAccount.investProductType === "exchange_fund"
      ? selectedAccount.id
      : exchangeFundAccountOptions[0]?.id ?? "";
  const propertyAccountOptions = investmentAccountOptions.filter((account) => account.investProductType === "property");
  const defaultPropertyInvestmentAccountId =
    selectedAccount && isPureInvestmentAccount(selectedAccount) && selectedAccount.investProductType === "property"
      ? selectedAccount.id
      : propertyAccountOptions[0]?.id ?? "";

  // Pre-computed hierarchical SS options for modal props
  const allAccountSSOptions = buildAccountSSOptions(); // all accounts for transfer dropdown
  const cashAccountSSOptions = buildAccountSSOptions(a => a.kind === "bank_debit" || a.kind === "cash" || a.kind === "ewallet");
  // 保险记账的资金账户候选：资金账户 + 信用卡 + 往来款（2026-12-18 用户口径）。
  // 始终按账户类型收口（不受「限制账户类型」设置影响），避免把贷款/持仓/保险账户列进来。
  const insuranceCashAccountIds = new Set(accountOptions.filter((a) => isInsuranceCashAccount(a)).map((a) => a.id));
  const insuranceCashAccountSSOptions = (() => {
    const options = buildAccountSSOptions().filter((option) => option.isHeader || insuranceCashAccountIds.has(option.id));
    const usedParents = new Set(options.map((option) => option.parentId).filter(Boolean));
    return options.filter((option) => !option.isHeader || usedParents.has(option.id));
  })();
  // Transfers in the cash view stay unchanged: just exclude investment accounts.
  // In the stock view, transfers only allow cash accounts (bank_debit/ewallet) of the same owner.
  const transferOwnerGroupId = (selectedAccount?.groupId ?? "").trim();
  const isStockTransferEligibleAccount = (a: (typeof accountOptions)[number]) =>
    (!restrictAccountTypes || a.kind === "bank_debit" || a.kind === "ewallet")
    && (!transferOwnerGroupId || a.groupId === transferOwnerGroupId);
  // 多币种信用卡的聚合父卡也要进转账来源：表单按「一张卡」呈现（币种子户仍在来源里，
  // 用于隐藏子户、以及编辑旧转账腿时反查币种），由服务端按交易货币解析到币种子户落账。
  const transferSourceAccounts = view === "investstock"
    ? accountOptions
    : accountOptions.filter((a) => isTransferOptionSourceAccount(a));
  const transferAccountSSOptions = view === "investstock"
    ? buildAccountSSOptions(isStockTransferEligibleAccount)
    : buildAccountSSOptions((a) => isTransferOptionSourceAccount(a), transferSourceAccounts);
  const transferAccountOptions = view === "investstock"
    ? accountOptions.filter(isStockTransferEligibleAccount)
    : transferSourceAccounts;
  const stockAccountSSOptions = buildAccountSSOptions(a => a.kind === "investment" && a.investProductType === "stock");
  const exchangeFundAccountSSOptions = buildAccountSSOptions(a => a.kind === "investment" && a.investProductType === "exchange_fund");
  const propertyAccountSSOptions = buildAccountSSOptions(a => a.kind === "investment" && a.investProductType === "property");
  // 提取实物的目标账户只能是「贵金属实物」固定资产账户（fixedAssetType=collectible，
  // 与 extractMetalToFixedAsset 落库口径一致），房产 / 汽车 / 设备等账户不能接收实物。
  // 「限制账户类型」设置关掉时 buildAccountSSOptions 会忽略 filter，所以再按 id 兜底过滤一次。
  const metalPropertyAccountIds = new Set(
    accountOptions
      .filter(a => a.kind === "investment" && a.investProductType === "property" && a.fixedAssetType === "collectible")
      .map(a => a.id),
  );
  const metalPropertyAccountSSOptions = buildAccountSSOptions(a => metalPropertyAccountIds.has(a.id))
    .filter(option => !option.isHeader && metalPropertyAccountIds.has(option.id));
  const liabilityTransferAccountSSOptions = buildAccountSSOptions(a => a.isAggregate !== true && (a.kind === "bank_debit" || a.kind === "cash" || a.kind === "ewallet" || a.kind === "bank_credit"));
  // 不是所有往来对象都能当「往来款对象」—— 常用商户（merchant）排除
  const liabilityCounterpartyOptions = counterparties.filter((counterparty) => isSettlementCounterpartyType(counterparty.type));
  const loanSourceInstitutions = institutions.filter((institution) => isInstitutionTypeOf(institution.type, LOAN_DIALOG_INSTITUTION_TYPE_VALUES));
  const liabilityObjectOptions: SSOpt[] = liabilityCounterpartyOptions.length > 0
    ? [
        { id: "counterparty-header", label: t("txForm.counterparty"), isHeader: true },
        ...liabilityCounterpartyOptions.map((counterparty) => ({
          id: `counterparty:${counterparty.id}`,
          label: counterparty.shortName?.trim() || counterparty.name,
          subLabel: institutionTypeLabel(counterparty.type, t),
        })),
      ]
    : [];
  const loanObjectOptions: SSOpt[] = loanSourceInstitutions.length > 0
    ? [
        { id: "loan-institution-source-header", label: t("liabilityTx.loanInstitutionHeader"), isHeader: true },
        ...loanSourceInstitutions.map((institution) => ({
          id: `institution:${institution.id}`,
          label: institutionFullName(institution),
          subLabel: institutionTypeLabel(institution.type ?? null, t),
        })),
      ]
    : [];
  const spendingAccountSSOptions = (() => {
    // 存款账户也进收支落账候选（2026-09-18 用户口径）：分类在提交时校验白名单。
    const allowedIds = new Set(accountOptions.filter((a) => isIncomeExpenseOptionSourceAccount(a)).map((a) => a.id));
    const options = buildAccountSSOptions().filter((option) => option.isHeader || allowedIds.has(option.id));
    const usedParents = new Set(options.map((option) => option.parentId).filter(Boolean));
    return options.filter((option) => !option.isHeader || usedParents.has(option.id));
  })();
  const investmentAccountSSOptions = buildFlatAccountOptions(
    (restrictAccountTypes ? accountOptions.filter(a => isPureInvestmentAccount(a) || isDepositAccount(a)) : accountOptions)
      // 父账户不能记账：投资/存款弹窗的账户候选同样只到子账户一层。
      .filter(a => a.isAggregate !== true),
  );
  // Flat lists for components that don't use SS hierarchy (backward compat)
  const cashAccountList = accountOptions
    .filter(a => a.isAggregate !== true && (a.kind === "bank_debit" || a.kind === "cash" || a.kind === "ewallet"))
    .map(a => ({
      id: a.id,
      name: a.name,
      kind: a.kind,
      groupId: a.groupId ?? "",
      institutionId: a.institutionId || null,
      institutionType: a.institutionType || null,
      counterpartyId: a.counterpartyId || null,
      counterpartyName: a.counterpartyName || null,
      isSettlementAccount: a.isSettlementAccount ?? null,
      isConsumerLoan: a.isConsumerLoan ?? null,
      label: a.label,
      exportLabel: a.exportLabel,
      // 所有人已经在下拉右侧 subLabel 里显示，悬浮只补没显示的（2026-10-18）。
      title: stripVisibleHoverParts(a.hoverTitle, [a.groupName]),
      hoverTitle: stripVisibleHoverParts(a.hoverTitle, [a.groupName]),
      subLabel: joinSSSubLabel(
        [a.groupName, a.subLabel].filter(part => !!part && !a.label.includes(part)),
      ),
      currency: a.currency,
    }));
  // 保险记账用的资金账户列表（资金账户 + 信用卡 + 往来款，2026-12-18 用户口径）。
  const insuranceCashAccountList = accountOptions
    .filter(a => isInsuranceCashAccount(a))
    .map(a => ({
      id: a.id,
      name: a.name,
      kind: a.kind,
      groupId: a.groupId ?? "",
      institutionId: a.institutionId || null,
      institutionType: a.institutionType || null,
      counterpartyId: a.counterpartyId || null,
      counterpartyName: a.counterpartyName || null,
      isSettlementAccount: a.isSettlementAccount ?? null,
      isConsumerLoan: a.isConsumerLoan ?? null,
      label: a.label,
      title: stripVisibleHoverParts(a.hoverTitle, [a.groupName]),
      hoverTitle: stripVisibleHoverParts(a.hoverTitle, [a.groupName]),
      subLabel: joinSSSubLabel(
        [a.groupName, a.subLabel].filter(part => !!part && !a.label.includes(part)),
      ),
      currency: a.currency,
    }));
  const liabilityTransferAccountList = accountOptions
    .filter(a => a.isAggregate !== true && (a.kind === "bank_debit" || a.kind === "cash" || a.kind === "ewallet" || a.kind === "bank_credit"))
    .map(a => ({
      id: a.id,
      name: a.name,
      kind: a.kind,
      groupId: a.groupId ?? "",
      institutionId: a.institutionId || null,
      institutionType: a.institutionType || null,
      counterpartyId: a.counterpartyId || null,
      counterpartyName: a.counterpartyName || null,
      isSettlementAccount: a.isSettlementAccount ?? null,
      isConsumerLoan: a.isConsumerLoan ?? null,
      label: a.label,
      // 所有人已经在下拉右侧 subLabel 里显示，悬浮只补没显示的（2026-10-18）。
      title: stripVisibleHoverParts(a.hoverTitle, [a.groupName]),
      hoverTitle: stripVisibleHoverParts(a.hoverTitle, [a.groupName]),
      subLabel: joinSSSubLabel(
        [a.groupName, a.subLabel].filter(part => !!part && !a.label.includes(part)),
      ),
      currency: a.currency,
    }));
  const investmentAccountList = accountOptions
    .filter(a => a.isAggregate !== true && (isPureInvestmentAccount(a) || isDepositAccount(a)))
    .map(a => ({
      id: a.id,
      name: a.name,
      kind: a.kind,
      groupId: a.groupId ?? "",
      institutionId: a.institutionId || null,
      institutionType: a.institutionType || null,
      investProductType: a.investProductType ?? null,
      label: a.label,
      // 所有人已经在下拉右侧 subLabel 里显示，悬浮只补没显示的（2026-10-18）。
      title: stripVisibleHoverParts(a.hoverTitle, [a.groupName]),
      hoverTitle: stripVisibleHoverParts(a.hoverTitle, [a.groupName]),
      subLabel: joinSSSubLabel(
        [a.groupName, a.subLabel].filter(part => !!part && !a.label.includes(part)),
      ),
      currency: a.currency,
    }));
  // 场内基金弹窗用的两个下拉：只放场内基金账户 + 资金账户。
  // 不走 buildAccountSSOptions —— 关掉「按类型筛选账户」时它会忽略过滤条件，把所有账户都列出来。
  const exchangeFundAccountSelectOptions: SmartSelectOption[] = exchangeFundAccountOptions.map((account) => ({
    id: account.id,
    label: account.label ?? account.name,
    subLabel: account.subLabel,
  }));
  const exchangeFundCashAccountSelectOptions: SmartSelectOption[] = cashAccountList.map((account) => ({
    id: account.id,
    label: account.label,
    subLabel: account.subLabel,
    currency: account.currency,
  }));
  // 开放式基金与货币基金是两套口径（净值涨跌 vs 每万份收益），账户不能互串：
  // 货基视图只给货基账户、开放式基金视图只给开放式基金账户。
  // `investProductType` 为空的历史账户两类都放行，否则老数据会在下拉里凭空消失。
  const fundFamilyViewProductType: "fund" | "money" | null =
    view === "investmoney" ? "money" : view === "investfund" ? "fund" : null;
  const inFundFamilyView = (account: { kind: string; investProductType?: string | null }) =>
    // 存款账户也躺在 investmentAccountList 里（kind=deposit、investProductType 为空），
    // 基金视图必须剔掉，否则「无类型放行」会把定期存款也漏成基金账户。
    !isDepositAccount(account) &&
    (!fundFamilyViewProductType || !account.investProductType || account.investProductType === fundFamilyViewProductType);
  const fundViewInvestmentAccountOptions = fundFamilyViewProductType
    ? investmentAccountOptions.filter(inFundFamilyView)
    : investmentAccountOptions;
  const fundViewInvestmentAccounts = fundFamilyViewProductType
    ? investmentAccountList.filter(inFundFamilyView)
    : investmentAccountList;
  const fundViewInvestmentAccountIds = new Set(fundViewInvestmentAccounts.map((account) => account.id));
  const fundViewInvestmentAccountSSOptions = fundFamilyViewProductType
    ? (() => {
        // 小类被过滤掉的分组表头也要一起去掉，不然下拉里会留下点不动的空分组。
        const options = investmentAccountSSOptions.filter((option) => option.isHeader || fundViewInvestmentAccountIds.has(option.id));
        const usedParents = new Set(options.map((option) => option.parentId).filter(Boolean));
        return options.filter((option) => !option.isHeader || usedParents.has(option.id));
      })()
    : investmentAccountSSOptions;
  // NestedAddModal fieldData for groups & institutions
  const nestedFieldData = {
    groupId: groups.filter(g => g.name !== "未指定").map(g => ({ id: g.id, name: g.name })),
    institutionId: institutions.map(it => ({ id: it.id, name: it.name, type: it.type ?? "" })),
    counterpartyId: counterparties.filter((it) => isSettlementCounterpartyType(it.type)).map((it) => ({ id: it.id, name: it.shortName?.trim() || it.name, type: it.type ?? "person" })),
    merchantId: counterparties.filter((it) => it.type === "merchant").map((it) => ({ id: it.id, name: it.shortName?.trim() || it.name })),
  };

  const liabilityAccounts = accounts.filter((account) => isLoanOrSettlementAccountKind(account.kind) && account.isActive);
  const liabilityAccountEditData = liabilityAccounts.map(toAccountQuickEditValue);
  const liabilityDbChain = await liabilityDbChainPromise;
  const loanRepaymentPlans = liabilityDbChain?.loanRepaymentPlans ?? [];
  const loanRateAdjustmentsByAccountId =
    liabilityDbChain?.loanRateAdjustmentsByAccountId
    ?? new Map<string, Array<{ effectiveDate: string; annualRate: number }>>();
  const liabilityBorrowLprDiscountByAccountId =
    liabilityDbChain?.liabilityBorrowLprDiscountByAccountId ?? new Map<string, number>();
  const liabilityBorrowStartDateByAccountId =
    liabilityDbChain?.liabilityBorrowStartDateByAccountId ?? new Map<string, string>();
  const loanRepaymentPlanByAccountId = new Map<string, (typeof loanRepaymentPlans)[number]>();
  const loanAutoDebitPlanByAccountId = new Map<string, (typeof loanRepaymentPlans)[number]>();
  for (const plan of loanRepaymentPlans) {
    const existing = loanRepaymentPlanByAccountId.get(plan.accountId);
    if (shouldPreferLoanScheduledPlan(plan, existing)) {
      loanRepaymentPlanByAccountId.set(plan.accountId, plan);
    }
    const existingAutoDebit = loanAutoDebitPlanByAccountId.get(plan.accountId);
    if (shouldPreferLoanAutoDebitPlan(plan, existingAutoDebit)) {
      loanAutoDebitPlanByAccountId.set(plan.accountId, plan);
    }
  }
  const {
    liabilityRows,
    liabilityRowsForShell,
    selectedLiabilityKey,
    selectedLiabilityRow,
    selectedLiabilityObjectValue,
    ordinaryLiabilityAccountIds,
  } = buildLiabilityRowsViewData({
    liabilityAccounts,
    cashDisplayBalanceByAccountId,
    loanRepaymentPlanByAccountId,
    loanRateAdjustmentsByAccountId,
    liabilityBorrowLprDiscountByAccountId,
    liabilityBorrowStartDateByAccountId,
    selectedAccountId: selectedAccount?.id,
    selectedAccountKind: selectedAccount?.kind,
    liabilityPersonParam,
    liabilityLoanTypeParam,
  });
  const selectedRepaymentPlan = selectedLiabilityRow ? loanRepaymentPlanByAccountId.get(selectedLiabilityRow.accountId) ?? null : null;
  const selectedAutoDebitPlan = selectedLiabilityRow ? loanAutoDebitPlanByAccountId.get(selectedLiabilityRow.accountId) ?? null : null;
  const selectedLoanTypeForLauncher = selectedLiabilityRow?.isLoan
    ? resolveLoanTypeValue(selectedLiabilityRow.loanType, selectedLiabilityRow.isConsumerLoan)
    : liabilityLoanTypeParam;
  const isLiabilityLoanLauncherContext = view === "liability" && !!selectedLoanTypeForLauncher;
  // 标签停用只影响「新建交易」的标签下拉：按标签查看明细/统计时，标题仍要显示
  // 停用标签的名字，所以这里按可读范围单独查一次。
  const selectedTagName = tagIdParam
    ? (await prisma.tag.findFirst({
        where: { id: tagIdParam, ...readableTagWhere(householdId) },
        select: { name: true },
      }))?.name ?? ""
    : "";
  // Liability view header title: 贷款上下文显示"贷款"，往来款上下文显示"往来款"，
  // 不再把整个负债视图硬编码成"贷款"。
  const selectedAccountLabel = (() => {
    if (tagIdParam) return selectedTagName || t("statistics.allAccounts");
    if (isAllCashView) return t("nav.allCashEntries");
    if (view === "liability") return isLiabilityLoanLauncherContext ? t("account.kind.loan") : t("sidebar.section.settlements");
    if (view === "investproperty") return t("txForm.fixedAssetToggle");
    if (selectedAccount) {
      const display = buildAccountDisplayOption({
        id: selectedAccount.id,
        name: selectedAccount.name,
        kind: selectedAccount.kind,
        numberMasked: selectedAccount.numberMasked,
        groupId: selectedAccount.groupId,
        investProductType: selectedAccount.investProductType,
        currency: selectedAccount.currency,
        Institution: selectedAccount.Institution,
        AccountGroup: selectedAccount.AccountGroup,
        Counterparty: selectedAccount.Counterparty,
      }, selectedAccount.kind === AccountKind.bank_credit ? SIDEBAR_CREDIT_CARD_LABEL_TEMPLATE : creditCardLabelTemplate, accountRenderSettings(accountLabelFields, baseCurrency));
      const accountLabel = display.label;
      // 视图上方的账户标签与资金账户同口径：所有人一律排在最前面。
      // 此前纯投资账户提前 return，只剩账户名，少了所有人（2026-11-28 统一）。
      if (isDepositAccount(selectedAccount)) return `${t("entry.kind.deposit")} / ${accountLabel}`;
      if (selectedAccount.kind === AccountKind.insurance) return `${t("entry.kind.insurance")} / ${accountLabel}`;
      const group = isLoanOrSettlementAccountKind(selectedAccount.kind) ? "" : (selectedAccount.AccountGroup?.name ?? "").trim();
      return [group, accountLabel].filter(Boolean).join(" / ");
    }
    return accountName || "";
  })();
  // 导出/导入模板里的账户写法：带所有人、机构、尾号/名称与类型，避免同名账户匹配不上。
  const selectedAccountExportLabel = selectedAccount ? exportAccountLabel(selectedAccount) : "";
  const repaymentScheduleRows = buildLiabilityRepaymentScheduleRows({
    selectedLiabilityRow,
    selectedRepaymentPlan,
    timeZone: await getRequestTimeZone(),
  });

  const liabilityEntriesRaw = liabilityDbChain?.liabilityEntriesRaw ?? [];
  // 往来明细的「标签」列与批量改标签要显示同一个名字：Tag 表很小，按账本一次取全。
  const liabilityTagNameById = new Map<string, string>();
  for (const tag of liabilityDbChain?.liabilityTags ?? []) {
    liabilityTagNameById.set(tag.id, tag.name);
  }
  // 往来款明细要标出「这笔已被报销单关联」：关联表本身很小，按账本一次取全，
  // 避免拿 5 万条流水 id 去拼 IN 查询。
  const reimbursementLinkByEntryId = new Map<string, { id: string; title: string; stage: "submitted" | "approved" | "paid" }>();
  for (const link of liabilityDbChain?.reimbursementLinks ?? []) {
    // 三步进度与报销单生命周期一致：建单即「已填报」，审批金额确认即「已审核」，打款流水生成即「已回款」。
    const stage = link.Reimbursement.paymentTxRecordId
      ? "paid"
      : link.Reimbursement.approvedAmount != null
      ? "approved"
      : "submitted";
    reimbursementLinkByEntryId.set(link.txRecordId, {
      id: link.Reimbursement.id,
      title: link.Reimbursement.title,
      stage,
    });
  }
  applyLiabilityRowEntryMetrics({
    liabilityRows,
    liabilityEntriesRaw,
    loanRepaymentPlans,
    loanRepaymentPlanByAccountId,
    loanRateAdjustmentsByAccountId,
    displayAccountId: accountId,
  });
  const liabilityShellRemainingTotal = liabilityRowsForShell.filter((row) => !row.parentKey).reduce((sum, row) => sum + row.remainingTotal, 0);
  // 负债视图表头金额跟随「贷款欠款是否包含未付利息」口径；表格里的「待还金额 / 未来利息」
  // 列仍固定按现金流口径展示，不受开关影响。
  const { loanDebtIncludesUnpaidInterest } = await getHouseholdPreferences(householdId);
  const liabilityDisplaySummaryValue = loanDebtIncludesUnpaidInterest
    ? liabilityShellRemainingTotal
    : liabilityRowsForShell.filter((row) => !row.parentKey)
      .reduce((sum, row) => sum + Math.round((Number.isFinite(row.net) ? row.net : 0) * 100) / 100, 0);
  const selectedLiabilityAccountIds = new Set(selectedLiabilityRow?.accountIds ?? ordinaryLiabilityAccountIds);
  // 负债/贷款账户名同样按「账户显示格式」渲染（机构全称手工拼接会忽略设置）。
  const liabilityAccountLabelById = new Map(
    liabilityAccounts.map((account) => [
      account.id,
      accountLabelById.get(account.id)
        || buildAccountDisplayOption(
          {
            id: account.id,
            name: account.name,
            kind: account.kind,
            numberMasked: account.numberMasked,
            groupId: account.groupId,
            Institution: account.Institution,
            AccountGroup: account.AccountGroup ? { id: "", name: account.AccountGroup.name } : null,
          },
          undefined,
          accountRenderSettings(accountLabelFields, baseCurrency),
        ).listLabel,
    ]),
  );
  const liabilityDirectionByAccountId = new Map(
    liabilityAccounts.map((account) => [account.id, account.liabilityDirection ?? null]),
  );
  const accountFactsById = new Map(accounts.map((account) => [
    account.id,
    {
      kind: account.kind,
      liabilityDirection: account.liabilityDirection ?? null,
      isSettlementAccount:
        account.kind === AccountKind.settlement ||
        (account.kind === AccountKind.loan && !!account.counterpartyId),
    },
  ]));
  const selectedLoanRepaymentPlanIds = new Set(
    loanRepaymentPlans
      .filter((plan) => selectedLiabilityAccountIds.has(plan.accountId))
      .map((plan) => plan.id),
  );
  const { liabilityDetailEntries, repaymentScheduleRows: finalRepaymentScheduleRows } = buildLiabilityDetailEntriesViewData({
    liabilityEntriesRaw,
    selectedLiabilityAccountIds,
    selectedLoanRepaymentPlanIds,
    selectedLiabilityRow,
    selectedRepaymentPlan,
    selectedAutoDebitPlan,
    repaymentScheduleRows,
    accountLabelById,
    accountTitleById,
    liabilityDirectionByAccountId,
    accountFactsById,
    displayAccountId: accountId
      || (liabilityPersonParam.startsWith("account:") ? liabilityPersonParam.slice("account:".length) : null),
    reimbursementLinkByEntryId,
    tagNameById: liabilityTagNameById,
  });

  // Query the most recently used cash account.
  const lastUsedCashAccount = isInvestAccount && accountId
    ? await prisma.txRecord.findFirst({
        where: {
          toAccountId: accountId,
          fundProductType: { not: null },
          accountId: { not: accountId },
          deletedAt: null,
        },
        orderBy: { createdAt: "desc" },
        select: { accountId: true },
      })
    : null;

  const {
    creditCardBill,
    settledBillMonth,
    lastRepayToAccountId,
    lastRepayFromAccountId,
    creditBillSummaryRows,
    selectedCreditBillMonth,
    creditBillBalanceValue,
    creditCardBillDetails,
    currentPage,
    billListPageSize,
    hasCreditBillSummaries,
    showAllCreditBillDetails,
    billingDayRules,
    billingDay: creditBillingDay,
    billingDayTxPeriod,
    repaymentDay,
    repaymentOffsetDays,
  } = await loadCreditBillPageData({
    householdId,
    selectedAccount,
    isBillAccount,
    billAccountIds,
    billStorageAccountId,
    billMonthParam,
    billPage,
    hideZeroBills,
    hideSettledBills,
    view,
    t,
    categoryLabels,
    isSettlementLiabilityAccountId,
    isCreditCardRepaymentForDisplay,
    entryChannel: billEntryChannel,
  });
  const missingBillingDayForBill =
    viewParam === "bill" &&
    selectedAccount?.kind === AccountKind.bank_credit &&
    !creditBillingDay;

  const selectedAccountRawBalanceValue = selectedAccount
    ? (isPureInvestmentAccount(selectedAccount)
      // 同上：投资账户只认市值，不读 `Account.balance`（它不是投资账户的概念）。
      ? investBalByAccountId.get(selectedAccount.id)?.marketValue ?? 0
      : selectedAccount.kind === AccountKind.bank_credit
        ? creditBillBalanceValue
      : isLoanOrSettlementAccountKind(selectedAccount.kind)
        ? liabilityDisplaySummary.balanceByAccountId.get(selectedAccount.id) ?? cashDisplayBalanceByAccountId.get(selectedAccount.id) ?? toNumber(selectedAccount.balance)
        : cashDisplayBalanceByAccountId.get(selectedAccount.id) ?? toNumber(selectedAccount.balance))
    : 0;
  const selectedAccountFxRate = selectedAccount ? fxRateByCurrency.get(normalizeCurrency(selectedAccount.currency)) : null;
  const selectedAccountCurrency = selectedAccount ? normalizeCurrency(selectedAccount.currency) : baseCurrency;
  const showSelectedAccountFxInline = !!selectedAccount && selectedAccountCurrency !== baseCurrency;

  const investDataParams = JSON.stringify({
    fundSortParam,
    fundSortDirParam,
    fundPageSize,
    fundPage,
    fundCodeParam,
    wealthProductIdParam: selectedWealthProductIdParam,
  });
  const investDataHidFilter = JSON.stringify(hidFilter);
  const investmoneyData = view === "investmoney" && accountId
    ? await loadInvestAccountData(investDataHidFilter, accountId, investDataParams)
    : null;
  const investwealthData = view === "investwealth" && accountId
    ? await loadInvestAccountData(investDataHidFilter, accountId, investDataParams)
    : null;
  // 债券走自己的装载器（债单 + 票面利率 + 到期日 + 付息），不复用基金的份额/净值口径。
  const investbondData = view === "investbond" && accountId
    ? await loadBondShellData({ householdId, accountId })
    : null;
  // 逆回购已并入股票视图：存单（bond_transactions.instrumentKind = "repo"）挂在股票（证券）账户上，
  // 只喂给股票卡片的「逆回购」页签；债券卡片不再展示逆回购。
  const repoShellData = view === "investstock" && accountId
    ? await loadRepoShellData({ householdId, accountId })
    : null;
  const stockRepo = repoShellData
    ? {
        lots: repoShellData.lots,
        legs: repoShellData.legs,
        totalPrincipal: repoShellData.totalPrincipal,
        totalExpectedInterest: repoShellData.totalExpectedInterest,
        totalRealizedProfit: repoShellData.totalRealizedProfit,
        openCount: repoShellData.openCount,
      }
    : null;
  const bondShellEntries: BondShellEntry[] = investbondData
    ? investbondData.entries.map((entry) => {
        const isCashIn = toNumber(entry.amount) >= 0;
        const subtype = String(entry.fundSubtype ?? "");
        const entryDate = toYmdOrNull(entry.date) ?? "";
        const arrivalDate = toYmdOrNull(entry.bondArrivalDate);
        const cashSideId = isCashIn ? entry.toAccountId : entry.accountId;
        const cashSideName = isCashIn ? entry.toAccountName : entry.accountName;
        const { label: cashAccountLabel, title: cashAccountTitle } = resolveAccountTableLabel(
          cashSideId,
          cashSideName,
          accountTableLabelLookup,
        );
        return {
          id: entry.id,
          date: entryDate,
          typeLabel: t(bondSubtypeLabelKey(subtype)),
          bondName: entry.bondName ?? "",
          arrivalDate,
          cashAccountLabel,
          cashAccountTitle,
          note: entry.note ?? "",
          amount: toNumber(entry.amount),
          businessTransactionId: entry.businessTransactionId ?? null,
          businessLinkCount: entry.businessLinkCount ?? 0,
          businessLinkLabels: entry.businessLinkLabels ?? [],
          edit: {
            type: "investment" as const,
            date: entryDate,
            amount: toNumber(entry.bondPrincipalAmount),
            note: entry.note ?? "",
            // 编辑定位必须带上现金流分录 id 与业务行 id：BondFormModal 只认
            // detail.cashEntryId / detail.businessTransactionId，缺了会退化成「新增」
            // 分支，保存后原记录不变、利息看起来被丢失。
            cashEntryId: entry.id,
            businessTransactionId: entry.businessTransactionId ?? null,
            // accountId / toAccountId 沿用交易表的现金流方向（买入：accountId=现金侧，
            // 付息/赎回：accountId=债券账户），录入弹窗按 subtype 自行取用。
            accountId: entry.accountId ?? "",
            toAccountId: entry.toAccountId ?? "",
            cashAccountId: isCashIn ? (entry.toAccountId ?? "") : (entry.accountId ?? ""),
            fundName: entry.bondName ?? undefined,
            wealthProductId: entry.bondProductId ?? null,
            fundSubtype: subtype || "buy",
            fundArrivalDate: arrivalDate ?? undefined,
            fundArrivalAmount: entry.bondArrivalAmount != null ? toNumber(entry.bondArrivalAmount) : null,
            depositInterest: entry.bondInterest != null ? toNumber(entry.bondInterest) : undefined,
            fundProductType: "bond",
            sourceBondTransactionId: entry.sourceBondTransactionId ?? null,
          },
        };
      })
    : [];
  const investstockData = view === "investstock" && accountId
    ? await computePositionDisplay(ctx, accountId)
    : null;
  // 场内基金：持仓表 + 交易明细都来自独立的 exchange_fund_* 表。
  const investexchangeData = view === "investexchange" && accountId
    ? await loadExchangeFundShellData({ householdId, accountId })
    : null;
  let investpropertyData: Awaited<ReturnType<typeof loadFixedAssetPositionDisplay>> | null = null;
  let investpropertyEntries: Awaited<ReturnType<typeof loadFixedAssetTransactionEntries>> = [];
  if (view === "investproperty") {
    const propertyAccountIds = accountId
      ? [accountId]
      : propertyAccountOptions.map((account) => account.id);
    [investpropertyData, investpropertyEntries] = await Promise.all([
      loadFixedAssetPositionDisplay(investDataHidFilter, accountId || ""),
      loadFixedAssetTransactionEntries(householdId, JSON.stringify(propertyAccountIds)),
    ]);
  }
  const investpropertyFilteredData = investpropertyData && fixedAssetTypeParam
    ? (() => {
        const positions = investpropertyData.positions.filter(
          (position) => (position.assetType ?? "property") === fixedAssetTypeParam,
        );
        // 历史持有页签也要按子类型过滤，否则在「车辆」下会看到已出售的房产。
        const clearedPositions = investpropertyData.clearedPositions.filter(
          (position) => (position.assetType ?? "property") === fixedAssetTypeParam,
        );
        const totalMarketValue = positions.reduce((sum, row) => sum + row.marketValue, 0);
        const totalCost = positions.reduce((sum, row) => sum + row.cost, 0);
        return { ...investpropertyData, positions, clearedPositions, totalMarketValue, totalCost };
      })()
    : investpropertyData;
  const investfundData = view === "investfund" && accountId
    ? await loadInvestAccountData(investDataHidFilter, accountId, investDataParams)
    : null;
  const currentInvestData =
    view === "investfund"
      ? investfundData
      : view === "investmoney"
        ? investmoneyData
        : view === "investwealth"
          ? investwealthData
          : null;
  const isFundLikeInvestView = view === "investfund" || view === "investmoney";
  const selectedFundCode = currentInvestData?.selectedFundCode ?? "";
  const currentFundDefault = currentInvestData && isFundLikeInvestView
    ? currentInvestData.positions.find((position) => position.fundCode === selectedFundCode)
    : null;
  const currentFundConfirmDays = currentInvestData && isFundLikeInvestView && selectedFundCode
    ? currentInvestData.confirmDaysMap[selectedFundCode] ?? undefined
    : undefined;
  const currentFundInvestmentAccountId =
    currentInvestData && selectedAccount && isPureInvestmentAccount(selectedAccount)
      ? selectedAccount.id
      : defaultFundInvestmentAccountId;

  const baseQuery = new URLSearchParams();
  if (accountId) baseQuery.set("accountId", accountId);
  else if (accountName) baseQuery.set("account", accountName);
  const detailLinkedWealthIds = Array.from(new Set((filteredEntries2 || []).flatMap((entry: any) =>
    [...(entry.EntryBusinessLinkCash ?? []), ...(entry.EntryBusinessLinkBusiness ?? [])]
      .map((link: any) => link.wealthTransactionId)
      .filter(Boolean),
  )));
  const detailLinkedWealthRows = detailLinkedWealthIds.length > 0
    ? await prisma.wealthTransaction.findMany({
        where: { id: { in: detailLinkedWealthIds }, householdId, deletedAt: null },
        include: { WealthProduct: true, Account: true, CashAccount: true },
      })
    : [];
  const detailLinkedWealthById = new Map(detailLinkedWealthRows.map((row) => [row.id, row]));
  const linkedWealthRowOf = (entry: any) => {
    const link = [...(entry.EntryBusinessLinkCash ?? []), ...(entry.EntryBusinessLinkBusiness ?? [])]
      .find((item: any) => item.wealthTransactionId && detailLinkedWealthById.has(item.wealthTransactionId));
    return link?.wealthTransactionId ? detailLinkedWealthById.get(link.wealthTransactionId) ?? null : null;
  };
  const detailLinkedFundIds = Array.from(new Set((filteredEntries2 || []).flatMap((entry: any) =>
    [...(entry.EntryBusinessLinkCash ?? []), ...(entry.EntryBusinessLinkBusiness ?? [])]
      .map((link: any) => link.fundTransactionId)
      .filter(Boolean),
  )));
  const detailLinkedFundRows = detailLinkedFundIds.length > 0
    ? await prisma.fundTransaction.findMany({
        where: { id: { in: detailLinkedFundIds }, householdId, deletedAt: null },
        include: { Account: true, CashAccount: true },
      })
    : [];
  const detailLinkedFundById = new Map(detailLinkedFundRows.map((row) => [row.id, row]));
  const linkedFundRowOf = (entry: any) => {
    const link = [...(entry.EntryBusinessLinkCash ?? []), ...(entry.EntryBusinessLinkBusiness ?? [])]
      .find((item: any) => item.fundTransactionId && detailLinkedFundById.has(item.fundTransactionId));
    return link?.fundTransactionId ? detailLinkedFundById.get(link.fundTransactionId) ?? null : null;
  };

  // Convert filtered entries to serializable format for client-side detail paging.
  const allDetailEntries: DetailEntry[] = (filteredEntries2 || []).map((e) => {
    const linkedWealth = linkedWealthRowOf(e);
    const linkedFund = linkedFundRowOf(e);
    // 买入退款资金腿自己就是「钱退回现金账户」那条流水：date 是到账日、amount 是
    // 退款金额，业务事实挂在 fund_transactions（部分退款时 subtype 仍是 buy）。
    // 沿用买入口径会让首屏显示成申请日的 200 元支出，客户端 refetch 后又变回 +100
    // 入账（transactions/detail 的 linkedFundDetailFields 有同样的例外）。
    const isBuyRefundCashLeg = isFundBuyRefundCashLeg(e);
    const linkedFundForDisplay = isBuyRefundCashLeg ? null : linkedFund;
    const linkedWealthAction = linkedWealth?.action ?? null;
    const linkedWealthIsCashIn =
      linkedWealthAction === FundSubtype.redeem ||
      linkedWealthAction === FundSubtype.switch_out ||
      linkedWealthAction === FundSubtype.dividend_cash;
    const linkedWealthGrossAmount = linkedWealth ? Math.abs(toNumber(linkedWealth.grossAmount)) : null;
    const linkedWealthArrivalAmount = linkedWealth?.arrivalAmount != null ? Math.abs(toNumber(linkedWealth.arrivalAmount)) : null;
    const linkedWealthAmount = linkedWealth && linkedWealthGrossAmount != null
      ? linkedWealthIsCashIn
        ? linkedWealthGrossAmount
        : -linkedWealthGrossAmount
      : toNumber(e.amount);
    const linkedFundIsCashIn =
      linkedFundForDisplay?.fundSubtype === FundSubtype.redeem ||
      linkedFundForDisplay?.fundSubtype === FundSubtype.switch_out ||
      linkedFundForDisplay?.fundSubtype === FundSubtype.dividend_cash;
    const linkedFundGrossAmount = linkedFundForDisplay ? Math.abs(toNumber(linkedFundForDisplay.grossAmount)) : null;
    const linkedFundAmount = linkedFundForDisplay && linkedFundGrossAmount != null
      ? linkedFundIsCashIn
        ? Math.abs(toNumber(linkedFundForDisplay.arrivalAmount ?? linkedFundForDisplay.grossAmount))
        : -linkedFundGrossAmount
      : linkedWealthAmount;
    const linkedFundAccountId = linkedFundForDisplay?.fundAccountId ?? null;
    const linkedFundCashAccountId = linkedFundForDisplay?.cashAccountId ?? e.accountId;
    const linkedFundAccountName = linkedFundForDisplay?.Account?.name ?? linkedFundAccountId ?? "";
    const linkedFundCashAccountName = linkedFundForDisplay?.CashAccount?.name ?? e.accountName ?? "";
    const row: DetailEntry = ({
    id: e.id,
    cashEntryId: linkedWealth?.cashEntryId ?? linkedFund?.cashEntryId ?? e.id,
    businessTransactionId: linkedWealth?.id ?? linkedFund?.id ?? null,
    // 退款腿的 date 就是到账日（本地日），不能按 UTC 截断，否则首屏显示前一天。
    date: formatDateUtc(e.date),
    postedAt: toDateOnlyLocalOrNull(e.postedAt),
    createdAt: toIsoOrNull(e.createdAt),
    updatedAt: toIsoOrNull(e.updatedAt),
    // 创建来源（手工 / AI 识别 / Excel / 邮件 / 计划任务），明细表审计列使用。
    entryOrigin: e.entryOrigin ?? null,
    // 合并还款批次：被还款账户明细据此把同一次还款的几笔折成一行。
    transferGroupId: e.transferGroupId ?? null,
    dayOrder: e.dayOrder ?? 0,
    amount: linkedFundAmount,
    // Legacy income rows stored no currency: fall back to the posting account currency so
    // income on a foreign-currency account is not rendered as CNY (user report 2026-10-18).
    currency: e.currency ?? e.account?.currency ?? e.toAccount?.currency ?? "CNY",
    runningBalance: balanceByEntryId.get(e.id) ?? null,
    // 对账锁定：reconciledAt 非空 = 不可删除/修改；reconciledBalance 是余额锚点。
    reconciledAt: toIsoOrNull(e.reconciledAt),
    reconciledBalance: e.reconciledBalance == null ? null : toNumber(e.reconciledBalance),
    type: e.type,
    categoryId: e.categoryId,
    categoryName: e.categoryName,
    accountId: linkedFundForDisplay ? (linkedFundIsCashIn ? linkedFundAccountId : linkedFundCashAccountId) : e.accountId,
    accountName: linkedFundForDisplay ? (linkedFundIsCashIn ? linkedFundAccountName : linkedFundCashAccountName) : e.accountName,
    accountKind: linkedFundForDisplay ? (linkedFundIsCashIn ? linkedFundForDisplay.Account?.kind ?? null : linkedFundForDisplay.CashAccount?.kind ?? e.account?.kind ?? null) : e.account?.kind ?? null,
    accountLiabilityDirection: e.account?.liabilityDirection ?? null,
    accountIsSettlementAccount: isSettlementLiabilityAccountId(linkedFundForDisplay ? (linkedFundIsCashIn ? linkedFundAccountId : linkedFundCashAccountId) : e.accountId),
    counterpartyInstitutionId: e.counterpartyInstitutionId ?? null,
    counterpartyInstitutionName: e.counterpartyInstitutionName ?? null,
    originalCurrency: e.originalCurrency ?? null,
    originalAmount: e.originalAmount == null ? null : toNumber(e.originalAmount),
    locationId: e.locationId ?? null,
    locationName: e.locationName ?? null,
    toAccountId: linkedFundForDisplay ? (linkedFundIsCashIn ? linkedFundCashAccountId : linkedFundAccountId) : e.toAccountId,
    toAccountName: linkedFundForDisplay ? (linkedFundIsCashIn ? linkedFundCashAccountName : linkedFundAccountName) : e.toAccountName,
    toAccountKind: linkedFundForDisplay ? (linkedFundIsCashIn ? linkedFundForDisplay.CashAccount?.kind ?? e.toAccount?.kind ?? null : linkedFundForDisplay.Account?.kind ?? null) : e.toAccount?.kind ?? null,
    toAccountLiabilityDirection: e.toAccount?.liabilityDirection ?? null,
    toAccountIsSettlementAccount: isSettlementLiabilityAccountId(linkedFundForDisplay ? (linkedFundIsCashIn ? linkedFundCashAccountId : linkedFundAccountId) : e.toAccountId),
    // 资金侧备注以这条流水自己的备注为准（用户备注或「基金买入 代码 名称」）；
    // 业务侧备注（基金「资金来源 X」）只是兜底，并单独放在 businessNote 里给编辑弹窗用。
    note: linkedWealth
      ? buildWealthCashFlowNote({
          action: linkedWealth.action,
          productName: linkedWealth.WealthProduct?.name ?? linkedWealth.productName ?? e.fundName,
          units: linkedWealth.units == null ? null : toNumber(linkedWealth.units),
          userNote: linkedWealth.note,
        })
      : e.note ?? linkedFund?.note ?? null,
    businessNote: linkedWealth?.note ?? linkedFund?.note ?? null,
    toNote: e.toNote,
    fundSubtype: linkedWealth?.action ?? linkedFundForDisplay?.fundSubtype ?? e.fundSubtype,
    fundCode: linkedWealth ? null : linkedFund?.fundCode ?? e.fundCode,
    fundName: linkedWealth?.WealthProduct?.name ?? linkedWealth?.productName ?? linkedFund?.fundName ?? e.fundName,
    wealthProductId: linkedWealth?.wealthProductId ?? e.wealthProductId ?? null,
    depositProductId: e.depositProductId ?? null,
    source: linkedFundForDisplay?.source ?? e.source,
    insuranceProductId: e.insuranceProductId ?? null,
    principalAmount: e.principalAmount != null ? toNumber(e.principalAmount) : null,
    interestAmount: e.interestAmount != null ? toNumber(e.interestAmount) : null,
    feeAmount: e.feeAmount != null ? toNumber(e.feeAmount) : null,
    realizedProfit: e.realizedProfit != null ? toNumber(e.realizedProfit) : null,
    depositAnnualRate: linkedWealth?.annualRate != null ? toNumber(linkedWealth.annualRate) : e.depositAnnualRate != null ? toNumber(e.depositAnnualRate) : null,
    depositInterest: linkedWealth?.interest != null ? toNumber(linkedWealth.interest) : e.depositInterest != null ? toNumber(e.depositInterest) : null,
    depositSourceEntryId: e.depositSourceEntryId ?? null,
    depositInterestCalcBasis: (e as { depositInterestCalcBasis?: string | null }).depositInterestCalcBasis ?? null,
    fundProductType: linkedWealth ? "wealth" : linkedFund?.fundProductType ?? e.fundProductType,
    metalTypeId: e.metalTypeId ?? null,
    metalTypeName: e.metalTypeName ?? null,
    metalUnitId: e.metalUnitId ?? null,
    metalUnitName: e.metalUnitName ?? null,
    metalQuantity: e.metalQuantity != null ? toNumber(e.metalQuantity) : null,
    metalUnitPrice: e.metalUnitPrice != null ? toNumber(e.metalUnitPrice) : null,
    metalFee: e.metalFee != null ? toNumber(e.metalFee) : null,
    fundUnits: linkedWealth?.units != null ? toNumber(linkedWealth.units) : linkedFundForDisplay?.units != null ? toNumber(linkedFundForDisplay.units) : e.fundUnits != null ? toNumber(e.fundUnits) : null,
    fundNav: linkedWealth?.nav != null ? toNumber(linkedWealth.nav) : linkedFundForDisplay?.nav != null ? toNumber(linkedFundForDisplay.nav) : e.fundNav != null ? toNumber(e.fundNav) : null,
    fundFee: linkedWealth?.fee != null ? toNumber(linkedWealth.fee) : linkedFundForDisplay?.fee != null ? toNumber(linkedFundForDisplay.fee) : e.fundFee != null ? toNumber(e.fundFee) : null,
    fundConfirmDate: linkedWealth?.confirmDate ? toIsoOrNull(linkedWealth.confirmDate) : linkedFundForDisplay?.confirmDate ? toIsoOrNull(linkedFundForDisplay.confirmDate) : toIsoOrNull(e.fundConfirmDate),
    // 退款腿没有确认日，到账日就是这条流水自己的日期（本地日）。
    fundArrivalDate: isBuyRefundCashLeg ? formatDateUtc(e.date) : linkedWealth?.arrivalDate ? toIsoOrNull(linkedWealth.arrivalDate) : linkedFundForDisplay?.arrivalDate ? toIsoOrNull(linkedFundForDisplay.arrivalDate) : toIsoOrNull(e.fundArrivalDate),
    fundSourceEntryId: e.fundSourceEntryId ?? null,
    // 部分退款时 grossAmount 是买入额，退款腿的入账金额只能取流水本身。
    fundArrivalAmount: isBuyRefundCashLeg ? Math.abs(toNumber(e.amount)) : linkedWealthArrivalAmount ?? (linkedFundForDisplay?.arrivalAmount != null ? toNumber(linkedFundForDisplay.arrivalAmount) : e.fundArrivalAmount != null ? toNumber(e.fundArrivalAmount) : null),
    ...buildEntryBusinessLinkSummary(e),
    attachments: (e.Attachment || []).map((attachment: any) => ({
      id: attachment.id,
      name: attachment.name || t("attachments.title"),
      mimeType: attachment.mimeType ?? null,
      url: attachment.url || `/api/v1/attachments/${encodeURIComponent(attachment.id)}`,
    })),
    entryTags: (e.EntryTag || []).map((et: any) => ({
      tagId: et.tagId,
      Tag: et.Tag ? { name: et.Tag.name, color: et.Tag.color } : null,
    })),
    });
    return row;
  });
  const pagedDetailEntries: DetailEntry[] = pagedDetailData
    ? allDetailEntries
    : detailAll
      ? allDetailEntries
      : allDetailEntries.slice((safeDetailPage - 1) * pageSize, safeDetailPage * pageSize);
  const creditBillDetailEntries = showAllCreditBillDetails
    ? allDetailEntries
    : (creditCardBillDetails?.details ?? []);
  const creditBillDetailTitle = showAllCreditBillDetails
    ? t("creditBill.allDetails")
    : creditCardBill?.statementMonth
      ? t("creditBill.detailTitleWithMonth", { month: creditCardBill.statementMonth })
      : t("creditBill.detailTitle");

  const allDepositAccounts = accounts.filter((account) => isDepositAccount(account));
  // 存款视图的账户范围 = 所选账户 + 它的子户。余额是这些账户存单的现金价值，
  // 明细、存单列表、顶部数字必须共用同一个集合，否则「表内合计 ≠ 顶部余额」。
  const depositSubtreeAccountIds = (() => {
    const ids = new Set<string>();
    if (view !== "deposit" || !selectedAccount || !isDepositAccount(selectedAccount)) return ids;
    const childrenByParentId = new Map<string, string[]>();
    for (const account of accounts) {
      if (!account.parentId) continue;
      const siblings = childrenByParentId.get(account.parentId);
      if (siblings) siblings.push(account.id);
      else childrenByParentId.set(account.parentId, [account.id]);
    }
    const pending = [selectedAccount.id];
    while (pending.length > 0) {
      const accountId = pending.pop() as string;
      if (ids.has(accountId)) continue;
      ids.add(accountId);
      for (const childId of childrenByParentId.get(accountId) ?? []) pending.push(childId);
    }
    return ids;
  })();
  const selectedDepositAccountIds =
    view === "deposit" && selectedAccount
      ? isDepositAccount(selectedAccount)
        ? Array.from(depositSubtreeAccountIds)
        : selectedAccount.institutionId
          ? allDepositAccounts
              .filter((account) => account.institutionId === selectedAccount.institutionId)
              .map((account) => account.id)
          : []
      : [];
  const currentDepositTransactionEntries =
    view === "deposit"
      ? await loadDepositTransactionDetailLike({
          householdId,
          accountIds: selectedDepositAccountIds,
        })
      : [];

  const depositEntries =
    view === "deposit"
      ? [
          ...(currentDepositTransactionEntries || []).map((entry) => {
            const depositSubtype = String(entry.fundSubtype ?? "");
            const isRedeemEntry = depositSubtype === "redeem" || depositSubtype === "switch_out";
            const isDividendEntry = depositSubtype === "dividend_cash" || depositSubtype === "dividend_reinvest";
            const isCashInSide = isRedeemEntry || isDividendEntry;
            const cashAccountId = isCashInSide ? (entry.toAccountId ?? null) : (entry.accountId ?? null);
            const cashAccountFallbackName = isCashInSide ? (entry.toAccountName ?? "") : (entry.accountName ?? "");
            const { label: cashAccountLabel, title: cashAccountTitle } = resolveAccountTableLabel(
              cashAccountId,
              cashAccountFallbackName,
              accountTableLabelLookup,
            );
            const entryDate = toYmdOrNull(entry.date) ?? "";
            const arrivalDate = toYmdOrNull(entry.fundArrivalDate);
            return {
              id: entry.id,
              date: entryDate,
              typeLabel: depositSubtype === "redeem"
                ? t("deposit.subtype.redeem")
                : isDividendEntry
                  ? t("deposit.subtype.dividend")
                  : t("deposit.subtype.buy"),
              fundName: entry.fundName ?? entry.fundCode ?? "",
              // 明细表的「入账日期」列：直接展示该笔流水的 fundArrivalDate
              // （存入行=到期到账日，取出行=实际到账日）。原来借 maturityDate 字段
              // 承载同一个值，但列名写成「到期日」，与存单表重复且含义漂移。
              arrivalDate,
              cashAccountLabel,
              cashAccountTitle,
              note: entry.note ?? "",
              amount: isRedeemEntry
                ? -Math.abs(toNumber(entry.fundArrivalAmount ?? entry.amount))
                : entry.toAccountId === accountId
                  ? Math.abs(toNumber(entry.fundArrivalAmount ?? entry.amount))
                  : toNumber(entry.amount),
              balance: null as number | null,
              depositInterest: entry.depositInterest == null ? 0 : toNumber(entry.depositInterest),
              depositSourceEntryId: entry.depositSourceEntryId ?? null,
              businessTransactionId: entry.businessTransactionId ?? null,
              businessLinkCount: entry.businessLinkCount ?? 0,
              businessLinkLabels: entry.businessLinkLabels ?? [],
              edit: {
                type: "investment" as const,
                date: entryDate,
                amount: Math.abs(toNumber(entry.amount)),
                note: entry.note ?? "",
                accountId: isRedeemEntry ? (entry.accountId ?? "") : (entry.toAccountId ?? ""),
                cashAccountId: isRedeemEntry ? (entry.toAccountId ?? "") : (entry.accountId ?? ""),
                fundName: entry.fundName ?? undefined,
                fundNav: entry.fundNav ?? undefined,
                depositAnnualRate:
                  entry.depositAnnualRate != null
                    ? toNumber(entry.depositAnnualRate)
                    : entry.fundNav != null ? toNumber(entry.fundNav) : undefined,
                depositInterest:
                  entry.depositInterest != null
                    ? toNumber(entry.depositInterest)
                    : undefined,
                depositSourceEntryId: entry.depositSourceEntryId ?? undefined,
                depositMaturityAction: entry.depositMaturityAction ?? undefined,
                depositInterestPayoutFrequency: entry.depositInterestPayoutFrequency ?? undefined,
                depositInterestCalcBasis: entry.depositInterestCalcBasis ?? undefined,
                fundArrivalDate: arrivalDate ?? undefined,
                fundProductType: "deposit",
                fundSubtype: entry.fundSubtype ?? "buy",
              },
            };
          }),
          ...(selectedDepositAccountIds.length > 0 ? entries : [])
            .filter((entry) => {
              // Keep only ordinary income/expense/transfer rows here: deposit
              // business entries (fundProductType=deposit) are already rendered
              // by loadDepositTransactionDetailLike, so skip them to avoid duplicates.
              if (entry.deletedAt) return false;
              if (entry.fundProductType === "deposit") return false;
              if (!(entry.accountId && selectedDepositAccountIds.includes(entry.accountId)) &&
                  !(entry.toAccountId && selectedDepositAccountIds.includes(entry.toAccountId))) {
                return false;
              }
              return true;
            })
            .map((entry) => {
              const entryDate = toYmdOrNull(getDetailEntryDisplayDate(entry, accountId)) ?? "";
              const isDepositReceivingSide = entry.toAccountId === accountId;
              const effectiveAmount = effectiveAmountForAccount(entry, accountId);
              const typeLabel =
                entry.type === "income"
                  ? t("transaction.type.income")
                  : entry.type === "expense"
                    ? t("transaction.type.expense")
                    : entry.type === "transfer"
                      ? t("transaction.type.transfer")
                      : formatType(t, entry.type);
              const relatedAccount = isDepositReceivingSide
                ? { id: entry.accountId, name: entry.accountName }
                : { id: entry.toAccountId, name: entry.toAccountName };
              const { label: cashAccountLabel, title: cashAccountTitle } = resolveAccountTableLabel(
                relatedAccount.id,
                relatedAccount.name,
                accountTableLabelLookup,
              );
              return {
                id: entry.id,
                date: entryDate,
                typeLabel,
                fundName: entry.categoryName ?? "",
                arrivalDate: toYmdOrNull(entry.fundArrivalDate),
                cashAccountLabel,
                cashAccountTitle,
                note: entry.note ?? "",
                amount: effectiveAmount,
                balance: null as number | null,
                depositInterest: 0,
                depositSourceEntryId: entry.depositSourceEntryId ?? undefined,
                businessLinkCount: 0,
                businessLinkLabels: [],
                edit: {
                  type: entry.type === "income" || entry.type === "expense" || entry.type === "transfer" ? entry.type : ("expense" as const),
                  date: entryDate,
                  amount: Math.abs(toNumber(entry.amount)),
                  note: entry.note ?? "",
                  accountId: entry.accountId ?? "",
                  // 存款利息收入的落账账户是定期存款账户，不在普通收支部的下拉里；
                  // 带上显示名，编辑时才能把存款账户回填到账户框（否则显示为空）。
                  accountName: entry.accountName ?? undefined,
                  accountLabel: isDepositReceivingSide
                    ? (entry.accountId ? (accountLabelById.get(entry.accountId) ?? entry.accountName ?? "") : (entry.accountName ?? ""))
                    : (entry.toAccountId ? (accountLabelById.get(entry.toAccountId) ?? entry.toAccountName ?? "") : (entry.toAccountName ?? "")),
                  toAccountId: entry.toAccountId ?? undefined,
                  toAccountName: entry.toAccountName ?? undefined,
                  categoryId: entry.categoryId ?? undefined,
                  categoryName: entry.categoryName ?? undefined,
                  // 存款「利息收入 / 利息取出」腿必须把存单绑定一起带进编辑载荷：
                  // 缺了它，编辑弹窗（TransactionFormModal）拿不到 depositSourceEntryId，
                  // 存单下拉无法预选，提交时又把 depositSourceEntryId 置空 —— 表现为
                  // 「编辑利息收入/取出交易后，不再绑定在存单上」（2026-10-01 用户报障）。
                  depositSourceEntryId: entry.depositSourceEntryId ?? null,
                  source: entry.source ?? null,
                },
              };
            }),
        ]
      : [];
  // Oldest-first would bury the actionable rows; keep the deposit ledger
  // strictly newest-first so the 2026-01-15 存入 sits at the bottom. Within a
  // same-day interest pair the transfer happens after the income, so in a
  // newest-first table the transfer lands above the income — reading the
  // ledger bottom-up follows real time: 存入 → 利息收入 → 转出.
  depositEntries.sort((a, b) => {
    const aDate = String(a.date ?? "");
    const bDate = String(b.date ?? "");
    if (aDate !== bDate) return bDate.localeCompare(aDate);
    const rank = (type: string | undefined) => (type === "transfer" ? 0 : type === "income" ? 1 : 2);
    const byType = (rank(a.edit?.type) - rank(b.edit?.type));
    if (byType !== 0) return byType;
    return (b.note ?? "").localeCompare(a.note ?? "");
  });

  // 余额 = 【存单自身】的余额（不是账户余额）：把每个存单自己的流水按时间正序走一遍，
  // 存入 +本金 → 取息 收/转成对净额 0 → 取回 -本息 → 归零。因此每张存单的余额
  // 独立显示「这笔存款现在值多少」，不会把同账户其他存单的钱算进来。
  if (view === "deposit" && selectedDepositAccountIds.length === 1) {
    const lotIdOf = (entry: (typeof depositEntries)[number]): string | null => {
      const subtype = String((entry.edit as { fundSubtype?: unknown } | undefined)?.fundSubtype ?? "");
      if (subtype === "buy") return entry.id;
      const linked = (entry as { depositSourceEntryId?: string | null }).depositSourceEntryId;
      return linked ?? null;
    };
    const effectOf = (entry: (typeof depositEntries)[number]) => {
      const entryType = String(entry.edit?.type ?? "");
      const subtype = String((entry.edit as { fundSubtype?: unknown } | undefined)?.fundSubtype ?? "");
      const abs = Math.abs(toNumber(entry.amount));
      if (entryType === "investment") {
        if (subtype === "buy") return abs;          // 存入：本金转入
        if (subtype === "redeem" || subtype === "switch_out") {
          const interest = Math.max(0, toNumber(entry.depositInterest));
          return -Math.max(0, Number((abs - interest).toFixed(2))); // Redemption reduces principal only.
        }
        return 0;                                   // legacy dividend：成对，净额 0
      }
      if (entryType === "income") return toNumber(entry.amount);
      if (entryType === "transfer") return toNumber(entry.amount); // 取息转出（与收入成对）
      if (entryType === "expense") return -abs;
      return 0;
    };
    const byLot = new Map<string, (typeof depositEntries)[number][]>();
    for (const entry of depositEntries) {
      const lotId = lotIdOf(entry);
      if (!lotId) continue;
      const bucket = byLot.get(lotId);
      if (bucket) bucket.push(entry);
      else byLot.set(lotId, [entry]);
    }
    const lotBalanceByEntryId = new Map<string, number>();
    for (const entries of byLot.values()) {
      const chronological = [...entries].sort((a, b) => {
        const aDate = String(a.date ?? "");
        const bDate = String(b.date ?? "");
        if (aDate !== bDate) return aDate.localeCompare(bDate);
        const rank = (type: string | undefined) => (type === "income" ? 0 : type === "transfer" ? 1 : type === "investment" ? 2 : 3);
        return rank(a.edit?.type) - rank(b.edit?.type);
      });
      let running = 0;
      for (const entry of chronological) {
        running += effectOf(entry);
        lotBalanceByEntryId.set(entry.id, Number(running.toFixed(2)));
      }
    }
    for (const entry of depositEntries) {
      entry.balance = lotBalanceByEntryId.get(entry.id) ?? null;
    }
  }

  const insuranceEntries =
    view === "insurance"
      ? (await loadInsuranceTransactionDetailLike({ householdId, accountId: accountId ?? "" }))
          .map((entry) => {
            const isOpening = entry.source === "opening";
            const insuranceAction = getInsuranceAction({
              source: "insurance",
              insuranceAction: (entry as { insuranceAction?: string | null }).insuranceAction ?? null,
              fundSubtype: entry.fundSubtype ?? null,
            });
            const isCashInEntry = isInsuranceCashInAction(insuranceAction);
            const cashAccountId = isOpening
              ? (entry.accountId ?? null)
              : isCashInEntry ? (entry.toAccountId ?? null) : (entry.accountId ?? null);
            const cashAccountFallbackName = isOpening
              ? (entry.accountName ?? "")
              : isCashInEntry ? (entry.toAccountName ?? "") : (entry.accountName ?? "");
            const { label: cashAccountLabel, title: cashAccountTitle } = resolveAccountTableLabel(
              cashAccountId,
              cashAccountFallbackName,
              accountTableLabelLookup,
            );
            const amount = isOpening || isCashInEntry ? Math.abs(toNumber(entry.amount)) : -Math.abs(toNumber(entry.amount));
            const entryDate = toYmdOrNull(entry.date) ?? "";
            const typeLabel = isOpening
              ? t("openingSetup.button")
              : insuranceAction === "refund"
                ? t("insuranceShell.entryType.refund")
                : insuranceAction === "dividend"
                  ? t("insuranceShell.entryType.dividend")
                  : insuranceAction === "maturity"
                    ? t("insuranceShell.entryType.maturity")
                    : insuranceAction === "renewal"
                      ? t("insuranceShell.entryType.renewalPolicy")
                      : insuranceAction === "additional_premium"
                        ? t("insuranceShell.entryType.additionalPremium")
                        : t("insuranceShell.renewal");
            return {
              id: entry.id,
              date: entryDate,
              typeLabel,
              productName: entry.fundName ?? "",
              cashAccountLabel,
              cashAccountTitle,
              cashAccountId,
              note: entry.note ?? "",
              amount,
              businessLinkCount: entry.businessLinkCount ?? 0,
              businessLinkLabels: entry.businessLinkLabels ?? [],
              coverageAmount:
                (entry as { coverageAmount?: number | null }).coverageAmount ?? null,
              paymentTermYears:
                (entry as { paymentTermYears?: number | null }).paymentTermYears ?? null,
              edit: {
                type: "investment" as const,
                date: entryDate,
                amount: Math.abs(toNumber(entry.amount)),
                note: entry.note ?? "",
                accountId: isOpening
                  ? (entry.accountId ?? "")
                  : isCashInEntry ? (entry.accountId ?? "") : (entry.toAccountId ?? ""),
                cashAccountId: isOpening
                  ? ""
                  : isCashInEntry ? (entry.toAccountId ?? "") : (entry.accountId ?? ""),
                insuranceProductId: (entry as { insuranceProductId?: string | null }).insuranceProductId ?? null,
                insuranceAction,
                fundName: entry.fundName ?? undefined,
                fundProductType: entry.fundProductType ?? undefined,
                fundSubtype: entry.fundSubtype ?? undefined,
                source: isOpening ? "opening" : "insurance",
              },
            };
          })
      : [];

  const insuranceHoldings =
    view === "insurance" && selectedAccount
      ? insuranceProductsForAccount.map((product) => {
          const relatedEntries = insuranceEntries.filter(
            (entry) => entry.edit?.insuranceProductId === product.id,
          );
          const sortedEntries = [...relatedEntries].sort((a, b) => a.date.localeCompare(b.date));
          const metricMode = getInsuranceMetricMode(product.productType, product.accountingType, product.cashValueEnabled);
          const balance = relatedEntries.reduce((sum, entry) => sum + insuranceCashValueDelta({
            amount: entry.amount,
            insuranceAction: entry.edit?.insuranceAction,
            fundSubtype: entry.edit?.fundSubtype,
            source: "insurance",
          }), 0);
          const totalPremium = relatedEntries
            .filter((entry) => entry.amount < 0)
            .reduce((sum, entry) => sum + Math.abs(entry.amount), 0);
          const coverageAmount = Number(product.coverageAmount ?? 0);
          return {
            id: product.id,
            label: product.name,
            policyNo: product.policyNo ?? null,
            startDate: sortedEntries[0]?.date ?? product.startDate?.toISOString().slice(0, 10) ?? null,
            ownerName: product.PolicyholderPerson?.name ?? product.OwnerGroup?.name ?? "",
            policyholderPersonId: product.policyholderPersonId ?? null,
            insuredPersonName: product.InsuredPerson?.name ?? product.InsuredUser?.name ?? "",
            insuredPersonId: product.insuredPersonId ?? null,
            beneficiaryName: product.beneficiaryName ?? null,
            displayTypeLabel: getInsuranceDisplayTypeLabel(metricMode),
            cashValueLabel: getInsuranceMetricLabel(metricMode),
            cashValue: metricMode === "coverage" ? null : balance,
            coverageAmount,
            totalPremium,
            statusLabel:
              product.status === "matured"
                ? t("insuranceShell.status.matured")
                : product.status === "surrendered"
                  ? t("insuranceShell.status.surrendered")
                  : product.status === "lapsed"
                    ? t("insuranceShell.status.lapsed")
                    : t("insuranceShell.status.active"),
            status: product.status,
            frequencyLabel:
              product.premiumFrequencyMonths === 1
                ? t("insuranceShell.frequency.monthly")
                : product.premiumFrequencyMonths === 3
                  ? t("insuranceShell.frequency.quarterly")
                  : product.premiumFrequencyMonths === 6
                    ? t("insuranceShell.frequency.semiannual")
                    : product.premiumFrequencyMonths === 12
                      ? t("insuranceShell.frequency.annual")
                      : product.premiumFrequencyMonths === 999999
                        ? t("insuranceShell.frequency.single")
                        : "-",
            paymentTermYears: product.paymentTermYears ? Number(product.paymentTermYears) : null,
            coverageTermYears: product.coverageTermYears ? Number(product.coverageTermYears) : null,
            institutionId: product.institutionId ?? null,
            institutionName: selectedAccount.Institution?.name ?? null,
            ownerGroupId: product.ownerGroupId ?? null,
            productType: product.productType ?? null,
            accountingType: product.accountingType ?? null,
            currency: product.currency ?? null,
            accountId: product.accountId ?? null,
            premiumMode: product.premiumMode ?? null,
            premiumFrequencyMonths: product.premiumFrequencyMonths ?? null,
            cashValueEnabled: product.cashValueEnabled ?? null,
            effectiveDate: product.effectiveDate?.toISOString().slice(0, 10) ?? null,
            maturityDate: product.maturityDate?.toISOString().slice(0, 10) ?? null,
            note: product.note ?? null,
            relatedEntryIds: relatedEntries.map((entry) => entry.id),
          };
        })
      : [];
  const allDepositAccountIds = allDepositAccounts.map((account) => account.id);
  const allDepositEntries =
    allDepositAccountIds.length > 0
      ? await loadDepositTransactionDetailLike({
          householdId,
          accountIds: allDepositAccountIds,
        })
      : [];

  const allWealthAccounts = investmentAccountOptions.filter((account) => account.investProductType === "wealth" || account.investProductType === "advisor" || account.investProductType === "bond");
  const allWealthAccountIds = allWealthAccounts.map((account) => account.id);
  const allWealthOnlyAccountIds = allWealthAccounts.filter((account) => account.investProductType === "wealth" || account.investProductType === "advisor").map((account) => account.id);
  const allBondOnlyAccountIds = allWealthAccounts.filter((account) => account.investProductType === "bond").map((account) => account.id);
  // 债券与理财各有独立交易表：持仓下拉两类都带上，弹窗内部再按账户类型隔离。
  const allWealthEntries =
    allWealthAccountIds.length > 0
      ? [
          ...(await loadWealthTransactionEntryLike({
            householdId,
            accountIds: allWealthOnlyAccountIds,
          })),
          ...(await loadBondTransactionEntryLike({
            householdId,
            accountIds: allBondOnlyAccountIds,
          })),
        ]
      : [];

  // 可赎回持仓与 `/api/v1/wealth/holdings` 共用同一份聚合（见 lib/wealth-holdings）。
  const wealthHoldingOptions = buildWealthHoldingOptions({
    entries: allWealthEntries,
    accounts: allWealthAccounts,
    unnamedFallback: t("sidebar.wealthHolding.unnamed"),
  });
  // 债券弹窗的「存单」下拉：债券是存单粒度（一笔买入 = 一张存单 = 一个持仓），
  // 付息/赎回/核销必须指明所属存单，所以不能用理财那套按产品聚合的持仓。
  const bondLotOptions = allBondOnlyAccountIds.length > 0
    ? await loadBondLotOptions({ householdId, accountIds: allBondOnlyAccountIds })
    : [];

  // 存款账户余额与存单列表共用同一个业务日边界：未来的存入/取回行不参与今天的
  // 现金价值，否则表格会先把存单算成「已失效」，余额却仍挂着本金。
  const depositAsOfKey = todayDateBusinessYmd(await resolveHouseholdTimeZone(householdId));

  function buildDepositLots(sourceEntryPool: Array<any>, activeDepositAccountIds: Set<string>, sortAccountId?: string | null, ordinaryInterestPool?: Array<any>) {
    if (activeDepositAccountIds.size === 0) return [];
    const sourceEntries = sourceEntryPool.filter(
      (entry) =>
        entry.fundProductType === "deposit" &&
        !entry.deletedAt &&
        String(entry.date).slice(0, 10) <= depositAsOfKey &&
        ((entry.accountId && activeDepositAccountIds.has(entry.accountId)) ||
          (entry.toAccountId && activeDepositAccountIds.has(entry.toAccountId))),
    );
    if (sourceEntries.length === 0) return [];

    const accountNameById = new Map(allDepositAccounts.map((account) => [account.id, account.name]));
    const sourceEntryById = new Map(sourceEntries.map((entry) => [entry.id, entry]));
    const depositSourceEntries = [...sourceEntries].sort((a, b) =>
      compareDetailEntriesAsc(a, b, sortAccountId ?? undefined),
    );

    // Interest payouts do not open or close lots, but they belong to the lot's
    // detail story: attach each payout to the matching lot (same deposit
    // account + product, payout date within the lot's span) so selecting the
    // lot shows its interest history alongside the principal movements.
    const depositDividendEntries = depositSourceEntries.filter(
      (entry) => !entry.deletedAt && (entry.fundSubtype === "dividend_cash" || entry.fundSubtype === "dividend_reinvest"),
    );

    // 存单的剩余本金只走 `computeDepositCashValueByAccount` —— 页头余额、明细余额、
    // 存单列表三处共用同一条算法。这里曾经自己扫两遍扣减，与 account-balance.ts 那份
    // 各自演化，结果就是「存单列表合计」和「页头余额」能对不上。
    const cashValue = computeDepositCashValueByAccount({
      entries: sourceEntries,
      asOfKey: depositAsOfKey,
      accountIds: activeDepositAccountIds,
      dateKey: (value) => toYmdOrNull(value),
    });

    const allLots = cashValue.lots.map((lot) => {
      const source = sourceEntryById.get(lot.lotId);
      const fundName = (source?.fundName ?? source?.fundCode ?? "").trim() || t("sidebar.deposit.unnamed");
      return {
        id: lot.lotId,
        fundName,
        depositProductId: source?.depositProductId ?? null,
        maturityDate: toYmdOrNull(source?.fundArrivalDate),
        maturityAction: source?.depositMaturityAction ?? null,
        interestPayoutFrequency: source?.depositInterestPayoutFrequency ?? null,
        interestCalcBasis: source?.depositInterestCalcBasis ?? null,
        remainingAmount: lot.remainingPrincipal,
        depositAccountId: lot.depositAccountId,
        depositAccountName:
          accountNameById.get(lot.depositAccountId)
          ?? source?.toAccountName
          ?? source?.accountName
          ?? t("sidebar.deposit.fallbackName"),
        relatedEntryIds: [lot.lotId, ...lot.redemptionEntryIds],
        // 存入行自身币种（外币存单即使挂在遗留的人民币存款账户上也要按外币入账），
        // 以及存入时的资金账户 —— 到期取回默认回到这张卡、只列同币种账户。
        currency: normalizeCurrency(source?.currency ?? null),
        cashAccountId: source?.accountId ?? null,
      };
    });

    // Attach interest records to the matching lot so selecting the lot shows
    // the full story (存入 / 利息收入 + 转出 / 赎回). Legacy payouts are
    // investment dividend rows; the two-record model produces income +
    // transfer pairs with source="deposit". Display-only: nothing closes.
    for (const dividend of depositDividendEntries) {
      const dividendDate = toYmdOrNull(dividend.date);
      const dividendAccountId = dividend.accountId ?? "";
      for (const lot of allLots) {
        if (lot.depositAccountId !== dividendAccountId) continue;
        if (lot.fundName !== dividend.fundName && !dividend.depositSourceEntryId) continue;
        if (dividend.depositSourceEntryId && lot.id !== dividend.depositSourceEntryId) continue;
        if (dividendDate && lot.maturityDate && dividendDate > lot.maturityDate) continue;
        if (!lot.relatedEntryIds.includes(dividend.id)) {
          lot.relatedEntryIds.push(dividend.id);
        }
      }
    }

    // Attach interest payouts to the matching lot so the lot's detail pane
    // shows the full story (存入 / 取息 / 赎回). Matching is display-only:
    // payouts never change remainingAmount. Linkage first follows
    // depositSourceEntryId (product-style exact association, like 理财产品);
    // entries without the link fall back to account+date-window matching.
    for (const payout of ordinaryInterestPool ?? []) {
      if (payout.deletedAt) continue;
      if (payout.source !== "deposit") continue;
      if (payout.type !== "income" && payout.type !== "transfer") continue;
      const linkId = payout.depositSourceEntryId;
      if (!linkId) continue;
      const targetLot = allLots.find((lot) => lot.id === linkId);
      if (!targetLot) continue;
      if (!targetLot.relatedEntryIds.includes(payout.id)) {
        targetLot.relatedEntryIds.push(payout.id);
      }
    }
    for (const payout of ordinaryInterestPool ?? []) {
      if (payout.deletedAt) continue;
      if (payout.source !== "deposit") continue;
      if (payout.type !== "income" && payout.type !== "transfer") continue;
      if (payout.depositSourceEntryId) continue; // already attached via the exact link
      const payoutDate = toYmdOrNull(payout.date);
      const payoutName = (payout.fundName ?? payout.fundCode ?? "").trim();
      const candidates = allLots.filter((lot) => {
        if ((payout.accountId ?? "") !== lot.depositAccountId) return false;
        const lotStart = toYmdOrNull(sourceEntryById.get(lot.id)?.date);
        if (lotStart && payoutDate && payoutDate < lotStart) return false;
        if (lot.maturityDate && payoutDate && payoutDate > lot.maturityDate) return false;
        return true;
      });
      if (candidates.length === 0) continue;
      const exactNameCandidates = payoutName
        ? candidates.filter((lot) => lot.fundName === payoutName)
        : [];
      const notedCandidates = candidates.filter((lot) => payout.note?.includes(lot.fundName));
      const rankedCandidates = exactNameCandidates.length > 0
        ? exactNameCandidates
        : notedCandidates.length > 0
          ? notedCandidates
          : candidates;
      const targetLot = rankedCandidates
        .slice()
        .sort((left, right) => {
          const leftStart = toYmdOrNull(sourceEntryById.get(left.id)?.date) ?? "0000-00-00";
          const rightStart = toYmdOrNull(sourceEntryById.get(right.id)?.date) ?? "0000-00-00";
          return rightStart.localeCompare(leftStart) || left.id.localeCompare(right.id);
        })[0];
      if (targetLot && !targetLot.relatedEntryIds.includes(payout.id)) {
        targetLot.relatedEntryIds.push(payout.id);
      }
    }

    return allLots
      .map((lot) => {
        const sourceEntry = sourceEntryById.get(lot.id);
        const originalAmount = Number(Math.abs(toNumber(sourceEntry?.fundArrivalAmount ?? sourceEntry?.amount ?? lot.remainingAmount)).toFixed(2));
        const annualRate = (() => {
          if (sourceEntry?.depositAnnualRate != null) return toNumber(sourceEntry.depositAnnualRate);
          return sourceEntry?.fundNav != null ? toNumber(sourceEntry.fundNav) : null;
        })();
        // 存单「起存日」= 存入行的 date。**不能**用 fundConfirmDate：那个字段在
        // 周期付息存单上会被自动结息推进成「最近一次结息日」
        // （deposit-auto-maturity.ts 的 "Advance the interest segment anchor"），
        // 于是「存入日期」列会显示成结息日、而「预计利息」的区间变成
        // 「最近结息日 → 到期日」——每结一次息就缩水一次，最后一次结息日等于
        // 到期日时 startUtc == maturityUtc，全期利息直接算成 null（列显示为空）。
        // 计划执行器也是以 buy.date 为起算日（deposit-plan-tasks.ts `const start = buy.date`）。
        const startDate = toYmdOrNull(sourceEntry?.date) ?? toYmdOrNull(sourceEntry?.fundConfirmDate);
        // Count income-side payouts only; transfer rows move the same interest
        // and must not count twice. Redemption interest is already in arrival.
        const payoutEntryById = new Map((ordinaryInterestPool ?? []).map((e) => [e.id, e] as const));
        let takenInterest = 0;
        let latestInterestDate: string | null = null;
        for (const id of lot.relatedEntryIds) {
          const payout = payoutEntryById.get(id);
          if (payout && !payout.deletedAt) {
            if (payout.type === "income" && payout.source === "deposit") {
              takenInterest += Math.abs(toNumber(payout.amount));
              const payoutDate = toYmdOrNull(payout.date);
              if (payoutDate && (!latestInterestDate || payoutDate > latestInterestDate)) {
                latestInterestDate = payoutDate;
              }
            }
            continue;
          }
          const movement = sourceEntryById.get(id);
          if (!movement || movement.deletedAt) continue;
          if (movement.fundSubtype !== "redeem" && movement.fundSubtype !== "switch_out") continue;
          takenInterest += Math.max(0, toNumber(movement.depositInterest));
          const redemptionDate = toYmdOrNull(movement.date);
          if (redemptionDate && (!latestInterestDate || redemptionDate > latestInterestDate)) {
            latestInterestDate = redemptionDate;
          }
        }
        takenInterest = Number(takenInterest.toFixed(2));
        const expectedInterest =
          lot.remainingAmount > 0.0001
            ? calcDepositTotalInterest({
                // 全期预计利息：起存日 → 到期日，不扣减已取利息（已取部分看 takenInterest）。
                principal: lot.remainingAmount,
                annualRate,
                startDate,
                maturityDate: lot.maturityDate,
                interestCalcBasis: lot.interestCalcBasis ?? null,
                payoutFrequency: lot.interestPayoutFrequency ?? null,
              })
            : null;
        return {
          id: lot.id,
          label: lot.fundName,
          originalAmount,
          subLabel: [
            lot.depositAccountName,
            lot.maturityDate ? t("sidebar.depositLot.maturity", { date: lot.maturityDate }) : "",
            lot.remainingAmount > 0.0001 ? t("sidebar.depositLot.withdrawable", { amount: formatMoney(lot.remainingAmount) }) : t("sidebar.depositLot.closed"),
          ]
            .filter(Boolean)
            .join(" · "),
          fundName: lot.fundName,
          depositProductId: lot.depositProductId ?? sourceEntry?.depositProductId ?? null,
          startDate,
          maturityDate: lot.maturityDate,
          maturityAction: lot.maturityAction,
          interestPayoutFrequency: lot.interestPayoutFrequency,
          interestCalcBasis: lot.interestCalcBasis ?? null,
          remainingAmount: Number(lot.remainingAmount.toFixed(2)),
          status: lot.remainingAmount > 0.0001 ? "open" as const : "closed" as const,
          annualRate,
          expectedInterest,
          takenInterest,
          latestInterestDate,
          depositAccountId: lot.depositAccountId,
          depositAccountLabel: lot.depositAccountName,
          relatedEntryIds: lot.relatedEntryIds,
          currency: lot.currency ?? normalizeCurrency(sourceEntry?.currency ?? null),
          cashAccountId: lot.cashAccountId ?? sourceEntry?.accountId ?? null,
        };
      })
      .sort((a, b) => {
        if (a.status !== b.status) return a.status === "open" ? -1 : 1;
        const dateA = a.maturityDate ?? "9999-12-31";
        const dateB = b.maturityDate ?? "9999-12-31";
        if (dateA !== dateB) return dateA.localeCompare(dateB);
        return a.label.localeCompare(b.label, "zh-Hans-CN");
      });
  }

  // 存单范围必须和头部余额对齐：余额 = 所选账户（含子户）存单的现金价值。
  const activeDepositAccountIds = new Set<string>(depositSubtreeAccountIds);
  if (selectedAccount && depositSubtreeAccountIds.size === 0) {
    // 非存款账户（例如银行存款/现金账户）进入存款视图时，才按机构扩散。
    if (selectedAccount.institutionId) {
      for (const account of allDepositAccounts) {
        if (account.institutionId === selectedAccount.institutionId) {
          activeDepositAccountIds.add(account.id);
        }
      }
    }
    for (const entry of allDepositEntries) {
      if (entry.fundProductType !== "deposit" || entry.deletedAt) continue;
      if (entry.accountId !== selectedAccount.id && entry.toAccountId !== selectedAccount.id) continue;
      const isRedeemEntry = entry.fundSubtype === "redeem" || entry.fundSubtype === "switch_out";
      const depositAccountId = (isRedeemEntry ? entry.accountId : entry.toAccountId) ?? "";
      if (depositAccountId && allDepositAccounts.some((account) => account.id === depositAccountId)) {
        activeDepositAccountIds.add(depositAccountId);
      }
    }
  }
  const depositLots = buildDepositLots(
    allDepositEntries,
    activeDepositAccountIds,
    selectedAccount && isDepositAccount(selectedAccount) ? selectedAccount.id : undefined,
    allDetailEntries,
  );
  const allDepositLots = buildDepositLots(allDepositEntries, new Set(allDepositAccountIds), undefined, allDetailEntries);
  // 余额只算存单的现金价值，存款账户上的普通收支（转账、利息等）不计入。这些钱不能
  // 凭空消失，所以在头部提示「另有 ¥X 非存单款项未计入余额」，否则用户只会看到余额变小。
  const depositNonCertificateByAccountId =
    view === "deposit" && selectedAccount && isDepositAccount(selectedAccount)
      ? await computeDepositNonCertificateBalances(allDepositAccounts, { householdId })
      : new Map<string, number>();
  const depositNonCertificateAmount = (() => {
    if (depositNonCertificateByAccountId.size === 0) return 0;
    let total = 0;
    for (const accountId of depositSubtreeAccountIds) {
      total += depositNonCertificateByAccountId.get(accountId) ?? 0;
    }
    return Math.round(total * 100) / 100;
  })();
  const scopedOpenDepositLots = depositLots.filter((lot) => lot.status === "open" && lot.remainingAmount > 0.0001);
  const globalOpenDepositLots = allDepositLots.filter((lot) => lot.status === "open" && lot.remainingAmount > 0.0001);
  const redeemLotSource = scopedOpenDepositLots.length > 0 ? scopedOpenDepositLots : globalOpenDepositLots;
  const redeemLotOptions = redeemLotSource
    .map((lot) => ({
      id: lot.id,
      label: lot.label,
      subLabel: lot.subLabel,
      fundName: lot.fundName,
      depositProductId: lot.depositProductId ?? null,
      startDate: lot.startDate,
      maturityDate: lot.maturityDate,
      remainingAmount: lot.remainingAmount,
      annualRate: lot.annualRate,
      latestInterestDate: lot.latestInterestDate ?? null,
      depositAccountId: lot.depositAccountId,
      depositAccountLabel: lot.depositAccountLabel,
      currency: lot.currency,
      cashAccountId: lot.cashAccountId,
    }));
  const selectedAccountDisplayValue = selectedAccount
    ? accountDisplayValueById.get(selectedAccount.id) ?? selectedAccountRawBalanceValue
    : selectedAccountRawBalanceValue;
  const selectedViewHeaderAmount = view === "liability"
    ? liabilityDisplaySummaryValue
    : view === "investproperty" && investpropertyFilteredData
      ? investpropertyFilteredData.totalMarketValue
      // 股票视图的表头金额必须取表格自己那份持仓汇总（与「市值」列合计同源），
      // 不能走 investBalances / Account.balance 的派生值：两者口径一分叉，
      // 表头就和表里市值对不上（2026-12-09 用户报障）。
      : view === "investstock" && investstockData
        ? investstockData.totalMarketValue
        : selectedAccountDisplayValue;
  const showDerivedViewHeaderAmount =
    !!currentInvestData ||
    (view === "investbond" && !!investbondData) ||
    (view === "investstock" && !!investstockData) ||
    (view === "investproperty" && !!investpropertyFilteredData) ||
    (view === "insurance" && !!selectedAccount) ||
    (view === "deposit" && !!selectedAccount);
  const headerFxBalance = showDerivedViewHeaderAmount ? selectedViewHeaderAmount : selectedAccountRawBalanceValue;
  const defaultDepositAccountForSelectedInstitution =
    selectedAccount && isDepositAccount(selectedAccount)
      ? selectedAccount.id
      : selectedAccount?.institutionId
        ? allDepositAccounts.find((account) => account.institutionId === selectedAccount.institutionId)?.id ?? ""
        : "";
  const defaultCashAccountForSelectedInstitution =
    selectedAccount && cashAccountList.some((account) => account.id === selectedAccount.id)
      ? selectedAccount.id
      : selectedAccount?.institutionId
        ? cashAccountList.find((account) => account.kind === "bank_debit" && account.institutionId === selectedAccount.institutionId)?.id
        ?? cashAccountList.find((account) => account.institutionId === selectedAccount.institutionId)?.id
        ?? cashAccountList[0]?.id
        ?? ""
      : cashAccountList[0]?.id ?? "";
  // 新增投资交易的资金账户默认值：优先引用该投资账户最近一笔买入（含定投）实际使用的
  // 付款账户（数据来自服务器，跨设备一致）；没有历史买入或原账户已被删除时，
  // 再退回按机构匹配的默认资金账户。allEntries 已按申请日倒序返回。
  const lastInvestBuyCashAccountId = (() => {
    if (!isFundLikeInvestView) return "";
    const cashAccountIds = new Set(cashAccountList.map((account) => account.id));
    const investEntries = (currentInvestData?.allEntries ?? []) as Array<{
      fundSubtype?: string | null;
      accountId?: string | null;
    }>;
    const latestBuy = investEntries.find(
      (entry) =>
        (entry.fundSubtype === "buy" || entry.fundSubtype === "regular_invest")
        && !!entry.accountId
        && cashAccountIds.has(entry.accountId),
    );
    return latestBuy?.accountId ?? "";
  })();
  const defaultInvestCashAccountId = lastInvestBuyCashAccountId || defaultCashAccountForSelectedInstitution;
  // 记账默认资金账户 = 表头显示的那只：股票视图直接用服务端算好的，其余情况问同一个解析函数。
  const defaultStockAccountOption = stockAccountOptions.find((account) => account.id === defaultStockInvestmentAccountId) ?? null;
  const defaultStockCashAccountId = investstockData?.cashAccountId
    ?? (defaultStockAccountOption
      ? (await resolveStockFundingAccount(prisma, {
        id: defaultStockAccountOption.id,
        householdId,
        groupId: defaultStockAccountOption.groupId ?? "",
        institutionId: defaultStockAccountOption.institutionId ?? null,
        currency: defaultStockAccountOption.currency ?? "CNY",
      }))?.id
      : null)
    ?? defaultCashAccountForSelectedInstitution;
  // 记账弹窗的默认资金账户和表头「资金余额」读同一只账户，不再各猜一次。
  const stockCashFundingAccount = cashAccountList.find((account) => account.id === defaultStockCashAccountId) ?? null;
  const defaultStockTransferFromAccountId = (() => {
    const stockAccount = stockAccountOptions.find((account) => account.id === defaultStockInvestmentAccountId) ?? null;
    const stockOwnerGroupId = (stockAccount?.groupId ?? "").trim();
    const sameOwner = (account: typeof cashAccountList[number]) =>
      (!stockOwnerGroupId || (account.groupId ?? "") === stockOwnerGroupId);
    // Stock transfer: default the source to a bank debit card of the same owner
    // (not the securities cash account itself, and not cash/credit cards).
    return cashAccountList.find((account) => account.id !== defaultStockCashAccountId && account.kind === "bank_debit" && sameOwner(account))?.id
      ?? cashAccountList.find((account) => account.id !== defaultStockCashAccountId && sameOwner(account) && account.kind !== "cash")?.id
      ?? "";
  })();
  const defaultWealthAccountForSelectedInstitution =
    selectedAccount && isPureInvestmentAccount(selectedAccount) && (selectedAccount.investProductType === "wealth" || selectedAccount.investProductType === "advisor")
      ? selectedAccount.id
      : selectedAccount?.institutionId
        ? investmentAccountOptions.find((account) => (account.investProductType === "wealth" || account.investProductType === "advisor") && account.institutionId === selectedAccount.institutionId)?.id
          ?? investmentAccountOptions.find((account) => account.investProductType === "wealth" || account.investProductType === "advisor")?.id
          ?? ""
        : investmentAccountOptions.find((account) => account.investProductType === "wealth" || account.investProductType === "advisor")?.id ?? "";
  // 债券入口的默认账户：优先当前选中账户本身（bond 类型），其次同机构的债券账户，再次任意债券账户。
  const defaultBondAccountForSelectedInstitution =
    selectedAccount && isPureInvestmentAccount(selectedAccount) && selectedAccount.investProductType === "bond"
      ? selectedAccount.id
      : selectedAccount?.institutionId
        ? investmentAccountOptions.find((account) => account.investProductType === "bond" && account.institutionId === selectedAccount.institutionId)?.id
          ?? investmentAccountOptions.find((account) => account.investProductType === "bond")?.id
          ?? ""
        : investmentAccountOptions.find((account) => account.investProductType === "bond")?.id ?? "";
  // Keep the server/client boundary plain: Prisma Decimal/Date fields and
  // relation objects are not serializable as client component props.
  const selectedAccountEditData = selectedAccount
    ? toAccountQuickEditValue(selectedAccount)
    : null;
  // 往来款 / 贷款弹窗的负债账户候选与支出分类：页面级弹窗和「期初建账」窗口的嵌入页签共用同一份。
  const liabilitySettlementDialogAccounts = liabilityAccounts.filter((account) => !!account.counterpartyId).map((account) => ({
    id: account.id,
    kind: account.kind,
    label: liabilityAccountLabelById.get(account.id) ?? account.name,
    subLabel: account.Counterparty?.name ? t("txForm.counterparty") : account.Institution?.name ? t("liabilities.institutionDeal") : t("account.kind.loan"),
    institutionId: account.institutionId ?? null,
    counterpartyId: account.counterpartyId ?? null,
    institutionType: account.Institution?.type ?? account.Counterparty?.type ?? null,
    isInstitutionLoan: false,
    isConsumerLoan: account.isConsumerLoan === true,
    liabilityDirection: account.liabilityDirection ?? null,
  }));
  const liabilityLoanDialogAccounts = liabilityAccounts.filter((account) =>
    // 其他贷款（2026-09-19）：可挂机构或往来对象，都可能需要还款入口；
    // 机构贷款仍要求有机构且不挂往来对象。
    account.loanType === "other" ||
    (!!account.institutionId && !account.counterpartyId)
  ).map((account) => ({
    id: account.id,
    kind: account.kind,
    label: liabilityAccountLabelById.get(account.id) ?? account.name,
    subLabel: account.Institution?.name ? t("liabilities.institutionDeal") : t("account.kind.loan"),
    institutionId: account.institutionId ?? null,
    counterpartyId: account.counterpartyId ?? null,
    institutionType: account.Institution?.type ?? account.Counterparty?.type ?? null,
    // Keep filtering aligned with /api/v1/liability/repayable-loan-accounts:
    // institution-backed loans have an institution and no counterparty,
    // and both bank and lender institutions can be repaid.
    // 其他贷款挂往来对象时 isInstitutionLoan=false，还款列表靠 kind=loan 放行。
    isInstitutionLoan: !!account.institutionId && !account.counterpartyId,
    isConsumerLoan: account.isConsumerLoan === true,
    liabilityDirection: account.liabilityDirection ?? null,
  }));
  const liabilityDialogExpenseCategories = expenseCategories.map((c) => ({
    id: c.id,
    label: c.label,
    name: c.name,
    parentId: c.parentId,
    type: c.type,
    sortOrder: c.sortOrder,
    isSystem: c.isSystem,
  }));
  return (
    <div className="flex h-full w-full bg-transparent">
      <div className="relative flex min-w-0 flex-1 flex-col">
        <header className="page-header">
          <div className="flex min-h-14 flex-wrap items-center justify-between gap-2 px-4 py-2 md:px-5">
            <div className="flex min-w-0 flex-wrap items-center gap-3 text-sm">
              {view === "investproperty" && !selectedAccountEditData ? (
                <span className="page-title">
                  {fixedAssetTypeParam ? t(`fixedAsset.type.${fixedAssetTypeParam}`) : t("txForm.fixedAssetToggle")}
                </span>
              ) : selectedAccountEditData ? (
                <AccountTypeQuickEdit
                  account={selectedAccountEditData}
                  accountLabel={selectedAccountLabel || selectedAccountEditData.name}
                />
              ) : (
                <span className="page-title">{selectedAccountLabel || t("statistics.allAccounts")}</span>
              )}
              {view === "liability" ? (
                <span className={`tabular-nums font-semibold ${pnlCls(liabilityDisplaySummaryValue)}`}>
                  {formatCurrencyMoney(liabilityDisplaySummaryValue, baseCurrency)}
                </span>
              ) : view === "investproperty" && investpropertyFilteredData ? (
                <span className={`tabular-nums font-semibold ${pnlCls(investpropertyFilteredData.totalMarketValue)}`}>
                  {formatCurrencyMoney(investpropertyFilteredData.totalMarketValue, selectedAccountCurrency)}
                </span>
              ) : !selectedAccount ? (
                <LiveAccountBalance mode="total" initialValue={totalNetWorthValue} isRedUp={isRedUp} baseCurrency={baseCurrency} />
              ) : showDerivedViewHeaderAmount ? (
                <span className={`tabular-nums font-semibold ${pnlCls(selectedViewHeaderAmount)}`}>{formatCurrencyMoney(selectedViewHeaderAmount, selectedAccountCurrency)}</span>
              ) : (
                <LiveAccountBalance
                  mode="account"
                  accountId={selectedAccount.id}
                  initialValue={selectedAccountRawBalanceValue}
                  isRedUp={isRedUp}
                  semantic={selectedAccount.kind === AccountKind.bank_credit ? "liability" : "default"}
                  displayMultiplier={selectedAccount.kind === AccountKind.bank_credit ? -1 : 1}
                  baseCurrency={selectedAccountCurrency}
                  accountDisplayMode="original"
                />
              )}
              {view === "deposit" && selectedAccount && Math.abs(depositNonCertificateAmount) > 0.005 ? (
                <span
                  className="text-xs text-amber-700"
                  title={t(
                    depositNonCertificateAmount > 0
                      ? "depositShell.nonCertificateNoticeTitle"
                      : "depositShell.nonCertificateOutflowNoticeTitle",
                  )}
                >
                  {t(
                    depositNonCertificateAmount > 0
                      ? "depositShell.nonCertificateNotice"
                      : "depositShell.nonCertificateOutflowNotice",
                    {
                      amount: formatCurrencyMoney(Math.abs(depositNonCertificateAmount), selectedAccountCurrency),
                    },
                  )}
                </span>
              ) : null}
              {showSelectedAccountFxInline ? (
                <AccountFxRateInline
                  fromCurrency={selectedAccountCurrency}
                  toCurrency={baseCurrency}
                  accountBalance={headerFxBalance}
                  initialRate={selectedAccountFxRate?.rate ?? null}
                  initialRateDate={selectedAccountFxRate?.rateDate ?? null}
                  initialSource={selectedAccountFxRate?.source ?? null}
                />
              ) : null}
              {missingFxCurrencies.length > 0 ? (
                <span className="text-xs text-amber-700">
                  {t("sidebar.missingFxRateDetail", { currencies: missingFxCurrencies.join("、") })}
                </span>
              ) : null}
            </div>
            <div className={`flex shrink-0 flex-wrap items-center justify-end gap-2 ${currentInvestData ? "hidden desktop:flex" : ""}`}>
              {/* 电子钱包视图：货基设定入口（2026-11-19 用户裁定「放在电子钱包的视图的表头」）。
                  只在钱包视图出现，点开默认定位到当前这只钱包。 */}
              {moneyFundWallet ? (
                <MoneyFundHeaderButton account={moneyFundWallet} />
              ) : null}
              {/* 「期初建账」入口在各投资视图工具条内（与导入导出同一行），此处不渲染。 */}
              {/* 「胶囊菜单」（用户口径）：视图右上角的快捷记账入口，悬浮展开一级菜单、
                  行内 ▸ 再展开二级菜单（如 债券 ▸ 债券/逆回购借出/逆回购回款、
                  银行理财 ▸ 银行理财/投顾组合）。派发走下方 case "xxx" 的 CustomEvent
                  （mmh:wealth:create 等），弹窗内再按 detail.accountFamily 等参数分流。
                  注意与 `src/components/TopEntryLauncher.tsx` 区分：那是另一套壳（顶部
                  导航用的默认入口），不是用户说的胶囊菜单；改菜单结构优先改这里的
                  actions 数组，两处都要改时保持同构。 */}
              <UnifiedEntryLauncher
                hideDefaultActionInMenu={isInsuranceView}
                defaultAction={
                  isDepositView
                    ? "deposit"
                    : view === "investbond"
                      ? "bond"
                    : view === "investstock"
                      ? "stock"
                    : view === "investexchange"
                      ? "exchange-fund"
                    : view === "investproperty"
                      ? "property"
                    : currentInvestData
                      ? (
                          selectedAccount?.investProductType === "metal"
                            ? "metal"
                            : selectedAccount?.investProductType === "wealth" || selectedAccount?.investProductType === "advisor"
                              ? "wealth"
                              : selectedAccount?.investProductType === "bond"
                                ? "bond"
                                : "investment"
                        )
                      : view === "regularinvest"
                        ? "regular-task"
                        : view === "liability"
                          ? isLiabilityLoanLauncherContext
                            ? "loan"
                            : "settlement"
                          : isInsuranceView
                            ? "insurance"
                            : isBillAccount
                              ? "transaction"
                              : "transaction"
                }
                context={{
                  defaultAccountId: selectedAccount?.id ?? accountId ?? "",
                  defaultCashAccountId: defaultInvestCashAccountId,
                  defaultTransferFromAccountId: isBillAccount
                    ? (lastRepayFromAccountId ?? cashAccountList[0]?.id ?? "")
                    : view === "investstock"
                      ? (defaultStockCashAccountId || defaultStockTransferFromAccountId || (cashAccountList[0]?.id ?? ""))
                      : (selectedAccount?.id ?? accountId ?? ""),
                  defaultTransferToAccountId: isBillAccount ? (selectedAccount?.id ?? accountId ?? "") : "",
                  defaultInvestmentAccountId: currentFundInvestmentAccountId,
                  // 货基账户里点「记一笔」要打开货基记账窗，不能一律按开放式基金。
                  defaultInvestmentProductType: isFundLikeInvestView
                    ? (selectedAccount?.investProductType ?? "")
                    : "",
                  defaultStockAccountId: defaultStockInvestmentAccountId,
                  defaultStockCashAccountId,
                  defaultStockTransferFromAccountId,
                  defaultExchangeFundAccountId: defaultExchangeFundInvestmentAccountId,
                  defaultExchangeFundCashAccountId: defaultInvestCashAccountId,
                  defaultPropertyAccountId: defaultPropertyInvestmentAccountId,
                  defaultMetalAccountId: defaultMetalInvestmentAccountId,
                  defaultWealthAccountId: defaultWealthAccountForSelectedInstitution,
                  defaultBondAccountId: defaultBondAccountForSelectedInstitution,
                  defaultDepositAccountId: isDepositView ? defaultDepositAccountForSelectedInstitution : "",
                  // 「存款」入口一律默认新建存入（buy）。曾按「存款视图 + 存在未到期存单」
                  // 自动切成 redeem，导致存款视图里点右上角「存款」打开的是「取出」界面，
                  // 与按钮文案相反；而该视图的下拉菜单也没有别的取出入口，用户无处可回。
                  // 取出请走明细里存单行的「取回」操作。
                  defaultDepositSubtype: "buy",
                  defaultInsuranceAccountId: isInsuranceView ? (selectedAccount?.id ?? "") : "",
                  defaultLiabilityAccountId: selectedLiabilityRow?.accountIds?.[0] ?? "",
                  defaultLiabilityInstitutionId: selectedLiabilityObjectValue,
                  defaultFundCode: isFundLikeInvestView ? selectedFundCode : "",
                  defaultFundName: currentFundDefault?.name ?? "",
                  defaultScheduledTaskType:
                    view === "regularinvest"
                      ? "fund_regular_invest"
                      : isInsuranceView
                        ? "insurance_premium"
                        : "fund_regular_invest",
                }}
                actions={[
                  {
                    key: "transaction",
                    label: t("entry.kind.transaction"),
                    children: [
                      { key: "transfer", label: isBillAccount ? t("transaction.type.creditCardRepayment") : t("entry.kind.transfer") },
                      { key: "advance", label: t("entry.kind.advance") },
                      { key: "income", label: t("transaction.type.income") },
                      { key: "expense", label: t("transaction.type.expense") },
                    ],
                  },
                  {
                    key: "fx",
                    label: t("entry.kind.fxGroup"),
                    children: [
                      { key: "fx", label: t("entry.kind.fx") },
                      { key: "fx-sell", label: t("entry.kind.fxSell") },
                    ],
                  },
                  {
                    key: "investment",
                    label: t("entry.kind.investment"),
                    // 基金分三类产品：开放式基金按净值/份额，货币基金净值恒为 1、收益红利再投，
                    // 场内基金按成交价 × 份额。前两项用 productType 锁定弹窗的产品类型，
                    // 不受当前账户/视图影响；场内基金有自己的记账窗，打开后可在页签里
                    // 切买入/卖出/分红/份额拆分/份额合并。
                    children: [
                      { key: "investment", label: t("investment.product.fund"), productType: "fund" },
                      { key: "investment", label: t("investment.product.money"), productType: "money" },
                      { key: "exchange-fund", label: t("investment.product.exchange_fund") },
                    ],
                  },
                  {
                    key: "stock",
                    label: t("entry.kind.stock"),
                    children: [
                      { key: "stock", label: t("stockPanel.action.buy") },
                      { key: "stock-sell", label: t("stockPanel.action.sell") },
                      { key: "stock-transfer", label: t("entry.kind.stockTransfer") },
                      { key: "stock-dividend", label: t("stockPanel.action.dividend") },
                      // 逆回购并入股票：只有一个「逆回购」动作（到期自动回款）。
                      { key: "stock-repo", label: t("repoForm.title") },
                    ],
                  },
                  {
                    key: "property",
                    label: t("entry.kind.property"),
                    children: [
                      // 固定资产只有一个动作：资产变动。购入 / 产值变动 / 出售都在同一个页面里，
                      // 由「选了哪项资产」和「变动后产值」推断，不再分页签或子项。
                      { key: "property", label: t("propertyForm.title.assetChange") },
                      // 物业费/税费这类挂在固定资产上的费用化支出仍走通用支出表单。
                      { key: "property-expense", label: t("propertyForm.action.expense") },
                    ],
                  },
                  {
                    key: "metal",
                    label: t("entry.kind.metal"),
                    children: [
                      { key: "metal", label: t("stockPanel.action.buy") },
                      // 提取实物（贵金属 → 固定资产）是独立动作，入口就在这里（2026-11-13 用户裁定）。
                      {
                        key: "metal-extract",
                        label: t("metalExtract.entryButton"),
                        disabled: !defaultMetalInvestmentAccountId,
                      },
                    ],
                  },
                  { key: "wealth", label: t("entry.kind.wealth") },
                  {
                    key: "bond",
                    label: t("entry.kind.bond"),
                    children: [
                      { key: "bond", label: t("bondForm.title.create") },
                    ],
                  },
                  { key: "deposit", label: t("entry.kind.deposit") },
                  { key: "insurance", label: t("entry.kind.insurance") },
                  // 统一「期初建账」窗口：一个窗口多页签切换全部投资类资产。
                  { key: "opening-setup", label: t("openingSetup.button") },
                  { key: "settlement", label: t("entry.kind.settlement"), disabled: cashAccountList.length === 0 },
                  {
                    key: "loan",
                    label: t("entry.kind.loan"),
                    loanType: selectedLoanTypeForLauncher ?? "home",
                    children: [
                      { key: "loan", label: t("loan.type.home"), loanType: "home" },
                      { key: "loan", label: t("loan.type.mortgage"), loanType: "mortgage" },
                      { key: "loan", label: t("loan.type.consumer"), loanType: "consumer" },
                      { key: "loan", label: t("loan.type.other"), loanType: "other" },
                      {
                        key: "loan",
                        label: t("liabilityShell.repayment"),
                        mode: "repay_out",
                        ...(selectedLoanTypeForLauncher ? { loanType: selectedLoanTypeForLauncher } : {}),
                      },
                      {
                        key: "loan",
                        label: t("liabilityShell.prepayment"),
                        mode: "prepay_out",
                        ...(selectedLoanTypeForLauncher ? { loanType: selectedLoanTypeForLauncher } : {}),
                      },
                    ],
                  },
                  { key: "regular-task", label: t("entry.kind.regularTask") },
                ]}
              />
              <>
              <TransactionFormModal
                accounts={spendingAccountOptions} transferAccounts={transferAccountOptions}
                accountSSOptions={spendingAccountSSOptions} transferAccountSSOptions={transferAccountSSOptions}
                fixedAssetAccounts={propertyAccountOptions} fixedAssetAccountSSOptions={propertyAccountSSOptions}
                nestedFieldData={nestedFieldData}
                expenseCategories={expenseCategories.map((c) => ({
                  id: c.id,
                  label: c.label,
                  parentId: c.parentId,
                  type: c.type,
                  sortOrder: c.sortOrder,
                  isSystem: c.isSystem,
                }))}
                incomeCategories={incomeCategories.map((c) => ({
                  id: c.id,
                  label: c.label,
                  parentId: c.parentId,
                  type: c.type,
                  sortOrder: c.sortOrder,
                  isSystem: c.isSystem,
                }))}
                advanceCategories={advanceCategories.map((c) => ({
                  id: c.id,
                  label: c.label,
                  parentId: c.parentId,
                  type: c.type,
                  sortOrder: c.sortOrder,
                  isSystem: c.isSystem,
                }))}
                defaultAccountId={accountId || undefined}
                lastRepayToAccountId={lastRepayToAccountId} lastRepayFromAccountId={lastRepayFromAccountId}
                isCreditCardAccount={isBillAccount} showInvestment={isInvestAccount} action={createTransaction} editAction={updateTransactionFromDialog}
                allTags={tags.map(t => ({ id: t.id, name: t.name, color: t.color, isActive: t.isActive }))}
                hideTrigger
                baseCurrency={baseCurrency}
              />
              {/* 手机端底部「记一笔」：根路由 /（全部收支记录、账户明细）没有移动端表单时，
                  事件无人接收，点了等于没反应。桌面弹窗与它是两套 UI，靠事件名区分（见 MobileNavigation）。
                  只传显示所需字段：整行 Account 带 Decimal 余额，不能跨 Server/Client 边界。 */}
              <MobileTransactionForm
                accounts={accounts.map((item) => ({
                  id: item.id,
                  name: item.name,
                  kind: String(item.kind),
                  isAggregate: item.isAggregate === true,
                  allowForeignCurrency: item.allowForeignCurrency,
                  parentId: item.parentId ?? null,
                  currency: item.currency,
                  numberMasked: item.numberMasked,
                  groupId: item.groupId,
                  investProductType: item.investProductType,
                  Institution: item.Institution
                    ? { name: item.Institution.name, shortName: item.Institution.shortName, type: item.Institution.type }
                    : null,
                  AccountGroup: item.AccountGroup ? { id: item.AccountGroup.id, name: item.AccountGroup.name } : null,
                  Counterparty: item.Counterparty
                    ? { name: item.Counterparty.name, shortName: item.Counterparty.shortName }
                    : null,
                }))}
                categories={categories.map((item) => ({
                  id: item.id,
                  name: item.name,
                  type: String(item.type),
                  sortOrder: item.sortOrder,
                  isSystem: item.isSystem,
                }))}
                defaultAccountId={selectedAccount?.id ?? accountId ?? ""}
              />
              <StockTransactionFormModal
                defaultStockAccountId={defaultStockInvestmentAccountId}
                defaultCashAccountId={defaultStockCashAccountId}
                stockAccounts={stockAccountOptions}
                stockAccountSSOptions={stockAccountSSOptions}
                cashAccounts={cashAccountList}
                cashAccountSSOptions={cashAccountSSOptions}
                editInvestmentAction={editInvestment}
              />
              <ExchangeFundEntryHost
                accountOptions={exchangeFundAccountSelectOptions}
                cashAccountOptions={exchangeFundCashAccountSelectOptions}
                defaultAccountId={defaultExchangeFundInvestmentAccountId}
                defaultCashAccountId={defaultInvestCashAccountId}
                nestedFieldData={nestedFieldData}
              />
              <PropertyFormModal
                defaultPropertyAccountId={defaultPropertyInvestmentAccountId}
                defaultCashAccountId={defaultCashAccountForSelectedInstitution}
                defaultAssetType={fixedAssetTypeParam || selectedAccount?.fixedAssetType || null}
                propertyAccounts={propertyAccountOptions}
                propertyAccountSSOptions={propertyAccountSSOptions}
                cashAccounts={cashAccountList}
                cashAccountSSOptions={cashAccountSSOptions}
                nestedFieldData={nestedFieldData}
                propertyAssets={investpropertyFilteredData?.positions.map((position) => ({
                  id: position.propertyAssetId ?? position.fundCode,
                  name: position.name,
                  marketValue: position.marketValue,
                  // 处置页签要拿账面成本算「处置损失」。
                  cost: position.cost ?? null,
                  accountId: position.accountId ?? null,
                })) ?? []}
              />
              <InvestmentFormModal
                mode="create"
                hideTrigger
                accountId={currentFundInvestmentAccountId}
                accountProductType={selectedAccount && isPureInvestmentAccount(selectedAccount) ? selectedAccount.investProductType ?? null : null}
                defaults={{
                  fundCode: isFundLikeInvestView ? selectedFundCode || undefined : undefined,
                  fundName: currentFundDefault?.name ?? undefined,
                  fundUnits: currentFundDefault?.units ?? undefined,
                  confirmDays: currentFundConfirmDays,
                }}
                cashAccounts={cashAccountList}
                investmentAccounts={investmentAccountOptions}
                cashAccountSSOptions={cashAccountSSOptions}
                investmentAccountSSOptions={investmentAccountSSOptions}
                metalTypes={metalTypes}
                metalUnits={metalUnits}
                nestedFieldData={nestedFieldData}
                holdings={currentInvestData?.positions.map(p => ({ fundCode: p.fundCode, name: p.name, units: p.units })) ?? undefined}
                allEntries={currentInvestData?.allEntries.map(e => ({
                  id: e.id,
                  date: toYmdOrNull(e.date) ?? "",
                  createdAt: toIsoOrNull(e.createdAt),
                  fundConfirmDate: toYmdOrNull(e.fundConfirmDate),
                  fundArrivalDate: toYmdOrNull(e.fundArrivalDate),
                  fundSourceEntryId: e.fundSourceEntryId ?? null,
                  fundCode: e.fundCode ?? "",
                  fundName: e.fundName ?? null,
                  fundSubtype: e.fundSubtype ?? "",
                  fundUnits: e.fundUnits != null ? Number(e.fundUnits) : null,
                  source: e.source ?? null,
                  accountId: e.accountId ?? null,
                  toAccountId: e.toAccountId ?? null,
                  amount: e.amount != null ? Number(e.amount) : 0,
                })) ?? undefined}
                createAction={createTransaction}
                propertyAccounts={metalPropertyAccountSSOptions}
                extractAction={extractMetalToFixedAsset}
                fundUnitsDecimals={fundUnitsDecimals}
              />
              <InvestmentFormModal
                mode="edit"
                accountId={selectedAccount?.id ?? investmentAccountOptions[0]?.id ?? ""}
                accountProductType={selectedAccount?.investProductType ?? null}
                cashAccounts={cashAccountList}
                investmentAccounts={investmentAccountOptions}
                cashAccountSSOptions={cashAccountSSOptions}
                investmentAccountSSOptions={investmentAccountSSOptions}
                metalTypes={metalTypes}
                metalUnits={metalUnits}
                nestedFieldData={nestedFieldData}
                holdings={currentInvestData?.positions.map(p => ({ fundCode: p.fundCode, name: p.name, units: p.units })) ?? undefined}
                allEntries={currentInvestData?.allEntries.map(e => ({
                  id: e.id,
                  date: toYmdOrNull(e.date) ?? "",
                  createdAt: toIsoOrNull(e.createdAt),
                  fundConfirmDate: toYmdOrNull(e.fundConfirmDate),
                  fundArrivalDate: toYmdOrNull(e.fundArrivalDate),
                  fundSourceEntryId: e.fundSourceEntryId ?? null,
                  fundCode: e.fundCode ?? "",
                  fundName: e.fundName ?? null,
                  fundSubtype: e.fundSubtype ?? "",
                  fundUnits: e.fundUnits != null ? Number(e.fundUnits) : null,
                  source: e.source ?? null,
                  accountId: e.accountId ?? null,
                  toAccountId: e.toAccountId ?? null,
                  amount: e.amount != null ? Number(e.amount) : 0,
                })) ?? undefined}
                createAction={createTransaction}
                editAction={editInvestment}
                fundUnitsDecimals={fundUnitsDecimals}
              />
              <WealthFormModal
                mode="create"
                family="wealth"
                accountId={selectedAccount?.id ?? investmentAccountOptions[0]?.id ?? ""}
                cashAccounts={cashAccountList}
                investmentAccounts={investmentAccountOptions}
                cashAccountSSOptions={cashAccountSSOptions}
                investmentAccountSSOptions={investmentAccountSSOptions}
                wealthHoldingOptions={wealthHoldingOptions}
                nestedFieldData={nestedFieldData}
                createAction={createTransaction}
                editAction={editInvestment}
              />
              <WealthFormModal
                mode="edit"
                family="wealth"
                accountId={selectedAccount?.id ?? investmentAccountOptions[0]?.id ?? ""}
                cashAccounts={cashAccountList}
                investmentAccounts={investmentAccountOptions}
                cashAccountSSOptions={cashAccountSSOptions}
                investmentAccountSSOptions={investmentAccountSSOptions}
                wealthHoldingOptions={wealthHoldingOptions}
                nestedFieldData={nestedFieldData}
                createAction={createTransaction}
                editAction={editInvestment}
              />
              <BondFormModal
                mode="create"
                accountId={selectedAccount?.id ?? investmentAccountOptions[0]?.id ?? ""}
                cashAccounts={cashAccountList}
                investmentAccounts={investmentAccountOptions}
                cashAccountSSOptions={cashAccountSSOptions}
                investmentAccountSSOptions={investmentAccountSSOptions}
                bondLotOptions={bondLotOptions}
                nestedFieldData={nestedFieldData}
                createAction={createTransaction}
                editAction={editInvestment}
              />
              <BondFormModal
                mode="edit"
                accountId={selectedAccount?.id ?? investmentAccountOptions[0]?.id ?? ""}
                cashAccounts={cashAccountList}
                investmentAccounts={investmentAccountOptions}
                cashAccountSSOptions={cashAccountSSOptions}
                investmentAccountSSOptions={investmentAccountSSOptions}
                bondLotOptions={bondLotOptions}
                nestedFieldData={nestedFieldData}
                createAction={createTransaction}
                editAction={editInvestment}
              />
              <DepositFormModal
                mode="create"
                accountId={selectedAccount?.id ?? investmentAccountOptions[0]?.id ?? ""}
                cashAccounts={cashAccountList}
                investmentAccounts={investmentAccountOptions}
                cashAccountSSOptions={cashAccountSSOptions}
                investmentAccountSSOptions={investmentAccountSSOptions}
                redeemLotOptions={redeemLotOptions}
                allRedeemLotOptions={allDepositLots}
                nestedFieldData={nestedFieldData}
                createAction={createTransaction}
                editAction={editInvestment}
                renewAction={renewDeposit}
                payInterestAction={payDepositInterest}
              />
              <DepositFormModal
                mode="edit"
                accountId={selectedAccount?.id ?? investmentAccountOptions[0]?.id ?? ""}
                cashAccounts={cashAccountList}
                investmentAccounts={investmentAccountOptions}
                cashAccountSSOptions={cashAccountSSOptions}
                investmentAccountSSOptions={investmentAccountSSOptions}
                redeemLotOptions={redeemLotOptions}
                allRedeemLotOptions={allDepositLots}
                nestedFieldData={nestedFieldData}
                createAction={createTransaction}
                editAction={editInvestment}
                renewAction={renewDeposit}
                payInterestAction={payDepositInterest}
              />
              <InsuranceFormModal
                mode="create"
                accountId={selectedAccount?.id ?? investmentAccountOptions[0]?.id ?? ""}
                cashAccounts={insuranceCashAccountList}
                cashAccountSSOptions={insuranceCashAccountSSOptions}
                nestedFieldData={nestedFieldData}
              />
              <OpeningSetupModal
                stock={{
                  stockAccounts: stockAccountOptions,
                  stockAccountSSOptions,
                  cashAccounts: cashAccountList,
                  cashAccountSSOptions,
                  editInvestmentAction: editInvestment,
                }}
                investment={{
                  cashAccounts: cashAccountList,
                  investmentAccounts: investmentAccountOptions,
                  cashAccountSSOptions,
                  investmentAccountSSOptions,
                  metalTypes,
                  metalUnits,
                  nestedFieldData,
                  holdings: currentInvestData?.positions.map((p) => ({ fundCode: p.fundCode, name: p.name, units: p.units })) ?? undefined,
                  allEntries: currentInvestData?.allEntries.map((e) => ({
                    id: e.id,
                    date: toYmdOrNull(e.date) ?? "",
                    createdAt: toIsoOrNull(e.createdAt),
                    fundConfirmDate: toYmdOrNull(e.fundConfirmDate),
                    fundArrivalDate: toYmdOrNull(e.fundArrivalDate),
                    fundSourceEntryId: e.fundSourceEntryId ?? null,
                    fundCode: e.fundCode ?? "",
                    fundName: e.fundName ?? null,
                    fundSubtype: e.fundSubtype ?? "",
                    fundUnits: e.fundUnits != null ? Number(e.fundUnits) : null,
                    source: e.source ?? null,
                    accountId: e.accountId ?? null,
                    toAccountId: e.toAccountId ?? null,
                    amount: e.amount != null ? Number(e.amount) : 0,
                  })) ?? undefined,
                  createAction: createTransaction,
                  propertyAccounts: metalPropertyAccountSSOptions,
                  extractAction: extractMetalToFixedAsset,
                  fundUnitsDecimals,
                }}
                wealth={{
                  cashAccounts: cashAccountList,
                  investmentAccounts: investmentAccountOptions,
                  cashAccountSSOptions,
                  investmentAccountSSOptions,
                  wealthHoldingOptions,
                  nestedFieldData,
                  createAction: createTransaction,
                  editAction: editInvestment,
                }}
                deposit={{
                  cashAccounts: cashAccountList,
                  investmentAccounts: investmentAccountOptions,
                  cashAccountSSOptions,
                  investmentAccountSSOptions,
                  redeemLotOptions,
                  allRedeemLotOptions: allDepositLots,
                  nestedFieldData,
                  createAction: createTransaction,
                  editAction: editInvestment,
                  renewAction: renewDeposit,
                  payInterestAction: payDepositInterest,
                }}
                insurance={{
                  cashAccounts: insuranceCashAccountList,
                  cashAccountSSOptions: insuranceCashAccountSSOptions,
                  nestedFieldData,
                }}
                property={{
                  propertyAccounts: propertyAccountOptions,
                  propertyAccountSSOptions,
                  cashAccounts: cashAccountList,
                  cashAccountSSOptions,
                  nestedFieldData,
                  defaultPropertyAccountId: defaultPropertyInvestmentAccountId,
                  defaultAssetType: fixedAssetTypeParam || selectedAccount?.fixedAssetType || null,
                }}
                loan={{
                  liabilityAccounts: liabilityLoanDialogAccounts,
                  cashAccounts: liabilityTransferAccountList,
                  liabilityObjectOptions: loanObjectOptions,
                  cashAccountSSOptions: liabilityTransferAccountSSOptions,
                  nestedFieldData,
                  expenseCategories: liabilityDialogExpenseCategories,
                  fixedAssetAccounts: propertyAccountOptions,
                  fixedAssetAccountSSOptions: propertyAccountSSOptions,
                  action: createLiabilityTransaction,
                }}
                settlement={{
                  liabilityAccounts: liabilitySettlementDialogAccounts,
                  cashAccounts: liabilityTransferAccountList,
                  liabilityObjectOptions,
                  cashAccountSSOptions: liabilityTransferAccountSSOptions,
                  nestedFieldData,
                  action: createLiabilityTransaction,
                }}
              />
              {!isInsuranceView ? (
                <InsuranceEntryEditBridge
                  cashAccounts={insuranceCashAccountList}
                  cashAccountSSOptions={insuranceCashAccountSSOptions}
                  nestedFieldData={nestedFieldData}
                />
              ) : null}
              <RegularInvestForm
                accountId={selectedAccount?.id ?? investmentAccountOptions[0]?.id ?? ""}
                accountLabel={selectedAccountLabel}
                cashAccounts={cashAccountList}
                investmentAccounts={fundViewInvestmentAccountOptions.map((item) => ({ id: item.id, name: item.label, label: item.label }))}
                defaultInvestProductType={selectedAccount?.investProductType ?? null}
                transferTargetAccounts={accountOptions}
                insuranceProductOptions={[]}
                cashAccountSSOptions={cashAccountSSOptions}
                investmentAccountSSOptions={investmentAccountSSOptions}
                transferTargetAccountSSOptions={allAccountSSOptions}
                nestedFieldData={nestedFieldData}
                action={regularInvestFormAction}
                showTriggerButton={false}
              />
              <LiabilityTransactionModal
                dialogType="settlement"
                liabilityAccounts={liabilitySettlementDialogAccounts}
                cashAccounts={liabilityTransferAccountList}
                liabilityObjectOptions={liabilityObjectOptions}
                cashAccountSSOptions={liabilityTransferAccountSSOptions}
                nestedFieldData={nestedFieldData}
                defaultLiabilityAccountId={selectedLiabilityRow?.isLoan ? "" : selectedLiabilityRow?.accountIds?.[0] ?? ""}
                defaultLiabilityInstitutionId={selectedLiabilityRow?.isLoan ? "" : selectedLiabilityObjectValue}
                defaultCashAccountId={liabilityTransferAccountList[0]?.id ?? ""}
                action={createLiabilityTransaction}
                showTriggerButton={false}
              />
              <LiabilityTransactionModal
                dialogType="loan"
                liabilityAccounts={liabilityLoanDialogAccounts}
                cashAccounts={liabilityTransferAccountList}
                liabilityObjectOptions={loanObjectOptions}
                cashAccountSSOptions={liabilityTransferAccountSSOptions}
                nestedFieldData={nestedFieldData}
                expenseCategories={liabilityDialogExpenseCategories}
                fixedAssetAccounts={propertyAccountOptions}
                fixedAssetAccountSSOptions={propertyAccountSSOptions}
                defaultLiabilityAccountId={selectedLiabilityRow?.isLoan ? selectedLiabilityRow?.accountIds?.[0] ?? "" : ""}
                defaultLiabilityInstitutionId={selectedLiabilityRow?.isLoan ? selectedLiabilityObjectValue : ""}
                defaultCashAccountId={liabilityTransferAccountList[0]?.id ?? ""}
                action={createLiabilityTransaction}
                showTriggerButton={false}
              />
              </>
            </div>
          </div>
        </header>

        <div className="flex flex-1 flex-col overflow-hidden bg-transparent">
          {isOverview ? (
            <DashboardOverview 
              totalNetWorth={totalNetWorthValue} 
              monthGrowth={monthGrowthValue} 
              isRedUp={isRedUp}
              createAction={createTransaction}
            />
          ) : view === "bill" && isBillAccount ? (
            <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-transparent">
              <div className="flex min-h-0 flex-1 flex-col gap-4 p-4 md:p-5">
                {missingBillingDayForBill ? (
                  <div className="panel-surface border-amber-200 bg-amber-50/70">
                    <div className="px-4 py-4">
                      <div className="text-sm font-semibold text-amber-900">{t("sidebar.bill.missingBillingDayTitle")}</div>
                      <div className="mt-1 text-xs leading-5 text-amber-800">
                        {t("sidebar.bill.missingBillingDayBody")}
                      </div>
                      <div className="mt-2 text-xs text-amber-700">
                        {t("sidebar.bill.missingBillingDayAction")}
                      </div>
                    </div>
                  </div>
                ) : null}
                <ResizableVerticalSplit
                  storageKey="mmh:credit-bill:split-height"
                  hasLowerPane
                  defaultUpperHeight={360}
                  separatorLabel={t("sidebar.bill.resizeLabel")}
                  separatorTitle={t("sidebar.bill.resizeTitle")}
                  stackOnMobile
                >
                  {hasCreditBillSummaries ? (
                    <CreditBillSummaryTable
                      accountId={selectedAccount?.id ?? ""}
                      accountName={selectedAccount?.name ?? ""}
                      accountExportLabel={selectedAccountExportLabel}
                      billingDayTxPeriod={billingDayTxPeriod}
                      billingDayRules={billingDayRules}
                      rows={creditBillSummaryRows}
                      initialPage={currentPage}
                      pageSize={billListPageSize}
                      selectedBillMonth={selectedCreditBillMonth}
                      activeStatementMonth={selectedCreditBillMonth}
                      settledBillMonth={settledBillMonth}
                      hideZeroBills={hideZeroBills}
                      hideSettledBills={hideSettledBills}
                      fillHeight
                    />
                  ) : (
                    <div className="panel-surface flex h-full items-center justify-center text-sm text-slate-400">
                      {t("creditBill.empty")}
                    </div>
                  )}

                  <CreditBillDetailPanel
                    householdId={householdId}
                    accountId={selectedAccount?.id ?? ""}
                    reorderAccountIds={billAccountIds}
                    billAccountIds={billAccountIds}
                    showCardColumn
                    entries={creditBillDetailEntries}
                    initialPage={detailPage}
                    initialPageSize={pageSize}
                    initialDetailAll={detailAll}
                    initialAutoFit={detailPaginationPref?.autoFit !== false}
                    resetKey={`${selectedAccount?.id ?? ""}:${selectedCreditBillMonth || "all"}:credit-bill-detail`}
                    selectedBillMonth={selectedCreditBillMonth}
                    title={creditBillDetailTitle}
                    accountOptions={accountOptions}
                    batchReplaceAccountOptions={accountOptions.filter((a) => isIncomeExpensePostingAccount(a))}
                    categoryOptions={categoryBatchReplaceOptions}
                    tagOptions={tagBatchReplaceOptions}
                    investmentProductTypeByAccountId={investmentProductTypeByAccountIdObj}
                  />
                </ResizableVerticalSplit>
              </div>
            </div>
          ) : view === "liability" ? (
            <LiabilityShell
              rows={liabilityRowsForShell.map((row) => ({
                key: row.key,
                name: row.name,
                objectType: row.objectType,
                objectName: row.objectName,
                itemName: row.itemName,
                accountId: row.accountId,
                accountIds: row.accountIds,
                institutionId: row.institutionId,
                counterpartyId: row.counterpartyId,
                counterpartyReimbursementEnabled: row.counterpartyReimbursementEnabled,
                isConsumerLoan: row.isConsumerLoan,
                loanType: row.loanType,
                itemType: row.itemType,
                repaymentMethod: row.repaymentMethod,
                repaymentCycle: row.repaymentCycle,
                annualRate: row.annualRate,
                baseAnnualRate: row.baseAnnualRate,
                mortgageLprDiscount: row.mortgageLprDiscount,
                loanStartDate: row.loanStartDate,
                remainingRuns: row.remainingRuns,
                paidPrincipal: row.paidPrincipal,
                paidInterest: row.paidInterest,
                remainingPrincipal: row.remainingPrincipal,
                remainingInterest: row.remainingInterest,
                remainingTotal: row.remainingTotal,
                nextRepaymentDate: row.nextRepaymentDate,
                nextRepaymentPrincipal: row.nextRepaymentPrincipal,
                nextRepaymentInterest: row.nextRepaymentInterest,
                nextRepaymentCashAccountId: row.nextRepaymentCashAccountId,
                loanRateAdjustments: row.loanRateAdjustments,
                payable: row.payable,
                receivable: row.receivable,
                net: row.net,
                accountCount: row.accountCount,
                parentKey: row.parentKey,
                depth: row.depth,
                isGroup: row.isGroup,
                isLoan: row.isLoan,
              }))}
              selectedKey={selectedLiabilityKey}
              selectedLoanType={liabilityLoanTypeParam}
              entries={liabilityDetailEntries}
              repaymentScheduleRows={finalRepaymentScheduleRows}
              summaryRemainingTotal={liabilityShellRemainingTotal}
              isRedUp={isRedUp}
              accountOptions={accountOptions}
              categoryOptions={categoryBatchReplaceOptions}
              accountEditData={liabilityAccountEditData}
              loanEditAction={createLiabilityTransaction}
            />
          ) : view === "deposit" && selectedAccount ? (
            <DepositShell
              accountId={selectedAccount.id}
              accountLabel={selectedAccountLabel}
              institutionName={selectedAccount.Institution?.name ?? ""}
              institutionId={selectedAccount.institutionId ?? null}
              entries={depositEntries}
              lots={depositLots}
              cashAccounts={cashAccountList}
              cashAccountSSOptions={cashAccountSSOptions}
              renewAction={renewDeposit}
              payInterestAction={payDepositInterest}
            />
          ) : view === "insurance" && selectedAccount ? (
            <InsuranceShell
              accountId={selectedAccount.id}
              accountLabel={selectedAccountLabel}
              institutionName={selectedAccount.Institution?.name ?? ""}
              institutionId={selectedAccount.institutionId ?? null}
              initialShowCleared={showCleared}
              holdings={insuranceHoldings}
              entries={insuranceEntries}
              cashAccounts={insuranceCashAccountList}
              cashAccountSSOptions={insuranceCashAccountSSOptions}
              accountLabelById={accountLabelRecords}
              accountTitleById={accountTitleRecords}
              familyMemberOptions={institutions
                .filter((item) => item.type === "family_member")
                .map((item) => ({
                  id: item.id,
                  label: item.name,
                  subLabel: t("settings.familyMembers"),
                }))}
            />
          ) : view === "investmoney" && investmoneyData ? (
            <FundShell
              key={`investmoney-${accountId}`}
              view="investmoney"
              initialFundCode={investmoneyData.selectedFundCode}
              positions={investmoneyData.positions}
              clearedPositions={investmoneyData.clearedPositions}
              allEntries={JSON.parse(JSON.stringify(investmoneyData.allEntries))}
              totalMarketValue={investmoneyData.totalMarketValue}
              totalCost={investmoneyData.totalCost}
              totalHistoricalProfit={investmoneyData.totalHistoricalProfit}
              confirmDaysMap={investmoneyData.confirmDaysMap}
              feeRateMap={investmoneyData.feeRateMap}
              initialShowCleared={showCleared}
              baseQuery={baseQuery.toString()}
              accountId={accountId}
              selectedAccount={JSON.parse(JSON.stringify(selectedAccount ?? {}))}
              selectedAccountLabel={selectedAccountLabel}
              accountOptions={accountOptions}
              cashAccounts={cashAccountList}
              investmentAccounts={fundViewInvestmentAccounts}
              cashAccountSSOptions={cashAccountSSOptions}
              investmentAccountSSOptions={fundViewInvestmentAccountSSOptions}
              wealthHoldingOptions={wealthHoldingOptions}
              metalTypes={metalTypes}
              metalUnits={metalUnits}
              nestedFieldData={nestedFieldData}
              createAction={createTransaction}
              editAction={editInvestment}
              propertyAccounts={metalPropertyAccountSSOptions}
              tagOptions={tagBatchReplaceOptions}
              extractAction={extractMetalToFixedAsset}
              fillNavAction={fillFundNavFromCache}
              regularInvestFormAction={regularInvestFormAction}
              lastUsedCashAccount={lastUsedCashAccount}
              isRedUp={isRedUp}
              fundUnitsDecimals={fundUnitsDecimals}
            />
          ) : view === "investbond" && investbondData ? (
            <BondShell
              key={`investbond-${accountId}`}
              accountId={accountId}
              accountLabel={selectedAccountLabel}
              institutionName={selectedAccount?.Institution?.name ?? ""}
              institutionId={selectedAccount?.institutionId ?? null}
              lots={investbondData.lots}
              entries={bondShellEntries}
              totalPrincipal={investbondData.totalPrincipal}
              totalPaidInterest={investbondData.totalPaidInterest}
              totalExpectedInterest={investbondData.totalExpectedInterest}
            />
          ) : view === "investwealth" && investwealthData ? (
            <FundShell
              key={`investwealth-${accountId}`}
              view="investwealth"
              initialFundCode={investwealthData.selectedWealthProductId}
              positions={investwealthData.positions}
              clearedPositions={investwealthData.clearedPositions}
              allEntries={JSON.parse(JSON.stringify(investwealthData.allEntries))}
              totalMarketValue={investwealthData.totalMarketValue}
              totalCost={investwealthData.totalCost}
              totalHistoricalProfit={investwealthData.totalHistoricalProfit}
              confirmDaysMap={investwealthData.confirmDaysMap}
              feeRateMap={investwealthData.feeRateMap}
              initialShowCleared={showCleared}
              baseQuery={baseQuery.toString()}
              accountId={accountId}
              selectedAccount={JSON.parse(JSON.stringify(selectedAccount ?? {}))}
              selectedAccountLabel={selectedAccountLabel}
              accountOptions={accountOptions}
              cashAccounts={cashAccountList}
              investmentAccounts={investmentAccountList}
              cashAccountSSOptions={cashAccountSSOptions}
              investmentAccountSSOptions={investmentAccountSSOptions}
              wealthHoldingOptions={wealthHoldingOptions}
              metalTypes={metalTypes}
              metalUnits={metalUnits}
              nestedFieldData={nestedFieldData}
              createAction={createTransaction}
              editAction={editInvestment}
              propertyAccounts={metalPropertyAccountSSOptions}
              tagOptions={tagBatchReplaceOptions}
              extractAction={extractMetalToFixedAsset}
              fillNavAction={fillFundNavFromCache}
              regularInvestFormAction={regularInvestFormAction}
              lastUsedCashAccount={lastUsedCashAccount}
              isRedUp={isRedUp}
              fundUnitsDecimals={fundUnitsDecimals}
            />
          ) : view === "investproperty" && investpropertyFilteredData ? (
            <PropertyShell
              key={`investproperty-${accountId || "all"}${fixedAssetTypeParam ? `-${fixedAssetTypeParam}` : ""}`}
              accountId={accountId || defaultPropertyInvestmentAccountId}
              currency={selectedAccount?.currency ?? baseCurrency}
              baseCurrency={baseCurrency}
              positions={JSON.parse(JSON.stringify(investpropertyFilteredData.positions))}
              clearedPositions={JSON.parse(JSON.stringify(investpropertyFilteredData.clearedPositions))}
              initialShowCleared={showCleared}
              entries={JSON.parse(JSON.stringify(investpropertyEntries))}
              totalMarketValue={investpropertyFilteredData.totalMarketValue}
              totalCost={investpropertyFilteredData.totalCost}
              isRedUp={isRedUp}
              assetType={fixedAssetTypeParam || selectedAccount?.fixedAssetType || null}
              accountOptions={accountOptions}
              categoryOptions={categoryBatchReplaceOptions}
              tagOptions={tagBatchReplaceOptions}
            />
          ) : view === "investexchange" && investexchangeData ? (
            <ExchangeFundShell
              key={`investexchange-${accountId}`}
              accountId={accountId}
              accountLabel={selectedAccountLabel}
              currency={selectedAccount?.currency ?? baseCurrency}
              holdings={JSON.parse(JSON.stringify(investexchangeData.holdings))}
              entries={JSON.parse(JSON.stringify(investexchangeData.entries))}
              totals={investexchangeData.totals}
              defaultCashAccountId={defaultInvestCashAccountId}
            />
          ) : view === "investstock" && investstockData ? (
            <StockHoldingsPanel
              key={`investstock-${accountId}-${stockTabRepo ? "repo" : "pos"}`}
              accountId={accountId}
              accountLabel={selectedAccountLabel}
              accountExportLabel={selectedAccountExportLabel}
              currency={selectedAccount?.currency ?? baseCurrency}
              positions={JSON.parse(JSON.stringify(investstockData.positions))}
              clearedPositions={JSON.parse(JSON.stringify(investstockData.clearedPositions))}
              initialShowCleared={showCleared}
              initialRepoOpen={stockTabRepo}
              cashBalance={investstockData.cashBalance ?? 0}
              totalMarketValue={investstockData.totalMarketValue}
              totalCost={investstockData.totalCost}
              isRedUp={isRedUp}
              stockCashAccountId={defaultStockCashAccountId}
              stockCashAccountName={stockCashFundingAccount?.label ?? null}
              stockCashAccountHoverTitle={stockCashFundingAccount?.hoverTitle ?? null}
              accountOptions={accountOptions}
              repo={stockRepo}
            />
          ) : view === "investfund" && investfundData ? (
            <FundShell
              key={`investfund-${accountId}`}
              view="investfund"
              initialFundCode={investfundData.selectedFundCode}
              positions={investfundData.positions}
              clearedPositions={investfundData.clearedPositions}
              allEntries={JSON.parse(JSON.stringify(investfundData.allEntries))}
              totalMarketValue={investfundData.totalMarketValue}
              totalCost={investfundData.totalCost}
              totalHistoricalProfit={investfundData.totalHistoricalProfit}
              confirmDaysMap={investfundData.confirmDaysMap}
              feeRateMap={investfundData.feeRateMap}
              initialShowCleared={showCleared}
              baseQuery={baseQuery.toString()}
              accountId={accountId}
              selectedAccount={JSON.parse(JSON.stringify(selectedAccount ?? {}))}
              selectedAccountLabel={selectedAccountLabel}
              accountOptions={accountOptions}
              cashAccounts={cashAccountList}
              investmentAccounts={fundViewInvestmentAccounts}
              cashAccountSSOptions={cashAccountSSOptions}
              investmentAccountSSOptions={fundViewInvestmentAccountSSOptions}
              metalTypes={metalTypes}
              metalUnits={metalUnits}
              nestedFieldData={nestedFieldData}
              createAction={createTransaction}
              editAction={editInvestment}
              propertyAccounts={metalPropertyAccountSSOptions}
              tagOptions={tagBatchReplaceOptions}
              extractAction={extractMetalToFixedAsset}
              fillNavAction={fillFundNavFromCache}
              regularInvestFormAction={regularInvestFormAction}
              lastUsedCashAccount={lastUsedCashAccount}
              isRedUp={isRedUp}
              fundUnitsDecimals={fundUnitsDecimals}
            />
          ) : (
            <div className="flex-1 min-h-0 flex flex-col bg-transparent p-4 md:p-5">
              <div className="panel-surface flex min-h-0 flex-1 flex-col overflow-hidden">
                <BasicDetailPanel
                  accountId={detailScopeAccountId}
                  // 绑货基的钱包 + 全部收支记录：表头显示「收益」开关，
                  // 默认不勾（和后端 SQL 的排除条件一致）。
                  showMoneyIncomeToggle={showMoneyIncomeToggle}
                  showMoneyIncome={params?.showMoneyIncome === "1"}
                  isInvestAccount={isInvestAccount}
                  entries={pagedDetailEntries}
                  totalCount={detailFilteredCount}
                  originalCount={detailOriginalCount}
                  hasDetailFilters={hasDetailFilters}
                  initialPage={safeDetailPage}
                  initialPageSize={pageSize}
                  initialDateRange={initialDetailDateRange ?? undefined}
                  // 表头筛选的初值来自服务端保存的那份（不再读 URL）：客户端自己读
                  // `window.location` 会让首帧（SSR 无徽标 / 客户端有徽标）对不上，
                  // hydration 失败后整张表重建，徽标会先闪 `null` 再闪 `0/0`。
                  initialTableFilters={detailFilterState?.display ?? undefined}
                  initialServerFilters={detailFilterState?.server ?? undefined}
                  initialDetailAll={detailAll}
                  initialEntriesFromClientCache={useClientDetailCache}
                  initialClientDetailCacheHint={params?._detailCache === "1"}
                  initialAutoFit={detailPaginationPref?.autoFit !== false}
                  normalExportFilename={normalExportFilename}
                  normalExportRows={normalExportRows}
                  normalExportRowsByEntryId={normalExportRowsByEntryId}
                  // 导出按视图重取整份明细：日期只取导出弹层自己选的那段，
                  // 不继承表格时间轴，也不继承表头筛选。
                  fullRangeExport={canServerLoadDetailExport}
                  // 明细表的「账户 / 相关账户」列可以指向任何类型的账户（基金、股票、保险、
                  // 定期、固定资产…），所以这里的显示选项必须是全量账户，否则列里只剩原始
                  // 账户名（例如只显示「基金」），既没有机构也没有 hover。批替换下拉仍然只
                  // 允许选择收支记账账户，单独用 batchReplaceAccountOptions 传。
                  accountOptions={accountOptions}
                  batchReplaceAccountOptions={accountOptions.filter((a) => isIncomeExpensePostingAccount(a))}
                  categoryOptions={categoryBatchReplaceOptions}
                  tagOptions={tagBatchReplaceOptions}
                  investmentProductTypeByAccountId={investmentProductTypeByAccountIdObj}
                  showBalanceReconcile={
                    !tagIdParam && !isAllCashView && (
                      selectedAccount?.kind === AccountKind.cash ||
                      selectedAccount?.kind === AccountKind.bank_debit ||
                      selectedAccount?.kind === AccountKind.ewallet
                    )
                  }
                  showAccountColumn={!!tagIdParam || isAllCashView}
                  showRunningBalance={!tagIdParam && !isAllCashView && !isInvestAccount}
                  // 「对账」只在「有逐笔余额」的单账户明细视图开放：锁定要钉住本行余额，
                  // 多账户视图（全部现金 / 标签筛选）没有唯一的本行余额。
                  showReconcile={!tagIdParam && !isAllCashView && !isInvestAccount}
                  refreshOnGlobalEvent={!tagIdParam}
                  draggableRows={!tagIdParam && !isAllCashView}
                  sortable={!tagIdParam}
                  showPagination={!tagIdParam}
                  showImportExport={!tagIdParam && !isAllCashView}
                  scopeAccountIds={cashLedgerAccountIds}
                  // 现金类账户在「全部收支」缓存已整份到齐、且覆盖当前窗口时复用它，
                  // 本地筛出本账户的行并补算余额（一行数据只存一份）；缓存未就绪 /
                  // 已作废 / 窗口更宽时按本账户自己的 accountId 取数，别为几千行的
                  // 账户去拉全账簿几万行。
                  // 贷款 / 往来款 / 存款 / 保险 / 基金理财不在那份集合里，仍各存一份。
                  deriveFromAllCashCache={
                    !tagIdParam &&
                    !isAllCashView &&
                    !isInvestAccount &&
                    isCashLedgerAccount(selectedAccount)
                  }
                  accountKind={selectedAccount?.kind ?? null}
                  accountName={selectedAccount?.name ?? ""}
                  accountLabel={selectedAccountLabel}
                  accountExportLabel={selectedAccountExportLabel}
                  currentBalance={selectedAccountRawBalanceValue}
                  focusEntryId={focusEntryId}
                  showGuideOverlay={guideParam === "daily-table"}
                />
              </div>
            </div>
          )}

        </div>
      </div>
    </div>
    );
  }
