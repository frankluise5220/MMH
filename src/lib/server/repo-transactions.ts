import { FundSubtype } from "@prisma/client";

import { prisma } from "@/lib/db/prisma";
import { formatDateUtc, parseDateInputToUtc, toNumber } from "@/lib/date-utils";
import {
  estimateRepoInterest,
  estimateRepoMaturityDateKey,
  repoFeeFromRatePercent,
  repoFeeRatePercent,
  repoLabelFor,
  repoOccupiedDays,
  repoProductByCode,
  repoProductLabel,
} from "@/lib/repo";
import { createBondEntry, editBondEntry } from "@/lib/server/bond-transactions";
import { getHouseholdPreferences } from "@/lib/server/household-preferences";

/**
 * 逆回购的落账入口。
 *
 * 逆回购在账务上就是一张「到期一次还本付息的存单」，因此整条链路复用债券：
 *   - 借出（lendRepo）= bond_transactions 的 buy 行（本金出账到券商账户）；
 *   - 到期回款（redeemRepo）= redeem 子行（本息回到券商资金账户，利息记已实现收益）。
 * 只多两件事：品种来自常量表（不进债券产品库）、不生成债券付息计划行。
 */

export type RepoLendInput = {
  householdId: string;
  /** 股票（证券）账户。 */
  accountId: string;
  /** 资金腿：券商资金账户。 */
  cashAccountId: string;
  /** 成交日 ymd。 */
  date: string;
  /** 品种代码，如 204001。 */
  code: string;
  /** 借出本金（元）。 */
  amount: number;
  /** 成交年化（%）；留空则到期按实际到账倒推。 */
  annualRate: number | null;
  /** 期限（天），默认取品种期限。 */
  termDays?: number | null;
  /** 到期日 ymd，默认按「T+期限、遇周末顺延」推算。 */
  maturityDate?: string | null;
  /** 手续费，默认按品种费率算。 */
  fee?: number | null;
  note?: string;
  tagIds?: string[];
};

export type RepoRedeemInput = {
  householdId: string;
  /** 借出时的存单 id（bond_transactions.id）。 */
  lotId: string;
  /** 回款日 ymd；到期自动回款用到期日，手动回款默认当天。 */
  arrivalDate: string;
  /** 到账账户，默认沿用借出时的券商资金账户。 */
  cashAccountId?: string | null;
  /** 实际到账本息；留空按「本金 + 预计利息」计算。 */
  arrivalAmount?: number | null;
  /** 实际利息；留空按占款天数重算。 */
  interest?: number | null;
  note?: string;
};

function repoPrincipal(value: unknown): number {
  const amount = Number(value ?? 0);
  return Number.isFinite(amount) && amount > 0 ? Number(amount.toFixed(2)) : 0;
}

/**
 * 品种解析：先查交易所静态清单，再查本账簿的自定义品种（RepoProductCustom）。
 * 自定义品种的费率留空时按交易所期限档兜底（repoFeeRatePercent）。
 */
async function resolveRepoProduct(householdId: string, code: string) {
  const standard = repoProductByCode(code);
  if (standard) return standard;
  const custom = await prisma.repoProductCustom.findUnique({
    where: { householdId_code: { householdId, code } },
  });
  if (!custom) return null;
  const termDays = custom.termDays;
  return {
    code: custom.code,
    name: custom.name,
    market: custom.market === "sz" ? ("sz" as const) : ("sh" as const),
    termDays,
    minAmount: 1000,
    stepAmount: 1000,
    feeRatePercent:
      custom.feeRatePercent == null ? repoFeeRatePercent(termDays) : Number(custom.feeRatePercent),
  };
}

