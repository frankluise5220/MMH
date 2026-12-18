import { AccountKind, type AccountCardRole, type CreditBillMode, type CreditBillingDayTxPeriod, type Prisma } from "@prisma/client";

import { prisma } from "@/lib/db/prisma";

type AccountWriter = typeof prisma | Prisma.TransactionClient;

const CREDIT_BILL_MODE_SEPARATE: CreditBillMode = "separate";
const CREDIT_BILL_MODE_CONSOLIDATED: CreditBillMode = "consolidated";
const CREDIT_BILL_MODE_SUPPLEMENTARY: CreditBillMode = "supplementary";

type CreditCardInstitutionDefaults = {
  billingDay: number | null;
  repaymentDay: number | null;
  repaymentOffsetDays: number | null;
  creditLimit: string | null;
  creditBillMode: CreditBillMode;
  billingDayTxPeriod: CreditBillingDayTxPeriod;
};

export function normalizeCreditBillMode(value: unknown): CreditBillMode {
  const mode = String(value ?? "").trim();
  if (mode === CREDIT_BILL_MODE_CONSOLIDATED) return CREDIT_BILL_MODE_CONSOLIDATED;
  if (mode === CREDIT_BILL_MODE_SUPPLEMENTARY) return CREDIT_BILL_MODE_SUPPLEMENTARY;
  return CREDIT_BILL_MODE_SEPARATE;
}

/** 卡别：与账单模式并存的独立属性；未知值一律视为主卡（存量账户也是主卡）。 */
export function normalizeAccountCardRole(value: unknown): AccountCardRole {
  return String(value ?? "").trim() === "supplementary" ? "supplementary" : "primary";
}

export function normalizeCreditBillingDayTxPeriod(value: unknown): CreditBillingDayTxPeriod {
  return String(value ?? "").trim() === "next" ? "next" : "current";
}

export async function getCreditCardInstitutionDefaults(
  writer: AccountWriter,
  householdId: string,
  institutionId: string | null | undefined,
  options?: { excludeAccountId?: string; groupId?: string | null },
): Promise<CreditCardInstitutionDefaults | null> {
  if (!institutionId) return null;
  const accounts = await writer.account.findMany({
    where: {
      householdId,
      institutionId,
      kind: AccountKind.bank_credit,
      isActive: true,
      // 附属卡不提供默认值：它的账单参数归主卡，不能被新建卡继承成
      // mode=supplementary（那样新卡会莫名其妙挂到别人的主卡上）。
      creditBillMode: { not: CREDIT_BILL_MODE_SUPPLEMENTARY },
      // 新建信用卡的默认值只在「同机构 + 同所有人」内继承。
      ...(options?.groupId ? { groupId: options.groupId } : {}),
      ...(options?.excludeAccountId ? { NOT: { id: options.excludeAccountId } } : {}),
    },
    select: {
      billingDay: true,
      repaymentDay: true,
      repaymentOffsetDays: true,
      creditLimit: true,
      creditBillMode: true,
      billingDayTxPeriod: true,
      updatedAt: true,
    },
    orderBy: { updatedAt: "desc" },
  });
  if (accounts.length === 0) return null;
  const template = [...accounts].sort((a, b) => {
    const completeness = (row: typeof a) =>
      Number(row.billingDay != null) +
      Number(row.repaymentDay != null || row.repaymentOffsetDays != null) +
      Number(row.creditLimit != null);
    return completeness(b) - completeness(a) || b.updatedAt.getTime() - a.updatedAt.getTime();
  })[0];
  return {
    billingDay: template.billingDay,
    repaymentDay: template.repaymentDay,
    repaymentOffsetDays: template.repaymentOffsetDays,
    creditLimit: template.creditLimit?.toString() ?? null,
    creditBillMode: template.creditBillMode,
    billingDayTxPeriod: template.billingDayTxPeriod,
  };
}

