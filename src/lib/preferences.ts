/**
 * 账簿级设置的单一事实来源：默认值、归一化、以及 DB 行 ↔ DTO 的映射。
 *
 * 这个模块必须保持「同构」——不能 import prisma、next/headers 或任何只在
 * 服务端可用的东西，因为客户端也要用它做镜像校验。
 *
 * 为什么设置要进库：这里的每一项都是「用户在该账簿上做出的配置」，
 * 换浏览器、换设备、清 cookie 之后都应该还在。浏览器 cookie 只是读缓存。
 */
import {
  DEFAULT_ACCOUNT_LABEL_FIELDS,
  SIDEBAR_CREDIT_CARD_LABEL_TEMPLATE,
  normalizeCreditCardLabelTemplate,
  parseAccountLabelFields,
  serializeAccountLabelFields,
  type AccountGroupByMode,
  type AccountLabelField,
} from "@/lib/account-display";
import {
  DEFAULT_DATE_DISPLAY_FORMAT,
  normalizeDateDisplayFormat,
  type DateDisplayFormat,
} from "@/lib/date-utils";
import { DEFAULT_ROW_HEIGHT_MODE, normalizeRowHeightMode, type RowHeightMode } from "@/lib/row-height";

export type DisplayLanguage = "zh-CN" | "en-US" | "ja-JP";
export type ColorScheme = "red_up_green_down" | "green_up_red_down";
export type CreditCardLabelMode = "short_last4" | "full_name";
export type SidebarGroupMode = "kind" | "institution" | "accountGroup";
/**
 * 账户下拉的分组维度：
 *   owner        — 按所有人（AccountGroup），历史行为，也是默认值；
 *   accountGroup — 按账户自定义分组标签（Account.accountGroup，空 = 未分组）；
 *   institution  — 按机构。
 */
export type AccountDropdownGroupBy = AccountGroupByMode;

/**
 * 逆回购占款天数的三种算法。占款天数直接决定预计利息，而「占款」在不同人心里
 * 指的不是同一件事，所以交给账簿自己选：
 *   actual      — 成交日 → 回款日的自然日。券商按自然日计息，周五做 1 天期顺延到
 *                 周一回款，实付 3 天息，这里也是 3 天；
 *   term        — 只按品种期限，顺延回款不加天。1 天期永远是 1 天；
 *   arrival_gap — 期限 + 回款日之后到下个交易日的休市天数。回款日落在周五就 +2，
 *                 用来表达「钱周五回来了但周末动不了」。
 */
export type RepoOccupiedDaysMode = "actual" | "term" | "arrival_gap";

export const DEFAULT_TIME_ZONE = "Asia/Shanghai";
export const DEFAULT_SESSION_DAYS = 30;
export const DEFAULT_FUND_UNITS_DECIMALS = 2;
export const DEFAULT_DISPLAY_LANGUAGE: DisplayLanguage = "zh-CN";
const DEFAULT_COLOR_SCHEME: ColorScheme = "red_up_green_down";
export const DEFAULT_CREDIT_CARD_LABEL_MODE: CreditCardLabelMode = "short_last4";
/** 默认与券商实付一致（自然日），用户可在逆回购页签里换成另外两种口径。 */
export const DEFAULT_REPO_OCCUPIED_DAYS_MODE: RepoOccupiedDaysMode = "actual";
/** 明细默认观测窗口（年）；0 = 不限，「全部」就真的是全部时间。 */
export const DEFAULT_DETAIL_WINDOW_YEARS = 5;
export const DETAIL_WINDOW_YEAR_OPTIONS = [1, 2, 3, 5, 10, 0] as const;

