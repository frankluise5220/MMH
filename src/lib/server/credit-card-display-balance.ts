/**
 * 信用卡「显示余额」的唯一口径。
 *
 * 侧边栏、账户列表、概览、`/api/v1/accounts/*` 这些地方以前各自写一遍
 * 「查 isCurrentCycle 行 → 取 effectiveBill」，缺失当期行时各自退化成 0。
 * 结果是：账期刚切换（或账单页还没被访问、cycle 缓存还没重建）时，
 * 左侧账户树显示「信用卡 ¥0.00」，点进账单页却有金额 —— 同一张卡两个数。
 *
 * 这里把口径收成一份：当期行优先；没有当期行就退到**最近一期**的累计未还
 * (`cumulativeRemain - cumulativeOverpaid`)，而不是 0。最近一期就是跨月后
 * 还没重建缓存时的真实欠款额。
 *
 * 合并账单（`creditBillMode = consolidated`，同机构 + 同所有人）是**一份账单
 * 挂多张卡**：cycle 只写主卡，但用户看到的是同一个额度池，组内每张卡的余额
 * 必须显示同一个数（2026-11-16 用户裁定）。所以这里同时给出
 * `billStorageIdByAccountId`：汇总求和时按它去重，否则组内 N 张卡会把负债
 * 算成 N 倍。
 */
import { AccountKind, type Prisma } from "@prisma/client";

import { creditCardDisplayBalanceFromCurrentCycle } from "@/lib/credit/billing";
import { normalizeCurrency } from "@/lib/currency";
import { toNumber } from "@/lib/date-utils";
import { prisma } from "@/lib/db/prisma";
import { convertCurrencyAmounts, getConversionRate } from "@/lib/server/fx-rates";
import {
  createCreditBillAccountResolver,
  type CreditBillAccountInput,
} from "@/lib/server/credit-card-institution-settings";

type BalanceDb = Prisma.TransactionClient | typeof prisma;

export type ForeignBillConvertedByAccountMonth = Map<string, Map<string, number>>;

/**
 * 读取指定账单存储账户的外币 BillOverride（币种与该账户账单币种不同），按库内最新汇率折算。
 * 返回 accountId -> statementMonth -> 折账单币种合计（缺汇率时按 0 计，不访问外网）。
 * 普通 CNY 卡不传 accountCurrencyById 时目标币种为 CNY，与历史口径一致。
 */
export async function loadForeignBillConvertedByAccountMonth(params: {
  accountIds: readonly string[];
  householdIdByAccountId?: ReadonlyMap<string, string>;
  accountCurrencyById?: ReadonlyMap<string, string>;
  db?: BalanceDb;
}): Promise<ForeignBillConvertedByAccountMonth> {
  const db = params.db ?? prisma;
  const result: ForeignBillConvertedByAccountMonth = new Map();
  const ids = Array.from(new Set(params.accountIds.map((id) => String(id ?? "").trim()).filter(Boolean)));
  if (ids.length === 0) return result;
  const rows = await db.billOverride.findMany({
    where: { accountId: { in: ids } },
    select: { accountId: true, statementMonth: true, currency: true, amount: true },
  });
  if (rows.length === 0) return result;
  const householdIdByAccountId = new Map<string, string>(params.householdIdByAccountId ?? []);
  if (householdIdByAccountId.size === 0) {
    const accounts = await db.account.findMany({
      where: { id: { in: ids } },
      select: { id: true, householdId: true },
    });
    for (const account of accounts) householdIdByAccountId.set(account.id, account.householdId);
  }
  const fallbackHouseholdId = householdIdByAccountId.values().next().value as string | undefined;
  const rateCache = new Map<string, number | null>();
  for (const row of rows) {
    const currency = normalizeCurrency(row.currency ?? "CNY");
    if (!row.statementMonth) continue;
    const targetCurrency = normalizeCurrency(params.accountCurrencyById?.get(row.accountId) ?? "CNY");
    // 与账单币种相同的 override 由 CreditCardCycle 累计链消费，不能再叠加一次。
    if (currency === targetCurrency) continue;
    const householdId = householdIdByAccountId.get(row.accountId) ?? fallbackHouseholdId;
    if (!householdId) continue;
    const cacheKey = `${householdId}|${currency}|${targetCurrency}`;
    let rate = rateCache.get(cacheKey);
    if (rate === undefined) {
      const conversion = await getConversionRate({ householdId, fromCurrency: currency, toCurrency: targetCurrency });
      rate = conversion.rate;
      rateCache.set(cacheKey, rate);
    }
    const converted = rate != null ? Math.round(toNumber(row.amount) * rate * 100) / 100 : 0;
    const byMonth = result.get(row.accountId) ?? new Map<string, number>();
    byMonth.set(row.statementMonth, Math.round(((byMonth.get(row.statementMonth) ?? 0) + converted) * 100) / 100);
    result.set(row.accountId, byMonth);
  }
  return result;
}

