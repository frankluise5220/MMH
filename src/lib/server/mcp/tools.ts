/**
 * MCP tool registry for MMH.
 *
 * Every definition here is the contract agents see: `description` carries the
 * caliber (what counts as a buy, which date basis, what is excluded) and
 * `inputSchema` is the JSON Schema the model reads to build arguments. Keep
 * both in sync with `docs/mcp-agent-api.md`.
 *
 * Tools dispatch to the *existing* route handlers rather than re-querying the
 * database, so an agent and the Web UI always produce the same number.
 */
import { NextRequest } from "next/server";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db/prisma";
import { GET as accountsGET } from "@/app/api/v1/accounts/route";
import { GET as categoryGET } from "@/app/api/v1/category/route";
import { GET as depositLotsGET } from "@/app/api/v1/deposit/lots/route";
import { GET as bondLotsGET } from "@/app/api/v1/bond/lots/route";
import { GET as shellDataGET } from "@/app/api/v1/fund/shell-data/route";
import { GET as statisticsGET } from "@/app/api/v1/statistics/route";
import { GET as overviewSummaryGET } from "@/app/api/v1/overview/summary/route";
import { GET as stockHoldingsGET } from "@/app/api/v1/stocks/holdings/route";
import {
  DELETE as stockTransactionsDELETE,
  POST as stockTransactionsPOST,
} from "@/app/api/v1/stocks/transactions/route";
import {
  DELETE as txDetailDELETE,
  GET as txDetailGET,
  POST as txDetailPOST,
  PUT as txDetailPUT,
} from "@/app/api/v1/transactions/detail/route";
import { queryInvestmentFlow, type InvestmentFlowInput } from "@/lib/server/mcp/investment-flow";
import { isEntryReconciled } from "@/lib/server/entry-reconcile";
import { formatDateUtc } from "@/lib/date-utils";

export type McpToolContext = {
  /** Origin of the incoming MCP request, used to build internal URLs. */
  origin: string;
  /** Full Authorization header value, forwarded so inner handlers authenticate. */
  authorization: string;
  householdId: string;
  scope: "read" | "write";
};

type McpTool = {
  name: string;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  /** Write tools are rejected when the Access Key scope is "read". */
  write: boolean;
  invoke: (args: Record<string, unknown>, ctx: McpToolContext) => Promise<unknown>;
};

type RouteHandler = (req: NextRequest) => Promise<Response>;

type CallInit = {
  method?: "GET" | "POST" | "PUT" | "DELETE";
  query?: Record<string, string | undefined>;
  body?: Record<string, unknown>;
};

/**
 * Invoke an existing route handler in-process with the caller's Access Key.
 *
 * Going through the real handler (instead of a new query) is what keeps agent
 * results identical to the Web UI: balances, statement months, position
 * recomputation and undo snapshots all run exactly as they normally would.
 */
async function callRoute(
  handler: RouteHandler,
  ctx: McpToolContext,
  path: string,
  init: CallInit = {},
): Promise<unknown> {
  const url = new URL(path, ctx.origin);
  for (const [key, value] of Object.entries(init.query ?? {})) {
    if (value !== undefined && value !== "") url.searchParams.set(key, value);
  }

  const headers = new Headers({ authorization: ctx.authorization });
  if (init.body) headers.set("content-type", "application/json");

  const req = new NextRequest(url, {
    method: init.method ?? "GET",
    headers,
    body: init.body ? JSON.stringify(init.body) : undefined,
  });

  const res = await handler(req);
  const payload = (await res.json().catch(() => null)) as { ok?: boolean; error?: string; code?: string } | null;
  if (!res.ok || !payload || payload.ok !== true) {
    const detail = payload?.error ?? `HTTP ${res.status}`;
    throw new Error(`${payload?.code ?? "REQUEST_FAILED"}: ${detail}`);
  }
  return payload;
}

