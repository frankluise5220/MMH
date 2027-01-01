-- Disposable projections, never an input to a financial calculation. The same
-- migration is installed after Docker db push, which cannot create triggers.
CREATE TABLE IF NOT EXISTS "ReportSnapshot" (
  scope TEXT NOT NULL, slot TEXT NOT NULL, value TEXT NOT NULL,
  PRIMARY KEY (scope, slot)
);

-- Touch both sides of a move. Keep only one marker per affected month, not
-- one record per change. The transaction date controls cash flow; posting and
-- arrival can affect balance history earlier or later than that date.
CREATE OR REPLACE FUNCTION mmh_report_change() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  r record;
  owner_id text;
  marker text;
  slots text[];
  revision text := txid_current()::text;
BEGIN
  IF TG_LEVEL = 'STATEMENT' THEN
    INSERT INTO "ReportSnapshot" VALUES ('', 'market', revision)
    ON CONFLICT (scope, slot) DO UPDATE SET value = excluded.value
    WHERE "ReportSnapshot".value <> excluded.value;
    RETURN NULL;
  END IF;
  FOR i IN 1..2 LOOP
    IF i = 1 THEN
      CONTINUE WHEN TG_OP = 'INSERT';
      r := OLD;
    ELSE
      CONTINUE WHEN TG_OP = 'DELETE';
      r := NEW;
    END IF;
    slots := ARRAY['ledger'];
    CASE TG_TABLE_NAME
      WHEN 'Household' THEN
        owner_id := r.id;
        IF TG_OP = 'DELETE' THEN
          DELETE FROM "ReportSnapshot" WHERE scope = owner_id;
          RETURN NULL;
        END IF;
      WHEN 'CreditCardCycle' THEN
        SELECT "householdId" INTO owner_id FROM "Account" WHERE id = r."accountId";
      WHEN 'fund_transaction_cash_flows' THEN
        SELECT "householdId" INTO owner_id FROM fund_transactions WHERE id = r."fundTransactionId";
      WHEN 'transactions' THEN
        owner_id := r."householdId";
        slots := ARRAY['m:' || to_char(r.date, 'YYYY-MM'),
                       'm:' || to_char(r."postedAt", 'YYYY-MM'),
                       'm:' || to_char(r."fundArrivalDate", 'YYYY-MM')];
      ELSE owner_id := r."householdId";
    END CASE;
    CONTINUE WHEN owner_id IS NULL;
    FOR marker IN SELECT DISTINCT s FROM unnest(slots) s WHERE s IS NOT NULL ORDER BY s LOOP
      INSERT INTO "ReportSnapshot" VALUES (owner_id, marker, revision)
      ON CONFLICT (scope, slot) DO UPDATE SET value = excluded.value
      WHERE "ReportSnapshot".value <> excluded.value;
    END LOOP;
  END LOOP;
  RETURN NULL;
END $$;

DO $$
DECLARE
  t text;
  mode text;
  events text;
  installed boolean := false;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'Household','HouseholdPreference','Account','transactions','CreditCardCycle',
    'FxRate','FxConversion','fund_transactions','fund_transaction_cash_flows',
    'wealth_transactions','WealthProduct','stock_transactions','property_assets',
    'property_valuations','property_transactions','entry_business_links',
    'deposit_transactions','precious_metal_transactions','InsuranceProduct',
    'insurance_transactions','FundNavCache','FundProfile','stock_price_cache'
  ] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = format('%I', t)::regclass AND tgname = 'mmh_report_change_v1') THEN
      mode := CASE WHEN t IN ('FundNavCache','FundProfile','stock_price_cache') THEN 'STATEMENT' ELSE 'ROW' END;
      events := 'INSERT OR DELETE OR UPDATE';
      IF t = 'Account' THEN
        events := events || ' OF id, "householdId", name, kind, currency, "isActive", "isPlaceholder", "investProductType", "billingDayTxPeriod", "costBasisMethod", "fundUnitsDecimals", "tradingCalendar"';
      END IF;
      EXECUTE format('CREATE TRIGGER mmh_report_change_v1 AFTER %s ON %I FOR EACH %s EXECUTE FUNCTION mmh_report_change()', events, t, mode);
      installed := true;
    END IF;
  END LOOP;
  IF installed OR NOT EXISTS (SELECT 1 FROM "ReportSnapshot" WHERE scope = '' AND slot = 'epoch') THEN
    INSERT INTO "ReportSnapshot" VALUES ('', 'epoch', txid_current()::text)
    ON CONFLICT (scope, slot) DO UPDATE SET value = excluded.value;
  END IF;
END $$;
