"use client";

import { todayDateLocalYmd } from "@/lib/date-utils";

export function firstUseGuideDismissedKey(householdId: string) {
  return `mmh:first-use-guide:dismissed:${householdId}`;
}

export function isFirstUseGuideDismissedToday(householdId: string) {
  try {
    return localStorage.getItem(firstUseGuideDismissedKey(householdId)) === todayDateLocalYmd();
  } catch {
    return false;
  }
}

export function dismissFirstUseGuideToday(householdId: string) {
  try {
    localStorage.setItem(firstUseGuideDismissedKey(householdId), todayDateLocalYmd());
  } catch {
    // ignore quota / private mode
  }
}
