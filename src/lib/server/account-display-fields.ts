import { AccountKind } from "@prisma/client";
import { accountDropdownFields, buildAccountDisplayOption, type AccountDisplaySource, type AccountRenderSettings } from "@/lib/account-display";

// Both settings endpoints expose the same labels and legacy deposit kind.
export function withAccountDisplayFields<T extends AccountDisplaySource>(account: T, settings: AccountRenderSettings) {
  const normalized = account.kind === AccountKind.investment && account.investProductType === "deposit"
    ? { ...account, kind: AccountKind.deposit }
    : account;
  const display = buildAccountDisplayOption(normalized, undefined, settings);
  return {
    ...normalized,
    label: accountDropdownFields(display).label,
    listLabel: display.listLabel,
    selectorLabel: display.selectorLabel,
    selectorCoreLabel: display.selectorCoreLabel,
    fullLabel: display.fullLabel,
    hoverTitle: display.hoverTitle,
    tableHoverTitle: display.tableHoverTitle,
    displaySubLabel: display.subLabel,
  };
}
