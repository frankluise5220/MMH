-- 场内基金（ETF / LOF / 封闭式 / 公募 REITs）成为独立投资账户类型，数据模型与股票分离。
-- 账户维度：Account.investProductType = 'exchange_fund'
-- 证券主数据/交易/持仓/行情缓存四张表独立，互不混用股票表。
ALTER TYPE "FundProductType" ADD VALUE IF NOT EXISTS 'exchange_fund';
ALTER TYPE "EntryBusinessType" ADD VALUE IF NOT EXISTS 'exchange_fund';

DO $$ BEGIN
  CREATE TYPE "ExchangeFundVariant" AS ENUM ('etf', 'lof', 'closed_end', 'reit');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE "ExchangeFundAction" AS ENUM ('buy', 'sell', 'dividend', 'split_share', 'merge_share');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE TABLE IF NOT EXISTS "exchange_fund_securities" (
  "id" TEXT NOT NULL,
  "householdId" TEXT NOT NULL,
  "market" TEXT NOT NULL,
  "fundCode" TEXT NOT NULL,
  "fundName" TEXT NOT NULL,
  "variant" "ExchangeFundVariant" NOT NULL DEFAULT 'etf',
  "currency" TEXT NOT NULL DEFAULT 'CNY',
  "exchange" TEXT,
  "isActive" BOOLEAN NOT NULL DEFAULT true,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "exchange_fund_securities_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "exchange_fund_securities_householdId_market_fundCode_key" ON "exchange_fund_securities"("householdId", "market", "fundCode");
CREATE INDEX IF NOT EXISTS "exchange_fund_securities_householdId_fundName_idx" ON "exchange_fund_securities"("householdId", "fundName");
CREATE INDEX IF NOT EXISTS "exchange_fund_securities_market_fundCode_idx" ON "exchange_fund_securities"("market", "fundCode");

CREATE TABLE IF NOT EXISTS "exchange_fund_holdings" (
  "id" TEXT NOT NULL,
  "householdId" TEXT NOT NULL,
  "accountId" TEXT NOT NULL,
  "securityId" TEXT NOT NULL,
  "market" TEXT NOT NULL,
  "fundCode" TEXT NOT NULL,
  "fundName" TEXT,
  "variant" "ExchangeFundVariant" NOT NULL DEFAULT 'etf',
  "quantity" DECIMAL(20,6) NOT NULL DEFAULT 0,
  "avgCost" DECIMAL(20,6) NOT NULL DEFAULT 0,
  "cost" DECIMAL(18,2) NOT NULL DEFAULT 0,
  "latestPrice" DECIMAL(20,6),
  "latestPriceDate" TIMESTAMP(3),
  "marketValue" DECIMAL(18,2) NOT NULL DEFAULT 0,
  "historicalProfit" DECIMAL(18,2) NOT NULL DEFAULT 0,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "exchange_fund_holdings_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "exchange_fund_holdings_accountId_securityId_key" ON "exchange_fund_holdings"("accountId", "securityId");
CREATE INDEX IF NOT EXISTS "exchange_fund_holdings_householdId_accountId_idx" ON "exchange_fund_holdings"("householdId", "accountId");
CREATE INDEX IF NOT EXISTS "exchange_fund_holdings_accountId_idx" ON "exchange_fund_holdings"("accountId");
CREATE INDEX IF NOT EXISTS "exchange_fund_holdings_securityId_idx" ON "exchange_fund_holdings"("securityId");
CREATE INDEX IF NOT EXISTS "exchange_fund_holdings_market_fundCode_idx" ON "exchange_fund_holdings"("market", "fundCode");

CREATE TABLE IF NOT EXISTS "exchange_fund_transactions" (
  "id" TEXT NOT NULL,
  "householdId" TEXT NOT NULL,
  "fundAccountId" TEXT NOT NULL,
  "cashAccountId" TEXT,
  "cashEntryId" TEXT,
  "securityId" TEXT,
  "market" TEXT NOT NULL,
  "fundCode" TEXT NOT NULL,
  "fundName" TEXT,
  "variant" "ExchangeFundVariant" NOT NULL DEFAULT 'etf',
  "action" "ExchangeFundAction" NOT NULL,
  "source" TEXT DEFAULT 'manual',
  "entryOrigin" TEXT DEFAULT 'manual',
  "tradeDate" TIMESTAMP(3) NOT NULL,
  "settleDate" TIMESTAMP(3),
  "grossAmount" DECIMAL(18,2) NOT NULL,
  "netAmount" DECIMAL(18,2),
  "quantity" DECIMAL(20,6),
  "price" DECIMAL(20,6),
  "fee" DECIMAL(18,2),
  "commission" DECIMAL(18,2),
  "stampTax" DECIMAL(18,2),
  "transferFee" DECIMAL(18,2),
  "otherFee" DECIMAL(18,2),
  "realizedProfit" DECIMAL(18,2),
  "note" TEXT,
  "deletedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "exchange_fund_transactions_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "exchange_fund_transactions_cashEntryId_key" ON "exchange_fund_transactions"("cashEntryId");
CREATE INDEX IF NOT EXISTS "exchange_fund_transactions_householdId_fundAccountId_fundCode_idx" ON "exchange_fund_transactions"("householdId", "fundAccountId", "fundCode");
CREATE INDEX IF NOT EXISTS "exchange_fund_transactions_cashEntryId_idx" ON "exchange_fund_transactions"("cashEntryId");
CREATE INDEX IF NOT EXISTS "exchange_fund_transactions_fundAccountId_tradeDate_idx" ON "exchange_fund_transactions"("fundAccountId", "tradeDate");
CREATE INDEX IF NOT EXISTS "exchange_fund_transactions_deletedAt_idx" ON "exchange_fund_transactions"("deletedAt");

CREATE TABLE IF NOT EXISTS "exchange_fund_price_cache" (
  "id" TEXT NOT NULL,
  "securityId" TEXT,
  "market" TEXT NOT NULL,
  "fundCode" TEXT NOT NULL,
  "priceDate" TIMESTAMP(3) NOT NULL,
  "closePrice" DECIMAL(20,6) NOT NULL,
  "currency" TEXT NOT NULL DEFAULT 'CNY',
  "source" TEXT NOT NULL DEFAULT 'manual',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "exchange_fund_price_cache_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "exchange_fund_price_cache_market_fundCode_priceDate_key" ON "exchange_fund_price_cache"("market", "fundCode", "priceDate");
CREATE INDEX IF NOT EXISTS "exchange_fund_price_cache_securityId_priceDate_idx" ON "exchange_fund_price_cache"("securityId", "priceDate");
CREATE INDEX IF NOT EXISTS "exchange_fund_price_cache_priceDate_idx" ON "exchange_fund_price_cache"("priceDate");

ALTER TABLE "entry_business_links" ADD COLUMN IF NOT EXISTS "exchangeFundTransactionId" TEXT;
CREATE INDEX IF NOT EXISTS "entry_business_links_exchangeFundTransactionId_idx" ON "entry_business_links"("exchangeFundTransactionId");
