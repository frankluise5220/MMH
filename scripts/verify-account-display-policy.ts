import assert from "node:assert/strict";
import { visibleCurrencyRows } from "../src/lib/account-display-policy";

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
      amount && kind !== "bank_credit" ? [kind, "local", "usd"] : [kind]);
  }
}
const payable = { kind: "settlement", currency: "USD", balance: -10, counterpartyId: "vendor" };
assert.deepEqual(visibleCurrencyRows([payable, { ...payable, balance: 0 }], "JPY"), [payable]);

console.log("account display policy regressions passed");
