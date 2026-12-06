"use client";

import { createContext, useContext } from "react";

export type SettingsSearchValue = {
  query: string;
  setQuery: (value: string) => void;
};

export const SettingsSearchContext = createContext<SettingsSearchValue | null>(null);

const noopSearch: SettingsSearchValue = { query: "", setQuery: () => {} };

/**
 * Shared settings search state. The settings layout owns it so the left nav
 * and the catalog page filter together, while the page renders the only
 * visible search input.
 */
export function useSettingsSearch(): SettingsSearchValue {
  return useContext(SettingsSearchContext) ?? noopSearch;
}
