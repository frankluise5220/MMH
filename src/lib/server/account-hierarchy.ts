import type { Prisma, PrismaClient } from "@prisma/client";

import { prisma } from "@/lib/db/prisma";
import { normalizeCurrency } from "@/lib/currency";
import { isAggregateAccount, multiCurrencyChildName } from "@/lib/account-hierarchy";
import { supportsMultiCurrencyHierarchy } from "@/lib/account-kind-utils";
import { convertCurrencyAmounts, getConversionRate, getHouseholdBaseCurrency } from "@/lib/server/fx-rates";
import { ensureInitialCreditCardBillingDayRules } from "@/lib/server/credit-card-billing-day-rules";
import { ensureInitialCreditCardCreditLimitRule } from "@/lib/server/credit-card-credit-limit-rules";
import { loadCreditCardBillGroupBalances } from "@/lib/server/credit-card-display-balance";

type Db = Prisma.TransactionClient | PrismaClient;

const ACCOUNT_SELECT = {
  id: true,
  name: true,
  currency: true,
  kind: true,
  groupId: true,
  institutionId: true,
  parentId: true,
  isAggregate: true,
  isActive: true,
  householdId: true,
  investProductType: true,
  liabilityDirection: true,
  allowForeignCurrency: true,
  billingDay: true,
  repaymentDay: true,
  repaymentOffsetDays: true,
  creditBillMode: true,
  billingDayTxPeriod: true,
  cardRole: true,
  cardHolderName: true,
  primaryCardId: true,
  numberMasked: true,
  creditLimit: true,
} satisfies Prisma.AccountSelect;

type HierarchyAccount = Prisma.AccountGetPayload<{ select: typeof ACCOUNT_SELECT }>;

export type CreditCardCurrencyResolution =
  | {
      ok: true;
      account: HierarchyAccount;
      rootId: string;
      rootName: string;
      currency: string;
      upgraded: boolean;
      created: boolean;
    }
  | {
      ok: false;
      code: "ACCOUNT_FOREIGN_CURRENCY_DISABLED" | "ACCOUNT_NOT_FOUND" | "ACCOUNT_KIND_NOT_ALLOWED";
      error: string;
    };

/** 同一账户的懒升级串行化：并发两笔外币流水不能各自建出一个父账户。 */
const lazyUpgradeChains = new Map<string, Promise<void>>();

async function withAccountLazyUpgradeLock<T>(key: string, task: () => Promise<T>): Promise<T> {
  const previous = lazyUpgradeChains.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = previous.then(() => gate);
  lazyUpgradeChains.set(key, chained);
  await previous;
  try {
    return await task();
  } finally {
    release();
    if (lazyUpgradeChains.get(key) === chained) lazyUpgradeChains.delete(key);
  }
}

/**
 * 找到父账户下指定币种的子账户；没有就建一个（2026-10-18 用户裁定：
 * 「当有第二种货币提到这个账户时自动分成两个二级账户」）。
 *
 * 命名规则：子户默认 `原名 · 币种`，币种一律用 ISO 代码入库。
 * 并发下 `(parentId, currency)` 唯一约束会挡住重复创建，撞了就回头读一次。
 */
