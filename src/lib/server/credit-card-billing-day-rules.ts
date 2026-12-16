import { AccountKind, type Prisma } from "@prisma/client";

import { startOfDayUtc, businessTodayUtcStart } from "@/lib/date-utils";
import {
  CREDIT_CARD_BILLING_DAY_INITIAL_DATE,
  CREDIT_CARD_MANUAL_CYCLE_LOCK_SOURCE,
  CREDIT_CARD_MAX_REPAYMENT_OFFSET_DAYS,
  CREDIT_CARD_STATEMENT_IMPORT_CYCLE_LOCK_SOURCE,
  creditCardBillingDayFromCycleEndDate,
  hasCreditCardCycleLockSource,
  type BillingDayTxPeriod,
  type CreditCardBillingDayRule,
} from "@/lib/credit/billing";
import { partitionCreditCycles } from "@/lib/server/credit-cycles";
import { createCreditBillAccountResolver } from "@/lib/server/credit-card-institution-settings";

const MIN_BILLING_DAY = 1;
const MAX_BILLING_DAY = 31;

type Writer = Prisma.TransactionClient;

type BillingDayRuleInput = {
  accountIds: readonly string[];
  billingDay: number | null | undefined;
  effectiveDate?: Date | null;
  /**
   * 这条记录同时记录的还款日：固定日与「账单日后 N 天」互斥。
   * `undefined` = 不改动该记录的还款日（初始化/自愈路径），`null` = 显式清空。
   */
  repaymentDay?: number | null;
  repaymentOffsetDays?: number | null;
  /** 账簿业务时区；调用方在请求内应显式传入，缺省回落到部署默认值。 */
  timeZone?: string;
};

type BillingDayRuleRow = {
  id?: string;
  accountId: string;
  effectiveDate: Date;
  billingDay: number;
  repaymentDay?: number | null;
  repaymentOffsetDays?: number | null;
  updatedAt?: Date;
};

function normalizeRuleRepaymentDay(value: number | null | undefined) {
  if (value == null) return null;
  const day = Math.trunc(value);
  return day >= MIN_BILLING_DAY && day <= MAX_BILLING_DAY ? day : null;
}

function normalizeRuleRepaymentOffsetDays(value: number | null | undefined) {
  if (value == null) return null;
  const days = Math.trunc(value);
  return days >= 0 && days <= CREDIT_CARD_MAX_REPAYMENT_OFFSET_DAYS ? days : null;
}

type CreditCardBillingDayEvidenceAccount = {
  id: string;
  billingDay: number | null;
  billingDayTxPeriod?: BillingDayTxPeriod | null;
};

function uniqueAccountIds(accountIds: readonly string[]) {
  return Array.from(new Set(accountIds.filter(Boolean)));
}

type CreditBillGroupMembership = {
  storageAccountId: string;
  memberIds: string[];
};

/**
 * 账单日规则属于「一张账单」而不是「每张卡」：合并账单组 / 附属卡并入主卡的
 * 账单共用同一份规则历史，唯一存储在账单主账户（`billAccountIds[0]`，
 * 与 CreditCardCycle / BillOverride 同一口径）下。
 */
async function resolveCreditBillGroupMemberships(
  writer: Writer,
  accountIds: readonly string[],
): Promise<Map<string, CreditBillGroupMembership>> {
  const ids = uniqueAccountIds(accountIds);
  const memberships = new Map<string, CreditBillGroupMembership>();
  if (ids.length === 0) return memberships;
  const seeds = await writer.account.findMany({
    where: { id: { in: ids }, kind: AccountKind.bank_credit },
    select: { householdId: true },
  });
  const householdIds = Array.from(new Set(seeds.map((row) => row.householdId)));
  if (householdIds.length === 0) return memberships;
  const accounts = await writer.account.findMany({
    where: { householdId: { in: householdIds }, kind: AccountKind.bank_credit },
    select: {
      id: true,
      householdId: true,
      institutionId: true,
      groupId: true,
      kind: true,
      creditBillMode: true,
      cardRole: true,
      primaryCardId: true,
    },
  });
  const resolve = createCreditBillAccountResolver(accounts);
  const byId = new Map(accounts.map((account) => [account.id, account] as const));
  for (const id of ids) {
    const account = byId.get(id);
    if (!account) continue;
    const memberIds = resolve(account);
    memberships.set(id, {
      storageAccountId: memberIds[0] ?? account.id,
      memberIds,
    });
  }
  return memberships;
}

