import { openDatabase } from "../src/db.mjs";
import { createIntent } from "../src/intents.mjs";

export function testDatabase() {
  return openDatabase(":memory:");
}

export function fixedRandom() {
  return () => 0;
}

export function newIntent(db, { baseCents = 1990, tier = "19.90", now, email = null, mmhUserId = null } = {}) {
  return createIntent(db, { baseCents, tier, email, mmhUserId, now, random: fixedRandom() });
}

/** Alipay-style export: title rows, quoted memo with a comma, an expense row. */
export function alipayCsv({ amount = "19.91", paidAt = "2026-11-29 12:00:05", memo = "感谢, 支持" } = {}) {
  return [
    "支付宝交易记录明细查询",
    "账号:[demo@example.com]",
    "起始日期:[2026-11-01 00:00:00]    终止日期:[2026-11-30 23:59:59]",
    "---------------------------------交易记录明细列表------------------------------------",
    "交易号,商家订单号,交易创建时间,付款时间,最近修改时间,交易来源地,类型,交易对方,商品名称,金额（元）,收/支,交易状态,服务费（元）,成功退款（元）,备注,资金状态",
    `2026112922001,,2026-11-29 12:00:00,${paidAt},2026-11-29 12:00:05,其他,即时到账交易,张三,赞赏,${amount},收入,交易成功,0.00,0.00,"${memo}",已支出`,
    "2026112922002,,2026-11-29 12:10:00,2026-11-29 12:10:05,2026-11-29 12:10:05,其他,即时到账交易,李四,购物,5.00,支出,交易成功,0.00,0.00,,已支出",
    "2026112922003,,2026-11-29 12:20:00,2026-11-29 12:20:05,2026-11-29 12:20:05,其他,即时到账交易,王五,赞赏,19.91,收入,交易关闭,0.00,0.00,,已支出",
  ].join("\r\n");
}
