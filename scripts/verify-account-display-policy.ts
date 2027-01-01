import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import {
  getAccountDisplayDomain,
  visibleCurrencyRows,
  resolveAccountDisplayBalance,
  type AccountDisplayBalanceSources,
} from "../src/lib/account-display-policy";

import { creditCardSelectionId, isCreditCardCurrencyChild, isIncomeExpenseOptionSourceAccount, isIncomeExpensePostingAccount, isTransferOptionSourceAccount } from "../src/lib/account-kind-utils";

const card = { id: "card", kind: "bank_credit", name: "2615", currency: "CNY", isAggregate: true };
const children = ["USD", "CNY"].map(currency => ({ ...card, id: currency, currency, parentId: card.id, isAggregate: false }));
const other = { ...card, id: "another-card", isAggregate: false };
const wallet = { ...children[0], kind: "ewallet", id: "wallet-usd", parentId: "wallet" };
const family = [...children, card, other, wallet];
for (const source of [isIncomeExpenseOptionSourceAccount, isTransferOptionSourceAccount]) {
  assert.deepEqual(family.filter(source).filter(row => !isCreditCardCurrencyChild(row)).map(row => row.id),
    [card.id, other.id, wallet.id], "one card per ID; never group by name or collapse wallet currencies");
}
assert.equal(isIncomeExpensePostingAccount(card), false, "a selectable card is not a ledger account");
for (const child of children) {
  assert.equal(isIncomeExpensePostingAccount(child), true);
  assert.equal(creditCardSelectionId(child), card.id);
  assert.equal(creditCardSelectionId({ ...child, parentId: "owner-header", accountParentId: card.id }), card.id);
}
assert.equal(creditCardSelectionId({ ...other, parentId: "owner-header", accountParentId: null }), other.id);
assert.equal(creditCardSelectionId(wallet), wallet.id);

for (const kind of ["cash", "bank_debit", "ewallet", "settlement", "bank_credit"]) {
  const root = { id: kind, kind, currency: "JPY", balance: 100 };
  const local = { ...root, id: "local", parentId: kind };
  const usd = { ...local, id: "usd", currency: "USD", balance: 0 };
  const eur = { ...local, id: "eur", currency: "EUR", balance: 0 };
  const rows = [root, local, usd, eur];
  for (const amount of [0, 5, -5, 0]) {
    usd.balance = amount;
    assert.deepEqual(visibleCurrencyRows(rows, "JPY").map(row => row.id),
      kind === "bank_credit" ? [kind] : amount ? [kind, "local", "usd"] : [kind, "local"],
      "a funded base-currency child stays visible while foreign children are empty");
  }
  local.balance = 0;
  usd.balance = 0;
  assert.deepEqual(visibleCurrencyRows(rows, "JPY").map(row => row.id), [kind],
    "no funded child collapses the family to the parent row");
  local.balance = 100;
}
for (const kind of ["cash", "bank_debit", "ewallet"]) {
  const root = { id: kind, kind, currency: "CNY", balance: 100 };
  const cny = { ...root, id: "cny", parentId: kind, balance: 0, hasTransactions: true };
  const usd = { ...root, id: "usd", parentId: kind, currency: "USD", balance: 0, hasTransactions: true };
  const hkd = { ...root, id: "hkd", parentId: kind, currency: "HKD", balance: 0, hasTransactions: false };
  assert.deepEqual(visibleCurrencyRows([root, cny, usd, hkd], "CNY").map(row => row.id),
    [kind, "cny", "usd"],
    "a child with ledger history stays visible at zero balance; a never-used currency child stays hidden");
  usd.hasTransactions = false;
  assert.deepEqual(visibleCurrencyRows([root, cny, usd, hkd], "CNY").map(row => row.id), [kind, "cny"]);
  cny.hasTransactions = false;
  assert.deepEqual(visibleCurrencyRows([root, cny, usd, hkd], "CNY").map(row => row.id), [kind]);
}
const payable = { kind: "settlement", currency: "USD", balance: -10, counterpartyId: "vendor" };
assert.deepEqual(visibleCurrencyRows([payable, { ...payable, balance: 0 }], "JPY"), [payable]);

