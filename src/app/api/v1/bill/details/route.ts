/**
 * API: /api/v1/bill/details
 *
 * GET ?accountId=&billMonth=YYYY-MM|all
 *
 * Returns credit-card bill detail rows for lightweight client-side month
 * switching. This endpoint only loads detail rows and cycle metadata; it does
 * not rebuild the bill summary list.
 */
import { NextResponse } from "next/server";
import { AccountKind, TransactionType } from "@prisma/client";
import type { DetailEntry } from "@/components/DetailViewClient";
import { prisma } from "@/lib/db/prisma";
import { addDaysUtc, toNumber, formatDateUtc } from "@/lib/date-utils";
import { cycleForStatementMonthWithBillingDayRules, creditBillFlowRowCurrency, signedCreditBillAmountFromCardSide } from "@/lib/credit/billing";
import { normalizeCurrency } from "@/lib/currency";
import { effectiveAmountForAccount } from "@/lib/balance-reconcile";
import { categoryOrderBy } from "@/lib/category-order";
import { buildCategoryExportLabels, buildDetailExportRows, detailExportHeader, exportAccountLabel } from "@/lib/detail-export-rows";
import { getDetailEntryDisplayDate } from "@/lib/detail-entry-order";
import { isCreditCardRepaymentTransfer } from "@/lib/transaction-semantics";
import { getServerT } from "@/lib/server/i18n";
import { loadConsistentCreditCycles } from "@/lib/server/credit-cycles";
import { getCreditBillAccountIds, getCreditBillFamilyAccountIds } from "@/lib/server/credit-card-institution-settings";
import { reconcileCreditCardBillingDayRulesFromAccounts } from "@/lib/server/credit-card-billing-day-rules";
import { buildEntryBusinessLinkSummary } from "@/lib/server/entry-business-link";
import {
  CREDIT_BILL_DETAIL_TYPES,
  creditBillScopeKey,
  filterCreditBillCycleRows,
  loadCreditBillEntryChannel,
  type CreditBillDetailRow,
} from "@/lib/server/credit-bill-entry-channel";
import { getHouseholdScope } from "@/lib/server/household-scope";

export const runtime = "nodejs";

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
  return toDateOnlyLocalOrNull(value) ?? "";
}

function mdUtcDots(date: Date) {
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  const day = String(date.getUTCDate()).padStart(2, "0");
  return `${month}.${day}`;
}

function isSettlementLiabilityAccount(account?: { kind?: AccountKind | null; counterpartyId?: string | null } | null) {
  return account?.kind === AccountKind.settlement || (account?.kind === AccountKind.loan && !!account.counterpartyId);
}

