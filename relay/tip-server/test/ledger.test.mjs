import assert from "node:assert/strict";
import test from "node:test";

import { decodeStatementBytes, importLedgerEntries, parseAmountCents, parseStatementInput, parseStatementText, parseStatementTime } from "../src/ledger.mjs";
import { alipayCsv, testDatabase } from "./helpers.mjs";

test("parses an Alipay export with title rows, quoting and non-income rows", () => {
  const entries = parseStatementText(alipayCsv());
  assert.equal(entries.length, 1);
  const [entry] = entries;
  assert.equal(entry.amountCents, 1991);
  assert.equal(entry.memo, "感谢, 支持");
  assert.equal(entry.counterparty, "张三");
  assert.equal(entry.externalId, "2026112922001");
  assert.equal(entry.paidAt, Date.UTC(2026, 10, 29, 4, 0, 5));
});

test("treats Alipay timestamps as Beijing time", () => {
  assert.equal(parseStatementTime("2026-11-29 12:00:00"), Date.UTC(2026, 10, 29, 4, 0, 0));
  assert.equal(parseStatementTime("2026/11/29 00:10"), Date.UTC(2026, 10, 28, 16, 10, 0));
  assert.equal(parseStatementTime("2026-11-29T04:00:00Z"), Date.UTC(2026, 10, 29, 4, 0, 0));
  assert.equal(parseStatementTime(""), null);
});

test("parses amounts with currency symbols and thousands separators", () => {
  assert.equal(parseAmountCents("¥1,234.56"), 123456);
  assert.equal(parseAmountCents("19.9"), 1990);
  assert.equal(parseAmountCents(""), null);
  assert.equal(parseAmountCents("0.00"), null);
});

test("strips a UTF-8 BOM and falls back to GBK for legacy exports", () => {
  const bom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("金额", "utf8")]);
  assert.equal(decodeStatementBytes(bom), "金额");

  let gbkBytes = null;
  try {
    new TextDecoder("gbk");
    // 金额 encoded as GBK
    gbkBytes = Buffer.from([0xbd, 0xf0, 0xb6, 0xee]);
  } catch {
    gbkBytes = null;
  }
  if (gbkBytes) assert.equal(decodeStatementBytes(gbkBytes), "金额");
});

test("importing the same export twice does not duplicate entries", () => {
  const db = testDatabase();
  const entries = parseStatementText(alipayCsv());
  const first = importLedgerEntries(db, entries, { now: 1_800_000_000_000 });
  const second = importLedgerEntries(db, entries, { now: 1_800_000_001_000 });
  assert.deepEqual(first, { inserted: 1, duplicated: 0 });
  assert.deepEqual(second, { inserted: 0, duplicated: 1 });
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM ledger_entries").get().count, 1);
});

test("accepts structured JSON entries with explicit cents", () => {
  const entries = parseStatementInput([
    { externalId: "abc", amountCents: 2991, paidAt: Date.UTC(2026, 10, 29, 4, 0, 0), memo: "mail@example.com" },
  ]);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].amountCents, 2991);
  assert.equal(entries[0].externalId, "abc");
});
