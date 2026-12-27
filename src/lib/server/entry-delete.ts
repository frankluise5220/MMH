import { Prisma, ReimbursementStatus, TransactionType, type TxRecord } from "@prisma/client";

import { prisma } from "@/lib/db/prisma";
import { chunk, IN_CHUNK_SIZE } from "@/lib/server/prisma-in-chunks";
import { recalcFundPositions } from "@/lib/fund/recalcPosition";
import { syncFundTransactionsFromTxRecords } from "@/lib/fund/transactions";
import { logger } from "@/lib/logger";
import { recalcPreciousMetalPositions } from "@/lib/metal/recalcPosition";
import { recalcPropertyAssetsFromTransactions } from "@/lib/property/transactions";
import { recalcStockPositions } from "@/lib/stock/recalcPosition";
import { recalcExchangeFundPositions } from "@/lib/exchange-fund/recalcPosition";
import { recalcWealthPositions } from "@/lib/wealth-position";
import { isAdmin } from "@/lib/server/auth";
import {
  applyEntryChangesToAccountBalances,
  BALANCE_ENTRY_SELECT,
  type EntryBalanceChange,
} from "@/lib/server/account-balance";
import { invalidateCreditCardCycleCacheForAccountIds } from "@/lib/server/credit-card-cycle-cache";
import { syncIndependentBusinessTransactionFromTxRecord } from "@/lib/server/business-transactions";
import { prepareEntryUndo, saveEntryUndo } from "@/lib/server/entry-undo";
import {
  listEntryBusinessDeleteImpacts,
  mergeEntryBusinessLinkMetadata,
  upsertLegacyCombinedEntryBusinessLink,
} from "@/lib/server/entry-business-link";
import type { HouseholdContext } from "@/lib/server/household-scope";
import { revalidateAfterInvestChange, revalidateAfterTxChange } from "@/lib/server/revalidate";
import { TRANSACTION_SOURCE_BOND } from "@/lib/transaction-semantics";

export type EntryDeleteLinkedAction = "deleteBusiness" | "keepBusiness";

type EntryDeleteOptions = {
  linkedAction?: EntryDeleteLinkedAction;
};

export type EntryInstallmentDeleteCascade = {
  planCount: number;
  /** 除选中行以外、会随分期计划一起被软删的条数（冲抵/期供/手续费） */
  extraCount: number;
  /** 本次删除合计影响的行数：选中行 + 连带行 */
  totalCount: number;
  adjustmentCount: number;
  paymentCount: number;
  feeCount: number;
};

/**
 * 删除确认前的分期连坐提示：删到分期计划的来源行（原消费 / 账单调节行）时，
 * softDeleteEntriesByIds 会把该计划下所有未删子行一起软删，这里提前算出会被带走的条数。
 * 单期期供行（payment/fee）只删自己，不算连坐。
 */
export async function listEntryInstallmentDeleteCascade(
  householdId: string,
  entryIds: string[],
): Promise<EntryInstallmentDeleteCascade | null> {
  const ids = Array.from(new Set(entryIds.filter(Boolean)));
  if (ids.length === 0) return null;
  const rows = await prisma.txRecord.findMany({
    where: { id: { in: ids }, householdId, deletedAt: null },
    select: { id: true, creditCardInstallmentPlanId: true, installmentRole: true },
  });
  if (rows.length === 0) return null;
  const directPlanIds = Array.from(
    new Set(rows.map((row) => row.creditCardInstallmentPlanId).filter((id): id is string => Boolean(id))),
  );
  const plans = await prisma.creditCardInstallmentPlan.findMany({
    where: {
      householdId,
      OR: [
        { sourceEntryId: { in: ids } },
        ...(directPlanIds.length > 0 ? [{ id: { in: directPlanIds } }] : []),
      ],
    },
    select: { id: true, sourceEntryId: true },
  });
  if (plans.length === 0) return null;
  const cascadingPlanIds = new Set<string>();
  for (const row of rows) {
    const isSingleRow =
      Boolean(row.creditCardInstallmentPlanId) &&
      (row.installmentRole === "payment" || row.installmentRole === "fee");
    if (isSingleRow) continue;
    for (const plan of plans) {
      if (plan.sourceEntryId === row.id || plan.id === row.creditCardInstallmentPlanId) {
        cascadingPlanIds.add(plan.id);
      }
    }
  }
  if (cascadingPlanIds.size === 0) return null;
  const related = await prisma.txRecord.findMany({
    where: {
      householdId,
      creditCardInstallmentPlanId: { in: Array.from(cascadingPlanIds) },
      deletedAt: null,
      id: { notIn: ids },
    },
    select: { installmentRole: true },
  });
  if (related.length === 0) return null;
  let adjustmentCount = 0;
  let paymentCount = 0;
  let feeCount = 0;
  for (const row of related) {
    if (row.installmentRole === "payment") paymentCount += 1;
    else if (row.installmentRole === "fee") feeCount += 1;
    else adjustmentCount += 1;
  }
  return {
    planCount: cascadingPlanIds.size,
    extraCount: related.length,
    totalCount: ids.length + related.length,
    adjustmentCount,
    paymentCount,
    feeCount,
  };
}

function collectInvestmentRecalcTargets(
  txRecord: Pick<TxRecord, "accountId" | "toAccountId" | "type" | "fundProductType" | "fundSubtype" | "metalTypeId">,
  targets: {
    accountsToRecalcBalance: Set<string>;
    fundAccountsToRecalc: Map<string, string[]>;
    metalAccountsToRecalc: Set<string>;
    stockAccountsToRecalc: Set<string>;
    exchangeFundAccountsToRecalc?: Map<string, Set<string>>;
    wealthAccountsToRecalc: Set<string>;
    propertyAssetIdsToRecalc?: Set<string>;
  },
) {
  if (txRecord.accountId) targets.accountsToRecalcBalance.add(txRecord.accountId);
  if (txRecord.toAccountId) targets.accountsToRecalcBalance.add(txRecord.toAccountId);

  const isRedeemLike = txRecord.fundSubtype === "redeem" || txRecord.fundSubtype === "switch_out";
  const investmentAccId = isRedeemLike ? txRecord.accountId : txRecord.toAccountId ?? txRecord.accountId;
  if ((txRecord.metalTypeId || txRecord.fundProductType === "metal") && investmentAccId) {
    targets.metalAccountsToRecalc.add(investmentAccId);
    return;
  }
  if (txRecord.fundProductType === "wealth" && investmentAccId) {
    targets.wealthAccountsToRecalc.add(investmentAccId);
    return;
  }
  if (txRecord.fundProductType === "bond" && investmentAccId) {
    // 债券与理财共用同一个持仓重算入口（recalcWealthPositions 内部按账户类型分流到
    // bond_transactions / wealth_transactions）。
    targets.wealthAccountsToRecalc.add(investmentAccId);
    return;
  }
  if (txRecord.fundProductType === "stock" && investmentAccId) {
    targets.stockAccountsToRecalc.add(investmentAccId);
    return;
  }
}

