"use client";

import {
  DEFAULT_ACCOUNT_LABEL_FIELDS,
  DEFAULT_CREDIT_CARD_LABEL_TEMPLATE,
  FULL_NAME_CREDIT_CARD_LABEL_TEMPLATE,
  SIDEBAR_CREDIT_CARD_LABEL_TEMPLATE,
  normalizeAccountLabelFields,
  normalizeCreditCardLabelTemplate,
  parseAccountLabelFields,
  serializeAccountLabelFields,
  type AccountLabelField,
} from "@/lib/account-display";
import {
  normalizeDateDisplayFormat,
  type DateDisplayFormat,
} from "@/lib/date-utils";
import {
  DEFAULT_ACCOUNT_USAGE_SORT_ENABLED,
  DEFAULT_REPO_OCCUPIED_DAYS_MODE,
  PREFERENCE_COOKIE_MIRROR,
  normalizeAccountDropdownGroupBy,
  normalizeRepoOccupiedDaysMode,
  type AccountDropdownGroupBy,
  type AppPreferences,
  type RepoOccupiedDaysMode,
} from "@/lib/preferences";
import {
  normalizeRowHeightMode,
  type RowHeightMode,
} from "@/lib/row-height";

export type { DateDisplayFormat } from "@/lib/date-utils";
export {
  DEFAULT_ROW_HEIGHT_MODE,
  ROW_HEIGHT_OPTIONS,
  ROW_HEIGHT_PRESETS,
  normalizeRowHeightMode,
} from "@/lib/row-height";
export type { RowHeightMode } from "@/lib/row-height";

export const SESSION_DAYS_COOKIE = "mmh_session_days";
const FUND_UNITS_DECIMALS_COOKIE = "mmh_fund_units_decimals";
const AI_PANEL_ENABLED_COOKIE = "mmh_ai_panel_enabled";
const TIME_ZONE_COOKIE = "mmh_time_zone";
const CREDIT_CARD_LABEL_MODE_COOKIE = "mmh_credit_card_label_mode";
const CREDIT_CARD_LABEL_TEMPLATE_COOKIE = "mmh_credit_card_label_template";
const CREDIT_CARD_SIDEBAR_LABEL_TEMPLATE_COOKIE = "mmh_credit_card_sidebar_label_template";
const CREDIT_BILL_HIDE_ZERO_COOKIE = "mmh_credit_hide_zero_bills";
const CREDIT_BILL_HIDE_SETTLED_COOKIE = "mmh_credit_hide_settled_bills";
export const DISPLAY_LANGUAGE_COOKIE = "mmh_display_language";
const DATE_DISPLAY_FORMAT_COOKIE = "mmh_date_display_format";
const SIDEBAR_GROUP_BY_KEY = "sidebar_group_by";
const ACCOUNT_DROPDOWN_GROUP_BY_KEY = "account_dropdown_group_by";
const SIDEBAR_HIDE_ZERO_KEY = "sidebar_hide_zero";
const SIDEBAR_HIDE_INITIAL_DATA_KEY = "sidebar_hide_initial_data";
const SIDEBAR_SHOW_FIXED_ASSETS_KEY = "sidebar_show_fixed_assets";
const SIDEBAR_SHOW_ALL_CASH_ENTRIES_KEY = "sidebar_show_all_cash_entries";
const SIDEBAR_SHOW_REIMBURSEMENTS_KEY = "sidebar_show_reimbursements";
const SIDEBAR_MERGE_CONSOLIDATED_CREDIT_CARDS_KEY = "sidebar_merge_consolidated_credit_cards";
const SIDEBAR_MONEY_FUND_WALLETS_AS_INVESTMENTS_KEY = "sidebar_money_fund_wallets_as_investments";
const LOAN_DEBT_INCLUDES_UNPAID_INTEREST_KEY = "mmh_loan_debt_includes_unpaid_interest";
const DETAIL_DATE_BACKGROUND_KEY = "detail_date_background";
const DETAIL_SELECT_ON_ROW_CLICK_KEY = "detail_select_on_row_click";
const SHOW_OPENING_SETUP_BUTTON_KEY = "show_opening_setup_button";
const INVESTMENTS_HIDE_ZERO_KEY = "mmh_investments_hide_zero";
const ACCOUNTS_HIDE_ZERO_KEY = "mmh_accounts_hide_zero";
const ROW_HEIGHT_MODE_KEY = "advanced_data_table_row_height_mode";
export const ACCOUNT_LABEL_FIELDS_COOKIE = "mmh_account_label_fields";
export const ACCOUNT_DROPDOWN_RESTRICT_TYPE_COOKIE = "mmh_account_dropdown_restrict_type";
export const ACCOUNT_USAGE_SORT_KEY = "mmh_account_usage_sort";
export const REPO_OCCUPIED_DAYS_MODE_KEY = "mmh_repo_occupied_days_mode";
const SIDEBAR_COLLAPSED_KEY = "sidebar_collapsed";
const SIDEBAR_OWNER_FILTER_KEY = "sidebar_owner_filter";
const AI_PANEL_COLLAPSED_KEY = "mmh_ai_panel_collapsed";
const SIDE_NAV_TOP_OFFSET_FUND_KEY = "mmh_side_nav_top_offset_fund";
const SIDE_NAV_TOP_OFFSET_ACCOUNT_KEY = "mmh_side_nav_top_offset_account";
export const APP_PREFS_EVENT = "mmh:app-preferences";
/** PreferencesSync 第一次拉取（成功、失败或未登录）结束后派发，供需要等待真值的组件使用。 */
export const APP_PREFS_SETTLED_EVENT = "mmh:app-preferences-settled";
let remotePreferencesSettled = false;
export type SideNavTopOffsetScope = "fund" | "account";
const DEFAULT_SIDE_NAV_TOP_OFFSET_PX = 160;
const MIN_SIDE_NAV_TOP_OFFSET_PX = 72;
const MAX_SIDE_NAV_TOP_OFFSET_PX = 520;