export async function syncCreditCardInstitutionSettings(
  writer: AccountWriter,
  input: {
    householdId: string;
    /** 本次要同步的账户：账单组（合并账单/含附属卡）或单卡。绝不扩大到同机构其他独立卡。 */
    accountIds: readonly string[];
    billingDay?: number | null;
    repaymentDay: number | null;
    repaymentOffsetDays?: number | null;
    creditBillMode: CreditBillMode;
    cardRole?: string | null;
    billingDayTxPeriod?: CreditBillingDayTxPeriod;
  },
) {
  // 附属卡不属于账单属性同步的范围：每张附属卡各挂自己的主卡。
  // 从附属卡出发同步会把同机构所有卡一起改成 supplementary；把 mode 同步给
  // 附属卡又会把它的主卡指向冲掉。两种方向都必须挡住。
  if (input.cardRole === "supplementary" || input.creditBillMode === CREDIT_BILL_MODE_SUPPLEMENTARY) return;
  const accountIds = Array.from(new Set(input.accountIds.filter(Boolean)));
  if (accountIds.length === 0) return;
  const data: Prisma.AccountUpdateManyMutationInput = {
    repaymentDay: input.repaymentDay,
    creditBillMode: input.creditBillMode,
    ...(Object.prototype.hasOwnProperty.call(input, "billingDay")
      ? { billingDay: input.billingDay ?? null }
      : {}),
    ...(Object.prototype.hasOwnProperty.call(input, "repaymentOffsetDays")
      ? { repaymentOffsetDays: input.repaymentOffsetDays ?? null }
      : {}),
    ...(input.billingDayTxPeriod ? { billingDayTxPeriod: input.billingDayTxPeriod } : {}),
  };
  // 同步范围与账单分组一致：同机构+同所有人的不同信用卡可以是各自独立的账单周期，
  // 保存一张卡只影响它所属的账单组（独立账单就是它自己），不能波及其他独立卡。
  await writer.account.updateMany({
    where: {
      householdId: input.householdId,
      id: { in: accountIds },
      kind: AccountKind.bank_credit,
      // 附属卡不被主卡的规则变更波及（否则会把 mode 改回 consolidated）。
      cardRole: { not: "supplementary" },
      creditBillMode: { not: CREDIT_BILL_MODE_SUPPLEMENTARY },
    },
    data,
  });
}

/**
 * 合并账单的分组键：同 household + 同机构 + **同所有人**。
 *
 * 「所有人」就是 `Account.groupId`（`AccountGroup`，比如「付斌」「墨斗鱼」「amanda」）。
 * 不同家庭成员在同一家银行各出各的账单，所以组键必须带 groupId —— 只按
 * household + 机构分组会把两个人的卡并成一份账单（2026-11-16 用户再次强调）。
 * 这里不引入 `userId`：本账簿里所有人一律由 groupId 表达，两套口径并存只会
 * 在 groupId 相同、userId 不同时又分叉。
 *
 * `institutionId` / `groupId` 任一缺失时返回 null，调用方必须退化成「单卡」，
 * 绝不允许退化成「同机构全量合并」。
 */
export function creditBillGroupKey(account: {
  householdId: string;
  institutionId?: string | null;
  groupId?: string | null;
}): string | null {
  if (!account.institutionId || !account.groupId) return null;
  return `${account.householdId}|${account.institutionId}|${account.groupId}`;
}

export type CreditBillAccountInput = {
  id: string;
  householdId: string;
  institutionId: string | null;
  kind: AccountKind;
  creditBillMode: CreditBillMode;
  /** 卡别=附属卡必然并入主卡账单；billMode=supplementary 仅作历史数据兼容。 */
  cardRole?: string | null;
  groupId?: string | null;
  primaryCardId?: string | null;
};

/** 附属卡判定：卡别优先，兼容尚未回填卡别的历史账单模式=附属卡数据。 */
function isSupplementaryBillAccount(account: Pick<CreditBillAccountInput, "cardRole" | "creditBillMode">) {
  return account.cardRole === "supplementary" || account.creditBillMode === CREDIT_BILL_MODE_SUPPLEMENTARY;
}

