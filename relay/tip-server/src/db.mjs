import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

/**
 * Instance-scoped schema for the tip server. Amounts are stored in cents so
 * every comparison stays integer-exact; timestamps are epoch milliseconds.
 *
 * The partial unique index on intents.payable_cents is the hard guarantee that
 * two live tips can never share an amount: matching is by amount, so a shared
 * amount would make the payment ambiguous at import time.
 */
const SCHEMA = `
CREATE TABLE IF NOT EXISTS intents (
  id TEXT PRIMARY KEY,
  base_cents INTEGER NOT NULL CHECK (base_cents > 0),
  payable_cents INTEGER NOT NULL CHECK (payable_cents >= base_cents),
  tier TEXT NOT NULL,
  email TEXT,
  status TEXT NOT NULL CHECK (status IN ('pending', 'claimed', 'confirmed', 'rejected', 'expired')),
  source TEXT,
  note TEXT,
  mmh_user_id TEXT,
  channel TEXT NOT NULL DEFAULT 'alipay',
  afdian_order_id TEXT,
  afdian_remark TEXT,
  client_ip TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  claimed_at INTEGER,
  confirmed_at INTEGER,
  ledger_entry_id TEXT
);

-- MMH-linked intents pay a fixed QR amount and are told apart by memo email,
-- so many live intents may share one amount; they are excluded from this index.
CREATE UNIQUE INDEX IF NOT EXISTS intents_active_amount
  ON intents(payable_cents)
  WHERE status IN ('pending', 'claimed') AND channel = 'alipay' AND mmh_user_id IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS intents_afdian_order
  ON intents(afdian_order_id)
  WHERE afdian_order_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS intents_status_created
  ON intents(status, created_at);

CREATE INDEX IF NOT EXISTS intents_expires
  ON intents(status, expires_at);

CREATE TABLE IF NOT EXISTS ledger_entries (
  id TEXT PRIMARY KEY,
  external_id TEXT NOT NULL UNIQUE,
  amount_cents INTEGER NOT NULL,
  paid_at INTEGER NOT NULL,
  memo TEXT,
  counterparty TEXT,
  status TEXT NOT NULL CHECK (status IN ('unmatched', 'matched', 'ambiguous', 'ignored')),
  intent_id TEXT,
  candidates TEXT,
  imported_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS ledger_entries_status
  ON ledger_entries(status, paid_at);

CREATE TABLE IF NOT EXISTS tip_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  intent_id TEXT,
  entry_id TEXT,
  kind TEXT NOT NULL,
  detail TEXT,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS tip_events_intent
  ON tip_events(intent_id, created_at);
`;

/**
 * Databases created before the Afdian channel existed have an intents table
 * without the channel columns and an amount index that also covers Afdian
 * intents. Both are migrated in place: columns are additive, and the index is
 * recreated only when its definition still lacks the channel predicate.
 */
export function migrateIntentsSchema(db) {
  const columns = new Set(db.prepare("PRAGMA table_info(intents)").all().map((row) => row.name));
  if (!columns.has("channel")) {
    db.exec("ALTER TABLE intents ADD COLUMN channel TEXT NOT NULL DEFAULT 'alipay'");
  }
  if (!columns.has("afdian_order_id")) {
    db.exec("ALTER TABLE intents ADD COLUMN afdian_order_id TEXT");
  }
  if (!columns.has("afdian_remark")) {
    db.exec("ALTER TABLE intents ADD COLUMN afdian_remark TEXT");
  }
  if (!columns.has("mmh_user_id")) {
    db.exec("ALTER TABLE intents ADD COLUMN mmh_user_id TEXT");
  }

  const index = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'intents_active_amount'")
    .get();
  const indexSql = String(index?.sql ?? "");
  if (index && (!indexSql.includes("channel") || !indexSql.includes("mmh_user_id"))) {
    db.exec("DROP INDEX intents_active_amount");
    db.exec(SCHEMA);
  }
}

export function openDatabase(path) {
  if (path !== ":memory:") {
    mkdirSync(dirname(path), { recursive: true });
  }
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA busy_timeout = 5000");
  db.exec(SCHEMA);
  migrateIntentsSchema(db);
  return db;
}

export function logEvent(db, { intentId = null, entryId = null, kind, detail = null, now }) {
  db.prepare(
    "INSERT INTO tip_events (intent_id, entry_id, kind, detail, created_at) VALUES (?, ?, ?, ?, ?)",
  ).run(intentId, entryId, kind, detail, now);
}
