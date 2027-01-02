import { Prisma } from "@prisma/client";
import { DETAIL_FILTER_EMPTY_VALUE } from "@/lib/detail-search";

/**
 * 明细列表的**服务端**筛选 / 排序白名单。
 *
 * 为什么需要这一层：明细「全部」模式原本把整份数据拉进浏览器，表头漏斗和列排序
 * 都在内存里算（见 AdvancedDataTable 的 filteredRows / orderedRows）。4 万行已经是
 * 30 MB 量级，百万行没有任何可能拉到前端，所以筛选与排序必须下推成 SQL。
 *
 * 安全约束（务必遵守）：
 * - 列 key 只能来自下面的白名单，SQL 片段全部用 Prisma 模板拼接，绝不拼裸字符串；
 * - 比较值只接受字符串/数字并做长度与数量截断；
 * - 不使用 `::` 双冒号（fnOS / 群晖 包跑 SQLite，会在语法解析阶段直接报错），
 *   日期一律 `CAST(... AS TEXT)` 后按 `YYYY-MM-DD` 字符串比较。
 */

/** 可下推的筛选列。key 与前端明细列的 `key` 保持一致，路由层无需再翻译。 */
const DETAIL_FILTER_KEYS = [
  "date",
  "postedAt",
  "createdAt",
  "updatedAt",
  "type",
  "currency",
  "category",
  /** 「查找」窗的分类条件：按 categoryId 精确命中（表头漏斗用的是展示名）。 */
  "categoryId",
  "account",
  "counterpartyInstitution",
  "tags",
  /**
   * 表头「关联账户」列。值是账户 id（展示 label 由前端反查成 id 后才下推）。
   * 不复刻「哪一侧是本行账户」的判定，见 buildDetailFilterSql 里的说明。
   */
  "related",
  "remark",
  /** 「查找」窗的关键字：对备注 / 对方备注 / 分类名 / 账户名做包含匹配。 */
  "keyword",
  "entryOrigin",
  /** 内部用：排除某几种 source（绑定货基钱包的「收益」开关）。不是表头列。 */
  "entryOriginNot",
  "inflow",
  "outflow",
  /** 「查找」窗的金额区间：按金额绝对值，不区分收支方向。 */
  "amount",
  /**
   * 表头漏斗的「全不选」。它是一个**结果集语义**而不是某一列的值：分页模式下
   * 若只把条件从服务端去掉，表格会照旧显示全部，看起来像「点了没反应」。
   */
  "emptyResult",
] as const;

type DetailFilterKey = (typeof DETAIL_FILTER_KEYS)[number];
export type DetailFilters = Partial<Record<DetailFilterKey, string[]>>;

/** 可下推的排序列。date 是默认排序（按生效日），其余为单列覆盖。 */
const DETAIL_SORT_KEYS = [
  "date",
  "postedAt",
  "amount",
  "inflow",
  "outflow",
  "createdAt",
  "updatedAt",
  "type",
  "currency",
  "category",
  "account",
  "remark",
  "entryOrigin",
] as const;

type DetailSortKey = (typeof DETAIL_SORT_KEYS)[number];
export type DetailSortState = { key: DetailSortKey; direction: "asc" | "desc" };

/** 单个筛选列最多保留多少个候选值（表头漏斗是枚举多选）。 */
const MAX_FILTER_VALUES = 200;
/** 单个候选值最大长度，防止超长字符串拖垮 SQL。 */
const MAX_FILTER_VALUE_LENGTH = 200;

const FILTER_KEY_SET = new Set<string>(DETAIL_FILTER_KEYS);
const SORT_KEY_SET = new Set<string>(DETAIL_SORT_KEYS);

function normalizeFilterValue(value: unknown) {
  if (value == null) return "";
  return String(value).trim().slice(0, MAX_FILTER_VALUE_LENGTH);
}