/** DB 行形状（全部可空，便于兼容老数据与手写迁移）。 */
export type PreferenceRow = {
  sessionDays?: number | null;
  fundUnitsDecimals?: number | null;
  aiPanelEnabled?: boolean | null;
  timeZone?: string | null;
  colorScheme?: string | null;
  creditCardLabelMode?: string | null;
  creditCardLabelTemplate?: string | null;
  creditCardSidebarLabelTemplate?: string | null;
  creditBillHideZero?: boolean | null;
  creditBillHideSettled?: boolean | null;
  displayLanguage?: string | null;
  dateDisplayFormat?: string | null;
  sidebarGroupBy?: string | null;
  accountDropdownGroupBy?: string | null;
  sidebarHideZero?: boolean | null;
  sidebarHideInitialData?: boolean | null;
  sidebarShowFixedAssets?: boolean | null;
  sidebarShowAllCashEntries?: boolean | null;
  sidebarShowReimbursements?: boolean | null;
  sidebarMergeConsolidatedCreditCards?: boolean | null;
  detailDateBackground?: boolean | null;
  detailSelectOnRowClick?: boolean | null;
  showOpeningSetupButton?: boolean | null;
  detailWindowYears?: number | null;
  rowHeightMode?: number | string | null;
  accountLabelFields?: string | null;
  accountDropdownRestrictType?: boolean | null;
  accountUsageSortEnabled?: boolean | null;
  repoOccupiedDaysMode?: string | null;
  sidebarMoneyFundWalletsAsInvestments?: boolean | null;
  loanDebtIncludesUnpaidInterest?: boolean | null;
};

/** 默认按使用频率排序，与引入开关之前的行为一致。 */
export const DEFAULT_ACCOUNT_USAGE_SORT_ENABLED = true;

export type AppPreferences = {
  sessionDays: number;
  fundUnitsDecimals: number;
  aiPanelEnabled: boolean;
  timeZone: string;
  colorScheme: ColorScheme;
  creditCardLabelMode: CreditCardLabelMode;
  creditCardLabelTemplate: string;
  creditCardSidebarLabelTemplate: string;
  creditBillHideZero: boolean;
  creditBillHideSettled: boolean;
  displayLanguage: DisplayLanguage;
  dateDisplayFormat: DateDisplayFormat;
  sidebarGroupBy: SidebarGroupMode;
  /** 账户下拉的分组维度（owner / accountGroup / institution）。 */
  accountDropdownGroupBy: AccountDropdownGroupBy;
  sidebarHideZero: boolean;
  sidebarHideInitialData: boolean;
  sidebarShowFixedAssets: boolean;
  sidebarShowAllCashEntries: boolean;
  sidebarShowReimbursements: boolean;
  /** 合并账单（同机构 + 同所有人）的信用卡在侧边栏只显示一条「机构·信用卡」。 */
  sidebarMergeConsolidatedCreditCards: boolean;
  detailDateBackground: boolean;
  /** 交易明细单击行即勾选复选；关闭后只能用行首勾选框选择。 */
  detailSelectOnRowClick: boolean;
  /** 投资账户视图表头的「期初建账」入口是否显示（默认开，用户可在个性化里关闭）。 */
  showOpeningSetupButton: boolean;
  detailWindowYears: number;
  rowHeightMode: RowHeightMode;
  accountLabelFields: AccountLabelField[];
  accountDropdownRestrictType: boolean;
  /** 是否按最近一个月的记账频率给侧边栏和账户下拉排序。 */
  accountUsageSortEnabled: boolean;
  /** 逆回购占款天数口径（决定预计利息）。 */
  repoOccupiedDaysMode: RepoOccupiedDaysMode;
  /**
   * 侧边栏是否把「绑定了货币基金的电子钱包」显示在「投资」分组里。
   * 只影响显示位置：账户还是电子钱包，点进去还是钱包视图，余额口径不变。
   */
  sidebarMoneyFundWalletsAsInvestments: boolean;
  /**
   * 概览净负债/净资产与侧栏贷款汇总是否包含未来计划利息。
   * 默认 false（只按剩余本金），与资产侧当前余额/市值口径一致；
   * 负债明细页的「待还金额 / 未来利息」列不受此开关影响。
   */
  loanDebtIncludesUnpaidInterest: boolean;
};

