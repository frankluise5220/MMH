import { isCashLedgerAccount, type AccountKindLike } from "@/lib/account-kind-utils";
import { prisma } from "@/lib/db/prisma";
import { AccountKind, FundSubtype, Prisma, TransactionType } from "@prisma/client";
import { toNumber, todayDateBusinessYmd } from "@/lib/date-utils";
import { queryCurrentCashLedgerBalance } from "@/lib/server/detail-page-query";
import { resolveHouseholdTimeZone } from "@/lib/server/business-time-zone";
import { compareDetailEntriesAsc, getDetailEntryDisplayDate } from "@/lib/detail-entry-order";
import {
  applyBalanceAnchorEntry,
  applyBalanceReconcileEntry,
  BALANCE_INITIALIZATION_SOURCE,
  BALANCE_RECONCILE_SOURCE,
  BALANCE_RECONCILE_TARGET_PREFIX,
  getBalanceAnchorTarget,
} from "@/lib/balance-reconcile";
import { isLoanOrSettlementAccountKind } from "@/lib/liability";
import { liabilityPrincipalForAccountSide } from "@/lib/liability";
import { txRecordAccountScopeWhere } from "@/lib/transaction-account-scope";
import { logger } from "@/lib/logger";
import { rowWithLinkedInvestmentDisplayDate } from "@/lib/entry-reorder";
import { computeDepositCashValueByAccount } from "@/lib/server/deposit-lot-balance";
import { loadEntryLinkedInvestmentDisplay } from "@/lib/server/entry-business-display";
import {
  recomputeAggregateAccountBalance,
  refreshParentAggregateBalance,
} from "@/lib/server/account-hierarchy";
import {
  classifyTransactionEditImpact,
  TRANSACTION_BALANCE_IMPACT_FIELDS,
  transactionEditImpactSelect,
} from "@/lib/transaction-edit-impact";

const FX_CONVERSION_SOURCE = "fx_conversion";
/**
 * 券 / 包抵扣的 internal 收入腿。金额已经算在到达账户那笔转账上，
 * 余额折叠时这条腿不再单独累加（2026-12-03 用户口径）。
 */
const VOUCHER_ENTRY_SOURCE = "voucher";
const BALANCE_ENTRY_PAGE_SIZE = 5000;
const BALANCE_WINDOW_MAX_ROWS = 20000;
const BALANCE_WINDOW_DAYS = 31;
const BALANCE_ANCHOR_MAX_ROWS = 2000;
/**
 * 资金侧交易日 = 到账日的投资动作。这些行的到账日只存在业务表
 * （`fund_transactions` / `wealth_transactions`），TxRecord 上没有。
 */
const INVESTMENT_CASH_IN_SUBTYPES = [FundSubtype.redeem, FundSubtype.dividend_cash, FundSubtype.switch_out];

export const BALANCE_ENTRY_SELECT = {
  ...transactionEditImpactSelect(TRANSACTION_BALANCE_IMPACT_FIELDS),
} satisfies Prisma.TxRecordSelect;

type BalanceEntryRow = Prisma.TxRecordGetPayload<{ select: typeof BALANCE_ENTRY_SELECT }>;
export type EntryBalanceChange = { entryId: string; previous?: BalanceEntryRow | null };

/**
 * Whether a transaction edit changed any persisted field used by account-balance
 * folding. Text/category/tag edits can skip the balance maintenance path.
 */
export function balanceEntrySnapshotChanged(
  previous: Partial<BalanceEntryRow> | null | undefined,
  current: Partial<BalanceEntryRow> | null | undefined,
) {
  return classifyTransactionEditImpact(previous, current).balance;
}

type AccountBalanceLike = {
  id: string;
  kind: AccountKind;
  investProductType?: string | null;
  billingDay?: number | null;
};


type BalanceDbClient = Prisma.TransactionClient | typeof prisma;

// ── 日历日键（沿用的历史函数名，口径是 UTC，不是进程本地时区） ──
// 存储契约：DB 的「日历日」字段一律是 UTC 零点。所以日期键必须用 UTC getter，
// 区间边界必须用 Date.UTC 构造。曾用本地 getter/`setHours`：容器 TZ=UTC 时
// `endOfLocalDayKey` 会落到北京时间次日 07:59:59，余额窗口整体偏移一天。
function localDateKey(date: Date) {
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, "0");
  const d = String(date.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function dateFromLocalKey(key: string) {
  const [year, month, day] = key.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day));
}

function addDaysToLocalKey(key: string, days: number) {
  const date = dateFromLocalKey(key);
  date.setUTCDate(date.getUTCDate() + days);
  return localDateKey(date);
}

function endOfLocalDayKey(key: string) {
  const [year, month, day] = key.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day, 23, 59, 59, 999));
}

function roundMoney(value: number) {
  return Number(value.toFixed(2));
}

function isBalanceAnchorEntry(entry: Pick<BalanceEntryRow, "source" | "toNote" | "reconciledBalance">) {
  return getBalanceAnchorTarget(entry) != null;
}

function isDepositAccountLike(account: AccountBalanceLike) {
  return account.kind === AccountKind.deposit || account.investProductType === "deposit";
}

function isDepositDividendEntry(entry: Pick<BalanceEntryRow, "fundSubtype">) {
  return entry.fundSubtype === "dividend_cash" || entry.fundSubtype === "dividend_reinvest";
}

function isDepositPrincipalEntry(
  entry: Pick<BalanceEntryRow, "type" | "fundProductType" | "fundSubtype">,
) {
  return (
    entry.type === TransactionType.investment &&
    entry.fundProductType === "deposit" &&
    !isDepositDividendEntry(entry)
  );
}

function foldBalanceEntry(
  runningBalance: number,
  entry: BalanceEntryRow,
  account: AccountBalanceLike,
) {
  // 券 / 包收入腿：券包金额已经算在到达账户的那笔转账上（amountForAccount），
  // 这里不能再单独累加，否则到达账户会多出一份券包（2026-12-03 口径）。
  if (entry.source === VOUCHER_ENTRY_SOURCE) return runningBalance;
  if (account.kind === AccountKind.bank_credit) return 0;
  if (isDepositAccountLike(account) && isBalanceAnchorEntry(entry)) return runningBalance;
  // Deposit principal is maintained from deposit lots and redemptions, not
  // by folding the investment cash-flow rows a second time.
  if (isDepositAccountLike(account) && isDepositPrincipalEntry(entry)) {
    return runningBalance;
  }
  if (isLoanOrSettlementAccountKind(account.kind)) {
    if (isBalanceAnchorEntry(entry)) {
      return applyBalanceReconcileEntry(runningBalance, entry, account.id);
    }
    if (entry.type !== TransactionType.transfer) {
      // 往来款账户允许直接记收入 / 支出（isIncomeExpensePostingAccount 放行 settlement），
      // 这类行没有任何往来本金腿，必须按普通账户口径计入，否则记了账余额不动
      // （2026-12-04 用户报障）。贷款账户不开放直接记收支，仍只认 transfer 本金腿。
      return account.kind === AccountKind.settlement
        ? applyBalanceAnchorEntry(runningBalance, entry, account.id)
        : runningBalance;
    }
    return runningBalance + liabilityPrincipalForAccountSide(entry, account.id);
  }
  return applyBalanceAnchorEntry(runningBalance, entry, account.id);
}