async function resolveBillStorageAccountIds(
  writer: Writer,
  accountIds: readonly string[],
) {
  const ids = uniqueAccountIds(accountIds);
  const memberships = await resolveCreditBillGroupMemberships(writer, ids);
  return uniqueAccountIds(ids.map((id) => memberships.get(id)?.storageAccountId ?? id));
}

/**
 * 读取一组账户各自所属账单的账单日规则历史：
 * 同账单内每张卡都映射到账单主账户那一份，不再按卡各存一份。
 */
export async function loadCreditBillBillingDayRulesForAccounts(
  writer: Writer,
  accountIds: readonly string[],
): Promise<Map<string, CreditCardBillingDayRule[]>> {
  const ids = uniqueAccountIds(accountIds);
  const result = new Map<string, CreditCardBillingDayRule[]>();
  if (ids.length === 0) return result;
  const memberships = await resolveCreditBillGroupMemberships(writer, ids);
  const storageIdByAccountId = new Map<string, string>();
  const storageIds = new Set<string>();
  for (const id of ids) {
    const storageId = memberships.get(id)?.storageAccountId ?? id;
    storageIdByAccountId.set(id, storageId);
    storageIds.add(storageId);
  }
  const rows = await writer.creditCardBillingDay.findMany({
    where: { accountId: { in: Array.from(storageIds) } },
    select: { accountId: true, effectiveDate: true, billingDay: true },
    orderBy: [{ effectiveDate: "asc" }],
  });
  const rulesByStorageId = new Map<string, CreditCardBillingDayRule[]>();
  for (const row of rows) {
    const list = rulesByStorageId.get(row.accountId) ?? [];
    list.push({ effectiveDate: row.effectiveDate, billingDay: row.billingDay });
    rulesByStorageId.set(row.accountId, list);
  }
  for (const id of ids) {
    const storageId = storageIdByAccountId.get(id) ?? id;
    result.set(id, rulesByStorageId.get(storageId) ?? []);
  }
  return result;
}

export function normalizeCreditCardBillingDay(value: number | null | undefined) {
  if (value == null) return null;
  const day = Math.trunc(value);
  return day >= MIN_BILLING_DAY && day <= MAX_BILLING_DAY ? day : null;
}

function activeRuleFromRows(
  rows: readonly BillingDayRuleRow[],
  asOf: Date,
) {
  const normalized = rows
    .map((row) => ({
      effectiveDate: startOfDayUtc(row.effectiveDate),
      billingDay: normalizeCreditCardBillingDay(row.billingDay),
      repaymentDay: normalizeRuleRepaymentDay(row.repaymentDay),
      repaymentOffsetDays: normalizeRuleRepaymentOffsetDays(row.repaymentOffsetDays),
    }))
    .filter((row): row is {
      effectiveDate: Date;
      billingDay: number;
      repaymentDay: number | null;
      repaymentOffsetDays: number | null;
    } => row.billingDay != null)
    .sort((a, b) => a.effectiveDate.getTime() - b.effectiveDate.getTime());
  if (normalized.length === 0) return null;

  const target = startOfDayUtc(asOf).getTime();
  let active = normalized[0]!;
  for (const row of normalized) {
    if (row.effectiveDate.getTime() > target) break;
    active = row;
  }
  return active;
}

function activeBillingDayFromRows(
  rows: readonly BillingDayRuleRow[],
  asOf: Date,
) {
  return activeRuleFromRows(rows, asOf)?.billingDay ?? null;
}

function sameUtcDay(a: Date, b: Date) {
  return startOfDayUtc(a).getTime() === startOfDayUtc(b).getTime();
}

function hasLockedCycleEvidence(lockSource: string | null | undefined) {
  return (
    hasCreditCardCycleLockSource(lockSource, CREDIT_CARD_MANUAL_CYCLE_LOCK_SOURCE) ||
    hasCreditCardCycleLockSource(lockSource, CREDIT_CARD_STATEMENT_IMPORT_CYCLE_LOCK_SOURCE)
  );
}

