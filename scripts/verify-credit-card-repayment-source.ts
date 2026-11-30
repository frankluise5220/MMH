/**
 * 信用卡还款行的付款方守卫（2026-11-26 裁定，2026-11-28 补多卡排序）。
 *
 * 「自扣还款 / 自动还款 / 银联入账」说的是钱进了这张信用卡：信用卡不会给信用卡
 * 还款，本账户也不可能转账给自己。账单里不写付款方时，付款方必须落到同机构借记卡，
 * 挑不到就留空让用户点选——绝不能回填成这张卡自己，否则会记出一笔不存在的转账。
 *
 * 同机构借记卡不止一张时（实测农商行 4311 / 5516 两张储蓄卡），按「有过给这张
 * 信用卡的还款记录」→「最近还在使用」排序；两项都并列仍然留空。
 *
 * 2026-11-29 追加：付款方必须是这张信用卡主人的借记卡（同 groupId）。4311 属付斌、
 * 5516 属墨斗鱼，2058 的账单不可能由 5516 还款；主人不明的卡一律不猜。
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import {
  accountReferenceKey,
  accountTail,
  isCreditCardRepaymentText,
  isSameAccountReference,
  pickRepaymentSourceByUsage,
  pickSameInstitutionDebitCard,
  sameInstitutionDebitCards,
  type RepaymentSourceUsage,
} from "../src/lib/statement/credit-card-repayment-source";

let failures = 0;
function check(label: string, actual: unknown, expected: unknown) {
  if (Object.is(actual, expected)) {
    console.log(`PASS  ${label}`);
    return;
  }
  failures += 1;
  console.log(`FAIL  ${label}  期望 ${String(expected)}，实际 ${String(actual)}`);
}

// ── 账户引用归一 ──
check("尾号：括号形式", accountTail("招商银行信用卡(1234)"), "1234");
check("尾号：掩码形式", accountTail("****2058"), "2058");
check("尾号：尾号字样", accountTail("尾号 5516"), "5516");
check("尾号：无尾号", accountTail("招商银行信用卡"), "");
check("归一键：尾号优先", accountReferenceKey("招商银行信用卡(尾号1234)"), "tail:1234");
check("同卡：括号 vs 尾号", isSameAccountReference("招商银行信用卡(尾号1234)", "尾号1234"), true);
check("同卡：账户名 vs 掩码", isSameAccountReference("付斌农商银行信用卡(2058)", "****2058"), true);
check("不同卡：信用卡 vs 储蓄卡", isSameAccountReference("招商银行信用卡", "招商银行储蓄卡"), false);
check("空值不算同卡", isSameAccountReference("", ""), false);

// ── 还款语义 ──
check("自扣还款是还款", isCreditCardRepaymentText("自扣还款"), true);
check("一键还款是还款", isCreditCardRepaymentText("口袋银行一键还款"), true);
check("银联入账是还款", isCreditCardRepaymentText("银联入账"), true);
check("还款券不是还款", isCreditCardRepaymentText("还款券 -2.58"), false);
check("空文本不是还款", isCreditCardRepaymentText("  "), false);

// ── 同机构借记卡 ──
const accounts = [
  { id: "credit", name: "付斌招商银行信用卡(1234)", kind: "bank_credit", Institution: { name: "招商银行" } },
  { id: "debit-cmb", name: "付斌招商银行储蓄卡(5678)", kind: "bank_debit", Institution: { name: "招商银行" } },
  { id: "debit-icbc", name: "付斌中国工商银行储蓄卡(5516)", kind: "bank_debit", Institution: { name: "中国工商银行" } },
  { id: "ewallet", name: "招商银行一卡通钱包", kind: "ewallet", Institution: { name: "招商银行" } },
];
check(
  "同机构借记卡唯一命中",
  pickSameInstitutionDebitCard(accounts, { institutionName: "招商银行", excludeIds: ["credit"] })?.id ?? null,
  "debit-cmb",
);
check(
  "机构简称也能对上",
  pickSameInstitutionDebitCard(accounts, { institutionName: "工商银行" })?.id ?? null,
  "debit-icbc",
);
const twoDebits = [
  ...accounts,
  { id: "debit-cmb2", name: "付斌招商银行储蓄卡(9999)", kind: "bank_debit", Institution: { name: "招商银行" } },
];
check(
  "同机构两张借记卡时不猜",
  pickSameInstitutionDebitCard(twoDebits, { institutionName: "招商银行", excludeIds: ["credit"] })?.id ?? null,
  null,
);
check(
  "没有发卡行时不猜",
  pickSameInstitutionDebitCard(accounts, { institutionName: "" })?.id ?? null,
  null,
);
check(
  "电子钱包不参与自动补全",
  pickSameInstitutionDebitCard([accounts[0], accounts[3]], { institutionName: "招商银行" })?.id ?? null,
  null,
);
check(
  "本卡被排除",
  pickSameInstitutionDebitCard(accounts, { institutionName: "招商银行", excludeIds: ["credit", "debit-cmb"] })?.id ?? null,
  null,
);
check(
  "停用账户不参与",
  pickSameInstitutionDebitCard(
    accounts.map((account) => (account.id === "debit-cmb" ? { ...account, isActive: false } : account)),
    { institutionName: "招商银行", excludeIds: ["credit"] },
  )?.id ?? null,
  null,
);

// ── 多张同机构借记卡：按历史排序（2026-11-28）──
check(
  "候选列表保留两张同机构借记卡",
  sameInstitutionDebitCards(twoDebits, { institutionName: "招商银行", excludeIds: ["credit"] }).length,
  2,
);
const debitA = { id: "debit-a" };
const debitB = { id: "debit-b" };
const debitC = { id: "debit-c" };
const usage = new Map<string, RepaymentSourceUsage>([
  // A：还过这张信用卡（最近 9 月），但最近一笔交易是 9 月
  ["debit-a", { repaymentAt: Date.UTC(2026, 8, 11), lastActivityAt: Date.UTC(2026, 8, 27) }],
  // B：没还过这张卡，但最近还在用（10 月）
  ["debit-b", { repaymentAt: 0, lastActivityAt: Date.UTC(2026, 9, 20) }],
  // C：既没还过也不常用（6 月）
  ["debit-c", { repaymentAt: 0, lastActivityAt: Date.UTC(2026, 5, 30) }],
]);
check(
  "有过还款记录的优先于最近使用",
  pickRepaymentSourceByUsage([debitA, debitB, debitC], usage)?.id ?? null,
  "debit-a",
);
check(
  "没有还款记录时取最近使用的那张",
  pickRepaymentSourceByUsage([debitB, debitC], usage)?.id ?? null,
  "debit-b",
);
check(
  "两项完全并列仍然不猜",
  pickRepaymentSourceByUsage(
    [debitA, debitB],
    new Map<string, RepaymentSourceUsage>([
      ["debit-a", { repaymentAt: 0, lastActivityAt: Date.UTC(2026, 9, 20) }],
      ["debit-b", { repaymentAt: 0, lastActivityAt: Date.UTC(2026, 9, 20) }],
    ]),
  )?.id ?? null,
  null,
);
check(
  "谁都没用过不猜",
  pickRepaymentSourceByUsage([debitA, debitB], new Map())?.id ?? null,
  null,
);
check("只有一个候选直接用它", pickRepaymentSourceByUsage([debitC], new Map())?.id ?? null, "debit-c");
check("没有候选返回 null", pickRepaymentSourceByUsage([], usage)?.id ?? null, null);

// ── 所有人必须是同一个（2026-11-29 用户裁定）──
// 实测：农商行 4311 属付斌、5516 属墨斗鱼，2058（京东联名，付斌）的还款永远不能落 5516。
const ownedAccounts = [
  { id: "credit-2058", name: "京东联名", kind: "bank_credit", groupId: "付斌", Institution: { name: "江苏农商联合银行", shortName: "农商行" } },
  { id: "debit-4311", name: "4311", kind: "bank_debit", groupId: "付斌", Institution: { name: "江苏农商联合银行", shortName: "农商行" } },
  { id: "debit-5516", name: "5516", kind: "bank_debit", groupId: "墨斗鱼", Institution: { name: "江苏农商联合银行", shortName: "农商行" } },
  { id: "debit-7292", name: "7292", kind: "bank_debit", groupId: "付斌", Institution: { name: "扬州农商行", shortName: "扬州农商行" } },
];
check(
  "只留下信用卡主人自己的同机构借记卡",
  sameInstitutionDebitCards(ownedAccounts, {
    institutionName: "江苏农商联合银行",
    ownerGroupId: "付斌",
    excludeIds: ["credit-2058"],
  }).map((account) => account.id).join(","),
  "debit-4311",
);
check(
  "别人的借记卡不能当付款方（唯一命中也不行）",
  pickSameInstitutionDebitCard(ownedAccounts, {
    institutionName: "农商行",
    ownerGroupId: "墨斗鱼",
    excludeIds: ["credit-2058"],
  })?.id ?? null,
  "debit-5516",
);
check(
  "信用卡主人不明时不猜",
  pickSameInstitutionDebitCard(ownedAccounts, {
    institutionName: "农商行",
    ownerGroupId: null,
    excludeIds: ["credit-2058"],
  })?.id ?? null,
  null,
);
const ownedTwoDebits = [
  ...ownedAccounts,
  { id: "debit-8888", name: "8888", kind: "bank_debit", groupId: "付斌", Institution: { name: "江苏农商联合银行", shortName: "农商行" } },
];
check(
  "同一主人有两张同机构借记卡时才按历史排序",
  sameInstitutionDebitCards(ownedTwoDebits, {
    institutionName: "江苏农商联合银行",
    ownerGroupId: "付斌",
    excludeIds: ["credit-2058"],
  }).map((account) => account.id).join(","),
  "debit-4311,debit-8888",
);

// ── 调用点守卫：规则必须在两个导入入口生效，不能被删掉 ──
const repoRoot = path.resolve(import.meta.dirname, "..");
const dialogSource = readFileSync(
  path.join(repoRoot, "src/components/StatementImportPreviewDialog.tsx"),
  "utf8",
);
check("邮件/明细预览有同账户守卫", /isSamePreviewAccountSide\(/.test(dialogSource), true);
check("邮件/明细预览会补同机构借记卡", /pickSameInstitutionDebitCard\(/.test(dialogSource), true);
check(
  "邮件/明细预览多张借记卡时会问后端历史",
  /\/api\/v1\/statement\/repayment-source\?/.test(dialogSource),
  true,
);
check(
  "邮件/明细预览按信用卡所有人过滤候选",
  /ownerGroupId: primaryMatched\?\.groupId \?\? null/.test(dialogSource),
  true,
);

const routeSource = readFileSync(
  path.join(repoRoot, "src/app/api/v1/statement/repayment-source/route.ts"),
  "utf8",
);
check("接口不知道是哪张信用卡时不猜", /reason: "no-credit-card"/.test(routeSource), true);
check("接口按信用卡所有人过滤候选", /ownerGroupId: creditCard\.groupId/.test(routeSource), true);
check("接口只接受本人账本里的信用卡", /kind !== "bank_credit"/.test(routeSource), true);

const batchSource = readFileSync(
  path.join(repoRoot, "src/app/(sidebar)/batch-import/page.tsx"),
  "utf8",
);
check("批量导入有同账户守卫", /isSameAccountReference\(account, counter\)/.test(batchSource), true);

if (failures > 0) {
  console.error(`\n${failures} 个用例失败`);
  process.exit(1);
}
console.log("\n全部通过");
