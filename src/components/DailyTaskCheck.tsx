"use client";

import { useEffect, useRef } from "react";
import { usePathname } from "next/navigation";
import { dispatchFinanceDataChanged } from "@/lib/client/refresh";
import {
  addReceiptNavFilled,
  publishExecutionReceipt,
  type ReceiptSource,
} from "@/lib/client/notification-receipts";
import { summarizeAutoExecute } from "@/lib/notifications";

let startupCheckStarted = false;
let startupCheckCompleted = false;
let startupCheckAttempts = 0;
const MAX_STARTUP_CHECK_ATTEMPTS = 3;

/** 本标签页是否已经加载过应用；用来把"开机"和"用户刷新"分开。 */
const LOAD_SEEN_KEY = "mmh_app_loaded";

let loadSource: ReceiptSource | null = null;

/**
 * 这次检查算"开机"还是"强制刷新"。
 *
 * 判定顺序刻意先看 sessionStorage 再看导航类型：
 *  - 本标签页此前已加载过应用（标记在）→ 本次是刷新 / 后退前进 / 重进，属于**被动**，
 *    哪怕浏览器把它报成 navigate（新开页面、站内跳转后再刷新）也不会冒充系统主动执行；
 *  - 导航类型 reload / back_forward → 同样是被动；
 *  - 其余（本次会话第一次加载）→ 开机，系统主动检查一遍。
 *
 * 结果在模块级缓存：一次页面加载只判定一次，重试（最多 3 次）不会因为
 * 刚刚写下的标记而把自己重新判成刷新。
 */
function detectLoadSource(): ReceiptSource {
  if (typeof window === "undefined") return "startup";
  let seenBefore = false;
  try {
    seenBefore = window.sessionStorage.getItem(LOAD_SEEN_KEY) === "1";
    window.sessionStorage.setItem(LOAD_SEEN_KEY, "1");
  } catch {
    // 隐私模式 / 存储被禁用：拿不到标记就退化成只看导航类型
  }
  if (seenBefore) return "reload";
  const nav = performance.getEntriesByType?.("navigation")?.[0] as PerformanceNavigationTiming | undefined;
  const type = nav?.type;
  if (type) return type === "reload" || type === "back_forward" ? "reload" : "startup";
  const legacy = (performance as Performance & { navigation?: { type?: number } }).navigation?.type;
  return legacy === 1 ? "reload" : "startup";
}

function getLoadSource(): ReceiptSource {
  if (!loadSource) loadSource = detectLoadSource();
  return loadSource;
}

function hasUsefulChange(result: unknown) {
  if (!result || typeof result !== "object") return false;
  const data = result as Record<string, unknown>;
  const executedCount = Number(data.executedCount ?? 0);
  const filled = Number(data.filled ?? data.entryFilled ?? 0);
  const navFilled = Number(data.navFilled ?? data.entryNavFilled ?? 0);
  const holdingNavRefreshed = Number(data.holdingNavRefreshed ?? 0);
  const stockRefreshed = Number(data.refreshed ?? 0);
  const depositMatured = Number(data.processed ?? 0);
  const repoRedeemed = Number(data.redeemed ?? 0);
  return (
    executedCount > 0 ||
    filled > 0 ||
    navFilled > 0 ||
    holdingNavRefreshed > 0 ||
    stockRefreshed > 0 ||
    depositMatured > 0 ||
    repoRedeemed > 0
  );
}

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object";
}

/**
 * 失败重试的等待时间：5s → 10s → 20s…（上限 60s）再加最多 30% 的抖动。
 *
 * 固定 5s 重试在服务端正在换连接池 / 数据库重启时，只会让所有标签页在同一时刻一起
 * 再打一遍；退避 + 抖动把重试摊开，也不至于让用户等太久。
 */
function retryDelayMs(attempt: number) {
  const base = Math.min(60_000, 5_000 * 2 ** Math.max(0, attempt - 1));
  return base + Math.floor(Math.random() * base * 0.3);
}

function getEntryIds(result: unknown): string[] | undefined {
  if (!isObject(result) || !Array.isArray(result.entryIds)) return undefined;
  return result.entryIds.filter((id): id is string => typeof id === "string");
}

function assertOkResponse(res: Response, data: unknown, label: string) {
  if (!res.ok) {
    throw new Error(`${label} failed: HTTP ${res.status}`);
  }
  if (!isObject(data)) {
    throw new Error(`${label} failed: empty response data`);
  }
  if (data.ok === false) {
    throw new Error(`${label} failed: ${typeof data.error === "string" ? data.error : "unknown error"}`);
  }
}