async function inferBillingDayEffectiveDatesFromLockedCycles(
  writer: Writer,
  accounts: readonly CreditCardBillingDayEvidenceAccount[],
) {
  const accountIds = uniqueAccountIds(accounts.map((account) => account.id));
  const targetBillingDayByAccountId = new Map(
    accounts
      .map((account) => [account.id, normalizeCreditCardBillingDay(account.billingDay)] as const)
      .filter(([, billingDay]) => billingDay != null),
  );
  if (accountIds.length === 0 || targetBillingDayByAccountId.size === 0) return new Map<string, Date>();

  const cycles = await writer.creditCardCycle.findMany({
    where: {
      accountId: { in: accountIds },
      isLocked: true,
      OR: [
        { lockSource: { contains: CREDIT_CARD_MANUAL_CYCLE_LOCK_SOURCE } },
        { lockSource: { contains: CREDIT_CARD_STATEMENT_IMPORT_CYCLE_LOCK_SOURCE } },
      ],
    },
    select: {
      accountId: true,
      statementMonth: true,
      periodStart: true,
      periodEnd: true,
      lockSource: true,
    },
    orderBy: [{ accountId: "asc" }, { periodStart: "asc" }],
  });

  // 账单期只从唯一入口读：结束日写进邻月的周期不能拿来推断账单日生效日，
  // 否则会把一个历史账单日「搬」到错误的日期上。
  const cyclesByAccountId = new Map<string, typeof cycles>();
  for (const cycle of cycles) {
    const rows = cyclesByAccountId.get(cycle.accountId) ?? [];
    rows.push(cycle);
    cyclesByAccountId.set(cycle.accountId, rows);
  }

  const inferred = new Map<string, Date>();
  for (const account of accounts) {
    const rows = (cyclesByAccountId.get(account.id) ?? [])
      .slice()
      .sort((a, b) => a.periodStart.getTime() - b.periodStart.getTime());
    const { accepted } = partitionCreditCycles(rows, account.billingDayTxPeriod);
    for (const cycle of accepted) {
      if (inferred.has(cycle.accountId) || !hasLockedCycleEvidence(cycle.lockSource)) continue;
      const targetBillingDay = targetBillingDayByAccountId.get(cycle.accountId);
      if (targetBillingDay == null) continue;
      const periodStart = startOfDayUtc(cycle.periodStart);
      const periodEnd = startOfDayUtc(cycle.periodEnd);
      if (periodStart.getTime() > periodEnd.getTime()) continue;
      if (creditCardBillingDayFromCycleEndDate(periodEnd) !== targetBillingDay) continue;
      inferred.set(cycle.accountId, periodStart);
    }
  }
  return inferred;
}

async function moveLaterMatchingRuleToEvidenceDate(
  writer: Writer,
  accountRows: BillingDayRuleRow[],
  billingDay: number,
  evidenceDate: Date,
) {
  const existingAtEvidenceDate = accountRows.find((row) => sameUtcDay(row.effectiveDate, evidenceDate));
  if (existingAtEvidenceDate) {
    if (normalizeCreditCardBillingDay(existingAtEvidenceDate.billingDay) === billingDay) return false;
    if (!existingAtEvidenceDate.id) return false;
    await writer.creditCardBillingDay.update({
      where: { id: existingAtEvidenceDate.id },
      data: { billingDay },
    });
    existingAtEvidenceDate.billingDay = billingDay;
    return true;
  }

  const evidenceTime = startOfDayUtc(evidenceDate).getTime();
  const target = accountRows
    .filter((row) => row.id && normalizeCreditCardBillingDay(row.billingDay) === billingDay)
    .filter((row) => startOfDayUtc(row.effectiveDate).getTime() > evidenceTime)
    .sort((a, b) => startOfDayUtc(a.effectiveDate).getTime() - startOfDayUtc(b.effectiveDate).getTime())[0];
  if (!target?.id) return false;

  await writer.creditCardBillingDay.update({
    where: { id: target.id },
    data: { effectiveDate: evidenceDate },
  });
  target.effectiveDate = evidenceDate;
  return true;
}

/**
 * 还款日补丁：只有调用方显式给了还款日口径时才写；
 * 固定日与「账单日后 N 天」互斥，给了其中一个就把另一个清空。
 */
function repaymentPatch(input: BillingDayRuleInput) {
  if (input.repaymentDay === undefined && input.repaymentOffsetDays === undefined) return null;
  const offsetDays = normalizeRuleRepaymentOffsetDays(input.repaymentOffsetDays);
  if (offsetDays != null) return { repaymentDay: null, repaymentOffsetDays: offsetDays };
  return { repaymentDay: normalizeRuleRepaymentDay(input.repaymentDay), repaymentOffsetDays: null };
}

