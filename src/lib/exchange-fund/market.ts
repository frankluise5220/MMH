import type { ExchangeFundVariant } from "@prisma/client";

/**
 * 场内基金（ETF / LOF / 封闭式 / REITs）代码与交易所推断。
 *
 * 与股票的 `src/lib/stock/market.ts` 保持独立：股票只认 `6/9`(SH)、`0/2/3`(SZ)、
 * `4/8/92`(BJ)，基金代码（`5` 开头、`1` 开头）会全部落空，导致行情 secid 只能试探。
 * 场内基金的交易所必须自己判对，否则取价会串市场。
 */

export function normalizeExchangeFundCode(raw: unknown) {
  return String(raw ?? "").trim().toUpperCase();
}

export function normalizeExchangeFundMarket(raw: unknown) {
  const value = String(raw ?? "").trim().toUpperCase().replace(/[.\s-]/g, "_");
  if (value === "CN" || value === "CN_SH" || value === "CN_SZ" || value === "CN_BJ" || value === "SH" || value === "SZ" || value === "BJ" || value === "SSE" || value === "SZSE" || value === "XSHG" || value === "XSHE") {
    return "CN";
  }
  return value || "CN";
}

export function inferExchangeFundMarketFromCode(raw: unknown) {
  const code = normalizeExchangeFundCode(raw);
  if (/^\d{6}$/.test(code)) return "CN";
  if (/^\d{5}$/.test(code)) return "HK";
  if (/^[A-Z][A-Z0-9.-]{0,9}$/.test(code)) return "US";
  return "CN";
}

export function inferExchangeFundExchange(marketRaw: unknown, codeRaw: unknown): string | null {
  const market = normalizeExchangeFundMarket(marketRaw);
  const code = normalizeExchangeFundCode(codeRaw);
  if (market !== "CN") return null;
  if (/^[569]/.test(code)) return "SH";
  if (/^[0123]/.test(code)) return "SZ";
  if (/^(4|8|92)/.test(code)) return "BJ";
  return null;
}

/**
 * 品种推断（仅在用户未显式选择时兜底）：
 * - 沪市：508xxx = REITs，500xxx = 封闭式，501/502/506xxx = LOF，51/52/56/58xxx = ETF
 * - 深市：180xxx = REITs，16xxxx = LOF，159xxx = ETF
 */
export function inferExchangeFundVariant(marketRaw: unknown, codeRaw: unknown): ExchangeFundVariant {
  const market = normalizeExchangeFundMarket(marketRaw);
  const code = normalizeExchangeFundCode(codeRaw);
  if (market === "CN") {
    if (/^508/.test(code) || /^1(80|8[1-9])/.test(code)) return "reit" as ExchangeFundVariant;
    if (/^500/.test(code)) return "closed_end" as ExchangeFundVariant;
    if (/^50[126]/.test(code)) return "lof" as ExchangeFundVariant;
    if (/^16/.test(code)) return "lof" as ExchangeFundVariant;
    if (/^15/.test(code)) return "etf" as ExchangeFundVariant;
    if (/^5/.test(code)) return "etf" as ExchangeFundVariant;
  }
  return "etf" as ExchangeFundVariant;
}

export function defaultExchangeFundCurrencyForMarket(marketRaw: unknown) {
  const market = normalizeExchangeFundMarket(marketRaw);
  if (market === "HK") return "HKD";
  if (market === "US") return "USD";
  return "CNY";
}

export function exchangeFundVariantLabel(variant: string | null | undefined) {
  switch (variant) {
    case "etf": return "ETF";
    case "lof": return "LOF";
    case "closed_end": return "封闭式基金";
    case "reit": return "公募 REITs";
    default: return "场内基金";
  }
}