export function normalizeSessionDays(input: unknown): number {
  const n = Number(input);
  if (!Number.isFinite(n)) return DEFAULT_SESSION_DAYS;
  return Math.min(Math.max(Math.round(n), 1), 365);
}

export function normalizeFundUnitsDecimals(input: unknown): number {
  const n = Number(input);
  if (!Number.isFinite(n)) return DEFAULT_FUND_UNITS_DECIMALS;
  return Math.min(Math.max(Math.round(n), 0), 6);
}

/**
 * 明细观测窗口年数：0 = 不限，其余落在 1–30 年。
 *
 * 这个值直接进 SQL 的日期下界，非法值必须回退到默认 5 年，不能原样透传。
 */
export function normalizeDetailWindowYears(input: unknown): number {
  const n = Number(input);
  if (!Number.isFinite(n)) return DEFAULT_DETAIL_WINDOW_YEARS;
  const rounded = Math.round(n);
  if (rounded <= 0) return 0;
  return Math.min(rounded, 30);
}

export function normalizeBoolean(input: unknown, fallback: boolean): boolean {
  if (typeof input === "boolean") return input;
  if (typeof input === "string") {
    if (input === "true" || input === "1") return true;
    if (input === "false" || input === "0") return false;
  }
  return fallback;
}

export function normalizeTimeZone(input: unknown): string {
  const value = String(input ?? "").trim();
  if (!value) return DEFAULT_TIME_ZONE;
  try {
    // 只为校验 IANA 名；非法值必须回退，否则 Intl 在渲染时抛错。
    new Intl.DateTimeFormat("en-US", { timeZone: value }).format(new Date());
    return value;
  } catch {
    return DEFAULT_TIME_ZONE;
  }
}

export function normalizeColorScheme(input: unknown): ColorScheme {
  return input === "green_up_red_down" ? "green_up_red_down" : DEFAULT_COLOR_SCHEME;
}

export function normalizeCreditCardLabelMode(input: unknown): CreditCardLabelMode {
  return input === "full_name" ? "full_name" : DEFAULT_CREDIT_CARD_LABEL_MODE;
}

export function normalizeDisplayLanguage(input: unknown): DisplayLanguage {
  return input === "en-US" || input === "ja-JP" || input === "zh-CN" ? input : DEFAULT_DISPLAY_LANGUAGE;
}

export function normalizeSidebarGroupMode(input: unknown): SidebarGroupMode {
  if (input === "institution" || input === "accountGroup") return input;
  return "kind";
}

/** 非法值一律退回 `owner`，保证下拉分组行为不会因脏数据消失。 */
export function normalizeAccountDropdownGroupBy(input: unknown): AccountDropdownGroupBy {
  if (input === "accountGroup" || input === "institution") return input;
  return "owner";
}

/** 非法值一律退回 `actual`，避免存进去的字符串让占款天数算成 0。 */
export function normalizeRepoOccupiedDaysMode(input: unknown): RepoOccupiedDaysMode {
  return input === "term" || input === "arrival_gap" ? input : DEFAULT_REPO_OCCUPIED_DAYS_MODE;
}

export function normalizeAccountLabelFieldsSetting(input: unknown): AccountLabelField[] {
  if (Array.isArray(input)) {
    const fields = parseAccountLabelFields(serializeAccountLabelFields(input as AccountLabelField[]));
    return fields.length > 0 ? fields : [...DEFAULT_ACCOUNT_LABEL_FIELDS];
  }
  if (typeof input === "string") {
    const value = input.trim();
    if (!value) return [...DEFAULT_ACCOUNT_LABEL_FIELDS];
    return parseAccountLabelFields(value);
  }
  return [...DEFAULT_ACCOUNT_LABEL_FIELDS];
}

/**
 * DB 行 → 可直接返回给客户端的快照。null 行（从未保存过）与缺列都落到默认值，
 * 因此新账簿不需要预插一行。
 */