export async function resolveCurrencyChildAccount(
  db: Db,
  params: { householdId: string; parentId: string; currency: string },
): Promise<{ account: HierarchyAccount; created: boolean }> {
  const currency = normalizeCurrency(params.currency);
  const findChild = () =>
    db.account.findFirst({
      where: { householdId: params.householdId, parentId: params.parentId, currency },
      select: ACCOUNT_SELECT,
    });

  const existing = await findChild();
  if (existing) return { account: existing, created: false };

  const parent = await db.account.findFirst({
    where: { id: params.parentId, householdId: params.householdId },
    select: ACCOUNT_SELECT,
  });
  if (!parent) throw new Error("parent account not found");

  try {
    const created = await db.account.create({
      data: {
        householdId: params.householdId,
        name: multiCurrencyChildName(parent.name, currency),
        kind: parent.kind,
        currency,
        groupId: parent.groupId,
        institutionId: parent.institutionId,
        investProductType: parent.investProductType,
        liabilityDirection: parent.liabilityDirection,
        parentId: parent.id,
        isAggregate: false,
        isActive: parent.isActive,
        isPlaceholder: false,
        balance: 0,
        allowForeignCurrency: parent.allowForeignCurrency !== false,
        // 信用卡的币种子户沿用卡片的账单属性：账单日/还款日/账单模式必须与主卡一致，
        // 否则外币子户的账单页会缺账单日、算不出账期。
        ...(parent.kind === "bank_credit"
          ? {
              billingDay: parent.billingDay,
              repaymentDay: parent.repaymentDay,
              repaymentOffsetDays: parent.repaymentOffsetDays,
              creditBillMode: parent.creditBillMode,
              billingDayTxPeriod: parent.billingDayTxPeriod,
              cardRole: parent.cardRole,
              cardHolderName: parent.cardHolderName,
              primaryCardId: parent.primaryCardId,
              numberMasked: parent.numberMasked,
              creditLimit: parent.creditLimit,
            }
          : {}),
      },
      select: ACCOUNT_SELECT,
    });
    if (parent.kind === "bank_credit") {
      const writer = db as unknown as Prisma.TransactionClient;
      await ensureInitialCreditCardBillingDayRules(writer, {
        accountIds: [created.id],
        billingDay: created.billingDay,
        repaymentDay: created.repaymentDay,
        repaymentOffsetDays: created.repaymentOffsetDays,
      }).catch(() => null);
      await ensureInitialCreditCardCreditLimitRule(writer, {
        accountIds: [created.id],
        creditLimit: created.creditLimit == null ? null : Number(created.creditLimit),
      }).catch(() => null);
    }
    return { account: created, created: true };
  } catch (error) {
    // P2002 = 唯一约束冲突：并发请求已经建好了同币种子户，直接复用。
    if ((error as { code?: string })?.code !== "P2002") throw error;
    const raced = await findChild();
    if (!raced) throw error;
    return { account: raced, created: false };
  }
}

/**
 * 多币种资金账户的「懒升级」：记账/转账遇到非本币时，才把账户原地升级成多币种父账户
 * （原账户降级为默认币种子户），并按目标币种取/建币种子户。
 *
 * 口径（2026-12-22 用户裁定，统一信用卡与父账户两套逻辑）：
 * - 现金账户与信用卡默认多币种（`allowForeignCurrency = true`），平时保持单账户形态，
 *   不涉及非本币时与原有逻辑完全一致；借记卡/电子钱包默认本币，手动选「多币种」后才开启；
 * - 用户把账户改为本币后（`allowForeignCurrency = false`），拒绝非默认币种的消费/转入，
 *   返回 `ACCOUNT_FOREIGN_CURRENCY_DISABLED`；默认币种自身的记账/转入仍正常解析；
 * - 已经是父/子户的账户直接按目标币种落到对应子户，不重复升级；
 * - 非多币种账户（存款/投资/贷款/往来款等）原样返回，调用方沿用原有同币种校验。
 */