/** 把请求里的筛选 JSON 收敛成白名单结构；非法 key / 空值一律丢弃。 */
export function normalizeDetailFilters(raw: unknown): DetailFilters {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const result: DetailFilters = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!FILTER_KEY_SET.has(key)) continue;
    const list = (Array.isArray(value) ? value : [value])
      .map(normalizeFilterValue)
      .filter(Boolean)
      .slice(0, MAX_FILTER_VALUES);
    if (list.length > 0) result[key as DetailFilterKey] = Array.from(new Set(list));
  }
  return result;
}


/**
 * 去掉日期区间筛选。
 *
 * 表头时间筛选器的滑轨两端必须按**全量**数据算：如果边界也跟着 `date` 筛选走，
 * 用户拖一次区间，滑轨就会收缩到刚选的范围，再也拖不回更早的日期。
 */
export function omitDetailDateFilter(filters: DetailFilters | null | undefined): DetailFilters | null {
  if (!filters?.date) return filters ?? null;
  const next: DetailFilters = { ...filters };
  delete next.date;
  return Object.keys(next).length > 0 ? next : null;
}

/**
 * 工具栏「时间范围」双滑块 = **数据范围**，不是日期列的取值筛选。
 *
 * 两者的区别不是文案。日期列筛选（表头日期漏斗 / 双击日期输入）是「这一列的
 * 值落在区间内」，只作用于已经取回的行；时间范围是先把数据集本身裁到区间、
 * 再按范围取数 / 计数 / 算漏斗，因此它必须与 `filters` 完全独立：
 * - 写进 `filters.date` 的话，用户改一次日期列筛选就会把滑块范围冲掉；
 * - 反过来，拖一次滑块又看起来像是改了日期列的筛选。
 *
 * 所以范围单独翻页参数（`range=from~to`）下推 SQL，落在 `visible` 层的
 * `displayAt` 上，与 `filters.date` 取交集（范围是前提，列筛选是范围之内再挑）。
 */
export type DetailDateRange = { from: string; to: string };

const DATE_YMD = /^\d{4}-\d{2}-\d{2}$/;

function normalizeDetailDateRange(fromRaw: unknown, toRaw: unknown): DetailDateRange | null {
  const from = DATE_YMD.test(String(fromRaw ?? "").trim()) ? String(fromRaw).trim() : "";
  const to = DATE_YMD.test(String(toRaw ?? "").trim()) ? String(toRaw).trim() : "";
  if (!from && !to) return null;
  // 上下界颠倒时以用户拖出来的先后为准，交换回正序，避免空结果让人以为没生效。
  if (from && to && from > to) return { from: to, to: from };
  return { from, to };
}

/** `range=2021-10-26~2026-10-26`；单边可省略（`2021-10-26~` / `~2026-10-26`）。 */
export function parseDetailDateRange(raw: string | null | undefined): DetailDateRange | null {
  const text = String(raw ?? "").trim();
  if (!text) return null;
  const [fromRaw = "", toRaw = ""] = text.split("~");
  return normalizeDetailDateRange(fromRaw, toRaw);
}


/**
 * 范围谓词。别名与 `buildDetailFilterSql` 一致（`c`），同样注入 `visible` 层，
 * 保证「总数 / 当前页 / 漏斗计数」三处口径统一。
 */
export function buildDetailDateRangeSql(range: DetailDateRange | null | undefined): Prisma.Sql {
  if (!range) return Prisma.empty;
  const predicates: Prisma.Sql[] = [];
  if (range.from) predicates.push(Prisma.sql`CAST(DATE(c."displayAt") AS TEXT) >= ${range.from}`);
  if (range.to) predicates.push(Prisma.sql`CAST(DATE(c."displayAt") AS TEXT) <= ${range.to}`);
  if (predicates.length === 0) return Prisma.empty;
  return Prisma.sql`AND ${Prisma.join(predicates, " AND ")}`;
}

