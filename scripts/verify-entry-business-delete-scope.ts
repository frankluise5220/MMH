/**
 * 删除投资交易时的「删除范围」提示口径回归检查。
 *
 * 用户规则（2026-12-31）：没有「另一边」的投资交易不该弹出「只删理财交易 / 两边一起删除」。
 * 覆盖四种形态：
 *   1. 合并记录（cashEntryId === businessEntryId，一条记录兼资金与业务两角，如旧定投）——不提示；
 *   2. 无资金流动的关联（cashFlowDirection = none：期初 / 分红再投）——不提示；
 *   3. 真正的分段记录（资金腿 + 独立业务单）——仍要提示，两边各有含义；
 *   4. 资金腿已软删的陈旧关联——不算影响面（界面显示「未关联」，删除也不该说关联了资金交易）。
 * 另外验证 1 / 2 直接删除（不传 linkedAction）时业务行随之软删，不留孤儿。
 *
 * 运行：`npm run check:entry-delete-scope`（加 `--keep` 保留临时库便于排查）。
 * 在开发库同实例上建随机库，用 `prisma db push` 同步 schema。
 */
import { execSync } from "node:child_process";
import { randomBytes } from "node:crypto";

import { Client } from "pg";

const ADMIN_URL =
  process.env.ENTRY_DELETE_SCOPE_ADMIN_URL ??
  "postgresql://mmh-fs:mmh20261003@192.168.5.149:5433/mmh";
const keepDatabase = process.argv.includes("--keep");

const databaseName = `mmh_entry_delete_scope_${randomBytes(4).toString("hex")}`;
const scratchUrl = (() => {
  const url = new URL(ADMIN_URL);
  url.pathname = `/${databaseName}`;
  return url.toString();
})();

const log = (message: string) => console.log(`[entry-delete-scope] ${message}`);

async function withAdminConnection<T>(run: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: ADMIN_URL });
  await client.connect();
  try {
    return await run(client);
  } finally {
    await client.end();
  }
}

/** 删除链路会调 `revalidateTag`，它要求 Next 请求上下文；这里只验证数据层。 */
async function runOutsideRequestContext(run: () => Promise<unknown>) {
  try {
    await run();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!message.includes("static generation store missing")) throw error;
  }
}