export async function resolveMultiCurrencyPostingAccount(params: {
  householdId: string;
  accountId: string;
  currency: string | null;
}): Promise<CreditCardCurrencyResolution> {
  const lockKey = `${params.householdId}:${params.accountId}`;
  return withAccountLazyUpgradeLock(lockKey, async () => {
    const account = await prisma.account.findFirst({
      where: { id: params.accountId, householdId: params.householdId },
      select: ACCOUNT_SELECT,
    });
    if (!account) {
      return { ok: false, code: "ACCOUNT_NOT_FOUND", error: "Account not found" };
    }
    const targetCurrency = normalizeCurrency(params.currency?.trim() || account.currency);
    if (!supportsMultiCurrencyHierarchy(account.kind)) {
      return {
        ok: true,
        account,
        rootId: account.parentId ?? account.id,
        rootName: account.name,
        currency: normalizeCurrency(account.currency),
        upgraded: false,
        created: false,
      };
    }

    const parent = account.parentId
      ? await prisma.account.findFirst({
          where: { id: account.parentId, householdId: params.householdId },
          select: ACCOUNT_SELECT,
        })
      : null;
    const root = account.isAggregate || !account.parentId ? account : parent;
    if (!root) {
      return { ok: false, code: "ACCOUNT_NOT_FOUND", error: "Parent account not found" };
    }

    // 关闭多币种后只放行「默认币种」：单账户是自身币种，父子层级是最早创建的子户币种。
    let defaultCurrency = normalizeCurrency(account.currency);
    if (account.isAggregate || account.parentId) {
      const firstChild = await prisma.account.findFirst({
        where: { householdId: params.householdId, parentId: root.id },
        select: { currency: true },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      });
      defaultCurrency = normalizeCurrency(firstChild?.currency ?? root.currency);
    }
    if ((root.allowForeignCurrency === false || account.allowForeignCurrency === false) && targetCurrency !== defaultCurrency) {
      return {
        ok: false,
        code: "ACCOUNT_FOREIGN_CURRENCY_DISABLED",
        error: "Foreign currency is disabled for this account",
      };
    }

    if (!account.isAggregate && normalizeCurrency(account.currency) === targetCurrency) {
      return {
        ok: true,
        account,
        rootId: root.id,
        rootName: root.name,
        currency: targetCurrency,
        upgraded: false,
        created: false,
      };
    }

    let upgraded = false;
    let rootAccount = root;
    if (!account.isAggregate && !account.parentId) {
      const upgrade = await upgradeAccountToMultiCurrency({
        householdId: params.householdId,
        accountId: account.id,
      });
      const upgradedRoot = await prisma.account.findFirst({
        where: { id: upgrade.parentId, householdId: params.householdId },
        select: ACCOUNT_SELECT,
      });
      if (!upgradedRoot) {
        return { ok: false, code: "ACCOUNT_NOT_FOUND", error: "Parent account not found" };
      }
      rootAccount = upgradedRoot;
      upgraded = true;
    }

    const child = await resolveCurrencyChildAccount(prisma, {
      householdId: params.householdId,
      parentId: rootAccount.id,
      currency: targetCurrency,
    });
    if (child.created) {
      await recomputeAggregateAccountBalance(prisma, rootAccount.id).catch(() => null);
    }
    return {
      ok: true,
      account: child.account,
      rootId: rootAccount.id,
      rootName: rootAccount.name,
      currency: targetCurrency,
      upgraded,
      created: child.created,
    };
  });
}

/** @deprecated 使用 resolveMultiCurrencyPostingAccount；保留别名兼容既有调用。 */
export const resolveCreditCardCurrencyAccount = resolveMultiCurrencyPostingAccount;

export type TransferArrivalResolution =
  | {
      ok: true;
      /** 转出账户实际落账 id：多币种非信用卡之间转账时，转出侧也按交易币种解析/懒升级到对应子户。 */
      fromAccountId: string;
      toAccountId: string;
      arrivalCurrency: string;
      /** 跨币种转入时的入账金额（入账币种）；同币种为 null。 */
      fundArrivalAmount: number | null;
    }
  | {
      ok: false;
      code:
        | "ACCOUNT_NOT_FOUND"
        | "ACCOUNT_FOREIGN_CURRENCY_DISABLED"
        | "ACCOUNT_HIERARCHY_KIND_NOT_ALLOWED"
        | "ACCOUNT_CROSS_CURRENCY_NOT_ALLOWED"
        | "ACCOUNT_TRANSFER_CURRENCY_LOCKED"
        | "ACCOUNT_TRANSFER_SAME_ACCOUNT"
        | "FX_RATE_UNAVAILABLE";
      error: string;
    };

/**
 * 转账「入账侧」解析（2026-12-22 统一多币种资金账户）：
 * - 入账币种缺省 = 目标账户币种；转入多币种账户时按选定币种取/建子户并落账到子户；
 * - 目标账户支持多币种且未关闭多币种时，允许入账币种与转出币种不同（跨币种先放开）；
 * - 多币种非信用卡资金账户之间转账（2026-12-22 用户裁定：只有一个交易币种、一个交易金额，
 *   不要入账金额）：转出账户也按交易币种解析/懒升级到对应子户，两边同币种直接划转，
 *   `fundArrivalAmount` 恒为 null；
 * - 转入信用卡时保留「两边都选币种」：跨币种时 `fundArrivalAmount` 记入账金额（用户手填优先，
 *   缺省按库内/外部汇率折算），主交易的 `amount` / `currency` 仍表示转出方实付与转出币种；
 * - 关闭多币种的账户拒绝任何跨币种转入，但同币种转入仍按原逻辑放行。
 */