/** `sort=amount:desc` 形式；非法值返回 null，回落到默认排序。 */
export function parseDetailSort(raw: string | null | undefined): DetailSortState | null {
  const text = String(raw ?? "").trim();
  if (!text) return null;
  const [key, dir] = text.split(":");
  if (!SORT_KEY_SET.has(key)) return null;
  return { key: key as DetailSortKey, direction: dir === "asc" ? "asc" : "desc" };
}


/** `2024-01-01~2024-12-31`、`2024-01-01`、`~2024-12-31` 三种写法。 */
function parseDateRange(value: string) {
  const [fromRaw, toRaw] = value.split("~");
  const from = /^\d{4}-\d{2}-\d{2}$/.test((fromRaw ?? "").trim()) ? fromRaw.trim() : null;
  const to = /^\d{4}-\d{2}-\d{2}$/.test((toRaw ?? "").trim()) ? toRaw.trim() : null;
  return { from, to };
}

/** 金额区间只接受数字，非数字整条丢弃（避免把用户手输的文本塞进 DECIMAL 比较）。 */
function parseAmountRange(value: string) {
  const [fromRaw, toRaw] = value.split("~");
  const toNumber = (text: string | undefined) => {
    const trimmed = (text ?? "").trim();
    if (!trimmed) return null;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  };
  const from = toNumber(fromRaw);
  const to = toNumber(toRaw);
  if (from == null && to == null) return null;
  return { from, to };
}

/**
 * 生成作用在 `visible` 层（别名 `c`）的筛选谓词。
 *
 * 注入点选 `visible` 是刻意的：`countEntries` 直接 `FROM "visible"`，分页取数
 * `FROM "ordered"`（`ordered` 由 `visible` 派生且不增删行），在这一层过滤能保证
 * 「总数」与「当前页」口径永远一致；若放到 `displayed` / `ordered`，计数与分页
 * 会各算一次口径，翻页时总对不上。
 */
