import { NextRequest, NextResponse } from "next/server";
import { FundCashFlowKind, TransactionType } from "@prisma/client";
import { prisma } from "@/lib/db/prisma";
import { getHouseholdScope, type HouseholdContext } from "@/lib/server/household-scope";
import { createPlainLedgerEntry } from "@/lib/server/ledger-entry-create";
import { recalcAndSaveAccountBalance } from "@/lib/server/account-balance";
import { softDeleteEntriesByIds } from "@/lib/server/entry-delete";
import { createFundTransactionWithCashFlows } from "@/lib/fund/transactions";
import { recalcFundPositions } from "@/lib/fund/recalcPosition";
import { ensureSettlementTransferCategory } from "@/lib/default-categories";
import { getInvestmentCategoryName } from "@/lib/investment-category";
import {
  isIncomeExpensePostingAccount,
  isTransferOptionSourceAccount,
} from "@/lib/account-kind-utils";
import { todayDateLocalYmd } from "@/lib/date-utils";
import { readableTagWhere } from "@/lib/server/tag-scope";

/**
 * 新手向导第四步「日常记账」的示例流水。
 *
 * 这些行是**真实的 TxRecord**（写库、计入账户余额、可在明细页看到），
 * 用 source = "guide_demo" 标记；点「完成，开始记账」时整体删除并回滚余额。
 * 其中基金买入会连带写 FundTransaction，往来款会按需建一个示例往来款账户
 * （Account.note = "guide_demo" 标记），结束时一并清掉。
 */
const GUIDE_DEMO_SOURCE = "guide_demo";
const GUIDE_DEMO_ACCOUNT_NOTE = "guide_demo";
const GUIDE_DEMO_COUNTERPARTY_NAME = "示例往来对象";
const GUIDE_DEMO_SETTLEMENT_ACCOUNT_NAME = "示例往来款";
const GUIDE_DEMO_FUND_CODE = "000001";
const GUIDE_DEMO_FUND_NAME = "示例成长混合";
/** 示例流水统一挂的标签名：明细里一眼认出这些是向导种入的真实记录。 */
const GUIDE_DEMO_TAG_NAME = "演示";

type GuideDemoRowType = "income" | "expense" | "transfer" | "investment";

type GuideDemoRow = {
  id: string;
  date: string;
  type: GuideDemoRowType;
  category: string;
  counterparty: string;
  /** 本行账户：前端按账户显示口径（label + 悬浮补全）渲染「账户」列。 */
  accountId: string;
  accountName: string;
  /** 对手账户（另一侧）id 与名称；名称仅作账户查不到时的兜底。 */
  toAccountId: string;
  relatedAccount: string;
  inflow: number;
  outflow: number;
  remark: string;
};

