/**
 * 编辑既有流水之后，到底要重算什么 —— 全站唯一判定表。
 *
 * 以前这套判断散在三个地方，各自拍脑袋：
 *   ① `optimisticRowUpdate` 用 `detailCachePatched: !editImpact.balance` 一刀切，
 *      金额编辑因此被排除在「最小刷新」之外：改一个数字，`__all_cash__` 整份作废，
 *      三万多个行按 5000 一块全部重读；
 *   ② `BasicDetailPanel` 用「有表头筛选就整份重拉」，哪怕改的字段与在用的筛选列无关；
 *   ③ `classifyFinanceEntryChange` 只有 text / structure 两档，把「同日改时间」和
 *      「改金额」都归成结构变化。
 *
 * 现在只问三个问题，按**字段**回答，不按用例：
 *   A. 行还在不在原地？—— `date` / `postedAt` 决定行在时间轴上的位置，动了就要重排；
 *   B. 行还在不在结果集里？—— 只取决于被改字段是否命中**当前在用**的筛选列；
 *   C. 逐笔余额链要不要重算？—— 这一行在哪个账户的折叠链上有贡献，就要。
 *
 * 表头与左侧不归本表管，但必须说清它们靠什么活：
 *   - 表头「共 N 条」是第二层窗口总数（账户范围 + 时间范围 + 收益口径）。只有
 *     `windowCountMayChange`（改日期出窗口 / 换账户 / 增删行）才需要重查一次 count，
 *     任何情况下都不需要为了它重读行；
 *   - 左侧账户余额由 `LiveAccountBalance` 按事件里的 `balanceChanged` 自行刷新，
 *     与明细行无关，本表只保证那一格不会被误报成 false。
 */

/** 一次编辑实际动到的字段维度。由编辑窗按「原值 vs 新值」算出，不由调用方猜。 */
export type EntryEditField =
  | "amount"
  | "date"
  | "postedAt"
  | "account"
  | "transferCounterparty"
  | "type"
  | "category"
  | "counterparty"
  | "tags"
  | "note"
  | "location"
  | "reconcile";

/**
 * batch-update 响应里 `changed[].field` → 统一的编辑维度与账单影响。
 *
 * 一张表同时回答两件事：
 *   - `editField`：落到哪个编辑维度；null = 未识别的基金专用列，调用方保守按影响余额处理。
 *   - `creditBill`：是否可能改变信用卡账单（备注 / 分类 / 标签 / 机构不影响）。
 * 未列出的字段按「影响余额 + 影响账单」保守处理。
 */
type BatchChangedFieldRule = { editField: EntryEditField | null; creditBill: boolean };

const BATCH_CHANGED_FIELD_RULES: Record<string, BatchChangedFieldRule> = {
  date: { editField: "date", creditBill: true },
  postedAt: { editField: "postedAt", creditBill: true },
  type: { editField: "type", creditBill: true },
  amount: { editField: "amount", creditBill: true },
  inflow: { editField: "amount", creditBill: true },
  outflow: { editField: "amount", creditBill: true },
  account: { editField: "account", creditBill: true },
  viewAccount: { editField: "account", creditBill: true },
  toAccount: { editField: "transferCounterparty", creditBill: true },
  outflowAccount: { editField: "account", creditBill: true },
  inflowAccount: { editField: "account", creditBill: true },
  liabilityAccount: { editField: "account", creditBill: true },
  counterpartyAccount: { editField: "transferCounterparty", creditBill: true },
  cashAccountId: { editField: "account", creditBill: true },
  fundAccountId: { editField: "account", creditBill: true },
  cashAccount: { editField: "account", creditBill: true },
  fundAccount: { editField: "account", creditBill: true },
  categoryId: { editField: "category", creditBill: false },
  institution: { editField: "counterparty", creditBill: false },
  tagId: { editField: "tags", creditBill: false },
  appendTagId: { editField: "tags", creditBill: false },
  remark: { editField: "note", creditBill: false },
  // 基金专用列：不改变普通收支余额/账单口径，但也不在统一编辑维度里 → editField 为 null。
  fundConfirmDate: { editField: null, creditBill: false },
  fundArrivalDate: { editField: null, creditBill: false },
  feeRate: { editField: null, creditBill: false },
  fundFee: { editField: null, creditBill: false },
};

export function batchChangedFieldsToEditFields(fields: Iterable<string>): EntryEditField[] | null {
  const result = new Set<EntryEditField>();
  for (const field of fields) {
    const rule = BATCH_CHANGED_FIELD_RULES[field];
    if (!rule || rule.editField === null) return null;
    result.add(rule.editField);
  }
  return Array.from(result);
}

