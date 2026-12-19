export type SignedAmountInflowSign = "positive" | "negative";
type MoneyDirection = "in" | "out";

const TOKEN_SEPARATOR = "[\\s/\\\\|,.;:(){}\\-_+\\u3000\\uff0c\\u3001\\uff1b\\uff1a\\uff08\\uff09\\u3010\\u3011]";
const STANDALONE_REPAYMENT_RE = new RegExp(
  `(?:^|${TOKEN_SEPARATOR})\\u8fd8\\u6b3e(?:$|${TOKEN_SEPARATOR})`,
  "i",
);
const STANDALONE_PAYMENT_RE = /^\s*payment\s*$/i;
const EXPLICIT_REPAYMENT_RE =
  /\u94f6\u8054\u5165\u8d26|\u94f6\u8054\u8f6c\u8d26|\u4ed8\u6b3e\u5c3e\u53f7|\u6263\u6b3e\u5c3e\u53f7|\u8fd8\u6b3e\u5c3e\u53f7|\u81ea\u52a8\u8fd8\u6b3e|\u81ea\u52a8\u6263\u6b3e|\u4fe1\u7528\u5361\u8fd8\u6b3e|\u8fd8\u6b3e\u5165\u8d26|\u8fd8\u6b3e\u6210\u529f|\u6210\u529f\u8fd8\u6b3e|\u5df2\u8fd8\u6b3e|repayment|autopay|auto\s*pay|automatic\s+payment|payment\s+(?:received|posted|made|credited)|payment\s*[-\u2013\u2014]\s*thank\s+you|thank\s+you(?:\s+for)?(?:\s+your)?\s+payment/i;

/**
 * 文案里带「券」且不是显式消费/退款/证券等写法（如「还款券」「建行优惠券」）。
 *
 * 它只用来阻止把含券文案误认成还款/转账/优惠调整关键词：
 * 「还款券」里带「还款」二字，早先把整行当还款转移（transfer），账面上就多出一笔假还款
 * （2026-11-16 平安账单实测：只有「口袋银行一键还款」与「银联在线还款」两笔是真还款）。
 *
 * 「券」不是收入标识，也不是支出标识：收支方向由账单表头的类型列/金额符号决定。
 * 建行「建行优惠券」在表头口径里正数是消费/费用（outflow 34），负数是费用返还（inflow 34）。
 * 消费行里商户名带「券」也照常记支出（交行实测「消费 买单吧-餐饮优惠券」「消费 ... 扬州赛记30元代金券」）；
 * 「证券/券商/债券」也不是券。
 */
const VOUCHER_NON_SUBSIDY_RE = /\u6d88\u8d39|\u652f\u51fa|\u53d6\u73b0|\u9000\u8d27|\u9000\u6b3e|\u64a4\u9500|\u51b2\u6b63|\u8bc1\u5238|\u5238\u5546|\u503a\u5238|\u56fd\u5e93\u5238/;

export function isCreditCardVoucherLikeText(text: string) {
  const raw = String(text ?? "");
  if (!raw.trim()) return false;
  if (!/\u5238/.test(raw)) return false;
  if (VOUCHER_NON_SUBSIDY_RE.test(raw)) return false;
  return true;
}

const CONSUMPTION_TOKEN_RE =
  /(?:^|[\s/\\|,.;:：()（）【】\[\]\-_+])(?:\u6d88\u8d39|\u652f\u51fa|\u53d6\u73b0)(?:$|[\s/\\|,.;:：()（）【】\[\]\-_+])/;

/** 显式消费/支出/取现标记（「消费 xxx」「(支出)」）：这类行只记支出流出。 */
export function isCreditCardConsumptionLikeText(text: string | null | undefined) {
  const raw = String(text ?? "");
  if (!raw.trim()) return false;
  return CONSUMPTION_TOKEN_RE.test(raw);
}

/**
 * 信用卡分期行（分期还款 / 分期本金 / 分期利息 / 分期手续费 / 账单分期…）。
 *
 * 「分期还款」里带着「还款」二字，但它是信用卡消费的按期入账（支出 + 银行分期），
 * 不是信用卡还款转账。旧导出表把这类行标成「收入」时，预览层曾按「还款」关键词
 * 把它改成转账并留空付款方（用户报障：分期行显示「缺对手账户」）。
 */
