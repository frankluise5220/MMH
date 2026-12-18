import { FundSubtype, Prisma, TransactionType } from "@prisma/client";

import { prisma } from "@/lib/db/prisma";
import { logger } from "@/lib/logger";
import { toNumber } from "@/lib/date-utils";
import { calculateWealthCashDividendProfit } from "@/lib/wealth-position";
import {
  classifyEntryBusinessType,
  upsertEntryBusinessCashFlowLink,
  type EntryBusinessType,
} from "@/lib/server/entry-business-link";

type TxClient = Prisma.TransactionClient | typeof prisma;

function normalSubtype(value: unknown): FundSubtype {
  return Object.values(FundSubtype).includes(value as FundSubtype) ? (value as FundSubtype) : FundSubtype.buy;
}

function isCashInSubtype(subtype: FundSubtype) {
  return subtype === FundSubtype.redeem || subtype === FundSubtype.switch_out || subtype === FundSubtype.dividend_cash;
}

function businessAccountIdOf(entry: { accountId: string; toAccountId?: string | null }, subtype: FundSubtype) {
  return isCashInSubtype(subtype) ? entry.accountId : entry.toAccountId ?? entry.accountId;
}

function fallbackCashAccountIdOf(entry: { accountId: string; toAccountId?: string | null }, subtype: FundSubtype) {
  if (isCashInSubtype(subtype)) return entry.toAccountId ?? null;
  return entry.toAccountId ? entry.accountId : null;
}

async function softDeleteIndependentBusinessProjection(client: TxClient, entryId: string) {
  const deletedAt = new Date();
  await Promise.all([
    client.insuranceTransaction.updateMany({ where: { id: entryId, deletedAt: null }, data: { deletedAt } }),
    client.wealthTransaction.updateMany({ where: { id: entryId, deletedAt: null }, data: { deletedAt } }),
    client.bondTransaction.updateMany({ where: { id: entryId, deletedAt: null }, data: { deletedAt } }),
    client.depositTransaction.updateMany({ where: { id: entryId, deletedAt: null }, data: { deletedAt } }),
    client.preciousMetalTransaction.updateMany({ where: { id: entryId, deletedAt: null }, data: { deletedAt } }),
    client.stockTransaction.updateMany({ where: { id: entryId, deletedAt: null }, data: { deletedAt } }),
    client.exchangeFundTransaction.updateMany({ where: { id: entryId, deletedAt: null }, data: { deletedAt } }),
    client.propertyTransaction.updateMany({ where: { id: entryId, deletedAt: null }, data: { deletedAt } }),
    client.entryBusinessLink.updateMany({
      where: {
        deletedAt: null,
        OR: [
          { businessEntryId: entryId },
          { insuranceTransactionId: entryId },
          { wealthTransactionId: entryId },
          { bondTransactionId: entryId },
          { depositTransactionId: entryId },
          { preciousMetalTransactionId: entryId },
          { stockTransactionId: entryId },
          { exchangeFundTransactionId: entryId },
          { propertyTransactionId: entryId },
        ],
      },
      data: { deletedAt },
    }),
  ]);
}

