import { Prisma } from "@prisma/client";

import { formatDateUtc, toNumber } from "@/lib/date-utils";
import { prisma } from "@/lib/db/prisma";
import {
  inferExchangeFundExchange,
  inferExchangeFundMarketFromCode,
  normalizeExchangeFundCode,
  normalizeExchangeFundMarket,
} from "@/lib/exchange-fund/market";
import { queryStockClosePriceByDate } from "@/lib/stock/queryApi";

type TxClient = Prisma.TransactionClient | typeof prisma;

export type ExchangeFundClosePriceLookupItem = {
  market: string;
  fundCode: string;
  closePrice: number;
  priceDate: string;
  currency: string;
  exchange?: string | null;
  source: string;
};

function parseDateOnly(value: unknown) {
  const raw = String(value ?? "").trim();
  if (!raw) return null;
  const date = /^\d{4}-\d{2}-\d{2}$/.test(raw)
    ? new Date(`${raw}T00:00:00.000Z`)
    : new Date(raw);
  return Number.isNaN(date.getTime()) ? null : date;
}

function dateOnlyUtc(value: string) {
  return new Date(`${value}T00:00:00.000Z`);
}

function toLookupItem(row: {
  market: string;
  fundCode: string;
  closePrice: unknown;
  priceDate: Date;
  currency: string;
  source: string;
}): ExchangeFundClosePriceLookupItem {
  return {
    market: row.market,
    fundCode: row.fundCode,
    closePrice: toNumber(row.closePrice),
    priceDate: formatDateUtc(row.priceDate),
    currency: row.currency,
    source: row.source,
  };
}

/**
 * 取某个场内基金在指定日期的收盘价（缓存优先，未命中走公开行情源）。
 *
 * 行情源复用股票的东财/腾讯 K 线接口：ETF/LOF/REITs 在交易所的代码与股票同构，
 * secid 只需正确的交易所前缀，这里用 `inferExchangeFundExchange` 保证判对。
 */
export async function getExchangeFundClosePriceByDate(
  client: TxClient,
  params: {
    market?: string;
    fundCode: string;
    priceDate: string | Date;
    securityId?: string | null;
    exchange?: string | null;
  },
): Promise<ExchangeFundClosePriceLookupItem | null> {
  const fundCode = normalizeExchangeFundCode(params.fundCode);
  const market = params.market ? normalizeExchangeFundMarket(params.market) : inferExchangeFundMarketFromCode(fundCode);
  const targetDate = parseDateOnly(params.priceDate);
  if (!fundCode || !targetDate) return null;

  const cached = await client.exchangeFundPriceCache.findFirst({
    where: { market, fundCode, priceDate: targetDate },
  });
  if (cached) return toLookupItem(cached);

  const exchange = params.exchange ?? inferExchangeFundExchange(market, fundCode);
  const external = await queryStockClosePriceByDate(
    market,
    fundCode,
    formatDateUtc(targetDate),
    exchange,
  );
  if (!external) return null;

  const priceDate = dateOnlyUtc(external.priceDate);
  await client.exchangeFundPriceCache.upsert({
    where: {
      market_fundCode_priceDate: { market: external.market, fundCode: external.stockCode, priceDate },
    },
    create: {
      ...(params.securityId ? { securityId: params.securityId } : {}),
      market: external.market,
      fundCode: external.stockCode,
      priceDate,
      closePrice: external.closePrice,
      currency: external.currency,
      source: external.source,
    },
    update: {
      closePrice: external.closePrice,
      currency: external.currency,
      source: external.source,
      ...(params.securityId ? { securityId: params.securityId } : {}),
    },
  });

  return {
    market: external.market,
    fundCode: external.stockCode,
    closePrice: external.closePrice,
    priceDate: external.priceDate,
    currency: external.currency,
    exchange: exchange ?? null,
    source: external.source,
  };
}

/** 把某只场内基金的最新收盘价补进缓存（打开记账/持仓时顺手刷新用）。 */
export async function refreshExchangeFundLatestPrice(params: {
  market: string;
  fundCode: string;
  securityId?: string | null;
  exchange?: string | null;
}) {
  const today = formatDateUtc(new Date());
  return getExchangeFundClosePriceByDate(prisma, {
    market: params.market,
    fundCode: params.fundCode,
    priceDate: today,
    securityId: params.securityId ?? null,
    exchange: params.exchange ?? null,
  });
}