function balanceEntryDelta(entry: BalanceEntryRow, account: AccountBalanceLike) {
  if (entry.source === VOUCHER_ENTRY_SOURCE) return 0;
  if (isBalanceAnchorEntry(entry)) return null;
  if (isLoanOrSettlementAccountKind(account.kind)) {
    if (entry.type !== TransactionType.transfer) {
      // 与 foldBalanceEntry 同口径：往来款项上的普通收支按普通账户增量处理。
      return account.kind === AccountKind.settlement
        ? applyBalanceReconcileEntry(0, entry, account.id)
        : 0;
    }
    return liabilityPrincipalForAccountSide(entry, account.id);
  }
  return applyBalanceReconcileEntry(0, entry, account.id);
}

function entryTouchesAccount(entry: Pick<BalanceEntryRow, "accountId" | "toAccountId" | "source">, accountId: string) {
  if (entry.accountId === accountId) return true;
  return entry.toAccountId === accountId && entry.source !== FX_CONVERSION_SOURCE;
}

/**
 * 余额的「生效日」必须与明细排序 / 展示用同一份数据。
 *
 * 基金 / 理财独立交易的 TxRecord 上没有 fundSubtype / fundArrivalDate（业务事实
 * 只存在 fund_transactions / wealth_transactions，见 transactions/detail 的
 * isFundLikeIndependentEdit 分支），而 `getDetailEntryDisplayDate` 判定「赎回资金
 * 何时进/出现金账户」依赖这两列。缺这份回填时，赎回资金会在申请日（date）就改变
 * 现金账户余额，与明细里按到账日排序的行互相矛盾
 * （2026-10-16 用户报告：招行账户 10-08 到账的赎回排在 09-24）。
 */
async function decorateBalanceRowsWithInvestmentDisplay(
  db: BalanceDbClient,
  hidFilter: { householdId?: string } | undefined,
  rows: BalanceEntryRow[],
): Promise<BalanceEntryRow[]> {
  if (rows.length === 0 || !hidFilter?.householdId) return rows;
  const links = await loadEntryLinkedInvestmentDisplay(
    rows.filter((row) => row.type === TransactionType.investment).map((row) => row.id),
    hidFilter.householdId,
    db,
  );
  if (links.fund.size === 0 && links.wealth.size === 0) return rows;
  return rows.map((row) =>
    rowWithLinkedInvestmentDisplayDate(
      row,
      links.fund.get(row.id) ?? null,
      links.wealth.get(row.id) ?? null,
    ),
  );
}

async function foldLoadedAccountBalances(
  accounts: AccountBalanceLike[],
  rows: BalanceEntryRow[],
  hidFilter: { householdId?: string } | undefined,
  todayKey: string,
) {
  const displayRows = await decorateBalanceRowsWithInvestmentDisplay(prisma, hidFilter, rows);
  const byAccount = new Map(accounts.map((account) => [account.id, [] as BalanceEntryRow[]]));
  for (const row of displayRows) {
    if (row.accountId) byAccount.get(row.accountId)?.push(row);
    if (row.toAccountId && row.toAccountId !== row.accountId && row.source !== FX_CONVERSION_SOURCE) {
      byAccount.get(row.toAccountId)?.push(row);
    }
  }
  return accounts.map((account) => {
    const ordered = (byAccount.get(account.id) ?? [])
      .filter((row) => localDateKey(getDetailEntryDisplayDate(row, account.id)) <= todayKey)
      .sort((a, b) => compareDetailEntriesAsc(a, b, account.id));
    return [account.id, ordered.reduce((balance, row) => foldBalanceEntry(balance, row, account), 0)] as const;
  });
}

function entryAffectsBalance(
  entry: BalanceEntryRow,
  accountId: string,
  anchor: BalanceEntryRow | null,
  todayKey: string,
) {
  if (!entryTouchesAccount(entry, accountId)) return false;
  const entryDay = localDateKey(getDetailEntryDisplayDate(entry, accountId));
  if (entryDay > todayKey) return false;
  if (anchor && compareDetailEntriesAsc(anchor, entry, accountId) >= 0) return false;
  return true;
}

export async function computeAccountDisplayBalances(
  accounts: AccountBalanceLike[],
  hidFilter?: { householdId?: string },
) {
  const accountIds = accounts.map((account) => account.id).filter(Boolean);
  const result = new Map<string, number>();
  if (accountIds.length === 0) return result;
  // 「今天」按账簿设置的业务时区算，容器 TZ 只是兜底。
  const todayKey = todayDateBusinessYmd(await resolveHouseholdTimeZone(hidFilter?.householdId));
  const depositAccountIds = accounts
    .filter((account) => account.kind === AccountKind.deposit || account.investProductType === "deposit")
    .map((account) => account.id);

  const txWhere = {
    deletedAt: null,
    ...(hidFilter ?? {}),
  };

  if (depositAccountIds.length > 0) {
    // 存款账户的余额就是存单的现金价值：未结清存单的剩余本金合计。
    // 口径与存款视图「持有/失效」列表共用 computeDepositCashValueByAccount，
    // 不再叠加该账户上的普通收支 —— 那些钱没有对应存单，叠进来就会出现
    // 「没有存单却有余额」（2026-10-27 用户裁定：余额就是余额，存单的现金价值）。
    const depositEntries = await prisma.txRecord.findMany({
      where: {
        ...txWhere,
        type: TransactionType.investment,
        fundProductType: "deposit",
        OR: [
          { accountId: { in: depositAccountIds } },
          { toAccountId: { in: depositAccountIds } },
        ],
      },
      select: {
        id: true,
        date: true,
        accountId: true,
        toAccountId: true,
        amount: true,
        fundArrivalAmount: true,
        depositInterest: true,
        fundSubtype: true,
        fundName: true,
        fundCode: true,
        fundArrivalDate: true,
        // 存单分桶用产品 id 做稳定身份（见 depositLotProductKey），名称/代码可能为空。
        depositProductId: true,
        depositSourceEntryId: true,
      },
      orderBy: [{ date: "asc" }, { createdAt: "asc" }, { id: "asc" }],
    });

    const cashValue = computeDepositCashValueByAccount({
      entries: depositEntries,
      asOfKey: todayKey,
      accountIds: depositAccountIds,
    });
    for (const id of depositAccountIds) {
      result.set(id, cashValue.byAccountId.get(id) ?? 0);
    }
  }

  const nonDepositAccounts = accounts.filter(
    (account) => account.kind !== AccountKind.deposit && account.investProductType !== "deposit",
  );
  const foldableAccounts = nonDepositAccounts.filter((account) => account.kind !== AccountKind.bank_credit);
  for (const account of nonDepositAccounts) {
    if (account.kind === AccountKind.bank_credit) {
      // Credit-card balances come from the cycle cache, not transaction folding.
      result.set(account.id, 0);
    }
  }

  if (foldableAccounts.length > 0) {
    // Keep the single-query path for small ledgers. The extra row detects
    // overflow; it is a memory threshold, never a limit on the balance input.
    const readBoundedRows = (ids: string[]) => prisma.txRecord.findMany({
      where: { ...txWhere, ...txRecordAccountScopeWhere(ids) },
      select: BALANCE_ENTRY_SELECT,
      take: BALANCE_WINDOW_MAX_ROWS + 1,
    });
    let rows = await readBoundedRows(foldableAccounts.map((account) => account.id));
    if (rows.length <= BALANCE_WINDOW_MAX_ROWS) {
      for (const [id, balance] of await foldLoadedAccountBalances(foldableAccounts, rows, hidFilter, todayKey)) {
        result.set(id, balance);
      }
    } else {
      rows = [];
      for (const account of foldableAccounts) {
        const accountRows = await readBoundedRows([account.id]);
        const balance = accountRows.length <= BALANCE_WINDOW_MAX_ROWS
          ? (await foldLoadedAccountBalances([account], accountRows, hidFilter, todayKey))[0][1]
          : await foldAccountBalanceBatched(account, hidFilter, { todayKey });
        result.set(account.id, balance);
      }
    }
  }

  return result;
}

