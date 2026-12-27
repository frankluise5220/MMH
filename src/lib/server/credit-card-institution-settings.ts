import { AccountKind, type AccountCardRole, type CreditBillMode, type CreditBillingDayTxPeriod, type Prisma } from "@prisma/client";

import { normalizeCurrency } from "@/lib/currency";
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
  currency?: string | null;
}): string | null {
  if (!account.institutionId || !account.groupId) return null;
  // 多币种信用卡的币种子户各记各的币种账单：合并账单只在同币种内合并。
  return `${account.householdId}|${account.institutionId}|${account.groupId}|${normalizeCurrency(account.currency)}`;
}

/**
 * 设为合并账单时，把同一账单组键（同账簿 + 同机构 + 同所有人 + 同币种）里的其他
 * 信用卡一并改成合并账单。
 *
 * 合并账单组只收 `creditBillMode = consolidated` 的卡：只改当前一张，同机构其他卡
 * 还是独立账单，解析出来仍是「自己一组」，账单看起来并没有合并。用户选「同机构
 * 同所有人合并账单」的语义就是整组合并，所以保存一张卡时一次性收口（2026-12-26 裁定）。
 * 附属卡（无条件并入主卡）与多币种父壳（不存账单）不参与；把当前卡改回独立账单
 * 不会波及组内其他卡。
 */
export async function unifyConsolidatedBillModeForAccount(
  writer: AccountWriter,
  account: CreditBillAccountInput,
): Promise<string[]> {
  if (account.kind !== AccountKind.bank_credit) return [];
  if (isAggregateBillAccount(account)) return [];
  if (isSupplementaryBillAccount(account)) return [];
  if (account.creditBillMode !== CREDIT_BILL_MODE_CONSOLIDATED) return [];
  const groupKey = creditBillGroupKey(account);
  if (!groupKey) return [];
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
      currency: true,
      isAggregate: true,
      parentId: true,
      createdAt: true,
    },
  });
  const peerIds = accounts
    .filter((row) =>
      row.id !== account.id
      && !isAggregateBillAccount(row)
      && !isSupplementaryBillAccount(row)
      && row.creditBillMode !== CREDIT_BILL_MODE_CONSOLIDATED
      && creditBillGroupKey(row) === groupKey)
    .map((row) => row.id);
  if (peerIds.length === 0) return [];
  await writer.account.updateMany({
    where: { householdId: account.householdId, id: { in: peerIds } },
    data: { creditBillMode: CREDIT_BILL_MODE_CONSOLIDATED },
  });
  return peerIds;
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
  /** 多币种信用卡：父账户（统计单元）不存账单，币种子户是各币种的账单主账户。 */
  currency?: string | null;
  isAggregate?: boolean | null;
  parentId?: string | null;
  createdAt?: Date | string | null;
};

/** 附属卡判定：卡别优先，兼容尚未回填卡别的历史账单模式=附属卡数据。 */
export function isSupplementaryBillAccount(account: Pick<CreditBillAccountInput, "cardRole" | "creditBillMode">) {
  return account.cardRole === "supplementary" || account.creditBillMode === CREDIT_BILL_MODE_SUPPLEMENTARY;
}

export function isAggregateBillAccount(account: Pick<CreditBillAccountInput, "isAggregate">) {
  return account.isAggregate === true;
}

function billAccountCreatedAtMs(account: Pick<CreditBillAccountInput, "createdAt">) {
  if (!account.createdAt) return Number.MAX_SAFE_INTEGER;
  const value = account.createdAt instanceof Date ? account.createdAt.getTime() : new Date(account.createdAt).getTime();
  return Number.isFinite(value) ? value : Number.MAX_SAFE_INTEGER;
}