function businessAccountSnapshotOf(txRecord: TxRecord) {
  const isReceiptLike =
    txRecord.fundSubtype === "redeem" ||
    txRecord.fundSubtype === "switch_out" ||
    txRecord.fundSubtype === "dividend_cash" ||
    txRecord.source === "regular_invest_refund";
  const id = isReceiptLike ? txRecord.accountId : txRecord.toAccountId ?? txRecord.accountId;
  const name = isReceiptLike ? txRecord.accountName : txRecord.toAccountName ?? txRecord.accountName;
  return { id, name };
}

type InvestmentRecalcTargets = {
  accountsToRecalcBalance: Set<string>;
  fundAccountsToRecalc: Map<string, string[]>;
  metalAccountsToRecalc: Set<string>;
  stockAccountsToRecalc: Set<string>;
  /** 场内基金：账户 → 需要重算的证券 id（空集合表示整账户）。 */
  exchangeFundAccountsToRecalc: Map<string, Set<string>>;
  wealthAccountsToRecalc: Set<string>;
  propertyAssetIdsToRecalc: Set<string>;
};

type IndependentBusinessDeleteResult = {
  deletedCount: number;
  deletedEntryIds: string[];
  removedEntryIds: string[];
  touchedInvestment: boolean;
};

type EntryDeleteResult = {
  deletedCount: number;
  keptBusinessCount: number;
  deletedEntryIds: string[];
  removedEntryIds: string[];
  accountIds: string[];
};

type ReimbursementSettlementCleanup = {
  settlementId: string;
  reimbursementId: string;
  cashAccountId: string;
  transactionIds: string[];
};

type ReimbursementPaymentCleanup = {
  reimbursementId: string;
  advanceAccountId: string | null;
  cashAccountId: string | null;
};

async function findReimbursementPaymentCleanup(
  householdId: string,
  entryIds: string[],
): Promise<ReimbursementPaymentCleanup[]> {
  return prisma.reimbursement.findMany({
    where: {
      householdId,
      deletedAt: null,
      paymentTxRecordId: { in: entryIds },
    },
    select: { id: true, advanceAccountId: true, cashAccountId: true },
  }).then((rows) => rows.map((row) => ({
    reimbursementId: row.id,
    advanceAccountId: row.advanceAccountId,
    cashAccountId: row.cashAccountId,
  })));
}

async function findReimbursementSettlementCleanup(
  householdId: string,
  entryIds: string[],
): Promise<ReimbursementSettlementCleanup[]> {
  const links = await prisma.reimbursementSettlementTransaction.findMany({
    where: {
      txRecordId: { in: entryIds },
      Settlement: { Reimbursement: { householdId, deletedAt: null } },
    },
    select: { settlementId: true },
  });
  const settlementIds = Array.from(new Set(links.map((link) => link.settlementId)));
  if (settlementIds.length === 0) return [];

  const settlements = await prisma.reimbursementSettlement.findMany({
    where: {
      id: { in: settlementIds },
      Reimbursement: { householdId, deletedAt: null },
    },
    select: {
      id: true,
      reimbursementId: true,
      cashAccountId: true,
      transactions: { select: { txRecordId: true } },
    },
  });
  return settlements.map((settlement) => ({
    settlementId: settlement.id,
    reimbursementId: settlement.reimbursementId,
    cashAccountId: settlement.cashAccountId,
    transactionIds: settlement.transactions.map((transaction) => transaction.txRecordId),
  }));
}

async function clearReimbursementSettlements(
  householdId: string,
  settlements: ReimbursementSettlementCleanup[],
  accountsToRecalcBalance: Set<string>,
) {
  for (const settlement of settlements) {
    const reimbursement = await prisma.reimbursement.findFirst({
      where: { id: settlement.reimbursementId, householdId, deletedAt: null },
      select: { advanceAccountId: true },
    });
    if (reimbursement?.advanceAccountId) accountsToRecalcBalance.add(reimbursement.advanceAccountId);
    accountsToRecalcBalance.add(settlement.cashAccountId);

    await prisma.reimbursementSettlement.deleteMany({ where: { id: settlement.settlementId } });

    const remaining = await prisma.reimbursementSettlement.findMany({
      where: {
        reimbursementId: settlement.reimbursementId,
        transactions: { some: { TxRecord: { deletedAt: null } } },
      },
      orderBy: [{ date: "desc" }, { createdAt: "desc" }],
      select: {
        date: true,
        cashAccountId: true,
        cashAccountName: true,
        transactions: {
          where: { TxRecord: { deletedAt: null } },
          orderBy: { createdAt: "asc" },
          take: 1,
          select: { txRecordId: true },
        },
      },
    });
    const latest = remaining[0];
    await prisma.reimbursement.updateMany({
      where: { id: settlement.reimbursementId, householdId, deletedAt: null },
      data: latest
        ? {
            status: ReimbursementStatus.reimbursed,
            reimbursedDate: latest.date,
            cashAccountId: latest.cashAccountId,
            cashAccountName: latest.cashAccountName,
            paymentTxRecordId: latest.transactions[0]?.txRecordId ?? null,
          }
        : {
            status: ReimbursementStatus.pending,
            reimbursedDate: null,
            cashAccountId: null,
            cashAccountName: null,
            paymentTxRecordId: null,
          },
    });
  }
}

async function clearReimbursementPayments(
  householdId: string,
  payments: ReimbursementPaymentCleanup[],
  handledReimbursementIds: Set<string>,
  accountsToRecalcBalance: Set<string>,
) {
  for (const payment of payments) {
    if (handledReimbursementIds.has(payment.reimbursementId)) continue;
    if (payment.advanceAccountId) accountsToRecalcBalance.add(payment.advanceAccountId);
    if (payment.cashAccountId) accountsToRecalcBalance.add(payment.cashAccountId);
    await prisma.reimbursementSettlement.deleteMany({
      where: {
        reimbursementId: payment.reimbursementId,
        transactions: { none: { TxRecord: { deletedAt: null } } },
      },
    });
    await prisma.reimbursement.updateMany({
      where: { id: payment.reimbursementId, householdId, deletedAt: null },
      data: {
        status: ReimbursementStatus.pending,
        reimbursedDate: null,
        cashAccountId: null,
        cashAccountName: null,
        paymentTxRecordId: null,
      },
    });
  }
}

function addOptionalAccountId(targets: InvestmentRecalcTargets, accountId: string | null | undefined) {
  if (accountId) targets.accountsToRecalcBalance.add(accountId);
}