/**
 * 存款账户上的「非存单款项」净额：普通收支、转账、利息等不构成存单的流水。
 *
 * 余额口径已经裁定为「存单的现金价值」，这些钱不再计入余额；但它们不能凭空
 * 消失，存款视图要能提示「该账户另有 ¥X 非存单款项未计入余额」，否则用户只会
 * 看到余额变小。折叠口径与旧版本一致（`foldBalanceEntry` 在存款账户上本来就
 * 跳过存单本金行），因此这里的金额正是新旧口径的差额来源。
 */
export async function computeDepositNonCertificateBalances(
  accounts: AccountBalanceLike[],
  hidFilter?: { householdId?: string },
) {
  const result = new Map<string, number>();
  const depositAccounts = accounts.filter((account) => isDepositAccountLike(account));
  if (depositAccounts.length === 0) return result;
  const accountIds = depositAccounts.map((account) => account.id);
  const todayKey = todayDateBusinessYmd(await resolveHouseholdTimeZone(hidFilter?.householdId));
  const isOnOrBeforeToday = (date: Date) => localDateKey(date) <= todayKey;

  const rows = await prisma.txRecord.findMany({
    where: {
      deletedAt: null,
      ...(hidFilter ?? {}),
      ...txRecordAccountScopeWhere(accountIds),
    },
    select: BALANCE_ENTRY_SELECT,
  });

  const displayRows = await decorateBalanceRowsWithInvestmentDisplay(prisma, hidFilter, rows);
  const displayRowById = new Map(displayRows.map((row) => [row.id, row]));

  const rowsByAccountId = new Map<string, typeof rows>();
  for (const accountId of accountIds) rowsByAccountId.set(accountId, []);
  for (const entry of rows) {
    if (entry.accountId && rowsByAccountId.has(entry.accountId)) {
      rowsByAccountId.get(entry.accountId)?.push(entry);
    }
    if (entry.source !== FX_CONVERSION_SOURCE && entry.toAccountId && rowsByAccountId.has(entry.toAccountId)) {
      rowsByAccountId.get(entry.toAccountId)?.push(entry);
    }
  }

  for (const account of depositAccounts) {
    const orderedRows = (rowsByAccountId.get(account.id) ?? [])
      .map((entry) => displayRowById.get(entry.id) ?? entry)
      .filter((entry) => isOnOrBeforeToday(getDetailEntryDisplayDate(entry, account.id)))
      .sort((a, b) => compareDetailEntriesAsc(a, b, account.id));
    let runningBalance = 0;
    for (const entry of orderedRows) {
      if (isBalanceAnchorEntry(entry)) continue;
      runningBalance = foldBalanceEntry(runningBalance, entry, account);
    }
    result.set(account.id, roundMoney(runningBalance));
  }
  return result;
}

export async function computeLoanPrincipalBalancesAsOf(
  accounts: AccountBalanceLike[],
  hidFilter: { householdId?: string } | undefined,
  asOfDate: Date,
  options?: {
    excludeEntryId?: string | null;
    // 传入事务 client 时，余额计算能看到同一事务里尚未提交的借还款流水
    client?: Prisma.TransactionClient | typeof prisma;
  },
) {
  const db = options?.client ?? prisma;
  const accountIds = accounts
    .filter((account) => isLoanOrSettlementAccountKind(account.kind))
    .map((account) => account.id)
    .filter(Boolean);
  const result = new Map<string, number>();
  for (const accountId of accountIds) {
    result.set(accountId, 0);
  }
  if (accountIds.length === 0 || !Number.isFinite(asOfDate.getTime())) return result;

  const asOfDateKey = asOfDate.toISOString().slice(0, 10);
  const txRows = await db.txRecord.findMany({
    where: {
      deletedAt: null,
      ...(hidFilter ?? {}),
      ...txRecordAccountScopeWhere(accountIds),
      ...(options?.excludeEntryId ? { id: { not: options.excludeEntryId } } : {}),
    },
    select: {
      id: true,
      date: true,
      postedAt: true,
      createdAt: true,
      dayOrder: true,
      type: true,
      amount: true,
      accountId: true,
      toAccountId: true,
      toNote: true,
      source: true,
      principalAmount: true,
      fundSubtype: true,
      fundConfirmDate: true,
      fundArrivalDate: true,
    },
  });

  const txByAccountId = new Map<string, typeof txRows>();
  for (const accountId of accountIds) {
    txByAccountId.set(accountId, []);
  }
  for (const entry of txRows) {
    if (entry.accountId && txByAccountId.has(entry.accountId)) {
      txByAccountId.get(entry.accountId)?.push(entry);
    }
    if (entry.source !== FX_CONVERSION_SOURCE && entry.toAccountId && txByAccountId.has(entry.toAccountId)) {
      txByAccountId.get(entry.toAccountId)?.push(entry);
    }
  }

  for (const accountId of accountIds) {
    const orderedRows = (txByAccountId.get(accountId) ?? [])
      .filter((entry) => getDetailEntryDisplayDate(entry, accountId).toISOString().slice(0, 10) <= asOfDateKey)
      .sort((a, b) => compareDetailEntriesAsc(a, b, accountId));
    let runningBalance = 0;
    for (const entry of orderedRows) {
      const reconcileTarget = getBalanceAnchorTarget(entry);
      if (reconcileTarget != null) {
        runningBalance = reconcileTarget;
        continue;
      }
      if (entry.type !== TransactionType.transfer) continue;
      runningBalance += liabilityPrincipalForAccountSide(entry, accountId);
    }
    result.set(accountId, runningBalance);
  }

  return result;
}

async function findFirstBalanceEntryKey(
  db: BalanceDbClient,
  accountId: string,
  hidFilter?: { householdId?: string },
) {
  const aggregate = await db.txRecord.aggregate({
    where: {
      deletedAt: null,
      ...(hidFilter ?? {}),
      ...txRecordAccountScopeWhere([accountId]),
    },
    _min: {
      date: true,
      postedAt: true,
      fundArrivalDate: true,
    },
  });
  const dates = [
    aggregate._min.date,
    aggregate._min.postedAt,
    aggregate._min.fundArrivalDate,
  ].filter((date): date is Date => date instanceof Date && !Number.isNaN(date.getTime()));
  if (dates.length === 0) return null;
  return dates.reduce((min, date) => {
    const key = localDateKey(date);
    return key < min ? key : min;
  }, localDateKey(dates[0]));
}