export const CREDIT_CARD_CYCLE_BALANCE_SELECT = {
  accountId: true,
  statementMonth: true,
  isCurrentCycle: true,
  effectiveBill: true,
  cumulativeRemain: true,
  cumulativeOverpaid: true,
} as const;

export type CreditCardCycleBalanceRow = {
  accountId: string;
  statementMonth: string;
  isCurrentCycle: boolean;
  effectiveBill: unknown;
  cumulativeRemain: unknown;
  cumulativeOverpaid: unknown;
};

export type CreditCardBillGroupBalances = {
  outstandingByAccountId: Map<string, number>;
  foreignConvertedByAccountId: ForeignBillConvertedByAccountMonth;
  /** 每张卡的显示余额；合并账单组内所有卡共享同一份。 */
  balanceByAccountId: Map<string, number>;
  /**
   * 汇总去重键：该卡所在账单组的存储账户（组内主卡 id）；单卡账户 = 自己。
   * 求和时同一 storageId 只应计入一次。
   */
  billStorageIdByAccountId: Map<string, string>;
};

/**
 * 把 cycle 行折算成 `accountId → 显示余额`。
 *
 * - 每张卡取 `isCurrentCycle` 行（有的话）；
 * - 没有当期行的卡，用 `statementMonth` 最大的那一期兜底；
 * - 完全没有 cycle 记录的卡不出现在 Map 里，调用方按自己的兜底语义处理。
 */
export function creditCardDisplayBalancesFromCycles(
  rows: readonly CreditCardCycleBalanceRow[],
): Map<string, number> {
  const currentByAccountId = new Map<string, number>();
  const latestByAccountId = new Map<string, CreditCardCycleBalanceRow>();

  for (const row of rows) {
    const accountId = String(row.accountId ?? "").trim();
    if (!accountId) continue;
    if (row.isCurrentCycle) {
      currentByAccountId.set(accountId, creditCardDisplayBalanceFromCurrentCycle(row));
    }
    const previous = latestByAccountId.get(accountId);
    if (!previous || String(row.statementMonth ?? "") > String(previous.statementMonth ?? "")) {
      latestByAccountId.set(accountId, row);
    }
  }

  const result = new Map(currentByAccountId);
  for (const [accountId, row] of latestByAccountId) {
    if (result.has(accountId)) continue;
    result.set(accountId, toNumber(row.cumulativeRemain) - toNumber(row.cumulativeOverpaid));
  }
  return result;
}

/**
 * 批量读取信用卡显示余额（不含 household 过滤，调用方负责账号范围）。
 *
 * 合并账单组会被展开：组内每张卡都拿到同一份「组账单余额」，主卡优先取
 * cycle，主卡没有行时依次取组内其它成员（历史数据可能记在别的成员上）。
 *
 * 多币种信用卡父卡（isAggregate）：自身不存账单，余额 = 各币种子户账单显示余额
 * 折算到父卡币种之和；子户各自保留自己的显示余额。
 */
