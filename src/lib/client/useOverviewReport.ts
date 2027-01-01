"use client";

import { useEffect, useState } from "react";
import { withBasePath } from "@/lib/base-path";
import type { loadOverviewAssets, loadOverviewInvestment } from "@/lib/server/overview-summary";

export type OverviewScope = { householdId: string; month: string };
type Reports = {
  assets: Awaited<ReturnType<typeof loadOverviewAssets>>;
  investment: Awaited<ReturnType<typeof loadOverviewInvestment>>;
};

function useOverviewReport<K extends keyof Reports>(scope: OverviewScope, kind: K, enabled: boolean) {
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<{
    scope: OverviewScope;
    kind: K;
    attempt: number;
    data: Reports[K] | null;
  }>();
  // Each server render supplies a new scope object, even after a same-ledger refresh.
  const current = result?.scope === scope && result.kind === kind && result.attempt === attempt ? result : undefined;
  useEffect(() => {
    if (!enabled || current) return;
    const controller = new AbortController();
    const { signal } = controller;
    async function load() {
      try {
        const response = await fetch(withBasePath(`/api/v1/overview/report?kind=${kind}`), {
          signal,
          cache: "no-store",
          headers: { "x-overview-household": scope.householdId, "x-overview-month": scope.month },
        });
        if (!response.ok) throw new Error(`Report request failed: ${response.status}`);
        const body: { ok: boolean; data?: Reports[K] } = await response.json();
        if (!body.ok || !body.data) throw new Error("Missing report data");
        if (!signal.aborted) setResult({ scope, kind, attempt, data: body.data });
      } catch (error) {
        if (signal.aborted) return;
        console.error("[overview] Failed to load report", kind, error);
        setResult({ scope, kind, attempt, data: null });
      }
    }
    // Let the initial paint and any immediate effect cleanup run before starting work.
    const timer = window.setTimeout(() => void load(), 0);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [scope, kind, enabled, attempt, current]);
  return { data: current?.data, failed: current?.data === null, retry: () => setAttempt(value => value + 1) };
}

export type OverviewFace = "investPnL" | "cashFlow" | "assets";

export function useOverviewReports(scope: OverviewScope, showInvestment: boolean) {
  const [face, selectFace] = useState<OverviewFace>("cashFlow");
  // Keep a started report alive across tab switches, but not across server renders.
  const [requested, setRequested] = useState<Partial<Record<OverviewFace, OverviewScope>>>({});
  function setFace(next: OverviewFace) {
    selectFace(next);
    if (next !== "cashFlow") setRequested(previous => ({ ...previous, [next]: scope }));
  }
  const investment = useOverviewReport(scope, "investment", showInvestment || face === "investPnL" || requested.investPnL === scope);
  const assets = useOverviewReport(scope, "assets", face === "assets" || requested.assets === scope);
  return { face, setFace, investment, assets };
}