function addFundRecalcTarget(targets: InvestmentRecalcTargets, accountId: string, fundCode: string) {
  const codes = targets.fundAccountsToRecalc.get(accountId) ?? [];
  if (!codes.includes(fundCode)) codes.push(fundCode);
  targets.fundAccountsToRecalc.set(accountId, codes);
}

async function collectFundTransactionRecalcTargetsByEntryIds(
  householdId: string,
  entryIds: string[],
  targets: InvestmentRecalcTargets,
) {
  const ids = Array.from(new Set(entryIds.filter(Boolean)));
  if (ids.length === 0) return;
  // The OR contains 4 `{ in: ids }` clauses (including nested `some` relations),
  // so large batches exceed SQLite's parameter limit. Query in chunks.
  const fundTargets: { fundAccountId: string; fundCode: string }[] = [];
  for (const part of chunk(ids, IN_CHUNK_SIZE)) {
    const rows = await prisma.fundTransaction.findMany({
      where: {
        householdId,
        OR: [
          { id: { in: part } },
          { cashEntryId: { in: part } },
          { cashFlows: { some: { txRecordId: { in: part } } } },
          { EntryBusinessLink: { some: { cashEntryId: { in: part } } } },
        ],
      },
      select: { fundAccountId: true, fundCode: true },
    });
    fundTargets.push(...rows);
  }
  for (const row of fundTargets) {
    addFundRecalcTarget(targets, row.fundAccountId, row.fundCode);
  }
}

/**
 * 场内基金持仓重算目标。
 *
 * 资金腿的 `accountId` 是现金账户，穿不到基金账户，所以只能按「业务行 id / cashEntryId」
 * 反查 `exchange_fund_transactions` 拿到基金账户与证券；删除资金腿时必须这样补上，
 * 否则持仓还停在旧数量（现金腿没了，持仓看起来凭空多出来）。
 */
async function collectExchangeFundRecalcTargetsByEntryIds(
  householdId: string,
  entryIds: string[],
  targets: InvestmentRecalcTargets,
) {
  const ids = Array.from(new Set(entryIds.filter(Boolean)));
  if (ids.length === 0) return;
  for (const part of chunk(ids, IN_CHUNK_SIZE)) {
    const rows = await prisma.exchangeFundTransaction.findMany({
      where: {
        householdId,
        OR: [
          { id: { in: part } },
          { cashEntryId: { in: part } },
          { EntryBusinessLink: { some: { cashEntryId: { in: part } } } },
        ],
      },
      select: { fundAccountId: true, securityId: true },
    });
    for (const row of rows) {
      const set = targets.exchangeFundAccountsToRecalc.get(row.fundAccountId) ?? new Set<string>();
      if (row.securityId) set.add(row.securityId);
      targets.exchangeFundAccountsToRecalc.set(row.fundAccountId, set);
    }
  }
}

function addExchangeFundRecalcTarget(targets: InvestmentRecalcTargets, accountId: string, securityId: string | null | undefined) {
  const set = targets.exchangeFundAccountsToRecalc.get(accountId) ?? new Set<string>();
  if (securityId) set.add(securityId);
  targets.exchangeFundAccountsToRecalc.set(accountId, set);
}

/**
 * 整笔删除范围：这些资金腿属于同一笔独立业务单（基金/保险/理财/债券/存款/贵金属/
 * 股票/场内基金/房产）时，返回该业务单的全部资金腿。删除与撤销删除都以整笔业务单
 * 为单位，不会留下孤儿腿——例如基金买入 200 + 退回 100 两条腿，删任意一条都删两条。
 */
async function collectWholeBusinessLegIds(householdId: string, entryIds: string[]): Promise<string[]> {
  const ids = Array.from(new Set(entryIds.filter(Boolean)));
  if (ids.length === 0) return [];
  const links = await prisma.entryBusinessLink.findMany({
    where: { householdId, deletedAt: null, cashEntryId: { in: ids } },
    select: {
      fundTransactionId: true,
      insuranceTransactionId: true,
      wealthTransactionId: true,
      bondTransactionId: true,
      depositTransactionId: true,
      preciousMetalTransactionId: true,
      stockTransactionId: true,
      exchangeFundTransactionId: true,
      propertyTransactionId: true,
    },
  });
  if (links.length === 0) return [];
  const idsOf = (field: keyof (typeof links)[number]) =>
    Array.from(new Set(links.map((link) => link[field]).filter((id): id is string => Boolean(id))));
  const siblingLinks = await prisma.entryBusinessLink.findMany({
    where: {
      householdId,
      deletedAt: null,
      OR: [
        { fundTransactionId: { in: idsOf("fundTransactionId") } },
        { insuranceTransactionId: { in: idsOf("insuranceTransactionId") } },
        { wealthTransactionId: { in: idsOf("wealthTransactionId") } },
        { bondTransactionId: { in: idsOf("bondTransactionId") } },
        { depositTransactionId: { in: idsOf("depositTransactionId") } },
        { preciousMetalTransactionId: { in: idsOf("preciousMetalTransactionId") } },
        { stockTransactionId: { in: idsOf("stockTransactionId") } },
        { exchangeFundTransactionId: { in: idsOf("exchangeFundTransactionId") } },
        { propertyTransactionId: { in: idsOf("propertyTransactionId") } },
      ],
    },
    select: { cashEntryId: true, CashEntry: { select: { id: true, deletedAt: true } } },
  });
  const legIds: string[] = [];
  for (const row of siblingLinks) {
    if (!row.cashEntryId || !row.CashEntry || row.CashEntry.deletedAt) continue;
    legIds.push(row.cashEntryId);
  }
  return legIds;
}

