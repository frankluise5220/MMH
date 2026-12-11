/**
 * 场内基金（ETF / LOF / 封闭式 / REITs）记账链路回归检查。
 *
 * 覆盖的是「场内 ≠ 场外」的四条硬口径：
 *   1. 成交即现金：买入资金腿 = 成交额 + 费用，卖出 = 成交额 − 费用，按成交日（或交收日）落一条 TxRecord；
 *   2. 持仓重放：移动加权 / FIFO 两种成本法下的数量、成本、已实现盈亏；
 *   3. 份额折算 / 合并只按比例缩放批次数量、成本总额不变（FIFO 下尤其容易写错成「卖出」）；
 *   4. 删资金腿 = 整笔业务单一起删，撤销删除后持仓跟着回来。
 *
 * 运行：`npm run check:exchange-fund`（加 `--keep` 保留临时库便于排查）。
 * 在开发库同实例上建一个随机库，用 `prisma db push` 同步 schema；再把
 * `20261211_add_exchange_fund/migration.sql` 原样执行两遍——包版升级走的就是这份
 * SQL（`build-fnos-package.cjs` / `build-win-desktop.cjs`），必须幂等。
 * 注意：整条 `prisma migrate deploy` 在空库上目前跑不通（20260630_add_interval_unit_year
 * 引用了仓库里不存在的 IntervalUnit 枚举，属历史遗留），所以这里不用它。
 */
import { execSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { Client } from "pg";

const rootDir = process.cwd();

const ADMIN_URL =
  process.env.EXCHANGE_FUND_ADMIN_URL ??
  "postgresql://mmh-fs:mmh20261003@192.168.5.149:5433/mmh";
const keepDatabase = process.argv.includes("--keep");

const databaseName = `mmh_exchange_fund_${randomBytes(4).toString("hex")}`;
const scratchUrl = (() => {
  const url = new URL(ADMIN_URL);
  url.pathname = `/${databaseName}`;
  return url.toString();
})();

const log = (message: string) => console.log(`[exchange-fund] ${message}`);

async function withAdminConnection<T>(run: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: ADMIN_URL });
  await client.connect();
  try {
    return await run(client);
  } finally {
    await client.end();
  }
}

