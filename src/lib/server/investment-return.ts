import type { TxRecord } from "@prisma/client";
import { toNumber } from "@/lib/date-utils";
import type { InvestBalanceDetail } from "@/lib/invest-balance";

type ReturnEntry = Pick<TxRecord, "accountId" | "toAccountId" | "source" | "fundSubtype" | "amount" | "fundFee">;

export function createInvestmentTotals(accountIds: string[]) {
  return new Map(accountIds.map(id => [id, {
    totalBuy: 0, totalSell: 0, totalDividend: 0, totalFee: 0, buyCount: 0, sellCount: 0, txCount: 0,
  }]));
}

type InvestmentTotals = ReturnType<typeof createInvestmentTotals>;

export function accumulateInvestmentEntry(totalsById: InvestmentTotals, entry: ReturnEntry) {
  const amount = toNumber(entry.amount);
  const fee = toNumber(entry.fundFee);
  function accumulate(id: string) {
    const totals = totalsById.get(id);
    if (!totals) return;
    totals.txCount++;
    totals.totalFee += fee;
    if (entry.source === "opening") {
      // Opening principal is not a trade, including legacy negative buy legs.
      totals.totalBuy += Math.abs(amount);
    } else if (amount < 0) {
      totals.totalBuy += Math.abs(amount) - fee;
      totals.buyCount++;
    } else if (entry.source === "dividend" || entry.fundSubtype === "dividend_cash") {
      totals.totalDividend += amount;
    } else if (amount > 0) {
      totals.totalSell += amount - fee;
      totals.sellCount++;
    }
  }
  accumulate(entry.accountId);
  if (entry.toAccountId && entry.toAccountId !== entry.accountId) accumulate(entry.toAccountId);
}

export function investmentAccountReturn(
  totals: { totalBuy: number; totalSell: number; totalDividend: number },
  detail: InvestBalanceDetail | undefined,
) {
  // Money fund income is already realized, so exclude it from floating PnL.
  const moneyIncome = detail?.moneyFund ? detail.moneyFund.marketValue - detail.moneyFund.totalCost : 0;
  const floatingPnL = (detail?.floatingPnL ?? 0) - moneyIncome;
  // A noncash unit correction can remove basis without realizing a loss. Fund holdings
  // already include realized income (even after liquidation); never add it twice.
  const realizedPnL = detail?.fundRealizedProfit ??
    (totals.totalSell + totals.totalDividend - (totals.totalBuy - (detail?.totalCost ?? 0)) + moneyIncome);
  return { floatingPnL, realizedPnL, totalReturn: floatingPnL + realizedPnL };
}