async function findBalanceWindowRows(
  db: BalanceDbClient,
  accountId: string,
  hidFilter: { householdId?: string } | undefined,
  startKeyExclusive: string,
  endKeyInclusive: string,
  excludeEntryIds: Set<string>,
) {
  const where = buildBalanceWindowWhere(accountId, hidFilter, startKeyExclusive, endKeyInclusive);
  const filteredWhere =
    excludeEntryIds.size > 0
      ? { AND: [where, { id: { notIn: Array.from(excludeEntryIds) } }] }
      : where;

  const count = await db.txRecord.count({ where: filteredWhere });
  if (count === 0) return { rows: [] as BalanceEntryRow[], tooMany: false, count };
  if (count > BALANCE_WINDOW_MAX_ROWS) {
    // Do not page an over-limit window into Node memory. The caller narrows the
    // window first and falls back to the bounded day fold only when needed.
    return { rows: [] as BalanceEntryRow[], tooMany: true, count };
  }

  const rows: BalanceEntryRow[] = [];
  for (let skip = 0; skip < count; skip += BALANCE_ENTRY_PAGE_SIZE) {
    const page = await db.txRecord.findMany({
      where: filteredWhere,
      select: BALANCE_ENTRY_SELECT,
      orderBy: [{ date: "asc" }, { createdAt: "asc" }, { id: "asc" }],
      skip,
      take: BALANCE_ENTRY_PAGE_SIZE,
    });
    rows.push(...page);
  }

  return {
    rows,
    tooMany: false,
    count,
  };
}

function buildBalanceWindowWhere(
  accountId: string,
  hidFilter: { householdId?: string } | undefined,
  startKeyExclusive: string,
  endKeyInclusive: string,
) {
  const lowerBound = dateFromLocalKey(startKeyExclusive);
  const upperBound = dateFromLocalKey(addDaysToLocalKey(endKeyInclusive, 2));
  const range = { gt: lowerBound, lte: upperBound };
  return {
    deletedAt: null,
    ...(hidFilter ?? {}),
    AND: [
      txRecordAccountScopeWhere([accountId]),
      {
        OR: [
          { date: range },
          { postedAt: range },
          { fundArrivalDate: range },
          // 赎回 / 现金分红 / 转出的资金侧交易日是到账日，而到账日只存在
          // 业务表，TxRecord 上没有。窗口必须按到账日切：否则申请日在窗口 A、
          // 到账日在窗口 B 的行，会在 A 被精筛丢弃、在 B 又被日期粗筛排除，
          // 永远不计入余额（2026-10-18 用户报告：09-24 申请、10-08 到账的
          // 14476.83 赎回被漏，账户余额少这笔）。
          {
            EntryBusinessLinkCash: {
              some: {
                deletedAt: null,
                OR: [
                  {
                    FundTransaction: {
                      is: {
                        cashAccountId: accountId,
                        deletedAt: null,
                        fundSubtype: { in: INVESTMENT_CASH_IN_SUBTYPES },
                        arrivalDate: range,
                      },
                    },
                  },
                  {
                    WealthTransaction: {
                      is: {
                        cashAccountId: accountId,
                        deletedAt: null,
                        action: { in: INVESTMENT_CASH_IN_SUBTYPES },
                        arrivalDate: range,
                      },
                    },
                  },
                ],
              },
            },
          },
        ],
      },
    ],
  } satisfies Prisma.TxRecordWhereInput;
}

function balanceAnchorMatchWhere() {
  // 两类锚点：①「余额校准 / 期初余额」行（备注前缀带目标值）；
  // ② 已「对账」锁定的行（reconciledBalance 非空）。两者在余额折叠里语义相同。
  return {
    OR: [
      {
        source: { in: [BALANCE_RECONCILE_SOURCE, BALANCE_INITIALIZATION_SOURCE] },
        toNote: { startsWith: BALANCE_RECONCILE_TARGET_PREFIX },
      },
      { reconciledBalance: { not: null } },
    ],
  } satisfies Prisma.TxRecordWhereInput;
}

function findBalanceAnchorSegmentIndex(
  anchors: BalanceEntryRow[],
  row: BalanceEntryRow,
  accountId: string,
) {
  let low = 0;
  let high = anchors.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (compareDetailEntriesAsc(anchors[middle], row, accountId) < 0) {
      low = middle + 1;
    } else {
      high = middle;
    }
  }
  return low;
}

/**
 * Exported for regression coverage. Production callers should use
 * `foldAccountBalanceBatched`.
 */
export async function foldOversizedBalanceWindow(
  db: BalanceDbClient,
  account: AccountBalanceLike,
  hidFilter: { householdId?: string } | undefined,
  startKeyExclusive: string,
  endKeyInclusive: string,
  excludeEntryIds: Set<string>,
  startingBalance: number,
) {
  const windowWhere = buildBalanceWindowWhere(
    account.id,
    hidFilter,
    startKeyExclusive,
    endKeyInclusive,
  );
  const excludedWhere =
    excludeEntryIds.size > 0
      ? { AND: [windowWhere, { id: { notIn: Array.from(excludeEntryIds) } }] }
      : windowWhere;
  const anchorMatch = balanceAnchorMatchWhere();

  const anchorWhere = { AND: [excludedWhere, anchorMatch] };
  const anchorCount = await db.txRecord.count({ where: anchorWhere });
  if (anchorCount > BALANCE_ANCHOR_MAX_ROWS) {
    throw new Error(
      `account balance window has ${anchorCount} anchor rows; refusing to fold ` +
        `${account.id} ${startKeyExclusive}..${endKeyInclusive}`,
    );
  }
  const anchors = await db.txRecord.findMany({
    where: anchorWhere,
    select: BALANCE_ENTRY_SELECT,
    orderBy: [{ date: "asc" }, { createdAt: "asc" }, { id: "asc" }],
  });
  const orderedAnchors = (await decorateBalanceRowsWithInvestmentDisplay(db, hidFilter, anchors))
    .filter((row) => getBalanceAnchorTarget(row) != null)
    .filter((row) => {
      const day = localDateKey(getDetailEntryDisplayDate(row, account.id));
      return day > startKeyExclusive && day <= endKeyInclusive;
    })
    .sort((a, b) => compareDetailEntriesAsc(a, b, account.id));

  // The normal path sorts the whole window and folds in comparator order.
  // Keep that semantics without loading the window: accumulate ordinary rows
  // into the segment after the last preceding anchor, then apply each segment
  // after its anchor resets the running balance.
  const segmentDeltas = new Array<number>(orderedAnchors.length + 1).fill(0);
  let cursorId: string | null = null;
  while (true) {
    const page = await db.txRecord.findMany({
      where: cursorId
        ? { AND: [excludedWhere, { id: { gt: cursorId } }] }
        : excludedWhere,
      select: BALANCE_ENTRY_SELECT,
      orderBy: { id: "asc" },
      take: BALANCE_ENTRY_PAGE_SIZE,
    });
    if (page.length === 0) break;
    for (const row of await decorateBalanceRowsWithInvestmentDisplay(db, hidFilter, page)) {
      if (isBalanceAnchorEntry(row)) continue;
      const day = localDateKey(getDetailEntryDisplayDate(row, account.id));
      if (day <= startKeyExclusive || day > endKeyInclusive) continue;
      const segmentIndex = findBalanceAnchorSegmentIndex(orderedAnchors, row, account.id);
      segmentDeltas[segmentIndex] += foldBalanceEntry(0, row, account);
    }
    cursorId = page.at(-1)?.id ?? null;
    if (!cursorId || page.length < BALANCE_ENTRY_PAGE_SIZE) break;
  }

  let runningBalance = startingBalance + segmentDeltas[0];
  for (let index = 0; index < orderedAnchors.length; index += 1) {
    runningBalance = foldBalanceEntry(runningBalance, orderedAnchors[index], account);
    runningBalance += segmentDeltas[index + 1];
  }

  return runningBalance;
}

