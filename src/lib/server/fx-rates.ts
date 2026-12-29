import { prisma } from "@/lib/db/prisma";
import { normalizeCurrency } from "@/lib/currency";
import { toNumber } from "@/lib/date-utils";

const FX_RATE_SOURCE = "frankfurter";
// 外部汇率源（frankfurter）每天只更新一次，10 分钟内重复取同一货币对直接复用内存结果，
// 避免每次点「获取汇率」都重新握手外网（实测 TLS 往返 1-3 秒，旧域名还会多一跳 301 重定向）。
const FX_EXTERNAL_TTL_MS = 10 * 60 * 1000;
type ExternalRate = { rate: number; rateDate: string; source: string };
const externalRateCache = new Map<string, { value: ExternalRate; fetchedAt: number }>();
const externalRateInflight = new Map<string, Promise<ExternalRate | null>>();

function dateOnlyUtc(value = new Date()) {
  return new Date(Date.UTC(value.getUTCFullYear(), value.getUTCMonth(), value.getUTCDate()));
}

function ymd(date: Date) {
  return date.toISOString().slice(0, 10);
}

function parseRate(value: unknown) {
  const rate = Number(value);
  return Number.isFinite(rate) && rate > 0 ? rate : null;
}

type CurrencyAmount = {
  amount: number;
  currency?: string | null;
};

export type ConversionRate = {
  fromCurrency: string;
  toCurrency: string;
  rate: number | null;
  rateDate: string | null;
  source: string | null;
  missing: boolean;
  refreshed?: boolean;
};

export async function getHouseholdBaseCurrency(householdId: string) {
  const household = await prisma.household.findUnique({
    where: { id: householdId },
    select: { baseCurrency: true },
  });
  return normalizeCurrency(household?.baseCurrency);
}

async function fetchExternalRate(fromCurrency: string, toCurrency: string): Promise<ExternalRate | null> {
  const from = normalizeCurrency(fromCurrency);
  const to = normalizeCurrency(toCurrency);
  if (from === to) {
    return { rate: 1, rateDate: ymd(dateOnlyUtc()), source: "same_currency" };
  }

  const key = `${from}->${to}`;
  const cached = externalRateCache.get(key);
  if (cached && Date.now() - cached.fetchedAt < FX_EXTERNAL_TTL_MS) {
    return cached.value;
  }
  const inflight = externalRateInflight.get(key);
  if (inflight) return inflight;

  const task = (async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6000);
    try {
      // 直连 api.frankfurter.dev：旧 api.frankfurter.app 会 301 跳到新域名，多一次 TLS 握手。
      const url = `https://api.frankfurter.dev/v1/latest?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`;
      const response = await fetch(url, { cache: "no-store", signal: controller.signal });
      if (!response.ok) return null;
      const data = await response.json().catch(() => null);
      const rate = parseRate(data?.rates?.[to]);
      const dateText = typeof data?.date === "string" ? data.date : ymd(dateOnlyUtc());
      if (!rate) return null;
      const value: ExternalRate = { rate, rateDate: dateText, source: FX_RATE_SOURCE };
      externalRateCache.set(key, { value, fetchedAt: Date.now() });
      return value;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
      externalRateInflight.delete(key);
    }
  })();
  externalRateInflight.set(key, task);
  return task;
}

async function getLatestFxConversionRate(params: {
  householdId: string;
  fromCurrency: string;
  toCurrency: string;
}): Promise<ConversionRate | null> {
  const fromCurrency = normalizeCurrency(params.fromCurrency);
  const toCurrency = normalizeCurrency(params.toCurrency);
  const row = await prisma.fxConversion.findFirst({
    where: {
      householdId: params.householdId,
      OR: [
        { fromCurrency, toCurrency },
        { fromCurrency: toCurrency, toCurrency: fromCurrency },
      ],
    },
    select: {
      date: true,
      fromCurrency: true,
      toCurrency: true,
      fromAmount: true,
      toAmount: true,
      exchangeRate: true,
    },
    orderBy: [{ date: "desc" }, { updatedAt: "desc" }],
  });
  if (!row) return null;

  const rowFromCurrency = normalizeCurrency(row.fromCurrency);
  const rowToCurrency = normalizeCurrency(row.toCurrency);
  const directRate = toNumber(row.exchangeRate);
  const fromAmount = toNumber(row.fromAmount);
  const toAmount = toNumber(row.toAmount);
  const rate = rowFromCurrency === fromCurrency && rowToCurrency === toCurrency
    ? directRate
    : fromAmount > 0 && toAmount > 0
      ? fromAmount / toAmount
      : directRate > 0
        ? 1 / directRate
        : null;
  if (!rate || !Number.isFinite(rate) || rate <= 0) return null;
  return {
    fromCurrency,
    toCurrency,
    rate,
    rateDate: ymd(row.date),
    source: "fx_conversion",
    missing: false,
  };
}