export async function ensureInitialCreditCardBillingDayRules(
  writer: Writer,
  input: BillingDayRuleInput,
) {
  const billingDay = normalizeCreditCardBillingDay(input.billingDay);
  if (!billingDay || input.accountIds.length === 0) return;
  const repayment = repaymentPatch(input);
  const storageAccountIds = await resolveBillStorageAccountIds(writer, input.accountIds);

  for (const accountId of storageAccountIds) {
    await writer.creditCardBillingDay.upsert({
      where: {
        accountId_effectiveDate: {
          accountId,
          effectiveDate: CREDIT_CARD_BILLING_DAY_INITIAL_DATE,
        },
      },
      create: {
        accountId,
        effectiveDate: CREDIT_CARD_BILLING_DAY_INITIAL_DATE,
        billingDay,
        ...(repayment ?? {}),
      },
      update: {},
    });
  }
}

export async function recordCreditCardBillingDayChange(
  writer: Writer,
  input: BillingDayRuleInput,
) {
  const billingDay = normalizeCreditCardBillingDay(input.billingDay);
  if (!billingDay || input.accountIds.length === 0) return;
  const effectiveDate = input.effectiveDate
    ? startOfDayUtc(input.effectiveDate)
    : businessTodayUtcStart(input.timeZone);
  const repayment = repaymentPatch(input);
  const storageAccountIds = await resolveBillStorageAccountIds(writer, input.accountIds);

  for (const accountId of storageAccountIds) {
    await writer.creditCardBillingDay.upsert({
      where: {
        accountId_effectiveDate: {
          accountId,
          effectiveDate,
        },
      },
      create: {
        accountId,
        effectiveDate,
        billingDay,
        ...(repayment ?? {}),
      },
      update: {
        billingDay,
        ...(repayment ?? {}),
      },
    });
  }
}

