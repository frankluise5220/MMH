import { createHash } from "node:crypto";

/**
 * Alipay statements exported from the mobile app are usually GBK encoded and
 * wrapped in a few title rows; CSV exported from the web console is UTF-8.
 * Decoding therefore tries UTF-8 first and falls back to GBK, and header
 * detection scans for a row that looks like "金额 + 时间" instead of assuming
 * the first line is the header.
 */
export function decodeStatementBytes(buffer) {
  const bytes = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return bytes.subarray(3).toString("utf8");
  }
  const utf8 = bytes.toString("utf8");
  if (!utf8.includes("\uFFFD")) return utf8;
  try {
    return new TextDecoder("gbk").decode(bytes);
  } catch {
    return utf8;
  }
}

const DELIMITERS = [",", "\t", ";"];

function countOutsideQuotes(line, delimiter) {
  let count = 0;
  let quoted = false;
  for (const char of line) {
    if (char === '"') quoted = !quoted;
    else if (char === delimiter && !quoted) count += 1;
  }
  return count;
}

function detectDelimiter(text) {
  const lines = text.split(/\r?\n/).filter((line) => line.trim()).slice(0, 10);
  let best = ",";
  let bestScore = -1;
  for (const delimiter of DELIMITERS) {
    const score = lines.reduce((sum, line) => sum + countOutsideQuotes(line, delimiter), 0);
    if (score > bestScore) {
      best = delimiter;
      bestScore = score;
    }
  }
  return best;
}