type BalanceFoldRangeResult = {
  balance: number;
  asOfKey: string;
  done: boolean;
};

async function foldAccountBalanceRange(
  account: AccountBalanceLike,
  hidFilter: { householdId?: string } | undefined,
  options?: {
    client?: BalanceDbClient;
    fromKeyExclusive?: string;
    toKeyInclusive?: string;
    todayKey?: string;
    startingBalance?: number;
    excludeEntryIds?: Iterable<string>;
    maxWindows?: number;
  },
): Promise<BalanceFoldRangeResult> {
  // 「今天」按账簿设置的业务时区算，容器 TZ 只是兜底。
  const todayKey = options?.todayKey ?? todayDateBusinessYmd(await resolveHouseholdTimeZone(hidFilter?.householdId));
  const targetKey = options?.toKeyInclusive && options.toKeyInclusive < todayKey
    ? options.toKeyInclusive
    : todayKey;
  if (account.kind === AccountKind.bank_credit) {
    return {
      balance: 0,
      asOfKey: targetKey,
      done: true,
    };
  }
  const db = options?.client ?? prisma;
  const excludeEntryIds = new Set(options?.excludeEntryIds ?? []);
  const maxWindows = Number.isFinite(options?.maxWindows)
    ? Math.max(1, Math.floor(options?.maxWindows ?? 1))
    : Number.POSITIVE_INFINITY;
  let cursor: string;
  if (options?.fromKeyExclusive) {
    cursor = options.fromKeyExclusive;
  } else {
    const firstKey = await findFirstBalanceEntryKey(db, account.id, hidFilter);
    if (!firstKey) {
      return {
        balance: options?.startingBalance ?? 0,
        asOfKey: targetKey,
        done: true,
      };
    }
    cursor = addDaysToLocalKey(firstKey, -1);
  }

  let runningBalance = options?.startingBalance ?? 0;
  if (cursor >= targetKey) {
    return {
      balance: runningBalance,
      asOfKey: cursor,
      done: true,
    };
  }

  let windowDays = BALANCE_WINDOW_DAYS;
  let processedWindows = 0;
  while (cursor < targetKey) {
    const windowEnd = addDaysToLocalKey(cursor, windowDays) < targetKey
      ? addDaysToLocalKey(cursor, windowDays)
      : targetKey;
    const { rows, tooMany } = await findBalanceWindowRows(
      db,
      account.id,
      hidFilter,
      cursor,
      windowEnd,
      excludeEntryIds,
    );
    if (tooMany && windowDays > 1) {
      windowDays = Math.max(1, Math.floor(windowDays / 2));
      continue;
    }
    if (tooMany) {
      runningBalance = await foldOversizedBalanceWindow(
        db,
        account,
        hidFilter,
        cursor,
        windowEnd,
        excludeEntryIds,
        runningBalance,
      );
      cursor = windowEnd;
      windowDays = BALANCE_WINDOW_DAYS;
      processedWindows += 1;
      if (processedWindows >= maxWindows && cursor < targetKey) {
        return { balance: runningBalance, asOfKey: cursor, done: false };
      }
      continue;
    }

    const displayRows = await decorateBalanceRowsWithInvestmentDisplay(db, hidFilter, rows);
    displayRows.sort((a, b) => compareDetailEntriesAsc(a, b, account.id));
    for (const row of displayRows) {
      const day = localDateKey(getDetailEntryDisplayDate(row, account.id));
      if (day <= cursor || day > windowEnd) continue;
      runningBalance = foldBalanceEntry(runningBalance, row, account);
    }
    cursor = windowEnd;
    windowDays = BALANCE_WINDOW_DAYS;
    processedWindows += 1;
    if (processedWindows >= maxWindows && cursor < targetKey) {
      return { balance: runningBalance, asOfKey: cursor, done: false };
    }
  }

  return {
    balance: runningBalance,
    asOfKey: cursor,
    done: true,
  };
}

export async function foldAccountBalanceBatched(
  account: AccountBalanceLike,
  hidFilter: { householdId?: string } | undefined,
  options?: {
    client?: BalanceDbClient;
    fromKeyExclusive?: string;
    todayKey?: string;
    startingBalance?: number;
    excludeEntryIds?: Iterable<string>;
  },
) {
  const result = await foldAccountBalanceRange(account, hidFilter, options);
  return result.balance;
}

async function loadLastBalanceAnchor(
  accountId: string,
  todayKey?: string,
  hidFilter?: { householdId?: string },
) {
  const effectiveTodayKey = todayKey ?? (await resolveHouseholdTimeZone(hidFilter?.householdId));
  const where = {
    deletedAt: null,
    ...(hidFilter ?? {}),
    AND: [txRecordAccountScopeWhere([accountId]), balanceAnchorMatchWhere()],
  } satisfies Prisma.TxRecordWhereInput;
  let lastAnchor: BalanceEntryRow | null = null;
  let cursorId: string | null = null;
  while (true) {
    const page = await prisma.txRecord.findMany({
      where: cursorId ? { AND: [where, { id: { gt: cursorId } }] } : where,
      select: BALANCE_ENTRY_SELECT,
      orderBy: { id: "asc" },
      take: BALANCE_ENTRY_PAGE_SIZE,
    });
    if (page.length === 0) break;
    for (const row of page) {
      if (getBalanceAnchorTarget(row) == null) continue;
      if (localDateKey(getDetailEntryDisplayDate(row, accountId)) > effectiveTodayKey) continue;
      if (!lastAnchor || compareDetailEntriesAsc(lastAnchor, row, accountId) < 0) {
        lastAnchor = row;
      }
    }
    cursorId = page.at(-1)?.id ?? null;
    if (!cursorId || page.length < BALANCE_ENTRY_PAGE_SIZE) break;
  }
  return lastAnchor;
}

async function advanceStoredBalanceToToday(
  account: AccountBalanceLike,
  storedBalance: number,
  asOf: Date | null | undefined,
  hidFilter?: { householdId?: string },
  options?: {
    excludeEntryIds?: Iterable<string>;
  },
) {
  if (!asOf) {
    // Missing timestamps are upgraded accounts. Treat the persisted balance as
    // the current baseline in request paths; the system task bootstraps the
    // timestamp with a full fold outside the user request.
    return storedBalance;
  }
  // 「今天」按业务时区算：容器未设置 TZ 时进程时区是 UTC，会比北京时间晚 8 小时。
  const todayKey = todayDateBusinessYmd(await resolveHouseholdTimeZone(hidFilter?.householdId));
  const asOfKey = localDateKey(asOf);
  if (asOfKey >= todayKey) return storedBalance;
  return foldAccountBalanceBatched(account, hidFilter, {
    fromKeyExclusive: asOfKey,
    startingBalance: storedBalance,
    excludeEntryIds: options?.excludeEntryIds,
  });
}

function isStandaloneCash(account: AccountKindLike & { parentId?: string | null }) {
  return isCashLedgerAccount(account) && account.kind !== AccountKind.bank_credit
    && !account.parentId && !account.isAggregate && account.investProductType !== "deposit";
}