const CREDIT_CARD_INSTALLMENT_RE = /\u5206\u671f\u8fd8\u6b3e|\u5206\u671f\u672c\u91d1|\u5206\u671f\u5229\u606f|\u5206\u671f\u624b\u7eed\u8d39|\u5206\u671f\u4ea4\u6613|\u5206\u671f\u51b2\u62b5|\u5206\u671f\u8f6c\u5206\u671f|\u8d26\u5355\u5206\u671f|\u5206\u671f\s*\d{3}\s*[-\u2014]\s*\d{3}/i;

export function isCreditCardInstallmentLikeText(text: string | null | undefined) {
  const raw = String(text ?? "");
  if (!raw.trim()) return false;
  if (isCreditCardVoucherLikeText(raw)) return false;
  return CREDIT_CARD_INSTALLMENT_RE.test(raw);
}

/**
 * 分期行里属于贷项（财政贴息 / 冲抵 / 退款…）的写法：仍记支出，但方向是流入
 * （冲减支出）；其余分期行（本金/利息/手续费）都是支出流出。
 */
export function isCreditCardInstallmentCreditText(text: string | null | undefined) {
  const raw = String(text ?? "");
  if (!raw.trim()) return false;
  return /\u8d34\u606f|\u51b2\u62b5|\u9000\u6b3e|\u9000\u8d27|\u9000\u56de|\u64a4\u9500|\u51b2\u6b63|\u8fd4\u73b0|\u51cf\u514d|\u5206\u671f\u8f6c\u5206\u671f\u4ed8\u6b3e|credit|refund/i.test(raw);
}

export function isCreditCardRepaymentLikeText(text: string) {
  const normalized = String(text ?? "");
  if (isCreditCardVoucherLikeText(normalized)) return false;
  if (isCreditCardInstallmentLikeText(normalized)) return false;
  return EXPLICIT_REPAYMENT_RE.test(normalized) ||
    STANDALONE_REPAYMENT_RE.test(normalized) ||
    STANDALONE_PAYMENT_RE.test(normalized);
}

const REPAYMENT_KEYWORD_RE = /\u8fd8\u6b3e|\u8fd4\u6e08|repayment|autopay|auto\s*pay/i;

/**
 * 宽口径「还款字样」：`isCreditCardRepaymentLikeText` 只认固定词组（信用卡还款/自动还款/已还款…），
 * 账单里更常见的写法是「口袋银行一键还款」「银联在线还款」，严格词表一个都不命中，
 * 于是同一份平安账单走 Excel 通道时这两笔真还款反而变成了收入。
 *
 * 只放宽「还款」这个词，不碰「转账」——备注列可能是整行兜底，裸认「转账」会把
 * 「微信转账」这类商户名当成转账动作。含「券」的补贴照旧不算还款。
 */
export function isCreditCardRepaymentKeywordText(text: string) {
  const normalized = String(text ?? "");
  if (!normalized.trim()) return false;
  if (isCreditCardVoucherLikeText(normalized)) return false;
  if (isCreditCardInstallmentLikeText(normalized)) return false;
  return REPAYMENT_KEYWORD_RE.test(normalized);
}

export function isExpenseRefundLikeText(text: string) {
  const normalized = String(text ?? "");
  if (!normalized.trim()) return false;
  if (isCreditCardRepaymentLikeText(normalized)) return false;
  return /\u9000\u6b3e|\u9000\u8d27|\u9000\u56de|\u6d88\u8d39\u64a4\u9500|\u4ea4\u6613\u64a4\u9500|\u51b2\u6b63|\u64a4\u9500|Refund|Return|Reversal/i.test(normalized);
}

export function isCreditCardCreditAdjustmentLikeText(text: string) {
  const normalized = String(text ?? "");
  if (!normalized.trim()) return false;
  if (isCreditCardRepaymentLikeText(normalized)) return false;
  if (isCreditCardConsumptionLikeText(normalized)) return false;
  return /\u5237\u5361\u91d1|\u62b5\u6263|\u51b2\u62b5|\u51cf\u514d|\u4f18\u60e0(?!\u5238)|\u8fd4\u73b0|\u9000\u6b3e|\u9000\u8d27|\u9000\u56de|\u64a4\u9500|\u51b2\u6b63|\u5206\u671f\u8f6c\u5206\u671f\u4ed8\u6b3e|Credit|Refund|Return|Reversal/i.test(normalized);
}

function isDefiniteCreditCardInflowText(text: string) {
  return isCreditCardRepaymentLikeText(text) ||
    isExpenseRefundLikeText(text) ||
    isCreditCardCreditAdjustmentLikeText(text);
}