export function batchChangedFieldsAffectCreditBill(fields: Iterable<string>): boolean {
  for (const field of fields) {
    const rule = BATCH_CHANGED_FIELD_RULES[field];
    if (!rule || rule.creditBill) return true;
  }
  return false;
}

/** 这些维度会改变账户余额 / 逐笔余额链；其余（分类、备注、标签、往来对象）只改行文本。 */
export function editFieldsAffectBalance(fields: readonly EntryEditField[]): boolean {
  return fields.some((field) =>
    field === "amount"
    || field === "date"
    || field === "postedAt"
    || field === "account"
    || field === "transferCounterparty"
    || field === "type",
  );
}

export type EntryEditRefreshContext = {
  /** 当前视图正在生效的筛选列（只传有值的 key，见 detail-query-filters 的 DETAIL_FILTER_KEYS）。 */
  activeFilterKeys?: Iterable<string>;
  /** 当前视图有没有第二层时间窗口；没有时改日期不会让行进出窗口。 */
  hasDateRange?: boolean;
  /** 当前视图显不显示「余额」列（全部收支 / 标签视图 / 投资账户为 false）。 */
  showsRunningBalance?: boolean;
  /**
   * 当前视图读的缓存桶是不是行子集（收益隐藏 / 隐藏余额校准 / 筛过的结果集）。
   * 子集里缺行，逐笔余额链在本地推不出来 —— 有余额列的视图必须重取。
   */
  partialCache?: boolean;
  /**
   * 改账户时这一行是否仍留在当前视图的行集里（由明细页按当前视图的账户范围判定）。
   * 仍在 → 行位置、窗口总数、成员都不变，只换一个账户名，可以就地补丁；
   * 不在 → 行会离开 / 进入当前视图，必须按影响域重取。
   */
  accountChangeKeepsRow?: boolean;
};

export type EntryEditRefreshPlan = {
  /** 本行可以原地打补丁（缓存 + 可见行已经是新值）。 */
  patchRow: boolean;
  /** 逐笔余额链要重算：本行 + 同账户更早的行（折叠链从窗口起点往下推）。 */
  recalcRunningBalance: boolean;
  /** 期初余额缓存失效：下次读这个窗口起点时重取一个数字，不是重读行。 */
  invalidateOpeningBalance: boolean;
  /** 第二层窗口总数（表头「共 N 条」）可能变。 */
  windowCountMayChange: boolean;
  /** 三级筛选命中集可能变：行可能进出结果集，必须按筛选口径重算。 */
  resultSetMayChange: boolean;
  /** 行位置可能变：时间轴顺序或同日 dayOrder 变了。 */
  orderMayChange: boolean;
  /** 外账户（转账原对方账户等）的整份缓存要丢掉，避免留着不含这一行的旧列表。 */
  dropForeignScopes: boolean;
  /** none = 一行都不用取；scopes = 按影响域作废缓存重取（顺序/成员可能变）。 */
  refetch: "none" | "scopes";
};

const BASE_PLAN: EntryEditRefreshPlan = {
  patchRow: true,
  recalcRunningBalance: false,
  invalidateOpeningBalance: false,
  windowCountMayChange: false,
  resultSetMayChange: false,
  orderMayChange: false,
  dropForeignScopes: false,
  refetch: "none",
};

/**
 * 每个维度会碰到的筛选列。
 *
 * 只影响「结果集」判断：改的字段不在当前筛选列里，行就必然还在结果集里，
 * 不需要为了一次改名把整份结果集重拉。
 */
const FIELD_FILTER_KEYS: Record<EntryEditField, readonly string[]> = {
  amount: ["amount", "inflow", "outflow"],
  date: ["date"],
  postedAt: ["postedAt"],
  account: ["account", "related"],
  transferCounterparty: ["related"],
  type: ["type", "inflow", "outflow"],
  category: ["category", "categoryId", "keyword"],
  counterparty: ["counterpartyInstitution"],
  tags: ["tags"],
  note: ["remark", "keyword"],
  // 商家 / 地点不在任何筛选列里（keyword 只匹配备注 / 对方备注 / 分类名 / 账户名）。
  location: [],
  reconcile: [],
};

/**
 * 每个维度的固定影响；与视图无关的部分。
 *
 * 金额与类型是这里的关键两行：行集合、顺序、窗口总数都不变，只有逐笔余额链、
 * 期初余额和账户余额会变 —— 前两者都能本地算，账户余额由事件自己刷。
 * 「收入 ↔ 支出」只是同一行换了标签与符号，按金额同档处理，绝不能整份重拉。
 */