function shiftYmd(baseYmd: string, days: number): string {
  const [year, month, day] = baseYmd.split("-").map(Number);
  const date = new Date(year ?? 2000, (month ?? 1) - 1, day ?? 1);
  date.setDate(date.getDate() + days);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

function shiftYearYmd(baseYmd: string, years: number): string {
  const [year, month, day] = baseYmd.split("-").map(Number);
  return `${(year ?? 2000) + years}-${String(month ?? 1).padStart(2, "0")}-${String(day ?? 1).padStart(2, "0")}`;
}

function ymdToUtcDate(ymd: string): Date {
  return new Date(`${ymd}T00:00:00.000Z`);
}

function serializeEntry(
  entry: {
    id: string;
    date: Date;
    type: string;
    amount: unknown;
    categoryName: string | null;
    counterpartyInstitutionName: string | null;
    accountId: string;
    accountName: string;
    toAccountId: string | null;
    toAccountName: string | null;
    note: string | null;
    fundProductType?: string | null;
    fundSubtype?: string | null;
    source?: string | null;
  },
  accountNameById: Map<string, string>,
): GuideDemoRow {
  const amount = Number(entry.amount) || 0;
  const type: GuideDemoRowType = entry.type === "income" || entry.type === "transfer" || entry.type === "investment"
    ? entry.type
    : "expense";
  const relatedAccount = entry.toAccountId
    ? accountNameById.get(entry.toAccountId) ?? entry.toAccountName ?? ""
    : "";
  // 投资类流水批量改备注时会把落库分类清空（明细页按 fundSubtype 现算），这里同样兜底算一次。
  const investmentCategory = type === "investment" && !entry.categoryName
    ? getInvestmentCategoryName({
        fundProductType: entry.fundProductType ?? null,
        fundSubtype: entry.fundSubtype ?? null,
        source: entry.source ?? null,
      }) ?? ""
    : "";
  return {
    id: entry.id,
    date: entry.date.toISOString().slice(0, 10),
    type,
    category: entry.categoryName
      ?? (type === "investment" ? investmentCategory || null : null)
      ?? (type === "transfer" ? "转账" : ""),
    counterparty: entry.counterpartyInstitutionName ?? "",
    accountId: entry.accountId,
    accountName: entry.accountName,
    toAccountId: entry.toAccountId ?? "",
    relatedAccount,
    inflow: amount > 0 ? Math.abs(amount) : 0,
    outflow: amount < 0 ? Math.abs(amount) : 0,
    remark: entry.note ?? "",
  };
}

async function listGuideDemoRows(householdId: string): Promise<GuideDemoRow[]> {
  const entries = await prisma.txRecord.findMany({
    where: { householdId, source: GUIDE_DEMO_SOURCE, deletedAt: null },
    orderBy: [{ date: "desc" }, { createdAt: "desc" }],
    select: {
      id: true,
      date: true,
      type: true,
      amount: true,
      categoryName: true,
      counterpartyInstitutionName: true,
      accountId: true,
      accountName: true,
      toAccountId: true,
      toAccountName: true,
      note: true,
      fundProductType: true,
      fundSubtype: true,
      source: true,
    },
  });
  const relatedIds = Array.from(new Set(entries.map((entry) => entry.toAccountId).filter((id): id is string => Boolean(id))));
  const accounts = relatedIds.length > 0
    ? await prisma.account.findMany({ where: { id: { in: relatedIds } }, select: { id: true, name: true } })
    : [];
  const accountNameById = new Map(accounts.map((account) => [account.id, account.name]));
  return entries.map((entry) => serializeEntry(entry, accountNameById));
}

/**
 * 给示例流水统一打上「演示」标签：标签不存在时新建一个账簿级标签，已有同名标签（含全局）则复用；
 * 已挂过的行跳过，重复调用幂等。老版本种下的示例行没有标签，POST 时也会补上。
 */
async function ensureGuideDemoTag(householdId: string, entryIds: string[]) {
  const ids = Array.from(new Set(entryIds.map((id) => String(id ?? "").trim()).filter(Boolean)));
  if (ids.length === 0) return;
  const findTag = () => prisma.tag.findFirst({
    where: { name: GUIDE_DEMO_TAG_NAME, ...readableTagWhere(householdId) },
    select: { id: true },
  });
  let tag = await findTag();
  if (!tag) {
    tag = await prisma.tag.create({
      data: { name: GUIDE_DEMO_TAG_NAME, householdId },
      select: { id: true },
    }).catch(() => null);
    if (!tag) tag = await findTag();
  }
  if (!tag) return;
  await prisma.entryTag
    .createMany({
      data: [...new Set(ids)].map((entryId) => ({ entryId, tagId: tag.id })),
    })
    .catch(() => null);
}

async function pickCategory(householdId: string, type: "expense" | "income", preferredName: string) {
  const categories = await prisma.category.findMany({
    where: { householdId, type },
    orderBy: [{ sortOrder: "asc" }, { name: "asc" }],
    select: { id: true, name: true },
  });
  const preferred = categories.find((category) => category.name.includes(preferredName)) ?? categories[0];
  return preferred ?? null;
}

async function seedGuideDemoEntries(ctx: HouseholdContext): Promise<number> {
  const { householdId } = ctx;
  const accounts = await prisma.account.findMany({
    where: { householdId, isActive: true, isPlaceholder: false },
    orderBy: { createdAt: "asc" },
    select: {
      id: true,
      name: true,
      kind: true,
      currency: true,
      isAggregate: true,
      investProductType: true,
      allowForeignCurrency: true,
      billingDay: true,
      groupId: true,
    },
  });
  const usableAccounts = accounts.filter((account) => account.isAggregate !== true);
  const spendingAccounts = usableAccounts.filter((account) => isIncomeExpensePostingAccount(account));
  const primary = spendingAccounts[0];
  if (!primary) return 0;

  const transferTarget = usableAccounts.find(
    (account) => account.id !== primary.id && isTransferOptionSourceAccount(account),
  );
  const fundAccount = usableAccounts.find(
    (account) => account.id !== primary.id && account.kind === "investment" && account.investProductType === "fund",
  );

  const [expenseCategory, incomeCategory] = await Promise.all([
    pickCategory(householdId, "expense", "餐饮"),
    pickCategory(householdId, "income", "工资"),
  ]);

  const today = todayDateLocalYmd();
  // 三笔流出（购物 / 转账 / 借出）落在同一天：表头按日期排序后，按住 Shift 再点第二个表头
  // （如「流出」）即可演示二次排序；基金买入保持单独一天，避免和资金腿混在一起。
  const outflowDay = ymdToUtcDate(shiftYmd(today, -1));
  const fundDate = ymdToUtcDate(shiftYmd(today, -2));
  // 工资放在前一年：日期列跨年，方便演示日期范围与定位。
  const salaryDay = ymdToUtcDate(shiftYmd(shiftYearYmd(today, -1), -6));
  const createdIds: string[] = [];
  const touchedAccountIds = new Set<string>([primary.id]);
  let fundTouched = false;

  await prisma.$transaction(async (tx) => {
    const meal = await createPlainLedgerEntry(tx, {
      householdId,
      type: TransactionType.expense,
      date: outflowDay,
      amount: -128.5,
      account: primary,
      category: expenseCategory,
      note: "示例：超市购物",
      source: GUIDE_DEMO_SOURCE,
      extra: { counterpartyInstitutionName: "示例超市" },
    });
    createdIds.push(meal.id);

    if (fundAccount) {
      // 基金买入：真实写 FundTransaction + 资金腿（现金账户 → 投资账户），并重算持仓。
      const createdFund = await createFundTransactionWithCashFlows(tx, {
        householdId,
        fundAccountId: fundAccount.id,
        cashAccountId: primary.id,
        fundCode: GUIDE_DEMO_FUND_CODE,
        fundName: GUIDE_DEMO_FUND_NAME,
        fundProductType: "fund",
        fundSubtype: "buy",
        source: GUIDE_DEMO_SOURCE,
        applyDate: fundDate,
        confirmDate: fundDate,
        arrivalDate: fundDate,
        grossAmount: 1000,
        nav: 2.5,
        units: 400,
        note: "示例：基金申购",
        cashFlows: [{
          kind: FundCashFlowKind.buy_out,
          date: fundDate,
          accountId: primary.id,
          accountName: primary.name,
          amount: -1000,
          currency: primary.currency ?? "CNY",
          source: GUIDE_DEMO_SOURCE,
          note: "示例：基金申购",
        }],
      });
      createdIds.push(...createdFund.cashEntries.map((entry) => entry.id));
      if (createdFund.cashEntry) {
        await tx.txRecord.update({
          where: { id: createdFund.cashEntry.id },
          data: { counterpartyInstitutionName: "示例基金公司" },
        });
      }
      touchedAccountIds.add(fundAccount.id);
      fundTouched = true;
    }

    if (transferTarget) {
      const transfer = await createPlainLedgerEntry(tx, {
        householdId,
        type: TransactionType.transfer,
        date: outflowDay,
        amount: -2000,
        account: primary,
        toAccount: transferTarget,
        note: "示例：账户转账",
        source: GUIDE_DEMO_SOURCE,
        extra: { toNote: "示例：账户转账" },
      });
      createdIds.push(transfer.id);
      touchedAccountIds.add(transferTarget.id);
    }

    // 往来款（借出）：现金账户 → 往来款账户；没有往来款账户时建一个示例账户。
    let settlementAccount = await tx.account.findFirst({
      where: { householdId, kind: "settlement", isActive: true, isPlaceholder: false, isAggregate: false },
      orderBy: { createdAt: "asc" },
      select: { id: true, name: true, kind: true, billingDay: true, currency: true },
    });
    if (!settlementAccount) {
      let counterparty = await tx.counterparty.findFirst({
        where: { householdId, name: GUIDE_DEMO_COUNTERPARTY_NAME, type: { in: ["person", "organization"] } },
        select: { id: true },
      });
      if (!counterparty) {
        counterparty = await tx.counterparty.create({
          data: { householdId, name: GUIDE_DEMO_COUNTERPARTY_NAME, type: "person" },
          select: { id: true },
        });
      }
      const existingSettlement = await tx.account.findFirst({
        where: { householdId, kind: "settlement", counterpartyId: counterparty.id, isPlaceholder: false },
        select: { id: true, name: true, kind: true, billingDay: true, currency: true },
      });
      settlementAccount = existingSettlement ?? await tx.account.create({
        data: {
          householdId,
          name: GUIDE_DEMO_SETTLEMENT_ACCOUNT_NAME,
          kind: "settlement",
          liabilityDirection: "receivable",
          currency: primary.currency ?? "CNY",
          groupId: primary.groupId,
          counterpartyId: counterparty.id,
          isActive: true,
          allowForeignCurrency: false,
          note: GUIDE_DEMO_ACCOUNT_NOTE,
        },
        select: { id: true, name: true, kind: true, billingDay: true, currency: true },
      });
    }
    const settlementCategory = await ensureSettlementTransferCategory(tx, householdId);
    const lend = await createPlainLedgerEntry(tx, {
      householdId,
      type: TransactionType.transfer,
      date: outflowDay,
      amount: -500,
      account: primary,
      toAccount: settlementAccount,
      category: settlementCategory,
      note: "示例：借给往来对象",
      source: GUIDE_DEMO_SOURCE,
    });
    createdIds.push(lend.id);
    touchedAccountIds.add(settlementAccount.id);

    const salary = await createPlainLedgerEntry(tx, {
      householdId,
      type: TransactionType.income,
      date: salaryDay,
      amount: 8000,
      account: primary,
      category: incomeCategory,
      note: "示例：本月工资",
      source: GUIDE_DEMO_SOURCE,
      extra: { counterpartyInstitutionName: "示例公司" },
    });
    createdIds.push(salary.id);
  });

  if (fundTouched && fundAccount) {
    await recalcFundPositions(fundAccount.id, [GUIDE_DEMO_FUND_CODE]).catch(() => null);
  }
  await ensureGuideDemoTag(householdId, createdIds);
  await recalcAccounts(Array.from(touchedAccountIds));
  return createdIds.length;
}

/** 示例流水涉及的账户（含已软删的行与示例创建的往来款账户）：用于把这些账户的余额拉回账本口径。 */
async function collectGuideDemoAccountIds(householdId: string): Promise<string[]> {
  const rows = await prisma.txRecord.findMany({
    where: { householdId, source: GUIDE_DEMO_SOURCE },
    select: { accountId: true, toAccountId: true },
  });
  const accountIds = new Set<string>();
  for (const row of rows) {
    if (row.accountId) accountIds.add(row.accountId);
    if (row.toAccountId) accountIds.add(row.toAccountId);
  }
  const demoAccounts = await prisma.account.findMany({
    where: { householdId, note: GUIDE_DEMO_ACCOUNT_NOTE },
    select: { id: true },
  });
  for (const account of demoAccounts) accountIds.add(account.id);
  return Array.from(accountIds);
}

async function recalcAccounts(accountIds: string[]) {
  await Promise.all(accountIds.map((accountId) => recalcAndSaveAccountBalance(accountId).catch(() => false)));
}

/**
 * 删除示例流水：活跃行先走通用删除（撤销快照 / 业务联动 / 缓存失效），
 * 再把 guide_demo 的行与基金交易、示例往来款账户、示例往来对象整体清掉，最后重算余额与持仓。
 */
async function deleteGuideDemoEntries(ctx: HouseholdContext): Promise<{ deletedCount: number; accountIds: string[]; entryIds: string[] }> {
  const { householdId } = ctx;
  const active = await prisma.txRecord.findMany({
    where: { householdId, source: GUIDE_DEMO_SOURCE, deletedAt: null },
    select: { id: true },
  });
  const activeIds = active.map((row) => row.id);
  let deletedCount = 0;
  let deletedEntryIds: string[] = [];
  if (activeIds.length > 0) {
    const result = await softDeleteEntriesByIds(ctx, activeIds);
    deletedCount = result.deletedCount;
    deletedEntryIds = result.deletedEntryIds?.length ? result.deletedEntryIds : activeIds;
  }

  const allRows = await prisma.txRecord.findMany({
    where: { householdId, source: GUIDE_DEMO_SOURCE },
    select: { id: true, accountId: true, toAccountId: true },
  });
  const entryIds = allRows.map((row) => row.id);
  const accountIds = new Set<string>();
  for (const row of allRows) {
    if (row.accountId) accountIds.add(row.accountId);
    if (row.toAccountId) accountIds.add(row.toAccountId);
  }
  const fundTransactions = await prisma.fundTransaction.findMany({
    where: { householdId, source: GUIDE_DEMO_SOURCE },
    select: { id: true, fundAccountId: true, fundCode: true },
  });
  const fundTransactionIds = fundTransactions.map((row) => row.id);
  const demoAccounts = await prisma.account.findMany({
    where: { householdId, note: GUIDE_DEMO_ACCOUNT_NOTE },
    select: { id: true, counterpartyId: true },
  });
  for (const account of demoAccounts) accountIds.add(account.id);

  if (fundTransactionIds.length > 0) {
    await prisma.fundTransactionCashFlow.deleteMany({
      where: {
        OR: [
          { fundTransactionId: { in: fundTransactionIds } },
          ...(entryIds.length > 0 ? [{ txRecordId: { in: entryIds } }] : []),
        ],
      },
    }).catch(() => null);
    await prisma.entryBusinessLink.deleteMany({
      where: { householdId, fundTransactionId: { in: fundTransactionIds } },
    }).catch(() => null);
    await prisma.fundTransaction.deleteMany({ where: { id: { in: fundTransactionIds } } }).catch(() => null);
  }
  if (entryIds.length > 0) {
    await prisma.fundTransactionCashFlow.deleteMany({ where: { txRecordId: { in: entryIds } } }).catch(() => null);
    await prisma.entryBusinessLink.deleteMany({ where: { householdId, cashEntryId: { in: entryIds } } }).catch(() => null);
    await prisma.txRecord.deleteMany({ where: { id: { in: entryIds } } }).catch(() => null);
    // 硬删后引用这些行的撤销快照会失效，一并清掉。
    const purgeSet = new Set(entryIds);
    const undoOps = await prisma.undoOperation.findMany({
      where: { householdId, undoneAt: null },
      select: { id: true, entryIds: true },
    }).catch(() => []);
    for (const op of undoOps) {
      const opEntryIds = Array.isArray(op.entryIds) ? op.entryIds.map((id) => String(id)) : [];
      if (opEntryIds.some((id) => purgeSet.has(id))) {
        await prisma.undoOperation.delete({ where: { id: op.id } }).catch(() => null);
      }
    }
  }

  // 示例创建的往来款账户：没有其它流水引用时删掉，再删掉它专用的往来对象。
  const removableAccountIds: string[] = [];
  for (const account of demoAccounts) {
    const remaining = await prisma.txRecord.count({
      where: { OR: [{ accountId: account.id }, { toAccountId: account.id }] },
    });
    if (remaining === 0) removableAccountIds.push(account.id);
  }
  if (removableAccountIds.length > 0) {
    const removed = await prisma.account.deleteMany({ where: { id: { in: removableAccountIds } } }).catch(() => null);
    if (removed && removed.count > 0) {
      const counterpartyIds = new Set(
        demoAccounts
          .filter((account) => removableAccountIds.includes(account.id) && account.counterpartyId)
          .map((account) => account.counterpartyId as string),
      );
      for (const counterpartyId of counterpartyIds) {
        const [counterparty, refs] = await Promise.all([
          prisma.counterparty.findUnique({ where: { id: counterpartyId }, select: { name: true } }).catch(() => null),
          prisma.account.count({ where: { counterpartyId } }).catch(() => 1),
        ]);
        if (counterparty?.name === GUIDE_DEMO_COUNTERPARTY_NAME && refs === 0) {
          await prisma.counterparty.delete({ where: { id: counterpartyId } }).catch(() => null);
        }
      }
    }
  }

  // 示例专用的「演示」标签：示例行清完后若没有任何记录再用它，一并删掉，避免标签列表留一个空标签。
  const demoTags = await prisma.tag.findMany({
    where: { name: GUIDE_DEMO_TAG_NAME, ...readableTagWhere(householdId) },
    select: { id: true },
  });
  for (const tag of demoTags) {
    const remainingLinks = await prisma.entryTag.count({ where: { tagId: tag.id } }).catch(() => 1);
    if (remainingLinks === 0) {
      await prisma.tag.delete({ where: { id: tag.id } }).catch(() => null);
    }
  }

  for (const fundTx of fundTransactions) {
    await recalcFundPositions(fundTx.fundAccountId, [fundTx.fundCode]).catch(() => null);
  }
  await recalcAccounts(Array.from(accountIds));
  return { deletedCount, accountIds: Array.from(accountIds), entryIds: deletedEntryIds };
}

export async function GET() {
  try {
    const ctx = await getHouseholdScope();
    const entries = await listGuideDemoRows(ctx.householdId);
    return NextResponse.json({ ok: true, entries });
  } catch (error) {
    console.error("[guide/demo-entries] GET failed:", error);
    return NextResponse.json({ ok: false, error: "读取示例流水失败" }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    const ctx = await getHouseholdScope();
    const body = await req.json().catch(() => ({})) as { reset?: boolean; sync?: boolean };
    const reset = body?.reset === true;
    const sync = body?.sync === true;

    // 行内/批量删除走的是通用明细删除接口，这里顺手把示例涉及账户的余额与基金持仓重算回账本口径。
    if (sync && !reset) {
      await recalcAccounts(await collectGuideDemoAccountIds(ctx.householdId));
      const fundTxs = await prisma.fundTransaction.findMany({
        where: { householdId: ctx.householdId, source: GUIDE_DEMO_SOURCE },
        select: { fundAccountId: true, fundCode: true },
      });
      for (const fundTx of fundTxs) {
        await recalcFundPositions(fundTx.fundAccountId, [fundTx.fundCode]).catch(() => null);
      }
      const entries = await listGuideDemoRows(ctx.householdId);
      await ensureGuideDemoTag(ctx.householdId, entries.map((entry) => entry.id));
      return NextResponse.json({ ok: true, entries });
    }

    let deletedCount = 0;
    let deletedEntryIds: string[] = [];
    let deletedAccountIds: string[] = [];
    let created = 0;

    const existingCount = await prisma.txRecord.count({
      where: { householdId: ctx.householdId, source: GUIDE_DEMO_SOURCE, deletedAt: null },
    });

    if (reset && existingCount > 0) {
      const removed = await deleteGuideDemoEntries(ctx);
      deletedCount = removed.deletedCount;
      deletedEntryIds = removed.entryIds;
      deletedAccountIds = removed.accountIds;
    }

    if (reset || existingCount === 0) {
      created = await seedGuideDemoEntries(ctx);
    }

    const entries = await listGuideDemoRows(ctx.householdId);
    await ensureGuideDemoTag(ctx.householdId, entries.map((entry) => entry.id));
    const accountIds = Array.from(
      new Set([...deletedAccountIds, ...(await collectGuideDemoAccountIds(ctx.householdId))]),
    );
    return NextResponse.json({
      ok: true,
      entries,
      created,
      deletedCount,
      deletedEntryIds,
      accountIds,
    });
  } catch (error) {
    console.error("[guide/demo-entries] POST failed:", error);
    return NextResponse.json({ ok: false, error: "准备示例流水失败" }, { status: 500 });
  }
}

export async function DELETE() {
  try {
    const ctx = await getHouseholdScope();
    const removed = await deleteGuideDemoEntries(ctx);
    return NextResponse.json({
      ok: true,
      deletedCount: removed.deletedCount,
      deletedEntryIds: removed.entryIds,
      accountIds: removed.accountIds,
    });
  } catch (error) {
    console.error("[guide/demo-entries] DELETE failed:", error);
    return NextResponse.json({ ok: false, error: "清理示例流水失败" }, { status: 500 });
  }
}