/** 借出：本金从券商资金账户出到「逆回购存单」。 */
export async function lendRepo(input: RepoLendInput): Promise<{
  bondTransactionId: string;
  cashEntryId: string;
  maturityDate: string;
  occupiedDays: number;
  interest: number;
  fee: number;
}> {
  const principal = repoPrincipal(input.amount);
  if (!(principal > 0)) throw new Error("借出金额不正确");
  const tradeDate = parseDateInputToUtc(input.date);
  if (!tradeDate) throw new Error("成交日期不正确");
  const product = await resolveRepoProduct(input.householdId, input.code);
  if (!product) throw new Error("请选择逆回购品种");

  const termDays = Math.round(Number(input.termDays ?? product.termDays)) || product.termDays;
  const maturityKey =
    String(input.maturityDate ?? "").trim() || estimateRepoMaturityDateKey(input.date, termDays);
  const maturityDate = parseDateInputToUtc(maturityKey);
  if (!maturityDate) throw new Error("到期日不正确");
  // 占款口径由账簿设置决定（默认 actual = 自然日，与券商实付一致）。
  const occupiedDaysMode = (await getHouseholdPreferences(input.householdId)).repoOccupiedDaysMode;
  const occupiedDays = repoOccupiedDays(input.date, maturityKey, termDays, occupiedDaysMode);
  if (!(occupiedDays > 0)) throw new Error("到期日必须晚于成交日");

  const annualRate = input.annualRate != null && input.annualRate > 0 ? input.annualRate : null;
  const interest = estimateRepoInterest({ principal, annualRate, occupiedDays });
  // 手续费默认用品种费率（自定义品种可以有自己的费率，不按交易所期限档）。
  const defaultFee =
    principal > 0 ? Math.max(0.01, Number(((principal * product.feeRatePercent) / 100).toFixed(2))) : 0;
  const fee = input.fee != null && input.fee >= 0 ? Number(input.fee.toFixed(2)) : defaultFee;

  const result = await createBondEntry({
    householdId: input.householdId,
    date: tradeDate,
    subtype: FundSubtype.buy,
    amount: principal,
    bondAccountId: input.accountId,
    cashAccountId: input.cashAccountId,
    productId: null,
    // 品种名即商品名：`GC001 · 1天期（占款3天）`（周五做、周一到账）；
    // 占款天数写进名字，明细描述才不会被读成「这笔钱只占 1 天」。
    productName: repoProductLabel(product, occupiedDays),
    annualRate,
    termDays,
    maturityDate,
    // 逆回购是到期一次还本付息，不产生付息计划行。
    payoutFrequency: "maturity",
    firstPayoutDate: null,
    interestCalcBasis: null,
    interest: interest > 0 ? interest : null,
    fee: fee > 0 ? fee : null,
    arrivalDate: maturityDate,
    arrivalAmount: null,
    note: input.note?.trim() ?? "",
    tagIds: input.tagIds,
    instrumentKind: "repo",
  });

  return {
    bondTransactionId: result.bondTransactionId,
    cashEntryId: result.cashEntryId,
    maturityDate: maturityKey,
    occupiedDays,
    interest,
    fee,
  };
}

/**
 * 到期回款：本息回到券商资金账户，利息记该存单的已实现收益。
 * 幂等：同一张存单已有回款行时直接报错，不会重复入账。
 */
export async function redeemRepo(input: RepoRedeemInput): Promise<{
  bondTransactionId: string;
  cashEntryId: string;
  principal: number;
  interest: number;
  arrivalAmount: number;
}> {
  const lot = await prisma.bondTransaction.findFirst({
    where: {
      id: input.lotId,
      householdId: input.householdId,
      instrumentKind: "repo",
      action: FundSubtype.buy,
      deletedAt: null,
    },
  });
  if (!lot) throw new Error("逆回购存单不存在");

  const redeemed = await prisma.bondTransaction.findFirst({
    where: {
      householdId: input.householdId,
      sourceBondTransactionId: lot.id,
      action: FundSubtype.redeem,
      deletedAt: null,
    },
    select: { id: true },
  });
  if (redeemed) throw new Error("该笔逆回购已回款");

  const arrivalKey = String(input.arrivalDate ?? "").trim();
  const arrivalDate = parseDateInputToUtc(arrivalKey);
  if (!arrivalDate) throw new Error("回款日期不正确");

  const principal = repoPrincipal(lot.grossAmount);
  if (!(principal > 0)) throw new Error("存单本金不正确");

  const tradeKey = lot.tradeDate.toISOString().slice(0, 10);
  // 利息按占款天数重算，口径与借出时同一份设置（改设置不会追溯已入账的存单）。
  const occupiedDaysMode = (await getHouseholdPreferences(input.householdId)).repoOccupiedDaysMode;
  const occupiedDays =
    repoOccupiedDays(tradeKey, arrivalKey, lot.termDays, occupiedDaysMode) || (lot.termDays ?? 1);
  const interest =
    input.interest != null && Number.isFinite(input.interest)
      ? Number(Number(input.interest).toFixed(2))
      : estimateRepoInterest({ principal, annualRate: toNumber(lot.annualRate), occupiedDays });
  const arrivalAmount =
    input.arrivalAmount != null && Number.isFinite(input.arrivalAmount) && input.arrivalAmount > 0
      ? Number(Number(input.arrivalAmount).toFixed(2))
      : Number((principal + interest).toFixed(2));

  const result = await createBondEntry({
    householdId: input.householdId,
    date: arrivalDate,
    subtype: FundSubtype.redeem,
    amount: principal,
    bondAccountId: lot.accountId,
    cashAccountId: String(input.cashAccountId ?? lot.cashAccountId ?? "").trim(),
    productId: null,
    productName: lot.productName ?? "",
    sourceLotId: lot.id,
    annualRate: lot.annualRate == null ? null : toNumber(lot.annualRate),
    termDays: lot.termDays ?? null,
    maturityDate: null,
    payoutFrequency: null,
    firstPayoutDate: null,
    interestCalcBasis: null,
    interest: interest > 0 ? interest : null,
    // 手续费在借出时已收，回款不再重复收。
    fee: null,
    arrivalDate,
    arrivalAmount,
    note: input.note?.trim() ?? "",
    instrumentKind: "repo",
  });

  return {
    bondTransactionId: result.bondTransactionId,
    cashEntryId: result.cashEntryId,
    principal,
    interest,
    arrivalAmount,
  };
}