export async function setFxRate(params: {
  householdId: string;
  fromCurrency: string;
  toCurrency: string;
  rate: number;
  rateDate?: Date | string | null;
  source?: string;
}) {
  const fromCurrency = normalizeCurrency(params.fromCurrency);
  const toCurrency = normalizeCurrency(params.toCurrency);
  const rate = parseRate(params.rate);
  if (!rate) throw new Error("汇率不正确");
  const rateDate = typeof params.rateDate === "string"
    ? dateOnlyUtc(new Date(params.rateDate))
    : params.rateDate instanceof Date
      ? dateOnlyUtc(params.rateDate)
      : dateOnlyUtc();
  return prisma.fxRate.upsert({
    where: {
      householdId_baseCurrency_quoteCurrency_rateDate: {
        householdId: params.householdId,
        baseCurrency: fromCurrency,
        quoteCurrency: toCurrency,
        rateDate,
      },
    },
    create: {
      householdId: params.householdId,
      baseCurrency: fromCurrency,
      quoteCurrency: toCurrency,
      rate,
      rateDate,
      source: params.source ?? "manual",
    },
    update: {
      rate,
      source: params.source ?? "manual",
    },
  });
}

export async function getConversionRate(params: {
  householdId: string;
  fromCurrency: string;
  toCurrency: string;
  refreshMissing?: boolean;
  forceRefresh?: boolean;
}): Promise<ConversionRate> {
  const fromCurrency = normalizeCurrency(params.fromCurrency);
  const toCurrency = normalizeCurrency(params.toCurrency);
  if (fromCurrency === toCurrency) {
    return { fromCurrency, toCurrency, rate: 1, rateDate: ymd(dateOnlyUtc()), source: "same_currency", missing: false };
  }

  if (params.forceRefresh) {
    const external = await fetchExternalRate(fromCurrency, toCurrency);
    if (external) {
      const row = await setFxRate({
        householdId: params.householdId,
        fromCurrency,
        toCurrency,
        rate: external.rate,
        rateDate: external.rateDate,
        source: external.source,
      });
      return {
        fromCurrency,
        toCurrency,
        rate: toNumber(row.rate),
        rateDate: ymd(row.rateDate),
        source: row.source,
        missing: false,
        refreshed: true,
      };
    }
  }

  const cached = await prisma.fxRate.findFirst({
    where: {
      householdId: params.householdId,
      baseCurrency: fromCurrency,
      quoteCurrency: toCurrency,
    },
    orderBy: [{ rateDate: "desc" }, { updatedAt: "desc" }],
  });
  if (cached) {
    return {
      fromCurrency,
      toCurrency,
      rate: toNumber(cached.rate),
      rateDate: ymd(cached.rateDate),
      source: cached.source,
      missing: false,
      refreshed: false,
    };
  }

  const conversionRate = await getLatestFxConversionRate({
    householdId: params.householdId,
    fromCurrency,
    toCurrency,
  });
  if (conversionRate) return conversionRate;

  if (params.refreshMissing) {
    const external = await fetchExternalRate(fromCurrency, toCurrency);
    if (external) {
      const row = await setFxRate({
        householdId: params.householdId,
        fromCurrency,
        toCurrency,
        rate: external.rate,
        rateDate: external.rateDate,
        source: external.source,
      });
      return {
        fromCurrency,
        toCurrency,
        rate: toNumber(row.rate),
        rateDate: ymd(row.rateDate),
        source: row.source,
        missing: false,
      };
    }
  }

  return { fromCurrency, toCurrency, rate: null, rateDate: null, source: null, missing: true };
}


