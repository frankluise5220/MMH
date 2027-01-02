/**
 * ICBC credit-card transaction history export ("工商银行历史明细" PDF attachment).
 *
 * Unlike the monthly statement HTML, this export is a tab-delimited table:
 * 入账日期 / 交易卡号 / 收支 / 交易币种 / 交易金额 / 入账币种 / 入账金额 /
 * 账户余额 / 对方户名 / 对方账号 / 摘要 / 交易场所 / 账户.
 *
 * The last "账户" column carries the account tail (e.g. 尾号2758), which may
 * belong to a different bank in the book; the card identity is the 交易卡号
 * column (6222350110510839 -> 0839) and the issuer is ICBC. 收支 借/贷 gives
 * the cash direction for this credit-card view.
 *
 * Pure functions so both the parse route and offline verification can use it.
 */

export type IcbcHistoryDetailParsedItem = {
  rawText: string;
  type: "expense" | "income" | "transfer" | "investment";
  date?: string;
  amount: number;
  outflow?: number;
  inflow?: number;
  account?: string;
  fromAccount?: string;
  toAccount?: string;
  counterparty?: string;
  institution?: string;
  category?: string;
  remark?: string;
  postedDate?: string;
  currency?: string;
  _meta?: {
    institutionName?: string;
    cardNumberMasked?: string;
    statementCurrency?: string;
  };
};

export type IcbcHistoryAliasMatch = (text: string) => {
  counterparty?: string;
  category?: string;
  institution?: string;
};

type IcbcHistoryHeaderIndexes = {
  date: number;
  card: number;
  direction: number;
  currency: number;
  amount: number;
  postingCurrency: number;
  postingAmount: number;
  balance: number;
  counterparty: number;
  counterpartyAccount: number;
  summary: number;
  place: number;
  account: number;
};

function compactText(value: string) {
  return String(value ?? "").replace(/<[^>]+>/g, " ").replace(/\s+/g, "");
}

export function isIcbcHistoryDetailStatement(text: string) {
  const compact = compactText(text);
  if (
    !/入账日期/.test(compact) ||
    !/交易卡号/.test(compact) ||
    !/收支/.test(compact) ||
    !/交易场所/.test(compact)
  ) {
    return false;
  }
  return /(?:中国工商银行|工商银行|ICBC|工银|牡丹)/i.test(text) || /\b62223\d{10,}\b/.test(text);
}

function normalizeHeaderCell(value: string) {
  return String(value ?? "").replace(/\s+/g, "").replace(/[：:]/g, "").trim();
}

function findHeaderIndexes(cells: string[]): IcbcHistoryHeaderIndexes | null {
  const headers = cells.map(normalizeHeaderCell);
  const find = (pattern: RegExp) => headers.findIndex((header) => pattern.test(header));
  const indexes: IcbcHistoryHeaderIndexes = {
    date: find(/^(?:入账日期|入账日)$/),
    card: find(/^交易卡号$/),
    direction: find(/^收支$/),
    currency: find(/^交易币种$/),
    amount: find(/^交易金额$/),
    postingCurrency: find(/^入账币种$/),
    postingAmount: find(/^入账金额$/),
    balance: find(/^账户余额$/),
    counterparty: find(/^对方户名$/),
    counterpartyAccount: find(/^对方账号$/),
    summary: find(/^摘要$/),
    place: find(/^交易场所$/),
    account: find(/^账户$/),
  };
  const required = [indexes.date, indexes.card, indexes.direction, indexes.amount, indexes.place];
  if (required.some((index) => index < 0)) return null;
  return indexes;
}

function normalizeDateTimeCell(value?: string) {
  const raw = String(value ?? "").trim().replace(/\s+/g, " ");
  const match = raw.match(
    /^(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})(?:日)?(?:[ T]+(\d{1,2}):(\d{2})(?::(\d{2}))?)?$/,
  );
  if (!match) return undefined;
  const ymd = `${match[1]}-${match[2].padStart(2, "0")}-${match[3].padStart(2, "0")}`;
  if (!match[4]) return ymd;
  const time = `${match[4].padStart(2, "0")}:${match[5]}${match[6] ? `:${match[6]}` : ""}`;
  return `${ymd} ${time}`;
}

function parseMoney(value?: string) {
  const raw = String(value ?? "")
    .replace(/,/g, "")
    .replace(/[￥¥]/g, "")
    .replace(/\b(?:RMB|CNY|USD|HKD|JPY|EUR|GBP)\b/gi, "")
    .replace(/人民币|美元|港币|港元|日元|欧元|英镑|元/g, "")
    .trim();
  if (!raw) return null;
  const match = raw.match(/^[+-]?\d+(?:\.\d{1,2})?$/);
  if (!match) return null;
  const amount = Number(raw);
  return Number.isFinite(amount) ? amount : null;
}