export async function resolveTransferArrivalAccount(params: {
  householdId: string;
  /** 转出账户 id：非信用卡多币种转账时按交易币种解析/懒升级到对应子户。 */
  fromAccountId: string;
  toAccountId: string;
  fromCurrency: string | null | undefined;
  /** 转出账户属性：单币种账户（不支持多币种或已关闭多币种）不能改交易币种（信用卡入账除外）。 */
  fromAccountKind?: string | null;
  fromAllowForeignCurrency?: boolean | null;
  /** 转出账户是不是聚合父账户（多币种信用卡父卡）：父卡不能落账，按转出币种解析到币种子户。 */
  fromIsAggregate?: boolean | null;
  /** 转出账户的上级 id：币种子户本身是单币种记账单元，不能改交易币种。 */
  fromParentId?: string | null;
  /**
   * 交易货币（转出侧）显式选择：转出账户开启多币种时允许覆盖 fromCurrency，
   * 服务端按它解析/懒升级转出币种子户（2026-12-23 用户裁定恢复交易币种下拉）。
   */
  fromCurrencyOverride?: string | null;
  /** 付款方实付金额（绝对值）：缺入账金额时按汇率折算。 */
  paidAmountAbs: number;
  arrivalCurrency?: string | null;
  fundArrivalAmount?: number | null;
}): Promise<TransferArrivalResolution> {
  const rawFromCurrency = normalizeCurrency(params.fromCurrency);
  const fromCurrencyOverride = String(params.fromCurrencyOverride ?? "").trim().toUpperCase() || null;
  // 币种子户（有上级）本身是单币种记账单元，不参与多币种判定（对齐 isMultiCurrencyAccount：
  // 只有聚合父账户或根账户算多币种，2026-12-23 用户报障「墨斗鱼的现金 CNY」仍可编辑）。
  const fromIsMultiCurrency = supportsMultiCurrencyHierarchy(params.fromAccountKind)
    && params.fromAllowForeignCurrency !== false
    && (params.fromIsAggregate === true || !params.fromParentId);
  // 交易货币覆盖只在转出账户支持多币种且未关闭时生效；否则跟随账户币种（服务端兜底）。
  const fromCurrency = fromCurrencyOverride && fromIsMultiCurrency
    ? normalizeCurrency(fromCurrencyOverride)
    : rawFromCurrency;

  const target = await prisma.account.findFirst({
    where: { id: params.toAccountId, householdId: params.householdId },
    select: {
      id: true,
      kind: true,
      currency: true,
      allowForeignCurrency: true,
      isAggregate: true,
      parentId: true,
    },
  });
  if (!target) return { ok: false, code: "ACCOUNT_NOT_FOUND", error: "Account not found" };

  const requested = String(params.arrivalCurrency ?? "").trim().toUpperCase();
  const targetCurrency = normalizeCurrency(target.currency);

  // 多币种信用卡父卡（聚合账户）不能落账：转出侧传的是父卡时，按转出币种解析/懒升级到对应子户。
  let resolvedFromAccountId = params.fromAccountId;
  const fromCreditCard = params.fromAccountKind === "bank_credit";
  if (params.fromIsAggregate === true || (fromCreditCard && fromCurrency !== rawFromCurrency)) {
    const resolvedFrom = await resolveMultiCurrencyPostingAccount({
      householdId: params.householdId,
      accountId: params.fromAccountId,
      currency: fromCurrency,
    });
    if (!resolvedFrom.ok) {
      return {
        ok: false,
        code:
          resolvedFrom.code === "ACCOUNT_KIND_NOT_ALLOWED"
            ? "ACCOUNT_HIERARCHY_KIND_NOT_ALLOWED"
            : resolvedFrom.code,
        error: resolvedFrom.error,
      };
    }
    resolvedFromAccountId = resolvedFrom.account.id;
  }

  // 2026-12-22 用户裁定：转账两边有一侧是单币种账户时不允许修改交易币种
  // （只能按入账账户币种入账）；仅入账账户是信用卡时例外。
  if (requested && requested !== targetCurrency && target.kind !== "bank_credit") {
    if (!fromIsMultiCurrency) {
      return {
        ok: false,
        code: "ACCOUNT_TRANSFER_CURRENCY_LOCKED",
        error: "Transfer currency cannot be changed when either account is single-currency",
      };
    }
  }

  if (!supportsMultiCurrencyHierarchy(target.kind)) {
    if (requested && requested !== targetCurrency) {
      return {
        ok: false,
        code: "ACCOUNT_CROSS_CURRENCY_NOT_ALLOWED",
        error: "Cross-currency transfer is not allowed for this account type",
      };
    }
    return {
      ok: true,
      fromAccountId: resolvedFromAccountId,
      toAccountId: target.id,
      arrivalCurrency: targetCurrency,
      fundArrivalAmount: null,
    };
  }

  const arrivalCurrency = requested || targetCurrency;
  let toAccountId = target.id;
  if (target.isAggregate || arrivalCurrency !== targetCurrency) {
    const resolved = await resolveMultiCurrencyPostingAccount({
      householdId: params.householdId,
      accountId: target.id,
      currency: arrivalCurrency,
    });
    if (!resolved.ok) {
      return {
        ok: false,
        code:
          resolved.code === "ACCOUNT_KIND_NOT_ALLOWED"
            ? "ACCOUNT_HIERARCHY_KIND_NOT_ALLOWED"
            : resolved.code,
        error: resolved.error,
      };
    }
    toAccountId = resolved.account.id;
  }
  // 多币种非信用卡资金账户之间转账：交易币种即两边落账币种，转出账户也解析/懒升级到
  // 该币种子户，两边同币种直接划转，不发生换汇，也不记入账金额（2026-12-22 用户裁定）。
  if (!fromCreditCard && target.kind !== "bank_credit" && fromIsMultiCurrency && arrivalCurrency !== fromCurrency) {
    const resolvedFrom = await resolveMultiCurrencyPostingAccount({
      householdId: params.householdId,
      accountId: resolvedFromAccountId,
      currency: arrivalCurrency,
    });
    if (!resolvedFrom.ok) {
      return {
        ok: false,
        code:
          resolvedFrom.code === "ACCOUNT_KIND_NOT_ALLOWED"
            ? "ACCOUNT_HIERARCHY_KIND_NOT_ALLOWED"
            : resolvedFrom.code,
        error: resolvedFrom.error,
      };
    }
    if (resolvedFrom.account.id === toAccountId) {
      return {
        ok: false,
        code: "ACCOUNT_TRANSFER_SAME_ACCOUNT",
        error: "Source and target resolve to the same currency account",
      };
    }
    return {
      ok: true,
      fromAccountId: resolvedFrom.account.id,
      toAccountId,
      arrivalCurrency,
      fundArrivalAmount: null,
    };
  }
  if (arrivalCurrency === fromCurrency) {
    return {
      ok: true,
      fromAccountId: resolvedFromAccountId,
      toAccountId,
      arrivalCurrency,
      fundArrivalAmount: null,
    };
  }
  // 跨币种转入要求目标账户（含父级）未关闭多币种。
  const root = target.isAggregate
    ? target
    : target.parentId
      ? await prisma.account.findFirst({
          where: { id: target.parentId, householdId: params.householdId },
          select: { allowForeignCurrency: true },
        })
      : null;
  if (target.allowForeignCurrency === false || root?.allowForeignCurrency === false) {
    return {
      ok: false,
      code: "ACCOUNT_FOREIGN_CURRENCY_DISABLED",
      error: "Foreign currency is disabled for this account",
    };
  }
  const provided = Math.abs(Number(params.fundArrivalAmount ?? NaN));
  if (Number.isFinite(provided) && provided > 0) {
    return {
      ok: true,
      fromAccountId: resolvedFromAccountId,
      toAccountId,
      arrivalCurrency,
      fundArrivalAmount: Math.round(provided * 100) / 100,
    };
  }
  const conversion = await getConversionRate({
    householdId: params.householdId,
    fromCurrency,
    toCurrency: arrivalCurrency,
    refreshMissing: true,
  });
  const converted = conversion.rate != null && conversion.rate > 0
    ? Math.round(Math.abs(params.paidAmountAbs) * conversion.rate * 100) / 100
    : 0;
  if (!(converted > 0)) {
    return { ok: false, code: "FX_RATE_UNAVAILABLE", error: "FX rate unavailable" };
  }
  return {
    ok: true,
    fromAccountId: resolvedFromAccountId,
    toAccountId,
    arrivalCurrency,
    fundArrivalAmount: converted,
  };
}