async function softDeleteIndependentBusinessRecordsByIds(
  ctx: HouseholdContext,
  entryIds: string[],
  targets: InvestmentRecalcTargets,
): Promise<IndependentBusinessDeleteResult> {
  const ids = Array.from(new Set(entryIds.filter(Boolean)));
  const result: IndependentBusinessDeleteResult = {
    deletedCount: 0,
    deletedEntryIds: [],
    removedEntryIds: [],
    touchedInvestment: false,
  };
  if (ids.length === 0) return result;

  const deletedAt = new Date();
  const pushRemovedIds = (businessId: string, cashEntryId?: string | null) => {
    result.deletedEntryIds.push(businessId);
    result.removedEntryIds.push(businessId);
    if (cashEntryId) result.removedEntryIds.push(cashEntryId);
  };

  const fundRows = await prisma.fundTransaction.findMany({
    where: {
      householdId: ctx.householdId,
      deletedAt: null,
      OR: [{ id: { in: ids } }, { cashEntryId: { in: ids } }],
    },
    select: { id: true, cashEntryId: true, fundAccountId: true, cashAccountId: true, fundCode: true },
  });
  for (const row of fundRows) {
    const updated = await prisma.fundTransaction.updateMany({
      where: { id: row.id, householdId: ctx.householdId, deletedAt: null },
      data: { deletedAt },
    });
    if (updated.count === 0) continue;
    result.deletedCount += updated.count;
    result.touchedInvestment = true;
    pushRemovedIds(row.id, row.cashEntryId);
    addOptionalAccountId(targets, row.fundAccountId);
    addOptionalAccountId(targets, row.cashAccountId);
    addFundRecalcTarget(targets, row.fundAccountId, row.fundCode);
  }

  const insuranceRows = await prisma.insuranceTransaction.findMany({
    where: {
      householdId: ctx.householdId,
      deletedAt: null,
      OR: [{ id: { in: ids } }, { cashEntryId: { in: ids } }],
    },
    select: { id: true, cashEntryId: true, accountId: true, cashAccountId: true },
  });
  for (const row of insuranceRows) {
    const updated = await prisma.insuranceTransaction.updateMany({
      where: { id: row.id, householdId: ctx.householdId, deletedAt: null },
      data: { deletedAt },
    });
    if (updated.count === 0) continue;
    result.deletedCount += updated.count;
    result.touchedInvestment = true;
    pushRemovedIds(row.id, row.cashEntryId);
    addOptionalAccountId(targets, row.accountId);
    addOptionalAccountId(targets, row.cashAccountId);
    targets.wealthAccountsToRecalc.add(row.accountId);
  }

  const wealthRows = await prisma.wealthTransaction.findMany({
    where: {
      householdId: ctx.householdId,
      deletedAt: null,
      OR: [{ id: { in: ids } }, { cashEntryId: { in: ids } }],
    },
    select: { id: true, cashEntryId: true, accountId: true, cashAccountId: true },
  });
  for (const row of wealthRows) {
    const updated = await prisma.wealthTransaction.updateMany({
      where: { id: row.id, householdId: ctx.householdId, deletedAt: null },
      data: { deletedAt },
    });
    if (updated.count === 0) continue;
    result.deletedCount += updated.count;
    result.touchedInvestment = true;
    pushRemovedIds(row.id, row.cashEntryId);
    addOptionalAccountId(targets, row.accountId);
    addOptionalAccountId(targets, row.cashAccountId);
  }

  const bondRows = await prisma.bondTransaction.findMany({
    where: {
      householdId: ctx.householdId,
      deletedAt: null,
      OR: [{ id: { in: ids } }, { cashEntryId: { in: ids } }],
    },
    select: {
      id: true,
      cashEntryId: true,
      accountId: true,
      cashAccountId: true,
      action: true,
      instrumentKind: true,
      sourceBondTransactionId: true,
    },
  });
  // 受影响的存单：删买入行＝该存单本身；删付息/赎回/核销子行＝所属存单。
  // 计划行（bondm_/bondi_<存单id>）以存单为真源，删除后必须重算，否则
  // 撤销赎回时计划行金额不会回补、删存单时计划行会空挂。
  const affectedBondLotIds = new Set<string>();
  // 逆回购：借出行就是存单，回款是它的 redeem 子行。删存单必须连子行一起删，
  // 否则回款行会残留成「指向已删存单」的孤儿（明细里还看得见一笔回款）。
  const repoSoldLotIds: string[] = [];
  for (const row of bondRows) {
    const updated = await prisma.bondTransaction.updateMany({
      where: { id: row.id, householdId: ctx.householdId, deletedAt: null },
      data: { deletedAt },
    });
    if (updated.count === 0) continue;
    result.deletedCount += updated.count;
    result.touchedInvestment = true;
    pushRemovedIds(row.id, row.cashEntryId);
    addOptionalAccountId(targets, row.accountId);
    addOptionalAccountId(targets, row.cashAccountId);
    targets.wealthAccountsToRecalc.add(row.accountId);
    if (row.action === "buy") {
      affectedBondLotIds.add(row.id);
      if (row.instrumentKind === "repo") repoSoldLotIds.push(row.id);
    } else if (row.sourceBondTransactionId) {
      affectedBondLotIds.add(row.sourceBondTransactionId);
    }
  }
  // 逆回购存单被删：它的回款/利息/核销子行一并软删，避免留下孤儿行。
  // 子行自己的现金分录通过 removedEntryIds 交回 softDeleteEntriesByIds 统一软删
  // （那一层才持有余额增量表）。
  if (repoSoldLotIds.length > 0) {
    const childRows = await prisma.bondTransaction.findMany({
      where: {
        householdId: ctx.householdId,
        deletedAt: null,
        sourceBondTransactionId: { in: repoSoldLotIds },
      },
      select: { id: true, cashEntryId: true, accountId: true, cashAccountId: true },
    });
    for (const child of childRows) {
      const updated = await prisma.bondTransaction.updateMany({
        where: { id: child.id, householdId: ctx.householdId, deletedAt: null },
        data: { deletedAt },
      });
      if (updated.count === 0) continue;
      result.deletedCount += updated.count;
      result.touchedInvestment = true;
      pushRemovedIds(child.id, child.cashEntryId);
      addOptionalAccountId(targets, child.accountId);
      addOptionalAccountId(targets, child.cashAccountId);
      targets.wealthAccountsToRecalc.add(child.accountId);
    }
  }
  if (affectedBondLotIds.size > 0) {
    // ensureBondPlansForLot 自己判：存单还在→按剩余本金刷新；存单已删/已了结→标完成。
    const { ensureBondPlansForLot } = await import("@/lib/server/bond-plan-tasks");
    for (const lotId of affectedBondLotIds) {
      await ensureBondPlansForLot({ householdId: ctx.householdId, lotId }).catch(
        logger.catchLog("刷新债券计划行失败", "entry-delete.ts"),
      );
    }
  }

  const depositRows = await prisma.depositTransaction.findMany({
    where: {
      householdId: ctx.householdId,
      deletedAt: null,
      OR: [{ id: { in: ids } }, { cashEntryId: { in: ids } }],
    },
    select: { id: true, cashEntryId: true, accountId: true, cashAccountId: true },
  });
  for (const row of depositRows) {
    const updated = await prisma.depositTransaction.updateMany({
      where: { id: row.id, householdId: ctx.householdId, deletedAt: null },
      data: { deletedAt },
    });
    if (updated.count === 0) continue;
    result.deletedCount += updated.count;
    result.touchedInvestment = true;
    pushRemovedIds(row.id, row.cashEntryId);
    addOptionalAccountId(targets, row.accountId);
    addOptionalAccountId(targets, row.cashAccountId);
  }

  const metalRows = await prisma.preciousMetalTransaction.findMany({
    where: {
      householdId: ctx.householdId,
      deletedAt: null,
      OR: [{ id: { in: ids } }, { cashEntryId: { in: ids } }],
    },
    select: { id: true, cashEntryId: true, accountId: true, cashAccountId: true },
  });
  for (const row of metalRows) {
    const updated = await prisma.preciousMetalTransaction.updateMany({
      where: { id: row.id, householdId: ctx.householdId, deletedAt: null },
      data: { deletedAt },
    });
    if (updated.count === 0) continue;
    result.deletedCount += updated.count;
    result.touchedInvestment = true;
    pushRemovedIds(row.id, row.cashEntryId);
    addOptionalAccountId(targets, row.accountId);
    addOptionalAccountId(targets, row.cashAccountId);
    targets.metalAccountsToRecalc.add(row.accountId);
  }

  const stockRows = await prisma.stockTransaction.findMany({
    where: {
      householdId: ctx.householdId,
      deletedAt: null,
      OR: [{ id: { in: ids } }, { cashEntryId: { in: ids } }],
    },
    select: { id: true, cashEntryId: true, stockAccountId: true, cashAccountId: true },
  });
  for (const row of stockRows) {
    const updated = await prisma.stockTransaction.updateMany({
      where: { id: row.id, householdId: ctx.householdId, deletedAt: null },
      data: { deletedAt },
    });
    if (updated.count === 0) continue;
    result.deletedCount += updated.count;
    result.touchedInvestment = true;
    pushRemovedIds(row.id, row.cashEntryId);
    addOptionalAccountId(targets, row.stockAccountId);
    addOptionalAccountId(targets, row.cashAccountId);
    targets.stockAccountsToRecalc.add(row.stockAccountId);
  }

  // 场内基金：不产生现金腿的动作（份额拆分/合并）也可能单独存在，
  // 所以除了 cashEntryId，还要按业务 id 命中。
  const exchangeFundRows = await prisma.exchangeFundTransaction.findMany({
    where: {
      householdId: ctx.householdId,
      deletedAt: null,
      OR: [{ id: { in: ids } }, { cashEntryId: { in: ids } }],
    },
    select: { id: true, cashEntryId: true, fundAccountId: true, cashAccountId: true, securityId: true },
  });
  for (const row of exchangeFundRows) {
    const updated = await prisma.exchangeFundTransaction.updateMany({
      where: { id: row.id, householdId: ctx.householdId, deletedAt: null },
      data: { deletedAt },
    });
    if (updated.count === 0) continue;
    result.deletedCount += updated.count;
    result.touchedInvestment = true;
    pushRemovedIds(row.id, row.cashEntryId);
    addOptionalAccountId(targets, row.fundAccountId);
    addOptionalAccountId(targets, row.cashAccountId);
    addExchangeFundRecalcTarget(targets, row.fundAccountId, row.securityId);
  }

  const propertyRows = await prisma.propertyTransaction.findMany({
    where: {
      householdId: ctx.householdId,
      deletedAt: null,
      OR: [{ id: { in: ids } }, { cashEntryId: { in: ids } }],
    },
    select: { id: true, cashEntryId: true, accountId: true, cashAccountId: true, propertyAssetId: true },
  });
  for (const row of propertyRows) {
    const updated = await prisma.propertyTransaction.updateMany({
      where: { id: row.id, householdId: ctx.householdId, deletedAt: null },
      data: { deletedAt },
    });
    if (updated.count === 0) continue;
    result.deletedCount += updated.count;
    result.touchedInvestment = true;
    pushRemovedIds(row.id, row.cashEntryId);
    addOptionalAccountId(targets, row.accountId);
    addOptionalAccountId(targets, row.cashAccountId);
    targets.propertyAssetIdsToRecalc.add(row.propertyAssetId);
  }

  const independentBusinessIds = result.deletedEntryIds;
  const removedCashEntryIds = result.removedEntryIds.filter((id) => !independentBusinessIds.includes(id));

  // One updateMany used to combine 8 business-side `in` clauses with 1 cash-side
  // `in` clause, exceeding SQLite's parameter limit for large batches. Split
  // them into separate chunked passes. Setting the same deletedAt is idempotent,
  // so any cross-chunk overlap costs nothing.
  const businessLinkWhere = (ids: string[]): Prisma.EntryBusinessLinkWhereInput => ({
    householdId: ctx.householdId,
    deletedAt: null,
    OR: [
      { businessEntryId: { in: ids } },
      { fundTransactionId: { in: ids } },
      { insuranceTransactionId: { in: ids } },
      { wealthTransactionId: { in: ids } },
      { depositTransactionId: { in: ids } },
      { preciousMetalTransactionId: { in: ids } },
      { stockTransactionId: { in: ids } },
      { exchangeFundTransactionId: { in: ids } },
      { propertyTransactionId: { in: ids } },
    ],
  });
  for (const part of chunk(independentBusinessIds, IN_CHUNK_SIZE)) {
    await prisma.entryBusinessLink.updateMany({ where: businessLinkWhere(part), data: { deletedAt } });
  }
  for (const part of chunk(removedCashEntryIds, IN_CHUNK_SIZE)) {
    await prisma.entryBusinessLink.updateMany({
      where: { householdId: ctx.householdId, deletedAt: null, cashEntryId: { in: part } },
      data: { deletedAt },
    });
  }

  result.deletedEntryIds = Array.from(new Set(result.deletedEntryIds));
  result.removedEntryIds = Array.from(new Set(result.removedEntryIds));
  return result;
}