/** Build indexes once when several bill groups share the same account snapshot. */
export function createCreditBillAccountResolver(accounts: readonly CreditBillAccountInput[]) {
  const byId = new Map(accounts.map((row) => [row.id, row]));
  const consolidatedByGroup = new Map<string, CreditBillAccountInput[]>();
  const childrenByParent = new Map<string, CreditBillAccountInput[]>();
  const supplementaryByPrimary = new Map<string, CreditBillAccountInput[]>();

  for (const row of accounts) {
    if (row.kind !== AccountKind.bank_credit) continue;
    if (!isAggregateBillAccount(row) && row.parentId) {
      const parent = byId.get(row.parentId);
      if (parent && parent.kind === AccountKind.bank_credit && isAggregateBillAccount(parent)) {
        const children = childrenByParent.get(parent.id) ?? [];
        children.push(row);
        childrenByParent.set(parent.id, children);
      }
    }
  }
  for (const children of childrenByParent.values()) {
    children.sort((a, b) => billAccountCreatedAtMs(a) - billAccountCreatedAtMs(b) || a.id.localeCompare(b.id));
  }

  /** 多币种卡的「默认币种子户」= 最初那张原卡（升级时保留 id，创建时间早于父行）。 */
  const defaultChildOf = (parent: CreditBillAccountInput): CreditBillAccountInput | null =>
    childrenByParent.get(parent.id)?.[0] ?? null;

  /** 在父卡名下找同币种的子户；找不到时退回默认子户。 */
  const currencyLedgerOf = (
    parent: CreditBillAccountInput,
    currency: string,
  ): CreditBillAccountInput | null => {
    const children = childrenByParent.get(parent.id) ?? [];
    return (
      children.find((child) => normalizeCurrency(child.currency) === currency) ??
      defaultChildOf(parent)
    );
  };

  /**
   * 附属卡要并入哪一张「主卡币种账单」：
   * - 主卡是普通卡：就是它自己；
   * - 主卡是多币种卡（父户或已是子户）：找同一父户下同币种的子户，避免 USD 附属卡
   *   挂到 CNY 账单上。
   */
  const resolveSupplementaryOwner = (supplementary: CreditBillAccountInput): CreditBillAccountInput | null => {
    if (!supplementary.primaryCardId || supplementary.primaryCardId === supplementary.id) return null;
    const primary = byId.get(supplementary.primaryCardId);
    if (
      !primary ||
      primary.householdId !== supplementary.householdId ||
      primary.kind !== AccountKind.bank_credit ||
      isSupplementaryBillAccount(primary)
    ) {
      return null;
    }
    const currency = normalizeCurrency(supplementary.currency);
    if (isAggregateBillAccount(primary)) {
      return currencyLedgerOf(primary, currency);
    }
    if (primary.parentId) {
      const parent = byId.get(primary.parentId);
      if (parent && parent.kind === AccountKind.bank_credit && isAggregateBillAccount(parent)) {
        return currencyLedgerOf(parent, currency) ?? primary;
      }
    }
    return primary;
  };

  for (const row of accounts) {
    if (row.kind !== AccountKind.bank_credit) continue;
    if (!isAggregateBillAccount(row) && row.creditBillMode === CREDIT_BILL_MODE_CONSOLIDATED) {
      const groupKey = creditBillGroupKey(row);
      if (groupKey) {
        const peers = consolidatedByGroup.get(groupKey) ?? [];
        peers.push(row);
        consolidatedByGroup.set(groupKey, peers);
      }
    }
    if (!isAggregateBillAccount(row) && isSupplementaryBillAccount(row)) {
      const owner = resolveSupplementaryOwner(row);
      if (owner) {
        const supplements = supplementaryByPrimary.get(owner.id) ?? [];
        supplements.push(row);
        supplementaryByPrimary.set(owner.id, supplements);
      }
    }
  }

  for (const peers of consolidatedByGroup.values()) {
    peers.sort((a, b) => a.id.localeCompare(b.id));
  }
  for (const supplements of supplementaryByPrimary.values()) {
    supplements.sort((a, b) => a.id.localeCompare(b.id));
  }

  const groupForLedger = (ledger: CreditBillAccountInput, householdId: string): string[] => {
    let baseAccounts = [ledger];
    if (
      ledger.creditBillMode === CREDIT_BILL_MODE_CONSOLIDATED &&
      ledger.institutionId &&
      ledger.groupId
    ) {
      const peers = consolidatedByGroup.get(creditBillGroupKey(ledger) ?? "");
      if (peers?.length) baseAccounts = peers;
    }

    const baseIds = baseAccounts.map((row) => row.id);
    const baseIdSet = new Set(baseIds);
    const supplementIds = new Set<string>();
    for (const baseId of baseIds) {
      for (const row of supplementaryByPrimary.get(baseId) ?? []) {
        if (row.householdId === householdId && !baseIdSet.has(row.id)) {
          supplementIds.add(row.id);
        }
      }
    }
    return [...baseIds, ...Array.from(supplementIds).sort((a, b) => a.localeCompare(b))];
  };

  return (account: CreditBillAccountInput): string[] => {
    if (!account || account.kind !== AccountKind.bank_credit) return [account.id];
    const effectiveAccount = byId.get(account.id) ?? account;

    // 父卡（聚合账户）自己不存账单：解析到默认币种子户的账单，旧链接/概览点父卡
    // 仍能打开账单页。
    if (isAggregateBillAccount(effectiveAccount)) {
      const defaultChild = defaultChildOf(effectiveAccount);
      if (!defaultChild) return [effectiveAccount.id];
      return groupForLedger(defaultChild, effectiveAccount.householdId);
    }

    if (isSupplementaryBillAccount(effectiveAccount)) {
      const owner = resolveSupplementaryOwner(effectiveAccount);
      if (!owner) return [effectiveAccount.id];
      return groupForLedger(owner, effectiveAccount.householdId);
    }

    return groupForLedger(effectiveAccount, effectiveAccount.householdId);
  };
}