/**
 * 把「目标账户 + 币种」解析成真正该记账的账户。
 *
 * - 传的是父账户 → 解析到对应币种子户（没有就建）；
 * - 传的是子账户 → 解析到同一父下目标币种的兄弟子户；
 * - 普通账户 → 原样返回（不做隐式升级：记录币种与账户币种不一致的历史行为
 *   仍然有效，比如信用卡的境外消费）。
 */

/**
 * 父账户余额 = 子户按**账簿本位币**折算合计（用户裁定：外币统一按系统默认币种
 * 兑换后参与统计）。
 *
 * 汇率缺失时 `convertCurrencyAmounts` 跳过该币种并回传 `missingCurrencies`，
 * 绝不按 1:1 静默补齐。
 */
export async function recomputeAggregateAccountBalance(
  db: Db,
  parentId: string,
): Promise<{ total: number; missingCurrencies: string[] } | null> {
  const parent = await db.account.findFirst({
    where: { id: parentId, isAggregate: true },
    select: { id: true, householdId: true, currency: true, kind: true },
  });
  if (!parent) return null;
  // 多币种信用卡父卡不存账单、子户 `balance` 恒为 0：父卡余额必须按各币种子户
  // 的账单显示余额折算到父卡币种后汇总，不能走下面的子户 balance 求和。
  if (parent.kind === "bank_credit") {
    const { balanceByAccountId } = await loadCreditCardBillGroupBalances([parent.id]);
    const total = Math.round((balanceByAccountId.get(parent.id) ?? 0) * 100) / 100;
    await db.account.update({
      where: { id: parent.id },
      data: { balance: total, balanceRecomputedAt: new Date() },
    });
    return { total, missingCurrencies: [] };
  }
  const children = await db.account.findMany({
    where: { parentId: parent.id },
    select: { balance: true, currency: true },
  });
  const conversion = await convertCurrencyAmounts({
    householdId: parent.householdId,
    toCurrency: parent.currency,
    amounts: children.map((child) => ({
      amount: Number(child.balance ?? 0),
      currency: child.currency,
    })),
    refreshMissing: true,
  });
  await db.account.update({
    where: { id: parent.id },
    data: { balance: conversion.total, balanceRecomputedAt: new Date() },
  });
  return { total: conversion.total, missingCurrencies: conversion.missingCurrencies };
}

