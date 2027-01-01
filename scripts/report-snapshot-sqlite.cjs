// Serialized into both native initialization scripts. Run after table rebuilds
// so an upgrade cannot leave the marker enabled with missing triggers.
module.exports = function installReportTriggers(db) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='ReportSnapshot'").get()) return;
  const ledger = [
    'Household', 'HouseholdPreference', 'Account', 'transactions', 'CreditCardCycle',
    'FxRate', 'FxConversion', 'fund_transactions', 'fund_transaction_cash_flows',
    'wealth_transactions', 'WealthProduct', 'stock_transactions', 'property_assets',
    'property_valuations', 'property_transactions', 'entry_business_links',
    'deposit_transactions', 'precious_metal_transactions', 'InsuranceProduct', 'insurance_transactions',
  ];
  const market = ['FundNavCache', 'FundProfile', 'stock_price_cache'];
  function touch(scope, slot) {
    return `INSERT INTO ReportSnapshot(scope,slot,value)
      SELECT ${scope}, ${slot}, hex(randomblob(16)) WHERE (${scope}) IS NOT NULL AND (${slot}) IS NOT NULL
      ON CONFLICT(scope,slot) DO UPDATE SET value=excluded.value;`;
  }
  function change(table, side) {
    if (market.includes(table)) return touch("''", "'market'");
    if (table === 'Household' && side === 'OLD') return 'DELETE FROM ReportSnapshot WHERE scope=OLD.id;';
    if (table === 'transactions') {
      return ['date', 'postedAt', 'fundArrivalDate'].map(field => {
        const date = `${side}.${field}`;
        // Native databases can contain both epoch milliseconds and ISO timestamps.
        const month = `strftime('%Y-%m', CASE WHEN typeof(${date}) IN ('integer','real') THEN datetime(${date}/1000.0,'unixepoch') ELSE ${date} END)`;
        return touch(`${side}.householdId`, `'m:' || ${month}`);
      }).join('\n');
    }
    const scope = table === 'Household' ? `${side}.id`
      : table === 'CreditCardCycle' ? `(SELECT householdId FROM Account WHERE id=${side}.accountId)`
      : table === 'fund_transaction_cash_flows' ? `(SELECT householdId FROM fund_transactions WHERE id=${side}.fundTransactionId)`
      : `${side}.householdId`;
    return touch(scope, "'ledger'");
  }
  db.transaction(() => {
    const existing = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='trigger'").all().map(row => row.name));
    let installed = false;
    for (const table of [...ledger, ...market]) {
      for (const event of ['INSERT', 'DELETE', 'UPDATE']) {
        const name = `mmh_report_v1_${table}_${event}`;
        if (existing.has(name)) continue;
        const columns = table === 'Account' && event === 'UPDATE'
          ? ' OF id, householdId, name, kind, currency, isActive, isPlaceholder, investProductType, billingDayTxPeriod, costBasisMethod, fundUnitsDecimals, tradingCalendar' : '';
        db.exec(`CREATE TRIGGER "${name}" AFTER ${event}${columns} ON "${table}" BEGIN
          ${event === 'INSERT' ? '' : change(table, 'OLD')}
          ${event === 'DELETE' ? '' : change(table, 'NEW')}
          END;`);
        installed = true;
      }
    }
    if (installed || !db.prepare("SELECT 1 FROM ReportSnapshot WHERE scope='' AND slot='epoch'").get()) {
      db.exec(touch("''", "'epoch'"));
    }
  })();
};
