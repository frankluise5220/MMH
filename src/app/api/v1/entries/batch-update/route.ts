import { NextRequest, NextResponse } from "next/server";
import { TransactionType } from "@prisma/client";
import { prisma } from "@/lib/db/prisma";
import { evaluateAmountFieldExpression, type AmountFieldReferenceValues } from "@/lib/amount-field-expression";
import { evaluateArithmeticExpression } from "@/lib/arithmetic-expression";
import { evaluateRemarkExpression } from "@/lib/remark-expression";
import { getHouseholdScope } from "@/lib/server/household-scope";
import { recalcFundPositions } from "@/lib/fund/recalcPosition";
import { recalcPreciousMetalPositions } from "@/lib/metal/recalcPosition";
import { recalcAndSaveAccountBalance } from "@/lib/server/account-balance";
import { getFundFeeRateByDate, setFundFeeRateByDate } from "@/lib/fund/feeRate";
import { fundFeeFromRatePercent, fundNetArrivalAmount } from "@/lib/fund/fee-calculation";
import { findFundTransactionForEntryId, syncFundTransactionsFromTxRecords } from "@/lib/fund/transactions";
import { allocateBuyFailedRefunds, calculateConfirmedBuyUnits } from "@/lib/fund/refund-link";
import { getAccountFundUnitsDecimals, roundFundUnits } from "@/lib/fund/unit-precision";
import { prepareEntryUndo, saveEntryUndo } from "@/lib/server/entry-undo";
import { resolveCreditCardRepaymentCategory } from "@/lib/default-categories";
import { CREDIT_CARD_REPAYMENT_CATEGORY_NAME, isCreditCardRepaymentTransfer } from "@/lib/transaction-semantics";
import { invalidateCreditCardCycleCacheForAccountIds } from "@/lib/server/credit-card-cycle-cache";
import { syncIndependentBusinessTransactionFromTxRecord } from "@/lib/server/business-transactions";
import { upsertStatementCategoryRuleFromSavedRecord } from "@/lib/statement/category-rules";
import { attachEntryTags, replaceEntryTags, resolveWritableTagIds } from "@/lib/server/entry-tags";
import { BALANCE_INITIALIZATION_SOURCE, BALANCE_RECONCILE_SOURCE } from "@/lib/balance-reconcile";
import { isLiabilityAccountKind, liabilityFlowSides, type LiabilityFlowSide } from "@/lib/liability";
import { addTradingDaysUtc, preserveTimeOfDayUtc } from "@/lib/date-utils";
import { isIncomeExpensePostingAllowed } from "@/lib/account-kind-utils";
import { planBatchToAccountUpdate } from "@/lib/batch-to-account-plan";
import { normalizeBatchViewSide, planBatchDisplayAmount } from "@/lib/batch-amount-plan";
import {
  batchChangedFieldsAffectCreditBill,
  batchChangedFieldsToEditFields,
  editFieldsAffectBalance,
} from "@/lib/entry-edit-refresh";
import {
  plainEntryClearedFields,
  plainEntryStatementMonth,
  transferEntryStatementMonth,
  transferSourceFor,
  validateTransferAccounts,
} from "@/lib/server/entry-mutation-rules";

/**
 * Batch-updates transaction records.
 *
 * POST {
 *   updates: Array<{
 *     id: string;              // TxRecord.id
 *     date?: string;           // YYYY-MM-DD
 *     postedAt?: string;       // YYYY-MM-DD, pass empty string to clear
 *     type?: "expense" | "income" | "transfer" | "investment";
 *     amount?: string | number;// amount (absolute value), keeps the original record direction
 *     inflow?: string | number;// inflow amount, becomes a positive inflow from the current account view
 *     outflow?: string | number;// outflow amount, becomes a negative outflow from the current account view
 *     account?: string;        // source account Account.id
 *     viewAccount?: string;    // account on the current detail-view side; for credit bills this may be accountId or toAccountId
 *     toAccount?: string;      // 去向/对向账户 Account.id；按该行界面显示的本方账户侧换另一侧
 *     viewAccountSide?: string; // 该行界面「账户」列显示的是哪一侧："account" | "toAccount"
 *     viewAmount?: string | number; // 该行界面金额列显示的带符号金额（展示账户视角）；批量改金额按它定方向
 *     outflowAccount?: string; // 往来明细「流出账户」：按行方向落到 accountId 或 toAccountId
 *     inflowAccount?: string;  // 往来明细「流入账户」：按行方向落到 accountId 或 toAccountId
 *     liabilityAccount?: string;    // 往来明细「往来款账户」：往来款那一侧（按行方向定位，不看字段位置）
 *     counterpartyAccount?: string; // 往来明细「对手账户」：另一端（资金账户 / 对方账户）
 *     categoryId?: string;     // income/expense category Category.id, pass empty string to clear
 *     institution?: string;    // counterparty institution name/short name, pass empty string to clear
 *     tagId?: string;           // readable Tag.id, pass empty string to clear all tags (replace semantics)
 *     appendTagId?: string;     // readable Tag.id to ADD to the entry's existing tags (existing tags are kept, deduped); empty string is ignored
 *     remark?: string;         // note; supports `{备注}+文字` / `{备注}-文字` formulas, pass empty string to clear
 *     fundConfirmDate?: string;// confirm date YYYY-MM-DD or T+N offset, pass empty string to clear
 *     fundArrivalDate?: string;// arrival date YYYY-MM-DD or T+N offset, pass empty string to clear
 *     fundFee?: string | number;// fund fee amount, pass empty string to clear
 *     feeRate?: string | number;// fund fee rate percentage, e.g. 0.15
 *     cashAccountId?: string;  // cash account Account.id (lands on accountId/toAccountId by fundSubtype)
 *     fundAccountId?: string;  // fund account Account.id (lands on accountId/toAccountId by fundSubtype)
 *     accountName?: string;    // legacy call compat: source account name
 *   }>;
 *   contextAccountId?: string; // current detail page account. Used when batch-editing the counterparty to preserve income/expense fund direction.
 *   contextAccountIds?: string[]; // current detail page account scope. Multi-account views such as combined credit card bills use it to tell which side is current.
 * }
 *   Response: { ok: true, updatedCount, changed, notFoundIds? }
 *   If none of the IDs match any record, returns { ok: false, error }
 */
type BatchUpdateItem = {
  id: string;
  date?: string;
  postedAt?: string;
  type?: string;
  amount?: string | number;
  inflow?: string | number;
  outflow?: string | number;
  account?: string;
  viewAccount?: string;
  toAccount?: string;
  viewAccountSide?: string;
  viewAmount?: string | number;
  outflowAccount?: string;
  inflowAccount?: string;
  liabilityAccount?: string;
  counterpartyAccount?: string;
  categoryId?: string;
  institution?: string;
  tagId?: string;
  appendTagId?: string;
  remark?: string;
  fundConfirmDate?: string;
  fundArrivalDate?: string;
  fundFee?: string | number;
  feeRate?: string | number;
  cashAccountId?: string;
  fundAccountId?: string;
  accountName?: string;
};

const validTypes = new Set<string>(Object.values(TransactionType));

function ymd(value: Date) {
  return value.toISOString().slice(0, 10);
}

function parseAmountUpdate(raw: string, baseAmountAbs: number, referenceValues?: AmountFieldReferenceValues) {
  const computed = evaluateAmountFieldExpression(raw, baseAmountAbs, referenceValues);
  return typeof computed === "number" && Number.isFinite(computed) ? Math.abs(computed) : null;
}

function parseTradingDayOffsetUpdate(raw: string) {
  const normalized = raw.replace(/[,，￥¥%％\s]/g, "");
  if (!normalized) return null;
  if (!/^[\d.+\-*/()]+$/.test(normalized)) return null;

  const computed = evaluateArithmeticExpression(normalized);
  if (typeof computed !== "number" || !Number.isFinite(computed)) return null;
  if (computed < 0 || !Number.isInteger(computed)) return null;
  return computed;
}

