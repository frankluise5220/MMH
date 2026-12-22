/**
 * 「对一条记录的变动」公共规则：创建（POST）、编辑（PUT）、批量编辑（batch-update）
 * 共用同一套账单月计算、转账账户校验与专用字段清理，避免三个入口各写一份后口径漂移。
 */
import {
  isLoanOrSettlementAccountKind,
  isSpecialCashTargetAccount,
  supportsMultiCurrencyHierarchy,
} from "@/lib/account-kind-utils";
import { normalizeCurrency, resolveSameCurrencyTransfer } from "@/lib/currency";
import {
  inferTransferLiabilityMode,
  liabilitySourceForMode,
  ORDINARY_TRANSFER_SOURCE,
  type LiabilityActivityMode,
} from "@/lib/liability";
import { statementMonthForTransfer } from "@/lib/transaction-semantics";
import { resolvePlainStatementMonth, type PlainEntryAccount } from "@/lib/server/ledger-entry-create";

export type EntryAccountFact = PlainEntryAccount & {
  kind: string;
  currency?: string | null;
  liabilityDirection?: string | null;
  isSettlementAccount?: boolean | null;
  isAggregate?: boolean | null;
  allowForeignCurrency?: boolean | null;
  parentId?: string | null;
};

/**
 * 转账落库的「转出币种」（= TxRecord.currency，amount 按转出币种）。
 * 普通转账必须同币种；转入已开启多币种的资金账户（allowForeignCurrency 未关闭）允许跨币种，
 * 到达侧的币种与金额由目标子户 + fundArrivalAmount 承载。
 */
export function resolveTransferEntryCurrency(
  fromAcc: { currency?: string | null; name?: string | null },
  toAcc: { currency?: string | null; name?: string | null; kind?: string | null; allowForeignCurrency?: boolean | null },
) {
  const fromCurrency = normalizeCurrency(fromAcc.currency);
  const toCurrency = normalizeCurrency(toAcc.currency);
  if (fromCurrency === toCurrency) return fromCurrency;
  if (supportsMultiCurrencyHierarchy(toAcc.kind) && toAcc.allowForeignCurrency !== false) return fromCurrency;
  return resolveSameCurrencyTransfer(fromAcc, toAcc);
}

/** 收支/转账记录的账单月：信用卡与贷款按生效日期归档，其余为空。 */
export function plainEntryStatementMonth(
  account: EntryAccountFact | null | undefined,
  type: string,
  date: Date,
  postedAt: Date | null | undefined,
) {
  return resolvePlainStatementMonth(account, type, date, postedAt ?? null);
}

export function transferEntryStatementMonth(
  date: Date,
  fromAccount: { kind?: string | null; billingDay?: number | null; billingDayTxPeriod?: string | null } | null | undefined,
  toAccount: { kind?: string | null; billingDay?: number | null; billingDayTxPeriod?: string | null } | null | undefined,
) {
  return statementMonthForTransfer(date, fromAccount, toAccount);
}

type DecimalLike = number | string | { toString(): string };

export type TransferExistingFact = {
  accountId?: string | null;
  toAccountId?: string | null;
  source?: string | null;
  note?: string | null;
  principalAmount?: DecimalLike | null;
  interestAmount?: DecimalLike | null;
  feeAmount?: DecimalLike | null;
  realizedProfit?: DecimalLike | null;
};

export type TransferValidationResult =
  | {
      ok: true;
      liabilityMode: LiabilityActivityMode | null;
      transferCurrency: string;
      canPreserveUnchangedSource: boolean;
    }
  | { ok: false; error: string };

/**
 * 转账两端账户的统一校验（创建 / 编辑 / 批量改挂共用）。
 * 账户未变时保留既有来源与特殊账户豁免（与单条编辑一致）。
 */