function normalizeCurrency(value?: string) {
  const raw = String(value ?? "").trim().toUpperCase();
  if (!raw) return undefined;
  if (/^(人民币|RMB|CNY)$/.test(raw)) return "CNY";
  if (/^(美元|USD)$/.test(raw)) return "USD";
  if (/^(港币|港元|HKD)$/.test(raw)) return "HKD";
  if (/^(日元|JPY)$/.test(raw)) return "JPY";
  if (/^(欧元|EUR)$/.test(raw)) return "EUR";
  if (/^(英镑|GBP)$/.test(raw)) return "GBP";
  return raw;
}

function rowCells(line: string) {
  const cells = line.includes("\t") ? line.split("\t") : line.split(/\s{2,}/);
  return cells.map((cell) => cell.trim());
}

export function parseIcbcHistoryDetailStatement(
  text: string,
  aliasMatch: IcbcHistoryAliasMatch,
): IcbcHistoryDetailParsedItem[] {
  if (!isIcbcHistoryDetailStatement(text)) return [];

  const lines = String(text ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const items: IcbcHistoryDetailParsedItem[] = [];
  const seen = new Set<string>();
  let indexes: IcbcHistoryHeaderIndexes | null = null;

  for (const line of lines) {
    const cells = rowCells(line);
    if (!indexes) {
      const detected = findHeaderIndexes(cells);
      if (detected) indexes = detected;
      continue;
    }
    const maxIndex = Math.max(...Object.values(indexes));
    if (cells.length <= maxIndex) continue;

    const date = normalizeDateTimeCell(cells[indexes.date]);
    const cardDigits = cells[indexes.card]?.match(/\d{10,}/)?.[0] ?? "";
    const cardLast4 = cardDigits.slice(-4);
    const direction = cells[indexes.direction] ?? "";
    const postingAmount = indexes.postingAmount >= 0 ? parseMoney(cells[indexes.postingAmount]) : null;
    const transactionAmount = parseMoney(cells[indexes.amount]);
    const amount = postingAmount ?? transactionAmount;
    if (!date || amount === null || amount === 0) continue;

    const currency = normalizeCurrency(
      postingAmount !== null ? cells[indexes.postingCurrency] : cells[indexes.currency],
    ) ?? "CNY";
    const summary = (cells[indexes.summary] ?? "").trim();
    const place = (cells[indexes.place] ?? "").trim();
    const description = place || summary;
    const counterpartyName = (cells[indexes.counterparty] ?? "").trim();
    const counterpartyAccount = (cells[indexes.counterpartyAccount] ?? "").trim();
    const isCredit = /贷/.test(direction);
    const isDebit = /借/.test(direction);
    if (!isCredit && !isDebit) continue;

    const absAmount = Math.abs(amount);
    const isTransfer = /转[帐账]/.test(summary) || /转[帐账]/.test(place);
    const isRefund = /退货|退款|撤销|冲正/.test(summary) || /退货|退款/.test(place);
    const type: IcbcHistoryDetailParsedItem["type"] = isTransfer
      ? "transfer"
      : isRefund
        ? "expense"
        : isCredit
          ? "income"
          : "expense";
    const isInflow = isTransfer ? isCredit : isRefund || isCredit;

    const institutionName = "工商银行";
    const cardAccount = cardLast4 ? `${institutionName}信用卡(${cardLast4})` : `${institutionName}信用卡`;
    const counterpartyTail = counterpartyAccount.match(/(\d{4})\D*$/)?.[1] ?? "";
    const externalAccount = counterpartyTail ? `尾号${counterpartyTail}` : counterpartyName || undefined;
    const { counterparty, category, institution } = aliasMatch(description);
    const key = `${date}|${cardLast4}|${direction}|${summary}|${description}|${amount}|${currency}`;
    if (seen.has(key)) continue;
    seen.add(key);

    items.push({
      rawText: `${date} ${summary} ${description} ${amount}`.trim(),
      type,
      date,
      amount: absAmount,
      inflow: isInflow ? absAmount : undefined,
      outflow: isInflow ? undefined : absAmount,
      currency,
      account: cardAccount,
      fromAccount: isTransfer ? (isCredit ? externalAccount : cardAccount) : undefined,
      toAccount: isTransfer ? (isCredit ? cardAccount : externalAccount) : undefined,
      counterparty: counterparty || counterpartyName || undefined,
      institution: institution || undefined,
      category: category || undefined,
      remark: description,
      _meta: {
        institutionName,
        cardNumberMasked: cardLast4 || undefined,
        statementCurrency: currency,
      },
    });
  }

  return items;
}