function mapDetailEntry(
  // 行的形状由唯一读取通道决定（`credit-bill-entry-channel`），这里只做映射。
  entry: CreditBillDetailRow,
  billAccountIdSet: Set<string>,
  /** 卡族扩展账户集（父壳 + 全部币种子户）：转入这些账户也按卡侧入账显示。 */
  familyAccountIdSet?: ReadonlySet<string>,
): DetailEntry {
  const transferToBillAccount =
    entry.type === TransactionType.transfer
    && (billAccountIdSet.has(entry.toAccountId ?? "")
      || (familyAccountIdSet?.has(entry.toAccountId ?? "") ?? false));
  const arrivalAmountAbs = entry.fundArrivalAmount != null ? Math.abs(toNumber(entry.fundArrivalAmount)) : 0;
  const useArrivalAmount = transferToBillAccount && arrivalAmountAbs > 0;
  return {
    id: entry.id,
    date: toYmdOrNull(entry.date),
    postedAt: toDateOnlyLocalOrNull(entry.postedAt),
    createdAt: toIsoOrNull(entry.createdAt),
    reconciledAt: toIsoOrNull(entry.reconciledAt),
    reconciledBalance: entry.reconciledBalance != null ? toNumber(entry.reconciledBalance) : null,
    entryOrigin: entry.entryOrigin ?? null,
    // 合并还款批次：客户端切账单月时也要能折叠成一行汇总（与首屏 RSC 同口径）。
    transferGroupId: entry.transferGroupId ?? null,
    dayOrder: entry.dayOrder ?? 0,
    amount: toNumber(
      transferToBillAccount
        // 跨币种转入多币种信用卡按入账金额显示；同币种保持原值：卡侧含券包的口径
        // 由 signedCreditBillAmountFromCardSide 统一加（账单统计 / 明细表共用）。
        ? (useArrivalAmount ? arrivalAmountAbs : Math.abs(toNumber(entry.amount)))
        : entry.amount,
    ),
    currency: useArrivalAmount
      ? (entry.toAccount?.currency ?? entry.currency ?? "CNY")
      : (entry.currency ?? "CNY"),
    runningBalance: null,
    type: entry.type,
    categoryId: entry.categoryId,
    categoryName: entry.categoryName,
    accountId: entry.accountId,
    accountName: entry.accountName,
    accountKind: entry.account?.kind ?? null,
    accountLiabilityDirection: entry.account?.liabilityDirection ?? null,
    accountIsSettlementAccount: isSettlementLiabilityAccount(entry.account),
    counterpartyInstitutionId: entry.counterpartyInstitutionId ?? null,
    counterpartyInstitutionName: entry.counterpartyInstitutionName ?? null,
    toAccountId: entry.toAccountId,
    toAccountName: entry.toAccountName,
    toAccountKind: entry.toAccount?.kind ?? null,
    toAccountCurrency: entry.toAccount?.currency ?? null,
    toAccountLiabilityDirection: entry.toAccount?.liabilityDirection ?? null,
    toAccountIsSettlementAccount: isSettlementLiabilityAccount(entry.toAccount),
    toNote: entry.toNote,
    note: entry.note,
    fundSubtype: entry.fundSubtype,
    fundCode: entry.fundCode,
    fundName: entry.fundName,
    wealthProductId: entry.wealthProductId ?? null,
    source: entry.source,
    insuranceProductId: entry.insuranceProductId ?? null,
    principalAmount: entry.principalAmount != null ? toNumber(entry.principalAmount) : null,
    // 券 / 包抵扣：明细表与账单统计共用 signedCreditBillAmountFromCardSide，
    // 该方法要靠这个字段把券包加进卡侧金额，缺了就会少算。
    voucherAmount: entry.voucherAmount != null ? toNumber(entry.voucherAmount) : null,
    interestAmount: entry.interestAmount != null ? toNumber(entry.interestAmount) : null,
    feeAmount: entry.feeAmount != null ? toNumber(entry.feeAmount) : null,
    depositAnnualRate: entry.depositAnnualRate != null ? toNumber(entry.depositAnnualRate) : null,
    depositInterest: entry.depositInterest != null ? toNumber(entry.depositInterest) : null,
    fundProductType: entry.fundProductType,
    metalTypeId: entry.metalTypeId ?? null,
    metalTypeName: entry.metalTypeName ?? null,
    metalUnitId: entry.metalUnitId ?? null,
    metalUnitName: entry.metalUnitName ?? null,
    metalQuantity: entry.metalQuantity != null ? toNumber(entry.metalQuantity) : null,
    metalUnitPrice: entry.metalUnitPrice != null ? toNumber(entry.metalUnitPrice) : null,
    metalFee: entry.metalFee != null ? toNumber(entry.metalFee) : null,
    fundUnits: entry.fundUnits != null ? toNumber(entry.fundUnits) : null,
    fundNav: entry.fundNav != null ? toNumber(entry.fundNav) : null,
    fundFee: entry.fundFee != null ? toNumber(entry.fundFee) : null,
    fundConfirmDate: toIsoOrNull(entry.fundConfirmDate),
    fundArrivalDate: toIsoOrNull(entry.fundArrivalDate),
    fundArrivalAmount: entry.fundArrivalAmount != null ? toNumber(entry.fundArrivalAmount) : null,
    ...buildEntryBusinessLinkSummary(entry),
    attachments: (entry.Attachment || []).map((attachment) => ({
      id: attachment.id,
      name: attachment.name ?? "",
      mimeType: attachment.mimeType ?? null,
      url: attachment.url ?? `/api/v1/attachments/${encodeURIComponent(attachment.id)}`,
    })),
    entryTags: (entry.EntryTag || []).map((entryTag) => ({
      tagId: entryTag.tagId,
      Tag: entryTag.Tag ? { name: entryTag.Tag.name, color: entryTag.Tag.color ?? "" } : null,
    })),
  };
}

