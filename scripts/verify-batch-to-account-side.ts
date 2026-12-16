/**
 * 批量改「对向账户」按界面显示账户侧定位的校验（2026-12-16 用户口径）。
 *
 * 场景：界面「账户」列显示哪一侧，哪一侧就是用户理解的本方账户；改对向账户时
 * 保留本方账户，把另一侧写成所选账户。原先无对手账户的信用卡收入等收支行应
 * 变成「资金从所选账户流向本方账户」的转账，而不是改成所选账户的收入。
 */
import { planBatchToAccountUpdate } from "../src/lib/batch-to-account-plan";

let failures = 0;
function check(label: string, actual: unknown, expected: unknown) {
  if (Object.is(actual, expected)) {
    console.log(`PASS  ${label}`);
    return;
  }
  failures += 1;
  console.log(`FAIL  ${label}  期望 ${String(expected)}，实际 ${String(actual)}`);
}

function plan(overrides: Partial<Parameters<typeof planBatchToAccountUpdate>[0]>) {
  return planBatchToAccountUpdate({
    existing: { accountId: "card", toAccountId: null, type: "income", amount: 100 },
    counterpartyId: "2758",
    contextAccountIds: new Set(["card"]),
    ...overrides,
  });
}

// ① 信用卡收入（无对手账户）改成 2758 对向：转成转账，2758 出资、卡收款。
{
  const p = plan({ explicitViewSide: "account" });
  check("信用卡收入→转账 ok", p.ok, true);
  if (p.ok) {
    check("信用卡收入→类型 transfer", p.nextType, "transfer");
    check("信用卡收入→本方最终落 toAccount", p.ownFinalSide, "toAccount");
    check("信用卡收入→对手落 account", p.counterpartySide, "account");
    check("信用卡收入→金额 -100", p.amount, -100);
    check("信用卡收入→标记来自收支", p.convertedFromIncomeExpense, true);
  }
}

// ② 标准转账 A→B，界面显示本方为 accountId=A，改成对手 C：A 仍是 accountId，C 落 toAccountId。
{
  const p = plan({
    existing: { accountId: "A", toAccountId: "B", type: "transfer", amount: -50 },
    counterpartyId: "C",
    explicitViewSide: "account",
    contextAccountIds: new Set(["A", "B"]),
  });
  check("标准转账本方面 account 保留", p.ok && p.ownFinalSide, "account");
  check("标准转账本方面 account 对手去 toAccount", p.ok && p.counterpartySide, "toAccount");
  check("标准转账金额保持 -50", p.ok && p.amount, -50);
  check("标准转账不标收支转换", p.ok && p.convertedFromIncomeExpense, false);
}

// ③ A→B 但界面把 B 显示为「账户」（本方=toAccountId），改成对手 C：C 落 accountId，B 仍是 toAccountId。
{
  const p = plan({
    existing: { accountId: "A", toAccountId: "B", type: "transfer", amount: -50 },
    counterpartyId: "C",
    explicitViewSide: "toAccount",
    contextAccountIds: new Set(["A", "B"]),
  });
  check("显示侧 toAccount 时本方保留 toAccount", p.ok && p.ownFinalSide, "toAccount");
  check("显示侧 toAccount 时对手落 account", p.ok && p.counterpartySide, "account");
}

// ④ 支出（无对手账户）指定对向：转成转账，本方仍是 accountId（付款方），对手落 toAccountId。
{
  const p = plan({
    existing: { accountId: "wallet", toAccountId: null, type: "expense", amount: -30 },
    counterpartyId: "bank",
    explicitViewSide: "account",
  });
  check("支出→转账 ok", p.ok && p.nextType, "transfer");
  check("支出→本方 final account", p.ok && p.ownFinalSide, "account");
  check("支出→对手 toAccount", p.ok && p.counterpartySide, "toAccount");
  check("支出→金额 -30", p.ok && p.amount, -30);
}

// ⑤ 非转账但有既有对手账户（如手工支出挂关联账户）：只换另一侧，不改类型/金额。
{
  const p = plan({
    existing: { accountId: "2758", toAccountId: "old", type: "expense", amount: -10 },
    counterpartyId: "new",
    explicitViewSide: "account",
  });
  check("既有收支关联账户保持 expense", p.ok && p.nextType, "expense");
  check("既有收支关联账户保持金额", p.ok && p.amount, null);
  check("既有收支关联账户对手写 toAccount", p.ok && p.counterpartySide, "toAccount");
  check("既有收支关联账户不标转换", p.ok && p.convertedFromIncomeExpense, false);
}

// ⑥ 同账户写入被拒。
{
  const p = plan({
    existing: { accountId: "A", toAccountId: "B", type: "transfer", amount: -50 },
    counterpartyId: "A",
    explicitViewSide: "account",
  });
  check("对向=本方拒绝", p.ok, false);
  check("对向=本方错误码", !p.ok && p.code, "SAME_ACCOUNT_NOT_ALLOWED");
}

// ⑦ 显式要求保留 income 时只写对向账户、不转转账。
{
  const p = plan({
    existing: { accountId: "card", toAccountId: null, type: "income", amount: 100 },
    counterpartyId: "bank",
    requestedType: "income",
    explicitViewSide: "account",
    contextAccountIds: new Set(["card", "bank"]),
  });
  check("显式 income 保持 income", p.ok && p.nextType, "income");
  check("显式 income 不改金额", p.ok && p.amount, null);
  check("显式 income 对手落 toAccount", p.ok && p.counterpartySide, "toAccount");
}

// ⑧ 没有显式侧时回退上下文：只有一侧在 context 里就用那侧。
{
  const p = plan({
    existing: { accountId: "A", toAccountId: "B", type: "transfer", amount: -50 },
    counterpartyId: "C",
    explicitViewSide: null,
    contextAccountIds: new Set(["B"]),
  });
  check("上下文只含 B 时本方=toAccount", p.ok && p.ownSide, "toAccount");
  check("上下文只含 B 时对手=account", p.ok && p.counterpartySide, "account");
}

// ⑨ 历史正数转账（accountId 是收款侧）：改对向时收敛成标准负数转账。
{
  const p = plan({
    existing: { accountId: "A", toAccountId: "B", type: "transfer", amount: 80 },
    counterpartyId: "C",
    explicitViewSide: "account",
    contextAccountIds: new Set(["A", "B"]),
  });
  check("正数转账本方移 toAccount", p.ok && p.ownFinalSide, "toAccount");
  check("正数转账对手落 account", p.ok && p.counterpartySide, "account");
  check("正数转账金额 -80", p.ok && p.amount, -80);
}

if (failures > 0) {
  console.error(`\n${failures} 项断言失败`);
  process.exit(1);
}
console.log("\n全部通过");
