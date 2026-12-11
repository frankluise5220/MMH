import { Prisma, type ExchangeFundVariant } from "@prisma/client";

import { prisma } from "@/lib/db/prisma";
import {
  defaultExchangeFundCurrencyForMarket,
  inferExchangeFundExchange,
  inferExchangeFundMarketFromCode,
  inferExchangeFundVariant,
  normalizeExchangeFundCode,
  normalizeExchangeFundMarket,
} from "@/lib/exchange-fund/market";
import { queryStockIdentity } from "@/lib/stock/queryApi";

type TxClient = Prisma.TransactionClient | typeof prisma;

export type ExchangeFundSecurityLookupItem = {
  id: string;
  market: string;
  fundCode: string;
  fundName: string | null;
  variant: ExchangeFundVariant;
  currency: string | null;
  exchange: string | null;
};

function isUniqueConstraintError(error: unknown) {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002";
}

function hasUsableFundName(value: unknown, fundCode: string) {
  const name = String(value ?? "").trim();
  return Boolean(name && name !== fundCode);
}

export function normalizeUsableExchangeFundName(value: unknown, fundCode: string) {
  const name = String(value ?? "").trim();
  return hasUsableFundName(name, fundCode) ? name : null;
}

export async function getExchangeFundSecurityNameMap(securityIds: Array<string | null | undefined>) {
  const ids = Array.from(new Set(securityIds.filter((id): id is string => Boolean(id))));
  const result = new Map<string, string>();
  if (ids.length === 0) return result;
  const rows = await prisma.exchangeFundSecurity.findMany({
    where: { id: { in: ids } },
    select: { id: true, fundName: true },
  });
  for (const row of rows) {
    const name = row.fundName?.trim();
    if (name) result.set(row.id, name);
  }
  return result;
}

async function findLocalExchangeFundName(client: TxClient, householdId: string, market: string, fundCode: string) {
  const holding = await client.exchangeFundHolding.findFirst({
    where: { householdId, market, fundCode, fundName: { not: null } },
    orderBy: { updatedAt: "desc" },
    select: { fundName: true },
  });
  if (hasUsableFundName(holding?.fundName, fundCode)) return String(holding?.fundName).trim();

  const transaction = await client.exchangeFundTransaction.findFirst({
    where: { householdId, market, fundCode, deletedAt: null, fundName: { not: null } },
    orderBy: [{ tradeDate: "desc" }, { updatedAt: "desc" }],
    select: { fundName: true },
  });
  if (hasUsableFundName(transaction?.fundName, fundCode)) return String(transaction?.fundName).trim();

  return null;
}

function toLookupItem(security: {
  id: string;
  market: string;
  fundCode: string;
  fundName: string | null;
  variant: ExchangeFundVariant;
  currency: string | null;
  exchange: string | null;
}): ExchangeFundSecurityLookupItem {
  return {
    id: security.id,
    market: security.market,
    fundCode: security.fundCode,
    fundName: security.fundName,
    variant: security.variant,
    currency: security.currency,
    exchange: security.exchange,
  };
}

