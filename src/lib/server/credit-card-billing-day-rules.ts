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
import {
  createCreditBillAccountResolver,
  creditBillGroupKey,
  isAggregateBillAccount,
  isSupplementaryBillAccount,
} from "@/lib/server/credit-card-institution-settings";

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
  createdAt?: Date;
  updatedAt?: Date;
};

/**
 * 只有「录入当天就生效」的记录才可能是账户级账单日变更时自动补的那条规则，
 * 才允许被锁定周期的证据日回填移动。用户在账单日设置里明确指定了历史生效日
 * 的记录（createdAt 与 effectiveDate 相差较远）必须保持原样，不能被对账逻辑
 * 悄悄往前挪，否则「2015-11 起改成 16」会把更早的账单期一起改成 16。
 */
function isFreshlyRecordedRule(row: BillingDayRuleRow) {
  if (!row.createdAt) return false;
  const effective = startOfDayUtc(row.effectiveDate).getTime();
  const created = startOfDayUtc(row.createdAt).getTime();
  return Math.abs(created - effective) <= 2 * 24 * 60 * 60 * 1000;
}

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
      currency: true,
      isAggregate: true,
      parentId: true,
      createdAt: true,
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

export type ExistingCreditBillGroupSettings = {
  ownerStorageAccountId: string;
  billingDay: number | null;
  repaymentDay: number | null;
  repaymentOffsetDays: number | null;
  billingDayTxPeriod: string | null;
};

/**
 * 查同一账单组键（同账簿 + 同机构 + 同所有人 + 同币种）里已经在组的账单主账户，
 * 以及它当前生效的账单日 / 还款日 / 交易归属期。
 *
 * 账单日属于整张账单：后合并进来的卡（新建时选合并账单，或把独立卡改成合并账单）
 * 只能沿用已有账单的这份设置，不能反过来把组里已合并卡的账单日改掉。
 * 组内已有合并账单卡时以它们（按 id 升序的第一个，即账单存储账户）为准；
 * 否则以同组既有独立卡（同样按 id 升序第一个）为准。
 */
export async function loadExistingCreditBillGroupSettings(
  writer: Pick<Prisma.TransactionClient, "account" | "creditCardBillingDay">,
  input: {
    householdId: string;
    institutionId: string | null;
    groupId: string | null;
    currency: string | null | undefined;
    excludeAccountId?: string | null;
  },
): Promise<ExistingCreditBillGroupSettings | null> {
  if (!input.institutionId || !input.groupId) return null;
  const groupKey = creditBillGroupKey({
    householdId: input.householdId,
    institutionId: input.institutionId,
    groupId: input.groupId,
    currency: input.currency,
  });
  if (!groupKey) return null;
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
      currency: true,
      isAggregate: true,
      parentId: true,
      createdAt: true,
      billingDay: true,
      repaymentDay: true,
      repaymentOffsetDays: true,
      billingDayTxPeriod: true,
    },
  });
  const peers = accounts.filter((row) =>
    row.id !== input.excludeAccountId
    && !isAggregateBillAccount(row)
    && !isSupplementaryBillAccount(row)
    && creditBillGroupKey(row) === groupKey,
  );
  if (peers.length === 0) return null;
  const consolidatedPeers = peers.filter((row) => row.creditBillMode === "consolidated");
  const pool = consolidatedPeers.length > 0 ? consolidatedPeers : peers;
  const owner = pool.slice().sort((a, b) => a.id.localeCompare(b.id))[0]!;
  const state = await loadCreditCardBillingRuleState(writer, owner.id);
  return {
    ownerStorageAccountId: owner.id,
    billingDay: state.billingDay ?? normalizeCreditCardBillingDay(owner.billingDay),
    repaymentDay: state.repaymentDay ?? owner.repaymentDay ?? null,
    repaymentOffsetDays: state.repaymentOffsetDays ?? owner.repaymentOffsetDays ?? null,
    billingDayTxPeriod: owner.billingDayTxPeriod ?? null,
  };
}

