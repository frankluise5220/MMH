import { ExchangeFundAction, Prisma, TransactionType } from "@prisma/client";
import { ENTRY_ORIGIN_MANUAL } from "@/lib/transaction-semantics";

import { toNumber } from "@/lib/date-utils";
import { resolveCategorySnapshot } from "@/lib/default-categories";
import { getExchangeFundInvestmentCategoryName } from "@/lib/investment-category";
import {
  upsertEntryBusinessCashFlowLink,
  type EntryCashFlowDirection,
} from "@/lib/server/entry-business-link";
import { prisma } from "@/lib/db/prisma";
import { getCashFlowDate } from "@/lib/cash-flow-date";
import { investmentTargetText, isAutoInvestmentSourceNote } from "@/lib/investment-cash-note";

type TxClient = Prisma.TransactionClient | typeof prisma;

type ExchangeFundCashFlowRow = {
  id: string;
  householdId: string;
  fundAccountId: string;
  cashAccountId?: string | null;
  action: ExchangeFundAction;
  source?: string | null;
  entryOrigin?: string | null;
  tradeDate: Date;
  settleDate?: Date | null;
  grossAmount: unknown;
  netAmount?: unknown | null;
  quantity?: unknown | null;
  price?: unknown | null;
  fee?: unknown | null;
  commission?: unknown | null;
  stampTax?: unknown | null;
  transferFee?: unknown | null;
  otherFee?: unknown | null;
  realizedProfit?: unknown | null;
  fundCode: string;
  fundName?: string | null;
  note?: string | null;
  cashEntryId?: string | null;
};

type AccountSnapshot = {
  id: string;
  name: string;
  currency?: string | null;
};

export function exchangeFundActionLabel(action: ExchangeFundAction | string) {
  if (action === ExchangeFundAction.buy) return "场内基金买入";
  if (action === ExchangeFundAction.sell) return "场内基金卖出";
  if (action === ExchangeFundAction.dividend) return "场内基金分红";
  if (action === ExchangeFundAction.split_share) return "场内基金份额折算";
  if (action === ExchangeFundAction.merge_share) return "场内基金份额合并";
  return "场内基金交易";
}

export function totalExchangeFundFee(row: Partial<ExchangeFundCashFlowRow>) {
  return (
    toNumber(row.fee) +
    toNumber(row.commission) +
    toNumber(row.stampTax) +
    toNumber(row.transferFee) +
    toNumber(row.otherFee)
  );
}

export function isExchangeFundCashInAction(action: ExchangeFundAction | string) {
  return action === ExchangeFundAction.sell || action === ExchangeFundAction.dividend;
}

export function isExchangeFundCashOutAction(action: ExchangeFundAction | string) {
  return action === ExchangeFundAction.buy;
}

function exchangeFundCashFlowDirection(action: ExchangeFundAction | string): EntryCashFlowDirection {
  if (isExchangeFundCashInAction(action)) return "inflow";
  if (isExchangeFundCashOutAction(action)) return "outflow";
  return "none";
}

export function exchangeFundCashAmount(row: Partial<ExchangeFundCashFlowRow>) {
  const action = row.action;
  if (!action || exchangeFundCashFlowDirection(action) === "none") return 0;
  const grossAmount = Math.abs(toNumber(row.grossAmount));
  const netAmount = row.netAmount == null ? null : Math.abs(toNumber(row.netAmount));
  const fees = totalExchangeFundFee(row);
  if (netAmount != null) return netAmount;
  if (isExchangeFundCashInAction(action)) return Math.max(0, grossAmount - fees);
  return grossAmount + fees;
}

function buildExchangeFundCashFlowNote(row: ExchangeFundCashFlowRow, cashAccountName?: string | null) {
  const label = exchangeFundActionLabel(row.action);
  const customNote = isAutoInvestmentSourceNote(row.note, cashAccountName) ? "" : row.note?.trim();
  if (customNote) return customNote;
  const target = investmentTargetText(row.fundCode, row.fundName);
  return target ? `${label} ${target}` : label;
}