export type SidebarGroupMode = "kind" | "institution" | "accountGroup";
/** 账户下拉分组维度（单一事实来源在 `src/lib/preferences.ts`）。 */
export type { AccountDropdownGroupBy } from "@/lib/preferences";
export type CreditCardLabelMode = "short_last4" | "full_name";
export type DisplayLanguage = "zh-CN" | "en-US" | "ja-JP";

type AppPreferencesSnapshot = {
  sessionDays: number;
  fundUnitsDecimals: number;
  aiPanelEnabled: boolean;
  timeZone: string;
  creditCardLabelMode: CreditCardLabelMode;
  creditCardLabelTemplate: string;
  creditCardSidebarLabelTemplate: string;
  creditBillHideZero: boolean;
  creditBillHideSettled: boolean;
  displayLanguage: DisplayLanguage;
  dateDisplayFormat: DateDisplayFormat;
  sidebarGroupBy: SidebarGroupMode;
  accountDropdownGroupBy: AccountDropdownGroupBy;
  sidebarOwnerFilter: string;
  sidebarHideZero: boolean;
  sidebarHideInitialData: boolean;
  sidebarShowFixedAssets: boolean;
  sidebarShowAllCashEntries: boolean;
  sidebarShowReimbursements: boolean;
  sidebarMergeConsolidatedCreditCards: boolean;
  sidebarMoneyFundWalletsAsInvestments: boolean;
  detailDateBackground: boolean;
  detailSelectOnRowClick: boolean;
  showOpeningSetupButton: boolean;
  rowHeightMode: RowHeightMode;
  sidebarCollapsed: boolean;
  accountLabelFields: AccountLabelField[];
  accountDropdownRestrictType: boolean;
  accountUsageSortEnabled: boolean;
  repoOccupiedDaysMode: RepoOccupiedDaysMode;
  loanDebtIncludesUnpaidInterest: boolean;
};

const DEFAULT_SESSION_DAYS = 30;
const DEFAULT_FUND_UNITS_DECIMALS = 2;
const DEFAULT_TIME_ZONE = "Asia/Shanghai";
const DEFAULT_CREDIT_CARD_LABEL_MODE: CreditCardLabelMode = "short_last4";
const DEFAULT_DISPLAY_LANGUAGE: DisplayLanguage = "zh-CN";

function parseCookieValue(name: string): string | null {
  if (typeof document === "undefined") return null;
  const match = document.cookie.match(new RegExp(`(?:^|; )${name}=([^;]*)`));
  return match ? decodeURIComponent(match[1]) : null;
}

function setCookieValue(name: string, value: string) {
  if (typeof document === "undefined") return;
  document.cookie = `${name}=${encodeURIComponent(value)}; path=/; max-age=${60 * 60 * 24 * 365}; samesite=lax`;
}

function emitPreferencesChanged() {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(APP_PREFS_EVENT, { detail: getAppPreferences() }));
}

function getSessionDaysPreference(): number {
  const raw = parseCookieValue(SESSION_DAYS_COOKIE);
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_SESSION_DAYS;
  return Math.min(Math.round(n), 365);
}


function getFundUnitsDecimalsPreference(): number {
  const raw = parseCookieValue(FUND_UNITS_DECIMALS_COOKIE);
  const n = Number(raw);
  if (!Number.isFinite(n)) return DEFAULT_FUND_UNITS_DECIMALS;
  return Math.min(Math.max(Math.round(n), 0), 6);
}


export function getAiPanelEnabledPreference(): boolean {
  const raw = parseCookieValue(AI_PANEL_ENABLED_COOKIE);
  return raw === null ? true : raw === "true" || raw === "1";
}


export function getTimeZonePreference(): string {
  return parseCookieValue(TIME_ZONE_COOKIE) || DEFAULT_TIME_ZONE;
}