export function DailyTaskCheck() {
  const running = useRef(false);
  const pathname = usePathname();

  useEffect(() => {
    if (startupCheckCompleted || startupCheckStarted || running.current || startupCheckAttempts >= MAX_STARTUP_CHECK_ATTEMPTS) return;
    let cancelled = false;
    let retryTimer: number | undefined;

    const run = async () => {
      if (cancelled || startupCheckCompleted || startupCheckStarted || running.current) return;
      startupCheckStarted = true;
      startupCheckAttempts += 1;
      running.current = true;
      try {
        const planRes = await fetch("/api/v1/regular-invest/auto-execute", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
        });
        const planData = await planRes.json().catch(() => null);
        assertOkResponse(planRes, planData, "scheduled task auto-execution");
        // 服务端已有别的标签页/设备在跑同一轮时返回 busy：这一轮的计划执行交给它，
        // 这里不要再排一次队，也不要把 busy 当失败重试。后面的净值/行情/收益结转
        // 同样跳过——它们和那轮执行抢的是同一个连接池。
        if (isObject(planData) && planData.busy === true) {
          console.info("[DailyTaskCheck] scheduled task execution already running, skipping this round");
          startupCheckCompleted = true;
          return;
        }
        // 留回执：写了几条照实记下，来源一并带上（开机检查 / 强制刷新 / 手动执行）。
        // 0 条会在发布端被判为"没结果"直接丢掉（见 isReportableExecution）——没有数字
        // 可看，就不该占通知位；只因净值缺口 / 暂停申购没执行的计划由到期提醒报出来。
        const executionSummary = summarizeAutoExecute(planData);
        // 先落档（回执不依赖后面的净值回填是否成功），拿到 id 后再把净值条数补进去。
        const receiptId = executionSummary
          ? publishExecutionReceipt({ source: getLoadSource(), summary: executionSummary })
          : null;

        const pendingRes = await fetch("/api/v1/fund/refresh-pending", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
        });
        const pendingData = await pendingRes.json().catch(() => null);
        assertOkResponse(pendingRes, pendingData, "fund pending refresh");
        // 待确认记录的净值也是这一轮"获取净值"的一部分：navFilled 是真正补上净值的记录条数。
        if (isObject(pendingData)) addReceiptNavFilled(receiptId, Number(pendingData.navFilled ?? 0));

        const stockRes = await fetch("/api/v1/stocks/prices/refresh-daily", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
        });
        const stockData = await stockRes.json().catch(() => null);
        assertOkResponse(stockRes, stockData, "stock close price refresh");

        // 存款到期 / 取息已改为系统计划任务（由上面的 /regular-invest/auto-execute
        // 统一执行），这里不再单独扫一遍存款，避免出现第二条生成路径。

        // 逆回购到期自动回款：借出时已经定死回购利率与到期日，到期不需要用户再操作。
        // 巡检失败不打断整条链路（下一轮打开股票视图还会补一次），因此这里单独兜住异常。
        let repoData: unknown = null;
        try {
          const repoRes = await fetch("/api/v1/repo/auto-redeem", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
          });
          repoData = await repoRes.json().catch(() => null);
          assertOkResponse(repoRes, repoData, "repo auto redeem");
        } catch (error) {
          console.warn("[DailyTaskCheck] repo auto redeem failed", error);
        }

        // 货基收益结转：按每万份收益把收益转成份额。和逆回购一样单独兜住异常——
        // 取数失败不该挡住后面的行情刷新；漏掉的日子下一轮会按游标补上。
        let moneyIncomeData: unknown = null;
        try {
          const moneyIncomeRes = await fetch("/api/v1/fund/money-income/accrue", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
          });
          moneyIncomeData = await moneyIncomeRes.json().catch(() => null);
          assertOkResponse(moneyIncomeRes, moneyIncomeData, "money fund income accrual");
        } catch (error) {
          console.warn("[DailyTaskCheck] money fund income accrual failed", error);
        }

        if (
          hasUsefulChange(planData) ||
          hasUsefulChange(pendingData) ||
          hasUsefulChange(stockData) ||
          hasUsefulChange(repoData) ||
          hasUsefulChange(moneyIncomeData)
        ) {
          // auto-execute 会批量写 txRecord（定投 / 存款到期 / 取息）。有真实落账时不能
          // 再用中性的 startup-check 掩盖，否则新记的流水不会出现在明细里；只有净值
          // 回填 / 行情刷新才保持中性，避免开机无谓重取整页。
          const executedCount = Number(isObject(planData) ? planData.executedCount ?? 0 : 0);
          // 收益结转虽然只动份额（没有现金流水），但它确实改变了持仓与明细，必须重取。
          const moneyAccrued =
            isObject(moneyIncomeData) && isObject(moneyIncomeData.data) && moneyIncomeData.data.status === "accrued";
          if (executedCount > 0 || moneyAccrued) {
            dispatchFinanceDataChanged({
              reason: "startup-auto-execute",
              entryIds: getEntryIds(pendingData),
            });
          } else {
            dispatchFinanceDataChanged({ reason: "startup-check", entryIds: getEntryIds(pendingData) });
          }
        }
        startupCheckCompleted = true;
      } catch (error) {
        console.warn("[DailyTaskCheck] startup check failed", error);
        startupCheckStarted = false;
        if (!cancelled && startupCheckAttempts < MAX_STARTUP_CHECK_ATTEMPTS) {
          retryTimer = window.setTimeout(() => void run(), retryDelayMs(startupCheckAttempts));
        }
      } finally {
        running.current = false;
      }
    };

    const requestIdle = window.requestIdleCallback;
    if (requestIdle) {
      const idleId = requestIdle(() => void run(), { timeout: 3000 });
      return () => {
        cancelled = true;
        window.cancelIdleCallback?.(idleId);
        if (retryTimer != null) window.clearTimeout(retryTimer);
        if (!running.current && !startupCheckCompleted) startupCheckStarted = false;
      };
    }
    const timer = window.setTimeout(() => void run(), 1000);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      if (retryTimer != null) window.clearTimeout(retryTimer);
      if (!running.current && !startupCheckCompleted) startupCheckStarted = false;
    };
  }, [pathname]);

  return null;
}