export function cashBalanceNeedsRepair(
  account: (AccountKindLike & { parentId?: string | null; balance: unknown }) | null | undefined,
  ledgerClosingBalance: number | undefined,
) {
  return !!account && isStandaloneCash(account) && ledgerClosingBalance != null
    && Number.isFinite(ledgerClosingBalance) && Math.abs(ledgerClosingBalance - toNumber(account.balance)) >= 0.005;
}

async function writeAccountBalance(
  accountId: string,
  balance: number,
  asOf: Date,
  expectedAsOf: Date | null | undefined,
  expectedBalance: Prisma.Decimal,
) {
  const updated = await prisma.account.updateMany({
    where: {
      id: accountId,
      // Every same-day write shares the same cutoff. Guard the actual baseline too.
      balance: expectedBalance,
      balanceRecomputedAt: expectedAsOf ?? null,
    },
    data: {
      balance: roundMoney(balance).toFixed(2),
      balanceRecomputedAt: asOf,
    },
  });
  return updated.count > 0;
}

/**
 * Mark accounts whose cached `Account.balance` can no longer be trusted.
 *
 * `balanceRecomputedAt = null` is the single "not verified against the ledger"
 * signal: the background maintenance pass treats it as a full-recompute
 * request instead of adopting the stored number as a baseline. Anything that
 * fails to update the cached balance (incremental apply, optimistic-lock loss,
 * a non-final import batch) must call this, otherwise the error becomes
 * permanent — the old advance-only pass could never look back at history.
 */
export async function markAccountBalancesDirty(accountIds: Iterable<string | null | undefined>) {
  const ids = Array.from(new Set(Array.from(accountIds).filter((id): id is string => Boolean(id))));
  if (ids.length === 0) return 0;
  const updated = await prisma.account
    .updateMany({ where: { id: { in: ids } }, data: { balanceRecomputedAt: null } })
    .catch(() => ({ count: 0 }));
  if (updated.count === 0) {
    logger.warn("failed to mark account balances dirty", "account-balance", { accountIds: ids });
  }
  return updated.count;
}

async function advanceAccountBalanceStep(accountId: string) {
  const acc = await prisma.account.findUnique({
    where: { id: accountId },
    select: {
      id: true,
      householdId: true,
      kind: true,
      investProductType: true,
      billingDay: true,
      balance: true,
      balanceRecomputedAt: true,
      // 下面写完余额要判断要不要刷新父级聚合账户，所以 parentId 必须一起取；
      // 多币种信用卡父卡本身是聚合账户，余额由子户账单折算汇总，不能被写成 0。
      parentId: true,
      isAggregate: true,
    },
  });
  if (!acc) return false;

  // 「今天」按业务时区算：容器未设置 TZ 时进程时区是 UTC，会比北京时间晚 8 小时。
  const todayKey = todayDateBusinessYmd(await resolveHouseholdTimeZone(acc.householdId));
  const todayEnd = endOfLocalDayKey(todayKey);
  const account = {
    id: acc.id,
    kind: acc.kind,
    investProductType: acc.investProductType,
    billingDay: acc.billingDay,
  };

  if (acc.kind === AccountKind.bank_credit) {
    if (acc.isAggregate) {
      if (acc.balanceRecomputedAt && localDateKey(acc.balanceRecomputedAt) >= todayKey) return false;
      const recomputed = await recomputeAggregateAccountBalance(prisma, accountId).catch(() => null);
      return recomputed != null;
    }
    if (acc.balanceRecomputedAt && localDateKey(acc.balanceRecomputedAt) >= todayKey) return false;
    const saved = await writeAccountBalance(accountId, 0, todayEnd, acc.balanceRecomputedAt, acc.balance).catch(() => false);
    if (acc.parentId) await refreshParentAggregateBalance(prisma, [accountId]).catch(() => {});
    return saved;
  }

  if (isDepositAccountLike(account)) {
    if (acc.balanceRecomputedAt && localDateKey(acc.balanceRecomputedAt) >= todayKey) return false;
    return recalcAndSaveAccountBalance(accountId).catch(() => false);
  }

  // 普通账户：每次维护都做一次全量重算，而不是「拿现有的存储值当基线往后推」。
  //
  // 后者的问题在于：只要增量维护漏过一次（写流水时失败、导入不是末批、
  // 历史数据直接写库），存储值就永久带着那次误差，而且每轮维护都把这个错值
  // 当起点继续往前折叠——它永远不会被纠正，页头余额于是长期和明细首行不一致。
  // 全量重算把「存储值」重新拉回账本证据上，任何漏账最多在下一次维护时自愈。
  if (acc.balanceRecomputedAt && localDateKey(acc.balanceRecomputedAt) >= todayKey) return false;
  return recalcAndSaveAccountBalance(accountId).catch(() => false);
}

/**
 * Recalculate an account's display balance and persist it to Account.balance.
 * For incoming-side records, the receiver always treats the flow as positive.
 */
export async function recalcAndSaveAccountBalance(accountId: string, cashRepair?: { householdId: string }) {
  const acc = await prisma.account.findUnique({
    where: { id: accountId, ...(cashRepair ? { householdId: cashRepair.householdId, isPlaceholder: false } : {}) },
    select: {
      id: true,
      householdId: true,
      kind: true,
      investProductType: true,
      billingDay: true,
      balance: true,
      balanceRecomputedAt: true,
      isAggregate: true,
      parentId: true,
    },
  });
  if (!acc || (cashRepair && !isStandaloneCash(acc))) return false;
  // 多币种父账户没有自己的明细（2026-10-18）：余额 = 子户按本位币折算合计。
  // 走下面的记录重算会把它冲成 0，所以这里直接交给聚合重算。
  if (acc.isAggregate) {
    await recomputeAggregateAccountBalance(prisma, accountId).catch(() => null);
    return true;
  }
  // 「今天」按业务时区算：容器未设置 TZ 时进程时区是 UTC，会比北京时间晚 8 小时。
  const todayKey = todayDateBusinessYmd(await resolveHouseholdTimeZone(acc.householdId));
  const asOf = endOfLocalDayKey(todayKey);

  // Credit-bill accounts (bank_credit) always fold to a display balance of 0
  // — computeAccountDisplayBalances discards the folded sum for them because
  // the shown balance is derived from the CreditCardCycle cache. This applies
  // even when billingDay is unset: a card without a billing day must not be
  // treated as a plain account. Skip the full transaction-history scan
  // entirely so saving entries on a credit card does not pull its ledger.
  if (acc.kind === AccountKind.bank_credit) {
    const saved = await writeAccountBalance(accountId, 0, asOf, acc.balanceRecomputedAt, acc.balance).catch(() => false);
    // 多币种信用卡的父卡余额来自各币种子户的账单显示余额，子户变化后必须同步刷新。
    if (acc.parentId) await refreshParentAggregateBalance(prisma, [accountId]).catch(() => {});
    return saved;
  }

  const account = {
    id: accountId,
    kind: acc.kind,
    investProductType: acc.investProductType,
    billingDay: acc.billingDay,
  };
  let newBalance = 0;
  if (cashRepair) {
    const current = await queryCurrentCashLedgerBalance(accountId, acc.householdId);
    if (current == null) return false;
    newBalance = roundMoney(current);
    if (acc.balanceRecomputedAt?.getTime() === asOf.getTime()
      && !cashBalanceNeedsRepair(acc, newBalance)) return true;
  } else if (isDepositAccountLike(account)) {
    const computed = await computeAccountDisplayBalances(
      [account],
      { householdId: acc.householdId },
    );
    const value = computed.get(accountId);
    if (value == null || !Number.isFinite(value)) throw new Error("ACCOUNT_BALANCE_UNAVAILABLE");
    newBalance = value;
  } else {
    const anchor = await loadLastBalanceAnchor(accountId, todayKey, { householdId: acc.householdId });
    const anchorDay = anchor ? localDateKey(getDetailEntryDisplayDate(anchor, accountId)) : null;
    newBalance = await foldAccountBalanceBatched(account, { householdId: acc.householdId }, {
      fromKeyExclusive: anchorDay ? addDaysToLocalKey(anchorDay, -1) : undefined,
      startingBalance: 0,
    });
  }

  const saved = await writeAccountBalance(accountId, newBalance, asOf, acc.balanceRecomputedAt, acc.balance).catch(error => {
    logger.warn("Account balance persistence failed", "account-balance", { accountId, error });
    return false;
  });
  // 乐观锁输给并发写入时不重试，但要标脏：否则这一轮的「正确值」被丢掉，而
  // 存储列里留下的是别人基于旧基线算出来的数，误差就永久固化了。
  if (!saved) await markAccountBalancesDirty([accountId]);
  // 子户余额变了，父账户的折合余额必须跟着刷，否则统计口径停在旧值。
  if (acc.parentId) {
    await refreshParentAggregateBalance(prisma, [accountId]).catch(() => {});
  }
  return saved;
}

