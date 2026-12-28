/**
 * In-page settings rows of /settings/display exposed to the settings search
 * (SettingsQuickSearch). The catalog only indexes page-level entries, so
 * words like「合并」that appear on a row title inside the display page would
 * never match — these entries bridge that gap: each one links to the page
 * with an anchor, and the display page scrolls to and highlights that row.
 *
 * The `id` doubles as the DOM anchor: SettingRow / MobileSettingRow on the
 * display page carry the same value in their `anchor` prop. Keep the two in
 * sync when adding a row.
 */
export type DisplaySettingSearchEntry = {
  id: string;
  titleKey: string;
  descKey: string;
};

export const DISPLAY_SETTING_SEARCH_ENTRIES: DisplaySettingSearchEntry[] = [
  { id: "sidebarGroup", titleKey: "settings.display.sidebarGroup", descKey: "settings.display.sidebarGroupDesc" },
  { id: "mergeConsolidatedCreditCards", titleKey: "settings.display.mergeConsolidatedCreditCards", descKey: "settings.display.mergeConsolidatedCreditCardsDesc" },
  { id: "accountDropdownGroupBy", titleKey: "settings.display.accountDropdownGroupBy", descKey: "settings.display.accountDropdownGroupByDesc" },
  { id: "showZero", titleKey: "settings.display.showZero", descKey: "settings.display.showZeroDesc" },
  { id: "showFixedAssets", titleKey: "settings.display.showFixedAssets", descKey: "settings.display.showFixedAssetsDesc" },
  { id: "moneyFundWalletsAsInvestments", titleKey: "settings.display.moneyFundWalletsAsInvestments", descKey: "settings.display.moneyFundWalletsAsInvestmentsDesc" },
  { id: "loanDebtIncludesUnpaidInterest", titleKey: "settings.display.loanDebtIncludesUnpaidInterest", descKey: "settings.display.loanDebtIncludesUnpaidInterestDesc" },
  { id: "showAllCashEntries", titleKey: "settings.display.showAllCashEntries", descKey: "settings.display.showAllCashEntriesDesc" },
  { id: "showReimbursements", titleKey: "settings.display.showReimbursements", descKey: "settings.display.showReimbursementsDesc" },
  { id: "accountDropdownRestrictType", titleKey: "settings.display.accountDropdownRestrictType", descKey: "settings.display.accountDropdownRestrictTypeDesc" },
  { id: "accountUsageSort", titleKey: "settings.display.accountUsageSort", descKey: "settings.display.accountUsageSortDesc" },
  { id: "hideInitialData", titleKey: "settings.display.hideInitialData", descKey: "settings.display.hideInitialDataDesc" },
  { id: "colorScheme", titleKey: "settings.display.colorScheme", descKey: "settings.display.colorSchemeDesc" },
  { id: "detailDateBackground", titleKey: "settings.display.detailDateBackground", descKey: "settings.display.detailDateBackgroundDesc" },
  { id: "detailSelectOnRowClick", titleKey: "settings.display.detailSelectOnRowClick", descKey: "settings.display.detailSelectOnRowClickDesc" },
  { id: "showOpeningSetupButton", titleKey: "settings.display.showOpeningSetupButton", descKey: "settings.display.showOpeningSetupButtonDesc" },
  { id: "detailWindow", titleKey: "settings.display.detailWindow", descKey: "settings.display.detailWindowDesc" },
  { id: "rowHeight", titleKey: "settings.display.rowHeight", descKey: "settings.display.rowHeightDesc" },
  { id: "baseCurrency", titleKey: "settings.display.baseCurrency", descKey: "settings.display.baseCurrencyDesc" },
  { id: "language", titleKey: "settings.display.language", descKey: "settings.display.languageDesc" },
  { id: "timeZone", titleKey: "settings.display.timeZone", descKey: "settings.display.timeZoneDesc" },
  { id: "dateFormat", titleKey: "settings.display.dateFormat", descKey: "settings.display.dateFormatDesc" },
  { id: "accountFormat", titleKey: "settings.display.accountFormat", descKey: "settings.display.accountFormatDesc" },
  { id: "balanceGuard", titleKey: "settings.scheduledTasks.balanceGuard", descKey: "settings.scheduledTasks.balanceGuardDesc" },
];