/** 子户余额变化后，把父账户的折算余额跟着刷一遍（没有父就直接返回）。 */
export async function refreshParentAggregateBalance(
  db: Db,
  accountIds: Array<string | null | undefined>,
): Promise<void> {
  const ids = Array.from(new Set(accountIds.filter((id): id is string => Boolean(id))));
  if (ids.length === 0) return;
  const children = await db.account.findMany({
    where: { id: { in: ids }, parentId: { not: null } },
    select: { parentId: true },
  });
  const parentIds = Array.from(new Set(children.map((child) => child.parentId).filter((id): id is string => Boolean(id))));
  for (const parentId of parentIds) {
    await recomputeAggregateAccountBalance(db, parentId);
  }
}

type UpgradeMultiCurrencyResult = {
  parentId: string;
  parentName: string;
  childId: string;
  childName: string;
  childCurrency: string;
};

/**
 * 把已有账户升级为多币种父账户。
 *
 * **不迁移任何流水**：父是新建的一行，原账户原地降级为默认币种子账户（id 不变），
 * 所以明细、余额、计划任务、报表、备份全部原样有效。用户裁定：父账户沿用原名，
 * 子账户默认名 = `原名 · 币种`。
 *
 * `TxRecord.accountName` / `toAccountName` 是写入时的快照，必须同步改名，否则
 * 明细/导出里新旧名字会混着出现（账户合并路由用的是同一套做法）。
 */