/**
 * 删除/恢复链路最后会调 `revalidateTag`，它要求 Next 请求上下文；脚本只验证数据层，
 * 把这条已知的「static generation store missing」忽略掉，其余错误照常抛出。
 */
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

  log("把迁移 SQL 原样执行两遍（包版升级路径，要求幂等）");
  const migrationSql = readFileSync(
    join(rootDir, "prisma", "migrations", "20261211_add_exchange_fund", "migration.sql"),
    "utf8",
  );
  await withAdminConnection(async (client) => {
    await client.query(migrationSql);
    await client.query(migrationSql);
    const enumValues = await client.query<{ enumlabel: string }>(
      `select unnest(enum_range(null::"ExchangeFundAction")) as enumlabel`,
    );
    const labels = enumValues.rows.map((row) => row.enumlabel).sort();
    const expected = ["buy", "dividend", "merge_share", "sell", "split_share"];
    if (JSON.stringify(labels) !== JSON.stringify(expected)) {
      throw new Error(`ExchangeFundAction 枚举不完整：${labels.join(",")}`);
    }
    const column = await client.query<{ data_type: string }>(
      `select data_type from information_schema.columns
       where table_name = 'entry_business_links' and column_name = 'exchangeFundTransactionId'`,
    );
    if (column.rowCount !== 1) throw new Error("entry_business_links 缺少 exchangeFundTransactionId 列");
  });

  // 应用模块在加载时就建 Prisma 客户端，必须先指向临时库。
  process.env.DATABASE_URL = scratchUrl;

  const { prisma } = await import("../src/lib/db/prisma");
  const { ensureExchangeFundTransactionCashFlow } = await import("../src/lib/exchange-fund/cashFlow");
  const { recalcExchangeFundPositions } = await import("../src/lib/exchange-fund/recalcPosition");
  const { resolveOrCreateExchangeFundSecurity } = await import("../src/lib/exchange-fund/securities");
  const { softDeleteEntriesByIds } = await import("../src/lib/server/entry-delete");
  const { restoreDeletedEntries } = await import("../src/lib/server/entry-restore");
  const { ExchangeFundAction } = await import("@prisma/client");

  const failures: string[] = [];
  const check = (label: string, ok: boolean, detail = "") => {
    if (ok) {
      log(`OK   ${label}`);
      return;
    }
    failures.push(`${label}${detail ? ` (${detail})` : ""}`);
    log(`FAIL ${label}${detail ? ` (${detail})` : ""}`);
  };

  const householdId = `hh_ef_${randomBytes(3).toString("hex")}`;
  const ctx = { householdId, hidFilter: { householdId }, user: null };

  try {
    await prisma.household.create({ data: { id: householdId, name: "场内基金检查" } });
    const group = await prisma.accountGroup.create({ data: { householdId, name: "默认分组" } });
    const cashAccount = await prisma.account.create({
      data: {
        householdId,
        groupId: group.id,
        name: "券商资金",
        kind: "bank_debit",
        currency: "CNY",
        balance: 100000,
      },
    });
    const movingAvgAccount = await prisma.account.create({
      data: {
        householdId,
        groupId: group.id,
        name: "ETF 账户",
        kind: "investment",
        investProductType: "exchange_fund",
        costBasisMethod: "moving_avg",
        currency: "CNY",
        balance: 0,
      },
    });
    const fifoAccount = await prisma.account.create({
      data: {
        householdId,
        groupId: group.id,
        name: "ETF 账户 FIFO",
        kind: "investment",
        investProductType: "exchange_fund",
        costBasisMethod: "fifo",
        currency: "CNY",
        balance: 0,
      },
    });

    const security = await resolveOrCreateExchangeFundSecurity(prisma, {
      householdId,
      market: "CN",
      fundCode: "510300",
      fundName: "沪深300ETF",
      variant: "etf",
    });
    if (!security) throw new Error("证券建档失败");
    const securityId = security.id;

    type Row = Awaited<ReturnType<typeof prisma.exchangeFundTransaction.create>>;

    const createRow = async (params: {
      accountId: string;
      action: (typeof ExchangeFundAction)[keyof typeof ExchangeFundAction];
      tradeDate: string;
      quantity: number | null;
      price: number | null;
      grossAmount: number;
      netAmount?: number | null;
      fee?: number | null;
    }): Promise<Row> => {
      const tradeDate = new Date(`${params.tradeDate}T00:00:00.000Z`);
      return prisma.$transaction(async (tx) => {
        const row = await tx.exchangeFundTransaction.create({
          data: {
            householdId,
            fundAccountId: params.accountId,
            cashAccountId: cashAccount.id,
            securityId,
            market: "CN",
            fundCode: "510300",
            fundName: "沪深300ETF",
            variant: "etf",
            action: params.action,
            tradeDate,
            grossAmount: params.grossAmount,
            netAmount: params.netAmount ?? null,
            quantity: params.quantity,
            price: params.price,
            fee: params.fee ?? null,
          },
        });
        await ensureExchangeFundTransactionCashFlow(tx, {
          householdId,
          row,
          fundAccount: { id: movingAvgAccount.id, name: movingAvgAccount.name, currency: "CNY" },
          cashAccount: { id: cashAccount.id, name: cashAccount.name, currency: "CNY" },
        });
        return row;
      });
    };

    // ---- 移动加权：买入 1000@4(+5) → 买入 1000@4.2(+5) → 卖 500@4.5(费3) → 分红 100 ----
    log("场景 A：移动加权买入/卖出/分红");
    await createRow({ accountId: movingAvgAccount.id, action: ExchangeFundAction.buy, tradeDate: "2026-01-05", quantity: 1000, price: 4, grossAmount: 4000, fee: 5 });
    await createRow({ accountId: movingAvgAccount.id, action: ExchangeFundAction.buy, tradeDate: "2026-01-06", quantity: 1000, price: 4.2, grossAmount: 4200, fee: 5 });
    const sellRow = await createRow({
      accountId: movingAvgAccount.id,
      action: ExchangeFundAction.sell,
      tradeDate: "2026-01-07",
      quantity: 500,
      price: 4.5,
      grossAmount: 2250,
      netAmount: 2247,
      fee: 3,
    });
    const dividendRow = await createRow({
      accountId: movingAvgAccount.id,
      action: ExchangeFundAction.dividend,
      tradeDate: "2026-01-08",
      quantity: null,
      price: null,
      grossAmount: 100,
    });
    await recalcExchangeFundPositions(movingAvgAccount.id);

    const readHolding = (accountId: string) =>
      prisma.exchangeFundHolding.findFirst({ where: { householdId, accountId, securityId } });

    let holding = await readHolding(movingAvgAccount.id);
    check("数量 2000 − 500 = 1500", holding?.quantity.toNumber() === 1500, String(holding?.quantity));
    check("成本 4005 + 4205 − 2052.5 = 6157.5", holding?.cost.toNumber() === 6157.5, String(holding?.cost));
    check("已实现 2247 − 2052.5 = 194.5（+分红 100）", holding?.historicalProfit.toNumber() === 294.5, String(holding?.historicalProfit));

    const sellAfterRecalc = await prisma.exchangeFundTransaction.findUnique({ where: { id: sellRow.id } });
    const dividendAfterRecalc = await prisma.exchangeFundTransaction.findUnique({ where: { id: dividendRow.id } });
    check("卖出已实现盈亏回写到交易行", sellAfterRecalc?.realizedProfit?.toNumber() === 194.5, String(sellAfterRecalc?.realizedProfit));
    check("分红按已实现收益记账", dividendAfterRecalc?.realizedProfit?.toNumber() === 100, String(dividendAfterRecalc?.realizedProfit));

    // ---- 现金腿：支出 = 成交额 + 费用，收入 = 成交额 − 费用 ----
    log("场景 B：现金腿");
    const cashLegs = await prisma.txRecord.findMany({
      where: { householdId, fundProductType: "exchange_fund", deletedAt: null },
      orderBy: { date: "asc" },
    });
    const amounts = cashLegs.map((row) => row.amount.toNumber());
    check(
      "四条资金腿金额 -4005 / -4205 / +2247 / +100",
      JSON.stringify(amounts) === JSON.stringify([-4005, -4205, 2247, 100]),
      JSON.stringify(amounts),
    );
    check("资金腿都记在资金账户上", cashLegs.every((row) => row.accountId === cashAccount.id), cashLegs.map((row) => row.accountId).join(","));
    const links = await prisma.entryBusinessLink.findMany({
      where: { householdId, exchangeFundTransactionId: { not: null }, deletedAt: null },
    });
    check("每笔有现金的交易都有业务关联", links.length === 4, `links=${links.length}`);

    // ---- 份额折算 / 合并：数量变化、成本不变 ----
    log("场景 C：份额折算与合并");
    await createRow({
      accountId: movingAvgAccount.id,
      action: ExchangeFundAction.split_share,
      tradeDate: "2026-01-09",
      quantity: 1500,
      price: null,
      grossAmount: 0,
    });
    await recalcExchangeFundPositions(movingAvgAccount.id);
    holding = await readHolding(movingAvgAccount.id);
    check("折算后数量 3000", holding?.quantity.toNumber() === 3000, String(holding?.quantity));
    check("折算后成本不变 6157.5", holding?.cost.toNumber() === 6157.5, String(holding?.cost));

    await createRow({
      accountId: movingAvgAccount.id,
      action: ExchangeFundAction.merge_share,
      tradeDate: "2026-01-10",
      quantity: 1500,
      price: null,
      grossAmount: 0,
    });
    await recalcExchangeFundPositions(movingAvgAccount.id);
    holding = await readHolding(movingAvgAccount.id);
    check("合并后数量 1500", holding?.quantity.toNumber() === 1500, String(holding?.quantity));
    check("合并后成本仍为 6157.5", holding?.cost.toNumber() === 6157.5, String(holding?.cost));

    const afterSplitCashLegs = await prisma.txRecord.count({
      where: { householdId, fundProductType: "exchange_fund", deletedAt: null },
    });
    check("折算/合并不产生资金腿", afterSplitCashLegs === 4, String(afterSplitCashLegs));

    // ---- FIFO：先买先卖 ----
    log("场景 D：FIFO 成本法");
    await createRow({ accountId: fifoAccount.id, action: ExchangeFundAction.buy, tradeDate: "2026-02-02", quantity: 100, price: 4, grossAmount: 400 });
    await createRow({ accountId: fifoAccount.id, action: ExchangeFundAction.buy, tradeDate: "2026-02-03", quantity: 100, price: 5, grossAmount: 500 });
    const fifoSell = await createRow({
      accountId: fifoAccount.id,
      action: ExchangeFundAction.sell,
      tradeDate: "2026-02-04",
      quantity: 150,
      price: 6,
      grossAmount: 900,
      netAmount: 900,
    });
    await recalcExchangeFundPositions(fifoAccount.id);
    const fifoHolding = await readHolding(fifoAccount.id);
    const fifoSellRow = await prisma.exchangeFundTransaction.findUnique({ where: { id: fifoSell.id } });
    check("FIFO 剩余数量 50", fifoHolding?.quantity.toNumber() === 50, String(fifoHolding?.quantity));
    check("FIFO 剩余成本 250（第二批 50 股 × 5）", fifoHolding?.cost.toNumber() === 250, String(fifoHolding?.cost));
    check("FIFO 已实现 900 − 650 = 250", fifoSellRow?.realizedProfit?.toNumber() === 250, String(fifoSellRow?.realizedProfit));

    // FIFO 折算：数量翻倍、成本不变，后续卖出按缩放后的批次成本扣减。
    await createRow({
      accountId: fifoAccount.id,
      action: ExchangeFundAction.split_share,
      tradeDate: "2026-02-05",
      quantity: 50,
      price: null,
      grossAmount: 0,
    });
    await recalcExchangeFundPositions(fifoAccount.id);
    const fifoAfterSplit = await readHolding(fifoAccount.id);
    check("FIFO 折算后数量 100、成本 250", fifoAfterSplit?.quantity.toNumber() === 100 && fifoAfterSplit?.cost.toNumber() === 250,
      `qty=${String(fifoAfterSplit?.quantity)} cost=${String(fifoAfterSplit?.cost)}`);

    // ---- 删资金腿 = 整笔删，撤销后持仓回来 ----
    log("场景 E：删除与撤销");
    const dividendCashLeg = cashLegs.find((row) => row.amount.toNumber() === 100);
    if (!dividendCashLeg) throw new Error("找不到分红资金腿");
    await runOutsideRequestContext(() => softDeleteEntriesByIds(ctx, [dividendCashLeg.id]));
    const dividendAfterDelete = await prisma.exchangeFundTransaction.findUnique({ where: { id: dividendRow.id } });
    check("删资金腿时业务行一起软删", Boolean(dividendAfterDelete?.deletedAt), String(dividendAfterDelete?.deletedAt));
    holding = await readHolding(movingAvgAccount.id);
    check("删除后已实现收益回到 194.5", holding?.historicalProfit.toNumber() === 194.5, String(holding?.historicalProfit));

    await runOutsideRequestContext(() => restoreDeletedEntries(ctx, [dividendCashLeg.id]));
    const dividendAfterRestore = await prisma.exchangeFundTransaction.findUnique({ where: { id: dividendRow.id } });
    check("撤销删除后业务行恢复", !dividendAfterRestore?.deletedAt, String(dividendAfterRestore?.deletedAt));
    holding = await readHolding(movingAvgAccount.id);
    check("撤销后已实现收益回到 294.5", holding?.historicalProfit.toNumber() === 294.5, String(holding?.historicalProfit));

    if (failures.length > 0) {
      console.error(`\n[exchange-fund] 失败 ${failures.length} 项：\n- ${failures.join("\n- ")}`);
      process.exitCode = 1;
      return;
    }
    log("全部通过");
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

void main().catch((error: unknown) => {
  console.error("[exchange-fund] 运行失败：", error);
  process.exitCode = 1;
});