export type RepoAutoRedeemResult = {
  /** 本次真正落账的存单数。 */
  redeemed: number;
  /** 到期但没能自动回款（缺资金账户 / 落账失败）的存单数。 */
  failed: number;
  redeemedLotIds: string[];
};

/**
 * 到期自动回款（逆回购的唯一「到期动作」）。
 *
 * 借出时已经在成交价里定了回购利率与到期日，到期不需要用户再点一次「回款」：
 * 业务日推进到到期日之后，本息自动回到借出时的券商资金账户。
 *
 * - 账务日期用**存单到期日**而不是「今天」：用户隔几天才打开页面，利息与流水日期
 *   仍然落在到期日，不会把一周前该回的钱记到今天。
 * - 幂等：已有 redeem 子行的存单跳过；重复调用不会重复入账。
 * - 单张失败不阻塞其它存单。
 */
export async function autoRedeemDueRepos(params: {
  householdId: string;
  /** 业务日 ymd（家庭时区）。到期日 <= asOf 的存单视为到期。 */
  asOf: string;
  /** 只处理某个证券账户（股票视图按账户刷新时传）。 */
  accountId?: string | null;
}): Promise<RepoAutoRedeemResult> {
  const asOf = parseDateInputToUtc(params.asOf);
  if (!asOf) return { redeemed: 0, failed: 0, redeemedLotIds: [] };

  const lots = await prisma.bondTransaction.findMany({
    where: {
      householdId: params.householdId,
      instrumentKind: "repo",
      action: FundSubtype.buy,
      deletedAt: null,
      maturityDate: { not: null, lte: asOf },
      ...(params.accountId ? { accountId: params.accountId } : {}),
    },
    select: { id: true, maturityDate: true, cashAccountId: true },
    orderBy: [{ maturityDate: "asc" }, { createdAt: "asc" }],
  });
  if (lots.length === 0) return { redeemed: 0, failed: 0, redeemedLotIds: [] };

  const redeemedRows = await prisma.bondTransaction.findMany({
    where: {
      householdId: params.householdId,
      sourceBondTransactionId: { in: lots.map((lot) => lot.id) },
      action: FundSubtype.redeem,
      deletedAt: null,
    },
    select: { sourceBondTransactionId: true },
  });
  const redeemedIds = new Set(
    redeemedRows
      .map((row) => row.sourceBondTransactionId)
      .filter((id): id is string => Boolean(id)),
  );

  const redeemedLotIds: string[] = [];
  let failed = 0;
  for (const lot of lots) {
    if (redeemedIds.has(lot.id)) continue;
    // 没有资金账户的存单无法回款，留给用户手动处理（在列表里会显示为「逾期」）。
    if (!String(lot.cashAccountId ?? "").trim()) {
      failed += 1;
      continue;
    }
    const arrivalKey = formatDateUtc(lot.maturityDate ?? asOf);
    try {
      await redeemRepo({
        householdId: params.householdId,
        lotId: lot.id,
        arrivalDate: arrivalKey,
        note: "到期自动回款",
      });
      redeemedLotIds.push(lot.id);
    } catch {
      failed += 1;
    }
  }

  return { redeemed: redeemedLotIds.length, failed, redeemedLotIds };
}