/** Build indexes once when several bill groups share the same account snapshot. */
export function createCreditBillAccountResolver(accounts: readonly CreditBillAccountInput[]) {
  const byId = new Map(accounts.map((row) => [row.id, row]));
  const consolidatedByGroup = new Map<string, CreditBillAccountInput[]>();
  const supplementaryByPrimary = new Map<string, CreditBillAccountInput[]>();

  for (const row of accounts) {
    if (row.kind !== AccountKind.bank_credit) continue;

    if (row.creditBillMode === CREDIT_BILL_MODE_CONSOLIDATED) {
      const groupKey = creditBillGroupKey(row);
      if (groupKey) {
        const peers = consolidatedByGroup.get(groupKey) ?? [];
        peers.push(row);
        consolidatedByGroup.set(groupKey, peers);
      }
    }
    if (isSupplementaryBillAccount(row) && row.primaryCardId) {
      const supplements = supplementaryByPrimary.get(row.primaryCardId) ?? [];
      supplements.push(row);
      supplementaryByPrimary.set(row.primaryCardId, supplements);
    }
  }

  for (const peers of consolidatedByGroup.values()) {
    peers.sort((a, b) => a.id.localeCompare(b.id));
  }
  for (const supplements of supplementaryByPrimary.values()) {
    supplements.sort((a, b) => a.id.localeCompare(b.id));
  }

  return (account: CreditBillAccountInput): string[] => {
    if (!account || account.kind !== AccountKind.bank_credit) return [account.id];
    const effectiveAccount = byId.get(account.id) ?? account;
    let billOwner = effectiveAccount;

    if (isSupplementaryBillAccount(effectiveAccount)) {
      if (!effectiveAccount.primaryCardId || effectiveAccount.primaryCardId === effectiveAccount.id) {
        return [effectiveAccount.id];
      }
      const primary = byId.get(effectiveAccount.primaryCardId);
      if (
        !primary ||
        primary.householdId !== effectiveAccount.householdId ||
        primary.kind !== AccountKind.bank_credit ||
        isSupplementaryBillAccount(primary)
      ) {
        return [effectiveAccount.id];
      }
      billOwner = primary;
    }

    let baseAccounts = [billOwner];
    if (
      billOwner.creditBillMode === CREDIT_BILL_MODE_CONSOLIDATED &&
      billOwner.institutionId &&
      billOwner.groupId
    ) {
      const peers = consolidatedByGroup.get(creditBillGroupKey(billOwner) ?? "");
      if (peers?.length) baseAccounts = peers;
    }

    const baseIds = baseAccounts.map((row) => row.id);
    const baseIdSet = new Set(baseIds);
    const supplementIds = new Set<string>();
    for (const baseId of baseIds) {
      for (const row of supplementaryByPrimary.get(baseId) ?? []) {
        if (row.householdId === effectiveAccount.householdId && !baseIdSet.has(row.id)) {
          supplementIds.add(row.id);
        }
      }
    }

    return [...baseIds, ...Array.from(supplementIds).sort((a, b) => a.localeCompare(b))];
  };
}

/**
 * 一份账单涉及的**全部**账户 id，[0] 恒为账单存储账户（主卡）。
 *
 * - 独立账单：只有自己；
 * - 合并账单：同机构 + 同所有人的卡；
 * - 附属卡（2026-11-22 裁定）：卡别=附属卡时无条件并入指定主卡账单，没有例外，
 *   账单模式对附属卡不再可选。主卡独立账单时 = 主卡 + 挂它的附属卡；主卡合并账单时
 *   = 整个合并组 + 挂组内任意卡的附属卡。
 *
 * 主卡 id 缺失 / 跨 household / 非信用卡 / 又是附属卡时，附属卡退化成单卡，
 * 绝不退化成「同机构全量合并」。
 */
export async function getCreditBillAccountIds(
  writer: AccountWriter,
  account: CreditBillAccountInput,
): Promise<string[]> {
  if (!account || account.kind !== AccountKind.bank_credit) return [account.id];

  const accounts = await writer.account.findMany({
    where: { householdId: account.householdId, kind: AccountKind.bank_credit },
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
  return createCreditBillAccountResolver(accounts)(account);
}