export async function loadCreditCardBillGroupBalances(
  accountIds: readonly string[],
): Promise<CreditCardBillGroupBalances> {
  const balanceByAccountId = new Map<string, number>();
  const outstandingByAccountId = new Map<string, number>();
  const billStorageIdByAccountId = new Map<string, string>();
  const ids = Array.from(new Set(accountIds.map((id) => String(id ?? "").trim()).filter(Boolean)));
  if (ids.length === 0) return { balanceByAccountId, outstandingByAccountId, billStorageIdByAccountId, foreignConvertedByAccountId: new Map() };

  const accountSelect = {
    id: true,
    householdId: true,
    institutionId: true,
    groupId: true,
    kind: true,
    creditBillMode: true,
    cardRole: true,
    primaryCardId: true,
    currency: true,
    isAggregate: true,
    parentId: true,
    createdAt: true,
  } as const;

  const accounts = await prisma.account.findMany({
    where: { id: { in: ids } },
    select: accountSelect,
  });

  const householdIds = Array.from(new Set(accounts.map((account) => account.householdId)));
  const accountSnapshot = householdIds.length > 0
    ? await prisma.account.findMany({
        where: { householdId: { in: householdIds }, kind: AccountKind.bank_credit },
        select: accountSelect,
      })
    : [];
  const snapshotById = new Map(accountSnapshot.map((account) => [account.id, account]));
  const resolveCreditBillAccountIds = createCreditBillAccountResolver(accountSnapshot);

  // 多币种信用卡父卡的币种子户（按创建时间升序，第一张即默认币种子户）。
  const childrenByParent = new Map<string, typeof accountSnapshot>();
  for (const row of accountSnapshot) {
    if (row.isAggregate || !row.parentId) continue;
    const parent = snapshotById.get(row.parentId);
    if (!parent || parent.kind !== AccountKind.bank_credit || !parent.isAggregate) continue;
    const list = childrenByParent.get(parent.id) ?? [];
    list.push(row);
    childrenByParent.set(parent.id, list);
  }
  const createdAtMs = (row: { createdAt?: Date | null }) =>
    row.createdAt ? row.createdAt.getTime() : Number.MAX_SAFE_INTEGER;
  for (const list of childrenByParent.values()) {
    list.sort((a, b) => createdAtMs(a) - createdAtMs(b) || a.id.localeCompare(b.id));
  }

  type LedgerGroup = { storageId: string; memberIds: string[] };
  type RequestedGroup = {
    storageId: string;
    memberIds: string[];
    isAggregateParent: boolean;
    parentCurrency?: string;
    parentHouseholdId?: string;
    children?: Array<LedgerGroup & { currency: string }>;
  };
  // Resolve every requested card from one bounded household card snapshot;
  // do not issue primary/group/supplementary lookups once per card.
  const groupByAccountId = new Map<string, RequestedGroup>();
  for (const account of accounts) {
    if (account.kind !== AccountKind.bank_credit) continue;
    const snapshotAccount = snapshotById.get(account.id) ?? account;
    if (snapshotAccount.isAggregate) {
      const children = childrenByParent.get(snapshotAccount.id) ?? [];
      const childGroups = children.map((child) => {
        const memberIds = resolveCreditBillAccountIds(child as CreditBillAccountInput);
        return {
          currency: normalizeCurrency(child.currency),
          storageId: memberIds[0] ?? child.id,
          memberIds,
        };
      });
      groupByAccountId.set(account.id, {
        storageId: snapshotAccount.id,
        memberIds: [snapshotAccount.id],
        isAggregateParent: true,
        parentCurrency: normalizeCurrency(snapshotAccount.currency),
        parentHouseholdId: snapshotAccount.householdId,
        children: childGroups,
      });
      continue;
    }
    const memberIds = resolveCreditBillAccountIds(snapshotAccount as CreditBillAccountInput);
    groupByAccountId.set(account.id, {
      storageId: memberIds[0] ?? account.id,
      memberIds,
      isAggregateParent: false,
    });
  }

  const allCycleAccountIds = new Set(ids);
  const ledgerCurrencyById = new Map<string, string>();
  const householdIdByAccountId = new Map<string, string>();
  for (const row of accountSnapshot) {
    ledgerCurrencyById.set(row.id, normalizeCurrency(row.currency));
    householdIdByAccountId.set(row.id, row.householdId);
  }
  for (const account of accounts) {
    ledgerCurrencyById.set(account.id, normalizeCurrency(account.currency));
    householdIdByAccountId.set(account.id, account.householdId);
  }
  for (const group of groupByAccountId.values()) {
    for (const memberId of group.memberIds) allCycleAccountIds.add(memberId);
    for (const child of group.children ?? []) {
      for (const memberId of child.memberIds) allCycleAccountIds.add(memberId);
      ledgerCurrencyById.set(child.storageId, child.currency);
    }
  }

  const cycleIds = [...allCycleAccountIds].filter(id => !snapshotById.get(id)?.isAggregate);
  const rows = await prisma.creditCardCycle.findMany({
    where: { accountId: { in: cycleIds }, isCurrentCycle: true },
    select: CREDIT_CARD_CYCLE_BALANCE_SELECT,
  });
  const currentIds = new Set(rows.map(row => row.accountId));
  const missingIds = cycleIds.filter(id => !currentIds.has(id));
  if (missingIds.length) {
    rows.push(...await prisma.creditCardCycle.findMany({
      where: { accountId: { in: missingIds } },
      orderBy: { statementMonth: "desc" },
      distinct: ["accountId"],
      select: CREDIT_CARD_CYCLE_BALANCE_SELECT,
    }));
  }
  const balanceByCycleAccountId = creditCardDisplayBalancesFromCycles(rows);
  // 外币账单（如华夏美元账单）折成账单币种后并入显示余额：取与该期 cycle 同一账单月的外币折算额。
  const chosenCycleByCycleAccountId = new Map(rows.map(row => [row.accountId, row]));
  const storageIds = new Set<string>();
  for (const group of groupByAccountId.values()) {
    if (group.isAggregateParent) {
      for (const child of group.children ?? []) storageIds.add(child.storageId);
    } else {
      storageIds.add(group.storageId);
    }
  }
  const foreignConvertedByAccountId = await loadForeignBillConvertedByAccountMonth({
    accountIds: Array.from(storageIds),
    householdIdByAccountId,
    accountCurrencyById: ledgerCurrencyById,
  });

  const resolveLedgerValue = (storageId: string, memberIds: string[]) => {
    const id = chosenCycleByCycleAccountId.has(storageId) ? storageId : memberIds.find(id => chosenCycleByCycleAccountId.has(id));
    if (!id) return null;
    const cycle = chosenCycleByCycleAccountId.get(id)!;
    const foreign = foreignConvertedByAccountId.get(id)?.get(cycle.statementMonth) ?? 0;
    return {
      balance: (balanceByCycleAccountId.get(id) ?? 0) + foreign,
      outstanding: toNumber(cycle.cumulativeRemain) - toNumber(cycle.cumulativeOverpaid) + foreign,
    };
  };

  for (const id of ids) {
    const group = groupByAccountId.get(id);
    if (!group) continue;
    if (group.isAggregateParent) {
      billStorageIdByAccountId.set(id, id);
      const childBalances: Array<{ amount: number; outstanding: number; currency: string }> = [];
      const counted = new Set<string>();
      for (const child of group.children ?? []) {
        if (counted.has(child.storageId)) continue;
        counted.add(child.storageId);
        const value = resolveLedgerValue(child.storageId, child.memberIds);
        if (value) childBalances.push({ amount: value.balance, outstanding: value.outstanding, currency: child.currency });
      }
      if (childBalances.length > 0 && group.parentHouseholdId && group.parentCurrency) {
        const conversion = await convertCurrencyAmounts({
          householdId: group.parentHouseholdId,
          toCurrency: group.parentCurrency,
          amounts: childBalances,
          refreshMissing: true,
        });
        balanceByAccountId.set(id, Math.round(conversion.total * 100) / 100);
        const rates = new Map(conversion.rates.map(row => [row.fromCurrency, row.rate]));
        const debt = childBalances.reduce((sum, child) => sum + child.outstanding * (rates.get(child.currency) ?? 0), 0);
        outstandingByAccountId.set(id, Math.round(debt * 100) / 100);
      }
      continue;
    }
    billStorageIdByAccountId.set(id, group.storageId);
    const value = resolveLedgerValue(group.storageId, group.memberIds);
    if (value) {
      balanceByAccountId.set(id, value.balance);
      outstandingByAccountId.set(id, value.outstanding);
    }
  }

  return { balanceByAccountId, outstandingByAccountId, billStorageIdByAccountId, foreignConvertedByAccountId };
}

/**
 * 汇总求和用：同一账单组只计一次（组主卡那一份）。
 *
 * 入参是「每张卡的显示余额」（合并账单组内已是一致值），按 storageId 去重后
 * 求和，避免组内 N 张卡把负债算成 N 倍。
 */
export function sumCreditBalancesByBillGroup(
  rows: Iterable<{ accountId: string; amount: number }>,
  billStorageIdByAccountId: Map<string, string>,
): number {
  const seen = new Set<string>();
  let total = 0;
  for (const row of rows) {
    const storageId = billStorageIdByAccountId.get(row.accountId) ?? row.accountId;
    if (seen.has(storageId)) continue;
    seen.add(storageId);
    total += row.amount;
  }
  return total;
}