type FxConverter = {
  baseCurrency: string;
  /** Restate an amount into the base currency; null when no rate is available (never 1:1). */
  convert: (amount: number, currency?: string | null) => number | null;
  /** Same as convert, but missing-rate amounts collapse to 0 so they stay out of totals. */
  convertForTotal: (amount: number, currency?: string | null) => number;
  rateOf: (currency?: string | null) => ConversionRate | null;
  isMissing: (currency?: string | null) => boolean;
  missingCurrencies: string[];
};

/**
 * Build a converter that restates amounts into the household base currency.
 *
 * Overview numbers sit side by side and are summed into one net worth, so they have to
 * share a currency. Accounts keep their own currency, so every balance is converted with
 * the household FX rate. When a rate is missing the amount is reported as `null` and kept
 * out of the totals instead of being silently treated as if 1 unit equalled 1 unit.
 */
export async function buildFxConverter(householdId: string, currencies: Iterable<string | null | undefined>): Promise<FxConverter> {
  const baseCurrency = await getHouseholdBaseCurrency(householdId);
  const sources = Array.from(new Set(Array.from(currencies).map((currency) => normalizeCurrency(currency))));
  const rateRows = await Promise.all(
    sources.map((fromCurrency) =>
      getConversionRate({ householdId, fromCurrency, toCurrency: baseCurrency, refreshMissing: true }),
    ),
  );
  const rateByCurrency = new Map(rateRows.map((row) => [row.fromCurrency, row]));

  const rateOf = (currency?: string | null) => {
    const from = normalizeCurrency(currency);
    if (from === baseCurrency) {
      return { fromCurrency: from, toCurrency: baseCurrency, rate: 1, rateDate: null, source: "same_currency", missing: false } satisfies ConversionRate;
    }
    const row = rateByCurrency.get(from);
    if (!row || row.rate == null || !Number.isFinite(row.rate)) return null;
    return row;
  };

  const convert = (amount: number, currency?: string | null) => {
    const rate = rateOf(currency)?.rate;
    return rate == null ? null : amount * rate;
  };

  return {
    baseCurrency,
    convert,
    convertForTotal: (amount, currency) => convert(amount, currency) ?? 0,
    rateOf,
    isMissing: (currency?: string | null) => rateOf(currency) == null,
    missingCurrencies: Array.from(new Set(rateRows.filter((row) => row.rate == null).map((row) => row.fromCurrency))),
  };
}

export async function convertCurrencyAmounts(params: {
  householdId: string;
  amounts: CurrencyAmount[];
  toCurrency: string;
  refreshMissing?: boolean;
}) {
  const toCurrency = normalizeCurrency(params.toCurrency);
  const sourceCurrencies = Array.from(new Set(params.amounts.map((item) => normalizeCurrency(item.currency))));
  const rates = new Map<string, ConversionRate>();
  const rateRows = await Promise.all(sourceCurrencies.map((source) => getConversionRate({
      householdId: params.householdId,
      fromCurrency: source,
      toCurrency,
      refreshMissing: params.refreshMissing,
    })));
  for (const rate of rateRows) {
    rates.set(rate.fromCurrency, rate);
  }

  return sumCurrencyAmounts(params.amounts, toCurrency, rates);
}

export function sumCurrencyAmounts(
  amounts: readonly CurrencyAmount[],
  toCurrency: string,
  rates: ReadonlyMap<string, ConversionRate>,
) {
  let total = 0;
  const missingCurrencies: string[] = [];
  for (const item of amounts) {
    const source = normalizeCurrency(item.currency);
    const rate = rates.get(source);
    if (!rate || rate.rate == null) {
      if (!missingCurrencies.includes(source)) missingCurrencies.push(source);
      continue;
    }
    total += item.amount * rate.rate;
  }

  return {
    total,
    toCurrency,
    rates: Array.from(rates.values()),
    missingCurrencies,
  };
}