/**
 * 账单存储账户变更（后合并进来的卡 id 更小、解析器选了它当组内第一个）时，
 * 把原账单组的规则历史 / 账单周期 / 覆盖记录整套搬过去；
 * 目标卡原先作为独立账单的旧数据先清掉，不能反过来盖掉已有账单组。
 */
export async function migrateCreditBillStorageAccount(
  writer: Pick<Prisma.TransactionClient, "creditCardBillingDay" | "creditCardCycle" | "billOverride">,
  input: { fromAccountId: string; toAccountId: string },
) {
  const { fromAccountId, toAccountId } = input;
  if (!fromAccountId || !toAccountId || fromAccountId === toAccountId) return;
  await writer.creditCardBillingDay.deleteMany({ where: { accountId: toAccountId } });
  await writer.creditCardCycle.deleteMany({ where: { accountId: toAccountId } });
  await writer.billOverride.deleteMany({ where: { accountId: toAccountId } });
  await writer.creditCardBillingDay.updateMany({
    where: { accountId: fromAccountId },
    data: { accountId: toAccountId },
  });
  await writer.creditCardCycle.updateMany({
    where: { accountId: fromAccountId },
    data: { accountId: toAccountId },
  });
  await writer.billOverride.updateMany({
    where: { accountId: fromAccountId },
    data: { accountId: toAccountId },
  });
}

/**
 * 丢弃被并入已有账单组的卡原先作为独立账单时留下的规则 / 周期 / 覆盖记录，
 * 避免对账逻辑把它的历史日期并进已有账单，或让旧账期盖掉整组账单。
 */