export function preferencesFromRow(row: PreferenceRow | null | undefined): AppPreferences {
  const creditCardLabelMode = normalizeCreditCardLabelMode(row?.creditCardLabelMode);
  return {
    sessionDays: normalizeSessionDays(row?.sessionDays),
    fundUnitsDecimals: normalizeFundUnitsDecimals(row?.fundUnitsDecimals),
    aiPanelEnabled: normalizeBoolean(row?.aiPanelEnabled, true),
    timeZone: normalizeTimeZone(row?.timeZone),
    colorScheme: normalizeColorScheme(row?.colorScheme),
    creditCardLabelMode,
    creditCardLabelTemplate: normalizeCreditCardLabelTemplate(row?.creditCardLabelTemplate, creditCardLabelMode),
    creditCardSidebarLabelTemplate: normalizeCreditCardLabelTemplate(
      row?.creditCardSidebarLabelTemplate || SIDEBAR_CREDIT_CARD_LABEL_TEMPLATE,
      "short_last4",
    ),
    creditBillHideZero: normalizeBoolean(row?.creditBillHideZero, false),
    creditBillHideSettled: normalizeBoolean(row?.creditBillHideSettled, false),
    displayLanguage: normalizeDisplayLanguage(row?.displayLanguage),
    dateDisplayFormat: normalizeDateDisplayFormat(row?.dateDisplayFormat ?? DEFAULT_DATE_DISPLAY_FORMAT),
    sidebarGroupBy: normalizeSidebarGroupMode(row?.sidebarGroupBy),
    accountDropdownGroupBy: normalizeAccountDropdownGroupBy(row?.accountDropdownGroupBy),
    sidebarHideZero: normalizeBoolean(row?.sidebarHideZero, false),
    sidebarHideInitialData: normalizeBoolean(row?.sidebarHideInitialData, false),
    sidebarShowFixedAssets: normalizeBoolean(row?.sidebarShowFixedAssets, true),
    sidebarShowAllCashEntries: normalizeBoolean(row?.sidebarShowAllCashEntries, true),
    sidebarShowReimbursements: normalizeBoolean(row?.sidebarShowReimbursements, true),
    sidebarMergeConsolidatedCreditCards: normalizeBoolean(row?.sidebarMergeConsolidatedCreditCards, false),
    detailDateBackground: normalizeBoolean(row?.detailDateBackground, false),
    detailSelectOnRowClick: normalizeBoolean(row?.detailSelectOnRowClick, true),
    showOpeningSetupButton: normalizeBoolean(row?.showOpeningSetupButton, true),
    detailWindowYears: normalizeDetailWindowYears(row?.detailWindowYears ?? DEFAULT_DETAIL_WINDOW_YEARS),
    rowHeightMode: normalizeRowHeightMode(row?.rowHeightMode ?? DEFAULT_ROW_HEIGHT_MODE),
    accountLabelFields: row?.accountLabelFields
      ? parseAccountLabelFields(row.accountLabelFields)
      : [...DEFAULT_ACCOUNT_LABEL_FIELDS],
    accountDropdownRestrictType: normalizeBoolean(row?.accountDropdownRestrictType, true),
    accountUsageSortEnabled: normalizeBoolean(row?.accountUsageSortEnabled, DEFAULT_ACCOUNT_USAGE_SORT_ENABLED),
    repoOccupiedDaysMode: normalizeRepoOccupiedDaysMode(row?.repoOccupiedDaysMode),
    sidebarMoneyFundWalletsAsInvestments: normalizeBoolean(row?.sidebarMoneyFundWalletsAsInvestments, false),
    loanDebtIncludesUnpaidInterest: normalizeBoolean(row?.loanDebtIncludesUnpaidInterest, false),
  };
}

/**
 * 浏览器 cookie 镜像的键与序列化规则。
 *
 * 保留镜像的原因：20 多个客户端组件是**同步**读这些值的（`getXxxPreference()`），
 * 改成异步会让首屏闪烁，并牵动大量无关组件。真源仍在 DB，镜像由
 * `GET /api/v1/settings/app-preferences` + `PreferencesSync` 维护。
 */