/**
 * 「生息 + 取息」两条腿必须成对删除。
 *
 * 存款/债券的付息一次落**两条**账（见 deposit-auto-maturity.ts / bond-auto-interest.ts）：
 *   生息 income   —— 利息在存款/债券账户里生出来，同时落一条业务行；
 *   取息 transfer —— 同一笔钱转到买入时的资金来源账户，只是普通转账，**不落业务行**。
 * 而存款/债券视图的「明细」都只渲染业务行，所以取息腿在视图里根本看不到。
 * 用户在「删除所有交易」时只会选中生息那条，取息就成了孤儿：账户余额被算成
 * −利息（余额变负），用户在视图里又找不到它去删。
 *
 * 这里按计划行（depi_/bondi_<存单id>）+ 同付息日把配对腿一并纳入删除范围。
 * 没有计划行归属的记录（纯手工录入、不挂计划任务）不参与配对，行为保持原样。
 */
const PAYOUT_PAIR_PLAN_SOURCES = [
  { source: "deposit", planPrefix: "depi_" },
  { source: TRANSACTION_SOURCE_BOND, planPrefix: "bondi_" },
  { source: "deposit", planPrefix: "depa_" },
  { source: TRANSACTION_SOURCE_BOND, planPrefix: "bonda_" },
] as const;

