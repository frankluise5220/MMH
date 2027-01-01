/**
 * 理财产品的「通行」赎回规则（纯函数，客户端/服务端共用）。
 *
 * 普通用户不需要理解专业条款，只需要回答「什么时候能取」：
 * - open      随时可赎（日开）
 * - cash      现金管理类（净值恒 1，收益按日结转，随时可赎）
 * - min_hold  最短持有期：每笔份额买入后持有满 holdDays 天才可赎（先进先出）
 * - periodic  定期开放：每 openEveryMonths 个月的 openDayOfMonth 日开放赎回
 * - closed    封闭式：到期日（maturityDate）才可赎
 */
export type WealthLiquidityType = "open" | "cash" | "min_hold" | "periodic" | "closed";

export type WealthLiquidityRules = {
  liquidityType?: string | null;
  holdDays?: number | null;
  openDayOfMonth?: number | null;
  openEveryMonths?: number | null;
  maturityDate?: string | Date | null;
  createdAt?: string | Date | null;
};

export type WealthLot = { date: string; units: number; principal: number };

export function normalizeWealthLiquidityType(value: unknown): WealthLiquidityType {
  const text = String(value ?? "").trim();
  if (text === "cash" || text === "min_hold" || text === "periodic" || text === "closed") return text;
  return "open";
}

export function isCashManagementProduct(rules: WealthLiquidityRules | null | undefined): boolean {
  return normalizeWealthLiquidityType(rules?.liquidityType) === "cash";
}

/** 是否有赎回限制（open / cash 不限制）。 */
export function hasWealthRedeemRestriction(rules: WealthLiquidityRules | null | undefined): boolean {
  const type = normalizeWealthLiquidityType(rules?.liquidityType);
  return type === "min_hold" || type === "periodic" || type === "closed";
}

export function ymdFromDateValue(value: unknown): string | null {
  if (value == null) return null;
  if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}/.test(value)) return value.slice(0, 10);
  const date = value instanceof Date ? value : new Date(value as string | number);
  if (Number.isNaN(date.getTime())) return null;
  return date.toISOString().slice(0, 10);
}

function parseYmd(ymd: string): { y: number; m: number; d: number } | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd);
  if (!match) return null;
  return { y: Number(match[1]), m: Number(match[2]), d: Number(match[3]) };
}

function toYmd(y: number, m: number, d: number): string {
  return `${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

export function addDaysToYmd(ymd: string, days: number): string {
  const parsed = parseYmd(ymd);
  if (!parsed) return ymd;
  const date = new Date(Date.UTC(parsed.y, parsed.m - 1, parsed.d + Math.trunc(days)));
  return toYmd(date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate());
}

/** 定期开放：不早于 fromDate 的下一个开放日；规则缺失时返回 null。 */
export function wealthNextOpenDate(rules: WealthLiquidityRules | null | undefined, fromDate: string): string | null {
  const parsed = parseYmd(fromDate);
  if (!parsed) return null;
  const day = Math.min(28, Math.max(1, Math.trunc(Number(rules?.openDayOfMonth ?? 0)) || 1));
  const every = Math.min(12, Math.max(1, Math.trunc(Number(rules?.openEveryMonths ?? 0)) || 1));
  const created = parseYmd(ymdFromDateValue(rules?.createdAt) ?? "");
  const fromIdx = parsed.y * 12 + (parsed.m - 1);
  const createdIdx = created ? created.y * 12 + (created.m - 1) : fromIdx;
  const anchorIdx = createdIdx <= fromIdx ? createdIdx : fromIdx;
  for (let offset = 0; offset <= 240; offset += 1) {
    const idx = fromIdx + offset;
    if ((idx - anchorIdx) % every !== 0) continue;
    const y = Math.floor(idx / 12);
    const m = (idx % 12) + 1;
    const candidate = toYmd(y, m, day);
    if (candidate >= fromDate) return candidate;
  }
  return null;
}

/** 某笔份额（按买入日）最早可赎回日；返回 null 表示规则不完整（如封闭式未填到期日）。 */
export function wealthEarliestRedeemDate(rules: WealthLiquidityRules | null | undefined, buyDate: string): string | null {
  const type = normalizeWealthLiquidityType(rules?.liquidityType);
  if (type === "open" || type === "cash") return buyDate;
  if (type === "min_hold") {
    const holdDays = Math.max(0, Math.trunc(Number(rules?.holdDays ?? 0)) || 0);
    return addDaysToYmd(buyDate, holdDays);
  }
  if (type === "closed") return ymdFromDateValue(rules?.maturityDate);
  return wealthNextOpenDate(rules, buyDate);
}

/** 截至 asOfDate 可赎回的份额/本金（先进先出按批次判断是否已解锁）。 */
export function eligibleWealthLots(
  rules: WealthLiquidityRules | null | undefined,
  lots: WealthLot[] | null | undefined,
  asOfDate: string,
): { units: number; principal: number; lockedUnits: number; lockedPrincipal: number; nextUnlockDate: string | null } {
  let units = 0;
  let principal = 0;
  let lockedUnits = 0;
  let lockedPrincipal = 0;
  let nextUnlockDate: string | null = null;
  for (const lot of lots ?? []) {
    if (lot.units <= 0 && lot.principal <= 0) continue;
    const earliest = wealthEarliestRedeemDate(rules, lot.date);
    const unlocked = earliest != null && (!asOfDate || earliest <= asOfDate);
    if (unlocked) {
      units += lot.units;
      principal += lot.principal;
    } else {
      lockedUnits += lot.units;
      lockedPrincipal += lot.principal;
      if (earliest && (!nextUnlockDate || earliest < nextUnlockDate)) nextUnlockDate = earliest;
    }
  }
  return {
    units: Number(units.toFixed(6)),
    principal: Number(principal.toFixed(2)),
    lockedUnits: Number(lockedUnits.toFixed(6)),
    lockedPrincipal: Number(lockedPrincipal.toFixed(2)),
    nextUnlockDate,
  };
}
