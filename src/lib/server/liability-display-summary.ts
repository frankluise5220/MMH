import { prisma } from "@/lib/db/prisma";
import { shouldPreferLoanScheduledPlan } from "@/lib/scheduled-task";
import { getHouseholdPreferences } from "@/lib/server/household-preferences";
import { loadLoanTerms } from "@/lib/server/liability-db-chain";
import { applyLiabilityRowEntryMetrics, buildLiabilityRowsViewData } from "@/lib/server/liability-view-data";

// Principal is already maintained. Only an enabled interest projection needs loan terms.
export async function loadLoanBalanceOverrides(
  householdId: string,
  loanIds: string[],
  principalById: Map<string, number>,
) {
  const balances = new Map<string, number>();
  const ids = loanIds.filter(id => (principalById.get(id) ?? 0) < 0);
  if (!ids.length || !(await getHouseholdPreferences(householdId)).loanDebtIncludesUnpaidInterest) return balances;
  const terms = await loadLoanTerms(householdId, ids, true);
  const loanRepaymentPlanByAccountId = new Map<string, (typeof terms.loanRepaymentPlans)[number]>();
  for (const plan of terms.loanRepaymentPlans) {
    if (shouldPreferLoanScheduledPlan(plan, loanRepaymentPlanByAccountId.get(plan.accountId))) {
      loanRepaymentPlanByAccountId.set(plan.accountId, plan);
    }
  }
  if (!loanRepaymentPlanByAccountId.size) return balances;
  const liabilityAccounts = await prisma.account.findMany({
    where: { householdId, id: { in: [...loanRepaymentPlanByAccountId.keys()] }, kind: "loan", isActive: true },
    select: {
      id: true, kind: true, name: true, balance: true, isActive: true, currency: true,
      counterpartyId: true, liabilityDirection: true, loanType: true, isConsumerLoan: true,
    },
  });
  const { liabilityRows } = buildLiabilityRowsViewData({
    ...terms, liabilityAccounts, cashDisplayBalanceByAccountId: principalById,
    loanRepaymentPlanByAccountId, liabilityPersonParam: "",
  });
  // Paid amounts require history; outstanding interest depends only on principal and terms.
  applyLiabilityRowEntryMetrics({
    ...terms, liabilityRows, liabilityEntriesRaw: [], loanRepaymentPlanByAccountId,
  });
  for (const row of liabilityRows) {
    if (!row.isGroup && Number.isFinite(row.remainingTotal) && row.remainingTotal !== 0) {
      balances.set(row.accountId, row.remainingTotal);
    }
  }
  return balances;
}

export function summarizeLiabilityBalances(
  accounts: readonly { id: string; currency?: string | null }[],
  balances: ReadonlyMap<string, number>,
  fx: { convertForTotal: (amount: number, currency?: string | null) => number },
) {
  let totalPayable = 0;
  let totalReceivable = 0;
  for (const account of accounts) {
    const amount = fx.convertForTotal(balances.get(account.id) ?? 0, account.currency);
    if (amount < 0) totalPayable -= amount;
    if (amount > 0) totalReceivable += amount;
  }
  return { totalPayable, totalReceivable, net: totalReceivable - totalPayable };
}