export function buildDetailFilterSql(
  filters: DetailFilters | null | undefined,
  options?: {
    /**
     * 当前视图的账户集合（单账户明细＝那一个；全部收支＝资金账户清单）。
     *
     * 「关联账户」和金额列都依赖本行账户侧：前者取另一侧，后者按这一侧计算流入 / 流出。
     */
    scopeAccountIds?: string[] | null;
    /** 单账户视图是负债账户时，转入侧金额需按本金口径显示。 */
    liabilityAccountMode?: boolean;
  },
): Prisma.Sql {
  if (!filters) return Prisma.empty;
  const predicates: Prisma.Sql[] = [];
  const scopeAccountIds = (options?.scopeAccountIds ?? []).filter(Boolean);
  /** 某一侧是否属于当前视图账户。没有 scope 时恒假：只能退回「另一侧优先」的兜底。 */
  const sideInScope = (column: Prisma.Sql) => (
    scopeAccountIds.length > 0
      ? Prisma.sql`CAST(${column} AS TEXT) IN (${Prisma.join(scopeAccountIds)})`
      : Prisma.sql`1 = 0`
  );
  const accountSideInScope = sideInScope(Prisma.sql`c."accountId"`);
  const toSideInScope = sideInScope(Prisma.sql`c."toAccountId"`);
  // 与客户端 primaryAccountTarget / effectiveAmountForAccount 对齐：
  // 全部收支两侧都在 scope 且 amount >= 0 时，以 toAccount 为本行侧；
  // 否则优先使用 scope 内唯一的一侧。
  const selectedSideIsTo = Prisma.sql`(
    ${toSideInScope}
    AND (NOT (${accountSideInScope}) OR c."amount" >= 0)
  )`;
  const amountOnSelectedSide = Prisma.sql`(
    CASE
      WHEN TRIM(COALESCE(c."toNote", '')) LIKE 'balance_reconcile_target:%' THEN 0
      WHEN ${selectedSideIsTo} AND ${options?.liabilityAccountMode ? Prisma.sql`1 = 1` : Prisma.sql`1 = 0`}
        AND c."principalAmount" IS NOT NULL
        AND (
          COALESCE(c."source", '') = ''
          OR c."source" IN ('liability_repay_out', 'liability_prepay_out', 'liability_lend_out', 'scheduled_task')
        )
        THEN c."principalAmount"
      WHEN ${selectedSideIsTo} THEN ABS(COALESCE(c."fundArrivalAmount", c."amount"))
        -- 券 / 包抵扣：到达账户金额含券包（与 effectiveAmountForAccount 同口径）。
        + ABS(COALESCE(c."voucherAmount", 0))
      ELSE c."amount"
    END
  )`;

  const dateColumnFilter = (column: Prisma.Sql, values: string[]) => {
    const ranges = values.map(parseDateRange).filter((range) => range.from || range.to);
    ranges.forEach((range) => {
      if (range.from) predicates.push(Prisma.sql`CAST(DATE(${column}) AS TEXT) >= ${range.from}`);
      if (range.to) predicates.push(Prisma.sql`CAST(DATE(${column}) AS TEXT) <= ${range.to}`);
    });
  };

  for (const [key, values] of Object.entries(filters) as Array<[DetailFilterKey, string[]]>) {
    if (!values || values.length === 0) continue;
    switch (key) {
      case "date":
        dateColumnFilter(Prisma.sql`c."displayAt"`, values);
        break;
      case "postedAt":
        dateColumnFilter(Prisma.sql`COALESCE(c."postedAt", c."date")`, values);
        break;
      case "createdAt":
        dateColumnFilter(Prisma.sql`c."createdAt"`, values);
        break;
      case "updatedAt":
        dateColumnFilter(Prisma.sql`c."updatedAt"`, values);
        break;
      case "inflow":
      case "outflow":
      case "amount": {
        const ranges = values.map(parseAmountRange).filter((range): range is { from: number | null; to: number | null } => !!range);
        const flowSql = key === "inflow"
          ? Prisma.sql`CASE WHEN ${amountOnSelectedSide} > 0 THEN ${amountOnSelectedSide} ELSE NULL END`
          : key === "outflow"
            ? Prisma.sql`CASE WHEN ${amountOnSelectedSide} < 0 THEN -(${amountOnSelectedSide}) ELSE NULL END`
            : Prisma.sql`ABS(${amountOnSelectedSide})`;
        ranges.forEach((range) => {
          if (range.from != null) predicates.push(Prisma.sql`${flowSql} >= ${range.from}`);
          if (range.to != null) predicates.push(Prisma.sql`${flowSql} <= ${range.to}`);
        });
        break;
      }
      case "type":
        predicates.push(Prisma.sql`CAST(c."type" AS TEXT) IN (${Prisma.join(values)})`);
        break;
      case "currency":
        predicates.push(Prisma.sql`CAST(COALESCE(c."currency", 'CNY') AS TEXT) IN (${Prisma.join(values)})`);
        break;
      case "category": {
        /**
         * 分类列有**两套口径**：数据库 `categoryName`，与明细列展示的文案。
         *
         * 漏斗候选值来自展示文案：分类为空的行归到 `-` 这一桶，下推时是
         * `DETAIL_FILTER_EMPTY_VALUE`。以前的实现直接把 `-` 当分类名下推
         * （`categoryName IN ('-')` 恒为 0 行），用户选中后看到的就是 `0/xxxxx`；
         * 已落库的旧筛选状态里存的就是 `-`，所以这里两个值都认。
         *
         * 不能只写 `categoryName = ''`：有些行库里没有分类名，展示层却按
         * `fundSubtype` / `source` 给了标签（存款/保险买入、货基收益、报销…），
         * 它们在明细里明明写着别的分类，不该混进「-」的结果。这里把这几类排掉，
         * 让结果与漏斗那一桶同口径。
         */
        const isEmptyBucket = (value: string) => value === DETAIL_FILTER_EMPTY_VALUE || value === "-";
        const names = values.filter((value) => !isEmptyBucket(value));
        const clauses: Prisma.Sql[] = [];
        if (names.length > 0) {
          clauses.push(Prisma.sql`COALESCE(c."categoryName", '') IN (${Prisma.join(names)})`);
        }
        if (values.some(isEmptyBucket)) {
          clauses.push(Prisma.sql`(
            COALESCE(c."categoryName", '') = ''
            AND NOT (
              (
                c."type" = 'investment'
                AND COALESCE(CAST(c."fundProductType" AS TEXT), '') <> 'property'
                AND (
                  c."fundSubtype" IN ('buy', 'redeem', 'dividend_cash', 'dividend_reinvest', 'buy_failed')
                  OR COALESCE(c."source", '') IN ('insurance', 'money_fund_income', 'regular_invest_refund')
                )
              )
              OR (c."type" = 'income' AND COALESCE(c."source", '') = 'advance')
            )
          )`);
        }
        if (clauses.length > 0) {
          predicates.push(Prisma.sql`(${Prisma.join(clauses, " OR ")})`);
        }
        break;
      }
      case "categoryId":
        predicates.push(Prisma.sql`CAST(c."categoryId" AS TEXT) IN (${Prisma.join(values)})`);
        break;
      case "keyword": {
        // ESCAPE 必须显式写：用户输入里的 % / _ 就是字面量，不能当通配符。
        const keywordSql = values.slice(0, 5).map((value) => {
          const pattern = `%${value.replace(/[\\%_]/g, (matched) => `\\${matched}`)}%`;
          return Prisma.sql`(
            COALESCE(c."note", '') LIKE ${pattern} ESCAPE '\\'
            OR COALESCE(c."toNote", '') LIKE ${pattern} ESCAPE '\\'
            OR COALESCE(c."categoryName", '') LIKE ${pattern} ESCAPE '\\'
            OR COALESCE(c."accountName", '') LIKE ${pattern} ESCAPE '\\'
          )`;
        });
        predicates.push(Prisma.sql`(${Prisma.join(keywordSql, " OR ")})`);
        break;
      }
      case "account":
        // Match the same side as the account column, including incoming transfers.
        predicates.push(Prisma.sql`(
          CAST(CASE WHEN ${selectedSideIsTo} THEN c."toAccountId" ELSE c."accountId" END AS TEXT) IN (${Prisma.join(values)})
          OR COALESCE(CASE WHEN ${selectedSideIsTo} THEN c."toAccountName" ELSE c."accountName" END, '') IN (${Prisma.join(values)})
        )`);
        break;
      case "counterpartyInstitution": {
        const isEmptyBucket = (value: string) => value === DETAIL_FILTER_EMPTY_VALUE || value === "-";
        const names = values.filter((value) => !isEmptyBucket(value));
        const clauses: Prisma.Sql[] = [];
        if (names.length > 0) {
          clauses.push(Prisma.sql`COALESCE(c."counterpartyInstitutionName", '') IN (${Prisma.join(names)})`);
        }
        if (values.some(isEmptyBucket)) {
          clauses.push(Prisma.sql`COALESCE(c."counterpartyInstitutionName", '') = ''`);
        }
        if (clauses.length > 0) predicates.push(Prisma.sql`(${Prisma.join(clauses, " OR ")})`);
        break;
      }
      case "related": {
        /**
         * 「关联账户」= 本行账户的**另一侧**，与前端 `relatedAccountTarget` 同口径。
         *
         * 以前写成「accountId 或 toAccountId 任一命中」：勾选某个账户时，把「本行
         * 账户就是它」的行也算了进来（2026-11-29 用户报障：在对向账户列点某个账户，
         * 该账户自己的收支行也进了结果集）。这里按角色取对侧：
         * - 两侧都在视图 scope（全部收支里的普通转账 / 换汇）：金额为负的一侧是
         *   本行账户（同 `primaryAccountTarget`），对侧才是关联账户；
         * - 只有 accountId 在 scope：本行＝accountId，关联＝toAccountId；
         * - 只有 toAccountId 在 scope（转入行）：本行＝toAccountId，关联＝accountId；
         * - 都不在 scope（如合并账单里的另一张卡）：退回「toAccountId 优先且不等于本行」。
         */
        const accountInScope = sideInScope(Prisma.sql`c."accountId"`);
        const toInScope = sideInScope(Prisma.sql`c."toAccountId"`);
        const relatedAccount = Prisma.sql`(
          CASE
            WHEN c."toAccountId" IS NULL THEN NULL
            WHEN ${accountInScope} AND ${toInScope}
              THEN CASE WHEN c."amount" >= 0 THEN c."accountId" ELSE c."toAccountId" END
            WHEN ${accountInScope} THEN c."toAccountId"
            WHEN ${toInScope} THEN c."accountId"
            WHEN CAST(c."toAccountId" AS TEXT) <> CAST(c."accountId" AS TEXT) THEN c."toAccountId"
            ELSE NULL
          END
        )`;
        const isEmptyBucket = (value: string) => value === DETAIL_FILTER_EMPTY_VALUE || value === "-";
        const ids = values.filter((value) => !isEmptyBucket(value));
        const clauses: Prisma.Sql[] = [];
        if (ids.length > 0) {
          clauses.push(Prisma.sql`${relatedAccount} IN (${Prisma.join(ids)})`);
        }
        // 「没有对向账户」本身也是一桶：只选它时以前反查不到 id，条件被整列丢掉，
        // 看起来像「勾了没反应」。
        if (values.some(isEmptyBucket)) {
          clauses.push(Prisma.sql`${relatedAccount} IS NULL`);
        }
        if (clauses.length > 0) {
          predicates.push(Prisma.sql`(${Prisma.join(clauses, " OR ")})`);
        }
        break;
      }
      case "tags": {
        const isEmptyBucket = (value: string) => value === DETAIL_FILTER_EMPTY_VALUE || value === "-";
        const names = values.filter((value) => !isEmptyBucket(value));
        const clauses: Prisma.Sql[] = [];
        if (names.length > 0) {
          clauses.push(Prisma.sql`EXISTS (
            SELECT 1
            FROM "EntryTag" et
            INNER JOIN "Tag" tg ON tg."id" = et."tagId"
            WHERE et."entryId" = c."id"
              AND tg."name" IN (${Prisma.join(names)})
          )`);
        }
        if (values.some(isEmptyBucket)) {
          clauses.push(Prisma.sql`NOT EXISTS (
            SELECT 1 FROM "EntryTag" et WHERE et."entryId" = c."id"
          )`);
        }
        if (clauses.length > 0) {
          predicates.push(Prisma.sql`(${Prisma.join(clauses, " OR ")})`);
        }
        break;
      }
      case "remark": {
        // 备注列的表头筛选是文本框（2026-11 起 `filterKind: "text"`），语义是包含匹配，
        // 不是从枚举里挑一个精确值；多值时任一命中即可。
        const patterns = values.slice(0, 20).map(
          (value) => `%${value.replace(/[\\%_]/g, (matched) => `\\${matched}`)}%`,
        );
        predicates.push(Prisma.sql`(${Prisma.join(
          patterns.map((pattern) => Prisma.sql`COALESCE(c."note", '') LIKE ${pattern} ESCAPE '\\'`),
          " OR ",
        )})`);
        break;
      }
      case "emptyResult":
        // 「全不选」：恒假谓词，保证总数 / 当前页 / 漏斗计数三处都是 0 行。
        predicates.push(Prisma.sql`1 = 0`);
        break;
      case "entryOrigin":
        predicates.push(Prisma.sql`COALESCE(c."source", '') IN (${Prisma.join(values)})`);
        break;
      case "entryOriginNot":
        // 「收益」开关关掉时排除货基收益行。谓词落在 visible / paged 显示层，
        // 余额折叠链（ledger_*）不受影响 —— 收益确实进了账户余额，只是不列出。
        predicates.push(Prisma.sql`COALESCE(c."source", '') NOT IN (${Prisma.join(values)})`);
        break;
      default:
        break;
    }
  }

  if (predicates.length === 0) return Prisma.empty;
  return Prisma.sql`AND ${Prisma.join(predicates, " AND ")}`;
}