const FIELD_EFFECTS: Partial<Record<EntryEditField, Partial<EntryEditRefreshPlan>>> = {
  amount: {
    recalcRunningBalance: true,
    invalidateOpeningBalance: true,
  },
  date: {
    patchRow: false,
    orderMayChange: true,
    recalcRunningBalance: true,
    invalidateOpeningBalance: true,
    refetch: "scopes",
  },
  postedAt: {
    patchRow: false,
    orderMayChange: true,
    recalcRunningBalance: true,
    invalidateOpeningBalance: true,
    refetch: "scopes",
  },
  account: {
    patchRow: false,
    recalcRunningBalance: true,
    invalidateOpeningBalance: true,
    windowCountMayChange: true,
    refetch: "scopes",
  },
  transferCounterparty: {
    recalcRunningBalance: true,
    invalidateOpeningBalance: true,
    windowCountMayChange: true,
    dropForeignScopes: true,
  },
  type: {
    // 收入 ↔ 支出互换：行还在原位（date / dayOrder 没动）、所属账户没动，
    // 变的只有标签与金额符号。和改金额一样能就地补丁 + 本地重算余额链；
    // 只有命中类型类筛选、或「有余额列 + 子集缓存」时才需要重取。
    recalcRunningBalance: true,
    invalidateOpeningBalance: true,
  },
  reconcile: {},
};

const REFETCH_RANK: Record<EntryEditRefreshPlan["refetch"], number> = {
  none: 0,
  scopes: 1,
};

export function planEntryEditRefresh(
  fields: readonly EntryEditField[],
  context: EntryEditRefreshContext = {},
): EntryEditRefreshPlan {
  const activeFilterKeys = new Set(
    Array.from(context.activeFilterKeys ?? []).map((key) => String(key)),
  );
  const plan: EntryEditRefreshPlan = { ...BASE_PLAN };
  for (const field of fields) {
    // 换账户但行还留在当前视图里（全部收支里把某笔记录的记账账户 A 改成 C）：
    // 行位置、窗口总数、结果集成员都不变，只有「账户」那一列换了值，就地补丁即可 ——
    // 绝不能按结构变化把几万行的整份明细重拉一遍。各账户余额由 LiveAccountBalance
    // 按事件里的 balanceAccountIds 自己刷，与本表无关。
    const accountStays = field === "account" && context.accountChangeKeepsRow === true;
    const effect: Partial<EntryEditRefreshPlan> | undefined = accountStays
      ? {
          invalidateOpeningBalance: true,
          dropForeignScopes: true,
          refetch: "none",
        }
      : FIELD_EFFECTS[field];
    if (effect) {
      plan.patchRow = effect.patchRow ?? plan.patchRow;
      plan.recalcRunningBalance = plan.recalcRunningBalance || effect.recalcRunningBalance === true;
      plan.invalidateOpeningBalance = plan.invalidateOpeningBalance || effect.invalidateOpeningBalance === true;
      plan.windowCountMayChange = plan.windowCountMayChange || effect.windowCountMayChange === true;
      plan.orderMayChange = plan.orderMayChange || effect.orderMayChange === true;
      plan.dropForeignScopes = plan.dropForeignScopes || effect.dropForeignScopes === true;
      const nextRefetch = effect.refetch ?? "none";
      if (REFETCH_RANK[nextRefetch] > REFETCH_RANK[plan.refetch]) plan.refetch = nextRefetch;
    }
    // 改日期只有存在第二层时间窗口时才可能让行进出窗口；没有窗口时窗口总数不变，
    // 但仍要重取（顺序变了）。
    if (field === "date" && context.hasDateRange) plan.windowCountMayChange = true;
    // 金额 / 类型只动「这一行 + 之后的余额链」。余额链要能在本地重算，前提是这份
    // 缓存是完整行集：子集（隐藏收益 / 筛过的结果集）缺行，推不出来 —— 有余额列时
    // 必须落回重取；没有余额列（全部收支 / 标签 / 投资）就没有人读那条链，照旧本地补。
    if ((field === "amount" || field === "type")
      && context.showsRunningBalance
      && context.partialCache) {
      plan.refetch = "scopes";
    }
    // 结果集成员只由「被改字段 ∩ 当前在用筛选列」决定。
    if (FIELD_FILTER_KEYS[field].some((key) => activeFilterKeys.has(key))) {
      plan.resultSetMayChange = true;
      plan.refetch = "scopes";
    }
  }
  // 整份常驻视图没有「只重取当前页」这一档，这里统一走影响域重取。
  // 需要重取时，本行当然也就谈不上「已补丁到位」。
  if (plan.refetch !== "none") plan.patchRow = false;
  return plan;
}