export const PREFERENCE_COOKIE_MIRROR = [
  { key: "mmh_session_days", pick: (p: AppPreferences) => String(p.sessionDays) },
  { key: "mmh_fund_units_decimals", pick: (p: AppPreferences) => String(p.fundUnitsDecimals) },
  { key: "mmh_ai_panel_enabled", pick: (p: AppPreferences) => String(p.aiPanelEnabled) },
  { key: "mmh_time_zone", pick: (p: AppPreferences) => p.timeZone },
  { key: "colorScheme", pick: (p: AppPreferences) => p.colorScheme },
  { key: "mmh_credit_card_label_mode", pick: (p: AppPreferences) => p.creditCardLabelMode },
  { key: "mmh_credit_card_label_template", pick: (p: AppPreferences) => p.creditCardLabelTemplate },
  { key: "mmh_credit_card_sidebar_label_template", pick: (p: AppPreferences) => p.creditCardSidebarLabelTemplate },
  { key: "mmh_credit_hide_zero_bills", pick: (p: AppPreferences) => (p.creditBillHideZero ? "1" : "0") },
  { key: "mmh_credit_hide_settled_bills", pick: (p: AppPreferences) => (p.creditBillHideSettled ? "1" : "0") },
  { key: "mmh_display_language", pick: (p: AppPreferences) => p.displayLanguage },
  { key: "mmh_date_display_format", pick: (p: AppPreferences) => p.dateDisplayFormat },
  { key: "sidebar_group_by", pick: (p: AppPreferences) => p.sidebarGroupBy },
  { key: "account_dropdown_group_by", pick: (p: AppPreferences) => p.accountDropdownGroupBy },
  { key: "sidebar_hide_zero", pick: (p: AppPreferences) => String(p.sidebarHideZero) },
  { key: "sidebar_hide_initial_data", pick: (p: AppPreferences) => String(p.sidebarHideInitialData) },
  { key: "sidebar_show_fixed_assets", pick: (p: AppPreferences) => String(p.sidebarShowFixedAssets) },
  { key: "sidebar_show_all_cash_entries", pick: (p: AppPreferences) => String(p.sidebarShowAllCashEntries) },
  { key: "sidebar_show_reimbursements", pick: (p: AppPreferences) => String(p.sidebarShowReimbursements) },
  {
    key: "sidebar_merge_consolidated_credit_cards",
    pick: (p: AppPreferences) => String(p.sidebarMergeConsolidatedCreditCards),
  },
  { key: "detail_date_background", pick: (p: AppPreferences) => String(p.detailDateBackground) },
  { key: "detail_select_on_row_click", pick: (p: AppPreferences) => String(p.detailSelectOnRowClick) },
  { key: "show_opening_setup_button", pick: (p: AppPreferences) => String(p.showOpeningSetupButton) },
  { key: "advanced_data_table_row_height_mode", pick: (p: AppPreferences) => String(p.rowHeightMode) },
  { key: "mmh_account_label_fields", pick: (p: AppPreferences) => serializeAccountLabelFields(p.accountLabelFields) },
  { key: "mmh_account_dropdown_restrict_type", pick: (p: AppPreferences) => (p.accountDropdownRestrictType ? "1" : "0") },
  { key: "mmh_account_usage_sort", pick: (p: AppPreferences) => (p.accountUsageSortEnabled ? "1" : "0") },
  { key: "mmh_repo_occupied_days_mode", pick: (p: AppPreferences) => p.repoOccupiedDaysMode },
  {
    key: "sidebar_money_fund_wallets_as_investments",
    pick: (p: AppPreferences) => (p.sidebarMoneyFundWalletsAsInvestments ? "1" : "0"),
  },
  {
    key: "mmh_loan_debt_includes_unpaid_interest",
    pick: (p: AppPreferences) => (p.loanDebtIncludesUnpaidInterest ? "1" : "0"),
  },
] as const;