/**
 * 一份账单涉及的**全部**账户 id，[0] 恒为账单存储账户（主卡）。
 *
 * - 独立账单：只有自己；
 * - 合并账单：同机构 + 同所有人 + **同币种**的卡；
 * - 附属卡（2026-11-22 裁定）：卡别=附属卡时无条件并入指定主卡账单，没有例外，
 *   账单模式对附属卡不再可选。主卡独立账单时 = 主卡 + 挂它的附属卡；主卡合并账单时
 *   = 整个合并组 + 挂组内任意卡的附属卡。
 * - 多币种信用卡（2026-12-21）：父卡（isAggregate）是统计单元、不存账单，传入父卡时
 *   解析到默认币种子户的账单；币种子户各自作为独立账单主账户，合并账单只在同币种
 *   子户之间合并。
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
      currency: true,
      isAggregate: true,
      parentId: true,
      createdAt: true,
    },
  });
  return createCreditBillAccountResolver(accounts)(account);
}

/**
 * 多币种信用卡的「卡族」账户 id：父壳（聚合账户）+ 全部币种子户。
 *
 * 账单组（`getCreditBillAccountIds`）只覆盖账单币种那一册（默认币种子户 + 同币种
 * 合并/附属卡），但父壳账单视图还要把**其它币种子户**的流水收进来——外币消费/
 * 跨币种还款的行两侧都不落在默认账本里，只按账单组读通道会整行丢失（外币结转
 * 链看不到还款、明细也看不到）。
 *
 * 只在「视图 = 父壳或默认币种子户」时返回卡族：默认子户的账单本来就承载整卡视图
 * （外币块挂它上面）；其它币种子户的视图是独立账本，不能混入别的币种流水。
 */
export async function getCreditBillFamilyAccountIds(
  writer: AccountWriter,
  account: Pick<CreditBillAccountInput, "id" | "kind"> & { householdId?: string },
): Promise<string[]> {
  if (!account || account.kind !== AccountKind.bank_credit) return [];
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
      isAggregate: true,
      parentId: true,
      currency: true,
      createdAt: true,
    },
  });
  const byId = new Map(accounts.map((row) => [row.id, row]));
  const current = byId.get(account.id);
  if (!current) return [];
  // 从传入账户找到所属父壳：它自己是父壳，或它的 parentId 指向父壳。
  const parentOf = (row: CreditBillAccountInput): CreditBillAccountInput | null => {
    if (row.isAggregate === true) return row;
    return row.parentId ? byId.get(row.parentId) ?? null : null;
  };
  const childrenOf = (parentId: string) =>
    accounts
      .filter((row) => row.parentId === parentId)
      .sort((a, b) => billAccountCreatedAtMs(a) - billAccountCreatedAtMs(b) || a.id.localeCompare(b.id));

  // 非默认子户（后来新建的币种子户）的账单视图不扩展：它只看自己币种的账本。
  // 普通单币种卡（没有父壳）同样属于合并账单组：组内多币种卡的币种子户流水
  // （跨币种还款）也要并入同一份合并账单，否则从 6718/7900 这类普通卡打开的
  // 合并账单会漏掉美元还款（2026-12-22 用户报障）。
  const ownParent = parentOf(current);
  if (!current.isAggregate && ownParent && ownParent.isAggregate === true) {
    const ownChildren = childrenOf(ownParent.id);
    if (ownChildren.length > 1 && ownChildren[0]?.id !== current.id) return [];
  }

  // 合并账单组里每张卡都可能是多币种卡（如华夏的万事达金 + 优享白金卡，各带 CNY/USD
  // 子户）：卡族必须按整组展开，否则转入「另一张卡的币种子户」的跨币种还款行
  // 两侧都不在账单通道里，账单汇总与明细都会整行消失。
  const billGroupIds = createCreditBillAccountResolver(accounts)(current);
  const familyIds = new Set<string>();
  for (const billAccountId of billGroupIds) {
    const row = byId.get(billAccountId);
    if (!row) continue;
    const parent = parentOf(row);
    if (!parent || parent.isAggregate !== true) continue;
    const children = childrenOf(parent.id);
    if (children.length <= 1) continue;
    familyIds.add(parent.id);
    for (const child of children) familyIds.add(child.id);
  }
  return Array.from(familyIds);
}