const sources: AccountDisplayBalanceSources = {
  investment: new Map([["fund", 82.5], ["property", 950]]),
  maintained: new Map([["cash", 24], ["credit", 0], ["deposit", 60], ["loan", -18], ["settlement", 31]]),
  credit: new Map([["credit", -45]]),
  insurance: new Map([["insurance", 0]]),
  liability: new Map([["loan", -19], ["settlement", 32]]),
};

const account = (id: string, kind: string, extra: Record<string, unknown> = {}) => ({
  id,
  kind,
  balance: 999,
  ...extra,
});

assert.equal(getAccountDisplayDomain(account("deposit", "investment", { investProductType: "deposit" })), "funds");
assert.equal(getAccountDisplayDomain(account("wallet", "ewallet")), "funds");
assert.equal(getAccountDisplayDomain(account("bank", "bank_debit")), "funds");
assert.equal(getAccountDisplayDomain(account("credit", "bank_credit")), "credit");
assert.equal(getAccountDisplayDomain(account("insurance", "insurance")), "insurance");
assert.equal(getAccountDisplayDomain(account("settlement", "settlement")), "liability");
assert.equal(getAccountDisplayDomain(account("fixed", "investment", { investProductType: "property" })), "fixed_asset");
assert.equal(resolveAccountDisplayBalance(account("fund", "investment"), sources), 82.5);
assert.equal(resolveAccountDisplayBalance(account("missing-investment", "investment"), sources), 0);
assert.equal(resolveAccountDisplayBalance(account("property", "investment", { investProductType: "property" }), sources), 950);
assert.equal(resolveAccountDisplayBalance(account("deposit", "investment", { investProductType: "deposit" }), sources), 60);
assert.equal(resolveAccountDisplayBalance(account("cash", "cash"), sources), 24);
assert.equal(resolveAccountDisplayBalance(account("credit", "bank_credit"), sources), -45);
assert.equal(resolveAccountDisplayBalance(account("credit", "bank_credit", { isAggregate: true }), sources), -45);
assert.equal(resolveAccountDisplayBalance(account("cash-parent", "cash", { isAggregate: true }), sources), 999);
assert.equal(resolveAccountDisplayBalance(account("loan", "loan"), sources), -19);
assert.equal(resolveAccountDisplayBalance(account("settlement", "settlement"), sources), 32);
assert.equal(resolveAccountDisplayBalance(account("insurance", "insurance"), sources), 0);
assert.equal(resolveAccountDisplayBalance(account("unloaded-cash", "cash"), sources), 999);

const projectRoot = resolve(__dirname, "..");
for (const [file, loader] of [
  ["src/app/api/v1/accounts/balances/route.ts", "loadScopedAccountBalances"],
  ["src/lib/server/sidebar-actions/transaction-actions.ts", "readCashEditBalances"],
  ["src/app/api/v1/transactions/detail/route.ts", "readCashEditBalances"],
]) {
  assert.ok(readFileSync(resolve(projectRoot, file), "utf8").includes(loader + "("), file + " must use " + loader);
}
const sharedBalanceConsumers = [
  "src/components/layout/Sidebar.tsx",
  "src/components/investments/InvestmentsAccountsView.tsx",
  "src/app/(sidebar)/invest/page.tsx",
  "src/app/(sidebar)/statistics/page.tsx",
  "src/app/api/v1/accounts/internal/route.ts",
  "src/lib/server/scoped-account-balances.ts",
  "src/app/api/v1/accounts/route.ts",
  "src/app/(sidebar)/accounts/[accountId]/page.tsx",
  "src/app/(sidebar)/accounts/page.tsx",
  "src/app/(sidebar)/assets/page.tsx",
  "src/app/(sidebar)/liabilities/page.tsx",
  "src/app/(sidebar)/page.tsx",
  "src/app/api/v1/transactions/detail/route.ts",
  "src/app/api/v1/mobile/sync/route.ts",
  "src/lib/server/overview-summary.ts",
];
for (const file of sharedBalanceConsumers) {
  const source = readFileSync(resolve(projectRoot, file), "utf8");
  assert.match(source, /\bloadAccountDisplayBalances\s*\(/, `${file} must use the shared display balance loader`);
  assert.doesNotMatch(source, /\b(?:getMaintainedAccountBalances|computeInvestBalances|computeInsuranceAccountDisplayBalances|loadCreditCardBillGroupBalances|resolveAccountDisplayBalance)\s*\(/, `${file} must not bypass the shared balance loader`);
}

console.log("account display policy regressions passed");
