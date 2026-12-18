import { AccountKind, type Prisma } from "@prisma/client";

import { CREDIT_CARD_CREDIT_LIMIT_INITIAL_DATE_YMD } from "@/lib/credit/credit-limit-rules";
import { businessTodayUtcStart, startOfDayUtc } from "@/lib/date-utils";

type Writer = Prisma.TransactionClient;

export const CREDIT_CARD_CREDIT_LIMIT_INITIAL_DATE = new Date(
  `${CREDIT_CARD_CREDIT_LIMIT_INITIAL_DATE_YMD}T00:00:00.000Z`,
);

/**
 * 解析额度输入：`undefined` = 非法输入；`null` = 明确无额度；数字 = 0 及以上保留两位。
 */
export function normalizeCreditLimitAmount(
  value: number | string | null | undefined,
): number | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  const raw = String(value).replace(/,/g, "").trim();
  if (!raw) return null;
  const amount = Number(raw);
  if (!Number.isFinite(amount) || amount < 0 || amount > 1e12) return undefined;
  return Math.round((amount + Number.EPSILON) * 100) / 100;
}

function uniqueAccountIds(accountIds: readonly string[]) {
  return Array.from(new Set(accountIds.filter(Boolean)));
}

type CreditLimitRuleRow = {
  effectiveDate: Date;
  creditLimit: Prisma.Decimal | null;
};

function activeRuleFromRows(rows: readonly CreditLimitRuleRow[], asOf: Date) {
  const target = startOfDayUtc(asOf).getTime();
  let active: CreditLimitRuleRow | null = null;
  for (const row of rows) {
    if (startOfDayUtc(row.effectiveDate).getTime() > target) break;
    active = row;
  }
  return active;
}

async function isSupplementaryCreditAccount(
  writer: Writer,
  accountId: string,
) {
  const account = await writer.account.findFirst({
    where: { id: accountId, kind: AccountKind.bank_credit },
    select: { cardRole: true, creditBillMode: true },
  });
  if (!account) return true;
  return account.cardRole === "supplementary" || account.creditBillMode === "supplementary";
}

/**
 * 存量额度的初始基线（1900-01-01）：只有账户本来就有额度时才补。
 * 原本无额度的卡保持空历史，用户新增的第一条记录不会被当成不可删除的基线。
 */
export async function ensureInitialCreditCardCreditLimitRule(
  writer: Writer,
  input: {
    accountIds: readonly string[];
    creditLimit: number | string | null | undefined;
  },
) {
  const amount = normalizeCreditLimitAmount(input.creditLimit);
  if (amount === undefined || amount === null) return;
  for (const accountId of uniqueAccountIds(input.accountIds)) {
    if (await isSupplementaryCreditAccount(writer, accountId)) continue;
    await writer.creditCardCreditLimit.upsert({
      where: {
        accountId_effectiveDate: {
          accountId,
          effectiveDate: CREDIT_CARD_CREDIT_LIMIT_INITIAL_DATE,
        },
      },
      create: {
        accountId,
        effectiveDate: CREDIT_CARD_CREDIT_LIMIT_INITIAL_DATE,
        creditLimit: amount,
      },
      update: {},
    });
  }
}

export async function recordCreditCardCreditLimitChange(
  writer: Writer,
  input: {
    accountIds: readonly string[];
    creditLimit: number | string | null | undefined;
    effectiveDate?: Date | null;
    timeZone?: string;
  },
) {
  const amount = normalizeCreditLimitAmount(input.creditLimit);
  if (amount === undefined) return;
  const effectiveDate = input.effectiveDate
    ? startOfDayUtc(input.effectiveDate)
    : businessTodayUtcStart(input.timeZone);
  for (const accountId of uniqueAccountIds(input.accountIds)) {
    await writer.creditCardCreditLimit.upsert({
      where: {
        accountId_effectiveDate: {
          accountId,
          effectiveDate,
        },
      },
      create: {
        accountId,
        effectiveDate,
        creditLimit: amount,
      },
      update: { creditLimit: amount },
    });
  }
}

/**
 * 把当前生效的额度同步回账户列（派生缓存）。没有历史的账户不碰，
 * 避免升级后第一次无关保存把旧额度清掉。
 */
export async function syncCreditCardCreditLimitsFromRules(
  writer: Writer,
  input: {
    accountIds: readonly string[];
    asOf?: Date;
  },
) {
  const ids = uniqueAccountIds(input.accountIds);
  const result = new Map<string, number | null>();
  if (ids.length === 0) return result;
  const asOf = input.asOf ?? new Date();

  const accounts = await writer.account.findMany({
    where: { id: { in: ids }, kind: AccountKind.bank_credit },
    select: {
      id: true,
      creditLimit: true,
      cardRole: true,
      creditBillMode: true,
    },
  });
  if (accounts.length === 0) return result;

  const rows = await writer.creditCardCreditLimit.findMany({
    where: { accountId: { in: accounts.map((account) => account.id) } },
    select: { accountId: true, effectiveDate: true, creditLimit: true },
    orderBy: [{ accountId: "asc" }, { effectiveDate: "asc" }],
  });
  const rowsByAccountId = new Map<string, CreditLimitRuleRow[]>();
  for (const row of rows) {
    const list = rowsByAccountId.get(row.accountId) ?? [];
    list.push({ effectiveDate: row.effectiveDate, creditLimit: row.creditLimit });
    rowsByAccountId.set(row.accountId, list);
  }

  for (const account of accounts) {
    if (account.cardRole === "supplementary" || account.creditBillMode === "supplementary") continue;
    const accountRows = rowsByAccountId.get(account.id) ?? [];
    if (accountRows.length === 0) continue;
    const active = activeRuleFromRows(accountRows, asOf);
    if (!active) continue;
    const nextAmount = active.creditLimit == null ? null : Number(active.creditLimit);
    result.set(account.id, nextAmount);
    const currentAmount = account.creditLimit == null ? null : Number(account.creditLimit);
    if (currentAmount === nextAmount) continue;
    await writer.account.update({
      where: { id: account.id },
      data: { creditLimit: nextAmount == null ? null : nextAmount.toFixed(2) },
    });
  }

  return result;
}

/**
 * 首次读取/写入前对账：账户已有额度但还没有任何历史时补 1900-01-01 基线，
 * 再把当前生效额度同步回账户列（历史是唯一真源）。
 */
export async function reconcileCreditCardCreditLimitRulesFromAccount(
  writer: Writer,
  input: { accountId: string; timeZone?: string },
) {
  const account = await writer.account.findFirst({
    where: { id: input.accountId, kind: AccountKind.bank_credit },
    select: {
      id: true,
      creditLimit: true,
      cardRole: true,
      creditBillMode: true,
    },
  });
  if (!account) return;
  if (account.cardRole === "supplementary" || account.creditBillMode === "supplementary") return;

  const existingCount = await writer.creditCardCreditLimit.count({
    where: { accountId: account.id },
  });
  if (existingCount === 0 && account.creditLimit != null) {
    await ensureInitialCreditCardCreditLimitRule(writer, {
      accountIds: [account.id],
      creditLimit: Number(account.creditLimit),
    });
  }
  await syncCreditCardCreditLimitsFromRules(writer, { accountIds: [account.id] });
}