/** 只写具体时区；「跟随系统」在服务端没有意义，已彻底移除。 */
export function setTimeZonePreference(timeZone: string) {
  if (typeof document === "undefined") return;
  const normalizedTimeZone = timeZone.trim() || DEFAULT_TIME_ZONE;
  document.cookie = `${TIME_ZONE_COOKIE}=${encodeURIComponent(normalizedTimeZone)}; path=/; max-age=${60 * 60 * 24 * 365}; samesite=lax`;
  emitPreferencesChanged();
}

function getCreditCardLabelModePreference(): CreditCardLabelMode {
  return parseCookieValue(CREDIT_CARD_LABEL_MODE_COOKIE) === "full_name" ? "full_name" : DEFAULT_CREDIT_CARD_LABEL_MODE;
}


export function getCreditCardLabelTemplatePreference(): string {
  const mode = getCreditCardLabelModePreference();
  return normalizeCreditCardLabelTemplate(parseCookieValue(CREDIT_CARD_LABEL_TEMPLATE_COOKIE), mode);
}

function getCreditCardSidebarLabelTemplatePreference(): string {
  const value = parseCookieValue(CREDIT_CARD_SIDEBAR_LABEL_TEMPLATE_COOKIE);
  return value ? normalizeCreditCardLabelTemplate(value, "short_last4") : SIDEBAR_CREDIT_CARD_LABEL_TEMPLATE;
}



function getCreditBillHideZeroPreference(): boolean {
  const raw = parseCookieValue(CREDIT_BILL_HIDE_ZERO_COOKIE);
  return raw === "1" || raw === "true";
}

export function setCreditBillHideZeroPreference(value: boolean) {
  if (typeof document === "undefined") return;
  setCookieValue(CREDIT_BILL_HIDE_ZERO_COOKIE, value ? "1" : "0");
  emitPreferencesChanged();
}

function getCreditBillHideSettledPreference(): boolean {
  const raw = parseCookieValue(CREDIT_BILL_HIDE_SETTLED_COOKIE);
  return raw === "1" || raw === "true";
}

export function setCreditBillHideSettledPreference(value: boolean) {
  if (typeof document === "undefined") return;
  setCookieValue(CREDIT_BILL_HIDE_SETTLED_COOKIE, value ? "1" : "0");
  emitPreferencesChanged();
}

export function normalizeDisplayLanguage(value: unknown): DisplayLanguage {
  if (value === "en-US" || value === "ja-JP" || value === "zh-CN") return value;
  return DEFAULT_DISPLAY_LANGUAGE;
}

export function getDisplayLanguagePreference(): DisplayLanguage {
  return normalizeDisplayLanguage(parseCookieValue(DISPLAY_LANGUAGE_COOKIE));
}

export function getDateDisplayFormatPreference(): DateDisplayFormat {
  return normalizeDateDisplayFormat(parseCookieValue(DATE_DISPLAY_FORMAT_COOKIE));
}

export function setDateDisplayFormatPreference(value: DateDisplayFormat) {
  if (typeof document === "undefined") return;
  setCookieValue(DATE_DISPLAY_FORMAT_COOKIE, normalizeDateDisplayFormat(value));
  emitPreferencesChanged();
}

export function setDisplayLanguagePreference(value: DisplayLanguage) {
  if (typeof document === "undefined") return;
  setCookieValue(DISPLAY_LANGUAGE_COOKIE, normalizeDisplayLanguage(value));
  emitPreferencesChanged();
}

export function getSidebarGroupPreference(): SidebarGroupMode {
  const normalize = (value: string | null): SidebarGroupMode =>
    value === "institution" || value === "accountGroup" ? value : "kind";
  try {
    return normalize(localStorage.getItem(SIDEBAR_GROUP_BY_KEY) ?? parseCookieValue(SIDEBAR_GROUP_BY_KEY));
  } catch {
    return normalize(parseCookieValue(SIDEBAR_GROUP_BY_KEY));
  }
}

/**
 * 账户下拉的分组维度。默认 `owner`（按所有人），与历史行为一致；
 * 用户在「设置 → 显示」里可以换成按账户分组标签或按机构。
 */
export function getAccountDropdownGroupByPreference(): AccountDropdownGroupBy {
  return normalizeAccountDropdownGroupBy(parseCookieValue(ACCOUNT_DROPDOWN_GROUP_BY_KEY));
}

export function setAccountDropdownGroupByPreference(mode: AccountDropdownGroupBy) {
  if (typeof document === "undefined") return;
  setCookieValue(ACCOUNT_DROPDOWN_GROUP_BY_KEY, mode);
  emitPreferencesChanged();
}

export function setSidebarGroupPreference(mode: SidebarGroupMode) {
  try {
    localStorage.setItem(SIDEBAR_GROUP_BY_KEY, mode);
  } catch {}
  setCookieValue(SIDEBAR_GROUP_BY_KEY, mode);
  emitPreferencesChanged();
}