function str(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function num(args: Record<string, unknown>, key: string): number | undefined {
  const value = args[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function bool(args: Record<string, unknown>, key: string): boolean | undefined {
  const value = args[key];
  return typeof value === "boolean" ? value : undefined;
}

function idList(args: Record<string, unknown>, key: string): string[] | undefined {
  const value = args[key];
  if (!Array.isArray(value)) return undefined;
  const ids = value.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
  return ids.length ? ids : undefined;
}

/**
 * Allowed stock actions. The underlying handler silently falls back to `buy`
 * for an unknown value, which would turn a typo into a purchase, so the MCP
 * layer rejects anything outside this set before calling it.
 */
const STOCK_TRADE_ACTIONS = new Set([
  "buy",
  "sell",
  "dividend",
  "bonus_share",
  "split_share",
  "merge_share",
  "fee_adjustment",
  "tax_adjustment",
  "tax_refund",
]);

/**
 * Agent-facing action names mapped to the ledger's fund subtypes. `sell` is the
 * agent-facing name for a redemption; the route only knows `redeem`.
 */
const FUND_ACTION_TO_SUBTYPE: Record<string, string> = {
  buy: "buy",
  sell: "redeem",
  dividend_cash: "dividend_cash",
  dividend_reinvest: "dividend_reinvest",
  switch_in: "switch_in",
  switch_out: "switch_out",
  buy_failed: "buy_failed",
};

/**
 * Translate a user-facing name into the id the route handler requires.
 *
 * The underlying `POST /api/v1/transactions/detail` only accepts ids, but agents
 * naturally work with names. Resolving here keeps the documented contract true
 * and keeps the ambiguity error actionable instead of a bare "account not found".
 */
async function resolveAccountIdByName(ctx: McpToolContext, name: string | undefined): Promise<string | undefined> {
  if (!name) return undefined;
  const rows = await prisma.account.findMany({
    where: { householdId: ctx.householdId, name, isActive: true, isPlaceholder: { not: true } },
    select: { id: true },
    take: 2,
  });
  if (rows.length === 0) {
    throw new Error(`No account named "${name}". Call mmh_list_accounts to check the exact name.`);
  }
  if (rows.length > 1) {
    throw new Error(`More than one account is named "${name}". Pass accountId instead.`);
  }
  return rows[0].id;
}

async function resolveCategoryIdByName(
  ctx: McpToolContext,
  name: string | undefined,
  type: string | undefined,
): Promise<string | undefined> {
  if (!name) return undefined;
  const rows = await prisma.category.findMany({
    where: {
      householdId: ctx.householdId,
      name,
      ...(type === "expense" || type === "income" ? { type } : {}),
    },
    select: { id: true },
    take: 2,
  });
  if (rows.length === 0) {
    throw new Error(`No category named "${name}". Call mmh_list_categories to check the exact name.`);
  }
  if (rows.length > 1) {
    throw new Error(`More than one category is named "${name}". Pass categoryId instead.`);
  }
  return rows[0].id;
}

type ResolvedAccount = { id: string; name: string };

const ACCOUNT_CHOICE_SELECT = {
  id: true,
  name: true,
  investProductType: true,
  Institution: { select: { name: true } },
} satisfies Prisma.AccountSelect;

/**
 * Resolve the account an investment tool should write to.
 *
 * Investment records must never land in a guessed account, so the rule is
 * deterministic instead of prompt-dependent:
 * - an explicit id wins, but must still match the expected account domain;
 * - an explicit name must match exactly one account, otherwise the caller gets
 *   AMBIGUOUS_ACCOUNT with the candidates to ask the user about;
 * - with neither, a single matching account is used automatically and two or
 *   more produce ACCOUNT_REQUIRED — the first one is never picked silently.
 */
async function resolveMcpAccount(params: {
  ctx: McpToolContext;
  id?: string;
  name?: string;
  label: string;
  where: Prisma.AccountWhereInput;
}): Promise<ResolvedAccount> {
  const { ctx, label } = params;

  if (params.id) {
    const row = await prisma.account.findFirst({
      where: { id: params.id, householdId: ctx.householdId, ...params.where },
      select: { id: true, name: true },
    });
    if (!row) {
      throw new Error(
        `ACCOUNT_NOT_FOUND: no ${label} has id "${params.id}" in this ledger. Call mmh_list_accounts to check.`,
      );
    }
    return row;
  }

  const candidates = await prisma.account.findMany({
    where: {
      householdId: ctx.householdId,
      isActive: true,
      isPlaceholder: { not: true },
      isAggregate: false,
      ...params.where,
    },
    select: ACCOUNT_CHOICE_SELECT,
    orderBy: { name: "asc" },
  });

  const matches = params.name ? candidates.filter((row) => row.name === params.name) : candidates;
  // Keep error payloads readable: a household can hold a hundred cash accounts,
  // and the full list would crowd out the actual instruction.
  const MAX_LISTED_CANDIDATES = 12;
  const describe = (rows: typeof candidates) => {
    const shown = rows.slice(0, MAX_LISTED_CANDIDATES);
    const listed = shown
      .map((row) => `${row.name} (id=${row.id}${row.Institution?.name ? `, ${row.Institution.name}` : ""})`)
      .join("; ");
    const rest = rows.length - shown.length;
    return rest > 0 ? `${listed}; +${rest} more, call mmh_list_accounts` : listed;
  };

  if (params.name) {
    if (matches.length === 1) return { id: matches[0].id, name: matches[0].name };
    if (matches.length === 0) {
      throw new Error(
        `ACCOUNT_NOT_FOUND: no ${label} is named "${params.name}". Candidates: ${describe(candidates) || "none"}.`,
      );
    }
    throw new Error(
      `AMBIGUOUS_ACCOUNT: ${matches.length} ${label}s are named "${params.name}". ` +
        `Ask the user which one, then pass accountId. Candidates: ${describe(matches)}.`,
    );
  }

  if (matches.length === 1) return { id: matches[0].id, name: matches[0].name };
  if (matches.length === 0) {
    throw new Error(`ACCOUNT_REQUIRED: this ledger has no ${label}. Create one in the Web UI first.`);
  }
  throw new Error(
    `ACCOUNT_REQUIRED: ${matches.length} ${label}s match. Ask the user which one, then pass accountId or accountName. ` +
      `Candidates: ${describe(matches)}.`,
  );
}

export const MCP_TOOLS: McpTool[] = [
  {
    name: "mmh_list_accounts",
    title: "Accounts",
    write: false,
    description: [
      "List every account in the ledger with its balance. No kind filter is applied: cash, debit card,",
      "credit card, e-wallet, deposit, investment (fund / wealth / bond / stock / precious metal /",
      "fixed asset), settlement, loan and insurance accounts are all included.",
      "Balances are computed server-side per account type: pure investment accounts return market value,",
      "insurance returns its display balance, credit cards return the current billing cycle, everything",
      "else returns the maintained balance. Never recompute a balance from raw records.",
      "Each row carries id, name, balance, kind, investProductType, currency, institutionName, groupName.",
    ].join("\n"),
    inputSchema: {
      type: "object",
      properties: {
        kind: {
          type: "string",
          enum: ["cash", "bank_debit", "bank_credit", "ewallet", "deposit", "investment", "settlement", "loan", "other", "insurance"],
          description: "Filter by account kind; omit for all",
        },
        investProductType: {
          type: "string",
          enum: ["fund", "money", "wealth", "advisor", "bond", "deposit", "metal", "stock", "property"],
          description: "Filter by investment product type; omit for all",
        },
      },
      additionalProperties: false,
    },
    async invoke(_args, ctx) {
      const result = (await callRoute(accountsGET, ctx, "/api/v1/accounts")) as {
        accounts?: Array<Record<string, unknown>>;
      };
      return { accounts: result.accounts ?? [] };
    },
  },

  {
    name: "mmh_list_categories",
    title: "Categories",
    write: false,
    description: [
      "List the ledger's category tree. MMH has three levels: level 1 is the transaction type",
      "(expense / income / transfer / advance / investment), level 2 is a top-level category under it,",
      "level 3 is a child of that. Fixed asset is a level-2 category under expense, not under housing.",
      "Only existing categories can be used when recording, and the exact name is required, so look the",
      "name up here first.",
    ].join("\n"),
    inputSchema: {
      type: "object",
      properties: {
        type: {
          type: "string",
          enum: ["expense", "income", "advance", "transfer", "investment"],
          description: "Filter by transaction type; omit for all",
        },
      },
      additionalProperties: false,
    },
    async invoke(args, ctx) {
      return callRoute(categoryGET, ctx, "/api/v1/category", { query: { type: str(args, "type") } });
    },
  },

  {
    name: "mmh_list_transactions",
    title: "Transactions",
    write: false,
    description: [
      "Read ledger rows for one account, page by page. This is the fallback atomic query.",
      "dateFrom / dateTo narrow the on-screen range the same way the detail slider does (both bounds",
      "inclusive, each side optional), so \"this month so far\" is one call: dateFrom = first day of the",
      "month and no dateTo. Rows outside the range never appear, and totalCount follows the range.",
      "For monthly totals and category breakdowns prefer mmh_get_monthly_summary instead of summing rows.",
      "Rows carry id, date, postedAt, type, amount, accountName, toAccountName, categoryName, note.",
      "Amounts are signed: expense negative, income positive.",
    ].join("\n"),
    inputSchema: {
      type: "object",
      properties: {
        accountId: { type: "string", description: "Account id" },
        dateFrom: { type: "string", description: "YYYY-MM-DD, inclusive lower bound of the display range" },
        dateTo: { type: "string", description: "YYYY-MM-DD, inclusive upper bound; omit for no upper bound" },
        page: { type: "integer", minimum: 1, default: 1 },
        pageSize: { type: "integer", minimum: 1, maximum: 100, default: 20 },
        locateDate: { type: "string", description: "YYYY-MM-DD; jump to the page near this date (alternative to page)" },
      },
      additionalProperties: false,
    },
    async invoke(args, ctx) {
      const dateFrom = str(args, "dateFrom");
      const dateTo = str(args, "dateTo");
      // The detail handler takes the slider range as `from~to`, with either side
      // omittable. Passing it here (instead of filtering rows afterwards) keeps
      // totalCount, paging and the header balance on the same window.
      const range = dateFrom || dateTo ? `${dateFrom ?? ""}~${dateTo ?? ""}` : undefined;
      return callRoute(txDetailGET, ctx, "/api/v1/transactions/detail", {
        query: {
          accountId: str(args, "accountId"),
          range,
          page: num(args, "page") !== undefined ? String(num(args, "page")) : undefined,
          pageSize: num(args, "pageSize") !== undefined ? String(num(args, "pageSize")) : undefined,
          locateDate: str(args, "locateDate"),
        },
      });
    },
  },

  {
    name: "mmh_get_investment_shell",
    title: "Investment account view",
    write: false,
    description: [
      "One-shot view of a single investment account: holdings, cleared holdings, all detail rows, and",
      "total market value / cost / historical profit. Covers fund, wealth, precious metal and fixed-asset",
      "accounts. Use mmh_list_bond_lots for bonds and mmh_list_deposit_lots for deposits.",
      "Each `allEntries` row carries date (application date), fundConfirmDate (T+N confirmation date),",
      "amount, fundCode, fundName, fundSubtype, fundUnits, fundNav, fundFee, fundArrivalAmount and",
      "regularInvestPlanId (non-null means it came from a regular-investment plan).",
      "Caliber notes: date is the application date and fundConfirmDate is the T+N confirmation date, so",
      "they may fall in different months; rows with fundSubtype=dividend_reinvest add units without any",
      "cash movement and must be excluded from any buy total.",
    ].join("\n"),
    inputSchema: {
      type: "object",
      properties: {
        accountId: { type: "string", description: "Investment account id" },
        fundCode: { type: "string", description: "Limit to one fund; omitted picks the largest holding by market value" },
        entryScope: { type: "string", enum: ["fund", "account"], default: "account" },
        showCleared: { type: "boolean", default: false },
      },
      required: ["accountId"],
      additionalProperties: false,
    },
    async invoke(args, ctx) {
      const showCleared = bool(args, "showCleared");
      return callRoute(shellDataGET, ctx, "/api/v1/fund/shell-data", {
        query: {
          accountId: str(args, "accountId"),
          fundCode: str(args, "fundCode"),
          entryScope: str(args, "entryScope") ?? "account",
          showCleared: showCleared === true ? "1" : undefined,
        },
      });
    },
  },

  {
    name: "mmh_list_deposit_lots",
    title: "Deposit certificates",
    write: false,
    description: [
      "List deposit certificates: one certificate = one buy = one holding. A single deposit product can",
      "have many certificates (one per deposit; a renewal creates a new one), possibly spread across",
      "several deposit accounts of the same institution.",
      "Certificate-level fields: term, rate, maturity date, interest payout schedule, remaining principal.",
      "The product itself (DepositProduct) is only naming and terms master data and has no balance.",
      "Closed certificates are excluded by default.",
    ].join("\n"),
    inputSchema: {
      type: "object",
      properties: {
        accountIds: { type: "array", items: { type: "string" }, description: "Deposit account ids; omit for all" },
        includeClosed: { type: "boolean", default: false },
      },
      additionalProperties: false,
    },
    async invoke(args, ctx) {
      const accountIds = idList(args, "accountIds");
      const includeClosed = bool(args, "includeClosed");
      return callRoute(depositLotsGET, ctx, "/api/v1/deposit/lots", {
        query: {
          accountIds: accountIds?.join(","),
          includeClosed: includeClosed === true ? "1" : undefined,
        },
      });
    },
  },

  {
    name: "mmh_list_bond_lots",
    title: "Bond certificates",
    write: false,
    description: [
      "List bond certificates. A bond (treasury or urban-investment) is a wealth product, not a fund, and",
      "follows the deposit model: one buy row = one certificate = one holding, and a single bond product",
      "can hold several certificates because each one generates its own payouts.",
      "Bonds have no units and no NAV, so never show unit / NAV / cost-basis columns for them. The clause",
      "snapshot (term, maturity date, payout frequency, first payout date, interest calculation basis) is",
      "stored on the certificate.",
    ].join("\n"),
    inputSchema: {
      type: "object",
      properties: {
        accountIds: { type: "array", items: { type: "string" }, description: "Bond account ids; omit for all" },
      },
      additionalProperties: false,
    },
    async invoke(args, ctx) {
      const accountIds = idList(args, "accountIds");
      return callRoute(bondLotsGET, ctx, "/api/v1/bond/lots", {
        query: { accountIds: accountIds?.join(",") },
      });
    },
  },

  {
    name: "mmh_query_investment_flow",
    title: "Investment flow summary",
    write: false,
    description: [
      "Aggregate buy / sell amounts for investment products over a date range. The server computes the",
      "totals; use this for \"how much did I buy this month\", \"how much did I redeem this year\" and",
      "\"how much went into regular investment\".",
      "Fixed server-side caliber (do not recompute from detail rows):",
      "- dateBasis=apply groups by application date; dateBasis=confirm groups by confirmation date.",
      "  A purchase at month end confirms T+N in the next month, so the two can differ. Default is apply.",
      "- dividend_reinvest is not counted as a buy: it adds units without any cash movement.",
      "- buy_failed refunds are deducted from the buy total.",
      "- Purchases made by a regular-investment plan count as buys and are reported separately in",
      "  buy.regularInvestAmount.",
      "- A buy amount is the subscription amount including fees, not units x NAV, and not the redemption",
      "  arrival amount.",
      "- Only non-deleted rows are counted.",
      "- Covers funds and money-market funds only. Wealth, bond, precious metal and fixed asset keep their",
      "  own business tables and are not supported here yet.",
    ].join("\n"),
    inputSchema: {
      type: "object",
      properties: {
        from: { type: "string", description: "Start date YYYY-MM-DD" },
        to: { type: "string", description: "End date YYYY-MM-DD (inclusive)" },
        subtype: { type: "string", enum: ["buy", "sell", "all"], default: "buy", description: "Buys, sells, or both" },
        productType: { type: "string", enum: ["fund", "money", "all"], default: "fund", description: "Investment product type" },
        dateBasis: { type: "string", enum: ["apply", "confirm"], default: "apply", description: "Group by application date or confirmation date" },
        groupBy: { type: "string", enum: ["none", "fund", "account"], default: "fund" },
      },
      required: ["from", "to"],
      additionalProperties: false,
    },
    async invoke(args, ctx) {
      const input: InvestmentFlowInput = {
        householdId: ctx.householdId,
        from: str(args, "from") ?? "",
        to: str(args, "to") ?? "",
        subtype: (str(args, "subtype") as InvestmentFlowInput["subtype"]) ?? "buy",
        productType: (str(args, "productType") as InvestmentFlowInput["productType"]) ?? "fund",
        dateBasis: (str(args, "dateBasis") as InvestmentFlowInput["dateBasis"]) ?? "apply",
        groupBy: (str(args, "groupBy") as InvestmentFlowInput["groupBy"]) ?? "fund",
      };
      return queryInvestmentFlow(input);
    },
  },

  {
    name: "mmh_get_monthly_summary",
    title: "Monthly income and expense summary",
    write: false,
    description: [
      "Return the ledger's income and expense statistics for a year: yearly totals, per-month income,",
      "expense and net, plus category / tag / institution distributions. Exactly the same caliber as the",
      "Web statistics page, computed server-side, so do not recompute from ledger rows.",
      "Expense totals keep the category sign offset: cash flows stored as positive expenses are returned",
      "as negative expense. Prefer this tool for \"how much did I spend this month\" and \"which category",
      "cost the most\".",
    ].join("\n"),
    inputSchema: {
      type: "object",
      properties: {
        year: { type: "string", description: "Four-digit year YYYY; omit for the current year" },
        accountIds: { type: "array", items: { type: "string" }, description: "Keep rows matching these source or destination accounts" },
        tagIds: { type: "array", items: { type: "string" }, description: "Keep only rows carrying these tags" },
      },
      additionalProperties: false,
    },
    async invoke(args, ctx) {
      const accountIds = idList(args, "accountIds");
      const tagIds = idList(args, "tagIds");
      return callRoute(statisticsGET, ctx, "/api/v1/statistics", {
        query: {
          year: str(args, "year"),
          accounts: accountIds?.join(","),
          tags: tagIds?.join(","),
        },
      });
    },
  },

  {
    name: "mmh_create_transaction",
    title: "Record a transaction",
    write: true,
    description: [
      "Create one ledger row (expense / income / transfer) in the current ledger. The server resolves the",
      "category, maintains account balances and investment positions, and writes the billing cycle, so",
      "never compute a balance yourself.",
      "- amount is the absolute value; the sign comes from type, and a negative input is made absolute.",
      "- accountId and accountName are alternatives, accountId wins. Names match exactly and an ambiguous",
      "  name is rejected, so call mmh_list_accounts when unsure.",
      "- categoryId and categoryName are alternatives, and the category must already exist; nothing is",
      "  created implicitly. Call mmh_list_categories when unsure.",
      "- A transfer needs a source (fromAccountId, or accountId / accountName) and a destination",
      "  (toAccountId, or toAccountName); they must differ.",
      "- Omitting date uses today; omitting postedAt uses date.",
      "- Loan, deposit, fund-cash, stock-cash, fund and wealth accounts cannot be the counterparty of an",
      "  ordinary transfer. Use the dedicated dialogs for those; this tool does not support them.",
      "Returns the new ledger row id. Read it back per account with mmh_list_transactions if you need to",
      "confirm.",
    ].join("\n"),
    inputSchema: {
      type: "object",
      properties: {
        type: { type: "string", enum: ["expense", "income", "transfer"] },
        date: { type: "string", description: "YYYY-MM-DD" },
        amount: { type: "number", exclusiveMinimum: 0, description: "Absolute amount" },
        accountId: { type: "string" },
        accountName: { type: "string", description: "Exact account name; alternative to accountId" },
        fromAccountId: { type: "string", description: "Transfer source account id" },
        toAccountId: { type: "string", description: "Transfer destination account id" },
        toAccountName: { type: "string", description: "Exact destination account name; alternative to toAccountId" },
        categoryId: { type: "string" },
        categoryName: { type: "string", description: "Exact category name; the category must already exist" },
        postedAt: { type: "string", description: "Posting date YYYY-MM-DD" },
        note: { type: "string" },
      },
      required: ["type", "amount"],
      additionalProperties: false,
    },
    async invoke(args, ctx) {
      const type = str(args, "type");
      const accountId = str(args, "accountId") ?? (await resolveAccountIdByName(ctx, str(args, "accountName")));
      const toAccountId = str(args, "toAccountId") ?? (await resolveAccountIdByName(ctx, str(args, "toAccountName")));
      const categoryId = str(args, "categoryId") ?? (await resolveCategoryIdByName(ctx, str(args, "categoryName"), type));
      return callRoute(txDetailPOST, ctx, "/api/v1/transactions/detail", {
        method: "POST",
        body: {
          type,
          date: str(args, "date"),
          amount: num(args, "amount"),
          // The handler reads `accountId` for expense/income and
          // `fromAccountId ?? accountId` for transfers.
          accountId,
          fromAccountId: str(args, "fromAccountId"),
          toAccountId,
          categoryId,
          postedAt: str(args, "postedAt"),
          note: str(args, "note"),
        },
      });
    },
  },

  {
    name: "mmh_update_transaction",
    title: "Update a transaction",
    write: true,
    description: [
      "Correct an existing expense or income row: note, category and tags only.",
      "Amount, date, type and account are deliberately NOT editable here. Changing them can detach the row",
      "from a reimbursement batch, a business link or a fund / deposit certificate, and the edit endpoint",
      "would do that silently. Use the Web UI for those, where the impact is listed and can be confirmed.",
      "Fields you omit keep their current value, so pass only what you want to change.",
      "A row locked by reconciliation cannot be edited; unlock it in the Web UI first.",
      "Read the row first with mmh_list_transactions to confirm the id.",
    ].join("\n"),
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Ledger row id" },
        note: { type: "string", description: "New note; omit to keep the current one" },
        categoryId: { type: "string" },
        categoryName: { type: "string", description: "Exact category name; the category must already exist" },
        tagIds: { type: "array", items: { type: "string" }, description: "Replace the tag list; omit to keep the current tags" },
      },
      required: ["id"],
      additionalProperties: false,
    },
    async invoke(args, ctx) {
      const id = str(args, "id");
      if (!id) throw new Error("MISSING_ID: pass the ledger row id to update.");

      const entry = await prisma.txRecord.findFirst({
        where: { id, householdId: ctx.householdId, deletedAt: null },
        select: {
          id: true,
          type: true,
          date: true,
          amount: true,
          accountId: true,
          categoryId: true,
          note: true,
        },
      });
      if (!entry) {
        throw new Error(`No ledger row with id "${id}" in this ledger. Call mmh_list_transactions to find it.`);
      }
      if (entry.type !== "expense" && entry.type !== "income") {
        throw new Error(
          `UNSUPPORTED_TYPE: this row is "${entry.type}". Only expense and income rows can be edited here; ` +
            "transfers and investment rows carry positions and must be edited in the Web UI.",
        );
      }
      if (await isEntryReconciled(id)) {
        throw new Error("RECONCILED: this row is locked by reconciliation. Unlock it in the Web UI before editing.");
      }

      const categoryId =
        str(args, "categoryId") ?? (await resolveCategoryIdByName(ctx, str(args, "categoryName"), entry.type));
      const tagIds =
        idList(args, "tagIds") ??
        (await prisma.entryTag.findMany({ where: { entryId: id }, select: { tagId: true } })).map((row) => row.tagId);
      // `str()` drops empty strings, so read `note` directly: passing "" must clear it.
      const noteArg = typeof args.note === "string" ? args.note : undefined;

      // PUT replaces the whole row: an omitted date becomes today, omitted tags
      // become `[]`, an omitted note becomes null. Send the current values back for
      // everything the caller did not ask to change.
      return callRoute(txDetailPUT, ctx, "/api/v1/transactions/detail", {
        method: "PUT",
        body: {
          id,
          type: entry.type,
          date: formatDateUtc(entry.date),
          amount: Math.abs(Number(entry.amount)),
          accountId: entry.accountId,
          categoryId: categoryId ?? entry.categoryId ?? null,
          note: noteArg ?? entry.note ?? "",
          tagIds,
        },
      });
    },
  },

  {
    name: "mmh_delete_transaction",
    title: "Delete a transaction",
    write: true,
    description: [
      "Delete one recorded ledger row by id. The server snapshots it so it stays undoable, rolls back the",
      "account balance and investment positions, and cleans up dependent business rows. Do not try to",
      "reverse a row by recording a counter entry.",
      "Read the row back first (mmh_list_transactions) to confirm the target before deleting.",
    ].join("\n"),
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Ledger row id" },
      },
      required: ["id"],
      additionalProperties: false,
    },
    async invoke(args, ctx) {
      return callRoute(txDetailDELETE, ctx, "/api/v1/transactions/detail", {
        method: "DELETE",
        query: { id: str(args, "id") },
      });
    },
  },
  {
    name: "mmh_get_net_worth",
    title: "Net worth overview",
    write: false,
    description: [
      "Dashboard overview of the whole ledger, computed server-side and identical to the Web home page.",
      "Every total is converted to the household base currency; accounts whose currency has no rate are",
      "left out of the totals and listed in missingFxCurrencies instead of being counted 1:1.",
      "netWorth = daily accounts + investment market value + fixed assets + insurance assets.",
      "Also returns this month's income / expense, credit-card used and limit totals, asset distribution,",
      "top investment positions and the investment cost / floating P&L.",
      "Per-account balances are not repeated here; use mmh_list_accounts for the row-level list.",
    ].join("\n"),
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    async invoke(_args, ctx) {
      const result = (await callRoute(overviewSummaryGET, ctx, "/api/v1/overview/summary")) as {
        data?: Record<string, unknown>;
      };
      const data = result.data ?? {};
      return {
        ok: true,
        data: {
          netWorth: data.netWorth,
          dailyNetWorth: data.dailyNetWorth,
          investmentMarketValue: data.investmentMarketValue,
          investmentCost: data.investmentCost,
          investmentFloatingPnL: data.investmentFloatingPnL,
          investmentFloatingPnLRate: data.investmentFloatingPnLRate,
          fixedAssetMarketValue: data.fixedAssetMarketValue,
          fixedAssetCost: data.fixedAssetCost,
          fixedAssetFloatingPnL: data.fixedAssetFloatingPnL,
          insuranceAsset: data.insuranceAsset,
          monthIncome: data.monthIncome,
          monthExpense: data.monthExpense,
          creditUsedTotal: data.creditUsedTotal,
          creditLimitTotal: data.creditLimitTotal,
          creditAvailableTotal: data.creditAvailableTotal,
          creditCurrentBillTotal: data.creditCurrentBillTotal,
          dailyAssetDistribution: data.dailyAssetDistribution,
          topPositions: data.topPositions,
          baseCurrency: data.baseCurrency,
          missingFxCurrencies: data.missingFxCurrencies,
        },
      };
    },
  },

  {
    name: "mmh_list_stock_holdings",
    title: "Stock holdings",
    write: false,
    description: [
      "List holdings of one stock account with quantity, cost and floating profit / loss, computed",
      "server-side from the account's transactions. Never rebuild a position from raw trades yourself.",
      "includeZero also returns positions already sold out (all zero rows), which is what dividend and",
      "dividend-tax entry needs. tradeDate returns the position as of that date instead of today.",
      "Rows carry security id, market, stock code, name, quantity, cost, market price, market value and",
      "floating P&L; the response also carries totalMarketValue, totalCost and floatingPnL for the account.",
      "Account selection: pass accountId or accountName. With neither, a single stock account is used;",
      "two or more return ACCOUNT_REQUIRED with the candidates instead of picking one silently.",
    ].join("\n"),
    inputSchema: {
      type: "object",
      properties: {
        accountId: { type: "string", description: "Stock investment account id" },
        accountName: { type: "string", description: "Exact stock account name; alternative to accountId" },
        includeZero: { type: "boolean", default: false, description: "Include positions already reduced to zero" },
        tradeDate: { type: "string", description: "YYYY-MM-DD; return holdings as of this date" },
      },
      additionalProperties: false,
    },
    async invoke(args, ctx) {
      const account = await resolveMcpAccount({
        ctx,
        id: str(args, "accountId"),
        name: str(args, "accountName"),
        label: "stock account",
        where: { kind: "investment", investProductType: "stock" },
      });
      const result = await callRoute(stockHoldingsGET, ctx, "/api/v1/stocks/holdings", {
        query: {
          accountId: account.id,
          includeZero: bool(args, "includeZero") === true ? "1" : undefined,
          tradeDate: str(args, "tradeDate"),
        },
      });
      return { ...(result as Record<string, unknown>), resolvedAccount: account };
    },
  },

  {
    name: "mmh_record_stock_trade",
    title: "Record a stock trade",
    write: true,
    description: [
      "Record one stock transaction in a stock account. The server writes the linked cash row, updates the",
      "position and applies the account's fee rules, so never compute fees or balances yourself.",
      "action:",
      "- buy / sell: quantity and price are required; gross amount is quantity x price.",
      "- dividend: grossAmount is the cash dividend before tax; netAmount is the amount actually received.",
      "- bonus_share / split_share / merge_share: quantity is required, there is no cash movement.",
      "- fee_adjustment / tax_adjustment / tax_refund: grossAmount is required.",
      "securityId or stockCode identifies the security; a missing security row is created from",
      "stockCode / stockName / market. market is inferred from the code when omitted.",
      "cashAccountId is the funding / receiving cash account; omit it to use the stock account's brokerage",
      "cash account. cashAccountId / cashAccountName are resolved with the same uniqueness rule.",
      "Fee fields may be omitted (calculated from rules) or given explicitly.",
      "externalLinkId makes the call idempotent for an imported broker trade: the same id returns the",
      "existing row with duplicate=true instead of creating a second one.",
      "Account selection: pass accountId or accountName. With neither, a single stock account is used;",
      "two or more return ACCOUNT_REQUIRED with the candidates, so ask the user instead of guessing.",
      "The response carries resolvedAccount / resolvedCashAccount and the row's stockAccountName /",
      "cashAccountName; repeat them back to the user so the booked account is visible.",
      "Read the result back with mmh_list_stock_holdings or /stocks/transactions.",
    ].join("\n"),
    inputSchema: {
      type: "object",
      properties: {
        accountId: { type: "string", description: "Stock investment account id" },
        action: {
          type: "string",
          enum: ["buy", "sell", "dividend", "bonus_share", "split_share", "merge_share", "fee_adjustment", "tax_adjustment", "tax_refund"],
        },
        tradeDate: { type: "string", description: "Trade date YYYY-MM-DD" },
        securityId: { type: "string", description: "Existing security id; alternative to stockCode" },
        stockCode: { type: "string", description: "Stock code; used when securityId is omitted" },
        stockName: { type: "string", description: "Display name for a newly created security" },
        market: { type: "string", description: "Market such as CN / HK / US; inferred from the code when omitted" },
        quantity: { type: "number", description: "Shares; required for buy / sell / share actions" },
        price: { type: "number", description: "Price per share; required for buy / sell" },
        grossAmount: { type: "number", description: "Amount before fees for cash-only actions" },
        netAmount: { type: "number", description: "Cash amount actually settled" },
        cashAccountId: { type: "string", description: "Funding / receiving cash account; omit for the brokerage default" },
        cashAccountName: { type: "string", description: "Exact cash account name; alternative to cashAccountId" },
        settleDate: { type: "string", description: "Settlement date YYYY-MM-DD" },
        fee: { type: "number" },
        commission: { type: "number" },
        stampTax: { type: "number" },
        transferFee: { type: "number" },
        exchangeFee: { type: "number" },
        regulatoryFee: { type: "number" },
        otherFee: { type: "number" },
        externalLinkId: { type: "string", description: "Broker / import id; same id returns the existing row" },
        brokerTradeId: { type: "string" },
        note: { type: "string" },
        accountName: { type: "string", description: "Exact stock account name; alternative to accountId" },
      },
      required: ["action", "tradeDate"],
      additionalProperties: false,
    },
    async invoke(args, ctx) {
      const action = str(args, "action");
      if (!action || !STOCK_TRADE_ACTIONS.has(action)) {
        throw new Error(`INVALID_ACTION: action must be one of ${[...STOCK_TRADE_ACTIONS].join(", ")}.`);
      }
      const account = await resolveMcpAccount({
        ctx,
        id: str(args, "accountId"),
        name: str(args, "accountName"),
        label: "stock account",
        where: { kind: "investment", investProductType: "stock" },
      });
      const cashId = str(args, "cashAccountId");
      const cashName = str(args, "cashAccountName");
      const cashAccount =
        cashId || cashName
          ? await resolveMcpAccount({
              ctx,
              id: cashId,
              name: cashName,
              label: "cash account",
              where: { kind: { in: ["cash", "bank_debit", "bank_credit", "ewallet", "other"] } },
            })
          : undefined;
      const result = await callRoute(stockTransactionsPOST, ctx, "/api/v1/stocks/transactions", {
        method: "POST",
        body: {
          accountId: account.id,
          action,
          tradeDate: str(args, "tradeDate"),
          settleDate: str(args, "settleDate"),
          securityId: str(args, "securityId"),
          stockCode: str(args, "stockCode"),
          stockName: str(args, "stockName"),
          market: str(args, "market"),
          quantity: num(args, "quantity"),
          price: num(args, "price"),
          grossAmount: num(args, "grossAmount"),
          netAmount: num(args, "netAmount"),
          cashAccountId: cashAccount?.id,
          fee: num(args, "fee"),
          commission: num(args, "commission"),
          stampTax: num(args, "stampTax"),
          transferFee: num(args, "transferFee"),
          exchangeFee: num(args, "exchangeFee"),
          regulatoryFee: num(args, "regulatoryFee"),
          otherFee: num(args, "otherFee"),
          externalLinkId: str(args, "externalLinkId"),
          brokerTradeId: str(args, "brokerTradeId"),
          note: str(args, "note"),
        },
      });
      return { ...(result as Record<string, unknown>), resolvedAccount: account, resolvedCashAccount: cashAccount ?? null };
    },
  },

  {
    name: "mmh_delete_stock_trade",
    title: "Delete a stock trade",
    write: true,
    description: [
      "Delete one stock transaction by its transaction id (a cash ledger row id is also accepted).",
      "The server removes the linked cash row, recalculates the position and keeps the deletion undoable.",
      "Read the trade back first to confirm the target.",
    ].join("\n"),
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Stock transaction id or its linked cash ledger row id" },
      },
      required: ["id"],
      additionalProperties: false,
    },
    async invoke(args, ctx) {
      return callRoute(stockTransactionsDELETE, ctx, "/api/v1/stocks/transactions", {
        method: "DELETE",
        query: { id: str(args, "id") },
      });
    },
  },

  {
    name: "mmh_record_fund_trade",
    title: "Record a fund purchase or redemption",
    write: true,
    description: [
      "Record one fund or money-market fund movement in an investment account. The server resolves the",
      "fund, writes the cash-side row, recalculates the position and derives T+N confirmation / arrival",
      "dates from the confirmation calendar when fundCode is given.",
      "action: buy / sell (redemption) / dividend_cash / dividend_reinvest / switch_in / switch_out /",
      "buy_failed. For buy, cashAccountId is the paying account and amount is the subscription amount",
      "(fees included). For sell, units is the redeemed shares and amount the gross redemption amount;",
      "arrivalAmount is what actually reached the cash account. cashAccountId is required for buy, sell",
      "and dividend_cash so the cash side is always recorded; switch_in / switch_out / dividend_reinvest",
      "and buy_failed do not need it.",
      "dividend_reinvest adds units without any cash movement, so amount may be 0 when units is given.",
      "fundCode is required; fundName is only a display fallback. Units, NAV and fee can be omitted when",
      "the caller does not know them, but then the position is recorded from the given amount only.",
      "Account selection: pass accountId or accountName. With neither, a single fund / money account is",
      "used; two or more return ACCOUNT_REQUIRED with the candidates instead of picking one silently.",
      "The cash side follows the same rule (cashAccountId / cashAccountName, single account auto-used).",
      "This tool covers fund / money only; wealth, deposit, bond and precious metal have their own",
      "business tables and are not supported here.",
    ].join("\n"),
    inputSchema: {
      type: "object",
      properties: {
        accountId: { type: "string", description: "Fund / money-market investment account id" },
        accountName: { type: "string", description: "Exact fund account name; alternative to accountId" },
        cashAccountId: { type: "string", description: "Funding or receiving cash account id" },
        cashAccountName: { type: "string", description: "Exact cash account name; alternative to cashAccountId" },
        action: {
          type: "string",
          enum: ["buy", "sell", "dividend_cash", "dividend_reinvest", "switch_in", "switch_out", "buy_failed"],
        },
        productType: { type: "string", enum: ["fund", "money"], default: "fund" },
        date: { type: "string", description: "Application date YYYY-MM-DD; defaults to today" },
        amount: { type: "number", description: "Subscription / redemption amount; absolute value" },
        fundCode: { type: "string", description: "Fund code, e.g. 000001" },
        fundName: { type: "string", description: "Display name; the server resolves the official name from the code" },
        units: { type: "number", description: "Shares (fundUnits)" },
        nav: { type: "number", description: "NAV per share" },
        fee: { type: "number", description: "Fee amount" },
        confirmDate: { type: "string", description: "Confirmation date YYYY-MM-DD; derived when omitted" },
        arrivalDate: { type: "string", description: "Arrival date YYYY-MM-DD; derived when omitted" },
        arrivalAmount: { type: "number", description: "Cash actually received / paid" },
        note: { type: "string" },
      },
      required: ["action", "fundCode"],
      additionalProperties: false,
    },
    async invoke(args, ctx) {
      const action = str(args, "action");
      const subtype = action ? FUND_ACTION_TO_SUBTYPE[action] : undefined;
      if (!action || !subtype) {
        throw new Error(`INVALID_ACTION: action must be one of ${Object.keys(FUND_ACTION_TO_SUBTYPE).join(", ")}.`);
      }
      const productType = str(args, "productType");
      const account = await resolveMcpAccount({
        ctx,
        id: str(args, "accountId"),
        name: str(args, "accountName"),
        label: productType === "money" ? "money-market account" : "fund account",
        where: {
          kind: "investment",
          investProductType: { in: productType === "money" ? ["money"] : productType === "fund" ? ["fund"] : ["fund", "money"] },
        },
      });

      const cashId = str(args, "cashAccountId");
      const cashName = str(args, "cashAccountName");
      const needsCash = action === "buy" || action === "sell" || action === "dividend_cash";
      const cashAccount =
        cashId || cashName || needsCash
          ? await resolveMcpAccount({
              ctx,
              id: cashId,
              name: cashName,
              label: "cash account",
              where: { kind: { in: ["cash", "bank_debit", "bank_credit", "ewallet", "other"] } },
            })
          : undefined;

      const result = await callRoute(txDetailPOST, ctx, "/api/v1/transactions/detail", {
        method: "POST",
        body: {
          type: "investment",
          date: str(args, "date"),
          amount: num(args, "amount"),
          accountId: account.id,
          cashAccountId: cashAccount?.id,
          fundProductType: productType ?? "fund",
          fundSubtype: subtype,
          fundCode: str(args, "fundCode"),
          fundName: str(args, "fundName"),
          fundUnits: num(args, "units"),
          fundNav: num(args, "nav"),
          fundFee: num(args, "fee"),
          fundConfirmDate: str(args, "confirmDate"),
          fundArrivalDate: str(args, "arrivalDate"),
          fundArrivalAmount: num(args, "arrivalAmount"),
          note: str(args, "note"),
        },
      });
      return {
        ...(result as Record<string, unknown>),
        resolvedAccounts: { account, cashAccount: cashAccount ?? null },
      };
    },
  },
];

export function findMcpTool(name: string): McpTool | undefined {
  return MCP_TOOLS.find((tool) => tool.name === name);
}
