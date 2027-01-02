"use client";

import Link from "next/link";
import { useEffect, useMemo, useState } from "react";
import {
  ArrowLeftRight,
  Banknote,
  ChevronDown,
  ChevronRight,
  Coins,
  CreditCard,
  HandCoins,
  Landmark,
  PiggyBank,
  Shield,
  Wallet,
} from "lucide-react";

import { AccountDisplay, accountHintProps } from "@/components/AccountDisplay";
import { formatCurrencyMoney } from "@/lib/format";
import { pnlClassFromRedUp } from "@/lib/client/colors";
import {
  APP_PREFS_EVENT,
  getAccountsHideZeroPreference,
  getSidebarMergeConsolidatedCreditCardsPreference,
  setAccountsHideZeroPreference,
} from "@/lib/client/appPreferences";
import { HideZeroIconButton } from "@/components/HideZeroIconButton";
import { useI18n } from "@/lib/i18n";

type TFunc = (key: string, params?: Record<string, string | number>) => string;

type AccountRow = {
  id: string;
  name: string;
  hoverTitle?: string;
  kind: string;
  groupName: string;
  balance: number;
  currency?: string;
  convertedBalance?: number | null;
  parentId?: string | null;
};

type CreditRow = AccountRow & {
  creditLimit: number;
  availableLimit: number;
  currentBill: number;
  /** 合并账单组的去重键：组内每张卡余额相同，合计同键只应计一次。 */
  creditBillStorageId?: string | null;
  /** 合并账单组键（同账簿 + 同机构 + 同所有人）；仅合并账单信用卡有值。 */
  creditBillGroupKey?: string | null;
  /** 多币种信用卡父子关系：子户已由父卡汇总，合计只计父卡。 */
  parentId?: string | null;
  /** 折叠后的「机构·信用卡」行：承载组内全部卡 id。 */
  creditBillGroupAccountIds?: string[];
  /** 「机构·信用卡」行标题里的机构名。 */
  institutionName?: string | null;
};

type AccountGroup = {
  kind: string;
  label: string;
  accounts: AccountRow[];
};