/**
 * 单列排序的 SQL 片段（别名 `o`，即 `ordered` 层）。
 *
 * 只在「无逐笔余额」的多账户视图（全部收支等）生效：单账户明细的余额列必须按
 * 时间顺序折叠，任意改排序都会让余额对不上，调用方需自行忽略。
 */
export function buildDetailOrderBySql(sort: DetailSortState | null | undefined): Prisma.Sql | null {
  if (!sort || !SORT_KEY_SET.has(sort.key)) return null;
  const dir = sort.direction === "asc" ? Prisma.sql`ASC` : Prisma.sql`DESC`;
  switch (sort.key) {
    case "date":
      // Day first, then the effective clock time (posted time, else the trade
      // time carried onto that day), so both dates participate in ordering.
      return Prisma.sql`o."dayKey" ${dir}, o."displayAt" ${dir}, o."id" DESC`;
    case "postedAt":
      // Posted time, then the trade date as the same-day tie-break.
      return Prisma.sql`o."postedAt" ${dir} NULLS LAST, o."date" ${dir}, o."id" DESC`;
    case "amount":
      return Prisma.sql`o."amount" ${dir}, o."id" DESC`;
    case "inflow":
      return Prisma.sql`CASE WHEN o."amount" > 0 THEN o."amount" ELSE NULL END ${dir}, o."id" DESC`;
    case "outflow":
      return Prisma.sql`CASE WHEN o."amount" < 0 THEN -o."amount" ELSE NULL END ${dir}, o."id" DESC`;
    case "createdAt":
      return Prisma.sql`o."createdAt" ${dir}, o."id" DESC`;
    case "updatedAt":
      return Prisma.sql`o."updatedAt" ${dir}, o."id" DESC`;
    case "type":
      return Prisma.sql`CAST(o."type" AS TEXT) ${dir}, o."id" DESC`;
    case "currency":
      return Prisma.sql`COALESCE(o."currency", 'CNY') ${dir}, o."id" DESC`;
    case "category":
      return Prisma.sql`COALESCE(o."categoryName", '') ${dir}, o."id" DESC`;
    case "account":
      return Prisma.sql`COALESCE(o."accountName", '') ${dir}, o."id" DESC`;
    case "remark":
      return Prisma.sql`COALESCE(o."note", '') ${dir}, o."id" DESC`;
    case "entryOrigin":
      return Prisma.sql`COALESCE(o."source", '') ${dir}, o."id" DESC`;
    default:
      return null;
  }
}

/** 表头漏斗的候选列（服务端 distinct）。与 DETAIL_FILTER_KEYS 中可枚举的列一致。 */
export const DETAIL_FACET_COLUMNS: Array<{ key: DetailFilterKey; expression: Prisma.Sql }> = [
  { key: "type", expression: Prisma.sql`CAST(c."type" AS TEXT)` },
  { key: "currency", expression: Prisma.sql`CAST(COALESCE(c."currency", 'CNY') AS TEXT)` },
  { key: "category", expression: Prisma.sql`COALESCE(c."categoryName", '')` },
  { key: "account", expression: Prisma.sql`COALESCE(c."accountName", '')` },
  { key: "remark", expression: Prisma.sql`COALESCE(c."note", '')` },
  { key: "entryOrigin", expression: Prisma.sql`COALESCE(c."source", '')` },
];