export async function ensureExchangeFundTransactionCashFlow(
  client: TxClient,
  params: {
    householdId: string;
    row: ExchangeFundCashFlowRow;
    fundAccount: AccountSnapshot;
    cashAccount?: AccountSnapshot | null;
    metadata?: Record<string, unknown> | null;
  },
) {
  const direction = exchangeFundCashFlowDirection(params.row.action);
  const cashAmount = exchangeFundCashAmount(params.row);
  const shouldCreateCashEntry = direction !== "none" && cashAmount > 0 && params.row.cashAccountId && params.cashAccount;
  let cashEntryId: string | null = params.row.cashEntryId ?? null;

  if (direction !== "none" && !shouldCreateCashEntry && cashEntryId) {
    // 编辑后这笔交易不再产生资金流（例如费用吞掉了全部卖出金额）：旧现金分录
    // 不能留在明细里继续计余额，必须一并作废并解绑。
    const deletedAt = new Date();
    await client.txRecord.updateMany({ where: { id: cashEntryId }, data: { deletedAt } });
    await client.entryBusinessLink.updateMany({
      where: { cashEntryId, exchangeFundTransactionId: params.row.id, deletedAt: null },
      data: { deletedAt },
    });
    await client.exchangeFundTransaction.update({ where: { id: params.row.id }, data: { cashEntryId: null } });
    cashEntryId = null;
  }

  if (shouldCreateCashEntry && params.cashAccount) {
    const isCashIn = direction === "inflow";
    const categoryName = getExchangeFundInvestmentCategoryName(params.row.action);
    const category = await resolveCategorySnapshot(client, params.householdId, {
      categoryName,
      type: "investment",
    });
    const signedCashAmount = isCashIn ? Math.abs(cashAmount) : -Math.abs(cashAmount);
    const cashDate = getCashFlowDate({
      direction,
      operationDate: params.row.tradeDate,
      settlementDate: params.row.settleDate,
    });
    const cashEntryData: Prisma.TxRecordUncheckedCreateInput = {
      householdId: params.householdId,
      date: cashDate,
      type: TransactionType.investment,
      accountId: params.cashAccount.id,
      accountName: params.cashAccount.name,
      toAccountId: null,
      toAccountName: null,
      amount: signedCashAmount,
      categoryId: category?.id ?? null,
      categoryName: category?.name ?? categoryName,
      currency: params.cashAccount.currency ?? params.fundAccount.currency ?? "CNY",
      source: params.row.source ?? "manual",
      entryOrigin: params.row.entryOrigin ?? ENTRY_ORIGIN_MANUAL,
      note: buildExchangeFundCashFlowNote(params.row, params.cashAccount.name),
      fundCode: null,
      fundProductType: "exchange_fund",
      fundSubtype: null,
      fundName: null,
      wealthProductId: null,
      metalTypeId: null,
      metalTypeName: null,
      metalUnitId: null,
      metalUnitName: null,
      metalQuantity: null,
      metalUnitPrice: null,
      metalFee: null,
      insuranceProductId: null,
      insuranceAction: null,
      insuranceProductName: null,
      fundUnits: null,
      fundNav: null,
      fundFee: null,
      fundConfirmDate: null,
      fundArrivalDate: isCashIn ? (params.row.settleDate ?? null) : null,
      fundArrivalAmount: null,
      depositAnnualRate: null,
      depositInterest: null,
      realizedProfit: params.row.realizedProfit == null ? null : toNumber(params.row.realizedProfit),
      deletedAt: null,
    };

    const existingCashEntry = cashEntryId
      ? await client.txRecord.findUnique({ where: { id: cashEntryId } })
      : null;
    const cashEntry = existingCashEntry
      ? await client.txRecord.update({ where: { id: existingCashEntry.id }, data: cashEntryData })
      : await client.txRecord.create({ data: cashEntryData });

    cashEntryId = cashEntry.id;
    await client.exchangeFundTransaction.update({
      where: { id: params.row.id },
      data: {
        cashEntryId,
        cashAccountId: params.row.cashAccountId ?? params.cashAccount.id,
      },
    });
  }

  if (!cashEntryId) {
    // 没有资金腿（份额拆分/合并，或金额为 0）：不建「空腿」关联，否则
    // 明细侧会凭这条 link 认出一笔不存在的资金流水。
    return {
      cashEntryId: null,
      linkId: null,
      cashFlowDirection: direction,
      cashAmount: 0,
    };
  }

  const linkId = await upsertEntryBusinessCashFlowLink(client, {
    householdId: params.householdId,
    cashEntryId,
    businessEntryId: null,
    exchangeFundTransactionId: params.row.id,
    businessType: "exchange_fund",
    cashFlowDirection: direction,
    source: params.row.source ?? "manual",
    note: "Linked cash flow to exchange fund transaction",
    metadata: {
      splitRecord: true,
      independentBusinessTransaction: true,
      ...(params.metadata ?? {}),
    },
  });

  return {
    cashEntryId,
    linkId: linkId ?? null,
    cashFlowDirection: direction,
    cashAmount: direction === "outflow" ? -Math.abs(cashAmount) : Math.abs(cashAmount),
  };
}