export function MobileAccounts({
  assetTotal,
  baseCurrency,
  groups,
  creditAccounts,
  activeTab,
  initialMergeConsolidatedCreditCards = false,
  insuranceCount,
  liabilityCount,
  isRedUp,
}: {
  assetTotal: number;
  baseCurrency: string;
  groups: AccountGroup[];
  creditAccounts: CreditRow[];
  activeTab: "assets" | "other" | "credit";
  initialMergeConsolidatedCreditCards?: boolean;
  insuranceCount: number;
  liabilityCount: number;
  isRedUp: boolean;
}) {
  const { t } = useI18n();
  const [hideZero, setHideZero] = useState(true);
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [mergeConsolidatedCreditCards, setMergeConsolidatedCreditCards] = useState(initialMergeConsolidatedCreditCards);

  // 设置页改完开关会广播，回到这一页时立刻跟上（首屏值由服务端从 cookie 镜像传入）。
  useEffect(() => {
    const sync = () => {
      setMergeConsolidatedCreditCards(getSidebarMergeConsolidatedCreditCardsPreference());
      setHideZero(getAccountsHideZeroPreference());
    };
    sync();
    window.addEventListener(APP_PREFS_EVENT, sync);
    return () => window.removeEventListener(APP_PREFS_EVENT, sync);
  }, []);

  /**
   * 合并账单信用卡折叠：与侧边栏同一口径 —— 同机构 + 同所有人的合并账单组
   * 只留一条「机构·信用卡」，余额沿用组内主卡（组内每张卡本就显示同一份账单）。
   * 独立账单 / 附属卡（没有组键）仍逐张显示。
   */
  const creditRows = useMemo(() => {
    if (!mergeConsolidatedCreditCards) return creditAccounts;
    const membersByGroup = new Map<string, CreditRow[]>();
    for (const account of creditAccounts) {
      if (!account.creditBillGroupKey || account.parentId) continue;
      const members = membersByGroup.get(account.creditBillGroupKey) ?? [];
      members.push(account);
      membersByGroup.set(account.creditBillGroupKey, members);
    }
    if (membersByGroup.size === 0) return creditAccounts;
    const emitted = new Set<string>();
    return creditAccounts.flatMap((account): CreditRow[] => {
      const key = account.creditBillGroupKey;
      if (!key || account.parentId) return [account];
      if (emitted.has(key)) return [];
      emitted.add(key);
      const members = membersByGroup.get(key) ?? [account];
      if (members.length <= 1) return members;
      const storageId = account.creditBillStorageId || account.id;
      const leader = members.find((member) => member.id === storageId) ?? members[0];
      const institution = (leader.institutionName || "").trim() || t("insurance.noInstitution");
      const label = `${institution}·${t("sidebar.kind.creditCard")}`;
      return [{
        ...leader,
        name: label,
        hoverTitle: members.map(member => member.hoverTitle || member.name).filter(Boolean).join("\n"),
        creditBillGroupAccountIds: members.map((member) => member.id),
      }];
    });
  }, [creditAccounts, mergeConsolidatedCreditCards, t]);

  const visibleGroups = useMemo(() => {
    const visibleCredit = hideZero
      ? creditRows.filter((account) => Math.abs(account.balance) >= 0.005 || Math.abs(account.currentBill) >= 0.005)
      : creditRows;
    if (activeTab === "credit") {
      return visibleCredit.length > 0 ? [{ kind: "bank_credit", label: t("account.kind.bank_credit"), accounts: visibleCredit }] : [];
    }
    if (activeTab === "other") {
      const otherGroup = groups.find((group) => group.kind === "other");
      const accounts = hideZero ? otherGroup?.accounts.filter((account) => Math.abs(account.balance) >= 0.005) : otherGroup?.accounts;
      return accounts && accounts.length > 0 ? [{ kind: "other", label: t("account.kind.other"), accounts }] : [];
    }
    return groups
      .map((group) => ({
        ...group,
        accounts: hideZero ? group.accounts.filter((account) => Math.abs(account.balance) >= 0.005) : group.accounts,
      }))
      .filter((group) => group.accounts.length > 0);
  }, [activeTab, creditRows, groups, hideZero, t]);

  const accountCount = visibleGroups.reduce((sum, group) => sum + group.accounts.length, 0);
  // 合并账单组内每张卡显示同一份账单余额，合计按账单组去重。
  const creditTotal = (() => {
    const seen = new Set<string>();
    let total = 0;
    for (const account of creditAccounts) {
      if (account.parentId) continue;
      const key = account.creditBillStorageId || account.id;
      if (seen.has(key)) continue;
      seen.add(key);
      total += Math.max(0, account.balance);
    }
    return total;
  })();
  const groupTotal = (group: AccountGroup) => {
    if (group.kind !== "bank_credit") {
      return group.accounts
        .filter((account) => !account.parentId)
        .reduce((sum, account) => sum + (account.convertedBalance ?? 0), 0);
    }
    const seen = new Set<string>();
    return group.accounts.reduce((sum, account) => {
      if (account.parentId) return sum;
      const key = (account as CreditRow).creditBillStorageId || account.id;
      if (seen.has(key)) return sum;
      seen.add(key);
      return sum + Math.max(0, account.balance);
    }, 0);
  };
  const summaryTotal = activeTab === "credit"
    ? creditTotal
    : activeTab === "other"
      ? groupTotal(groups.find((group) => group.kind === "other") ?? { kind: "other", label: "", accounts: [] })
      : assetTotal;
  const fundsAccountCount = groups
    .filter((group) => group.kind !== "other")
    .reduce((sum, group) => sum + group.accounts.length, 0);

  function toggleHideZero() {
    const next = !hideZero;
    setHideZero(next);
    setAccountsHideZeroPreference(next);
  }

  function toggleGroup(kind: string) {
    setCollapsed((current) => {
      const next = new Set(current);
      if (next.has(kind)) next.delete(kind);
      else next.add(kind);
      return next;
    });
  }

  return (
    <div className="h-full overflow-y-auto bg-slate-100 px-3 py-2">
      <div className="space-y-2.5 pb-4">
        <section className="relative rounded-lg bg-indigo-600 px-4 py-4 text-center text-white shadow-sm">
          <div className="absolute right-2 top-2">
            <HideZeroIconButton
              active={hideZero}
              onToggle={toggleHideZero}
              tone="onColor"
              label={t("settings.display.hideZero")}
              title={`${t("settings.display.hideZero")} · ${t("mobileAccounts.hideZeroHint")}`}
            />
          </div>
          <div className="text-sm font-medium text-indigo-100">{activeTab === "credit" ? t("accountsPage.creditUsed") : activeTab === "other" ? t("account.kind.other") : t("accountsPage.availableAssets")}</div>
          <div className="mt-1 break-all text-[26px] font-bold text-white tabular-nums">{formatCurrencyMoney(summaryTotal, baseCurrency)}</div>
          <div className="mt-3 flex items-center justify-center gap-5 text-xs text-indigo-100">
            <span>{t("mobileAccounts.groupCount", { count: visibleGroups.length })}</span>
            <span>{t("mobileAccounts.accountCount", { count: accountCount })}</span>
          </div>
        </section>

        <div className="grid grid-cols-5 gap-2">
          <ModuleLink href="/accounts" label={t("mobileAccounts.funds")} value={formatModuleCount(fundsAccountCount, t)} icon="wallet" active={activeTab === "assets"} />
          <ModuleLink href="/accounts?tab=other" label={t("account.kind.other")} value={formatModuleCount(groups.find((group) => group.kind === "other")?.accounts.length ?? 0, t)} icon="other" active={activeTab === "other"} />
          <ModuleLink href="/accounts?tab=credit" label={t("account.kind.bank_credit")} value={formatModuleCount(creditRows.length, t)} icon="credit" active={activeTab === "credit"} />
          <ModuleLink href="/insurance" label={t("account.kind.insurance")} value={formatModuleCount(insuranceCount, t)} icon="insurance" />
          <ModuleLink href="/liabilities" label={t("nav.liabilities")} value={formatModuleCount(liabilityCount, t)} icon="liability" />
        </div>

        {visibleGroups.length > 0 ? visibleGroups.map((group) => {
          const total = groupTotal(group);
          const isCollapsed = collapsed.has(group.kind);
          return (
            <section key={group.kind} className="rounded-lg border border-slate-200 bg-white shadow-sm">
              <button
                type="button"
                data-account-group={group.kind}
                onClick={() => toggleGroup(group.kind)}
                aria-expanded={!isCollapsed}
                className="sticky top-0 z-10 flex min-h-16 w-full items-center gap-3 rounded-t-lg bg-slate-50 px-3 py-2 text-left"
              >
                <AccountKindIcon kind={group.kind} />
                <span className="min-w-0 flex-1">
                  <span className="block text-sm font-semibold text-slate-900">{group.label}</span>
                  <span className="mt-0.5 block text-xs text-slate-500">{t("mobileAccounts.accountCount", { count: group.accounts.length })}</span>
                </span>
                <span className={`shrink-0 text-sm font-semibold tabular-nums ${moneyClass(group.kind, total, isRedUp)}`}>{formatCurrencyMoney(total, baseCurrency)}</span>
                <ChevronDown size={19} className={`shrink-0 text-slate-400 transition-transform ${isCollapsed ? "-rotate-90" : ""}`} />
              </button>
              {!isCollapsed ? (
                <div className="divide-y divide-slate-100 overflow-hidden rounded-b-lg">
                  {group.accounts.map((account) => {
                    return (
                      <Link
                        key={account.id}
                        href={`/accounts/${encodeURIComponent(account.id)}`}
                        {...accountHintProps(account.hoverTitle)}
                        className="flex min-h-16 items-center gap-3 px-3 py-2.5"
                      >
                        <AccountKindIcon kind={account.kind} compact />
                        <span className="min-w-0 flex-1">
                          <AccountDisplay mode="table" className="block text-sm font-medium text-slate-900" display={{ label: account.name, title: account.hoverTitle }} />
                          <span className="mt-0.5 block truncate text-xs text-slate-500">{account.groupName}</span>
                        </span>
                        <span className={`shrink-0 text-sm font-semibold tabular-nums ${moneyClass(account.kind, account.balance, isRedUp)}`}>{formatCurrencyMoney(account.kind === "bank_credit" ? -account.balance : account.balance, account.kind === "bank_credit" ? baseCurrency : account.currency)}</span>
                        <ChevronRight size={18} className="shrink-0 text-slate-400" />
                      </Link>
                    );
                  })}
                </div>
              ) : null}
            </section>
          );
        }) : (
          <div className="rounded-lg border border-dashed border-slate-300 bg-white px-4 py-10 text-center text-sm text-slate-500">
            {t("mobileAccounts.noNonZeroAccounts")}
          </div>
        )}
      </div>
    </div>
  );
}

