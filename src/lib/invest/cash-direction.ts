// Identifies receipt-side actions, not household income or realized profit.
export function isInvestmentCashIn(subtype: string | null | undefined): boolean {
  return subtype === "redeem" || subtype === "switch_out" || subtype === "dividend_cash";
}