export function getSidebarOwnerFilterPreference(): string {
  try {
    return localStorage.getItem(SIDEBAR_OWNER_FILTER_KEY) ?? parseCookieValue(SIDEBAR_OWNER_FILTER_KEY) ?? "";
  } catch {
    return parseCookieValue(SIDEBAR_OWNER_FILTER_KEY) ?? "";
  }
}

export function setSidebarOwnerFilterPreference(value: string) {
  try {
    localStorage.setItem(SIDEBAR_OWNER_FILTER_KEY, value);
  } catch {}
  setCookieValue(SIDEBAR_OWNER_FILTER_KEY, value);
  emitPreferencesChanged();
}

export function getSidebarHideZeroPreference(): boolean {
  try {
    const value = localStorage.getItem(SIDEBAR_HIDE_ZERO_KEY) ?? parseCookieValue(SIDEBAR_HIDE_ZERO_KEY);
    return value === "true";
  } catch {
    return parseCookieValue(SIDEBAR_HIDE_ZERO_KEY) === "true";
  }
}

export function setSidebarHideZeroPreference(value: boolean) {
  try {
    localStorage.setItem(SIDEBAR_HIDE_ZERO_KEY, String(value));
  } catch {}
  setCookieValue(SIDEBAR_HIDE_ZERO_KEY, String(value));
  emitPreferencesChanged();
}

export function getSidebarHideInitialDataPreference(): boolean {
  try {
    const value = localStorage.getItem(SIDEBAR_HIDE_INITIAL_DATA_KEY) ?? parseCookieValue(SIDEBAR_HIDE_INITIAL_DATA_KEY);
    return value === "true";
  } catch {
    return parseCookieValue(SIDEBAR_HIDE_INITIAL_DATA_KEY) === "true";
  }
}

export function setSidebarHideInitialDataPreference(value: boolean) {
  try {
    localStorage.setItem(SIDEBAR_HIDE_INITIAL_DATA_KEY, String(value));
  } catch {}
  setCookieValue(SIDEBAR_HIDE_INITIAL_DATA_KEY, String(value));
  emitPreferencesChanged();
}

export function getSidebarShowFixedAssetsPreference(): boolean {
  try {
    const value = localStorage.getItem(SIDEBAR_SHOW_FIXED_ASSETS_KEY) ?? parseCookieValue(SIDEBAR_SHOW_FIXED_ASSETS_KEY);
    if (value == null) return true;
    return value === "true" || value === "1";
  } catch {
    const value = parseCookieValue(SIDEBAR_SHOW_FIXED_ASSETS_KEY);
    if (value == null) return true;
    return value === "true" || value === "1";
  }
}

export function setSidebarShowFixedAssetsPreference(value: boolean) {
  try {
    localStorage.setItem(SIDEBAR_SHOW_FIXED_ASSETS_KEY, String(value));
  } catch {}
  setCookieValue(SIDEBAR_SHOW_FIXED_ASSETS_KEY, String(value));
  emitPreferencesChanged();
}

export function getSidebarShowAllCashEntriesPreference(): boolean {
  try {
    const value = localStorage.getItem(SIDEBAR_SHOW_ALL_CASH_ENTRIES_KEY) ?? parseCookieValue(SIDEBAR_SHOW_ALL_CASH_ENTRIES_KEY);
    if (value == null) return true;
    return value === "true" || value === "1";
  } catch {
    const value = parseCookieValue(SIDEBAR_SHOW_ALL_CASH_ENTRIES_KEY);
    if (value == null) return true;
    return value === "true" || value === "1";
  }
}

export function setSidebarShowAllCashEntriesPreference(value: boolean) {
  try {
    localStorage.setItem(SIDEBAR_SHOW_ALL_CASH_ENTRIES_KEY, String(value));
  } catch {}
  setCookieValue(SIDEBAR_SHOW_ALL_CASH_ENTRIES_KEY, String(value));
  emitPreferencesChanged();
}

export function getSidebarShowReimbursementsPreference(): boolean {
  try {
    const value = localStorage.getItem(SIDEBAR_SHOW_REIMBURSEMENTS_KEY) ?? parseCookieValue(SIDEBAR_SHOW_REIMBURSEMENTS_KEY);
    if (value == null) return true;
    return value === "true" || value === "1";
  } catch {
    const value = parseCookieValue(SIDEBAR_SHOW_REIMBURSEMENTS_KEY);
    if (value == null) return true;
    return value === "true" || value === "1";
  }
}

export function setSidebarShowReimbursementsPreference(value: boolean) {
  try {
    localStorage.setItem(SIDEBAR_SHOW_REIMBURSEMENTS_KEY, String(value));
  } catch {}
  setCookieValue(SIDEBAR_SHOW_REIMBURSEMENTS_KEY, String(value));
  emitPreferencesChanged();
}