async function main() {
  log(`创建临时库 ${databaseName}`);
  await withAdminConnection(async (client) => {
    await client.query(`create database "${databaseName}"`);
  });

  log("同步 schema（prisma db push）");
  execSync("npx prisma db push --accept-data-loss", {
    env: { ...process.env, DATABASE_URL: scratchUrl },
    stdio: "pipe",
  });

  // 应用模块在加载时就建 Prisma 客户端，必须先指向临时库。
  process.env.DATABASE_URL = scratchUrl;

  const { prisma } = await import("../src/lib/db/prisma");
  const { listEntryBusinessDeleteImpacts, needsBusinessDeleteChoice } = await import(
    "../src/lib/server/entry-business-link"
  );
  const { softDeleteEntriesByIds } = await import("../src/lib/server/entry-delete");

  const failures: string[] = [];
  const check = (label: string, ok: boolean, detail = "") => {
    if (ok) {
      log(`OK   ${label}`);
      return;
    }
    failures.push(`${label}${detail ? ` (${detail})` : ""}`);
    log(`FAIL ${label}${detail ? ` (${detail})` : ""}`);
  };

  const householdId = `hh_eds_${randomBytes(3).toString("hex")}`;
  const ctx = { householdId, hidFilter: { householdId }, user: null };
  const day = new Date("2026-12-01T00:00:00.000Z");

  try {
    await prisma.household.create({ data: { id: householdId, name: "删除范围检查" } });
    const group = await prisma.accountGroup.create({ data: { householdId, name: "默认分组" } });
    const cashAccount = await prisma.account.create({
      data: { householdId, groupId: group.id, name: "活期", kind: "bank_debit", currency: "CNY", balance: 100000 },
    });
    const fundAccount = await prisma.account.create({
      data: {
        householdId,
        groupId: group.id,
        name: "基金账户",
        kind: "investment",
        investProductType: "fund",
        currency: "CNY",
        balance: 0,
      },
    });
    const wealthAccount = await prisma.account.create({
      data: {
        householdId,
        groupId: group.id,
        name: "理财账户",
        kind: "investment",
        investProductType: "wealth",
        currency: "CNY",
        balance: 0,
      },
    });

    const createCashEntry = (params: {
      id?: string;
      account: { id: string; name: string };
      toAccount?: { id: string; name: string };
      amount: number;
      fundProductType?: "fund" | "wealth";
      fundCode?: string;
    }) =>
      prisma.txRecord.create({
        data: {
          ...(params.id ? { id: params.id } : {}),
          householdId,
          date: day,
          type: "investment",
          amount: params.amount,
          accountId: params.account.id,
          accountName: params.account.name,
          toAccountId: params.toAccount?.id ?? null,
          toAccountName: params.toAccount?.name ?? null,
          fundProductType: params.fundProductType ?? null,
          fundCode: params.fundCode ?? null,
        },
      });

    // 1) 合并记录：一条 TxRecord 既是资金流水也是基金业务单（旧定投写法）。
    const legacyId = `tx_legacy_${randomBytes(3).toString("hex")}`;
    await createCashEntry({
      id: legacyId,
      account: cashAccount,
      toAccount: fundAccount,
      amount: -500,
      fundProductType: "fund",
      fundCode: "000001",
    });
    const legacyFund = await prisma.fundTransaction.create({
      data: {
        id: legacyId,
        householdId,
        fundAccountId: fundAccount.id,
        cashAccountId: cashAccount.id,
        cashEntryId: legacyId,
        fundCode: "000001",
        fundName: "华夏成长",
        fundProductType: "fund",
        fundSubtype: "buy",
        applyDate: day,
        grossAmount: 500,
        nav: 1,
        units: 500,
      },
    });

    const legacyImpacts = await listEntryBusinessDeleteImpacts(ctx, [legacyId]);
    check("合并记录仍列出关联事实", legacyImpacts.length === 1, `impacts=${legacyImpacts.length}`);
    check(
      "合并记录不需要选删除范围",
      legacyImpacts.every((impact) => !needsBusinessDeleteChoice(impact)),
      JSON.stringify(legacyImpacts.map((impact) => ({ legacy: impact.legacyCombinedRecord, dir: impact.cashFlowDirection }))),
    );

    await runOutsideRequestContext(() => softDeleteEntriesByIds(ctx, [legacyId]));
    const legacyFundAfter = await prisma.fundTransaction.findUnique({ where: { id: legacyFund.id } });
    check("合并记录直接删除后业务行随之软删", Boolean(legacyFundAfter?.deletedAt), String(legacyFundAfter?.deletedAt));

    // 2) 期初理财：无资金流动的关联（cashFlowDirection = none）。
    const openingEntry = await createCashEntry({
      account: wealthAccount,
      amount: 20000,
    });
    const openingWealth = await prisma.wealthTransaction.create({
      data: {
        householdId,
        accountId: wealthAccount.id,
        cashAccountId: null,
        cashEntryId: openingEntry.id,
        action: "buy",
        source: "opening",
        tradeDate: day,
        grossAmount: 20000,
      },
    });
    await prisma.entryBusinessLink.create({
      data: {
        id: `ebl_${openingEntry.id}_wealth_${openingWealth.id}`,
        householdId,
        cashEntryId: openingEntry.id,
        businessEntryId: null,
        wealthTransactionId: openingWealth.id,
        businessType: "wealth",
        linkType: "cash_flow",
        cashFlowDirection: "none",
        source: "opening",
      },
    });

    const openingImpacts = await listEntryBusinessDeleteImpacts(ctx, [openingEntry.id]);
    check(
      "期初理财不需要选删除范围",
      openingImpacts.length > 0 && openingImpacts.every((impact) => !needsBusinessDeleteChoice(impact)),
      JSON.stringify(openingImpacts.map((impact) => ({ dir: impact.cashFlowDirection, legacy: impact.legacyCombinedRecord }))),
    );

    await runOutsideRequestContext(() => softDeleteEntriesByIds(ctx, [openingEntry.id]));
    const openingWealthAfter = await prisma.wealthTransaction.findUnique({ where: { id: openingWealth.id } });
    check("期初理财直接删除后业务行随之软删", Boolean(openingWealthAfter?.deletedAt), String(openingWealthAfter?.deletedAt));

    // 3) 真正的分段记录：资金腿 + 独立基金业务单，仍要选范围。
    const splitCash = await createCashEntry({
      account: cashAccount,
      toAccount: fundAccount,
      amount: -1000,
    });
    const splitFund = await prisma.fundTransaction.create({
      data: {
        householdId,
        fundAccountId: fundAccount.id,
        cashAccountId: cashAccount.id,
        cashEntryId: splitCash.id,
        fundCode: "110022",
        fundName: "易方达消费",
        fundProductType: "fund",
        fundSubtype: "buy",
        applyDate: day,
        grossAmount: 1000,
        nav: 2,
        units: 500,
      },
    });
    await prisma.entryBusinessLink.create({
      data: {
        id: `ebl_${splitCash.id}_fund_${splitFund.id}`,
        householdId,
        cashEntryId: splitCash.id,
        fundTransactionId: splitFund.id,
        businessType: "fund",
        linkType: "cash_flow",
        cashFlowDirection: "outflow",
        source: "manual",
      },
    });

    const splitImpacts = await listEntryBusinessDeleteImpacts(ctx, [splitCash.id]);
    check(
      "分段记录仍需要选删除范围",
      splitImpacts.length === 1 && splitImpacts.every(needsBusinessDeleteChoice),
      JSON.stringify(splitImpacts.map((impact) => ({ dir: impact.cashFlowDirection, legacy: impact.legacyCombinedRecord }))),
    );

    // 4) 陈旧关联：资金腿已软删、业务行还在，不算影响面。
    const staleCash = await createCashEntry({
      account: cashAccount,
      toAccount: fundAccount,
      amount: -800,
      fundProductType: "fund",
      fundCode: "519066",
    });
    const businessEntry = await createCashEntry({
      account: fundAccount,
      amount: -800,
      fundProductType: "fund",
      fundCode: "519066",
    });
    const staleFund = await prisma.fundTransaction.create({
      data: {
        householdId,
        fundAccountId: fundAccount.id,
        cashAccountId: cashAccount.id,
        cashEntryId: businessEntry.id,
        fundCode: "519066",
        fundName: "汇添富蓝筹",
        fundProductType: "fund",
        fundSubtype: "buy",
        applyDate: day,
        grossAmount: 800,
        nav: 1,
        units: 800,
      },
    });
    await prisma.entryBusinessLink.create({
      data: {
        id: `ebl_${staleCash.id}_fund_${staleFund.id}`,
        householdId,
        cashEntryId: staleCash.id,
        businessEntryId: businessEntry.id,
        fundTransactionId: staleFund.id,
        businessType: "fund",
        linkType: "cash_flow",
        cashFlowDirection: "outflow",
        source: "manual",
      },
    });
    await prisma.txRecord.update({ where: { id: staleCash.id }, data: { deletedAt: new Date() } });

    const staleImpacts = await listEntryBusinessDeleteImpacts(ctx, [businessEntry.id]);
    check(
      "资金腿已删的陈旧关联不算影响面",
      staleImpacts.every((impact) => !needsBusinessDeleteChoice(impact)),
      JSON.stringify(staleImpacts.map((impact) => ({ legacy: impact.legacyCombinedRecord, dir: impact.cashFlowDirection }))),
    );

    if (failures.length > 0) {
      log(`失败 ${failures.length} 项：\n- ${failures.join("\n- ")}`);
      process.exitCode = 1;
    } else {
      log("全部通过");
    }
  } finally {
    await prisma.$disconnect().catch(() => undefined);
    if (keepDatabase) {
      log(`保留临时库 ${databaseName}（${scratchUrl}）`);
    } else {
      await withAdminConnection(async (client) => {
        await client.query(`drop database if exists "${databaseName}"`);
      }).catch(() => undefined);
      log("临时库已删除");
    }
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
