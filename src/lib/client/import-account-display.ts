"use client";

import { useMemo } from "react";
import { accountDropdownFields, buildAccountDisplayOption, distinguishAccountOptions, type AccountDisplayOption, type AccountDisplaySource, type AccountRenderSettings } from "@/lib/account-display";
import { useAccountDisplaySettings } from "@/lib/client/account-display-settings";
import { restrictAccountsByType } from "@/lib/client/account-dropdown-filter";

type ImportAccount = Omit<AccountDisplaySource, "Institution" | "AccountGroup"> & {
  Institution?: { name?: string | null; shortName?: string | null } | null;
  AccountGroup?: { id: string; name?: string | null } | null;
};

export function buildBookAccountDisplayOption(account: ImportAccount, settings: AccountRenderSettings) {
  return buildAccountDisplayOption({
    ...account,
    Institution: account.Institution
      ? {
          name: account.Institution.name ?? null,
          shortName: account.Institution.shortName ?? null,
        }
      : null,
    AccountGroup: account.AccountGroup
      ? {
          id: account.AccountGroup.id,
          name: account.AccountGroup.name ?? null,
        }
      : null,
  }, undefined, settings);
}

function prepareImportDisplays<T extends ImportAccount>(
  accounts: readonly T[], settings: AccountRenderSettings, priority?: (account: T) => number,
) {
  const rows = accounts.map(account => ({
    account, kind: account.kind, priority: priority?.(account) ?? 0, display: buildBookAccountDisplayOption(account, settings),
  })).sort((a, b) => a.priority - b.priority || a.display.selectorLabel.localeCompare(b.display.selectorLabel, "zh-Hans-CN"));
  const options = rows.map(({ display }) => display);
  const byId = new Map(options.map((display) => [display.id, display]));
  // Eligibility belongs to the source account, not its normalized display kind.
  const select = (predicate: (account: T) => boolean) =>
    restrictAccountsByType(rows, ({ account }) => predicate(account)).map(({ display }) => display);
  return { options, byId, select };
}

// Inactive accounts remain selectable for historical statements.
export function buildStatementAccountDisplays<T extends ImportAccount & { isActive?: boolean }>(
  accounts: readonly T[], settings: AccountRenderSettings,
) {
  return prepareImportDisplays(accounts, settings, account => Number(account.isActive === false));
}

export function buildImportAccountDisplays<T extends ImportAccount>(accounts: readonly T[], settings: AccountRenderSettings) {
  return prepareImportDisplays(accounts, settings);
}

export function importAccountPickerOptions(options: readonly AccountDisplayOption[]) {
  return distinguishAccountOptions(options.map(option => ({ id: option.id, ...accountDropdownFields(option) })));
}

export function importAccountReplaceOptions(options: readonly AccountDisplayOption[]) {
  return importAccountPickerOptions(options).map(({ id, label, subLabel, title }) => ({ value: id, label, subLabel, title }));
}

export function useImportAccountDisplays<T extends ImportAccount>(accounts: readonly T[]) {
  const settings = useAccountDisplaySettings();
  return useMemo(() => buildImportAccountDisplays(accounts, settings), [accounts, settings]);
}