export async function syncIndependentBusinessTransactionFromTxRecord(
  client: TxClient,
  params: {
    businessEntryId: string;
    cashEntryId?: string | null;
  },
) {
  const entry = await client.txRecord.findUnique({
    where: { id: params.businessEntryId },
  });
  if (!entry || !entry.householdId) return null;

  const businessType = classifyEntryBusinessType(entry);
  if (entry.type !== TransactionType.investment || !businessType) {
    await softDeleteIndependentBusinessProjection(client, entry.id);
    return null;
  }

  const cashEntry = params.cashEntryId
    ? await client.txRecord.findUnique({
        where: { id: params.cashEntryId },
        select: { id: true, accountId: true, date: true, amount: true },
      })
    : null;

  const subtype = normalSubtype(entry.fundSubtype);
  const businessAccountId = businessAccountIdOf(entry, subtype);
  const cashAccountId = cashEntry?.accountId ?? fallbackCashAccountIdOf(entry, subtype);
  const cashEntryId = cashEntry?.id ?? entry.id;
  const absAmount = Math.abs(toNumber(entry.amount));
  const arrivalAmount = entry.fundArrivalAmount == null ? null : Math.abs(toNumber(entry.fundArrivalAmount));
  const principalAmount = isCashInSubtype(subtype) && subtype !== FundSubtype.dividend_cash
    ? Math.max(0, (arrivalAmount ?? absAmount) - toNumber(entry.depositInterest) + toNumber(entry.fundFee))
    : absAmount;
  const depositPrincipalAmount = businessType === "deposit"
    ? Math.max(0, (arrivalAmount ?? absAmount) - Math.max(0, toNumber(entry.depositInterest)))
    : principalAmount;
  const wealthRealizedProfit = subtype === FundSubtype.dividend_cash
    ? calculateWealthCashDividendProfit({ arrivalAmount, grossAmount: principalAmount })
    : entry.realizedProfit;
  let targetId: string | null = null;
  let targetType: EntryBusinessType = businessType;

  if (businessType === "insurance") {
    if (!entry.insuranceProductId) return null;
    // 保险 TxRecord 统一口径：accountId = 资金账户，toAccountId = 保险账户。
    // 保险业务投影表（insurance_transactions）的 accountId 必须是保险账户、
    // cashAccountId 是资金账户，不能按基金语义的 redeem/buy 方向去推。
    const insuranceBusinessAccountId = entry.toAccountId ?? businessAccountId;
    const insuranceCashAccountId = entry.toAccountId ? entry.accountId : cashAccountId;
    const insuranceAction = entry.insuranceAction ?? (subtype === FundSubtype.buy ? "premium" : "refund");
    const row = await client.insuranceTransaction.upsert({
      where: { id: entry.id },
      create: {
        id: entry.id,
        householdId: entry.householdId,
        accountId: insuranceBusinessAccountId,
        cashAccountId: insuranceCashAccountId,
        cashEntryId,
        insuranceProductId: entry.insuranceProductId,
        action: insuranceAction,
        source: entry.source,
        entryOrigin: entry.entryOrigin,
        tradeDate: entry.date,
        postedAt: entry.postedAt,
        arrivalDate: entry.fundArrivalDate,
        amount: absAmount,
        fee: entry.fundFee,
        realizedProfit: entry.realizedProfit,
        note: entry.note,
        deletedAt: entry.deletedAt,
      },
      update: {
        accountId: insuranceBusinessAccountId,
        cashAccountId: insuranceCashAccountId,
        cashEntryId,
        insuranceProductId: entry.insuranceProductId,
        action: insuranceAction,
        source: entry.source,
        entryOrigin: entry.entryOrigin,
        tradeDate: entry.date,
        postedAt: entry.postedAt,
        arrivalDate: entry.fundArrivalDate,
        amount: absAmount,
        fee: entry.fundFee,
        realizedProfit: entry.realizedProfit,
        note: entry.note,
        deletedAt: entry.deletedAt,
      },
    });
    targetId = row.id;
  } else if (businessType === "wealth") {
    const row = await client.wealthTransaction.upsert({
      where: { id: entry.id },
      create: {
        id: entry.id,
        householdId: entry.householdId,
        accountId: businessAccountId,
        cashAccountId,
        cashEntryId,
        wealthProductId: entry.wealthProductId,
        productName: entry.fundName,
        action: subtype,
        source: entry.source,
        entryOrigin: entry.entryOrigin,
        tradeDate: entry.date,
        confirmDate: entry.fundConfirmDate,
        arrivalDate: entry.fundArrivalDate,
        grossAmount: principalAmount,
        arrivalAmount,
        units: entry.fundUnits,
        nav: entry.fundNav,
        interest: entry.depositInterest,
        fee: entry.fundFee,
        annualRate: entry.depositAnnualRate,
        realizedProfit: wealthRealizedProfit,
        note: entry.note,
        deletedAt: entry.deletedAt,
      },
      update: {
        accountId: businessAccountId,
        cashAccountId,
        cashEntryId,
        wealthProductId: entry.wealthProductId,
        productName: entry.fundName,
        action: subtype,
        source: entry.source,
        entryOrigin: entry.entryOrigin,
        tradeDate: entry.date,
        confirmDate: entry.fundConfirmDate,
        arrivalDate: entry.fundArrivalDate,
        grossAmount: principalAmount,
        arrivalAmount,
        units: entry.fundUnits,
        nav: entry.fundNav,
        interest: entry.depositInterest,
        fee: entry.fundFee,
        annualRate: entry.depositAnnualRate,
        realizedProfit: wealthRealizedProfit,
        note: entry.note,
        deletedAt: entry.deletedAt,
      },
    });
    targetId = row.id;
  } else if (businessType === "deposit") {
    const isDepositCashIn = isCashInSubtype(subtype);
    const maturityDate = isDepositCashIn ? null : entry.fundArrivalDate;
    const depositArrivalDate = isDepositCashIn ? entry.fundArrivalDate : null;
    const row = await client.depositTransaction.upsert({
      where: { id: entry.id },
      create: {
        id: entry.id,
        householdId: entry.householdId,
        accountId: businessAccountId,
        cashAccountId,
        cashEntryId,
        sourceDepositTransactionId: entry.depositSourceEntryId,
        depositProductId: entry.depositProductId,
        productName: entry.fundName ?? entry.fundCode,
        action: subtype,
        source: entry.source,
        entryOrigin: entry.entryOrigin,
        tradeDate: entry.date,
        maturityDate,
        arrivalDate: depositArrivalDate,
        principalAmount: depositPrincipalAmount,
        arrivalAmount,
        interest: entry.depositInterest,
        fee: entry.fundFee,
        annualRate: entry.depositAnnualRate,
        maturityAction: entry.depositMaturityAction,
        interestPayoutFrequency: entry.depositInterestPayoutFrequency,
        interestCalcBasis: entry.depositInterestCalcBasis,
        realizedProfit: entry.realizedProfit,
        note: entry.note,
        deletedAt: entry.deletedAt,
      },
      update: {
        accountId: businessAccountId,
        cashAccountId,
        cashEntryId,
        sourceDepositTransactionId: entry.depositSourceEntryId,
        depositProductId: entry.depositProductId,
        productName: entry.fundName ?? entry.fundCode,
        action: subtype,
        source: entry.source,
        entryOrigin: entry.entryOrigin,
        tradeDate: entry.date,
        maturityDate,
        arrivalDate: depositArrivalDate,
        principalAmount: depositPrincipalAmount,
        arrivalAmount,
        interest: entry.depositInterest,
        fee: entry.fundFee,
        annualRate: entry.depositAnnualRate,
        maturityAction: entry.depositMaturityAction,
        interestPayoutFrequency: entry.depositInterestPayoutFrequency,
        interestCalcBasis: entry.depositInterestCalcBasis,
        realizedProfit: entry.realizedProfit,
        note: entry.note,
        deletedAt: entry.deletedAt,
      },
    });
    targetId = row.id;
    // System-plan wiring (理财产品/贷款-style): every deposit buy lot gets its
    // 存款到期 + 存款取息 RegularInvestPlan rows; the executors follow the
    // lot's stored maturity action / payout frequency and loop until the next
    // run date is in the future.
    // The lot is the source of truth for these system plans — every create /
    // edit / delete / restore of the lot drives the plan rows accordingly:
    //   - live buy   → ensure (create/refresh/re-activate the plan rows)
    //   - deleted buy → complete (the plans lose their subject; restore flows
    //     back through ensure and re-activates them)
    if (subtype === FundSubtype.buy) {
      const planTasks = await import("@/lib/server/deposit-plan-tasks");
      if (!entry.deletedAt) {
        await planTasks.ensureDepositPlansForLot({ householdId: entry.householdId, lotId: entry.id }).catch((e) => {
          logger.catchLog("ensureDepositPlansForLot failed", "business-transactions")(e);
        });
      } else {
        await planTasks.completeDepositPlansForLot({ householdId: entry.householdId, lotId: entry.id }).catch((e) => {
          logger.catchLog("completeDepositPlansForLot (deleted lot) failed", "business-transactions")(e);
        });
      }
    }
    // Deposit redemption/switch-out refreshes both system plans using the
    // remaining principal; deleting the redemption restores the held-lot plans.
    const isRedeemLike = subtype === FundSubtype.redeem || subtype === FundSubtype.switch_out;
    if (isRedeemLike && entry.depositSourceEntryId) {
      const planTasks = await import("@/lib/server/deposit-plan-tasks");
      const lot = await client.txRecord.findFirst({
        where: {
          id: entry.depositSourceEntryId,
          householdId: entry.householdId,
          type: TransactionType.investment,
          fundProductType: "deposit",
          fundSubtype: FundSubtype.buy,
        },
        select: { id: true, deletedAt: true },
      });
      if (lot && !lot.deletedAt) {
        // Recalculate both plans from the lot balance. A partial redemption
        // keeps the plans active with the remaining principal; a full
        // redemption marks them completed. Deleted redemptions are naturally
        // excluded from the balance and therefore restore the plans.
        await planTasks.ensureDepositPlansForLot({ householdId: entry.householdId, lotId: lot.id }).catch((e) => {
          logger.catchLog("ensureDepositPlansForLot (redemption change) failed", "business-transactions")(e);
        });
      } else if (lot?.deletedAt) {
        await planTasks.completeDepositPlansForLot({ householdId: entry.householdId, lotId: lot.id }).catch((e) => {
          logger.catchLog("completeDepositPlansForLot (deleted lot) failed", "business-transactions")(e);
        });
      }
    }
  } else if (businessType === "bond") {
    // 债券走独立交易表（bond_transactions）：无份额/净值。买入行即存单，
    // 条款快照与 sourceBondTransactionId 由债券录入路径写入；这里只同步共享字段，
    // update 不触碰条款列，避免通用编辑抹掉存单快照。
    //
    // 逆回购的资金腿自 2026-12 起按「本金 + 手续费」出账，但存单本金仍是 grossAmount，
    // 不能直接拿 |TxRecord.amount| 当本金。老数据的资金腿只含本金（金额 == 现有本金），
    // 先认这一种情况，避免把手续费从本金里再扣一次。
    const existingBondRow = await client.bondTransaction.findUnique({
      where: { id: entry.id },
      select: { instrumentKind: true, grossAmount: true },
    });
    const existingBondGross = Math.abs(toNumber(existingBondRow?.grossAmount));
    // 债券分录的手续费落在 bondFee；fundFee 只作老行兜底。
    const existingBondFee = Math.max(0, toNumber(entry.bondFee ?? entry.fundFee));
    const bondGrossAmount =
      existingBondRow?.instrumentKind === "repo" &&
      !(existingBondGross > 0 && Math.abs(absAmount - existingBondGross) <= 0.005)
        ? Math.max(0, Number((absAmount - existingBondFee).toFixed(2)))
        : absAmount;
    const row = await client.bondTransaction.upsert({
      where: { id: entry.id },
      create: {
        id: entry.id,
        householdId: entry.householdId,
        accountId: businessAccountId,
        cashAccountId,
        cashEntryId,
        bondProductId: entry.bondProductId,
        productName: entry.bondName ?? entry.fundName,
        action: subtype,
        source: entry.source,
        entryOrigin: entry.entryOrigin,
        tradeDate: entry.date,
        confirmDate: entry.bondConfirmDate,
        arrivalDate: entry.bondArrivalDate,
        grossAmount: bondGrossAmount,
        arrivalAmount,
        interest: entry.bondInterest,
        fee: entry.bondFee,
        annualRate: entry.bondAnnualRate,
        realizedProfit: entry.realizedProfit,
        note: entry.note,
        deletedAt: entry.deletedAt,
      },
      update: {
        accountId: businessAccountId,
        cashAccountId,
        cashEntryId,
        bondProductId: entry.bondProductId,
        productName: entry.bondName ?? entry.fundName,
        action: subtype,
        source: entry.source,
        entryOrigin: entry.entryOrigin,
        tradeDate: entry.date,
        confirmDate: entry.bondConfirmDate,
        arrivalDate: entry.bondArrivalDate,
        grossAmount: bondGrossAmount,
        arrivalAmount,
        interest: entry.bondInterest,
        fee: entry.bondFee,
        annualRate: entry.bondAnnualRate,
        realizedProfit: entry.realizedProfit,
        note: entry.note,
        deletedAt: entry.deletedAt,
      },
    });
    targetId = row.id;
    // 存单 = 计划行真源：买入/删除买入驱动该存单的到期 + 付息两条计划行。
    if (subtype === FundSubtype.buy) {
      const planTasks = await import("@/lib/server/bond-plan-tasks");
      if (!entry.deletedAt) {
        await planTasks.ensureBondPlansForLot({ householdId: entry.householdId, lotId: entry.id }).catch((e) => {
          logger.catchLog("ensureBondPlansForLot failed", "business-transactions")(e);
        });
      } else {
        await planTasks.completeBondPlansForLot({ householdId: entry.householdId, lotId: entry.id }).catch((e) => {
          logger.catchLog("completeBondPlansForLot failed", "business-transactions")(e);
        });
      }
    } else {
      // 付息/赎回/核销后刷新所属存单的计划行（本金、下次付息日随存单变化）。
      const planTasks = await import("@/lib/server/bond-plan-tasks");
      const child = await client.bondTransaction.findUnique({
        where: { id: entry.id },
        select: { sourceBondTransactionId: true },
      });
      const lotId = child?.sourceBondTransactionId ?? "";
      if (lotId) {
        await planTasks.ensureBondPlansForLot({ householdId: entry.householdId, lotId }).catch((e) => {
          logger.catchLog("ensureBondPlansForLot (child row) failed", "business-transactions")(e);
        });
      }
    }
  } else if (businessType === "metal") {
    if (!entry.metalTypeId || !entry.metalUnitId || !entry.metalTypeName || !entry.metalUnitName) return null;
    const row = await client.preciousMetalTransaction.upsert({
      where: { id: entry.id },
      create: {
        id: entry.id,
        householdId: entry.householdId,
        accountId: businessAccountId,
        cashAccountId,
        cashEntryId,
        metalTypeId: entry.metalTypeId,
        metalTypeName: entry.metalTypeName,
        metalUnitId: entry.metalUnitId,
        metalUnitName: entry.metalUnitName,
        action: subtype,
        source: entry.source,
        entryOrigin: entry.entryOrigin,
        tradeDate: entry.date,
        arrivalDate: entry.fundArrivalDate,
        amount: absAmount,
        quantity: entry.metalQuantity,
        unitPrice: entry.metalUnitPrice,
        fee: entry.metalFee,
        realizedProfit: entry.realizedProfit,
        note: entry.note,
        deletedAt: entry.deletedAt,
      },
      update: {
        accountId: businessAccountId,
        cashAccountId,
        cashEntryId,
        metalTypeId: entry.metalTypeId,
        metalTypeName: entry.metalTypeName,
        metalUnitId: entry.metalUnitId,
        metalUnitName: entry.metalUnitName,
        action: subtype,
        source: entry.source,
        entryOrigin: entry.entryOrigin,
        tradeDate: entry.date,
        arrivalDate: entry.fundArrivalDate,
        amount: absAmount,
        quantity: entry.metalQuantity,
        unitPrice: entry.metalUnitPrice,
        fee: entry.metalFee,
        realizedProfit: entry.realizedProfit,
        note: entry.note,
        deletedAt: entry.deletedAt,
      },
    });
    targetId = row.id;
  }

  if (!targetId) return null;

  await upsertEntryBusinessCashFlowLink(client, {
    householdId: entry.householdId,
    cashEntryId,
    businessEntryId: entry.id,
    fundTransactionId: targetType === "fund" ? targetId : null,
    insuranceTransactionId: targetType === "insurance" ? targetId : null,
    wealthTransactionId: targetType === "wealth" ? targetId : null,
    bondTransactionId: targetType === "bond" ? targetId : null,
    depositTransactionId: targetType === "deposit" ? targetId : null,
    preciousMetalTransactionId: targetType === "metal" ? targetId : null,
    stockTransactionId: targetType === "stock" ? targetId : null,
    propertyTransactionId: targetType === "property" ? targetId : null,
    businessType: targetType,
    cashFlowDirection: cashEntry ? (toNumber(cashEntry.amount) < 0 ? "outflow" : "inflow") : "none",
    source: entry.source,
    note: "Linked cash flow to independent business transaction",
    metadata: {
      splitRecord: true,
      independentBusinessTransaction: true,
    },
  });

  return { businessType: targetType, businessTransactionId: targetId };
}
