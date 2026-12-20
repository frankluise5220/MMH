import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { migrateIntentsSchema } from "../src/db.mjs";

/**
 * Databases created before the Afdian channel existed have no channel columns
 * and an amount index that also covers Afdian intents. Migration must add the
 * columns and narrow the index instead of failing or keeping the old
 * constraint, and existing rows must stay on the Alipay channel.
 */
test("migrates a pre-Afdian intents table in place", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(`
      CREATE TABLE intents (
        id TEXT PRIMARY KEY,
        base_cents INTEGER NOT NULL,
        payable_cents INTEGER NOT NULL,
        tier TEXT NOT NULL,
        email TEXT,
        status TEXT NOT NULL,
        source TEXT,
        note TEXT,
        client_ip TEXT,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        claimed_at INTEGER,
        confirmed_at INTEGER,
        ledger_entry_id TEXT
      );
      CREATE UNIQUE INDEX intents_active_amount
        ON intents(payable_cents)
        WHERE status IN ('pending', 'claimed');
      INSERT INTO intents
        (id, base_cents, payable_cents, tier, status, created_at, expires_at, updated_at)
      VALUES ('legacy-1', 1990, 1997, '19.90', 'pending', 1, 2, 1);
    `);

    migrateIntentsSchema(db);

    const columns = db.prepare("PRAGMA table_info(intents)").all().map((row) => row.name);
    assert.ok(columns.includes("channel"));
    assert.ok(columns.includes("afdian_order_id"));
    assert.ok(columns.includes("afdian_remark"));

    const legacy = db.prepare("SELECT * FROM intents WHERE id = 'legacy-1'").get();
    assert.equal(legacy.channel, "alipay");

    const index = db
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'intents_active_amount'")
      .get();
    assert.match(index.sql, /channel = 'alipay'/);

    assert.ok(
      db
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'intents_afdian_order'")
        .get(),
    );

    // Two Afdian intents may share a price after migration; an Alipay intent
    // still must not reuse a live Alipay amount.
    db.prepare(
      "INSERT INTO intents (id, base_cents, payable_cents, tier, status, channel, created_at, expires_at, updated_at) VALUES ('a1', 1990, 1990, '19.90', 'pending', 'afdian', 1, 2, 1)",
    ).run();
    db.prepare(
      "INSERT INTO intents (id, base_cents, payable_cents, tier, status, channel, created_at, expires_at, updated_at) VALUES ('a2', 1990, 1990, '19.90', 'pending', 'afdian', 1, 2, 1)",
    ).run();
    assert.throws(() =>
      db
        .prepare(
          "INSERT INTO intents (id, base_cents, payable_cents, tier, status, channel, created_at, expires_at, updated_at) VALUES ('b1', 1990, 1997, '19.90', 'pending', 'alipay', 1, 2, 1)",
        )
        .run(),
    );
  } finally {
    db.close();
  }
});