export async function applyEntryChangesToAccountBalances(
  changes: EntryBalanceChange[],
  options?: { accountIds?: Iterable<string | null | undefined> },
) {
  if (changes.length === 0) return;
  // 增量维护允许失败，但失败必须留痕：把涉及的账户标脏，交给后台全量重算。
  // 所有调用点都写成 `void applyEntryChangesToAccountBalances(...).catch(() => {})`，
  // 异常在那里被完全吞掉——这正是「存储余额长期落后于账本，却没有任何补偿
  // 路径」的根源。有了这道兜底，漏一次最多到下一轮维护就被纠正。
  const scopedAccountIds = options?.accountIds
    ? new Set(Array.from(options.accountIds).map((id) => String(id ?? "").trim()).filter(Boolean))
    : null;
  const dirtyCandidates = new Set<string>(scopedAccountIds ?? []);
  if (!scopedAccountIds) {
    for (const change of changes) {
      const previous = change.previous ?? null;
      if (!previous) continue;
      if (previous.accountId) dirtyCandidates.add(previous.accountId);
      if (previous.toAccountId && previous.source !== FX_CONVERSION_SOURCE) dirtyCandidates.add(previous.toAccountId);
    }
  }
  try {
    await applyEntryChangesWithLoadedRows(changes, scopedAccountIds);
  } catch (error) {
    logger.warn("account balance incremental apply failed; marking accounts dirty", "account-balance", { error });
    await markAccountBalancesDirty(dirtyCandidates);
  }
}

async function applyEntryChangesWithLoadedRows(changes: EntryBalanceChange[], scopedAccountIds?: Set<string> | null) {
  // 单账户重算失败不能静默跳过：标脏，让后台维护重新折叠一次。
  const recalcOrMarkDirty = (accountId: string, cashRepair?: { householdId: string }) =>
    recalcAndSaveAccountBalance(accountId, cashRepair).catch(error => {
      logger.warn("Account balance recompute failed", "account-balance", { accountId, error });
      return markAccountBalancesDirty([accountId]);
    });
  // 一次查回所有变更行，再按 id 映射回各自 change：批量删除 / 对账时避免 N 次 findUnique。
  const entryIds = Array.from(new Set(changes.map((change) => change.entryId)));
  const currentById = new Map(
    (await prisma.txRecord.findMany({
      where: { id: { in: entryIds } },
      select: BALANCE_ENTRY_SELECT,
    })).map((row) => [row.id, row]),
  );
  const currentRows = changes.map((change) => ({
    change,
    current: currentById.get(change.entryId) ?? null,
  }));
  // 只改备注 / 分类 / 标签这类展示字段时，余额快照完全没变：直接跳过，
  // 不查账户、不折叠余额、也不碰信用卡 / 存款的整户重算。
  const balanceRows = currentRows.filter(({ change, current }) =>
    !change.previous || balanceEntrySnapshotChanged(change.previous, current),
  );
  if (balanceRows.length === 0) return;
  const accountIds = new Set<string>();
  for (const { change, current } of balanceRows) {
    for (const entry of [change.previous ?? null, current]) {
      if (!entry) continue;
      if (entry.accountId) accountIds.add(entry.accountId);
      if (entry.toAccountId && entry.source !== FX_CONVERSION_SOURCE) accountIds.add(entry.toAccountId);
    }
  }
  if (scopedAccountIds) {
    for (const accountId of Array.from(accountIds)) {
      if (!scopedAccountIds.has(accountId)) accountIds.delete(accountId);
    }
  }
  if (accountIds.size === 0) return;

  const accounts = await prisma.account.findMany({
    where: { id: { in: Array.from(accountIds) } },
    select: {
      id: true,
      householdId: true,
      kind: true,
      investProductType: true,
      billingDay: true,
      balance: true,
      balanceRecomputedAt: true,
      isAggregate: true,
      parentId: true,
    },
  });
  // 「今天」按业务时区算：容器未设置 TZ 时进程时区是 UTC，会比北京时间晚 8 小时。
  const todayKey = todayDateBusinessYmd(await resolveHouseholdTimeZone(accounts[0]?.householdId));
  const asOf = endOfLocalDayKey(todayKey);
  const changedEntryIds = balanceRows.map(({ change }) => change.entryId);

  // 生效日回填（与 computeAccountDisplayBalances / 明细排序同一口径）：基金独立
  // 交易行的到账日只存在 fund_transactions，缺这份回填时赎回会在申请日就改动
  // 现金账户余额，与明细里按到账日排序的行矛盾。
  const householdIds = Array.from(new Set(accounts.map((account) => account.householdId)));
  const entryDisplayLinks = householdIds.length === 1
    ? await loadEntryLinkedInvestmentDisplay(
      changes.flatMap((change) => [change.entryId, change.previous?.id ?? null]),
      householdIds[0],
    )
    : { fund: new Map(), wealth: new Map() };
  const displayBalanceEntry = (entry: BalanceEntryRow | null | undefined) =>
    entry
      ? rowWithLinkedInvestmentDisplayDate(
        entry,
        entryDisplayLinks.fund.get(entry.id) ?? null,
        entryDisplayLinks.wealth.get(entry.id) ?? null,
      )
      : null;

  for (const account of accounts) {
    // 多币种父账户没有明细，增量口径对它没有意义（余额来自子户折算）。
    if (account.isAggregate) continue;
    const accountLike = {
      id: account.id,
      kind: account.kind,
      investProductType: account.investProductType,
      billingDay: account.billingDay,
    };
    if (account.kind === AccountKind.bank_credit) {
      await recalcOrMarkDirty(account.id);
      continue;
    }

    if (isDepositAccountLike(accountLike)) {
      // 存款账户的余额就是存单的现金价值。存单、取回、取息都可能跨行影响同一张
      // 存单（取回行缺 depositSourceEntryId 时还要按产品名+到期日兜底匹配），增量
      // 口径无法安全维护，而且极易和「持有/失效」列表分叉，所以一律整体重算。
      // 存单数量是个位数量级，重算只扫该账户的存款流水。
      await recalcOrMarkDirty(account.id);
      continue;
    }

    // A type conversion can leave the source amount unchanged. Do not carry a
    // stale imported balance through the zero-delta shortcut on that account.
    if (isStandaloneCash(account) && balanceRows.some(({ change: { previous }, current }) =>
      previous && current && previous.type !== current.type &&
      (previous.type === TransactionType.transfer || current.type === TransactionType.transfer) &&
      entryTouchesAccount(previous, account.id) && entryTouchesAccount(current, account.id)
    )) {
      await recalcOrMarkDirty(account.id, { householdId: account.householdId });
      continue;
    }

    const anchor = await loadLastBalanceAnchor(account.id, todayKey, {
      householdId: account.householdId,
    });
    let currentDelta = 0;
    let requiresFullFold = false;
    for (const { change, current } of balanceRows) {
      const previous = displayBalanceEntry(change.previous ?? null);
      const currentDisplay = displayBalanceEntry(current);
      // The new last anchor is never "after" itself. Check both snapshots
      // before filtering by that anchor, including moves and soft deletes.
      if ([previous, currentDisplay].some(row => row && !row.deletedAt && entryTouchesAccount(row, account.id)
        && isBalanceAnchorEntry(row) && localDateKey(getDetailEntryDisplayDate(row, account.id)) <= todayKey)) {
        requiresFullFold = true;
        break;
      }
      const currentActive = currentDisplay && !currentDisplay.deletedAt && entryAffectsBalance(currentDisplay, account.id, anchor, todayKey);
      if (currentActive && currentDisplay) {
        const delta = balanceEntryDelta(currentDisplay, accountLike);
        if (delta == null) requiresFullFold = true;
        else currentDelta += delta;
      }
    }
    if (requiresFullFold) {
      await recalcOrMarkDirty(account.id);
      continue;
    }

    if (!account.balanceRecomputedAt) {
      // 没有「已校验到哪一天」的时间戳 = 存储值不可信（升级前遗留，或被标脏）。
      // 这里不能再「沿用现有 balance + 本次增量」——那正好把不可信的旧值当成
      // 基线固化成新的存储余额。直接全量重算。
      await recalcOrMarkDirty(account.id);
      continue;
    }

    const asOfKey = localDateKey(account.balanceRecomputedAt);
    let previousIncludedDelta = 0;
    for (const { change } of balanceRows) {
      const previous = displayBalanceEntry(change.previous ?? null);
      if (!previous || previous.deletedAt) continue;
      if (!entryAffectsBalance(previous, account.id, anchor, todayKey)) continue;
      const previousDay = localDateKey(getDetailEntryDisplayDate(previous, account.id));
      if (previousDay > asOfKey) continue;
      const delta = balanceEntryDelta(previous, accountLike);
      if (delta != null) previousIncludedDelta += delta;
    }
    const delta = currentDelta - previousIncludedDelta;
    if (Math.abs(delta) < 0.005 && asOfKey >= todayKey) continue;

    const baseBalance = await advanceStoredBalanceToToday(
      accountLike,
      toNumber(account.balance),
      account.balanceRecomputedAt,
      { householdId: account.householdId },
      { excludeEntryIds: changedEntryIds },
    );
    const saved = await writeAccountBalance(
      account.id,
      baseBalance + delta,
      asOf,
      account.balanceRecomputedAt,
      account.balance,
    ).catch(() => false);
    if (!saved) await recalcOrMarkDirty(account.id);
  }

  // 子户余额变动后把父账户的折合余额同步一遍（没有父账户时是一次空查询）。
  await refreshParentAggregateBalance(prisma, accounts.map((account) => account.id)).catch(() => {});
}