export async function upgradeAccountToMultiCurrency(params: {
  householdId: string;
  accountId: string;
}): Promise<UpgradeMultiCurrencyResult> {
  const baseCurrency = await getHouseholdBaseCurrency(params.householdId);
  return prisma.$transaction(async (tx) => {
    const account = await tx.account.findFirst({
      where: { id: params.accountId, householdId: params.householdId },
      select: ACCOUNT_SELECT,
    });
    if (!account) throw new Error("account not found");
    if (isAggregateAccount(account)) throw new Error("already multi-currency");
    if (account.parentId) throw new Error("child account cannot be upgraded");
    // 只有资金账户（现金/借记卡/电子钱包/信用卡）能升级为多币种父账户（2026-10-20 用户裁定）。
    if (!supportsMultiCurrencyHierarchy(account.kind)) {
      throw new Error("only cash, debit card, e-wallet and credit card accounts can be multi-currency");
    }

    const childCurrency = normalizeCurrency(account.currency);
    const parent = await tx.account.create({
      data: {
        householdId: params.householdId,
        name: account.name,
        kind: account.kind,
        // 父账户的币种就是统计币种：账簿本位币。
        currency: baseCurrency,
        groupId: account.groupId,
        institutionId: account.institutionId,
        investProductType: account.investProductType,
        liabilityDirection: account.liabilityDirection,
        isAggregate: true,
        isActive: account.isActive,
        isPlaceholder: false,
        balance: 0,
        allowForeignCurrency: account.allowForeignCurrency !== false,
        // 信用卡：卡片的账单属性复制到父账户（卡片身份），原子户保留自己的规则行。
        ...(account.kind === "bank_credit"
          ? {
              billingDay: account.billingDay,
              repaymentDay: account.repaymentDay,
              repaymentOffsetDays: account.repaymentOffsetDays,
              creditBillMode: account.creditBillMode,
              billingDayTxPeriod: account.billingDayTxPeriod,
              cardRole: account.cardRole,
              cardHolderName: account.cardHolderName,
              primaryCardId: account.primaryCardId,
              numberMasked: account.numberMasked,
              creditLimit: account.creditLimit,
            }
          : {}),
      },
      select: { id: true, name: true },
    });

    const childName = multiCurrencyChildName(account.name, childCurrency);
    await tx.account.update({
      where: { id: account.id },
      data: { name: childName, parentId: parent.id },
    });
    await tx.txRecord.updateMany({
      where: { accountId: account.id },
      data: { accountName: childName },
    });
    await tx.txRecord.updateMany({
      where: { toAccountId: account.id },
      data: { toAccountName: childName },
    });

    return {
      parentId: parent.id,
      parentName: parent.name,
      childId: account.id,
      childName,
      childCurrency,
    };
  });
}

/**
 * 降级：只在还剩一个子账户时允许。子户提升为根账户（keepName 决定是否改回原名），
 * 父行删除（`onDelete: SetNull` 会先解掉层级）。
 *
 * 空父账户（0 个子户，2026-10-20 起可直接创建）没有可提升的子户，取消多币种
 * 等价于直接删除父行——否则用户建了空父账户就再也删不掉。
 */
export async function downgradeMultiCurrencyAccount(params: {
  householdId: string;
  parentId: string;
}): Promise<{ childId: string; childName: string }> {
  const parent = await prisma.account.findFirst({
    where: { id: params.parentId, householdId: params.householdId, isAggregate: true },
    select: { id: true, name: true, Children: { select: { id: true, name: true } } },
  });
  if (!parent) throw new Error("multi-currency account not found");
  if (parent.Children.length === 0) {
    await prisma.account.delete({ where: { id: parent.id } });
    return { childId: "", childName: "" };
  }
  if (parent.Children.length !== 1) throw new Error("only single-child parent can be downgraded");

  const child = parent.Children[0];
  const childName = child.name;
  await prisma.$transaction(async (tx) => {
    await tx.account.update({ where: { id: child.id }, data: { parentId: null } });
    await tx.txRecord.updateMany({ where: { accountId: child.id }, data: { accountName: childName } });
    await tx.txRecord.updateMany({ where: { toAccountId: child.id }, data: { toAccountName: childName } });
    await tx.account.delete({ where: { id: parent.id } });
  });
  return { childId: child.id, childName };
}