/** 合并账单信用卡在侧边栏是否折叠成「机构·信用卡」一条（默认关，保持原行为）。 */
export function getSidebarMergeConsolidatedCreditCardsPreference(): boolean {
  try {
    const value = localStorage.getItem(SIDEBAR_MERGE_CONSOLIDATED_CREDIT_CARDS_KEY)
      ?? parseCookieValue(SIDEBAR_MERGE_CONSOLIDATED_CREDIT_CARDS_KEY);
    return value === "true" || value === "1";
  } catch {
    return parseCookieValue(SIDEBAR_MERGE_CONSOLIDATED_CREDIT_CARDS_KEY) === "true";
  }
}

export function setSidebarMergeConsolidatedCreditCardsPreference(value: boolean) {
  try {
    localStorage.setItem(SIDEBAR_MERGE_CONSOLIDATED_CREDIT_CARDS_KEY, String(value));
  } catch {}
  setCookieValue(SIDEBAR_MERGE_CONSOLIDATED_CREDIT_CARDS_KEY, String(value));
  emitPreferencesChanged();
}

/**
 * 侧边栏是否把「绑定了货币基金的电子钱包」归到「投资」分组（默认关）。
 * 只影响显示位置：账户类型、导航目标、余额口径都不变。
 */
export function getSidebarMoneyFundWalletsAsInvestmentsPreference(): boolean {
  try {
    const value = localStorage.getItem(SIDEBAR_MONEY_FUND_WALLETS_AS_INVESTMENTS_KEY)
      ?? parseCookieValue(SIDEBAR_MONEY_FUND_WALLETS_AS_INVESTMENTS_KEY);
    return value === "true" || value === "1";
  } catch {
    const value = parseCookieValue(SIDEBAR_MONEY_FUND_WALLETS_AS_INVESTMENTS_KEY);
    return value === "true" || value === "1";
  }
}

export function setSidebarMoneyFundWalletsAsInvestmentsPreference(value: boolean) {
  try {
    localStorage.setItem(SIDEBAR_MONEY_FUND_WALLETS_AS_INVESTMENTS_KEY, String(value));
  } catch {}
  setCookieValue(SIDEBAR_MONEY_FUND_WALLETS_AS_INVESTMENTS_KEY, String(value));
  emitPreferencesChanged();
}

/** 贷款欠款口径是否包含未来未付利息（默认关：只按剩余本金）。 */
export function getLoanDebtIncludesUnpaidInterestPreference(): boolean {
  try {
    const value = localStorage.getItem(LOAN_DEBT_INCLUDES_UNPAID_INTEREST_KEY)
      ?? parseCookieValue(LOAN_DEBT_INCLUDES_UNPAID_INTEREST_KEY);
    return value === "true" || value === "1";
  } catch {
    const value = parseCookieValue(LOAN_DEBT_INCLUDES_UNPAID_INTEREST_KEY);
    return value === "true" || value === "1";
  }
}

export function setLoanDebtIncludesUnpaidInterestPreference(value: boolean) {
  try {
    localStorage.setItem(LOAN_DEBT_INCLUDES_UNPAID_INTEREST_KEY, String(value));
  } catch {}
  setCookieValue(LOAN_DEBT_INCLUDES_UNPAID_INTEREST_KEY, String(value));
  emitPreferencesChanged();
}

/** 投资账户页是否隐藏市值为 0 的账户（本机显示偏好，不影响侧边栏与其他页面）。 */
export function getInvestmentsHideZeroPreference(): boolean {
  try {
    const value = localStorage.getItem(INVESTMENTS_HIDE_ZERO_KEY) ?? parseCookieValue(INVESTMENTS_HIDE_ZERO_KEY);
    return value === "true" || value === "1";
  } catch {
    const value = parseCookieValue(INVESTMENTS_HIDE_ZERO_KEY);
    return value === "true" || value === "1";
  }
}

export function setInvestmentsHideZeroPreference(value: boolean) {
  try {
    localStorage.setItem(INVESTMENTS_HIDE_ZERO_KEY, String(value));
  } catch {}
  setCookieValue(INVESTMENTS_HIDE_ZERO_KEY, value ? "1" : "0");
  emitPreferencesChanged();
}

/** 账户页手机列表是否隐藏 0 余额账户。未设置过时保持原来的「默认隐藏」。 */
export function getAccountsHideZeroPreference(): boolean {
  const read = (value: string | null) => (value == null ? true : value === "true" || value === "1");
  try {
    return read(localStorage.getItem(ACCOUNTS_HIDE_ZERO_KEY) ?? parseCookieValue(ACCOUNTS_HIDE_ZERO_KEY));
  } catch {
    return read(parseCookieValue(ACCOUNTS_HIDE_ZERO_KEY));
  }
}

export function setAccountsHideZeroPreference(value: boolean) {
  try {
    localStorage.setItem(ACCOUNTS_HIDE_ZERO_KEY, String(value));
  } catch {}
  setCookieValue(ACCOUNTS_HIDE_ZERO_KEY, value ? "1" : "0");
  emitPreferencesChanged();
}