export function validateTransferAccounts(params: {
  fromAcc: EntryAccountFact;
  toAcc: EntryAccountFact;
  entryKind?: "liability" | "transfer" | null;
  existing?: TransferExistingFact | null;
  transferAccountsUnchanged?: boolean;
  /** 转账主入口（详情 API / 弹窗）放行「转入多币种资金账户」的跨币种转账；批量改挂不传。 */
  allowCrossCurrencyToMultiCurrency?: boolean;
  /** @deprecated 使用 allowCrossCurrencyToMultiCurrency；保留别名兼容旧调用。 */
  allowCrossCurrencyToCreditCard?: boolean;
}): TransferValidationResult {
  const { fromAcc, toAcc } = params;
  const existing = params.existing ?? null;
  const fromIsLiability = isLoanOrSettlementAccountKind(fromAcc.kind);
  const toIsLiability = isLoanOrSettlementAccountKind(toAcc.kind);
  const liabilitySideCount = Number(fromIsLiability) + Number(toIsLiability);
  if (liabilitySideCount === 2) {
    return { ok: false, error: "往来款账户之间不能保存为普通转账" };
  }
  if (params.entryKind === "liability" && liabilitySideCount !== 1) {
    return { ok: false, error: "往来款账户之间不能保存为普通转账" };
  }
  const liabilityMode = inferTransferLiabilityMode({
    fromAccount: fromAcc,
    toAccount: toAcc,
    entryKind: params.entryKind ?? null,
    source: existing?.source ?? null,
    note: existing?.note ?? null,
  });
  const transferAccountsUnchanged = params.transferAccountsUnchanged
    ?? (!!existing && existing.accountId === fromAcc.id && existing.toAccountId === toAcc.id);
  const canPreserveUnchangedSource =
    transferAccountsUnchanged &&
    !params.entryKind &&
    !liabilityMode &&
    !!existing?.source &&
    existing.source !== "manual" &&
    !existing.source.startsWith("liability_");
  const specialCounterparty =
    liabilitySideCount === 1
      ? isSpecialCashTargetAccount(fromIsLiability ? toAcc : fromAcc)
      : isSpecialCashTargetAccount(fromAcc) || isSpecialCashTargetAccount(toAcc);
  if (specialCounterparty && !canPreserveUnchangedSource) {
    return { ok: false, error: "基金、存款、贷款和往来款账户不能保存为普通转账，请使用对应的专用记账窗口" };
  }
  const interestAbs = Math.abs(Number(existing?.interestAmount ?? 0));
  const feeAbs = Math.abs(Number(existing?.feeAmount ?? 0));
  const profitAbs = Math.abs(Number(existing?.realizedProfit ?? 0));
  const entryHadLiabilitySemantics = existing != null && (
    String(existing.source ?? "").startsWith("liability_") ||
    (liabilitySideCount === 1 &&
      (existing.principalAmount != null || interestAbs > 0.005 || feeAbs > 0.005))
  );
  if (!liabilityMode && entryHadLiabilitySemantics && (interestAbs > 0.005 || feeAbs > 0.005 || profitAbs > 0.005)) {
    return { ok: false, error: "有利息或手续费的借入借出记录不能直接改为普通转账" };
  }
  let transferCurrency: string;
  try {
    const allowCrossCurrency =
      params.allowCrossCurrencyToMultiCurrency ?? params.allowCrossCurrencyToCreditCard ?? false;
    transferCurrency = allowCrossCurrency
      ? resolveTransferEntryCurrency(fromAcc, toAcc)
      : resolveSameCurrencyTransfer(fromAcc, toAcc);
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "跨币种转账请使用对应的换汇流程" };
  }
  return { ok: true, liabilityMode, transferCurrency, canPreserveUnchangedSource };
}

/** 转账落库来源：往来模式按模式；普通转账保留未改账户的非 manual 来源，否则用显式普通转账来源。 */
export function transferSourceFor(params: {
  liabilityMode: LiabilityActivityMode | null;
  canPreserveUnchangedSource: boolean;
  existingSource?: string | null;
}) {
  if (params.liabilityMode) return liabilitySourceForMode(params.liabilityMode);
  if (params.canPreserveUnchangedSource && params.existingSource) return params.existingSource;
  return ORDINARY_TRANSFER_SOURCE;
}

/**
 * 一条记录不再持有投资/基金/存款/金属/保险/往来专用字段时清空的列。
 * 转账分支需要自己写 toAccountId/toAccountName，所以不包含这两个。
 */
export function plainEntryClearedFields() {
  return {
    fundCode: null,
    fundName: null,
    fundProductType: null,
    fundSubtype: null,
    fundUnits: null,
    fundNav: null,
    fundFee: null,
    fundConfirmDate: null,
    fundArrivalDate: null,
    fundArrivalAmount: null,
    fundSourceEntryId: null,
    wealthProductId: null,
    depositAnnualRate: null,
    depositInterest: null,
    metalTypeId: null,
    metalTypeName: null,
    metalUnitId: null,
    metalUnitName: null,
    metalQuantity: null,
    metalUnitPrice: null,
    metalFee: null,
    insuranceProductId: null,
    insuranceAction: null,
    insuranceProductName: null,
    principalAmount: null,
    interestAmount: null,
    feeAmount: null,
    realizedProfit: null,
  };
}
