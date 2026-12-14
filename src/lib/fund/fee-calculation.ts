/**
 * 基金费率联动的唯一口径（客户端与服务端共用，禁止在调用点再写一份）。
 *
 * 费率在界面上与历史表里都以「百分数」存储（0.15 表示 0.15%），
 * 手续费 = 计费基数 × 费率 ÷ 100，四舍五入到分。
 * 计费基数：买入/定投 = 金额 − 退回金额；赎回/转出 = 净值 × 份额。
 */

/** 百分数费率 → 小数（赎回反推份额时用 1 - 费率，需要小数形态）。 */
export function fundFeeRateFraction(ratePercent: number): number {
  const rate = Number(ratePercent);
  return Number.isFinite(rate) && rate > 0 ? rate / 100 : 0;
}

/** 手续费 = 计费基数 × 费率百分数 ÷ 100，保留两位（>0 且基数/费率有效时）。 */
export function fundFeeFromRatePercent(baseAmount: number, ratePercent: number): number {
  const base = Number(baseAmount);
  const rate = Number(ratePercent);
  if (!Number.isFinite(base) || !Number.isFinite(rate) || base <= 0 || rate <= 0) return 0;
  return Number(((base * rate) / 100).toFixed(2));
}

/** 到账/净额 = max(0, 总额 − 手续费)，保留两位。 */
export function fundNetArrivalAmount(grossAmount: number, fee: number): number {
  const gross = Number(grossAmount);
  const feeValue = Number(fee);
  const base = Number.isFinite(gross) ? gross : 0;
  const cost = Number.isFinite(feeValue) ? feeValue : 0;
  return Number(Math.max(0, base - cost).toFixed(2));
}