/**
 * 已维护的余额缓存：信用卡返回 0（要看账单周期），存款账户现场折叠成存单现金价值，
 * 其余直接读 `Account.balance`。
 */
export async function getMaintainedAccountBalances(
  accounts: AccountBalanceLike[],
  hidFilter?: { householdId?: string },
) {
  const result = new Map<string, number>();
  if (accounts.length === 0) return result;
  const rows = await prisma.account.findMany({
    where: {
      id: { in: accounts.map((account) => account.id) },
      ...(hidFilter ?? {}),
    },
    select: {
      id: true,
      kind: true,
      balance: true,
    },
  });
  const rowById = new Map(rows.map((row) => [row.id, row]));
  for (const account of accounts) {
    const row = rowById.get(account.id);
    // 信用卡没有可统计余额：余额要看账单周期，由下面的折叠分支处理。
    const uncounted = row?.kind === AccountKind.bank_credit;
    result.set(account.id, uncounted ? 0 : toNumber(row?.balance));
  }

  // 需要现场折叠的账户：存款账户（余额=存单现金价值）。
  const foldAccounts = accounts.filter((account) => isDepositAccountLike(account));
  if (foldAccounts.length > 0) {
    const folded = await computeAccountDisplayBalances(foldAccounts, hidFilter);
    for (const [id, balance] of folded) {
      result.set(id, balance);
    }
  }

  return result;
}

/**
 * Background reconciliation of the cached `Account.balance` column.
 *
 * Keep this off request paths and process a small batch per system-task tick.
 * Every candidate is fully re-folded from its ledger (see
 * `advanceAccountBalanceStep`), so a stale or silently-missed update is always
 * corrected within one maintenance round instead of being carried forward.
 * Dirty accounts (`balanceRecomputedAt = null`) go first because their cached
 * value is known to be wrong; the rest rotate by how long they have been
 * unverified.
 */
export async function bootstrapPendingAccountBalances(limit = 4) {
  // 跨账簿的后台补偿任务，没有单一「今天」可用：这里用「半天内算过就不动」的
  // 窗口挑候选，不受账簿时区影响；真正的重算在 advanceAccountBalanceStep 里按
  // account.householdId 的时区算，同一天重复命中会直接返回 false。
  // 窗口必须短于一天：重算写入的 asOf 是「今天 23:59:59」，用 24 小时窗口会让
  // 账户隔一天才再次成为候选（约 48 小时一轮），把错误的最长存活时间翻倍。
  const staleBefore = new Date(Date.now() - 12 * 60 * 60 * 1000);
  const accounts = await prisma.account.findMany({
    where: {
      OR: [
        { balanceRecomputedAt: null },
        { balanceRecomputedAt: { lt: staleBefore } },
      ],
    },
    select: { id: true },
    orderBy: [
      { balanceRecomputedAt: { sort: "asc", nulls: "first" } },
      { updatedAt: "asc" },
    ],
    take: Math.max(1, Math.floor(limit)),
  });
  let bootstrapped = 0;
  for (const account of accounts) {
    try {
      if (await advanceAccountBalanceStep(account.id)) {
        bootstrapped++;
      } else {
        logger.warn(`account balance maintenance did not persist ${account.id}`, "account-balance");
      }
    } catch (error) {
      logger.error(`account balance maintenance failed for ${account.id}`, "account-balance", error);
    }
  }
  return bootstrapped;
}