export async function resolveOrCreateExchangeFundSecurity(
  client: TxClient,
  params: {
    householdId: string;
    market: string;
    fundCode: string;
    fundName?: string | null;
    variant?: ExchangeFundVariant | null;
    currency?: string | null;
    exchange?: string | null;
  },
) {
  const market = normalizeExchangeFundMarket(params.market);
  const fundCode = normalizeExchangeFundCode(params.fundCode);
  const explicitFundName = normalizeUsableExchangeFundName(params.fundName, fundCode);
  const explicitCurrency = String(params.currency ?? "").trim().toUpperCase();
  const explicitExchange = String(params.exchange ?? "").trim().toUpperCase();

  if (!fundCode) throw new Error("Exchange fund code is required");

  const existing = await client.exchangeFundSecurity.findUnique({
    where: {
      householdId_market_fundCode: {
        householdId: params.householdId,
        market,
        fundCode,
      },
    },
  });

  const explicitNameUsable = Boolean(explicitFundName);
  const storedNameUsable = Boolean(existing?.fundName && existing.fundName !== fundCode);
  const shouldQueryIdentity = !explicitNameUsable && !storedNameUsable;
  const identity = shouldQueryIdentity ? await queryStockIdentity(market, fundCode) : null;
  const fundName = explicitFundName || identity?.stockName || existing?.fundName || fundCode;
  const currency = explicitCurrency || identity?.currency || existing?.currency || defaultExchangeFundCurrencyForMarket(market);
  const exchange = explicitExchange || identity?.exchange || existing?.exchange || inferExchangeFundExchange(market, fundCode);
  const variant = params.variant || existing?.variant || inferExchangeFundVariant(market, fundCode);

  if (existing) {
    return client.exchangeFundSecurity.update({
      where: { id: existing.id },
      data: { fundName, currency, exchange, variant, isActive: true },
    });
  }

  try {
    return await client.exchangeFundSecurity.create({
      data: {
        householdId: params.householdId,
        market,
        fundCode,
        fundName,
        variant,
        currency,
        exchange,
      },
    });
  } catch (error) {
    if (!isUniqueConstraintError(error)) throw error;
    const createdByConcurrentLookup = await client.exchangeFundSecurity.findUnique({
      where: {
        householdId_market_fundCode: {
          householdId: params.householdId,
          market,
          fundCode,
        },
      },
    });
    if (!createdByConcurrentLookup) throw error;
    return client.exchangeFundSecurity.update({
      where: { id: createdByConcurrentLookup.id },
      data: {
        fundName: explicitFundName || identity?.stockName || createdByConcurrentLookup.fundName || fundCode,
        currency: explicitCurrency || identity?.currency || createdByConcurrentLookup.currency || defaultExchangeFundCurrencyForMarket(market),
        exchange: explicitExchange || identity?.exchange || createdByConcurrentLookup.exchange || inferExchangeFundExchange(market, fundCode),
        variant: params.variant || createdByConcurrentLookup.variant || inferExchangeFundVariant(market, fundCode),
        isActive: true,
      },
    });
  }
}

export async function getExchangeFundSecurityByCode(
  client: TxClient,
  params: {
    householdId: string;
    market?: string;
    fundCode: string;
    localOnly?: boolean;
  },
): Promise<ExchangeFundSecurityLookupItem | null> {
  const fundCode = normalizeExchangeFundCode(params.fundCode);
  const market = params.market ? normalizeExchangeFundMarket(params.market) : inferExchangeFundMarketFromCode(fundCode);
  if (!fundCode) return null;

  let security = await client.exchangeFundSecurity.findFirst({
    where: { householdId: params.householdId, market, fundCode, isActive: true },
  });

  if (!hasUsableFundName(security?.fundName, fundCode)) {
    const localName = await findLocalExchangeFundName(client, params.householdId, market, fundCode);
    if (localName) {
      security = await resolveOrCreateExchangeFundSecurity(client, {
        householdId: params.householdId,
        market,
        fundCode,
        fundName: localName,
        currency: security?.currency,
        exchange: security?.exchange,
        variant: security?.variant,
      });
    }
  }

  if (!hasUsableFundName(security?.fundName, fundCode) && !params.localOnly) {
    const identity = await queryStockIdentity(market, fundCode);
    if (identity?.stockName && identity.stockName !== fundCode) {
      security = await resolveOrCreateExchangeFundSecurity(client, {
        householdId: params.householdId,
        market: identity.market,
        fundCode: identity.stockCode,
        fundName: identity.stockName,
        currency: identity.currency,
        exchange: identity.exchange,
        variant: security?.variant,
      });
    }
  }

  return security ? toLookupItem(security) : null;
}