async function collectPayoutPairEntryIds(householdId: string, entryIds: string[]): Promise<string[]> {
  if (entryIds.length === 0) return [];
  const seeds = await prisma.txRecord.findMany({
    where: {
      id: { in: entryIds },
      householdId,
      deletedAt: null,
      type: TransactionType.income,
      OR: PAYOUT_PAIR_PLAN_SOURCES.map(({ source, planPrefix }) => ({
        source,
        regularInvestPlanId: { startsWith: planPrefix },
      })),
    },
    select: { source: true, regularInvestPlanId: true, date: true },
  });
  if (seeds.length === 0) return [];

  const pairIds = new Set<string>();
  for (const seed of seeds) {
    if (!seed.source || !seed.regularInvestPlanId || !seed.date) continue;
    const dayStart = new Date(seed.date);
    dayStart.setHours(0, 0, 0, 0);
    const payoutPlanIds = seed.regularInvestPlanId.startsWith("depa_")
      ? [seed.regularInvestPlanId.replace(/^depa_/, "depi_")]
      : seed.regularInvestPlanId.startsWith("bonda_")
        ? [seed.regularInvestPlanId.replace(/^bonda_/, "bondi_")]
        : [seed.regularInvestPlanId];
    const pairs = await prisma.txRecord.findMany({
      where: {
        householdId,
        deletedAt: null,
        type: TransactionType.transfer,
        source: seed.source,
        regularInvestPlanId: { in: payoutPlanIds },
        date: { gte: dayStart, lt: new Date(dayStart.getTime() + 24 * 60 * 60 * 1000) },
      },
      select: { id: true },
    });
    for (const pair of pairs) pairIds.add(pair.id);
  }
  return Array.from(pairIds).filter((id) => !entryIds.includes(id));
}

async function detachLegacyCombinedBusinessEntry(txRecord: TxRecord) {
  const businessAccount = businessAccountSnapshotOf(txRecord);
  if (!businessAccount.id) return false;

  await prisma.txRecord.update({
    where: { id: txRecord.id },
    data: {
      accountId: businessAccount.id,
      accountName: businessAccount.name || txRecord.accountName,
      toAccountId: null,
      toAccountName: null,
    },
  });
  const links = await prisma.entryBusinessLink.findMany({
    where: { cashEntryId: txRecord.id, businessEntryId: txRecord.id, deletedAt: null },
    select: { id: true, metadata: true },
  });
  for (const link of links) {
    await prisma.entryBusinessLink.update({
      where: { id: link.id },
      data: {
        cashEntryId: null,
        note: "Cash side detached; business detail kept",
        metadata: mergeEntryBusinessLinkMetadata(link.metadata, { cashDetached: true }),
      },
    });
  }
  return true;
}

async function detachCashSideBusinessLinks(txRecord: TxRecord) {
  const links = await prisma.entryBusinessLink.findMany({
    where: { cashEntryId: txRecord.id, deletedAt: null },
    select: { id: true, businessEntryId: true, metadata: true },
  });
  const detachedLinks = links.filter((link) => link.businessEntryId !== txRecord.id);
  for (const link of detachedLinks) {
    await prisma.entryBusinessLink.update({
      where: { id: link.id },
      data: {
        cashEntryId: null,
        note: "Cash side detached; business detail kept",
        metadata: mergeEntryBusinessLinkMetadata(link.metadata, {
          cashDetached: true,
          detachedCashEntryId: txRecord.id,
        }),
      },
    });
  }
  return detachedLinks.length > 0;
}

async function detachBusinessSideBusinessLinks(txRecord: TxRecord) {
  const links = await prisma.entryBusinessLink.findMany({
    where: { businessEntryId: txRecord.id, deletedAt: null },
    select: { id: true, cashEntryId: true, metadata: true },
  });
  const detachedLinks = links.filter((link) => link.cashEntryId !== txRecord.id);
  for (const link of detachedLinks) {
    await prisma.entryBusinessLink.update({
      where: { id: link.id },
      data: {
        businessEntryId: null,
        fundTransactionId: null,
        insuranceTransactionId: null,
        wealthTransactionId: null,
        bondTransactionId: null,
        depositTransactionId: null,
        preciousMetalTransactionId: null,
        stockTransactionId: null,
        exchangeFundTransactionId: null,
        propertyTransactionId: null,
        note: "Business side detached; cash detail kept",
        metadata: mergeEntryBusinessLinkMetadata(link.metadata, {
          businessDetached: true,
          detachedBusinessEntryId: txRecord.id,
        }),
      },
    });
  }
  return detachedLinks.length > 0;
}