function ModuleLink({
  href,
  label,
  value,
  icon,
  active = false,
}: {
  href: string;
  label: string;
  value: string;
  icon: "wallet" | "other" | "credit" | "insurance" | "liability";
  active?: boolean;
}) {
  const Icon =
    icon === "credit"
      ? CreditCard
      : icon === "insurance"
        ? Shield
        : icon === "liability"
          ? ArrowLeftRight
          : icon === "other"
            ? Coins
            : Wallet;
  return (
    <Link
      href={href}
      className={`flex min-h-[72px] flex-col items-center justify-center gap-1 rounded-lg border px-1.5 text-center shadow-sm ${
        active ? "border-indigo-300 bg-indigo-50 text-indigo-700" : "border-slate-200 bg-white text-slate-600"
      }`}
    >
      <Icon size={19} />
      <span className="text-xs font-semibold leading-4">{label}</span>
      <span className="text-[10px] leading-3 text-slate-500">{value}</span>
    </Link>
  );
}

function formatModuleCount(value: number, t: TFunc) {
  return value > 0 ? t("overview.accountCountValue", { count: value }) : t("mobileAccounts.none");
}

function AccountKindIcon({ kind, compact = false }: { kind: string; compact?: boolean }) {
  const config = kind === "bank_debit"
    ? { icon: Landmark, className: "bg-blue-50 text-blue-700" }
    : kind === "bank_credit"
      ? { icon: CreditCard, className: "bg-rose-50 text-rose-700" }
      : kind === "ewallet"
        ? { icon: Coins, className: "bg-cyan-50 text-cyan-700" }
        : kind === "cash"
          ? { icon: Banknote, className: "bg-emerald-50 text-emerald-700" }
          : kind === "deposit"
            ? { icon: PiggyBank, className: "bg-amber-50 text-amber-700" }
            : kind === "loan"
              ? { icon: HandCoins, className: "bg-red-50 text-red-700" }
              : { icon: Wallet, className: "bg-slate-100 text-slate-700" };
  const Icon = config.icon;
  return (
    <span className={`flex shrink-0 items-center justify-center rounded-lg ${compact ? "h-9 w-9" : "h-10 w-10"} ${config.className}`}>
      <Icon size={compact ? 18 : 20} />
    </span>
  );
}

function moneyClass(kind: string, value: number, isRedUp: boolean) {
  if (kind === "bank_credit" || (kind === "loan" && value < 0)) return pnlClassFromRedUp(Math.abs(value), isRedUp, "strong", true);
  return pnlClassFromRedUp(value, isRedUp, "strong");
}