export function inferSignedAmountInflowSign(
  samples: Array<{ amount: number | null | undefined; text: string; definiteInflow?: boolean }>,
): SignedAmountInflowSign | null {
  let positiveInflowVotes = 0;
  let negativeInflowVotes = 0;
  for (const sample of samples) {
    const amount = Number(sample.amount ?? 0);
    if (!Number.isFinite(amount) || amount === 0) continue;
    const definiteInflow = sample.definiteInflow ?? isDefiniteCreditCardInflowText(sample.text);
    if (!definiteInflow) continue;
    if (amount > 0) positiveInflowVotes += 1;
    if (amount < 0) negativeInflowVotes += 1;
  }
  if (positiveInflowVotes === negativeInflowVotes) return null;
  return positiveInflowVotes > negativeInflowVotes ? "positive" : "negative";
}

type SignedAmountBalanceSample = {
  amount: number | null | undefined;
  /** 该行交易后的账户余额（余额列）；非流水余额列（额度/可用余额）会被差额校验过滤掉 */
  balance: number | null | undefined;
};

/**
 * 用「余额」列的相邻行差额反推「金额正负号 → 收支方向」的写法约定。
 *
 * 借记卡流水通常 正数=收入、负数=支出；信用卡流水通常 正数=支出、负数=还款入账。
 * 只靠关键词（还款/退款/入账）判断时，没有这些字样的借记卡流水会被套用信用卡口径而整体反向
 * （招商银行借记卡流水即如此：正数=转入/工资/汇入，负数=快捷支付/转账汇款/基金申购）。
 * 余额差额是流水事实，与文案无关，故优先于关键词推断。
 *
 * 只统计 |余额差额| ≈ |金额| 的相邻行对（升序按下一行匹配，降序按本行匹配），
 * 因此「余额」列若不是逐笔流水余额，差额对不上金额时不会投票。
 */
export function inferBalanceBasedInflowSign(
  samples: readonly SignedAmountBalanceSample[],
): SignedAmountInflowSign | null {
  let positiveInflowVotes = 0;
  let negativeInflowVotes = 0;
  const tolerance = 0.011;
  for (let index = 0; index + 1 < samples.length; index += 1) {
    const current = samples[index];
    const next = samples[index + 1];
    const currentBalance = Number(current?.balance ?? NaN);
    const nextBalance = Number(next?.balance ?? NaN);
    if (!Number.isFinite(currentBalance) || !Number.isFinite(nextBalance)) continue;
    const rawDelta = nextBalance - currentBalance;
    if (Math.abs(rawDelta) < 0.005) continue;
    const currentAmount = Number(current?.amount ?? 0);
    const nextAmount = Number(next?.amount ?? 0);
    const matchesNextRow = Number.isFinite(nextAmount) && nextAmount !== 0
      && Math.abs(Math.abs(nextAmount) - Math.abs(rawDelta)) <= tolerance;
    const matchesCurrentRow = Number.isFinite(currentAmount) && currentAmount !== 0
      && Math.abs(Math.abs(currentAmount) - Math.abs(rawDelta)) <= tolerance;
    if (!matchesNextRow && !matchesCurrentRow) continue;
    // 升序：下一行金额即余额差额；降序（最新在前）：本行金额对应本次余额变化。
    const pairedAmount = matchesNextRow ? nextAmount : currentAmount;
    const pairedDelta = matchesNextRow ? rawDelta : -rawDelta;
    if (pairedAmount === 0 || pairedDelta === 0) continue;
    if ((pairedAmount > 0) === (pairedDelta > 0)) positiveInflowVotes += 1;
    else negativeInflowVotes += 1;
  }
  if (positiveInflowVotes + negativeInflowVotes < 2) return null;
  if (positiveInflowVotes === negativeInflowVotes) return null;
  return positiveInflowVotes > negativeInflowVotes ? "positive" : "negative";
}

export function signedAmountDirection(
  amount: number | null | undefined,
  inflowSign: SignedAmountInflowSign | null,
  fallbackInflowSign: SignedAmountInflowSign = "negative",
): MoneyDirection | null {
  const value = Number(amount ?? 0);
  if (!Number.isFinite(value) || value === 0) return null;
  const sign = inflowSign ?? fallbackInflowSign;
  if (sign === "positive") return value > 0 ? "in" : "out";
  return value < 0 ? "in" : "out";
}