export function getDetailDateBackgroundPreference(): boolean {
  try {
    const value = localStorage.getItem(DETAIL_DATE_BACKGROUND_KEY) ?? parseCookieValue(DETAIL_DATE_BACKGROUND_KEY);
    return value === "true" || value === "1";
  } catch {
    const value = parseCookieValue(DETAIL_DATE_BACKGROUND_KEY);
    return value === "true" || value === "1";
  }
}

export function setDetailDateBackgroundPreference(value: boolean) {
  try {
    localStorage.setItem(DETAIL_DATE_BACKGROUND_KEY, String(value));
  } catch {}
  setCookieValue(DETAIL_DATE_BACKGROUND_KEY, String(value));
  emitPreferencesChanged();
}

/**
 * 交易明细单击行即勾选复选。默认开（与历史行为一致）；关闭后单击行不再勾选，
 * 选择只能走行首勾选框，双击仍是打开编辑窗。
 */
export function getDetailSelectOnRowClickPreference(): boolean {
  try {
    const value = localStorage.getItem(DETAIL_SELECT_ON_ROW_CLICK_KEY) ?? parseCookieValue(DETAIL_SELECT_ON_ROW_CLICK_KEY);
    return value === "false" || value === "0" ? false : true;
  } catch {
    const value = parseCookieValue(DETAIL_SELECT_ON_ROW_CLICK_KEY);
    return value === "false" || value === "0" ? false : true;
  }
}

export function setDetailSelectOnRowClickPreference(value: boolean) {
  try {
    localStorage.setItem(DETAIL_SELECT_ON_ROW_CLICK_KEY, String(value));
  } catch {}
  setCookieValue(DETAIL_SELECT_ON_ROW_CLICK_KEY, String(value));
  emitPreferencesChanged();
}

/** 投资账户视图表头的「期初建账」入口是否显示。默认开，用户可在个性化里关闭。 */
export function getShowOpeningSetupButtonPreference(): boolean {
  try {
    const value = localStorage.getItem(SHOW_OPENING_SETUP_BUTTON_KEY) ?? parseCookieValue(SHOW_OPENING_SETUP_BUTTON_KEY);
    return value === "false" || value === "0" ? false : true;
  } catch {
    const value = parseCookieValue(SHOW_OPENING_SETUP_BUTTON_KEY);
    return value === "false" || value === "0" ? false : true;
  }
}

export function setShowOpeningSetupButtonPreference(value: boolean) {
  try {
    localStorage.setItem(SHOW_OPENING_SETUP_BUTTON_KEY, String(value));
  } catch {}
  setCookieValue(SHOW_OPENING_SETUP_BUTTON_KEY, String(value));
  emitPreferencesChanged();
}

export function getRowHeightModePreference(): RowHeightMode {
  // cookie 是 PreferencesSync 从数据库拉回后写入的镜像，优先级高于本机 localStorage。
  let raw = parseCookieValue(ROW_HEIGHT_MODE_KEY);
  if (raw == null || raw.trim() === "") {
    try {
      raw = localStorage.getItem(ROW_HEIGHT_MODE_KEY);
    } catch {
      raw = null;
    }
  }
  return normalizeRowHeightMode(raw);
}

/**
 * 本机是否已有行高偏好的 cookie 镜像。
 *
 * localStorage 只是 cookie 不可用时的兜底，可能落后于数据库；没有 cookie 镜像时
 * 应等 PreferencesSync 拉回真值再测量，避免按旧值量出错误页大小。
 */
export function hasStoredRowHeightModePreference(): boolean {
  const cookie = parseCookieValue(ROW_HEIGHT_MODE_KEY);
  return cookie != null && cookie.trim() !== "";
}

export function markRemotePreferencesSettled() {
  if (remotePreferencesSettled) return;
  remotePreferencesSettled = true;
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event(APP_PREFS_SETTLED_EVENT));
  }
}

export function areRemotePreferencesSettled() {
  return remotePreferencesSettled;
}

export function setRowHeightModePreference(value: RowHeightMode) {
  const normalized = normalizeRowHeightMode(value);
  try {
    localStorage.setItem(ROW_HEIGHT_MODE_KEY, String(normalized));
  } catch {}
  setCookieValue(ROW_HEIGHT_MODE_KEY, String(normalized));
  emitPreferencesChanged();
}

export function getSidebarCollapsedPreference(): boolean {
  try {
    const value = localStorage.getItem(SIDEBAR_COLLAPSED_KEY) ?? parseCookieValue(SIDEBAR_COLLAPSED_KEY);
    return value === "true";
  } catch {
    return parseCookieValue(SIDEBAR_COLLAPSED_KEY) === "true";
  }
}

export function setSidebarCollapsedPreference(value: boolean) {
  try {
    localStorage.setItem(SIDEBAR_COLLAPSED_KEY, String(value));
  } catch {}
  setCookieValue(SIDEBAR_COLLAPSED_KEY, String(value));
  emitPreferencesChanged();
}

