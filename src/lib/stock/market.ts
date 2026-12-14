function cnExchangeFromMarketCode(value: string) {
  const normalized = value.trim().toUpperCase().replace(/[.\s-]/g, "_");
  if (normalized === "CN_SH" || normalized === "SH" || normalized === "SSE" || normalized === "XSHG") return "SH";
  if (normalized === "CN_SZ" || normalized === "SZ" || normalized === "SZSE" || normalized === "XSHE") return "SZ";
  if (normalized === "CN_BJ" || normalized === "BJ" || normalized === "BSE" || normalized === "XBJE") return "BJ";
  return null;
}

export function normalizeStockMarket(raw: unknown) {
  const value = String(raw ?? "").trim().toUpperCase();
  if (cnExchangeFromMarketCode(value)) return "CN";
  return value || "CN";
}

export function normalizeStockCode(raw: unknown) {
  return String(raw ?? "").trim().toUpperCase();
}

export function inferStockMarketFromCode(stockCodeRaw: unknown) {
  const stockCode = normalizeStockCode(stockCodeRaw);
  if (/^\d{6}$/.test(stockCode)) return "CN";
  if (/^\d{5}$/.test(stockCode)) return "HK";
  if (/^[A-Z][A-Z0-9.-]{0,9}$/.test(stockCode)) return "US";
  return "CN";
}

export function inferStockExchangeFromCode(marketRaw: unknown, stockCodeRaw: unknown) {
  const explicitExchange = cnExchangeFromMarketCode(String(marketRaw ?? ""));
  if (explicitExchange) return explicitExchange;
  const market = normalizeStockMarket(marketRaw);
  const stockCode = normalizeStockCode(stockCodeRaw);
  if (market !== "CN") return null;
  if (/^[69]/.test(stockCode)) return "SH";
  if (/^[023]/.test(stockCode)) return "SZ";
  if (/^(4|8|92)/.test(stockCode)) return "BJ";
  return null;
}

export function stockFeeRuleMarketKeys(marketRaw: unknown, stockCodeRaw: unknown) {
  const market = normalizeStockMarket(marketRaw);
  const exchange = inferStockExchangeFromCode(marketRaw, stockCodeRaw);
  const keys = exchange ? [`${market}_${exchange}`, market] : [market];
  return Array.from(new Set(keys.filter(Boolean)));
}

export function defaultStockCurrencyForMarket(marketRaw: unknown) {
  const market = normalizeStockMarket(marketRaw);
  if (market === "HK") return "HKD";
  if (market === "US") return "USD";
  return "CNY";
}

export function stockMarketLabel(marketRaw: unknown) {
  const market = normalizeStockMarket(marketRaw);
  if (market === "HK") return "港股";
  if (market === "US") return "美股";
  if (market === "CN" || market.startsWith("CN_")) return "A股";
  return market || "其他";
}

/** 非大陆市场允许的碎股小数位（港股/美股可买零股）。 */
export const STOCK_FRACTIONAL_QUANTITY_DECIMALS = 4;

/** 市场留空（老数据）时按证券代码兜底，别把港股/美股当 A 股取整。 */
function quantityMarket(marketRaw: unknown, stockCodeRaw?: unknown) {
  return String(marketRaw ?? "").trim()
    ? normalizeStockMarket(marketRaw)
    : inferStockMarketFromCode(stockCodeRaw);
}

/**
 * 数量的可见/可输入小数位：A 股按整股，港股/美股最多 4 位。
 * 落库仍是 Decimal(20,6)——拆并股会产生超出 4 位的份额，别在存储层截断。
 */
export function stockQuantityDecimals(marketRaw: unknown, stockCodeRaw?: unknown) {
  return quantityMarket(marketRaw, stockCodeRaw) === "CN" ? 0 : STOCK_FRACTIONAL_QUANTITY_DECIMALS;
}

/**
 * 按给定小数位展示数量：**补足尾零**，让同列的小数点对齐
 * （用户口径：显示固定位数，别把 270.5000 缩成 270.5）。
 */
export function formatQuantityWithDecimals(
  value: number | string | null | undefined,
  decimals: number,
  locale = "zh-CN",
) {
  if (value == null || String(value).trim() === "") return "";
  const num = Number(value);
  if (!Number.isFinite(num)) return "";
  const digits = Math.max(0, Math.min(STOCK_FRACTIONAL_QUANTITY_DECIMALS, decimals));
  return num.toLocaleString(locale, {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });
}

/** 数量展示：A 股整数，港股/美股固定 4 位并保留尾零，带千分位。 */
export function formatStockQuantity(
  value: number | string | null | undefined,
  marketRaw: unknown,
  stockCodeRaw?: unknown,
  locale = "zh-CN",
) {
  return formatQuantityWithDecimals(
    value,
    stockQuantityDecimals(marketRaw, stockCodeRaw),
    locale,
  );
}

/** 导出用：按市场精度收敛，不带千分位（保持表格里是数字）。 */
export function stockQuantityExportValue(
  value: number | string | null | undefined,
  marketRaw: unknown,
  stockCodeRaw?: unknown,
): number | "" {
  if (value == null || String(value).trim() === "") return "";
  const num = Number(value);
  if (!Number.isFinite(num)) return "";
  return Number(num.toFixed(stockQuantityDecimals(marketRaw, stockCodeRaw)));
}