export async function softDeleteEntriesByIds(
  ctx: HouseholdContext,
  entryIds: string[],
  label?: string,
  options: EntryDeleteOptions = {},
): Promise<EntryDeleteResult> {
  const requestedIds = Array.from(new Set(entryIds.filter(Boolean)));
  if (requestedIds.length === 0) {
    return { deletedCount: 0, keptBusinessCount: 0, deletedEntryIds: [], removedEntryIds: [], accountIds: [] };
  }

  const reimbursementSettlements = await findReimbursementSettlementCleanup(ctx.householdId, requestedIds);
  const reimbursementPayments = await findReimbursementPaymentCleanup(ctx.householdId, requestedIds);
  const settlementTransactionIds = reimbursementSettlements.flatMap((settlement) => settlement.transactionIds);
  // 存款/债券付息的「生息 + 取息」两条腿成对删除（取息腿在视图里不可见，详见
  // collectPayoutPairEntryIds 注释）。配对腿并进 ids 后走完全相同的删除路径，
  // 因此余额增量、撤销快照、重算目标都自动覆盖它。
  const payoutPairIds = await collectPayoutPairEntryIds(ctx.householdId, [
    ...requestedIds,
    ...settlementTransactionIds,
  ]).catch((error) => {
    logger.catchLog("收集付息配对记录失败", "entry-delete.ts")(error);
    return [] as string[];
  });
  const baseIds = Array.from(new Set([...requestedIds, ...settlementTransactionIds, ...payoutPairIds]));
  // 整笔语义（2026-10-17 用户规则）：删除任一资金腿时，把同一业务单的其余资金腿一并
  // 纳入，避免「买入腿删了、退款腿还挂在资金账户里」这种孤儿。keepBusiness 只动选中腿。
  const wholeBusinessLegIds = options.linkedAction === "keepBusiness"
    ? []
    : await collectWholeBusinessLegIds(ctx.householdId, baseIds).catch((error) => {
        logger.catchLog("收集整笔业务资金腿失败", "entry-delete.ts")(error);
        return [] as string[];
      });
  const primaryIds = Array.from(new Set([...baseIds, ...wholeBusinessLegIds]));
  // 券包抵扣的第二条腿（source=voucher，由转账 / 代付生成）随主交易一并删除，
  // 避免主交易删掉后券包 income 成为孤儿继续计入余额。支出自 2026-11-21 起不再生成该腿。
  const voucherLegs = await prisma.txRecord.findMany({
    where: {
      householdId: ctx.householdId,
      source: "voucher",
      voucherSourceEntryId: { in: primaryIds },
      deletedAt: null,
    },
    select: { id: true },
  });
  const ids = Array.from(new Set([...primaryIds, ...voucherLegs.map((leg) => leg.id)]));
  const undo = await prepareEntryUndo(prisma, ctx.householdId, ids);
  let deletedCount = 0;
  let keptBusinessCount = 0;
  const deletedEntryIds: string[] = [];
  const removedEntryIds: string[] = [];
  const fundAccountsToRecalc = new Map<string, string[]>();
  const metalAccountsToRecalc = new Set<string>();
  const stockAccountsToRecalc = new Set<string>();
  const exchangeFundAccountsToRecalc = new Map<string, Set<string>>();
  const wealthAccountsToRecalc = new Set<string>();
  const propertyAssetIdsToRecalc = new Set<string>();
  const accountsToRecalcBalance = new Set<string>();
  const balanceChangesByEntryId = new Map<string, EntryBalanceChange>();
  const changedFundEntryIds: string[] = [];
  const processedInstallmentPlanIds = new Set<string>();
  let touchedInvestment = false;

  for (const entryId of ids) {
    const txRecord = await prisma.txRecord.findUnique({ where: { id: entryId } });
    if (!txRecord) continue;
    if (txRecord.deletedAt) continue;
    // 「对账」锁定的记录不可删除：路由层对显式选择已返回 ENTRY_RECONCILED，
    // 这里兜住「删除范围扩展」带进来的锁定行（付息配对腿 / 报销结算 / 关联业务行），
    // 避免它们被间接删掉。解除对账后才能再删。
    if (txRecord.reconciledAt) continue;
    if (!isAdmin(ctx.user) && txRecord.householdId && txRecord.householdId !== ctx.householdId) continue;
    balanceChangesByEntryId.set(txRecord.id, { entryId: txRecord.id, previous: txRecord });
    await upsertLegacyCombinedEntryBusinessLink(prisma, txRecord).catch(
      logger.catchLog("同步交易业务关联失败", "entry-delete.ts"),
    );
    const keepBusinessImpacts = options.linkedAction === "keepBusiness"
      ? await listEntryBusinessDeleteImpacts(ctx, [txRecord.id]).catch(() => [])
      : [];
    const hasLegacyCombinedBusiness = keepBusinessImpacts.some((impact) => impact.legacyCombinedRecord);
    if (hasLegacyCombinedBusiness) {
      if (await detachLegacyCombinedBusinessEntry(txRecord)) {
        keptBusinessCount++;
        removedEntryIds.push(txRecord.id);
        changedFundEntryIds.push(txRecord.id);
        if (txRecord.type === "investment" || txRecord.fundProductType) touchedInvestment = true;
        collectInvestmentRecalcTargets(txRecord, {
          accountsToRecalcBalance,
          fundAccountsToRecalc,
          metalAccountsToRecalc,
          stockAccountsToRecalc,
          exchangeFundAccountsToRecalc,
          wealthAccountsToRecalc,
          propertyAssetIdsToRecalc,
        });
        const businessAccount = businessAccountSnapshotOf(txRecord);
        if (businessAccount.id) accountsToRecalcBalance.add(businessAccount.id);
        continue;
      }
    }
    if (options.linkedAction === "keepBusiness" && keepBusinessImpacts.length > 0) {
      const selectedAsBusiness = keepBusinessImpacts.some((impact) => impact.selectedSide === "business");
      if (selectedAsBusiness) await detachBusinessSideBusinessLinks(txRecord);
      else await detachCashSideBusinessLinks(txRecord);
    }

    const installmentPlan = await prisma.creditCardInstallmentPlan.findFirst({
      where: {
        householdId: ctx.householdId,
        OR: [
          { sourceEntryId: txRecord.id },
          ...(txRecord.creditCardInstallmentPlanId ? [{ id: txRecord.creditCardInstallmentPlanId }] : []),
        ],
      },
      select: { id: true, accountId: true },
    });

    // 期供行（payment / fee）允许「只删这一期」：账单视图里一期就是一个金额，
    // 删掉它不该把同一条计划的历史各期一起抹掉。只有删到计划来源（原消费记录、
    // 账单分期调整行）时才连坐整条计划 —— 来源没了，计划本身就不成立。
    const isSingleInstallmentRow =
      Boolean(installmentPlan) &&
      txRecord.creditCardInstallmentPlanId === installmentPlan?.id &&
      (txRecord.installmentRole === "payment" || txRecord.installmentRole === "fee");

    let deletedWithInstallmentPlan = false;
    if (installmentPlan && !isSingleInstallmentRow && !processedInstallmentPlanIds.has(installmentPlan.id)) {
      processedInstallmentPlanIds.add(installmentPlan.id);
      const deletedAt = new Date();
      const relatedRecords = await prisma.txRecord.findMany({
        where: {
          householdId: ctx.householdId,
          creditCardInstallmentPlanId: installmentPlan.id,
          deletedAt: null,
        },
        select: BALANCE_ENTRY_SELECT,
      });
      for (const record of relatedRecords) {
        balanceChangesByEntryId.set(record.id, { entryId: record.id, previous: record });
      }
      const related = await prisma.txRecord.updateMany({
        where: {
          householdId: ctx.householdId,
          creditCardInstallmentPlanId: installmentPlan.id,
          deletedAt: null,
        },
        data: { deletedAt },
      });
      await prisma.creditCardInstallmentPlan.update({
        where: { id: installmentPlan.id },
        data: { status: "cancelled" },
      });
      for (const record of relatedRecords) {
        deletedEntryIds.push(record.id);
        removedEntryIds.push(record.id);
      }
      accountsToRecalcBalance.add(installmentPlan.accountId);
      deletedCount += related.count;
      deletedWithInstallmentPlan = txRecord.creditCardInstallmentPlanId === installmentPlan.id;
    }

    if (!deletedWithInstallmentPlan) {
      await prisma.txRecord.update({
        where: { id: txRecord.id },
        data: { deletedAt: new Date() },
      });
      deletedCount++;
      deletedEntryIds.push(txRecord.id);
      removedEntryIds.push(txRecord.id);
    }

    changedFundEntryIds.push(txRecord.id);
    if (txRecord.type === "investment" || txRecord.fundProductType) touchedInvestment = true;
    collectInvestmentRecalcTargets(txRecord, {
      accountsToRecalcBalance,
      fundAccountsToRecalc,
      metalAccountsToRecalc,
      stockAccountsToRecalc,
      exchangeFundAccountsToRecalc,
      wealthAccountsToRecalc,
      propertyAssetIdsToRecalc,
    });

  }

  if (options.linkedAction !== "keepBusiness") {
    const independentDelete = await softDeleteIndependentBusinessRecordsByIds(ctx, ids, {
      accountsToRecalcBalance,
      fundAccountsToRecalc,
      metalAccountsToRecalc,
      stockAccountsToRecalc,
      exchangeFundAccountsToRecalc,
      wealthAccountsToRecalc,
      propertyAssetIdsToRecalc,
    });
    deletedCount += independentDelete.deletedCount;
    deletedEntryIds.push(...independentDelete.deletedEntryIds);
    removedEntryIds.push(...independentDelete.removedEntryIds);
    if (independentDelete.touchedInvestment) touchedInvestment = true;

    // 级联出来的子行资金分录：独立业务删除只软删业务行，把子行的 cashEntryId 记进
    // removedEntryIds，但子行的 TxRecord 不在请求 id 里，没人删它，会留下不挂业务的
    // 孤儿流水继续计入余额（逆回购：删借出后回款行还在，资金账户虚增本金+利息）。
    // 这里把这些 TxRecord 一并软删并记入余额增量，撤销快照仍按请求范围保存。
    for (const cascadeEntryId of independentDelete.removedEntryIds) {
      if (balanceChangesByEntryId.has(cascadeEntryId)) continue;
      const record = await prisma.txRecord.findUnique({ where: { id: cascadeEntryId } });
      if (!record || record.deletedAt) continue;
      // 对账锁定的行不跟随父级删除，与主流程同一口径。
      if (record.reconciledAt) continue;
      if (!isAdmin(ctx.user) && record.householdId && record.householdId !== ctx.householdId) continue;
      balanceChangesByEntryId.set(record.id, { entryId: record.id, previous: record });
      await prisma.txRecord.update({ where: { id: record.id }, data: { deletedAt: new Date() } });
      deletedCount++;
      deletedEntryIds.push(record.id);
      touchedInvestment = true;
      collectInvestmentRecalcTargets(record, {
        accountsToRecalcBalance,
        fundAccountsToRecalc,
        metalAccountsToRecalc,
        stockAccountsToRecalc,
        exchangeFundAccountsToRecalc,
        wealthAccountsToRecalc,
        propertyAssetIdsToRecalc,
      });
    }
  }

  if (reimbursementSettlements.length > 0 && deletedCount > 0) {
    await clearReimbursementSettlements(ctx.householdId, reimbursementSettlements, accountsToRecalcBalance);
  }
  if (reimbursementPayments.length > 0 && deletedCount > 0) {
    await clearReimbursementPayments(
      ctx.householdId,
      reimbursementPayments,
      new Set(reimbursementSettlements.map((settlement) => settlement.reimbursementId)),
      accountsToRecalcBalance,
    );
  }

  if (changedFundEntryIds.length > 0) {
    await syncFundTransactionsFromTxRecords(changedFundEntryIds).catch(logger.catchLog("同步基金业务单失败", "entry-delete.ts"));
    for (const id of changedFundEntryIds) {
      await syncIndependentBusinessTransactionFromTxRecord(prisma, { businessEntryId: id }).catch(
        logger.catchLog("同步独立业务单失败", "entry-delete.ts"),
      );
    }
  }
  await collectFundTransactionRecalcTargetsByEntryIds(
    ctx.householdId,
    [...changedFundEntryIds, ...deletedEntryIds, ...removedEntryIds],
    {
      accountsToRecalcBalance,
      fundAccountsToRecalc,
      metalAccountsToRecalc,
      stockAccountsToRecalc,
      exchangeFundAccountsToRecalc,
      wealthAccountsToRecalc,
      propertyAssetIdsToRecalc,
    },
  ).catch(logger.catchLog("收集基金重算目标失败", "entry-delete.ts"));
  await collectExchangeFundRecalcTargetsByEntryIds(
    ctx.householdId,
    [...changedFundEntryIds, ...deletedEntryIds, ...removedEntryIds],
    {
      accountsToRecalcBalance,
      fundAccountsToRecalc,
      metalAccountsToRecalc,
      stockAccountsToRecalc,
      exchangeFundAccountsToRecalc,
      wealthAccountsToRecalc,
      propertyAssetIdsToRecalc,
    },
  ).catch(logger.catchLog("收集场内基金重算目标失败", "entry-delete.ts"));
  for (const [accountId, fundCodes] of fundAccountsToRecalc) {
    await recalcFundPositions(accountId, fundCodes).catch(logger.catchLog("操作失败", "entry-delete.ts"));
  }
  for (const accountId of metalAccountsToRecalc) {
    await recalcPreciousMetalPositions(accountId).catch(logger.catchLog("操作失败", "entry-delete.ts"));
  }
  for (const accountId of stockAccountsToRecalc) {
    await recalcStockPositions(accountId).catch(logger.catchLog("股票持仓重算失败", "entry-delete.ts"));
  }
  for (const [accountId, securityIds] of exchangeFundAccountsToRecalc) {
    const ids = Array.from(securityIds);
    await recalcExchangeFundPositions(accountId, ids.length > 0 ? ids : undefined).catch(
      logger.catchLog("场内基金持仓重算失败", "entry-delete.ts"),
    );
  }
  for (const accountId of wealthAccountsToRecalc) {
    await recalcWealthPositions(accountId).catch(logger.catchLog("理财持仓收益重算失败", "entry-delete.ts"));
  }
  await recalcPropertyAssetsFromTransactions(prisma, {
    householdId: ctx.householdId,
    propertyAssetIds: Array.from(propertyAssetIdsToRecalc),
  }).catch(logger.catchLog("房产资产重算失败", "entry-delete.ts"));
  await applyEntryChangesToAccountBalances(Array.from(balanceChangesByEntryId.values())).catch(
    logger.catchLog("更新账户余额失败", "entry-delete.ts"),
  );
  await invalidateCreditCardCycleCacheForAccountIds(accountsToRecalcBalance).catch(
    logger.catchLog("信用卡账单缓存失效失败", "entry-delete.ts"),
  );

  if (deletedCount > 0) {
    await saveEntryUndo(
      prisma,
      ctx,
      undo,
      deletedCount > 1 ? "batch_delete" : "delete",
      label ?? (deletedCount > 1 ? `批量删除 ${deletedCount} 条明细` : "删除明细"),
    );
    if (touchedInvestment) revalidateAfterInvestChange();
    else revalidateAfterTxChange();
  } else if (keptBusinessCount > 0) {
    await saveEntryUndo(
      prisma,
      ctx,
      undo,
      keptBusinessCount > 1 ? "batch_delete" : "delete",
      label ?? (keptBusinessCount > 1 ? `移除 ${keptBusinessCount} 条资金流水并保留业务明细` : "移除资金流水并保留业务明细"),
    );
    if (touchedInvestment) revalidateAfterInvestChange();
    else revalidateAfterTxChange();
  }

  return {
    deletedCount,
    keptBusinessCount,
    deletedEntryIds: Array.from(new Set(deletedEntryIds)),
    removedEntryIds: Array.from(new Set(removedEntryIds)),
    accountIds: Array.from(accountsToRecalcBalance),
  };
}