function sideNavTopOffsetKey(scope: SideNavTopOffsetScope) {
  return scope === "account" ? SIDE_NAV_TOP_OFFSET_ACCOUNT_KEY : SIDE_NAV_TOP_OFFSET_FUND_KEY;
}

export function normalizeSideNavTopOffsetPx(value: unknown): number {
  // No stored preference (null/undefined/blank) must fall back to the default,
  // not to 0 (Number(null) === 0) which would clamp to the minimum.
  if (value == null || value === "") return DEFAULT_SIDE_NAV_TOP_OFFSET_PX;
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) return DEFAULT_SIDE_NAV_TOP_OFFSET_PX;
  return Math.min(MAX_SIDE_NAV_TOP_OFFSET_PX, Math.max(MIN_SIDE_NAV_TOP_OFFSET_PX, Math.round(n)));
}

/** Stored offset, or null when the user never dragged the buttons. */
export function getStoredSideNavTopOffset(scope: SideNavTopOffsetScope): number | null {
  const key = sideNavTopOffsetKey(scope);
  let raw: string | null = null;
  try {
    const stored = localStorage.getItem(key);
    raw = stored == null || stored === "" ? parseCookieValue(key) : stored;
  } catch {
    raw = parseCookieValue(key);
  }
  if (raw == null || raw === "") return null;
  return normalizeSideNavTopOffsetPx(raw);
}

export function getSideNavTopOffsetPreference(scope: SideNavTopOffsetScope): number {
  const key = sideNavTopOffsetKey(scope);
  try {
    const stored = localStorage.getItem(key);
    const raw = stored == null || stored === "" ? parseCookieValue(key) : stored;
    return normalizeSideNavTopOffsetPx(raw);
  } catch {
    return normalizeSideNavTopOffsetPx(parseCookieValue(key));
  }
}

export function setSideNavTopOffsetPreference(scope: SideNavTopOffsetScope, value: number) {
  const key = sideNavTopOffsetKey(scope);
  const normalized = normalizeSideNavTopOffsetPx(value);
  try {
    localStorage.setItem(key, String(normalized));
  } catch {}
  setCookieValue(key, String(normalized));
  emitPreferencesChanged();
}

export function getAiPanelCollapsedPreference(): boolean {
  try {
    const value = localStorage.getItem(AI_PANEL_COLLAPSED_KEY) ?? parseCookieValue(AI_PANEL_COLLAPSED_KEY);
    return value === "1" || value === "true";
  } catch {
    const value = parseCookieValue(AI_PANEL_COLLAPSED_KEY);
    return value === "1" || value === "true";
  }
}

export function setAiPanelCollapsedPreference(value: boolean) {
  try {
    localStorage.setItem(AI_PANEL_COLLAPSED_KEY, value ? "1" : "0");
  } catch {}
  setCookieValue(AI_PANEL_COLLAPSED_KEY, value ? "1" : "0");
}

export function getAccountLabelFieldsPreference(): AccountLabelField[] {
  const raw = parseCookieValue(ACCOUNT_LABEL_FIELDS_COOKIE);
  if (raw == null) return [...DEFAULT_ACCOUNT_LABEL_FIELDS];
  return parseAccountLabelFields(raw);
}

export function setAccountLabelFieldsPreference(fields: AccountLabelField[]) {
  const normalized = normalizeAccountLabelFields(fields);
  setCookieValue(ACCOUNT_LABEL_FIELDS_COOKIE, serializeAccountLabelFields(normalized));
  emitPreferencesChanged();
}

export function getAppPreferences(): AppPreferencesSnapshot {
  return {
    sessionDays: getSessionDaysPreference(),
    fundUnitsDecimals: getFundUnitsDecimalsPreference(),
    aiPanelEnabled: getAiPanelEnabledPreference(),
    timeZone: getTimeZonePreference(),
    creditCardLabelMode: getCreditCardLabelModePreference(),
    creditCardLabelTemplate: getCreditCardLabelTemplatePreference(),
    creditCardSidebarLabelTemplate: getCreditCardSidebarLabelTemplatePreference(),
    creditBillHideZero: getCreditBillHideZeroPreference(),
    creditBillHideSettled: getCreditBillHideSettledPreference(),
    displayLanguage: getDisplayLanguagePreference(),
    dateDisplayFormat: getDateDisplayFormatPreference(),
    sidebarGroupBy: getSidebarGroupPreference(),
    accountDropdownGroupBy: getAccountDropdownGroupByPreference(),
    sidebarOwnerFilter: getSidebarOwnerFilterPreference(),
    sidebarHideZero: getSidebarHideZeroPreference(),
    sidebarHideInitialData: getSidebarHideInitialDataPreference(),
    sidebarShowFixedAssets: getSidebarShowFixedAssetsPreference(),
    sidebarShowAllCashEntries: getSidebarShowAllCashEntriesPreference(),
    sidebarShowReimbursements: getSidebarShowReimbursementsPreference(),
    sidebarMergeConsolidatedCreditCards: getSidebarMergeConsolidatedCreditCardsPreference(),
    sidebarMoneyFundWalletsAsInvestments: getSidebarMoneyFundWalletsAsInvestmentsPreference(),
    detailDateBackground: getDetailDateBackgroundPreference(),
    detailSelectOnRowClick: getDetailSelectOnRowClickPreference(),
    showOpeningSetupButton: getShowOpeningSetupButtonPreference(),
    rowHeightMode: getRowHeightModePreference(),
    sidebarCollapsed: getSidebarCollapsedPreference(),
    accountLabelFields: getAccountLabelFieldsPreference(),
    accountDropdownRestrictType: getAccountDropdownRestrictTypePreference(),
    accountUsageSortEnabled: getAccountUsageSortEnabledPreference(),
    repoOccupiedDaysMode: getRepoOccupiedDaysModePreference(),
    loanDebtIncludesUnpaidInterest: getLoanDebtIncludesUnpaidInterestPreference(),
  };
}