export async function GET(req: Request) {
  const url = new URL(req.url);
  const accountId = (url.searchParams.get("accountId") ?? "").trim();
  const billMonth = (url.searchParams.get("billMonth") ?? "all").trim() || "all";
  const showAllDetails = billMonth === "all";
  // 明细范围币种：空 = 整期全部；"CNY" = 只看人民币流水；其它 = 只看该币种流水
  // （账单月列表行点击的联动口径，与账单结转链的行币种归属同源）。
  const scopeCurrency = (url.searchParams.get("currency") ?? "").trim().toUpperCase();

  if (!accountId) {
    return NextResponse.json({ ok: false, code: "MISSING_ACCOUNT_ID", error: "Missing accountId." }, { status: 400 });
  }
  if (!showAllDetails && !/^\d{4}-\d{2}$/.test(billMonth)) {
    return NextResponse.json({ ok: false, code: "INVALID_BILL_MONTH", error: "billMonth must be YYYY-MM or all." }, { status: 400 });
  }

  try {
    const { householdId } = await getHouseholdScope();
    const account = await prisma.account.findFirst({
      where: { id: accountId, householdId, kind: AccountKind.bank_credit },
      select: {
        id: true,
        householdId: true,
        institutionId: true,
        kind: true,
        creditBillMode: true,
        cardRole: true,
        primaryCardId: true,
        billingDayTxPeriod: true,
        currency: true,
      },
    });
    if (!account) {
      return NextResponse.json({ ok: false, code: "CREDIT_ACCOUNT_NOT_FOUND", error: "Credit account not found." }, { status: 404 });
    }

    const billAccountIds = await getCreditBillAccountIds(prisma, account);
    const billAccountIdSet = new Set(billAccountIds);
    const storageAccountId = billAccountIds[0] ?? account.id;
    // 父壳/默认子户视图的通道要覆盖整张卡族（父壳 + 全部币种子户），跨币种还款行
    // 才能出现在明细里（与账单页 RSC 同口径）。卡族是账单组的扩展而不是替换：
    // 合并账单组里其它卡的明细必须保留（2026-12-22 用户报障）。
    const billFamilyAccountIds = await getCreditBillFamilyAccountIds(prisma, account);
    const billChannelAccountIds = [...new Set([...billAccountIds, ...billFamilyAccountIds])];
    // 行币种归属要用账单币种：多币种卡的父卡解析到默认币种子户账单，币种必须取子户。
    const storageAccount = storageAccountId === account.id
      ? { currency: account.currency }
      : await prisma.account.findUnique({ where: { id: storageAccountId }, select: { currency: true } });
    const billFlowCurrency = normalizeCurrency(storageAccount?.currency ?? account.currency);
    await prisma.$transaction((tx) =>
      reconcileCreditCardBillingDayRulesFromAccounts(tx, {
        householdId,
        accountIds: billAccountIds,
      }),
    );
    const billingDayRules = await prisma.creditCardBillingDay.findMany({
      where: { accountId: storageAccountId },
      select: { effectiveDate: true, billingDay: true, repaymentDay: true, repaymentOffsetDays: true },
      orderBy: [{ effectiveDate: "asc" }],
    });
    const cycle = showAllDetails
      ? null
      : await (async () => {
          // 账单期只从唯一入口读：库里的坏周期（结束日落在邻月）会被丢掉并在下面
          // 按账单日规则重算，否则按它取明细会把邻月的流水当成这一期的。
          const { cycles } = await loadConsistentCreditCycles<{
            statementMonth: string;
            periodStart: Date;
            periodEnd: Date;
            dueDate: Date | null;
            isCurrentCycle: boolean;
          }>(prisma, {
            where: { accountId: storageAccountId, statementMonth: billMonth },
            select: {
              statementMonth: true,
              periodStart: true,
              periodEnd: true,
              dueDate: true,
              isCurrentCycle: true,
            },
            billingDayTxPeriod: account.billingDayTxPeriod,
          });
          const persisted = cycles[0] ?? null;
          if (persisted) {
            return {
              statementMonth: billMonth,
              start: persisted.periodStart,
              end: persisted.periodEnd,
              due: persisted.dueDate,
              isCurrentCycle: persisted.isCurrentCycle,
            };
          }
          const computed = cycleForStatementMonthWithBillingDayRules({
            statementMonth: billMonth,
            billingDayRules,
            now: new Date(),
            billingDayTxPeriod: account.billingDayTxPeriod,
          });
          return computed
            ? {
                statementMonth: billMonth,
                start: computed.start,
                end: computed.end,
                due: computed.due,
                isCurrentCycle: computed.isCurrentCycle,
              }
            : null;
        })();

    if (!showAllDetails && !cycle) {
      return NextResponse.json({ ok: false, code: "BILL_CYCLE_NOT_FOUND", error: "Bill cycle not found." }, { status: 404 });
    }

    // Share the RSC entry channel and hydrate only the selected period's rows.
    // A period is complete even when it contains more than 500 records.
    const channel = await loadCreditBillEntryChannel(householdId, creditBillScopeKey(billChannelAccountIds));
    const cycleQuery = {
      start: cycle?.start ?? null,
      end: cycle ? addDaysUtc(cycle.end, 1) : null,
      sortAccountId: accountId,
      types: CREDIT_BILL_DETAIL_TYPES,
    };
    // 币种范围过滤必须发生在计数与精装之前：行币种归属与账单结转链同源
    // （跨币种转入卡侧按目标子户币种），CNY 视图不收外币折算口径之外的行。
    const familyAccountIdSet = new Set(billFamilyAccountIds);
    const familyCurrencyByAccountId = new Map<string, string>();
    // 账单组自身的账户也要带币种（USD 子户视图里 billFamilyAccountIds 为空，转入
    // 这些子户的跨币种还款行靠它判定为 USD，否则被当成 CNY 外币块）。
    const currencyAccountIds = [...new Set([...billAccountIds, ...billFamilyAccountIds])];
    if (currencyAccountIds.length > 0) {
      for (const row of await prisma.account.findMany({
        where: { id: { in: currencyAccountIds }, householdId },
        select: { id: true, currency: true },
      })) {
        familyCurrencyByAccountId.set(row.id, normalizeCurrency(row.currency));
      }
    }
    const withFamilyToCurrency = (row: { toAccountId?: string | null }) => ({
      ...row,
      toAccountCurrency: row.toAccountId ? familyCurrencyByAccountId.get(row.toAccountId) ?? null : null,
    });
    const currencyFilter = (row: { accountId?: string | null; toAccountId?: string | null; currency?: string | null }) =>
      creditBillFlowRowCurrency(
        withFamilyToCurrency(row),
        billAccountIdSet,
        billFlowCurrency,
        familyAccountIdSet,
      ) === scopeCurrency;
    // 计数与精装都用「先周期、再币种」两段过滤：take 不能按过滤后的数量给——
    // 通道里同期的其它币种行会被 take 截掉，剩下的目标币种行可能一条都不剩。
    const cycleRows = filterCreditBillCycleRows(channel.activeRows, cycleQuery);
    const filteredRows = scopeCurrency ? cycleRows.filter(currencyFilter) : cycleRows;
    const totalCount = filteredRows.length;
    const pickedIds = new Set(filteredRows.map((row) => row.id));
    const hydrated = await channel.loadDetailRows(filteredRows.map((row) => row.id));
    const rows = hydrated
      .filter((row) => pickedIds.has(row.id))
      .sort((a, b) => filteredRows.findIndex((row) => row.id === a.id) - filteredRows.findIndex((row) => row.id === b.id));

    const details = rows.map((row) => mapDetailEntry(row, billAccountIdSet, familyAccountIdSet));

    const exportMode = url.searchParams.get("export") === "1";
    let exportRows: string[][] | null = null;
    if (exportMode) {
      const t = await getServerT();
      const categories = await prisma.category.findMany({
        where: { householdId },
        orderBy: categoryOrderBy(),
      });
      const accounts = await prisma.account.findMany({
        where: { isPlaceholder: { not: true }, householdId },
        include: { Institution: true, Counterparty: true, AccountGroup: true },
      });
      const accountById = new Map(accounts.map((item) => [item.id, item]));
      const billChannelIdSet = new Set(billChannelAccountIds);
      const flowAccountIdOf = (entry: (typeof rows)[number]) => {
        if (entry.accountId && billChannelIdSet.has(entry.accountId)) return entry.accountId;
        if (entry.toAccountId && billChannelIdSet.has(entry.toAccountId)) return entry.toAccountId;
        return entry.accountId ?? entry.toAccountId ?? null;
      };
      const isSettlementAccountId = (id?: string | null) => {
        if (!id) return false;
        const item = accountById.get(id);
        if (!item) return false;
        return item.kind === AccountKind.settlement || (item.kind === AccountKind.loan && !!item.counterpartyId);
      };
      const built = buildDetailExportRows(rows, {
        t,
        categoryExportLabels: buildCategoryExportLabels(t, categories),
        isCreditCardRepayment: (entry) => {
          if (isSettlementAccountId(entry.accountId) || isSettlementAccountId(entry.toAccountId)) return false;
          return isCreditCardRepaymentTransfer({
            type: entry.type,
            accountKind: entry.account?.kind ?? accountById.get(entry.accountId ?? "")?.kind ?? null,
            toAccountKind: entry.toAccount?.kind ?? accountById.get(entry.toAccountId ?? "")?.kind ?? null,
          });
        },
        flowAccountIdOf,
        tableAccountIdOf: flowAccountIdOf,
        flowAmountOf: (entry) => {
          const signed = signedCreditBillAmountFromCardSide(entry, billAccountIdSet, familyAccountIdSet);
          if (signed != null) return signed;
          return effectiveAmountForAccount(entry, flowAccountIdOf(entry));
        },
        dateOf: (entry) => formatDateUtc(getDetailEntryDisplayDate(entry, flowAccountIdOf(entry))),
        accountLabelOf: (accountId) => exportAccountLabel(accountById.get(accountId ?? "")),
      });
      exportRows = [detailExportHeader(t), ...built.map((item) => item.row)];
    }

    return NextResponse.json({
      ok: true,
      data: {
        accountId,
        billMonth,
        showAllDetails,
        totalCount,
        entries: details,
        cycle: cycle
          ? {
              statementMonth: cycle.statementMonth,
              periodStart: formatDateUtc(cycle.start),
              periodEnd: formatDateUtc(cycle.end),
              dueDate: cycle.due ? formatDateUtc(cycle.due) : null,
              periodLabel: `${mdUtcDots(cycle.start)} ~ ${mdUtcDots(cycle.end)}`,
              isCurrentCycle: cycle.isCurrentCycle,
            }
          : null,
        ...(exportRows ? { rows: exportRows, count: Math.max(0, exportRows.length - 1) } : {}),
      },
    });
  } catch (error) {
    console.error("GET /api/v1/bill/details error:", error);
    return NextResponse.json({ ok: false, code: "INTERNAL_ERROR", error: "Internal server error." }, { status: 500 });
  }
}