export async function syncCreditCardBillingDaysFromRules(
  writer: Writer,
  input: {
    accountIds: readonly string[];
    asOf?: Date;
  },
) {
  const targetIds = uniqueAccountIds(input.accountIds);
  if (targetIds.length === 0) return new Map<string, number | null>();

  const asOf = input.asOf ?? new Date();
  const seedAccounts = await writer.account.findMany({
    where: { id: { in: targetIds }, kind: AccountKind.bank_credit },
    select: { householdId: true },
  });
  const householdIds = Array.from(new Set(seedAccounts.map((account) => account.householdId)));
  if (householdIds.length === 0) return new Map<string, number | null>();
  const accounts = await writer.account.findMany({
    where: { householdId: { in: householdIds }, kind: AccountKind.bank_credit },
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
  const resolve = createCreditBillAccountResolver(accounts);
  const accountById = new Map(accounts.map((account) => [account.id, account] as const));
  const targetSet = new Set(targetIds);

  // 同账单所有卡都跟随账单主账户那份规则历史。
  const storageIdByAccountId = new Map<string, string>();
  const scopedAccountIds = new Set<string>();
  for (const accountId of targetIds) {
    if (!targetSet.has(accountId)) continue;
    const account = accountById.get(accountId);
    if (!account) continue;
    const memberIds = resolve(account);
    const storageId = memberIds[0] ?? account.id;
    for (const memberId of memberIds) {
      storageIdByAccountId.set(memberId, storageId);
      scopedAccountIds.add(memberId);
    }
  }
  if (scopedAccountIds.size === 0) return new Map<string, number | null>();

  const storageIds = Array.from(new Set(storageIdByAccountId.values()));
  const rows = await writer.creditCardBillingDay.findMany({
    where: { accountId: { in: storageIds } },
    select: {
      id: true,
      accountId: true,
      effectiveDate: true,
      billingDay: true,
      repaymentDay: true,
      repaymentOffsetDays: true,
    },
    orderBy: [{ accountId: "asc" }, { effectiveDate: "asc" }],
  });
  const rowsByStorageId = new Map<string, BillingDayRuleRow[]>();
  for (const row of rows) {
    const storageRows = rowsByStorageId.get(row.accountId) ?? [];
    storageRows.push(row);
    rowsByStorageId.set(row.accountId, storageRows);
  }

  const billingDayByAccountId = new Map<string, number | null>();
  const accountIdsByBillingDay = new Map<number | null, string[]>();
  const repaymentUpdates: Array<{
    accountId: string;
    repaymentDay: number | null;
    repaymentOffsetDays: number | null;
  }> = [];
  for (const accountId of scopedAccountIds) {
    const storageId = storageIdByAccountId.get(accountId) ?? accountId;
    const activeRule = activeRuleFromRows(rowsByStorageId.get(storageId) ?? [], asOf);
    const billingDay = activeRule?.billingDay ?? null;
    billingDayByAccountId.set(accountId, billingDay);
    const account = accountById.get(accountId);
    if (!account) continue;
    if ((account.billingDay ?? null) !== billingDay) {
      const grouped = accountIdsByBillingDay.get(billingDay) ?? [];
      grouped.push(accountId);
      accountIdsByBillingDay.set(billingDay, grouped);
    }
    // 还款日跟着当前生效的那条记录走（只有记录里显式写了才覆盖账户级默认值）。
    if (!activeRule) continue;
    const nextRepaymentDay = activeRule.repaymentDay ?? null;
    const nextRepaymentOffsetDays = activeRule.repaymentOffsetDays ?? null;
    if (nextRepaymentDay == null && nextRepaymentOffsetDays == null) continue;
    if (
      (account.repaymentDay ?? null) === nextRepaymentDay &&
      (account.repaymentOffsetDays ?? null) === nextRepaymentOffsetDays
    ) {
      continue;
    }
    repaymentUpdates.push({ accountId, repaymentDay: nextRepaymentDay, repaymentOffsetDays: nextRepaymentOffsetDays });
  }

  for (const [billingDay, ids] of accountIdsByBillingDay) {
    await writer.account.updateMany({
      where: { id: { in: ids }, kind: AccountKind.bank_credit },
      data: { billingDay },
    });
  }
  for (const update of repaymentUpdates) {
    await writer.account.update({
      where: { id: update.accountId },
      data: { repaymentDay: update.repaymentDay, repaymentOffsetDays: update.repaymentOffsetDays },
    });
  }

  return billingDayByAccountId;
}

export async function reconcileCreditCardBillingDayRulesFromAccounts(
  writer: Writer,
  input: {
    householdId: string;
    accountIds: readonly string[];
    asOf?: Date;
  },
): Promise<{ repairedRules: number; syncedAccounts: number }> {
  const inputAccountIds = uniqueAccountIds(input.accountIds);
  if (inputAccountIds.length === 0) return { repairedRules: 0, syncedAccounts: 0 };

  const accounts = await writer.account.findMany({
    where: { householdId: input.householdId, kind: AccountKind.bank_credit },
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
      billingDayTxPeriod: true,
    },
  });
  const accountById = new Map(accounts.map((account) => [account.id, account] as const));
  const resolve = createCreditBillAccountResolver(accounts);

  // 按账单分组（而不是逐卡）对账：合并账单组 / 附属卡只保留账单主账户下一份规则。
  const groups = new Map<string, { storage: (typeof accounts)[number]; memberIds: string[] }>();
  for (const id of inputAccountIds) {
    const account = accountById.get(id);
    if (!account) continue;
    const memberIds = resolve(account);
    const storageId = memberIds[0] ?? account.id;
    if (groups.has(storageId)) continue;
    const storage = accountById.get(storageId) ?? account;
    groups.set(storageId, { storage, memberIds });
  }
  if (groups.size === 0) return { repairedRules: 0, syncedAccounts: 0 };

  const asOf = input.asOf ?? new Date();
  let repairedRules = 0;

  for (const [storageId, { storage, memberIds }] of groups) {
    const allGroupRows = await writer.creditCardBillingDay.findMany({
      where: { accountId: { in: memberIds } },
      select: {
        id: true,
        accountId: true,
        effectiveDate: true,
        billingDay: true,
        repaymentDay: true,
        repaymentOffsetDays: true,
        createdAt: true,
      },
      orderBy: [{ effectiveDate: "asc" }, { createdAt: "asc" }, { id: "asc" }],
    });
    const ownerRows = allGroupRows.filter((row) => row.accountId === storageId);
    const otherRows = allGroupRows.filter((row) => row.accountId !== storageId);

    if (ownerRows.length === 0 && otherRows.length > 0) {
      // 历史数据里规则可能只挂在同账单的其它卡上：整套搬到账单主账户。
      const rowsByMemberId = new Map<string, typeof otherRows>();
      for (const row of otherRows) {
        const memberRows = rowsByMemberId.get(row.accountId) ?? [];
        memberRows.push(row);
        rowsByMemberId.set(row.accountId, memberRows);
      }
      const donorRows = Array.from(rowsByMemberId.values()).sort(
        (a, b) => b.length - a.length || a[0]!.accountId.localeCompare(b[0]!.accountId),
      )[0]!;
      for (const row of donorRows) {
        await writer.creditCardBillingDay.create({
          data: {
            accountId: storageId,
            effectiveDate: row.effectiveDate,
            billingDay: row.billingDay,
            repaymentDay: row.repaymentDay,
            repaymentOffsetDays: row.repaymentOffsetDays,
          },
        });
        repairedRules += 1;
      }
    } else if (ownerRows.length > 0 && otherRows.length > 0) {
      // 主账户已有历史时保留主账户口径，其它卡独有的日期补进来，避免丢历史。
      const ownerDates = new Set(ownerRows.map((row) => startOfDayUtc(row.effectiveDate).getTime()));
      for (const row of otherRows) {
        const time = startOfDayUtc(row.effectiveDate).getTime();
        if (ownerDates.has(time)) continue;
        ownerDates.add(time);
        await writer.creditCardBillingDay.create({
          data: {
            accountId: storageId,
            effectiveDate: row.effectiveDate,
            billingDay: row.billingDay,
            repaymentDay: row.repaymentDay,
            repaymentOffsetDays: row.repaymentOffsetDays,
          },
        });
        repairedRules += 1;
      }
    }
    if (otherRows.length > 0) {
      await writer.creditCardBillingDay.deleteMany({
        where: { accountId: { in: memberIds.filter((id) => id !== storageId) } },
      });
    }

    let storageRows = await writer.creditCardBillingDay.findMany({
      where: { accountId: storageId },
      select: {
        id: true,
        accountId: true,
        effectiveDate: true,
        billingDay: true,
        repaymentDay: true,
        repaymentOffsetDays: true,
      },
      orderBy: [{ effectiveDate: "asc" }, { createdAt: "asc" }, { id: "asc" }],
    });

    const memberBillingDay = memberIds
      .map((memberId) => normalizeCreditCardBillingDay(accountById.get(memberId)?.billingDay))
      .find((day): day is number => day != null) ?? null;
    const activeRuleBeforeCreate = activeRuleFromRows(storageRows, asOf);
    const targetBillingDay =
      activeRuleBeforeCreate?.billingDay ??
      normalizeCreditCardBillingDay(storage.billingDay) ??
      memberBillingDay;

    if (storageRows.length === 0 && targetBillingDay != null) {
      await writer.creditCardBillingDay.create({
        data: {
          accountId: storageId,
          effectiveDate: CREDIT_CARD_BILLING_DAY_INITIAL_DATE,
          billingDay: targetBillingDay,
        },
      });
      repairedRules += 1;
      storageRows = await writer.creditCardBillingDay.findMany({
        where: { accountId: storageId },
        select: {
          id: true,
          accountId: true,
          effectiveDate: true,
          billingDay: true,
          repaymentDay: true,
          repaymentOffsetDays: true,
        },
        orderBy: [{ effectiveDate: "asc" }, { createdAt: "asc" }, { id: "asc" }],
      });
    }

    if (targetBillingDay != null) {
      const cycleEvidenceDate = (
        await inferBillingDayEffectiveDatesFromLockedCycles(writer, [{
          id: storageId,
          billingDay: targetBillingDay,
          billingDayTxPeriod: storage.billingDayTxPeriod,
        }])
      ).get(storageId);
      if (cycleEvidenceDate) {
        const movedRule = await moveLaterMatchingRuleToEvidenceDate(
          writer,
          storageRows,
          targetBillingDay,
          cycleEvidenceDate,
        );
        if (movedRule) repairedRules += 1;
      }

      const activeBillingDay = activeBillingDayFromRows(storageRows, asOf);
      if (
        activeBillingDay !== targetBillingDay &&
        cycleEvidenceDate &&
        !storageRows.some((row) => sameUtcDay(row.effectiveDate, cycleEvidenceDate))
      ) {
        await recordCreditCardBillingDayChange(writer, {
          accountIds: [storageId],
          billingDay: targetBillingDay,
          effectiveDate: cycleEvidenceDate,
        });
        repairedRules += 1;
      }
    }
  }

  const scopedAccountIds = Array.from(new Set(
    Array.from(groups.values()).flatMap((group) => group.memberIds),
  ));
  const synced = await syncCreditCardBillingDaysFromRules(writer, {
    accountIds: scopedAccountIds,
    asOf,
  });
  return { repairedRules, syncedAccounts: synced.size };
}