export async function discardCreditBillStorageArtifacts(
  writer: Pick<Prisma.TransactionClient, "creditCardBillingDay" | "creditCardCycle" | "billOverride">,
  accountIds: readonly string[],
) {
  const ids = uniqueAccountIds(accountIds);
  if (ids.length === 0) return;
  await writer.creditCardBillingDay.deleteMany({ where: { accountId: { in: ids } } });
  await writer.creditCardCycle.deleteMany({ where: { accountId: { in: ids } } });
  await writer.billOverride.deleteMany({ where: { accountId: { in: ids } } });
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

type NormalizedBillingRuleRow = {
  effectiveDate: Date;
  billingDay: number;
  repaymentDay: number | null;
  repaymentOffsetDays: number | null;
};

function normalizeRuleRows(rows: readonly BillingDayRuleRow[]): NormalizedBillingRuleRow[] {
  return rows
    .map((row) => ({
      effectiveDate: startOfDayUtc(row.effectiveDate),
      billingDay: normalizeCreditCardBillingDay(row.billingDay),
      repaymentDay: normalizeRuleRepaymentDay(row.repaymentDay),
      repaymentOffsetDays: normalizeRuleRepaymentOffsetDays(row.repaymentOffsetDays),
    }))
    .filter((row): row is NormalizedBillingRuleRow => row.billingDay != null)
    .sort((a, b) => a.effectiveDate.getTime() - b.effectiveDate.getTime());
}

function activeRuleFromRows(
  rows: readonly BillingDayRuleRow[],
  asOf: Date,
) {
  const normalized = normalizeRuleRows(rows);
  if (normalized.length === 0) return null;

  const target = startOfDayUtc(asOf).getTime();
  let active = normalized[0]!;
  for (const row of normalized) {
    if (row.effectiveDate.getTime() > target) break;
    active = row;
  }
  return active;
}

/** 截至当前生效规则（含）实际适用的还款日：本行没写就沿用之前最近一条写了的记录。 */
function effectiveRepaymentFromRows(
  rows: readonly BillingDayRuleRow[],
  active: NormalizedBillingRuleRow,
) {
  let repaymentDay: number | null = null;
  let repaymentOffsetDays: number | null = null;
  let found = false;
  for (const row of normalizeRuleRows(rows)) {
    if (row.effectiveDate.getTime() > active.effectiveDate.getTime()) break;
    if (row.repaymentOffsetDays != null) {
      repaymentDay = null;
      repaymentOffsetDays = row.repaymentOffsetDays;
      found = true;
    } else if (row.repaymentDay != null) {
      repaymentDay = row.repaymentDay;
      repaymentOffsetDays = null;
      found = true;
    }
  }
  return found ? { repaymentDay, repaymentOffsetDays } : null;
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
    if (!existingAtEvidenceDate.id || !isFreshlyRecordedRule(existingAtEvidenceDate)) return false;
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
    .filter((row) => isFreshlyRecordedRule(row))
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

/**
 * 历史账户级还款日迁移：规则表里一条还款日都没有、而账户列还留着旧值时，
 * 把旧值补进最早一条规则（初始基线）。之后还款日只从规则表读写。
 */
export async function seedCreditCardRepaymentIntoRules(
  writer: Writer,
  input: {
    accountIds: readonly string[];
    repaymentDay?: number | null;
    repaymentOffsetDays?: number | null;
  },
) {
  const offsetDays = normalizeRuleRepaymentOffsetDays(input.repaymentOffsetDays);
  const repaymentDay = offsetDays != null ? null : normalizeRuleRepaymentDay(input.repaymentDay);
  if (offsetDays == null && repaymentDay == null) return false;
  if (input.accountIds.length === 0) return false;
  const storageAccountIds = await resolveBillStorageAccountIds(writer, input.accountIds);
  let changed = false;
  for (const accountId of storageAccountIds) {
    const rows = await writer.creditCardBillingDay.findMany({
      where: { accountId },
      select: { id: true, repaymentDay: true, repaymentOffsetDays: true },
      orderBy: [{ effectiveDate: "asc" }, { createdAt: "asc" }, { id: "asc" }],
    });
    if (rows.length === 0) continue;
    if (rows.some((row) => row.repaymentDay != null || row.repaymentOffsetDays != null)) continue;
    await writer.creditCardBillingDay.update({
      where: { id: rows[0]!.id },
      data: { repaymentDay, repaymentOffsetDays: offsetDays },
    });
    changed = true;
  }
  return changed;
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
      currency: true,
      isAggregate: true,
      parentId: true,
      createdAt: true,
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
    const storageRows = rowsByStorageId.get(storageId) ?? [];
    const activeRule = activeRuleFromRows(storageRows, asOf);
    const billingDay = activeRule?.billingDay ?? null;
    billingDayByAccountId.set(accountId, billingDay);
    const account = accountById.get(accountId);
    if (!account) continue;
    if ((account.billingDay ?? null) !== billingDay) {
      const grouped = accountIdsByBillingDay.get(billingDay) ?? [];
      grouped.push(accountId);
      accountIdsByBillingDay.set(billingDay, grouped);
    }
    // 还款日跟着当前生效的那条记录走（没写就沿用之前最近一条写了的记录）。
    if (!activeRule) continue;
    const effectiveRepayment = effectiveRepaymentFromRows(storageRows, activeRule);
    const nextRepaymentDay = effectiveRepayment?.repaymentDay ?? null;
    const nextRepaymentOffsetDays = effectiveRepayment?.repaymentOffsetDays ?? null;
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

/**
 * 账单主账户当前（含沿用历史）实际生效的账单日 / 还款日，只从规则表读。
 * 不读账户列；账户列只是 syncCreditCardBillingDaysFromRules 的派生缓存。
 */
export async function loadCreditCardBillingRuleState(
  writer: Pick<Prisma.TransactionClient, "creditCardBillingDay">,
  storageAccountId: string,
  asOf: Date = new Date(),
): Promise<{ billingDay: number | null; repaymentDay: number | null; repaymentOffsetDays: number | null }> {
  const rows = await writer.creditCardBillingDay.findMany({
    where: { accountId: storageAccountId },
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
  const active = activeRuleFromRows(rows, asOf);
  if (!active) return { billingDay: null, repaymentDay: null, repaymentOffsetDays: null };
  const repayment = effectiveRepaymentFromRows(rows, active);
  return {
    billingDay: active.billingDay,
    repaymentDay: repayment?.repaymentDay ?? null,
    repaymentOffsetDays: repayment?.repaymentOffsetDays ?? null,
  };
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
      currency: true,
      isAggregate: true,
      parentId: true,
      createdAt: true,
      billingDay: true,
      billingDayTxPeriod: true,
      repaymentDay: true,
      repaymentOffsetDays: true,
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
    }
    if (otherRows.length > 0) {
      // 账单主账户已有规则时，其它卡（后并入合并账单组的卡）残留的规则直接丢弃：
      // 后合并进来的卡不能改写已有账单的账单日历史，也不能靠独有生效日盖掉主账户口径。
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
        createdAt: true,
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
          createdAt: true,
        },
        orderBy: [{ effectiveDate: "asc" }, { createdAt: "asc" }, { id: "asc" }],
      });
    }

    // 初始基线规则缺失（例如早期把初始记录改到了某个历史日期）：用最早一条规则之前
    // 最近的已存账期结束日推断原来的账单日，补回 1900-01-01 基线；否则更早的账单期
    // 会被第一条规则的账单日覆盖（「2015-11 起改成 16」导致 2015-02 也变 16）。
    const earliestRule = storageRows
      .slice()
      .sort((a, b) =>
        a.effectiveDate.getTime() - b.effectiveDate.getTime() ||
        (a.createdAt?.getTime() ?? 0) - (b.createdAt?.getTime() ?? 0) ||
        (a.id ?? "").localeCompare(b.id ?? ""),
      )[0];
    if (
      earliestRule &&
      startOfDayUtc(earliestRule.effectiveDate).getTime() > CREDIT_CARD_BILLING_DAY_INITIAL_DATE.getTime()
    ) {
      const baselineCycle = await writer.creditCardCycle.findFirst({
        where: {
          accountId: storageId,
          periodEnd: { lt: startOfDayUtc(earliestRule.effectiveDate) },
        },
        orderBy: { periodEnd: "desc" },
        select: { periodEnd: true },
      });
      const baselineBillingDay = baselineCycle
        ? normalizeCreditCardBillingDay(creditCardBillingDayFromCycleEndDate(baselineCycle.periodEnd))
        : null;
      const fallbackBillingDay =
        normalizeCreditCardBillingDay(earliestRule.billingDay) ?? targetBillingDay ?? 1;
      const createdInitial = await writer.creditCardBillingDay.upsert({
        where: {
          accountId_effectiveDate: {
            accountId: storageId,
            effectiveDate: CREDIT_CARD_BILLING_DAY_INITIAL_DATE,
          },
        },
        create: {
          accountId: storageId,
          effectiveDate: CREDIT_CARD_BILLING_DAY_INITIAL_DATE,
          billingDay: baselineBillingDay ?? fallbackBillingDay,
        },
        update: {},
      });
      storageRows.push({
        id: createdInitial.id,
        accountId: storageId,
        effectiveDate: createdInitial.effectiveDate,
        billingDay: createdInitial.billingDay,
        repaymentDay: createdInitial.repaymentDay,
        repaymentOffsetDays: createdInitial.repaymentOffsetDays,
        createdAt: createdInitial.createdAt,
      });
      repairedRules += 1;
    }

    // 老数据把还款日放在账户列、规则行里没写：迁进最早一条规则，之后只从规则表读。
    const legacyRepaymentDay = memberIds
      .map((memberId) => accountById.get(memberId)?.repaymentDay ?? null)
      .find((value): value is number => value != null) ?? null;
    const legacyRepaymentOffsetDays = memberIds
      .map((memberId) => accountById.get(memberId)?.repaymentOffsetDays ?? null)
      .find((value): value is number => value != null) ?? null;
    if (await seedCreditCardRepaymentIntoRules(writer, {
      accountIds: [storageId],
      repaymentDay: legacyRepaymentDay,
      repaymentOffsetDays: legacyRepaymentOffsetDays,
    })) {
      repairedRules += 1;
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