/**
 * 用服务端（DB）返回的设置覆盖本地 cookie 镜像。
 *
 * cookie 不再是真源：换浏览器、清缓存、换设备之后，`PreferencesSync` 调一次
 * `GET /api/v1/settings/app-preferences` 就能把设置恢复到这台设备上。
 */
export function applyRemotePreferences(preferences: AppPreferences) {
  if (typeof document === "undefined") return;
  for (const { key, pick } of PREFERENCE_COOKIE_MIRROR) {
    setCookieValue(key, pick(preferences));
  }
  markRemotePreferencesSettled();
  emitPreferencesChanged();
}

const DEFAULT_ACCOUNT_DROPDOWN_RESTRICT_TYPE = true;

export function getAccountDropdownRestrictTypePreference(): boolean {
  try {
    const value = localStorage.getItem(ACCOUNT_DROPDOWN_RESTRICT_TYPE_COOKIE) ?? parseCookieValue(ACCOUNT_DROPDOWN_RESTRICT_TYPE_COOKIE);
    return value === "false" ? false : DEFAULT_ACCOUNT_DROPDOWN_RESTRICT_TYPE;
  } catch {
    return parseCookieValue(ACCOUNT_DROPDOWN_RESTRICT_TYPE_COOKIE) === "false" ? false : DEFAULT_ACCOUNT_DROPDOWN_RESTRICT_TYPE;
  }
}

export function setAccountDropdownRestrictTypePreference(value: boolean) {
  try {
    localStorage.setItem(ACCOUNT_DROPDOWN_RESTRICT_TYPE_COOKIE, String(value));
  } catch {}
  setCookieValue(ACCOUNT_DROPDOWN_RESTRICT_TYPE_COOKIE, String(value));
  emitPreferencesChanged();
}

/**
 * 侧边栏 / 账户下拉是否按「最近一个月的记账频率」重排。
 * 关掉后所有账户选择器保持账户原始顺序（不再是按次数 / 最近使用乱跳）。
 *
 * 这是走数据库的正式设置，读的时候以 cookie 镜像为准（PreferencesSync 用
 * GET 的结果校准它）；localStorage 只作为镜像彻底不可用时的兜底。
 */
export function getAccountUsageSortEnabledPreference(): boolean {
  let raw = parseCookieValue(ACCOUNT_USAGE_SORT_KEY);
  if (!raw) {
    try {
      raw = localStorage.getItem(ACCOUNT_USAGE_SORT_KEY);
    } catch {
      raw = null;
    }
  }
  if (!raw) return DEFAULT_ACCOUNT_USAGE_SORT_ENABLED;
  return raw === "1" || raw === "true";
}

export function setAccountUsageSortEnabledPreference(value: boolean) {
  try {
    localStorage.setItem(ACCOUNT_USAGE_SORT_KEY, value ? "1" : "0");
  } catch {}
  setCookieValue(ACCOUNT_USAGE_SORT_KEY, value ? "1" : "0");
  emitPreferencesChanged();
}

/**
 * 逆回购占款天数口径。表单预览与提交都要用它，否则屏幕上算的利息和落账的利息
 * 会是两套数（服务端按 DB 里的值，客户端按 cookie 镜像，两边由同一个 PUT 同步）。
 */
export function getRepoOccupiedDaysModePreference(): RepoOccupiedDaysMode {
  return normalizeRepoOccupiedDaysMode(parseCookieValue(REPO_OCCUPIED_DAYS_MODE_KEY));
}

export function setRepoOccupiedDaysModePreference(value: RepoOccupiedDaysMode) {
  setCookieValue(REPO_OCCUPIED_DAYS_MODE_KEY, normalizeRepoOccupiedDaysMode(value));
  emitPreferencesChanged();
}

export type { RepoOccupiedDaysMode } from "@/lib/preferences";