/**
 * 批量改存单条款（批量编辑的落库实现）：借出金额 / 成交年化 / 成交日 / 到期日 /
 * 手续费（或费率）/ 备注，逐个字段「传了才改」，没传的保持原值。
 *
 * 直接走 `editBondEntry`——单条编辑的同一套逻辑：借出腿金额（本金 + 手续费）、
 * 存单投影、名字里的占款天数、已回款时的回款腿（本金 + 利息、对账锁）全部一起重算，
 * 批量与单条不会出现两套口径。
 */
export type RepoLotTermsUpdate = {
  lotId: string;
  amount?: number;
  annualRate?: number | null;
  /** 成交日 ymd。 */
  tradeDate?: string;
  /** 到期日 ymd；只改成交日时按期限 + 顺延规则自动重推到到期日。 */
  maturityDate?: string;
  note?: string;
  /** 手续费金额（直落）；给了它就不再用费率折算。 */
  fee?: number;
  /** 手续费率 %（本金 × 费率 ÷ 100，至少 0.01）。 */
  ratePercent?: number;
};

export async function applyRepoLotTerms(
  input: RepoLotTermsUpdate & { householdId: string },
): Promise<boolean> {
  const lot = await prisma.bondTransaction.findFirst({
    where: {
      id: input.lotId,
      householdId: input.householdId,
      instrumentKind: "repo",
      action: FundSubtype.buy,
      deletedAt: null,
    },
    select: {
      id: true,
      accountId: true,
      cashAccountId: true,
      cashEntryId: true,
      productName: true,
      grossAmount: true,
      annualRate: true,
      tradeDate: true,
      maturityDate: true,
      termDays: true,
      fee: true,
      note: true,
    },
  });
  if (!lot) return false;
  const principal = input.amount ?? Math.abs(toNumber(lot.grossAmount));
  if (!(principal > 0)) throw new Error("借出金额不正确");
  const termDays = lot.termDays && lot.termDays > 0 ? Math.round(lot.termDays) : 1;
  const tradeKey = input.tradeDate?.trim() || formatDateUtc(lot.tradeDate);
  const trade = parseDateInputToUtc(tradeKey);
  if (!trade) throw new Error("成交日期不正确");
  // 改成交日没同时给到期日时，按品种期限重推（与记账窗口里改成交日一致）。
  const maturityKey = input.maturityDate?.trim()
    || (input.tradeDate?.trim()
      ? estimateRepoMaturityDateKey(tradeKey, termDays)
      : (lot.maturityDate ? formatDateUtc(lot.maturityDate) : ""));
  const maturity = maturityKey ? parseDateInputToUtc(maturityKey) : null;
  if (!maturity) throw new Error("到期日不正确");
  const annualRate = input.annualRate === undefined
    ? (lot.annualRate == null ? null : toNumber(lot.annualRate))
    : input.annualRate;
  const fee = input.fee != null
    ? Number(Math.max(0, input.fee).toFixed(2))
    : input.ratePercent != null
      ? repoFeeFromRatePercent(principal, input.ratePercent)
      : Math.max(0, toNumber(lot.fee) ?? 0);
  if (!lot.cashAccountId) throw new Error("存单缺少资金账户，请先在记账窗口里选好");
  const occupiedDaysMode = (await getHouseholdPreferences(input.householdId)).repoOccupiedDaysMode;
  const occupiedDays =
    repoOccupiedDays(tradeKey, maturityKey, termDays, occupiedDaysMode) || termDays;
  // 存单名是「品种 · 期限（占款 N 天）」：改日期后占款天数会变，取品种部分重新拼。
  const baseName = String(lot.productName ?? "").split(" · ")[0];
  const label = repoLabelFor(baseName, termDays, occupiedDays);

  await editBondEntry({
    householdId: input.householdId,
    date: trade,
    subtype: FundSubtype.buy,
    amount: principal,
    bondAccountId: lot.accountId,
    cashAccountId: lot.cashAccountId,
    productId: null,
    productName: label,
    annualRate,
    termDays,
    maturityDate: maturity,
    payoutFrequency: null,
    firstPayoutDate: null,
    interestCalcBasis: null,
    interest: null,
    fee: fee > 0 ? fee : null,
    arrivalDate: null,
    arrivalAmount: null,
    instrumentKind: "repo",
    note: input.note !== undefined ? input.note : (lot.note ?? ""),
    tagIds: [],
    editEntryId: lot.cashEntryId,
    editBusinessTransactionId: lot.id,
  });
  return true;
}
