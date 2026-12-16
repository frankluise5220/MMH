export type AccountSide = "account" | "toAccount";

export type BatchToAccountPlanInput = {
  existing: {
    accountId: string | null;
    toAccountId: string | null;
    type: string;
    amount: number | string | null;
  };
  counterpartyId: string;
  requestedType?: string | null;
  /**
   * 客户端传来的「页面账户列显示的是哪一侧」（取自 DetailViewClient 的 accountColumnTarget）。
   * 全部交易等视图里两侧都在 contextAccountIdSet 中，不能再靠 context 判断。
   */
  explicitViewSide?: string | null;
  contextAccountIds: ReadonlySet<string>;
  hasAccountUpdate?: boolean;
};

export type BatchToAccountPlan =
  | {
      ok: false;
      code: "SAME_ACCOUNT_NOT_ALLOWED" | "TRANSFER_NEEDS_CURRENT_ACCOUNT";
      error: string;
    }
  | {
      ok: true;
      /** 改动前「账户」列对应的原始账户侧 */
      ownSide: AccountSide;
      /** 改动前另一侧（改动前的对手账户侧） */
      previousCounterpartySide: AccountSide;
      /** 当前本方账户 id（可能为 null，仅非转账例外） */
      ownAccountId: string | null;
      /** 写入后本方账户应落的一侧 */
      ownFinalSide: AccountSide;
      /** 写入后所选对手账户应落的一侧（与 ownFinalSide 相反） */
      counterpartySide: AccountSide;
      nextType: string;
      /** 转账写负债绝对值 -abs；不成转账时为 null（保持原金额） */
      amount: number | null;
      /** 由 income/expense 自动转成 transfer */
      convertedFromIncomeExpense: boolean;
    };

/**
 * 批量改「对手账户」时，按每行界面显示的账户侧决定写哪一端。
 *
 * 用户口径（2026-12-16）：界面上「账户」列显示哪一侧，哪一侧就是用户的本方账户；
 * 对手账户是另一侧。所以不能按 accountId / toAccountId 的字段位置猜，也不能只看
 * contextAccountIds（全部交易记录等视图两侧都在上下文里）。客户端会带上每行
 * `viewAccountSide`，服务端按它定位。
 *
 * 两个额外约定：
 * - 原本没有对手账户的收支行（income/expense 且 toAccountId 为空），指定对手账户
 *   后就是「资金从所选账户流出/流入本方账户」的转账：改成 type=transfer，金额按
 *   转账统一存负数；资金进入本方账户时（income）本方落到 toAccountId。
 * - 已经是转账的行保持本方账户原来承担的收款/付款角色，换对手账户只是换掉另一侧；
 *   历史正数转账（accountId 为收款侧）会在此收敛成标准负数转账。
 */
export function planBatchToAccountUpdate(input: BatchToAccountPlanInput): BatchToAccountPlan {
  const existingAccountId = String(input.existing.accountId ?? "").trim() || null;
  const existingToAccountId = String(input.existing.toAccountId ?? "").trim() || null;
  const counterpartyId = String(input.counterpartyId ?? "").trim();
  const amountN = Number(input.existing.amount);
  const amountAbs = Number.isFinite(amountN) ? Math.abs(amountN) : 0;
  const existingType = String(input.existing.type ?? "");
  const requestedType = String(input.requestedType ?? "").trim() || null;
  const explicitSide = input.explicitViewSide === "account" || input.explicitViewSide === "toAccount"
    ? input.explicitViewSide
    : null;

  let ownSide: AccountSide;
  if (input.hasAccountUpdate) {
    ownSide = "account";
  } else if (explicitSide) {
    if (explicitSide === "toAccount" && !existingToAccountId && existingAccountId) ownSide = "account";
    else if (explicitSide === "account" && !existingAccountId && existingToAccountId) ownSide = "toAccount";
    else ownSide = explicitSide;
  } else {
    const accountInContext = !!existingAccountId && input.contextAccountIds.has(existingAccountId);
    const toInContext = !!existingToAccountId && input.contextAccountIds.has(existingToAccountId);
    if (accountInContext !== toInContext) {
      ownSide = accountInContext ? "account" : "toAccount";
    } else if (!existingAccountId && existingToAccountId) {
      ownSide = "toAccount";
    } else {
      ownSide = "account";
    }
  }

  const ownAccountId = ownSide === "toAccount" ? existingToAccountId : existingAccountId;
  const previousCounterpartySide: AccountSide = ownSide === "account" ? "toAccount" : "account";
  const counterpartySide = previousCounterpartySide;

  if (ownAccountId && counterpartyId === ownAccountId) {
    return {
      ok: false,
      code: "SAME_ACCOUNT_NOT_ALLOWED",
      error: "对手账户不能和当前账户相同",
    };
  }

  const autoConvertToTransfer = requestedType == null
    && !input.hasAccountUpdate
    && (existingType === "income" || existingType === "expense")
    && !existingToAccountId;
  const nextType = requestedType ?? (autoConvertToTransfer ? "transfer" : existingType);
  const convertedFromIncomeExpense = nextType === "transfer"
    && (existingType === "income" || existingType === "expense");
  const isTransfer = nextType === "transfer";

  if (!isTransfer) {
    return {
      ok: true,
      ownSide,
      previousCounterpartySide,
      ownAccountId,
      ownFinalSide: ownSide,
      counterpartySide,
      nextType,
      amount: null,
      convertedFromIncomeExpense: false,
    };
  }

  if (!ownAccountId) {
    return {
      ok: false,
      code: "TRANSFER_NEEDS_CURRENT_ACCOUNT",
      error: "转账需要保留当前账户",
    };
  }

  // 本方账户在这笔钱里是收款侧还是付款侧。
  // income/expense 看类型与金额符号；转账按现有符号还原收款侧（标准负数时 toAccount 收款，
  // 历史正数时 accountId 收款）。
  let ownIsInflow: boolean;
  if (existingType === "transfer" && !convertedFromIncomeExpense) {
    const inflowSide: AccountSide = amountN > 0 ? "account" : "toAccount";
    ownIsInflow = ownSide === inflowSide;
  } else if (convertedFromIncomeExpense || existingType === "income" || existingType === "expense") {
    ownIsInflow = amountN > 0 || (amountN === 0 && existingType === "income");
  } else {
    ownIsInflow = amountN > 0;
  }

  const ownFinalSide: AccountSide = ownIsInflow ? "toAccount" : "account";
  return {
    ok: true,
    ownSide,
    previousCounterpartySide,
    ownAccountId,
    ownFinalSide,
    counterpartySide: ownFinalSide === "account" ? "toAccount" : "account",
    nextType,
    amount: -amountAbs,
    convertedFromIncomeExpense,
  };
}