export async function POST(req: NextRequest) {
  try {
    const ctx = await getHouseholdScope();
    const { hidFilter } = ctx;
    const body = await req.json();
    const updates: BatchUpdateItem[] = body.updates;
    const contextAccountId = String(body.contextAccountId ?? "").trim() || null;
    const contextAccountIdsRaw: unknown[] = Array.isArray(body.contextAccountIds) ? body.contextAccountIds : [];
    const contextAccountIds: string[] = Array.from(new Set(
      contextAccountIdsRaw.map((id) => String(id ?? "").trim()).filter((id) => id.length > 0),
    ));
    const contextAccountIdSet = new Set<string>(contextAccountIds.length > 0 ? contextAccountIds : (contextAccountId ? [contextAccountId] : []));

    if (!Array.isArray(updates) || updates.length === 0) {
      return NextResponse.json({ ok: false, code: "BATCH_EMPTY", error: "没有更新数据" }, { status: 400 });
    }

    const ids = Array.from(new Set(updates.map((u) => String(u.id ?? "").trim()).filter(Boolean)));
    if (ids.length === 0) {
      return NextResponse.json({ ok: false, code: "INVALID_RECORD_IDS", error: "没有有效记录ID" }, { status: 400 });
    }

    const existingRecords = await prisma.txRecord.findMany({
      where: { id: { in: ids }, deletedAt: null, ...hidFilter },
      select: {
        id: true,
        date: true,
        postedAt: true,
        type: true,
        amount: true,
        fundSubtype: true,
        source: true,
        accountId: true,
        accountName: true,
        account: { select: { id: true, name: true, kind: true, currency: true, liabilityDirection: true, investProductType: true, billingDay: true, billingDayTxPeriod: true, tradingCalendar: true, Institution: { select: { type: true } } } },
        toAccountId: true,
        toAccountName: true,
        toAccount: { select: { id: true, name: true, kind: true, currency: true, liabilityDirection: true, investProductType: true, billingDay: true, billingDayTxPeriod: true, tradingCalendar: true, Institution: { select: { type: true } } } },
        categoryId: true,
        categoryName: true,
        note: true,
        principalAmount: true,
        interestAmount: true,
        feeAmount: true,
        realizedProfit: true,
        EntryTag: { select: { tagId: true, Tag: { select: { name: true } } } },
        counterpartyInstitutionName: true,
        paymentChannelName: true,
        fundCode: true,
        fundProductType: true,
        fundUnits: true,
        fundNav: true,
        fundFee: true,
        fundArrivalAmount: true,
        fundSourceEntryId: true,
        fundConfirmDate: true,
        fundArrivalDate: true,
        reconciledAt: true,
      },
    });
    type ExistingRecord = (typeof existingRecords)[number];
    const existingMap = new Map<string, ExistingRecord>(existingRecords.map((record) => [record.id, record]));
    // 「对账」锁定守卫：已对账的记录不可修改（含批量替换），必须先解除对账。
    const reconciledIds = existingRecords.filter((record) => record.reconciledAt != null).map((record) => record.id);
    if (reconciledIds.length > 0) {
      return NextResponse.json(
        {
          ok: false,
          code: "ENTRY_RECONCILED",
          error: `有 ${reconciledIds.length} 条记录已对账锁定，需先解除对账才能修改`,
          reconciledIds,
        },
        { status: 409 },
      );
    }
    let notFoundIds = ids.filter((id) => !existingMap.has(id));
    const existingRecordIds = new Set(existingRecords.map((record) => record.id));
    const updateById = new Map(updates.map((item) => [String(item.id ?? "").trim(), item]));
    // Independent fund rows without a cash leg (for example dividend reinvest) are addressed by
    // FundTransaction.id, so the amount fields must resolve them too or the whole batch 404s.
    const directFundUpdateIds = notFoundIds.filter((id) => {
      const item = updateById.get(id);
      return item?.fundFee !== undefined
        || item?.feeRate !== undefined
        || item?.cashAccountId !== undefined
        || item?.fundAccountId !== undefined
        || item?.amount !== undefined
        || item?.inflow !== undefined
        || item?.outflow !== undefined;
    });
    const directFundTransactions = directFundUpdateIds.length > 0
      ? await prisma.fundTransaction.findMany({
          where: { id: { in: directFundUpdateIds }, deletedAt: null, householdId: ctx.householdId },
          include: {
            Account: { select: { id: true, name: true, kind: true, currency: true, liabilityDirection: true, investProductType: true, billingDay: true, billingDayTxPeriod: true, tradingCalendar: true, Institution: { select: { type: true } } } },
            CashAccount: { select: { id: true, name: true, kind: true, currency: true, liabilityDirection: true, investProductType: true, billingDay: true, billingDayTxPeriod: true, tradingCalendar: true, Institution: { select: { type: true } } } },
          },
        })
      : [];
    for (const row of directFundTransactions) {
      const cashReceiptLike = row.fundSubtype === "redeem" || row.fundSubtype === "switch_out" || row.fundSubtype === "dividend_cash";
      existingMap.set(row.id, {
        id: row.id,
        date: row.applyDate,
        postedAt: null,
        type: TransactionType.investment,
        amount: cashReceiptLike
          ? Number(row.arrivalAmount ?? row.grossAmount ?? 0)
          : -Math.abs(Number(row.grossAmount ?? 0)),
        fundSubtype: row.fundSubtype,
        source: row.source,
        accountId: cashReceiptLike ? row.fundAccountId : (row.cashAccountId ?? row.fundAccountId),
        accountName: cashReceiptLike ? row.Account.name : (row.CashAccount?.name ?? row.Account.name),
        account: cashReceiptLike ? row.Account : (row.CashAccount ?? row.Account),
        toAccountId: cashReceiptLike ? row.cashAccountId : row.fundAccountId,
        toAccountName: cashReceiptLike ? (row.CashAccount?.name ?? null) : row.Account.name,
        toAccount: cashReceiptLike ? row.CashAccount : row.Account,
        categoryId: null,
        categoryName: null,
        note: row.note,
        EntryTag: [],
        counterpartyInstitutionName: null,
        paymentChannelName: null,
        fundCode: row.fundCode,
        fundProductType: row.fundProductType,
        fundUnits: row.units,
        fundNav: row.nav,
        fundFee: row.fee,
        fundArrivalAmount: row.arrivalAmount,
        fundSourceEntryId: null,
        fundConfirmDate: row.confirmDate,
        fundArrivalDate: row.arrivalDate,
      } as unknown as ExistingRecord);
    }
    if (directFundTransactions.length > 0) {
      const directIds = new Set(directFundTransactions.map((row) => row.id));
      notFoundIds = notFoundIds.filter((id) => !directIds.has(id));
    }
    const undo = await prepareEntryUndo(prisma, ctx.householdId, existingRecords.map((record) => record.id));

    // 往来明细的四个账户字段（liabilityAccount / counterpartyAccount / outflowAccount / inflowAccount）
    // 必须一起参与预取：它们指向的账户未必出现在选中行里，漏掉就会被误判成「账户不存在」。
    const accountIds = Array.from(new Set(updates.flatMap((item) => [
      item.account,
      item.viewAccount,
      item.toAccount,
      item.cashAccountId,
      item.fundAccountId,
      item.liabilityAccount,
      item.counterpartyAccount,
      item.outflowAccount,
      item.inflowAccount,
    ].map((id) => String(id ?? "").trim()).filter(Boolean))));
    const accounts = accountIds.length > 0
      ? await prisma.account.findMany({ where: { id: { in: accountIds }, ...hidFilter }, select: { id: true, name: true, kind: true, currency: true, liabilityDirection: true, investProductType: true, billingDay: true, billingDayTxPeriod: true, tradingCalendar: true, Institution: { select: { type: true } } } })
      : [];
    const accountById = new Map(accounts.map((account) => [account.id, account]));
    const existingAccountById = new Map(
      existingRecords.flatMap((record) => [record.account, record.toAccount].filter((account): account is NonNullable<typeof record.account> => !!account).map((account) => [account.id, account] as const)),
    );
    const resolveAccountMeta = (accountId: string | null | undefined) => {
      const id = String(accountId ?? "").trim();
      return id ? accountById.get(id) ?? existingAccountById.get(id) ?? null : null;
    };
    /**
     * 一行流水里「账户」（视图账户）落在哪一端 —— 决定批量编辑的
     * liabilityAccount / counterpartyAccount / outflowAccount / inflowAccount
     * 写到 accountId 还是 toAccountId。
     *
     * 原始记录里视图账户可能在 accountId、也可能在 toAccountId（借入与借出相反），
     * 对手账户就是原始交易的另一端。账户是什么类型与这件事无关：往来款↔资金账户、
     * 往来款↔往来款都按同一条规则处理（2026-11-21 用户裁定）。
     *
     * 判定顺序：① 当前页面上下文（视图账户 / 组合行的子账户）落在哪一端；
     * ② 上下文判不出来时（两端都在/都不在视图账户集合），按账户种类兜底；
     * ③ 仍判不出来就返回 null，由调用方跳过并计数，不猜一端去写。
     */
    const resolveLiabilityFlowSide = (entry: { accountId?: string | null; toAccountId?: string | null }): LiabilityFlowSide | null => {
      const accountId = String(entry.accountId ?? "").trim();
      const toAccountId = String(entry.toAccountId ?? "").trim();
      // ① 视图账户落在哪一端，那一端就是「账户」，另一端就是「对手账户」。
      const accountInContext = !!accountId && contextAccountIdSet.has(accountId);
      const toInContext = !!toAccountId && contextAccountIdSet.has(toAccountId);
      if (accountInContext !== toInContext) return accountInContext ? "account" : "toAccount";
      // ② 上下文判不出来时（两端都是视图账户、或都不在视图里），才按账户种类兜底。
      const liabilityEnds = [
        { side: "account" as const, kind: resolveAccountMeta(accountId)?.kind ?? null },
        { side: "toAccount" as const, kind: resolveAccountMeta(toAccountId)?.kind ?? null },
      ].filter((end) => isLiabilityAccountKind(end.kind));
      if (liabilityEnds.length === 1) return liabilityEnds[0].side;
      // ③ 判不出来就跳过，绝不按字段位置猜。
      return null;
    };
    /**
     * 客户端明确告知的「界面账户列显示哪一侧」（取自 ADT 的 accountColumnTarget）。
     * 账户列显示的可能是 accountId 也可能是 toAccountId，批量改账户 / 对手账户 / 金额
     * 都必须按这一侧定位，不能默认 accountId 或只靠 contextAccountIdSet 猜。
     */
    const resolveExplicitViewSide = (
      entry: { accountId?: string | null; toAccountId?: string | null },
      explicitSide: string | undefined,
    ): "account" | "toAccount" | null => {
      if (explicitSide !== "account" && explicitSide !== "toAccount") return null;
      return normalizeBatchViewSide(explicitSide, entry.accountId, entry.toAccountId);
    };
    /**
     * 往来款的四种方向，以及「金额填负数」时翻到哪一种（2026-11-17 用户裁定）。
     *
     * 本表的资金方向由 `source` 承载：借出/还款是负数方向（钱离开资金账户），
     * 借入/收回是正数方向（钱进资金账户）。用户只需要改「金额」：填正数保持原方向
     * 只改大小，填负数就把这一行整体翻成反方向 —— 两端账户互换、source 换成配对
     * 的模式，金额按新方向的符号写，红绿与「资金流向」随之反过来。
     * 贷款/信用卡等有计划关联的行不翻，避免把还款计划行改成借入。
     */
    const settlementModeFlip: Record<string, string> = {
      lend_out: "collect_in",
      collect_in: "lend_out",
      borrow_in: "repay_out",
      repay_out: "borrow_in",
    };
    const positiveSettlementModes = new Set(["borrow_in", "collect_in"]);
    const settlementModeOf = (source: string | null | undefined) => {
      const value = String(source ?? "");
      if (!value.startsWith("liability_")) return null;
      const mode = value.slice("liability_".length);
      return settlementModeFlip[mode] ? mode : null;
    };
    const categoryIds = Array.from(new Set(updates.map((item) => String(item.categoryId ?? "").trim()).filter(Boolean)));
    const categories = categoryIds.length > 0
      ? await prisma.category.findMany({ where: { id: { in: categoryIds }, ...hidFilter }, select: { id: true, name: true } })
      : [];
    const categoryById = new Map(categories.map((category) => [category.id, category]));
    const tagIds = Array.from(new Set(updates.flatMap((item) => [String(item.tagId ?? ""), String(item.appendTagId ?? "")]).map((value) => value.trim()).filter(Boolean)));
    const writableTagIds = await resolveWritableTagIds(prisma, ctx.householdId, tagIds);
    if (writableTagIds.length !== tagIds.length) {
      const invalidTagId = tagIds.find((id) => !writableTagIds.includes(id));
      return NextResponse.json(
        { ok: false, code: "TAG_NOT_FOUND", error: `Tag not found or not readable: ${invalidTagId ?? ""}` },
        { status: 400 },
      );
    }
    const tags = writableTagIds.length > 0
      ? await prisma.tag.findMany({ where: { id: { in: writableTagIds } }, select: { id: true, name: true } })
      : [];
    const tagById = new Map(tags.map((tag) => [tag.id, tag]));
    const institutionNames = Array.from(new Set(updates.map((item) => String(item.institution ?? "").trim()).filter(Boolean)));
    const institutions = institutionNames.length > 0
      ? await prisma.institution.findMany({
          where: {
            householdId: ctx.householdId,
            OR: [
              { name: { in: institutionNames } },
              { shortName: { in: institutionNames } },
            ],
          },
          select: { id: true, name: true, shortName: true },
        })
      : [];
    const institutionByName = new Map<string, (typeof institutions)[number]>();
    for (const institution of institutions) {
      institutionByName.set(institution.name, institution);
      if (institution.shortName) institutionByName.set(institution.shortName, institution);
    }
    const repaymentCategory = await resolveCreditCardRepaymentCategory(prisma, ctx.householdId);

    let updatedCount = 0;
    // 「流出/流入账户」替换时，该行没有这一侧账户（余额校准）会被跳过，最后回传给前端提示。
    let skippedNoFlowSide = 0;
    // 批量选中行里混入分红/理财等非费用行时跳过这些行，不让一条不支持的行把整批改成失败。
    let skippedFeeUnsupported = 0;
    const changed: Array<{ id: string; date: string; oldValue: string; newValue: string; field: string }> = [];
    const touchedRecordIds = new Set<string>();
    const balanceAccountIds = new Set<string>();
    const amountTouchedIds = new Set<string>();
    const amountUpdateById = new Map<string, number>();
    const directFundAmountUpdatedIds = new Set<string>();
    const fundFeeTouchedIds = new Set<string>();
    const feeRateTouchedIds = new Set<string>();
    const fundPositionRecalcRequests = new Map<string, Set<string>>();
    const addFundPositionRecalcRequest = (accountId: string | null | undefined, fundCode: string | null | undefined) => {
      const acct = String(accountId ?? "").trim();
      const code = String(fundCode ?? "").trim();
      if (!acct || !code) return;
      if (!fundPositionRecalcRequests.has(acct)) fundPositionRecalcRequests.set(acct, new Set());
      fundPositionRecalcRequests.get(acct)!.add(code);
    };

    for (const item of updates) {
      const id = String(item.id ?? "").trim();
      const existing = existingMap.get(id);
      if (!existing) continue;

      const data: Record<string, unknown> = {};
      let feeUpdateApplied = false;
      // tagId = 替换语义（整体覆盖，空串=清空）；appendTagId = 追加语义（保留现有标签再并上新标签）。
      // appendTagId 传空串视为未请求，不触发标签改动。
      const appendTagId = item.appendTagId === undefined ? "" : String(item.appendTagId).trim();
      const tagUpdateRequested = item.tagId !== undefined || (item.appendTagId !== undefined && appendTagId !== "");
      let nextTagIds: string[] | null = null;
      let convertedFromIncomeExpense = false;
      if (existing.accountId) balanceAccountIds.add(existing.accountId);
      if (existing.toAccountId) balanceAccountIds.add(existing.toAccountId);

      if (item.date !== undefined) {
        const dateValue = String(item.date).trim();
        if (!/^\d{4}-\d{2}-\d{2}$/.test(dateValue)) return NextResponse.json({ ok: false, code: "INVALID_DATE", error: "日期格式必须是 YYYY-MM-DD" }, { status: 400 });
        data.date = preserveTimeOfDayUtc(new Date(`${dateValue}T00:00:00.000Z`), existing.date);
        changed.push({ id, date: ymd(existing.date), oldValue: ymd(existing.date), newValue: dateValue, field: "date" });
      }

      if (item.postedAt !== undefined) {
        const postedAtValue = String(item.postedAt).trim();
        if (postedAtValue && !/^\d{4}-\d{2}-\d{2}$/.test(postedAtValue)) return NextResponse.json({ ok: false, code: "INVALID_DATE", error: "入账日期格式必须是 YYYY-MM-DD" }, { status: 400 });
        // 清空入账日期 = 没填入账日期：落库替换成交易日期（若本批同时改了 date，用新日期）。
        const fallbackPostedAt = data.date instanceof Date ? data.date : existing.date;
        data.postedAt = postedAtValue ? new Date(`${postedAtValue}T00:00:00.000Z`) : fallbackPostedAt;
        changed.push({ id, date: ymd(existing.date), oldValue: existing.postedAt ? ymd(existing.postedAt) : "", newValue: postedAtValue || ymd(fallbackPostedAt), field: "postedAt" });
      }

      if (item.type !== undefined) {
        const typeValue = String(item.type).trim();
        if (!validTypes.has(typeValue)) return NextResponse.json({ ok: false, code: "INVALID_TRANSACTION_TYPE", error: `交易类型不正确：${typeValue}` }, { status: 400 });
        data.type = typeValue;
        changed.push({ id, date: ymd(existing.date), oldValue: existing.type, newValue: typeValue, field: "type" });
      }

      if (item.account !== undefined) {
        const accountId = String(item.account).trim();
        const account = accountById.get(accountId);
        if (!account) return NextResponse.json({ ok: false, code: "ACCOUNT_NOT_FOUND", error: `来源账户不存在：${accountId}` }, { status: 400 });
        // 带界面展示侧时，改的是表格「账户」列那一侧（可能落在 toAccountId）。
        const explicitSide = resolveExplicitViewSide(existing, item.viewAccountSide);
        if (explicitSide === "toAccount") {
          const otherAccountId = typeof data.accountId === "string" ? data.accountId : existing.accountId;
          if (String(data.type ?? existing.type) === TransactionType.transfer && otherAccountId && account.id === otherAccountId) {
            return NextResponse.json({ ok: false, code: "SAME_ACCOUNT_NOT_ALLOWED", error: "Account and counter account cannot be the same" }, { status: 400 });
          }
          data.toAccountId = account.id;
          data.toAccountName = account.name;
          balanceAccountIds.add(account.id);
          changed.push({ id, date: ymd(existing.date), oldValue: existing.toAccountName ?? "-", newValue: account.name, field: "account" });
        } else {
          data.accountId = account.id;
          data.accountName = account.name;
          balanceAccountIds.add(account.id);
          changed.push({ id, date: ymd(existing.date), oldValue: existing.accountName ?? "-", newValue: account.name, field: "account" });
        }
      } else if (item.accountName) {
        const accountName = String(item.accountName).trim();
        const account = await prisma.account.findFirst({ where: { name: accountName, ...hidFilter }, select: { id: true, name: true, kind: true, currency: true, liabilityDirection: true, investProductType: true, billingDay: true, billingDayTxPeriod: true, tradingCalendar: true, Institution: { select: { type: true } } } });
        if (account) {
          data.accountId = account.id;
          accountById.set(account.id, account);
        }
        data.accountName = account?.name ?? accountName;
        if (account?.id) balanceAccountIds.add(account.id);
        changed.push({ id, date: ymd(existing.date), oldValue: existing.accountName ?? "-", newValue: account?.name ?? accountName, field: "account" });
      }

      if (item.viewAccount !== undefined) {
        const viewAccountId = String(item.viewAccount).trim();
        const account = accountById.get(viewAccountId);
        if (!account) return NextResponse.json({ ok: false, code: "ACCOUNT_NOT_FOUND", error: `Account not found: ${viewAccountId}` }, { status: 400 });

        // 界面「账户」列显示哪一侧，就写哪一侧（客户端带 viewAccountSide）；
        // 没有显式侧时才退回上下文 / 账单视图的旧启发式。
        const explicitSide = resolveExplicitViewSide(existing, item.viewAccountSide);
        const sourceInScope = !!existing.accountId && contextAccountIdSet.has(existing.accountId);
        const targetInScope = !!existing.toAccountId && contextAccountIdSet.has(existing.toAccountId);
        const updateTargetSide = explicitSide
          ? explicitSide === "toAccount"
          : targetInScope && (!sourceInScope || existing.toAccountId === contextAccountId);
        const finalTypeForViewAccount = String(data.type ?? existing.type);

        if (updateTargetSide) {
          const otherAccountId = typeof data.accountId === "string" ? data.accountId : existing.accountId;
          if (finalTypeForViewAccount === TransactionType.transfer && otherAccountId && account.id === otherAccountId) {
            return NextResponse.json({ ok: false, code: "SAME_ACCOUNT_NOT_ALLOWED", error: "Account and counter account cannot be the same" }, { status: 400 });
          }
          data.toAccountId = account.id;
          data.toAccountName = account.name;
          changed.push({ id, date: ymd(existing.date), oldValue: existing.toAccountName ?? "-", newValue: account.name, field: "account" });
        } else {
          const otherAccountId = typeof data.toAccountId === "string" ? data.toAccountId : existing.toAccountId;
          if (finalTypeForViewAccount === TransactionType.transfer && otherAccountId && account.id === otherAccountId) {
            return NextResponse.json({ ok: false, code: "SAME_ACCOUNT_NOT_ALLOWED", error: "Account and counter account cannot be the same" }, { status: 400 });
          }
          data.accountId = account.id;
          data.accountName = account.name;
          changed.push({ id, date: ymd(existing.date), oldValue: existing.accountName ?? "-", newValue: account.name, field: "account" });
        }
        balanceAccountIds.add(account.id);
      }

      if (item.toAccount !== undefined) {
        const toAccountId = String(item.toAccount).trim();
        const account = accountById.get(toAccountId);
        if (!account) return NextResponse.json({ ok: false, code: "ACCOUNT_NOT_FOUND", error: `去向账户不存在：${toAccountId}` }, { status: 400 });
        const effectiveAccountId = typeof data.accountId === "string" ? data.accountId : existing.accountId;
        const effectiveToAccountId = typeof data.toAccountId === "string" ? data.toAccountId : existing.toAccountId;
        const plan = planBatchToAccountUpdate({
          existing: {
            accountId: effectiveAccountId,
            toAccountId: effectiveToAccountId,
            type: String(data.type ?? existing.type),
            amount: Number(existing.amount),
          },
          counterpartyId: account.id,
          requestedType: item.type !== undefined ? String(item.type) : null,
          explicitViewSide: item.viewAccountSide,
          contextAccountIds: contextAccountIdSet,
          hasAccountUpdate: item.account !== undefined,
        });
        if (!plan.ok) {
          return NextResponse.json({ ok: false, code: plan.code, error: plan.error }, { status: 400 });
        }
        const ownName = plan.ownAccountId
          ? resolveAccountMeta(plan.ownAccountId)?.name
            ?? (plan.ownSide === "toAccount" ? existing.toAccountName : existing.accountName)
          : null;
        if (plan.ownAccountId && plan.ownFinalSide === "account") {
          data.accountId = plan.ownAccountId;
          data.accountName = ownName;
          data.toAccountId = account.id;
          data.toAccountName = account.name;
        } else if (plan.ownAccountId) {
          data.toAccountId = plan.ownAccountId;
          data.toAccountName = ownName;
          data.accountId = account.id;
          data.accountName = account.name;
        } else if (plan.counterpartySide === "account") {
          data.accountId = account.id;
          data.accountName = account.name;
        } else {
          data.toAccountId = account.id;
          data.toAccountName = account.name;
        }
        if (plan.nextType !== String(data.type ?? existing.type)) data.type = plan.nextType;
        if (plan.amount != null) data.amount = plan.amount;
        convertedFromIncomeExpense = plan.convertedFromIncomeExpense;
        if (plan.ownAccountId) balanceAccountIds.add(plan.ownAccountId);
        balanceAccountIds.add(account.id);
        const previousName = plan.previousCounterpartySide === "toAccount"
          ? existing.toAccountName
          : existing.accountName;
        changed.push({ id, date: ymd(existing.date), oldValue: previousName ?? "-", newValue: account.name, field: "toAccount" });
      }

      // 往来明细的账户字段（2026-11-17 用户口径，与表头「往来款账户 / 对手账户」同名）：
      //   liabilityAccount    → 往来款那一侧的账户（借入时在 toAccountId、借出时在 accountId）
      //   counterpartyAccount → 另一端（资金账户 / 对方账户）
      //   outflowAccount / inflowAccount → 保留旧的「资金流向侧」写法，语义相同。
      // 每一行都按自己的实际方向定位，绝不默认哪一端在 toAccountId；
      // 该行没有这一侧（余额校准这类）就跳过，不凭空为它补出另一端账户。
      for (const field of ["liabilityAccount", "counterpartyAccount", "outflowAccount", "inflowAccount"] as const) {
        if (item[field] === undefined) continue;
        const accountId = String(item[field]).trim();
        const account = accountById.get(accountId);
        if (!account) return NextResponse.json({ ok: false, code: "ACCOUNT_NOT_FOUND", error: `账户不存在：${accountId}` }, { status: 400 });
        // 余额校准 / 期初余额行在明细里没有两端账户，不能凭空给它写一端。
        if (existing.source === BALANCE_RECONCILE_SOURCE || existing.source === BALANCE_INITIALIZATION_SOURCE) {
          skippedNoFlowSide += 1;
          continue;
        }
        const liabilitySide = resolveLiabilityFlowSide(existing);
        if (!liabilitySide) {
          skippedNoFlowSide += 1;
          continue;
        }
        const sides = liabilityFlowSides(existing, contextAccountIdSet, liabilitySide);
        const cashSide: LiabilityFlowSide = liabilitySide === "account" ? "toAccount" : "account";
        const side: LiabilityFlowSide | null = field === "liabilityAccount"
          ? liabilitySide
          : field === "counterpartyAccount"
            ? cashSide
            : field === "outflowAccount"
              ? sides.outflow
              : sides.inflow;
        if (!side) {
          skippedNoFlowSide += 1;
          continue;
        }
        const otherAccountId = String(
          (side === "account" ? data.toAccountId : data.accountId)
          ?? (side === "account" ? existing.toAccountId : existing.accountId)
          ?? "",
        );
        if (String(data.type ?? existing.type) === TransactionType.transfer && otherAccountId && account.id === otherAccountId) {
          return NextResponse.json({ ok: false, code: "SAME_ACCOUNT_NOT_ALLOWED", error: "流出账户与流入账户不能相同" }, { status: 400 });
        }
        if (side === "account") {
          data.accountId = account.id;
          data.accountName = account.name;
        } else {
          data.toAccountId = account.id;
          data.toAccountName = account.name;
        }
        balanceAccountIds.add(account.id);
        changed.push({
          id,
          date: ymd(existing.date),
          oldValue: String((side === "account" ? existing.accountName : existing.toAccountName) ?? "-"),
          newValue: account.name,
          field,
        });
      }

      if (item.categoryId !== undefined) {
        const categoryId = String(item.categoryId).trim();
        if (!categoryId) {
          data.categoryId = null;
          data.categoryName = null;
          changed.push({ id, date: ymd(existing.date), oldValue: existing.categoryName ?? "-", newValue: "", field: "categoryId" });
        } else {
          const category = categoryById.get(categoryId);
          if (!category) return NextResponse.json({ ok: false, code: "CATEGORY_NOT_FOUND", error: `分类不存在：${categoryId}` }, { status: 400 });
          data.categoryId = category.id;
          data.categoryName = category.name;
          changed.push({ id, date: ymd(existing.date), oldValue: existing.categoryName ?? "-", newValue: category.name, field: "categoryId" });
        }
      }

      if (item.institution !== undefined) {
        const institutionName = String(item.institution).trim();
        const institution = institutionName ? institutionByName.get(institutionName) ?? null : null;
        data.counterpartyInstitutionId = institution?.id ?? null;
        data.counterpartyInstitutionName = institution?.name ?? (institutionName || null);
        changed.push({
          id,
          date: ymd(existing.date),
          oldValue: existing.counterpartyInstitutionName ?? "",
          newValue: institution?.name ?? institutionName,
          field: "institution",
        });
      }

      if (tagUpdateRequested) {
        const replaceTagRaw = item.tagId === undefined ? null : String(item.tagId ?? "").trim();
        if (replaceTagRaw !== null) {
          // 替换语义：整体覆盖，空串 = 清空全部标签。
          nextTagIds = replaceTagRaw ? [replaceTagRaw] : [];
        } else {
          // 追加语义：保留现有标签，并上去重后的新标签。
          nextTagIds = Array.from(new Set([
            ...existing.EntryTag.map((entryTag) => entryTag.tagId),
            appendTagId,
          ]));
        }
        const oldValue = existing.EntryTag
          .map((entryTag) => entryTag.Tag.name.trim())
          .filter(Boolean)
          .join("、");
        const newValue = nextTagIds
          .map((tagId) => tagById.get(tagId)?.name ?? "")
          .filter(Boolean)
          .join("、");
        changed.push({
          id,
          date: ymd(existing.date),
          oldValue,
          newValue,
          field: "tagId",
        });
      }

      if (item.remark !== undefined) {
        // 备注支持 `{备注}+文字` / `{备注}-文字` 公式：按该行现有备注逐行求值，
        // 不含 `{备注}` 时仍是整体覆盖（空串 = 清空）。
        const remark = evaluateRemarkExpression(String(item.remark), existing.note);
        data.note = remark || null;
        changed.push({ id, date: ymd(existing.date), oldValue: existing.note ?? "", newValue: remark, field: "remark" });
      }


      if (item.cashAccountId !== undefined || item.fundAccountId !== undefined) {
        const isRedeemLike = existing.fundSubtype === "redeem" || existing.fundSubtype === "dividend_cash" || existing.fundSubtype === "switch_out";
        const isCashOnToSide = isRedeemLike || (existing.fundSubtype === "buy_failed" && existing.source === "regular_invest_refund");

        const cashAccountId = item.cashAccountId !== undefined ? String(item.cashAccountId).trim() : "";
        const fundAccountId = item.fundAccountId !== undefined ? String(item.fundAccountId).trim() : "";

        if (cashAccountId) {
          const cashAcc = accountById.get(cashAccountId);
          if (!cashAcc) return NextResponse.json({ ok: false, code: "ACCOUNT_NOT_FOUND", error: `资金账户不存在：${cashAccountId}` }, { status: 400 });
          if (isCashOnToSide) {
            data.toAccountId = cashAcc.id;
            data.toAccountName = cashAcc.name;
            balanceAccountIds.add(cashAcc.id);
            changed.push({ id, date: ymd(existing.date), oldValue: existing.toAccountName ?? "-", newValue: cashAcc.name, field: "cashAccount" });
          } else {
            data.accountId = cashAcc.id;
            data.accountName = cashAcc.name;
            balanceAccountIds.add(cashAcc.id);
            changed.push({ id, date: ymd(existing.date), oldValue: existing.accountName ?? "-", newValue: cashAcc.name, field: "cashAccount" });
          }
        }

        if (fundAccountId) {
          const fundAcc = accountById.get(fundAccountId);
          if (!fundAcc) return NextResponse.json({ ok: false, code: "ACCOUNT_NOT_FOUND", error: `基金账户不存在：${fundAccountId}` }, { status: 400 });
          if (isCashOnToSide) {
            data.accountId = fundAcc.id;
            data.accountName = fundAcc.name;
            balanceAccountIds.add(fundAcc.id);
            changed.push({ id, date: ymd(existing.date), oldValue: existing.accountName ?? "-", newValue: fundAcc.name, field: "fundAccount" });
          } else {
            data.toAccountId = fundAcc.id;
            data.toAccountName = fundAcc.name;
            balanceAccountIds.add(fundAcc.id);
            changed.push({ id, date: ymd(existing.date), oldValue: existing.toAccountName ?? "-", newValue: fundAcc.name, field: "fundAccount" });
          }
        }
      }

      const amountField = item.inflow !== undefined
        ? "inflow"
        : item.outflow !== undefined
          ? "outflow"
          : item.amount !== undefined
            ? "amount"
            : null;
      if (amountField) {
        const rawValue = amountField === "inflow"
          ? item.inflow
          : amountField === "outflow"
            ? item.outflow
            : item.amount;
        const raw = typeof rawValue === "number" ? String(rawValue) : String(rawValue ?? "");
        const v = raw.trim();
        const oldN = Number(existing.amount);
        const contextIsSource = !!existing.accountId && contextAccountIdSet.has(existing.accountId);
        const contextIsTarget = !!existing.toAccountId && contextAccountIdSet.has(existing.toAccountId);
        // 界面展示口径（2026-12-19 用户裁定）：表格的账户列可能是 accountId 也可能是 toAccountId，
        // 金额列是展示账户视角的带符号金额（不一定等于存储符号）。客户端带 viewAccountSide /
        // viewAmount 时一律按展示口径定方向；没有展示信息的历史调用方退回旧启发式。
        const explicitViewSide = resolveExplicitViewSide(existing, item.viewAccountSide);
        const rawViewAmount = item.viewAmount;
        const parsedViewAmount = typeof rawViewAmount === "number"
          ? rawViewAmount
          : typeof rawViewAmount === "string" && rawViewAmount.trim() !== ""
            ? Number(rawViewAmount)
            : NaN;
        const hasViewAmount = Number.isFinite(parsedViewAmount);
        const displayAware = explicitViewSide !== null || hasViewAmount;
        const displaySide = explicitViewSide
          ?? (contextIsTarget && !contextIsSource ? "toAccount" : (!existing.accountId && existing.toAccountId ? "toAccount" : "account"));
        const effectiveOldN = hasViewAmount
          ? parsedViewAmount
          : explicitViewSide
            ? (displaySide === "toAccount" ? Math.abs(oldN) : oldN)
            : (contextIsTarget ? Math.abs(oldN) : oldN);
        const baseAmount = amountField === "inflow"
          ? Math.max(effectiveOldN, 0)
          : amountField === "outflow"
            ? Math.max(-effectiveOldN, 0)
            : Math.abs(oldN);
        const inflowAmount = Math.max(effectiveOldN, 0);
        const outflowAmount = Math.max(-effectiveOldN, 0);
        // 引用名来自明细行的数字事实（2026-12-14 内置公式口径）：除 {流入}/{流出} 外，
        // {金额}、{手续费}、{份额}、{净值}、{到账金额} 也按该行现值参与计算；
        // 该行没有这个字段（null）时引用它会整批报错，用户能立刻发现。
        const referenceValues = {
          inflow: inflowAmount,
          outflow: outflowAmount,
          金额: Math.abs(effectiveOldN),
          手续费: existing.fundFee == null ? null : Math.abs(Number(existing.fundFee)),
          份额: existing.fundUnits == null ? null : Math.abs(Number(existing.fundUnits)),
          净值: existing.fundNav == null ? null : Math.abs(Number(existing.fundNav)),
          到账金额: existing.fundArrivalAmount == null ? null : Math.abs(Number(existing.fundArrivalAmount)),
        };
        // 「-50」是带符号的目标金额（负号＝这一笔反向），不能当成「原值 - 50」的算式——
        // 否则原值 50 时 `-50` 会算成 0，原值 100 时又变成 50，方向看起来时灵时不灵。
        // 纯数字（含前导负号）一律按目标金额读，符号就是最终符号；余下以运算符开头的写法
        // （*2、+10、-(30+5)、{流入}*0.5）仍然是相对算式，基于该行现值计算。
        // 流入 / 流出 同理（2026-12-25 用户裁定）：界面显示的是正数，填正数就是该方向的正数，
        // 只有用户自己加负号才反向（选「流入」填 -50＝改成流出 50）。
        const signedLiteral = /^[+-]?\d+(?:\.\d+)?$/.test(v)
          ? Number(v)
          : null;
        const absNew = signedLiteral != null
          ? Math.abs(signedLiteral)
          : parseAmountUpdate(v, baseAmount, referenceValues);
        if (absNew == null) return NextResponse.json({ ok: false, code: "INVALID_AMOUNT", error: "Invalid amount expression" }, { status: 400 });
        const finalTypeForAmount = String(data.type ?? existing.type);
        const displayPlan = displayAware
          ? planBatchDisplayAmount({
              existing: {
                accountId: existing.accountId,
                toAccountId: existing.toAccountId,
                type: existing.type,
                amount: oldN,
              },
              finalType: finalTypeForAmount,
              viewSide: displaySide,
              displayAmount: hasViewAmount ? parsedViewAmount : null,
              signedLiteral,
              absNew,
            })
          : null;
        // 展示方向与存储侧相反时交换两端账户（账户名一起换），保持展示账户仍是原来的那个账户。
        const swapEntrySides = () => {
          const effAccountId = typeof data.accountId === "string" ? data.accountId : existing.accountId;
          const effAccountName = typeof data.accountName === "string" ? data.accountName : existing.accountName ?? null;
          const effToAccountId = typeof data.toAccountId === "string" ? data.toAccountId : existing.toAccountId;
          const effToAccountName = typeof data.toAccountName === "string" ? data.toAccountName : existing.toAccountName ?? null;
          data.accountId = effToAccountId;
          data.accountName = effToAccountName;
          data.toAccountId = effAccountId;
          data.toAccountName = effAccountName;
          if (effAccountId) balanceAccountIds.add(effAccountId);
          if (effToAccountId) balanceAccountIds.add(effToAccountId);
        };
        if (amountField === "amount") {
          // 往来款行（在往来账户上的 transfer）：金额的符号就是资金方向。
          // 填负数＝把这一行整体翻成反方向（两端互换 + source 换配对模式），
          // 填正数＝保持原方向只改大小（2026-11-17 用户裁定）。
          const settlementMode = settlementModeOf(existing.source);
          const isSettlementRow = finalTypeForAmount === TransactionType.transfer
            && settlementMode != null
            && (existing.account?.kind === "settlement" || existing.toAccount?.kind === "settlement");
          const signedInput = signedLiteral ?? evaluateAmountFieldExpression(v, baseAmount, referenceValues);
          const shouldFlipSettlement = displayPlan
            ? displayPlan.desiredDisplaySign !== displayPlan.currentDisplaySign
            : (signedInput ?? 0) < 0;
          // 同一次批量里可能也改了账户，此时以已写入的值作为两端起点，避免把用户刚选的账户覆盖回去。
          const sourceAccountId = typeof data.accountId === "string" ? data.accountId : existing.accountId;
          const targetAccountId = typeof data.toAccountId === "string" ? data.toAccountId : existing.toAccountId;
          if (isSettlementRow && settlementMode && shouldFlipSettlement && sourceAccountId && targetAccountId) {
            const nextMode = settlementModeFlip[settlementMode];
            const nextAccountName = typeof data.accountName === "string" ? data.accountName : existing.accountName ?? null;
            const nextToAccountName = typeof data.toAccountName === "string" ? data.toAccountName : existing.toAccountName ?? null;
            data.accountId = targetAccountId;
            data.accountName = nextToAccountName;
            data.toAccountId = sourceAccountId;
            data.toAccountName = nextAccountName;
            data.source = `liability_${nextMode}`;
            data.amount = positiveSettlementModes.has(nextMode) ? absNew : -absNew;
            balanceAccountIds.add(sourceAccountId);
            balanceAccountIds.add(targetAccountId);
          } else if (isSettlementRow && settlementMode) {
            // 方向不变，符号必须跟随该行的方向（收回/借入是正数），否则余额会跟着符号翻。
            data.amount = positiveSettlementModes.has(settlementMode) ? absNew : -absNew;
          } else if (displayPlan) {
            // 按表格展示口径落库：正数保持展示方向只改大小，负数反向；展示侧在 toAccountId
            // 或需要反向时由 plan 决定是否交换两端账户。
            if (displayPlan.swapSides) swapEntrySides();
            data.amount = displayPlan.amount;
          } else if (finalTypeForAmount === TransactionType.transfer) {
            // 转账没有收支大类可翻：金额恒为转出额，两端账户不动。
            data.amount = -absNew;
          } else {
            // 收支行只改金额、不改大类（支出还是支出、收入还是收入）：输入符号决定钱往哪边走——
            // 支出填 -50 就是这一笔流入本账户 50、填 50 是正常流出；收入反过来
            // （2026-11-24 用户裁定）。注意入库符号与记账口径相反：支出流出存负数、
            // 收入流入存正数，所以这里必须按 type 换算，不能直接写 signedLiteral。
            // 写相对算式（*1.05、+{流入}*0.5）时没有符号可依，沿用该行当前方向，
            // 这样退款行按比例调整不会被悄悄翻回来。
            const storedNegative = signedLiteral != null
              ? (finalTypeForAmount === TransactionType.expense ? signedLiteral > 0 : signedLiteral < 0)
              : oldN < 0;
            data.amount = storedNegative ? -absNew : absNew;
          }
        } else if (finalTypeForAmount === TransactionType.transfer) {
          const wantsInflow = amountField === "inflow"
            ? !(signedLiteral != null && signedLiteral < 0)
            : (signedLiteral != null && signedLiteral < 0);
          // 转账存储口径恒为「accountId 付、toAccountId 收、amount = -M」；界面站在展示账户
          // （displaySide）看方向：展示侧是 accountId 时这一行是流出，是 toAccountId 时是流入。
          // 用户要求的方向与当前展示方向相反时交换两端账户，落库后展示账户不变、方向按用户所选
          // （2026-12-25 修复：以前只在上下文恰好只含付款方时才交换，向导示例表没传上下文、
          // 全部交易视图两端都在上下文里时都不交换，落库金额与原值相同，表格看起来没变化）。
          const currentlyInflow = displaySide === "toAccount";
          const effAccountId = typeof data.accountId === "string" ? data.accountId : existing.accountId;
          const effToAccountId = typeof data.toAccountId === "string" ? data.toAccountId : existing.toAccountId;
          if (wantsInflow !== currentlyInflow && effAccountId && effToAccountId) {
            swapEntrySides();
            // 往来款行翻转方向时 source 跟着翻到配对模式（与「金额」填负数翻转同一口径），
            // 否则余额/往来报表仍按旧方向解读这一行。
            const settlementMode = settlementModeOf(existing.source);
            if (settlementMode) data.source = `liability_${settlementModeFlip[settlementMode]}`;
          }
          data.amount = -absNew;
        } else {
          const wantsInflow = amountField === "inflow"
            ? !(signedLiteral != null && signedLiteral < 0)
            : (signedLiteral != null && signedLiteral < 0);
          if (finalTypeForAmount === TransactionType.income || finalTypeForAmount === TransactionType.expense) {
            data.type = wantsInflow ? TransactionType.income : TransactionType.expense;
          }
          data.amount = wantsInflow ? absNew : -absNew;
        }
        // 变更记录写实际落库的带符号金额：填 -50 时旧值/新值都是负数，用户核对时不会
        // 看到「100 → 50」却查出一条 -50 的行。
        const writtenAmount = typeof data.amount === "number" ? data.amount : absNew;
        changed.push({
          id,
          date: ymd(existing.date),
          oldValue: String(amountField === "amount" ? oldN : baseAmount),
          newValue: String(writtenAmount),
          field: amountField,
        });
        amountTouchedIds.add(id);
        amountUpdateById.set(id, absNew);
      }

      if ((data.type ?? existing.type) === TransactionType.investment) {
        const finalAccountId = typeof data.accountId === "string" ? data.accountId : existing.accountId;
        const finalToAccountId = typeof data.toAccountId === "string" ? data.toAccountId : existing.toAccountId;
        const finalAccount = resolveAccountMeta(finalAccountId);
        const finalToAccount = resolveAccountMeta(finalToAccountId);
        const investmentAccount = finalToAccount?.kind === "investment"
          ? finalToAccount
          : finalAccount?.kind === "investment"
            ? finalAccount
            : null;
        if (investmentAccount) {
          data.fundProductType = investmentAccount.investProductType ?? existing.toAccount?.investProductType ?? existing.account?.investProductType ?? "fund";
          data.fundSubtype = existing.fundSubtype ?? (finalToAccount?.id === investmentAccount.id ? "buy" : "redeem");
          data.categoryId = null;
          data.categoryName = null;
        }
      }

      const finalType = String(data.type ?? existing.type);
      const finalAccountId = typeof data.accountId === "string" ? data.accountId : existing.accountId;
      const finalToAccountId = typeof data.toAccountId === "string" ? data.toAccountId : existing.toAccountId;
      const finalAccount = resolveAccountMeta(finalAccountId);
      const finalToAccount = resolveAccountMeta(finalToAccountId);
      const postingAccountChanged = item.account !== undefined
        || item.viewAccount !== undefined
        || item.liabilityAccount !== undefined
        || item.counterpartyAccount !== undefined
        || item.outflowAccount !== undefined
        || item.inflowAccount !== undefined
        || Boolean(item.accountName);
      const typeChangedToIncomeExpense = item.type !== undefined && (finalType === TransactionType.expense || finalType === TransactionType.income);
      const incomeExpenseCategoryName = typeof data.categoryName === "string" ? data.categoryName : existing.categoryName;
      if (
        (finalType === TransactionType.expense || finalType === TransactionType.income)
        && (postingAccountChanged || typeChangedToIncomeExpense)
        && finalAccount
        && !isIncomeExpensePostingAllowed(
          finalAccount,
          incomeExpenseCategoryName,
          finalType === TransactionType.income ? "income" : "expense",
        )
      ) {
        return NextResponse.json({
          ok: false,
          code: "ACCOUNT_TYPE_NOT_ALLOWED",
          error: "贷款、定期存款、基金/股票持仓和理财账户不能用于普通收支记账",
        }, { status: 400 });
      }
      // 创建 / 编辑 / 批量三入口共用同一套账单月与转账校验（entry-mutation-rules）。
      const finalDate = data.date instanceof Date ? data.date : existing.date;
      const finalPostedAt = Object.prototype.hasOwnProperty.call(data, "postedAt")
        ? (data.postedAt as Date | null)
        : existing.postedAt;
      const typeChanged = item.type !== undefined && finalType !== existing.type;
      const accountsChanged = finalAccountId !== existing.accountId || finalToAccountId !== existing.toAccountId;
      if (finalType === TransactionType.expense || finalType === TransactionType.income) {
        data.statementMonth = plainEntryStatementMonth(finalAccount, finalType, finalDate, finalPostedAt);
        if (typeChanged) {
          Object.assign(data, plainEntryClearedFields());
          data.toAccountId = null;
          data.toAccountName = null;
          if (finalType === TransactionType.expense) data.depositSourceEntryId = null;
          if (item.categoryId === undefined) {
            data.categoryId = null;
            data.categoryName = null;
          }
        }
      }
      if (finalType === TransactionType.transfer && finalAccount && finalToAccount) {
        data.statementMonth = transferEntryStatementMonth(finalDate, finalAccount, finalToAccount);
        // 只改备注 / 分类 / 标签 / 金额 / 日期时两端账户没变、类型没变，校验结果不可能变；
        // 以前对每一行都重跑校验，历史遗留的跨币种转账或特殊账户组合会因此连改备注都被 400 拒绝。
        if (typeChanged || accountsChanged) {
          const transferValidation = validateTransferAccounts({
            fromAcc: finalAccount,
            toAcc: finalToAccount,
            existing: {
              accountId: existing.accountId,
              toAccountId: existing.toAccountId,
              source: existing.source,
              note: existing.note,
              principalAmount: existing.principalAmount,
              interestAmount: existing.interestAmount,
              feeAmount: existing.feeAmount,
              realizedProfit: existing.realizedProfit,
            },
            transferAccountsUnchanged: !accountsChanged,
          });
          if (!transferValidation.ok) {
            return NextResponse.json({
              ok: false,
              code: "TRANSFER_ACCOUNTS_NOT_ALLOWED",
              error: transferValidation.error,
            }, { status: 400 });
          }
          if (typeChanged) {
            Object.assign(data, plainEntryClearedFields());
            data.depositSourceEntryId = null;
            if (item.categoryId === undefined) {
              data.categoryId = null;
              data.categoryName = null;
            }
            data.source = transferSourceFor({
              liabilityMode: transferValidation.liabilityMode,
              canPreserveUnchangedSource: transferValidation.canPreserveUnchangedSource,
              existingSource: existing.source,
            });
            if (transferValidation.liabilityMode) {
              const principalAbs = Math.abs(Number(typeof data.amount === "number" ? data.amount : existing.amount));
              data.principalAmount = principalAbs;
              data.interestAmount = 0;
              data.feeAmount = 0;
              data.amount = transferValidation.liabilityMode === "collect_in" || transferValidation.liabilityMode === "borrow_in"
                ? principalAbs
                : -principalAbs;
            }
          }
        }
      }
      const needsFundSync = item.fundConfirmDate !== undefined
        || item.fundArrivalDate !== undefined
        || item.fundFee !== undefined
        || item.feeRate !== undefined
        || item.cashAccountId !== undefined
        || item.fundAccountId !== undefined
        // Amount edits must reach fund_transactions as well: the TxRecord under a fund entry id
        // is only the cash leg, so updating its amount alone leaves grossAmount/arrivalAmount,
        // units and the fund position untouched (and rows without a cash leg are not in
        // TxRecord at all, which used to make the whole batch fail with RECORDS_NOT_FOUND).
        || (amountField !== null
          && (String(data.type ?? existing.type) === TransactionType.investment || !existingRecordIds.has(id)));
      const linkedFundTransaction = needsFundSync
        ? await findFundTransactionForEntryId(prisma, { id, householdId: ctx.householdId, syncLegacy: false }).catch(() => null)
        : null;
      const currentFundCode = String(linkedFundTransaction?.fundCode ?? existing.fundCode ?? "").trim();
      const currentProductType = String(linkedFundTransaction?.fundProductType ?? existing.fundProductType ?? "");
      const currentSubtype = String(linkedFundTransaction?.fundSubtype ?? existing.fundSubtype ?? "");
      const dateCashReceiptLike = currentSubtype === "redeem" || currentSubtype === "switch_out" || currentSubtype === "dividend_cash";
      const fundAccountIdForDateRule = linkedFundTransaction?.fundAccountId ?? (dateCashReceiptLike ? finalAccountId : finalToAccountId);
      const fundTradingCalendar = resolveAccountMeta(fundAccountIdForDateRule)?.tradingCalendar ?? "cn_fund";
      // Fund business rows keep confirmDate / arrivalDate in fund_transactions: the TxRecord under
      // this id is the cash leg and carries no fund columns, so writing only the TxRecord left both
      // the fund views (they read fund_transactions.confirmDate) and the position recalculation
      // untouched even though the request reported success.
      const linkedFundDateUpdates: { confirmDate?: Date | null; arrivalDate?: Date | null } = {};
      if (item.fundConfirmDate !== undefined) {
        let value = String(item.fundConfirmDate).trim();
        if (value) {
          if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
            data.fundConfirmDate = new Date(`${value}T00:00:00.000Z`);
          } else {
            const offset = parseTradingDayOffsetUpdate(value);
            if (offset == null) return NextResponse.json({ ok: false, code: "INVALID_DATE", error: "Fund confirm date must be YYYY-MM-DD or a non-negative T+N offset" }, { status: 400 });
            const nextYmd = addTradingDaysUtc(ymd(data.date instanceof Date ? data.date : existing.date), offset, fundTradingCalendar);
            data.fundConfirmDate = new Date(`${nextYmd}T00:00:00.000Z`);
            value = nextYmd;
          }
        } else {
          data.fundConfirmDate = null;
        }
        linkedFundDateUpdates.confirmDate = data.fundConfirmDate as Date | null;
        const previousConfirmDate = linkedFundTransaction?.confirmDate ?? existing.fundConfirmDate;
        changed.push({ id, date: ymd(existing.date), oldValue: previousConfirmDate ? ymd(previousConfirmDate) : "", newValue: value, field: "fundConfirmDate" });
      }

      if (item.fundArrivalDate !== undefined) {
        let value = String(item.fundArrivalDate).trim();
        if (value) {
          if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
            data.fundArrivalDate = new Date(`${value}T00:00:00.000Z`);
          } else {
            const offset = parseTradingDayOffsetUpdate(value);
            if (offset == null) return NextResponse.json({ ok: false, code: "INVALID_DATE", error: "Fund arrival date must be YYYY-MM-DD or a non-negative T+N offset" }, { status: 400 });
            const nextYmd = addTradingDaysUtc(ymd(data.date instanceof Date ? data.date : existing.date), offset, fundTradingCalendar);
            data.fundArrivalDate = new Date(`${nextYmd}T00:00:00.000Z`);
            value = nextYmd;
          }
        } else {
          data.fundArrivalDate = null;
        }
        linkedFundDateUpdates.arrivalDate = data.fundArrivalDate as Date | null;
        const previousArrivalDate = linkedFundTransaction?.arrivalDate ?? existing.fundArrivalDate;
        changed.push({ id, date: ymd(existing.date), oldValue: previousArrivalDate ? ymd(previousArrivalDate) : "", newValue: value, field: "fundArrivalDate" });
      }

      if (Object.keys(linkedFundDateUpdates).length > 0) {
        if (linkedFundTransaction) {
          await prisma.fundTransaction.update({ where: { id: linkedFundTransaction.id }, data: linkedFundDateUpdates });
        }
        addFundPositionRecalcRequest(fundAccountIdForDateRule, currentFundCode);
      }

      // Amount edits on a fund row must land on the fund business row, its cash flow and its units:
      // the TxRecord under this id is only the cash leg, so writing its amount alone left
      // grossAmount / arrivalAmount, units and the recalculated position all unchanged.
      const amountUpdateAbs = amountField !== null ? amountUpdateById.get(id) : undefined;
      if (
        linkedFundTransaction
        && amountUpdateAbs != null
        && currentProductType !== "metal"
        && currentProductType !== "wealth"
      ) {
        const amountCashReceiptLike = currentSubtype === "redeem"
          || currentSubtype === "switch_out"
          || currentSubtype === "dividend_cash";
        const fundAmountData: Record<string, unknown> = {};
        if (amountCashReceiptLike) {
          fundAmountData.arrivalAmount = amountUpdateAbs;
        } else {
          fundAmountData.grossAmount = amountUpdateAbs;
          const nav = Number(linkedFundTransaction.nav ?? 0);
          if (nav > 0) {
            const fee = Math.max(0, Number(linkedFundTransaction.fee ?? 0));
            const refundAmount = Math.max(0, Number(linkedFundTransaction.refundAmount ?? 0));
            const fundUnitsDecimals = await getAccountFundUnitsDecimals(linkedFundTransaction.fundAccountId);
            const nextUnits = calculateConfirmedBuyUnits({
              grossAmount: amountUpdateAbs,
              refundAmount,
              fee,
              nav,
              roundUnits: (value) => roundFundUnits(value, fundUnitsDecimals),
            });
            if (nextUnits != null) {
              fundAmountData.units = nextUnits;
              data.fundUnits = nextUnits;
            }
          }
        }
        if (Object.keys(fundAmountData).length > 0) {
          await prisma.fundTransaction.update({ where: { id: linkedFundTransaction.id }, data: fundAmountData });
          const cashEntryIdsForFlow = Array.from(new Set(
            [id, linkedFundTransaction.cashEntryId].filter((value): value is string => Boolean(value)),
          ));
          if (cashEntryIdsForFlow.length > 0) {
            await prisma.fundTransactionCashFlow.updateMany({
              where: { fundTransactionId: linkedFundTransaction.id, txRecordId: { in: cashEntryIdsForFlow } },
              data: { amount: amountUpdateAbs },
            });
          }
          if (amountCashReceiptLike) data.fundArrivalAmount = amountUpdateAbs;
          addFundPositionRecalcRequest(linkedFundTransaction.fundAccountId, currentFundCode);
          // Rows addressed by FundTransaction.id have no TxRecord update to count.
          if (!existingRecordIds.has(id)) directFundAmountUpdatedIds.add(id);
        }
      }

      if (item.fundFee !== undefined || item.feeRate !== undefined || item.cashAccountId !== undefined || item.fundAccountId !== undefined) {
        const hasFeeUpdate = item.fundFee !== undefined || item.feeRate !== undefined;
        const feeSupported = !hasFeeUpdate || (
          finalType === TransactionType.investment
          && currentFundCode
          && currentProductType !== "metal"
          && currentProductType !== "wealth"
          && currentSubtype !== "dividend_cash"
          && currentSubtype !== "dividend_reinvest"
        );
        if (!feeSupported) {
          skippedFeeUnsupported += 1;
        }

        const cashReceiptLike = currentSubtype === "redeem" || currentSubtype === "switch_out";
        const fundAccountId = linkedFundTransaction?.fundAccountId ?? (cashReceiptLike ? finalAccountId : finalToAccountId);
        if (!fundAccountId) {
          return NextResponse.json({ ok: false, code: "FUND_ACCOUNT_REQUIRED", error: "Fund account is required for fee updates" }, { status: 400 });
        }
        const feeType = cashReceiptLike ? "redeem" : "buy";
        const feeEffectiveDate = data.fundConfirmDate instanceof Date
          ? data.fundConfirmDate
          : linkedFundTransaction?.confirmDate ?? existing.fundConfirmDate ?? (data.date instanceof Date ? data.date : existing.date);

        let requestedFee: number | null | undefined;
        let requestedFeeRate: number | null = null;
        if (hasFeeUpdate && feeSupported && item.feeRate !== undefined) {
          const raw = typeof item.feeRate === "number" ? String(item.feeRate) : String(item.feeRate ?? "").trim();
          const baseRate = await getFundFeeRateByDate(fundAccountId, currentFundCode, feeEffectiveDate, feeType);
          const parsed = raw ? parseAmountUpdate(raw, Math.max(0, baseRate)) : 0;
          if (parsed == null) return NextResponse.json({ ok: false, code: "INVALID_FEE_RATE", error: "Fee rate must be a non-negative number or expression" }, { status: 400 });
          requestedFeeRate = parsed;
          await setFundFeeRateByDate(fundAccountId, currentFundCode, parsed, feeEffectiveDate, feeType);
          feeRateTouchedIds.add(id);
          feeUpdateApplied = true;
          changed.push({ id, date: ymd(existing.date), oldValue: String(baseRate), newValue: String(parsed), field: "feeRate" });
        }

        if (hasFeeUpdate && feeSupported && item.fundFee !== undefined) {
          const raw = typeof item.fundFee === "number" ? String(item.fundFee) : String(item.fundFee ?? "").trim();
          if (!raw) {
            requestedFee = null;
          } else {
            const baseFee = Math.max(0, Number(linkedFundTransaction?.fee ?? existing.fundFee ?? 0));
            const parsed = parseAmountUpdate(raw, baseFee);
            if (parsed == null) return NextResponse.json({ ok: false, code: "INVALID_FUND_FEE", error: "Fund fee must be a non-negative number or expression" }, { status: 400 });
            requestedFee = parsed;
          }
          fundFeeTouchedIds.add(id);
          feeUpdateApplied = true;
          changed.push({ id, date: ymd(existing.date), oldValue: String(Number(linkedFundTransaction?.fee ?? existing.fundFee ?? 0)), newValue: requestedFee == null ? "" : String(requestedFee), field: "fundFee" });
        }

        if (linkedFundTransaction) {
          const nav = Number(linkedFundTransaction.nav ?? 0);
          const units = Number(linkedFundTransaction.units ?? 0);
          const grossAmount = Math.max(0, Number(amountUpdateAbs ?? linkedFundTransaction.grossAmount ?? 0));
          const refundAmount = Math.max(0, Number(linkedFundTransaction.refundAmount ?? 0));
          const feeBaseAmount = cashReceiptLike && nav > 0 && units > 0 ? nav * units : Math.max(0, grossAmount - refundAmount);
          const finalFee = requestedFee !== undefined
            ? requestedFee
            : requestedFeeRate != null && feeBaseAmount > 0
              ? fundFeeFromRatePercent(feeBaseAmount, requestedFeeRate)
              : undefined;
          const fundTransactionData: Record<string, unknown> = {};
          if (item.cashAccountId !== undefined || item.fundAccountId !== undefined) {
            const nextCashAccountId = item.cashAccountId !== undefined ? String(item.cashAccountId).trim() : "";
            const nextFundAccountId = item.fundAccountId !== undefined ? String(item.fundAccountId).trim() : "";
            if (nextCashAccountId) fundTransactionData.cashAccountId = nextCashAccountId;
            if (nextFundAccountId) fundTransactionData.fundAccountId = nextFundAccountId;
          }
          if (finalFee !== undefined) {
            const feeValue = finalFee != null && finalFee > 0 ? finalFee : null;
            fundTransactionData.fee = feeValue;
            data.fundFee = feeValue;
          }
          if (!cashReceiptLike && finalFee !== undefined && nav > 0) {
            const fundUnitsDecimals = await getAccountFundUnitsDecimals(fundAccountId);
            const nextUnits = calculateConfirmedBuyUnits({
              grossAmount,
              refundAmount,
              fee: finalFee ?? 0,
              nav,
              roundUnits: (value) => roundFundUnits(value, fundUnitsDecimals),
            });
            if (nextUnits != null) {
              fundTransactionData.units = nextUnits;
              data.fundUnits = nextUnits;
            }
          }
          if (cashReceiptLike && finalFee !== undefined && nav > 0 && units > 0) {
            const arrivalAmount = fundNetArrivalAmount(nav * units, finalFee ?? 0);
            fundTransactionData.arrivalAmount = arrivalAmount;
            data.fundArrivalAmount = arrivalAmount;
            data.amount = arrivalAmount;
          }
          if (Object.keys(fundTransactionData).length > 0) {
            await prisma.fundTransaction.update({ where: { id: linkedFundTransaction.id }, data: fundTransactionData });
          }
          addFundPositionRecalcRequest(fundAccountId, currentFundCode);
        } else if (requestedFee !== undefined) {
          data.fundFee = requestedFee != null && requestedFee > 0 ? requestedFee : null;
        }
      }

      if (isCreditCardRepaymentTransfer({
        type: finalType,
        accountKind: finalAccount?.kind,
        toAccountKind: finalToAccount?.kind,
      })) {
        data.categoryId = repaymentCategory?.id ?? null;
        data.categoryName = repaymentCategory?.name ?? CREDIT_CARD_REPAYMENT_CATEGORY_NAME;
      } else if (convertedFromIncomeExpense && item.categoryId === undefined) {
        // 收支行按对向账户改成转账，且不是信用卡还款：原来的收支分类不再适用。
        data.categoryId = null;
        data.categoryName = null;
      } else if (
        existing.categoryName === CREDIT_CARD_REPAYMENT_CATEGORY_NAME &&
        (item.type !== undefined
          || item.account !== undefined
          || item.toAccount !== undefined
          || item.liabilityAccount !== undefined
          || item.counterpartyAccount !== undefined
          || item.outflowAccount !== undefined
          || item.inflowAccount !== undefined)
      ) {
        data.categoryId = null;
        data.categoryName = null;
      }

      const hasRecordDataUpdate = Object.keys(data).length > 0;
      if (!hasRecordDataUpdate && !tagUpdateRequested && !feeUpdateApplied) continue;

      const result = hasRecordDataUpdate
        ? await prisma.txRecord.updateMany({
            where: { id, deletedAt: null, ...hidFilter },
            data,
          })
        : { count: 1 };
      if (result.count > 0) {
        if (nextTagIds) {
          if (item.tagId !== undefined) {
            // 替换语义：整体覆盖。
            await replaceEntryTags({
              tx: prisma,
              entryId: id,
              householdId: ctx.householdId,
              tagIds: nextTagIds,
            });
          } else {
            // 追加语义：只新增，不触碰已有 EntryTag 行（attachEntryTags 自带去重）。
            await attachEntryTags({
              tx: prisma,
              entryId: id,
              householdId: ctx.householdId,
              tagIds: [appendTagId],
            });
          }
        }
        updatedCount += result.count;
        touchedRecordIds.add(id);
        const learnedCategoryId = typeof data.categoryId === "string" ? data.categoryId : "";
        const learnedCategoryName = typeof data.categoryName === "string" ? data.categoryName : "";
        if (item.categoryId !== undefined && learnedCategoryId && learnedCategoryName && (finalType === "income" || finalType === "expense")) {
          await upsertStatementCategoryRuleFromSavedRecord(prisma, {
            householdId: ctx.householdId,
            type: finalType,
            categoryId: learnedCategoryId,
            categoryName: learnedCategoryName,
            counterpartyInstitutionName: existing.counterpartyInstitutionName,
            paymentChannelName: existing.paymentChannelName,
            note: typeof data.note === "string" ? data.note : existing.note,
          }, "user_category_edit");
        }
      }
    }

    updatedCount += directFundAmountUpdatedIds.size;

    if (updatedCount === 0 && skippedFeeUnsupported === 0) {
      return NextResponse.json(
        { ok: false, code: "RECORDS_NOT_FOUND", error: `未找到匹配的记录 (IDs: ${ids.slice(0, 3).join(", ")}${ids.length > 3 ? "..." : ""})` },
        { status: 404 }
      );
    }

    // 这次批量实际写到的字段 → 统一的编辑维度（与单笔编辑共用 entry-edit-refresh 判定表）。
    // 只改分类 / 备注 / 标签 / 往来对象不改变余额链：跳过账户余额重算与信用卡账单缓存刷新，
    // 并把 balanceChanged=false 回给前端，让左侧余额数字不重绘。未识别的字段（基金专用列等）
    // 映射为 null，保守按影响余额处理。
    const changedFieldNames = Array.from(new Set(changed.map((item) => item.field)));
    const editFields = changedFieldNames.length > 0 ? batchChangedFieldsToEditFields(changedFieldNames) : [];
    const balanceChanged = editFields === null ? true : editFieldsAffectBalance(editFields);
    const batchTouchesCreditBill = batchChangedFieldsAffectCreditBill(changedFieldNames);

    if (touchedRecordIds.size > 0 || fundPositionRecalcRequests.size > 0) {
      const touched = await prisma.txRecord.findMany({
        where: { id: { in: Array.from(touchedRecordIds) }, deletedAt: null, ...hidFilter },
        select: {
          id: true,
          date: true,
          type: true,
          fundCode: true,
          fundSubtype: true,
          source: true,
          amount: true,
          fundNav: true,
          fundUnits: true,
          fundFee: true,
          fundArrivalAmount: true,
          fundConfirmDate: true,
          fundArrivalDate: true,
          fundSourceEntryId: true,
          createdAt: true,
          accountId: true,
          toAccountId: true,
          fundProductType: true,
          metalTypeId: true,
        },
      });

      const fundCodesByInvestAcc = new Map<string, Set<string>>(
        Array.from(fundPositionRecalcRequests.entries()).map(([acctId, codes]) => [acctId, new Set(codes)]),
      );
      const metalAccountsToRecalc = new Set<string>();

      for (const r of touched) {
        if (!balanceChanged) continue;
        if (r.accountId) balanceAccountIds.add(r.accountId);
        if (r.toAccountId) balanceAccountIds.add(r.toAccountId);

        const isRedeemOrRefund = r.fundSubtype === "redeem" || r.fundSubtype === "switch_out" || r.fundSubtype === "dividend_cash"
          || (r.fundSubtype === "buy_failed" && r.source === "regular_invest_refund");
        const investAccId = isRedeemOrRefund ? r.accountId : r.toAccountId;
        if (r.type !== "investment") continue;
        if ((r.metalTypeId || r.fundProductType === "metal") && investAccId) {
          metalAccountsToRecalc.add(investAccId);
          continue;
        }
        if (!r.fundCode) continue;
        if (investAccId) {
          if (!fundCodesByInvestAcc.has(investAccId)) fundCodesByInvestAcc.set(investAccId, new Set());
          fundCodesByInvestAcc.get(investAccId)!.add(r.fundCode);
        }

        const shouldRefreshBuyFee = (amountTouchedIds.has(r.id) || feeRateTouchedIds.has(r.id) || fundFeeTouchedIds.has(r.id))
          && r.fundSubtype === "buy"
          && r.fundNav != null
          && Number(r.fundNav) > 0;
        if (shouldRefreshBuyFee) {
          const investIdForFee = r.toAccountId;
          if (!investIdForFee) continue;
          const feeEffectiveDate = r.fundConfirmDate ?? r.date;
          const feeRateRaw = await getFundFeeRateByDate(investIdForFee, r.fundCode, feeEffectiveDate, "buy");
          const amountAbs = Math.abs(Number(r.amount));
          const related = await prisma.txRecord.findMany({
            where: {
              deletedAt: null,
              fundCode: r.fundCode,
              OR: [
                { id: r.id },
                { fundSourceEntryId: r.id },
                {
                  fundSubtype: "buy_failed",
                  source: "regular_invest_refund",
                  accountId: investIdForFee,
                },
              ],
            },
            select: {
              id: true,
              date: true,
              createdAt: true,
              fundConfirmDate: true,
              fundArrivalDate: true,
              accountId: true,
              toAccountId: true,
              fundCode: true,
              fundSubtype: true,
              source: true,
              amount: true,
              fundSourceEntryId: true,
            },
          });
          const { refundAmountByBuyId } = allocateBuyFailedRefunds(related.map((entry) => ({
            id: entry.id,
            date: entry.date,
            createdAt: entry.createdAt,
            fundConfirmDate: entry.fundConfirmDate,
            fundArrivalDate: entry.fundArrivalDate,
            accountId: entry.accountId,
            toAccountId: entry.toAccountId,
            fundCode: entry.fundCode,
            fundSubtype: entry.fundSubtype,
            source: entry.source,
            amount: Number(entry.amount),
            fundSourceEntryId: entry.fundSourceEntryId,
          })));
          const refundAmount = refundAmountByBuyId.get(r.id) ?? 0;
          const confirmedAmount = Math.max(0, amountAbs - refundAmount);
          const fee = fundFeeTouchedIds.has(r.id)
            ? Math.max(0, Number(r.fundFee ?? 0))
            : fundFeeFromRatePercent(confirmedAmount, feeRateRaw);
          const nav = Number(r.fundNav);
          const fundUnitsDecimals = await getAccountFundUnitsDecimals(investIdForFee);
          const units = calculateConfirmedBuyUnits({
            grossAmount: amountAbs,
            refundAmount,
            fee,
            nav,
            roundUnits: (value) => roundFundUnits(value, fundUnitsDecimals),
          });
          await prisma.txRecord.update({
            where: { id: r.id },
            data: { fundFee: fee, ...(units != null ? { fundUnits: units } : {}) },
          });
        }

        const shouldRefreshRedeemFee = (feeRateTouchedIds.has(r.id) || fundFeeTouchedIds.has(r.id))
          && (r.fundSubtype === "redeem" || r.fundSubtype === "switch_out")
          && r.fundNav != null
          && r.fundUnits != null
          && Number(r.fundNav) > 0
          && Number(r.fundUnits) > 0;
        if (shouldRefreshRedeemFee) {
          const investIdForFee = r.accountId;
          if (!investIdForFee) continue;
          const nav = Number(r.fundNav);
          const units = Number(r.fundUnits);
          const grossAmount = nav * units;
          const fee = fundFeeTouchedIds.has(r.id)
            ? Math.max(0, Number(r.fundFee ?? 0))
            : fundFeeFromRatePercent(grossAmount, await getFundFeeRateByDate(investIdForFee, r.fundCode, r.fundConfirmDate ?? r.createdAt, "redeem"));
          const arrivalAmount = fundNetArrivalAmount(grossAmount, fee);
          await prisma.txRecord.update({
            where: { id: r.id },
            data: { fundFee: fee, fundArrivalAmount: arrivalAmount, amount: arrivalAmount },
          });
          if (r.accountId) balanceAccountIds.add(r.accountId);
          if (r.toAccountId) balanceAccountIds.add(r.toAccountId);
        }
      }

      if (balanceChanged) {
        for (const acctId of balanceAccountIds) {
          await recalcAndSaveAccountBalance(acctId).catch(() => {});
        }
        // 批量改分类/备注/标签/机构是日常操作，这类更新不改变账单金额与账期，没必要
        // 为它把涉及的信用卡 140+ 期账单全部重算一遍（口径见 entry-edit-refresh）。
        await invalidateCreditCardCycleCacheForAccountIds(balanceAccountIds, {
          billImpact: batchTouchesCreditBill ? undefined : "unchanged",
        }).catch(() => {});

        for (const [acctId, codes] of fundCodesByInvestAcc.entries()) {
          await recalcFundPositions(acctId, Array.from(codes)).catch(() => {});
        }
        for (const acctId of metalAccountsToRecalc) {
          await recalcPreciousMetalPositions(acctId).catch(() => {});
        }
      }
      for (const id of balanceChanged
        ? Array.from(touchedRecordIds)
        : touched.filter((r) => r.type === TransactionType.investment).map((r) => r.id)) {
        await syncIndependentBusinessTransactionFromTxRecord(prisma, { businessEntryId: id }).catch(() => {});
      }
      if (touched.some((r) => r.fundCode)) {
        await syncFundTransactionsFromTxRecords(Array.from(touchedRecordIds), prisma).catch(() => {});
      }
    }

    await saveEntryUndo(
      prisma,
      ctx,
      undo,
      updatedCount > 1 ? "batch_edit" : "edit",
      updatedCount > 1 ? `批量编辑 ${updatedCount} 条明细` : "编辑明细",
    );

    // Client-side handles page refresh
    const affectedAccountIds = Array.from(balanceAccountIds);
    return NextResponse.json({
      ok: true,
      updatedCount,
      changed,
      accountIds: affectedAccountIds,
      editFields: editFields ?? undefined,
      balanceChanged,
      balanceAccountIds: balanceChanged ? affectedAccountIds : [],
      notFoundIds: notFoundIds.length > 0 ? notFoundIds : undefined,
      skippedNoFlowSide: skippedNoFlowSide > 0 ? skippedNoFlowSide : undefined,
      skippedFeeUnsupported: skippedFeeUnsupported > 0 ? skippedFeeUnsupported : undefined,
    });
  } catch (e) {
    const msg = e instanceof Error ? e.message : "更新失败";
    return NextResponse.json({ ok: false, code: "UPDATE_FAILED", error: msg }, { status: 500 });
  }
}