/** Minimal RFC4180-ish reader: handles quoted fields, escaped quotes and CRLF. */
export function parseDelimitedRows(text, delimiter = detectDelimiter(text)) {
  const rows = [];
  let row = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (quoted) {
      if (char === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          quoted = false;
        }
      } else {
        field += char;
      }
      continue;
    }
    if (char === '"') {
      quoted = true;
    } else if (char === delimiter) {
      row.push(field);
      field = "";
    } else if (char === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else if (char === "\r") {
      // handled by the \n branch
    } else {
      field += char;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows.map((cells) => cells.map((cell) => cell.trim())).filter((cells) => cells.some(Boolean));
}

function normalizeHeader(value) {
  return String(value)
    .replace(/[\s\u00a0]+/g, "")
    .replace(/[（]/g, "(")
    .replace(/[）]/g, ")")
    .replace(/[¥￥]/g, "")
    .toLowerCase();
}

const COLUMN_RULES = {
  amount: [
    (h) => h.includes("金额") && !h.includes("退款") && !h.includes("服务费"),
    (h) => h === "amount" || h === "amount(cny)" || h === "amount(cents)",
  ],
  paidAt: [
    (h) => h.includes("付款时间"),
    (h) => h.includes("交易创建时间"),
    (h) => h.includes("交易时间"),
    (h) => h.includes("创建时间"),
    (h) => h === "date" || h === "time" || h === "paidat",
  ],
  direction: [(h) => h.replace("/", "").includes("收支"), (h) => h === "direction"],
  status: [(h) => h.includes("交易状态") || h === "状态" || h === "status"],
  memo: [(h) => h.includes("备注") || h === "memo" || h === "note"],
  counterparty: [(h) => h.includes("交易对方") || h === "counterparty"],
  externalId: [(h) => h.includes("交易号") || h.includes("订单号") || h === "id"],
  product: [(h) => h.includes("商品名称") || h.includes("商品")],
};

function resolveColumns(headerRow) {
  const headers = headerRow.map(normalizeHeader);
  const resolved = {};
  for (const [key, rules] of Object.entries(COLUMN_RULES)) {
    resolved[key] = -1;
    for (const rule of rules) {
      const index = headers.findIndex(rule);
      if (index >= 0) {
        resolved[key] = index;
        break;
      }
    }
  }
  return resolved;
}

function findHeaderRow(rows) {
  for (let i = 0; i < Math.min(rows.length, 20); i += 1) {
    const columns = resolveColumns(rows[i]);
    if (columns.amount >= 0 && (columns.paidAt >= 0 || columns.externalId >= 0)) {
      return { index: i, columns };
    }
  }
  return null;
}

/** "2026-11-29 12:34:56" is Beijing time, not server local time. */
export function parseStatementTime(value) {
  const text = String(value ?? "").trim();
  if (!text) return null;
  if (/(?:[zZ]|[+-]\d{2}:?\d{2})$/.test(text)) {
    const explicit = Date.parse(text);
    return Number.isFinite(explicit) ? explicit : null;
  }
  const match = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?/.exec(text);
  if (match) {
    const [, year, month, day, hour = "0", minute = "0", second = "0"] = match;
    const utc = Date.UTC(
      Number(year),
      Number(month) - 1,
      Number(day),
      Number(hour) - 8,
      Number(minute),
      Number(second),
    );
    return Number.isFinite(utc) ? utc : null;
  }
  const parsed = Date.parse(text);
  return Number.isFinite(parsed) ? parsed : null;
}

export function parseAmountCents(value) {
  const text = String(value ?? "").replace(/[¥￥,\s]/g, "");
  if (!text) return null;
  const numeric = Number(text);
  if (!Number.isFinite(numeric)) return null;
  const cents = Math.round(numeric * 100);
  return cents === 0 ? null : cents;
}

function isIncome(direction) {
  const text = String(direction ?? "").trim().toLowerCase();
  if (!text) return true;
  if (text.includes("不计")) return false;
  return text.includes("收入") || text === "收" || text === "income" || text === "in";
}

function isSettled(status) {
  const text = String(status ?? "").trim().toLowerCase();
  if (!text) return true;
  return (
    text.includes("成功") ||
    text.includes("已收款") ||
    text.includes("完成") ||
    text === "success" ||
    text === "paid" ||
    text === "settled"
  );
}

function syntheticExternalId({ paidAt, amountCents, memo, counterparty }) {
  const digest = createHash("sha256")
    .update(`${paidAt}|${amountCents}|${memo ?? ""}|${counterparty ?? ""}`)
    .digest("hex");
  return `syn-${digest.slice(0, 40)}`;
}

export function parseStatementText(text) {
  const rows = parseDelimitedRows(text);
  const header = findHeaderRow(rows);
  if (!header) {
    throw new Error("Could not find a header row containing an amount column.");
  }
  const { columns } = header;
  const entries = [];
  for (const row of rows.slice(header.index + 1)) {
    const pick = (key) => (columns[key] >= 0 ? row[columns[key]] : undefined);
    const amountCents = parseAmountCents(pick("amount"));
    if (amountCents === null) continue;
    if (!isIncome(pick("direction"))) continue;
    if (!isSettled(pick("status"))) continue;
    const paidAt = parseStatementTime(pick("paidAt"));
    if (paidAt === null) continue;
    const memo = pick("memo")?.trim() || null;
    const counterparty = pick("counterparty")?.trim() || null;
    const externalId =
      pick("externalId")?.trim() || syntheticExternalId({ paidAt, amountCents, memo, counterparty });
    entries.push({
      externalId,
      amountCents: Math.abs(amountCents),
      paidAt,
      memo,
      counterparty,
    });
  }
  return entries;
}

/** Normalizes either a CSV buffer/text or an already structured JSON payload. */
export function parseStatementInput(input) {
  if (Array.isArray(input)) {
    return input.map((item) => {
      const amountCents =
        Number.isFinite(item.amountCents) ? Math.round(item.amountCents) : parseAmountCents(item.amount);
      const paidAt = Number.isFinite(item.paidAt)
        ? Number(item.paidAt)
        : parseStatementTime(item.paidAtIso ?? item.paidAt);
      if (amountCents === null || paidAt === null) {
        throw new Error("Every JSON ledger entry needs amount/amountCents and paidAt/paidAtIso.");
      }
      const memo = item.memo ? String(item.memo).slice(0, 500) : null;
      const counterparty = item.counterparty ? String(item.counterparty).slice(0, 200) : null;
      return {
        externalId:
          (item.externalId && String(item.externalId).slice(0, 120)) ||
          syntheticExternalId({ paidAt, amountCents, memo, counterparty }),
        amountCents: Math.abs(amountCents),
        paidAt,
        memo,
        counterparty,
      };
    });
  }
  const text = Buffer.isBuffer(input) ? decodeStatementBytes(input) : String(input ?? "");
  return parseStatementText(text);
}

/**
 * Idempotent import keyed on the Alipay transaction number, so the same export
 * can be uploaded again without duplicating entries or re-matching old tips.
 */
export function importLedgerEntries(db, entries, { now = Date.now() } = {}) {
  const exists = db.prepare("SELECT id FROM ledger_entries WHERE external_id = ?");
  const insert = db.prepare(
    `INSERT INTO ledger_entries
       (id, external_id, amount_cents, paid_at, memo, counterparty, status, imported_at)
     VALUES (?, ?, ?, ?, ?, ?, 'unmatched', ?)`,
  );
  let inserted = 0;
  let duplicated = 0;
  db.exec("BEGIN");
  try {
    for (const entry of entries) {
      if (exists.get(entry.externalId)) {
        duplicated += 1;
        continue;
      }
      insert.run(
        createHash("sha1").update(entry.externalId).digest("hex").slice(0, 24),
        entry.externalId,
        entry.amountCents,
        entry.paidAt,
        entry.memo,
        entry.counterparty,
        now,
      );
      inserted += 1;
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  return { inserted, duplicated };
}
