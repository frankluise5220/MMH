/**
 * 批量改「金额」按 ADT 表格展示口径落库（2026-12-19 用户口径）。
 *
 * 表格的金额列是「展示账户」视角的带符号金额（`DetailViewClient.detailFlowAmountOf`）：
 * 展示账户可能是 `accountId`，也可能是 `toAccountId`；展示为正（流入）时存储金额
 * 不一定是正数（标准转账存的是负数，从收款侧看才是流入）。所以批量改金额不能拿
 * 存储符号当字面方向，必须：
 *   - 正数 = 保持表格里当前的方向（流入仍流入、流出仍流出），只改大小；
 *   - 负数 = 把方向反过来（原来流入的变成流出、原来流出的变成流入）；
 *   - 落库时按展示侧把方向换算成 `accountId` / `toAccountId` 与存储金额符号，
 *     需要换向时交换两端账户（标准转账：accountId=付款方、toAccountId=收款方、金额为负）。
 */

export type BatchAmountViewSide = "account" | "toAccount";

export type BatchAmountDisplayInput = {
  existing: {
    accountId: string | null;
    toAccountId: string | null;
    type: string;
    amount: number | string | null;
  };
  /** 同一请求里可能同时改了类型，方向以改后的类型为准。 */
  finalType: string;
  /** 界面「账户」列显示的是哪一侧（取自 ADT 的 accountColumnTarget）。 */
  viewSide: BatchAmountViewSide;
  /** 界面显示的带符号金额；缺省时按展示侧推导。 */
  displayAmount?: number | null;
  /** 纯数字输入（含前导负号）；null 表示相对算式（保持当前方向）。 */
  signedLiteral: number | null;
  /** 解析后的目标绝对值。 */
  absNew: number;
};

export type BatchAmountDisplayPlan = {
  /** 非往来款行直接写入的存储金额（往来款行由调用方按 source 方向另行计算）。 */
  amount: number;
  /** 需要交换 accountId / toAccountId（展示账户保持原来的那一侧账户）。 */
  swapSides: boolean;
  /** 目标展示方向：+1 流入展示账户、-1 流出展示账户、0。 */
  desiredDisplaySign: number;
  /** 当前展示方向。 */
  currentDisplaySign: number;
};

export function normalizeBatchViewSide(
  side: string | null | undefined,
  accountId: string | null | undefined,
  toAccountId: string | null | undefined,
): BatchAmountViewSide {
  if (side === "toAccount" && !toAccountId && accountId) return "account";
  if (side === "account" && !accountId && toAccountId) return "toAccount";
  return side === "toAccount" ? "toAccount" : "account";
}

export function planBatchDisplayAmount(input: BatchAmountDisplayInput): BatchAmountDisplayPlan {
  const existingAccountId = input.existing.accountId ?? null;
  const existingToAccountId = input.existing.toAccountId ?? null;
  const oldN = Number(input.existing.amount);
  const viewSide = normalizeBatchViewSide(input.viewSide, existingAccountId, existingToAccountId);
  const hasViewAmount = typeof input.displayAmount === "number" && Number.isFinite(input.displayAmount);
  const displayOld = hasViewAmount
    ? input.displayAmount!
    : (viewSide === "toAccount" ? Math.abs(oldN) : oldN);
  const fallbackSign = viewSide === "toAccount"
    ? 1
    : input.finalType === "expense"
      ? -1
      : input.finalType === "income"
        ? 1
        : input.finalType === "transfer"
          ? (oldN < 0 ? -1 : 1)
          : (oldN < 0 ? -1 : 1);
  const currentDisplaySign = displayOld > 0 ? 1 : displayOld < 0 ? -1 : fallbackSign;
  const desiredDisplaySign = input.signedLiteral != null && input.signedLiteral !== 0
    ? (input.signedLiteral > 0 ? currentDisplaySign : -currentDisplaySign)
    : currentDisplaySign;
  const magnitude = Math.abs(input.absNew);
  const ownId = viewSide === "toAccount" ? existingToAccountId : existingAccountId;
  const otherId = viewSide === "toAccount" ? existingAccountId : existingToAccountId;

  if (desiredDisplaySign === 0) {
    return { amount: 0, swapSides: false, desiredDisplaySign: 0, currentDisplaySign };
  }

  if (input.finalType === "transfer") {
    // 历史正数转账（amount > 0）：按 `planBatchToAccountUpdate` 的约定，accountId 才是收款侧，
    // 与标准负数转账相反。全部收支记录里这类行常常以 toAccountId 作为展示账户（两侧都是
    // 资金账户且 amount >= 0 时 `primaryAccountTarget` 取 toAccountId）并显示 +M。
    //   - 保持方向：必须保留正数与两端，写成 -M 会让展示账户翻到 accountId 且变负；
    //   - 反向：写 -M；展示侧在 toAccountId 时交换两端，让展示账户落到 accountId 一侧显示 -M。
    const legacyPositive = oldN >= 0;
    if (legacyPositive) {
      if (desiredDisplaySign > 0) {
        return { amount: magnitude, swapSides: false, desiredDisplaySign, currentDisplaySign };
      }
      return {
        amount: -magnitude,
        swapSides: viewSide === "toAccount" && !!ownId && !!otherId,
        desiredDisplaySign,
        currentDisplaySign,
      };
    }
    // 标准转账：accountId=付款方、toAccountId=收款方、存储金额为 -M。
    // 展示账户是收款方时表格显示 +M（流入），是付款方时显示 -M（流出）。
    const ownIsReceiver = desiredDisplaySign > 0;
    if (ownId && otherId) {
      const swapSides = viewSide === "toAccount" ? !ownIsReceiver : ownIsReceiver;
      return { amount: -magnitude, swapSides, desiredDisplaySign, currentDisplaySign };
    }
    return { amount: -magnitude, swapSides: false, desiredDisplaySign, currentDisplaySign };
  }

  if (viewSide === "account") {
    // 展示账户在 accountId：展示金额就是存储金额，符号直接等于展示方向。
    return {
      amount: desiredDisplaySign > 0 ? magnitude : -magnitude,
      swapSides: false,
      desiredDisplaySign,
      currentDisplaySign,
    };
  }

  // 展示账户在 toAccountId：该侧展示金额恒为 +|amount|。
  if (desiredDisplaySign > 0) {
    // 保持流入展示账户，不换边；存储符号按类型约定（支出为负、收入为正），其余保持原符号。
    const storedNegative = input.finalType === "expense"
      ? true
      : input.finalType === "income"
        ? false
        : oldN < 0;
    return {
      amount: storedNegative ? -magnitude : magnitude,
      swapSides: false,
      desiredDisplaySign,
      currentDisplaySign,
    };
  }
  // 要让展示账户表现为流出，把它换到 accountId（付款方）。
  if (ownId && otherId) {
    return { amount: -magnitude, swapSides: true, desiredDisplaySign, currentDisplaySign };
  }
  return { amount: -magnitude, swapSides: false, desiredDisplaySign, currentDisplaySign };
}
