"use client";

import { toggleSelection } from "@/lib/filter-selection";
import { Fragment, useCallback, useEffect, useMemo, useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { ArrowLeft, ArrowRight, Check, CheckCircle2, ChevronDown, ChevronRight, Loader2, Plus, Trash2, X } from "lucide-react";
import { GuideQuickAccountSetup, type GuideAccountRow } from "@/components/GuideQuickAccountSetup";
import { GuideDailyTableDemo } from "@/components/GuideDailyTableDemo";
import { TransactionFormModal } from "@/components/TransactionFormModal";
import { UnifiedEntryLauncher } from "@/components/UnifiedEntryLauncher";
import { institutionTypeLabel } from "@/lib/account-kinds";
import {
  isIncomeExpenseOptionSourceAccount,
  isTransferOptionSourceAccount,
} from "@/lib/account-kind-utils";
import { createTransaction } from "@/lib/server/sidebar-actions/transaction-actions";
import { dispatchFinanceDataChanged } from "@/lib/client/refresh";
import { dismissFirstUseGuideToday } from "@/lib/client/onboardingGuide";
import {
  fetchSettingsAccountData,
  fetchSettingsCategories,
  fetchSettingsTags,
  notifySettingsDataChanged,
  type SettingsAccountGroup,
  type SettingsCategory,
  type SettingsCounterparty,
  type SettingsInstitution,
} from "@/lib/client/settingsCache";
import { useI18n } from "@/lib/i18n";

type FeedbackSection = "ledger" | "user" | "family" | "institution" | "account" | "person" | "organization";
type Feedback = { section: FeedbackSection; kind: "ok" | "error"; text: string };
type GuideStep = "ledger" | "basic" | "accounts" | "daily";
const GUIDE_STEP_ORDER: GuideStep[] = ["ledger", "basic", "accounts", "daily"];
type GuideUser = { id: string; name: string; role?: string; isSystem?: boolean };
type GuideHousehold = { id: string; name: string; createdAt?: string };
type GuideEntryAccountRecord = GuideAccountRow & {
  currency?: string | null;
  parentId?: string | null;
  isAggregate?: boolean | null;
  liabilityDirection?: string | null;
  allowForeignCurrency?: boolean | null;
  billingDay?: number | null;
  isActive?: boolean | null;
};
type GuideEntryTag = { id: string; name: string; color?: string | null; isActive?: boolean | null };

function buildEntryCategoryOptions(categories: SettingsCategory[], type: string) {
  const byId = new Map(categories.map((category) => [category.id, category]));
  const labelOf = (category: SettingsCategory) => {
    const names: string[] = [];
    const seen = new Set<string>();
    let cursor: SettingsCategory | undefined = category;
    while (cursor && !seen.has(cursor.id)) {
      seen.add(cursor.id);
      names.unshift(cursor.name);
      cursor = cursor.parentId ? byId.get(cursor.parentId) : undefined;
    }
    return names.join(".");
  };
  return categories
    .filter((category) => category.type === type)
    .map((category) => ({
      id: category.id,
      label: labelOf(category),
      parentId: category.parentId ?? null,
      type: category.type,
      sortOrder: category.sortOrder,
      isSystem: category.isSystem,
    }));
}

type OnboardingSummary = {
  householdId: string;
  householdName: string;
  customAccountCount: number;
  shouldShowGuide: boolean;
};

const INSTITUTION_TYPES = ["payment", "bank", "brokerage", "insurance", "fund_company", "other"] as const;
type InstitutionType = typeof INSTITUTION_TYPES[number];

const RECOMMENDED_INSTITUTION_NAMES = [
  "支付宝",
  "微信支付",
  "工商银行",
  "农业银行",
  "中国银行",
  "建设银行",
  "交通银行",
  "招商银行",
  "邮储银行",
  "中信银行",
  "兴业银行",
  "浦发银行",
  "民生银行",
  "光大银行",
  "平安银行",
  "广发银行",
  "北京银行",
  "上海银行",
  "农商银行",
  "云闪付",
  "证券账户",
  "南方基金",
];

const DEFAULT_SELECTED_BANK_NAMES = new Set(["工商银行", "农业银行", "建设银行", "交通银行"]);

function institutionTypeKey(type: InstitutionType) {
  return `institution.type.${type}`;
}

function institutionSelectable(item: SettingsInstitution) {
  const type = (item.type ?? "").trim();
  return !type || (INSTITUTION_TYPES as readonly string[]).includes(type);
}

function recommendedInstitutionIds(institutions: SettingsInstitution[]) {
  const byName = new Map<string, SettingsInstitution>();
  for (const item of institutions) {
    if (!institutionSelectable(item)) continue;
    const key = item.name.trim();
    if (!byName.has(key)) byName.set(key, item);
  }
  return RECOMMENDED_INSTITUTION_NAMES
    .map((name) => byName.get(name))
    .filter((item): item is SettingsInstitution => Boolean(item))
    .filter((item) => (item.type ?? "").trim() !== "bank" || DEFAULT_SELECTED_BANK_NAMES.has(item.name.trim()))
    .map((item) => item.id);
}

export default function GuidePage() {
  const router = useRouter();
  const { t } = useI18n();
  const [routePending, startRouteTransition] = useTransition();
  const [loading, setLoading] = useState(true);
  const [step, setStep] = useState<GuideStep>("ledger");
  const [dailyDemoTried, setDailyDemoTried] = useState(false);
  const [status, setStatus] = useState<OnboardingSummary | null>(null);
  const [groups, setGroups] = useState<SettingsAccountGroup[]>([]);
  const [institutions, setInstitutions] = useState<SettingsInstitution[]>([]);
  const [counterparties, setCounterparties] = useState<SettingsCounterparty[]>([]);
  const [accounts, setAccounts] = useState<GuideAccountRow[]>([]);
  const [users, setUsers] = useState<GuideUser[]>([]);
  const [households, setHouseholds] = useState<GuideHousehold[]>([]);
  const [householdsIsSystem, setHouseholdsIsSystem] = useState(false);
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const [entryCategories, setEntryCategories] = useState<SettingsCategory[]>([]);
  const [entryTags, setEntryTags] = useState<GuideEntryTag[]>([]);
  const [entryBaseCurrency, setEntryBaseCurrency] = useState("CNY");
  const [entrySaved, setEntrySaved] = useState(false);
  const [finishing, setFinishing] = useState(false);

  const [ledgerName, setLedgerName] = useState("");
  const [savingLedger, setSavingLedger] = useState(false);
  const [showAddLedger, setShowAddLedger] = useState(false);
  const [newLedgerName, setNewLedgerName] = useState("");
  const [newLedgerAdminName, setNewLedgerAdminName] = useState("");
  const [newLedgerAdminPassword, setNewLedgerAdminPassword] = useState("");
  const [newLedgerAdminPasswordConfirm, setNewLedgerAdminPasswordConfirm] = useState("");
  const [creatingLedger, setCreatingLedger] = useState(false);
  const [confirmDeleteLedgerId, setConfirmDeleteLedgerId] = useState("");
  const [deletingLedgerId, setDeletingLedgerId] = useState("");
  const [newUserName, setNewUserName] = useState("");
  const [addingUser, setAddingUser] = useState(false);
  const [deleteUserTarget, setDeleteUserTarget] = useState<GuideUser | null>(null);
  const [deleteUserPassword, setDeleteUserPassword] = useState("");
  const [deleteUserError, setDeleteUserError] = useState("");
  const [deletingUser, setDeletingUser] = useState(false);
  const [familyName, setFamilyName] = useState("");
  const [addingFamily, setAddingFamily] = useState(false);
  const [deletingFamilyId, setDeletingFamilyId] = useState<string | null>(null);
  const [activeGroupId, setActiveGroupId] = useState("");
  const [addedInstitutionIds, setAddedInstitutionIds] = useState<string[]>([]);
  const [customInstitutionName, setCustomInstitutionName] = useState("");
  const [customInstitutionType, setCustomInstitutionType] = useState<InstitutionType>("bank");
  const [addingInstitution, setAddingInstitution] = useState(false);
  const [personName, setPersonName] = useState("");
  const [addingPerson, setAddingPerson] = useState(false);
  const [orgName, setOrgName] = useState("");
  const [orgReimbursable, setOrgReimbursable] = useState(false);
  const [addingOrg, setAddingOrg] = useState(false);
  const [updatingReimbursableId, setUpdatingReimbursableId] = useState("");
  const [showRenameLedger, setShowRenameLedger] = useState(false);
  const [showAddUser, setShowAddUser] = useState(false);
  const [showAddFamily, setShowAddFamily] = useState(false);
  const [showAddOrg, setShowAddOrg] = useState(false);
  const [showAddInstitution, setShowAddInstitution] = useState(false);
  const [showAddPerson, setShowAddPerson] = useState(false);
  const [expandedInstitutionGroups, setExpandedInstitutionGroups] = useState<string[]>([]);
  const addedInstitutionsInitializedRef = useRef(false);

  const applyData = useCallback((data: {
    groups?: SettingsAccountGroup[];
    institutions?: SettingsInstitution[];
    counterparties?: SettingsCounterparty[];
    accounts?: unknown[];
    baseCurrency?: string;
  }) => {
    const nextGroups = data.groups ?? [];
    setGroups(nextGroups);
    setInstitutions(data.institutions ?? []);
    setCounterparties(data.counterparties ?? []);
    setAccounts((data.accounts ?? []) as GuideAccountRow[]);
    if (data.baseCurrency) setEntryBaseCurrency(data.baseCurrency);
    setActiveGroupId((current) => (current && nextGroups.some((group) => group.id === current) ? current : nextGroups[0]?.id ?? ""));
    if (!addedInstitutionsInitializedRef.current) {
      addedInstitutionsInitializedRef.current = true;
      const seeded = new Set<string>();
      for (const account of (data.accounts ?? []) as GuideAccountRow[]) {
        if (account && !account.isPlaceholder && typeof account.institutionId === "string" && account.institutionId) {
          seeded.add(account.institutionId);
        }
      }
      setAddedInstitutionIds(
        seeded.size > 0 ? Array.from(seeded) : recommendedInstitutionIds(data.institutions ?? []),
      );
    }
  }, []);

  const reloadData = useCallback(async () => {
    const data = await fetchSettingsAccountData({ force: true }).catch(() => null);
    if (data) applyData(data);
    return data;
  }, [applyData]);

  const reloadStatus = useCallback(async () => {
    const json = await fetch("/api/v1/onboarding/status", { cache: "no-store" })
      .then((res) => res.json())
      .catch(() => null) as { ok?: boolean; data?: OnboardingSummary } | null;
    if (json?.ok && json.data) setStatus(json.data);
  }, []);

  const loadUsers = useCallback(async () => {
    const json = await fetch("/api/v1/settings/users", { cache: "no-store" })
      .then((res) => res.json())
      .catch(() => null) as { ok?: boolean; users?: GuideUser[] } | null;
    if (json?.ok && Array.isArray(json.users)) setUsers(json.users);
  }, []);

  const loadHouseholds = useCallback(async () => {
    const json = await fetch("/api/v1/households", { cache: "no-store" })
      .then((res) => res.json())
      .catch(() => null) as { ok?: boolean; households?: GuideHousehold[]; isSystem?: boolean } | null;
    if (json?.ok) {
      setHouseholds(json.households ?? []);
      setHouseholdsIsSystem(json.isSystem === true);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const [statusRes, data] = await Promise.all([
        fetch("/api/v1/onboarding/status", { cache: "no-store" })
          .then((res) => res.json())
          .catch(() => null) as Promise<{ ok?: boolean; data?: OnboardingSummary } | null>,
        fetchSettingsAccountData({ force: true }).catch(() => null),
        loadUsers(),
        loadHouseholds(),
      ]);
      if (cancelled) return;
      if (statusRes?.ok && statusRes.data) {
        setStatus(statusRes.data);
        setLedgerName(statusRes.data.householdName || "");
      }
      if (data) applyData(data);
      const [categoryList, tagList] = await Promise.all([
        fetchSettingsCategories().catch(() => null),
        fetchSettingsTags().catch(() => null),
      ]);
      if (cancelled) return;
      if (categoryList) setEntryCategories(categoryList);
      if (tagList) {
        setEntryTags(tagList.map((tag) => ({ id: tag.id, name: tag.name, color: tag.color, isActive: tag.isActive })));
      }
      setLoading(false);
    })();
    return () => { cancelled = true; };
  }, [applyData, loadHouseholds, loadUsers]);

  useEffect(() => {
    function onEntryOpen() {
      setEntrySaved(false);
    }
    function onEntrySaved() {
      setEntrySaved(true);
      setDailyDemoTried(true);
      void Promise.all([reloadStatus(), reloadData()]);
    }
    window.addEventListener("mmh:create-transaction:open", onEntryOpen);
    window.addEventListener("mmh:create-transaction:success", onEntrySaved);
    return () => {
      window.removeEventListener("mmh:create-transaction:open", onEntryOpen);
      window.removeEventListener("mmh:create-transaction:success", onEntrySaved);
    };
  }, [reloadData, reloadStatus]);

  const personList = useMemo(
    () => counterparties.filter((item) => (item.type ?? "person") === "person"),
    [counterparties],
  );
  const organizationList = useMemo(
    () => counterparties.filter((item) => item.type === "organization"),
    [counterparties],
  );
  const institutionById = useMemo(() => {
    const map = new Map<string, SettingsInstitution>();
    for (const item of institutions) map.set(item.id, item);
    return map;
  }, [institutions]);
  const addedInstitutions = useMemo(
    () => addedInstitutionIds.map((id) => institutionById.get(id)).filter((item): item is SettingsInstitution => Boolean(item)),
    [addedInstitutionIds, institutionById],
  );
  const commonInstitutionGroups = useMemo(() => {
    const options = institutions
      .filter((item) => institutionSelectable(item) && !addedInstitutionIds.includes(item.id))
      .sort((a, b) => a.name.localeCompare(b.name, "zh-CN"));
    const buckets = new Map<string, SettingsInstitution[]>();
    for (const item of options) {
      const type = (item.type ?? "").trim() || "other";
      const list = buckets.get(type) ?? [];
      list.push(item);
      buckets.set(type, list);
    }
    return INSTITUTION_TYPES
      .map((type) => ({ type, items: buckets.get(type) ?? [] }))
      .filter((group) => group.items.length > 0);
  }, [addedInstitutionIds, institutions]);
  const recommendedInstitutions = useMemo(() => {
    const byName = new Map<string, SettingsInstitution>();
    for (const item of institutions) {
      if (!institutionSelectable(item)) continue;
      const key = item.name.trim();
      if (!byName.has(key)) byName.set(key, item);
    }
    return RECOMMENDED_INSTITUTION_NAMES
      .map((name) => byName.get(name))
      .filter((item): item is SettingsInstitution => Boolean(item));
  }, [institutions]);
  const recommendedInstitutionIdSet = useMemo(
    () => new Set(recommendedInstitutions.map((item) => item.id)),
    [recommendedInstitutions],
  );
  const recommendedInstitutionGroups = useMemo(() => {
    const buckets = new Map<string, SettingsInstitution[]>();
    for (const item of recommendedInstitutions) {
      if (addedInstitutionIds.includes(item.id)) continue;
      const type = (item.type ?? "").trim() || "other";
      const list = buckets.get(type) ?? [];
      list.push(item);
      buckets.set(type, list);
    }
    return INSTITUTION_TYPES
      .map((type) => ({ type, items: buckets.get(type) ?? [] }))
      .filter((group) => group.items.length > 0);
  }, [recommendedInstitutions, addedInstitutionIds]);
  const selectedRecommendedInstitutions = useMemo(
    () => recommendedInstitutions.filter((item) => addedInstitutionIds.includes(item.id)),
    [recommendedInstitutions, addedInstitutionIds],
  );
  const addedCustomInstitutions = useMemo(
    () => addedInstitutions.filter((item) => !recommendedInstitutionIdSet.has(item.id)),
    [addedInstitutions, recommendedInstitutionIdSet],
  );

  const activeGroup = groups.find((group) => group.id === activeGroupId) ?? null;
  const accountCountByGroup = useMemo(() => {
    const counts = new Map<string, number>();
    for (const account of accounts) {
      if (!account.groupId || account.isPlaceholder) continue;
      counts.set(account.groupId, (counts.get(account.groupId) ?? 0) + 1);
    }
    return counts;
  }, [accounts]);

  const entryAccountOptions = useMemo(() => {
    const fallbackCurrency = entryBaseCurrency || "CNY";
    return (accounts as GuideEntryAccountRecord[])
      .filter((account) => account && !account.isPlaceholder && account.isActive !== false)
      .map((account) => ({
        id: account.id,
        label: account.name,
        kind: account.kind ?? null,
        currency: account.currency ?? fallbackCurrency,
        institutionId: account.institutionId ?? null,
        counterpartyId: account.counterpartyId ?? null,
        investProductType: account.investProductType ?? null,
        liabilityDirection: account.liabilityDirection ?? null,
        isAggregate: account.isAggregate === true,
        accountParentId: account.parentId ?? null,
        allowForeignCurrency: account.allowForeignCurrency !== false,
        billingDay: account.billingDay ?? null,
      }));
  }, [accounts, entryBaseCurrency]);
  const entrySpendingAccounts = useMemo(
    () => entryAccountOptions.filter((account) => isIncomeExpenseOptionSourceAccount(account)),
    [entryAccountOptions],
  );
  const entryTransferAccounts = useMemo(
    () => entryAccountOptions.filter((account) => isTransferOptionSourceAccount(account)),
    [entryAccountOptions],
  );
  const entryDefaultAccountId = useMemo(() => {
    const preferred = entrySpendingAccounts.find((account) => account.kind !== "bank_credit");
    return preferred?.id ?? entrySpendingAccounts[0]?.id ?? "";
  }, [entrySpendingAccounts]);
  const entryExpenseCategories = useMemo(
    () => buildEntryCategoryOptions(entryCategories, "expense"),
    [entryCategories],
  );
  const entryIncomeCategories = useMemo(
    () => buildEntryCategoryOptions(entryCategories, "income"),
    [entryCategories],
  );
  const entryAdvanceCategories = useMemo(
    () => buildEntryCategoryOptions(entryCategories, "advance"),
    [entryCategories],
  );

  const progressSteps: Array<{ key: GuideStep; label: string; done: boolean }> = [
    { key: "ledger", label: t("firstUseGuide.page.step.ledger"), done: Boolean(status?.householdName) },
    {
      key: "basic",
      label: t("firstUseGuide.page.step.basic"),
      done: groups.length > 0 || organizationList.length > 0 || addedInstitutionIds.length > 0,
    },
    { key: "accounts", label: t("firstUseGuide.page.step.accounts"), done: (status?.customAccountCount ?? 0) > 0 },
    { key: "daily", label: t("firstUseGuide.page.step.daily"), done: dailyDemoTried },
  ];
  const progressDone = progressSteps.filter((item) => item.done).length;
  const progressPercent = Math.round((progressDone / progressSteps.length) * 100);
  const currentStepIndex = Math.max(0, progressSteps.findIndex((item) => item.key === step));
  const currentStepLabel = progressSteps[currentStepIndex]?.label ?? "";

  function addInstitutionToSelection(id: string) {
    setAddedInstitutionIds((prev) => (prev.includes(id) ? prev : [...prev, id]));
  }

  function removeInstitutionFromSelection(item: SettingsInstitution) {
    setAddedInstitutionIds((prev) => prev.filter((id) => id !== item.id));
    setFeedback({ section: "institution", kind: "ok", text: t("firstUseGuide.page.institutionRemoved", { name: item.name }) });
  }

  async function saveLedgerName() {
    const name = ledgerName.trim();
    if (!status || !name) return;
    setFeedback(null);
    setSavingLedger(true);
    try {
      const res = await fetch("/api/v1/households", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: status.householdId, name }),
      }).catch(() => null);
      if (!res) throw new Error(t("firstUseGuide.page.networkError"));
      const data = await res.json().catch(() => ({ ok: false, error: t("firstUseGuide.page.invalidResponse") }));
      if (!data.ok) throw new Error(data.error || t("firstUseGuide.page.saveFailed"));
      setStatus((prev) => (prev ? { ...prev, householdName: name } : prev));
      dispatchFinanceDataChanged({ reason: "guide-rename-ledger" });
      await loadHouseholds();
      setShowRenameLedger(false);
      setFeedback({ section: "ledger", kind: "ok", text: t("firstUseGuide.page.saved") });
    } catch (err) {
      setFeedback({ section: "ledger", kind: "error", text: err instanceof Error ? err.message : t("firstUseGuide.page.saveFailed") });
    } finally {
      setSavingLedger(false);
    }
  }

  async function createLedger() {
    const name = newLedgerName.trim();
    const adminName = newLedgerAdminName.trim();
    setFeedback(null);
    if (!name) {
      setFeedback({ section: "ledger", kind: "error", text: t("firstUseGuide.page.ledgerNameRequired") });
      return;
    }
    if (!adminName) {
      setFeedback({ section: "ledger", kind: "error", text: t("firstUseGuide.page.adminNameRequired") });
      return;
    }
    if (!newLedgerAdminPassword) {
      setFeedback({ section: "ledger", kind: "error", text: t("firstUseGuide.page.passwordRequired") });
      return;
    }
    if (newLedgerAdminPassword !== newLedgerAdminPasswordConfirm) {
      setFeedback({ section: "ledger", kind: "error", text: t("firstUseGuide.page.passwordMismatch") });
      return;
    }
    setCreatingLedger(true);
    try {
      const res = await fetch("/api/v1/households", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, adminName, adminPassword: newLedgerAdminPassword }),
      }).catch(() => null);
      if (!res) throw new Error(t("firstUseGuide.page.networkError"));
      const data = await res.json().catch(() => ({ ok: false, error: t("firstUseGuide.page.invalidResponse") }));
      if (!data.ok) throw new Error(data.error || t("firstUseGuide.page.saveFailed"));
      setShowAddLedger(false);
      setNewLedgerName("");
      setNewLedgerAdminName("");
      setNewLedgerAdminPassword("");
      setNewLedgerAdminPasswordConfirm("");
      setAddedInstitutionIds([]);
      addedInstitutionsInitializedRef.current = false;
      setConfirmDeleteLedgerId("");
      setDeleteUserTarget(null);
      dispatchFinanceDataChanged({ reason: "guide-create-ledger" });
      await Promise.all([loadHouseholds(), reloadStatus(), reloadData(), loadUsers()]);
      setLedgerName(name);
      setFeedback({ section: "ledger", kind: "ok", text: t("firstUseGuide.page.ledgerCreated", { name }) });
    } catch (err) {
      setFeedback({ section: "ledger", kind: "error", text: err instanceof Error ? err.message : t("firstUseGuide.page.saveFailed") });
    } finally {
      setCreatingLedger(false);
    }
  }

  async function deleteLedger(household: GuideHousehold) {
    if (household.id === status?.householdId) return;
    setFeedback(null);
    setDeletingLedgerId(household.id);
    try {
      const res = await fetch("/api/v1/households", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: household.id }),
      }).catch(() => null);
      if (!res) throw new Error(t("firstUseGuide.page.networkError"));
      const data = await res.json().catch(() => ({ ok: false, error: t("firstUseGuide.page.invalidResponse") }));
      if (!data.ok) {
        const message = data.code === "SYSTEM_ADMIN_REQUIRED"
          ? t("firstUseGuide.page.deleteSystemOnly")
          : data.code === "LAST_HOUSEHOLD_NOT_DELETABLE"
            ? t("firstUseGuide.page.deleteLastDisabled")
            : data.error || t("firstUseGuide.page.saveFailed");
        throw new Error(message);
      }
      setConfirmDeleteLedgerId("");
      await loadHouseholds();
      setFeedback({ section: "ledger", kind: "ok", text: t("firstUseGuide.page.ledgerDeleted", { name: household.name }) });
    } catch (err) {
      setFeedback({ section: "ledger", kind: "error", text: err instanceof Error ? err.message : t("firstUseGuide.page.saveFailed") });
    } finally {
      setDeletingLedgerId("");
    }
  }

  async function addUser() {
    const name = newUserName.trim();
    if (!name) return;
    setFeedback(null);
    setAddingUser(true);
    try {
      const res = await fetch("/api/v1/settings/users", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, role: "user" }),
      }).catch(() => null);
      if (!res) throw new Error(t("firstUseGuide.page.networkError"));
      const data = await res.json().catch(() => ({ ok: false, error: t("firstUseGuide.page.invalidResponse") }));
      if (!data.ok) throw new Error(data.error || t("firstUseGuide.page.saveFailed"));
      setNewUserName("");
      setShowAddUser(false);
      await notifySettingsDataChanged({ scope: "accounts", reason: "guide-add-user" });
      dispatchFinanceDataChanged({ reason: "guide-add-user" });
      await Promise.all([loadUsers(), reloadData()]);
      setFeedback({ section: "user", kind: "ok", text: t("firstUseGuide.page.userAdded", { name }) });
    } catch (err) {
      setFeedback({ section: "user", kind: "error", text: err instanceof Error ? err.message : t("firstUseGuide.page.saveFailed") });
    } finally {
      setAddingUser(false);
    }
  }

  function closeDeleteUserDialog() {
    if (deletingUser) return;
    setDeleteUserTarget(null);
    setDeleteUserPassword("");
    setDeleteUserError("");
  }

  async function deleteUser() {
    if (!deleteUserTarget || deletingUser) return;
    if (!deleteUserPassword.trim()) {
      setDeleteUserError(t("firstUseGuide.page.passwordRequired"));
      return;
    }
    const target = deleteUserTarget;
    setDeletingUser(true);
    setDeleteUserError("");
    setFeedback(null);
    try {
      const res = await fetch(`/api/v1/settings/users?id=${encodeURIComponent(target.id)}`, {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password: deleteUserPassword }),
      }).catch(() => null);
      if (!res) throw new Error(t("firstUseGuide.page.networkError"));
      const data = await res.json().catch(() => ({ ok: false, error: t("firstUseGuide.page.invalidResponse") }));
      if (!data.ok) throw new Error(data.error || t("firstUseGuide.page.saveFailed"));
      setDeleteUserTarget(null);
      setDeleteUserPassword("");
      await notifySettingsDataChanged({ scope: "accounts", reason: "guide-delete-user" });
      dispatchFinanceDataChanged({ reason: "guide-delete-user" });
      await Promise.all([loadUsers(), reloadData()]);
      setFeedback({ section: "user", kind: "ok", text: t("firstUseGuide.page.userDeleted", { name: target.name }) });
    } catch (err) {
      setDeleteUserError(err instanceof Error ? err.message : t("firstUseGuide.page.saveFailed"));
    } finally {
      setDeletingUser(false);
    }
  }

  async function deleteFamilyMember(group: SettingsAccountGroup) {
    if (deletingFamilyId || groups.length <= 1) return;
    setFeedback(null);
    if ((accountCountByGroup.get(group.id) ?? 0) > 0) {
      setFeedback({ section: "family", kind: "error", text: t("firstUseGuide.page.familyHasAccounts") });
      return;
    }
    setDeletingFamilyId(group.id);
    try {
      const pairedInstitutionId = (group as SettingsAccountGroup & { institutionId?: string | null }).institutionId
        ?? institutions.find((item) => item.type === "family_member" && item.name.trim() === group.name.trim())?.id
        ?? null;
      const res = await fetch("/api/v1/settings/delete", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(pairedInstitutionId
          ? { entity: "institution", id: pairedInstitutionId }
          : { entity: "accountGroup", id: group.id }),
      }).catch(() => null);
      if (!res) throw new Error(t("firstUseGuide.page.networkError"));
      const data = await res.json().catch(() => ({ ok: false })) as { ok?: boolean; code?: string; error?: string };
      if (!data.ok) {
        if (data.code === "FAMILY_MEMBER_HAS_ACCOUNTS" || data.code === "GROUP_IN_USE") {
          throw new Error(t("firstUseGuide.page.familyHasAccounts"));
        }
        throw new Error(data.error || t("firstUseGuide.page.saveFailed"));
      }
      await notifySettingsDataChanged({ scope: "accounts", reason: "guide-delete-family" });
      dispatchFinanceDataChanged({ reason: "guide-delete-family" });
      await reloadData();
      setFeedback({ section: "family", kind: "ok", text: t("firstUseGuide.page.familyDeleted", { name: group.name }) });
    } catch (err) {
      setFeedback({ section: "family", kind: "error", text: err instanceof Error ? err.message : t("firstUseGuide.page.saveFailed") });
    } finally {
      setDeletingFamilyId(null);
    }
  }

  async function addFamilyMember() {
    const name = familyName.trim();
    if (!name) return;
    setFeedback(null);
    setAddingFamily(true);
    try {
      const res = await fetch("/api/v1/institution", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, type: "family_member" }),
      }).catch(() => null);
      if (!res) throw new Error(t("firstUseGuide.page.networkError"));
      const data = await res.json().catch(() => ({ ok: false, error: t("firstUseGuide.page.invalidResponse") }));
      if (!data.ok) throw new Error(data.error || t("firstUseGuide.quick.addFailedGeneric"));
      setFamilyName("");
      setShowAddFamily(false);
      await notifySettingsDataChanged({ scope: "accounts", reason: "guide-add-member" });
      dispatchFinanceDataChanged({ reason: "guide-add-member" });
      const next = await reloadData();
      const matched = (next?.groups ?? []).find((group) => group.name.trim() === name);
      if (matched) setActiveGroupId(matched.id);
      setFeedback({ section: "family", kind: "ok", text: t("firstUseGuide.page.added", { name }) });
    } catch (err) {
      setFeedback({ section: "family", kind: "error", text: err instanceof Error ? err.message : t("firstUseGuide.quick.addFailedGeneric") });
    } finally {
      setAddingFamily(false);
    }
  }

  function toggleInstitutionGroup(type: string) {
    setExpandedInstitutionGroups((prev) => (toggleSelection(prev, type)));
  }

  function addInstitutionFromDropdown(id: string) {
    if (!id) return;
    addInstitutionToSelection(id);
    setShowAddInstitution(false);
    const picked = institutions.find((item) => item.id === id);
    if (picked) {
      setFeedback({ section: "institution", kind: "ok", text: t("firstUseGuide.page.added", { name: picked.name }) });
    }
  }

  async function addCustomInstitution() {
    const name = customInstitutionName.trim();
    if (!name) return;
    setFeedback(null);
    setAddingInstitution(true);
    try {
      const res = await fetch("/api/v1/institution", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, type: customInstitutionType }),
      }).catch(() => null);
      if (!res) throw new Error(t("firstUseGuide.page.networkError"));
      const data = await res.json().catch(() => ({ ok: false, error: t("firstUseGuide.page.invalidResponse") }));
      if (!data.ok) throw new Error(data.error || t("firstUseGuide.quick.addFailedGeneric"));
      const created = data.institution as SettingsInstitution;
      setInstitutions((prev) => (prev.some((item) => item.id === created.id) ? prev : [...prev, created]));
      addInstitutionToSelection(created.id);
      setCustomInstitutionName("");
      setShowAddInstitution(false);
      await notifySettingsDataChanged({ scope: "accounts", reason: "guide-add-institution" });
      dispatchFinanceDataChanged({ reason: "guide-add-institution" });
      await reloadData();
      setFeedback({ section: "institution", kind: "ok", text: t("firstUseGuide.page.added", { name }) });
    } catch (err) {
      setFeedback({ section: "institution", kind: "error", text: err instanceof Error ? err.message : t("firstUseGuide.quick.addFailedGeneric") });
    } finally {
      setAddingInstitution(false);
    }
  }

  async function addCounterparty(kind: "person" | "organization") {
    const name = kind === "person" ? personName.trim() : orgName.trim();
    if (!name) return;
    setFeedback(null);
    if (kind === "person") setAddingPerson(true);
    else setAddingOrg(true);
    try {
      const res = await fetch("/api/v1/counterparty", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name,
          type: kind,
          ...(kind === "organization" ? { isReimbursable: orgReimbursable } : {}),
        }),
      }).catch(() => null);
      if (!res) throw new Error(t("firstUseGuide.page.networkError"));
      const data = await res.json().catch(() => ({ ok: false, error: t("firstUseGuide.page.invalidResponse") }));
      if (!data.ok) throw new Error(data.error || t("firstUseGuide.quick.addFailedGeneric"));
      const created = data.counterparty as SettingsCounterparty;
      setCounterparties((prev) => (prev.some((item) => item.id === created.id) ? prev : [...prev, created]));
      if (kind === "person") {
        setPersonName("");
        setShowAddPerson(false);
      } else {
        setOrgName("");
        setOrgReimbursable(false);
        setShowAddOrg(false);
      }
      await notifySettingsDataChanged({ scope: "accounts", reason: "guide-add-counterparty" });
      dispatchFinanceDataChanged({ reason: "guide-add-counterparty" });
      await reloadData();
      setFeedback({ section: kind, kind: "ok", text: t("firstUseGuide.page.added", { name }) });
    } catch (err) {
      setFeedback({ section: kind, kind: "error", text: err instanceof Error ? err.message : t("firstUseGuide.quick.addFailedGeneric") });
    } finally {
      if (kind === "person") setAddingPerson(false);
      else setAddingOrg(false);
    }
  }

  async function toggleOrganizationReimbursable(item: SettingsCounterparty) {
    const next = !(item.isReimbursable === true);
    setUpdatingReimbursableId(item.id);
    setFeedback(null);
    try {
      const res = await fetch("/api/v1/counterparty", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: item.id, isReimbursable: next }),
      }).catch(() => null);
      if (!res) throw new Error(t("firstUseGuide.page.networkError"));
      const data = await res.json().catch(() => ({ ok: false, error: t("firstUseGuide.page.invalidResponse") }));
      if (!data.ok) throw new Error(data.error || t("firstUseGuide.page.saveFailed"));
      setCounterparties((prev) => prev.map((cp) => (cp.id === item.id ? { ...cp, isReimbursable: next } : cp)));
      dispatchFinanceDataChanged({ reason: "guide-toggle-reimbursable" });
    } catch (err) {
      setFeedback({ section: "organization", kind: "error", text: err instanceof Error ? err.message : t("firstUseGuide.page.saveFailed") });
    } finally {
      setUpdatingReimbursableId("");
    }
  }

  async function handleAccountCreated() {
    await Promise.all([reloadStatus(), reloadData()]);
  }

  async function finishGuide() {
    if (finishing) return;
    setFinishing(true);
    try {
      // 第四步的示例流水是真实记录，结束向导时把这些示例记录删掉并回滚余额。
      const res = await fetch("/api/v1/guide/demo-entries", { method: "DELETE" }).catch(() => null);
      const data = await res?.json().catch(() => null) as {
        ok?: boolean;
        accountIds?: string[];
        deletedEntryIds?: string[];
      } | null;
      if (data?.ok && (data.deletedEntryIds?.length ?? 0) > 0) {
        dispatchFinanceDataChanged({
          reason: "guide-finish-cleanup",
          accountIds: data.accountIds ?? [],
          deletedEntryIds: data.deletedEntryIds,
        });
      }
    } catch {
      // 清理失败不阻塞离开向导
    } finally {
      setFinishing(false);
    }
    if (status?.householdId) dismissFirstUseGuideToday(status.householdId);
    startRouteTransition(() => {
      router.push("/overview");
    });
  }

  function renderFeedback(section: FeedbackSection) {
    if (!feedback || feedback.section !== section) return null;
    return feedback.kind === "ok" ? (
      <div className="mt-2 flex items-center gap-1.5 text-xs text-emerald-700">
        <CheckCircle2 size={14} className="shrink-0" />
        <span>{feedback.text}</span>
      </div>
    ) : (
      <div className="mt-2 text-xs text-red-600">{feedback.text}</div>
    );
  }

  if (loading) {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center bg-slate-50 text-xs text-slate-500">
        <Loader2 className="mr-2 h-4 w-4 animate-spin text-blue-500" />
        {t("firstUseGuide.page.loading")}
      </div>
    );
  }

  return (
    <div className="min-h-0 flex-1 overflow-y-auto bg-slate-50">
      <div className={`mx-auto w-full ${step === "daily" ? "max-w-5xl" : "max-w-3xl"} space-y-3 px-3 py-5 md:px-6 md:py-7`}>
        <header className="px-1">
          <h1 className="text-lg font-semibold text-slate-900">{t("firstUseGuide.page.title")}</h1>
          <p className="mt-0.5 text-xs text-slate-500">{t("firstUseGuide.page.subtitle")}</p>
        </header>

        <section className="rounded-lg border border-slate-200 bg-white px-4 py-3 shadow-sm">
          <div className="mb-2 flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-blue-700">{t("firstUseGuide.page.currentStepLabel", { label: currentStepLabel })}</span>
            <span className="text-xs text-slate-500">{t("firstUseGuide.page.stepProgress", { current: currentStepIndex + 1, total: progressSteps.length })}</span>
          </div>
          <div className="-mx-1 overflow-x-auto px-1 pb-1 pt-0.5">
            <div className="flex w-full items-start">
              {progressSteps.map((item, index) => (
                <Fragment key={item.key}>
                  <button
                    type="button"
                    onClick={() => setStep(item.key)}
                    aria-current={step === item.key ? "step" : undefined}
                    className={`grid min-w-0 flex-1 cursor-pointer justify-items-center gap-1 rounded-md py-1 text-center transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-300 ${
                      step === item.key ? "bg-blue-50 ring-1 ring-blue-200" : "hover:bg-slate-50"
                    }`}
                  >
                    <span
                      className={`flex h-7 w-7 items-center justify-center rounded-full border text-xs font-medium ${
                        step === item.key
                          ? item.done
                            ? "border-emerald-500 bg-emerald-500 text-white ring-2 ring-blue-400 ring-offset-2"
                            : "border-blue-500 bg-blue-600 text-white"
                          : item.done
                            ? "border-emerald-500 bg-emerald-500 text-white"
                            : "border-slate-200 bg-white text-slate-400"
                      }`}
                    >
                      {item.done ? <Check size={15} strokeWidth={3} /> : index + 1}
                    </span>
                    <span className={`text-xs ${step === item.key ? "font-semibold text-blue-700" : item.done ? "text-slate-700" : "text-slate-500"}`}>{item.label}</span>
                  </button>
                  {index < progressSteps.length - 1 ? (
                    <div className={`mt-[18px] h-0.5 w-8 shrink-0 rounded-full md:w-16 ${item.done ? "bg-emerald-200" : "bg-slate-200"}`} />
                  ) : null}
                </Fragment>
              ))}
            </div>
          </div>
          <div className="mt-2 h-1 overflow-hidden rounded-full bg-slate-100">
            <div className="h-full bg-blue-500 transition-all" style={{ width: `${progressPercent}%` }} />
          </div>
        </section>

        <div className="flex items-center justify-between gap-2 rounded-lg border border-slate-200 bg-white px-3 py-2.5 shadow-sm">
          <button
            type="button"
            onClick={() => setStep(GUIDE_STEP_ORDER[Math.max(0, currentStepIndex - 1)] ?? "ledger")}
            disabled={currentStepIndex <= 0}
            className="inline-flex h-10 min-w-24 items-center justify-center gap-1.5 rounded-md border border-slate-200 bg-white px-4 text-sm font-medium text-slate-600 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50"
          >
            <ArrowLeft size={14} />
            {t("firstUseGuide.page.prev")}
          </button>
          {step === "daily" ? (
            <button
              type="button"
              onClick={() => void finishGuide()}
              disabled={routePending || finishing}
              className="inline-flex h-10 w-40 items-center justify-center gap-1.5 whitespace-nowrap rounded-md bg-blue-600 px-4 text-sm font-medium text-white hover:bg-blue-700 disabled:opacity-60"
            >
              {routePending || finishing ? <Loader2 size={14} className="animate-spin" /> : null}
              {t("firstUseGuide.page.finish")}
              {routePending || finishing ? null : <ArrowRight size={14} />}
            </button>
          ) : (
            <button
              type="button"
              onClick={() => setStep(GUIDE_STEP_ORDER[Math.min(GUIDE_STEP_ORDER.length - 1, currentStepIndex + 1)] ?? "daily")}
              className="inline-flex h-10 w-40 items-center justify-center gap-1.5 whitespace-nowrap rounded-md bg-blue-600 px-4 text-sm font-medium text-white hover:bg-blue-700"
            >
              {t("firstUseGuide.page.next")}
              <ArrowRight size={14} />
            </button>
          )}
        </div>

        <div className={step === "ledger" ? "space-y-3" : "hidden"}>
            <p className="px-1 text-xs leading-relaxed text-slate-500">{t("firstUseGuide.page.ledgerIntro")}</p>
            <section className="rounded-lg border border-slate-200 bg-white p-4 shadow-sm">
              <div className="flex items-center gap-2">
                <div className="text-sm font-semibold text-slate-900">{t("firstUseGuide.page.ledgers")}</div>
                <button
                  type="button"
                  onClick={() => {
                    setShowAddLedger((prev) => !prev);
                    setFeedback(null);
                  }}
                  className="ml-auto inline-flex h-8 shrink-0 items-center gap-1 rounded-md border border-slate-200 bg-white px-2.5 text-xs font-medium text-slate-600 hover:bg-slate-50"
                >
                  <Plus size={12} />
                  {t("firstUseGuide.page.add")}
                </button>
              </div>
              {households.length > 0 ? (
                <div className="mt-2 space-y-1">
                  {households.map((item) => {
                    const isCurrent = item.id === status?.householdId;
                    const isConfirming = confirmDeleteLedgerId === item.id;
                    const deleteBlockedReason = isCurrent
                      ? t("settings.ledgers.deleteDisabledHint")
                      : !householdsIsSystem
                        ? t("firstUseGuide.page.deleteSystemOnly")
                        : households.length <= 1
                          ? t("firstUseGuide.page.deleteLastDisabled")
                          : "";
                    return (
                      <div
                        key={item.id}
                        className={`flex items-center justify-between gap-2 rounded-md border px-2.5 py-1.5 text-xs ${
                          isCurrent ? "border-blue-200 bg-blue-50 text-blue-700" : "border-slate-200 bg-slate-50 text-slate-600"
                        }`}
                      >
                        {isCurrent ? (
                          <button
                            type="button"
                            onClick={() => setShowRenameLedger((prev) => !prev)}
                            title={t("settings.ledgers.editName")}
                            className="flex min-w-0 items-center gap-1.5 text-left"
                          >
                            <Check size={12} strokeWidth={3} className="shrink-0 text-emerald-600" />
                            <span className="truncate underline decoration-dashed decoration-blue-300 underline-offset-2">{item.name}</span>
                            <span className="shrink-0 text-[11px] text-blue-500">{t("settings.ledgers.currentBadge")}</span>
                          </button>
                        ) : (
                          <div className="flex min-w-0 items-center gap-1.5">
                            <span className="truncate">{item.name}</span>
                          </div>
                        )}
                        <div className="flex shrink-0 items-center gap-1.5">
                          {isConfirming ? (
                            <>
                              <button
                                type="button"
                                onClick={() => void deleteLedger(item)}
                                disabled={deletingLedgerId === item.id}
                                className="inline-flex h-6 items-center gap-1 rounded-md bg-red-600 px-2 text-[11px] font-medium text-white hover:bg-red-700 disabled:opacity-60"
                              >
                                {deletingLedgerId === item.id ? <Loader2 size={11} className="animate-spin" /> : null}
                                {t("common.confirm")}
                              </button>
                              <button
                                type="button"
                                onClick={() => setConfirmDeleteLedgerId("")}
                                disabled={deletingLedgerId === item.id}
                                className="inline-flex h-6 items-center rounded-md border border-slate-200 bg-white px-2 text-[11px] text-slate-600 hover:bg-slate-50 disabled:opacity-60"
                              >
                                {t("common.cancel")}
                              </button>
                            </>
                          ) : (
                            <button
                              type="button"
                              onClick={() => setConfirmDeleteLedgerId(item.id)}
                              disabled={Boolean(deleteBlockedReason) || Boolean(deletingLedgerId)}
                              title={deleteBlockedReason || t("common.delete")}
                              className="inline-flex h-6 items-center gap-1 rounded-md border border-slate-200 bg-white px-2 text-[11px] text-slate-600 hover:border-red-200 hover:text-red-600 disabled:cursor-not-allowed disabled:opacity-50"
                            >
                              <Trash2 size={11} />
                              {t("common.delete")}
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              ) : null}
              {showAddLedger ? (
                <div className="mt-3 space-y-2 rounded-md border border-slate-200 bg-slate-50 p-3">
                  <input
                    value={newLedgerName}
                    onChange={(event) => setNewLedgerName(event.target.value)}
                    maxLength={50}
                    placeholder={t("settings.ledgers.name")}
                    className="h-9 w-full rounded-md border border-slate-200 bg-white px-2.5 text-sm outline-none focus:border-blue-300"
                  />
                  <input
                    value={newLedgerAdminName}
                    onChange={(event) => setNewLedgerAdminName(event.target.value)}
                    maxLength={50}
                    placeholder={t("settings.ledgers.adminName")}
                    className="h-9 w-full rounded-md border border-slate-200 bg-white px-2.5 text-sm outline-none focus:border-blue-300"
                  />
                  <div className="grid gap-2 sm:grid-cols-2">
                    <input
                      type="password"
                      value={newLedgerAdminPassword}
                      onChange={(event) => setNewLedgerAdminPassword(event.target.value)}
                      placeholder={t("settings.ledgers.adminPassword")}
                      autoComplete="new-password"
                      className="h-9 w-full rounded-md border border-slate-200 bg-white px-2.5 text-sm outline-none focus:border-blue-300"
                    />
                    <input
                      type="password"
                      value={newLedgerAdminPasswordConfirm}
                      onChange={(event) => setNewLedgerAdminPasswordConfirm(event.target.value)}
                      onKeyDown={(event) => {
                        if (event.key === "Enter") void createLedger();
                      }}
                      placeholder={t("settings.ledgers.confirmPassword")}
                      autoComplete="new-password"
                      className="h-9 w-full rounded-md border border-slate-200 bg-white px-2.5 text-sm outline-none focus:border-blue-300"
                    />
                  </div>
                  <div className="flex items-center justify-end gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        setShowAddLedger(false);
                        setNewLedgerName("");
                        setNewLedgerAdminName("");
                        setNewLedgerAdminPassword("");
                        setNewLedgerAdminPasswordConfirm("");
                      }}
                      disabled={creatingLedger}
                      className="inline-flex h-8 items-center rounded-md border border-slate-200 bg-white px-2.5 text-xs text-slate-600 hover:bg-slate-50 disabled:opacity-50"
                    >
                      {t("common.cancel")}
                    </button>
                    <button
                      type="button"
                      onClick={() => void createLedger()}
                      disabled={creatingLedger || !newLedgerName.trim() || !newLedgerAdminName.trim() || !newLedgerAdminPassword}
                      className="inline-flex h-8 items-center gap-1 rounded-md bg-blue-600 px-2.5 text-xs font-medium text-white hover:bg-blue-700 disabled:opacity-50"
                    >
                      {creatingLedger ? <Loader2 size={12} className="animate-spin" /> : <Plus size={12} />}
                      {creatingLedger ? t("settings.ledgers.creating") : t("settings.ledgers.add")}
                    </button>
                  </div>
                </div>
              ) : null}
              {showRenameLedger ? (
                <div className="mt-3 border-t border-slate-100 pt-3">
                  <label className="text-xs font-medium text-slate-500" htmlFor="guide-ledger-name">
                    {t("firstUseGuide.page.ledger")}
                  </label>
                  <div className="mt-1.5 flex items-center gap-2">
                    <input
                      id="guide-ledger-name"
                      value={ledgerName}
                      onChange={(event) => setLedgerName(event.target.value)}
                      onKeyDown={(event) => {
                        if (event.key === "Enter") void saveLedgerName();
                      }}
                      maxLength={50}
                      className="h-9 min-w-0 flex-1 rounded-md border border-slate-200 bg-white px-2.5 text-sm outline-none focus:border-blue-300"
                    />
                    <button
                      type="button"
                      onClick={() => setShowRenameLedger(false)}
                      disabled={savingLedger}
                      className="inline-flex h-9 shrink-0 items-center rounded-md border border-slate-200 bg-white px-3 text-xs font-medium text-slate-600 hover:bg-slate-50 disabled:opacity-50"
                    >
                      {t("common.cancel")}
                    </button>
                    <button
                      type="button"
                      onClick={() => void saveLedgerName()}
                      disabled={savingLedger || !ledgerName.trim() || ledgerName.trim() === (status?.householdName ?? "")}
                      className="inline-flex h-9 shrink-0 items-center gap-1 rounded-md bg-blue-600 px-3 text-xs font-medium text-white hover:bg-blue-700 disabled:opacity-50"
                    >
                      {savingLedger ? <Loader2 size={12} className="animate-spin" /> : null}
                      {t("firstUseGuide.page.confirm")}
                    </button>
                  </div>
                </div>
              ) : null}
              {renderFeedback("ledger")}
            </section>

            <section className="rounded-lg border border-slate-200 bg-white p-4 shadow-sm">
              <div className="flex items-center gap-2">
                <div className="text-sm font-semibold text-slate-900">{t("firstUseGuide.page.users")}</div>
                <button
                  type="button"
                  onClick={() => setShowAddUser((prev) => !prev)}
                  className="ml-auto inline-flex h-8 shrink-0 items-center gap-1 rounded-md border border-slate-200 bg-white px-2.5 text-xs font-medium text-slate-600 hover:bg-slate-50"
                >
                  <Plus size={12} />
                  {t("firstUseGuide.page.add")}
                </button>
              </div>
              {users.length > 0 ? (
                <div className="mt-2 space-y-1">
                  {users.map((user) => {
                    const isLastUser = users.filter((item) => !item.isSystem).length <= 1;
                    return (
                    <div key={user.id} className="flex items-center justify-between gap-2 rounded-md border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs text-slate-600">
                      <span className="truncate">{user.name}</span>
                      {!user.isSystem ? (
                        <button
                          type="button"
                          onClick={() => {
                            setDeleteUserTarget(user);
                            setDeleteUserPassword("");
                            setDeleteUserError("");
                          }}
                          disabled={isLastUser}
                          title={isLastUser ? t("firstUseGuide.page.deleteLastUserDisabled") : t("common.delete")}
                          className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md border border-slate-200 bg-white px-2 text-[11px] text-slate-600 hover:border-red-200 hover:text-red-600 disabled:cursor-not-allowed disabled:opacity-50"
                        >
                          <Trash2 size={11} />
                          {t("common.delete")}
                        </button>
                      ) : null}
                    </div>
                    );
                  })}
                </div>
              ) : null}
              {showAddUser ? (
                <div className="mt-2 flex items-center gap-2">
                  <input
                    value={newUserName}
                    onChange={(event) => setNewUserName(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") void addUser();
                    }}
                    maxLength={80}
                    placeholder={t("firstUseGuide.page.userPlaceholder")}
                    autoFocus
                    className="h-9 min-w-0 flex-1 rounded-md border border-slate-200 bg-white px-2.5 text-sm outline-none focus:border-blue-300"
                  />
                  <button
                    type="button"
                    onClick={() => {
                      setShowAddUser(false);
                      setNewUserName("");
                    }}
                    disabled={addingUser}
                    className="inline-flex h-9 shrink-0 items-center rounded-md border border-slate-200 bg-white px-3 text-xs font-medium text-slate-600 hover:bg-slate-50 disabled:opacity-50"
                  >
                    {t("common.cancel")}
                  </button>
                  <button
                    type="button"
                    onClick={() => void addUser()}
                    disabled={addingUser || !newUserName.trim()}
                    className="inline-flex h-9 shrink-0 items-center gap-1 rounded-md bg-blue-600 px-3 text-xs font-medium text-white hover:bg-blue-700 disabled:opacity-50"
                  >
                    {addingUser ? <Loader2 size={12} className="animate-spin" /> : null}
                    {t("firstUseGuide.page.confirm")}
                  </button>
                </div>
              ) : null}
              {renderFeedback("user")}
            </section>
        </div>

        <div className={step === "basic" ? "space-y-3" : "hidden"}>
            <section className="rounded-lg border border-slate-200 bg-white p-4 shadow-sm">
              <div className="flex items-center gap-2">
                <div className="text-sm font-semibold text-slate-900">{t("firstUseGuide.page.family")}</div>
                <button
                  type="button"
                  onClick={() => setShowAddFamily((prev) => !prev)}
                  className="guide-add-pulse ml-auto inline-flex h-8 shrink-0 items-center gap-1 rounded-md border border-orange-200 bg-white px-2.5 text-xs font-medium text-orange-700 hover:bg-orange-50"
                >
                  <Plus size={12} />
                  {t("firstUseGuide.page.add")}
                </button>
              </div>
              <div className="mt-3 space-y-1">
                {groups.map((group) => (
                  <div key={group.id} className="flex items-center justify-between gap-2 rounded-md border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs text-slate-600">
                    <span className="flex min-w-0 items-center gap-1.5">
                      <Check size={12} strokeWidth={3} className="shrink-0 text-emerald-600" />
                      <span className="truncate">{group.name}</span>
                    </span>
                    <span className="flex shrink-0 items-center gap-2">
                      <span className="text-[11px] text-slate-400">
                        {t("firstUseGuide.page.accountCount", { count: accountCountByGroup.get(group.id) ?? 0 })}
                      </span>
                      <button
                        type="button"
                        onClick={() => void deleteFamilyMember(group)}
                        disabled={groups.length <= 1 || deletingFamilyId === group.id}
                        title={groups.length <= 1 ? t("firstUseGuide.page.deleteLastFamilyDisabled") : t("common.delete")}
                        className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md border border-slate-200 bg-white px-2 text-[11px] text-slate-600 hover:border-red-200 hover:text-red-600 disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        {deletingFamilyId === group.id ? <Loader2 size={11} className="animate-spin" /> : <Trash2 size={11} />}
                        {t("common.delete")}
                      </button>
                    </span>
                  </div>
                ))}
                <div className="flex items-center justify-between gap-2 rounded-md border border-dashed border-slate-200 px-2.5 py-1.5 text-xs text-slate-400">
                  <span className="truncate">{t("firstUseGuide.page.examplePerson")}</span>
                </div>
              </div>
              {showAddFamily ? (
                <div className="mt-2 flex items-center gap-2">
                  <input
                    value={familyName}
                    onChange={(event) => setFamilyName(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") void addFamilyMember();
                    }}
                    placeholder={t("firstUseGuide.page.familyPlaceholder")}
                    autoFocus
                    className="h-9 min-w-0 flex-1 rounded-md border border-slate-200 bg-white px-2.5 text-sm outline-none focus:border-blue-300"
                  />
                  <button
                    type="button"
                    onClick={() => {
                      setShowAddFamily(false);
                      setFamilyName("");
                    }}
                    disabled={addingFamily}
                    className="inline-flex h-9 shrink-0 items-center rounded-md border border-slate-200 bg-white px-3 text-xs font-medium text-slate-600 hover:bg-slate-50 disabled:opacity-50"
                  >
                    {t("common.cancel")}
                  </button>
                  <button
                    type="button"
                    onClick={() => void addFamilyMember()}
                    disabled={addingFamily || !familyName.trim()}
                    className="inline-flex h-9 shrink-0 items-center gap-1 rounded-md bg-blue-600 px-3 text-xs font-medium text-white hover:bg-blue-700 disabled:opacity-50"
                  >
                    {addingFamily ? <Loader2 size={12} className="animate-spin" /> : null}
                    {t("firstUseGuide.page.confirm")}
                  </button>
                </div>
              ) : null}
              {renderFeedback("family")}
            </section>

            <div className="grid gap-3 md:grid-cols-2">
              <section className="min-w-0 rounded-lg border border-slate-200 bg-white p-4 shadow-sm">
                <div className="flex items-center gap-2">
                  <div className="text-sm font-semibold text-slate-900">{t("firstUseGuide.page.counterpartyPerson")}</div>
                  <button
                    type="button"
                    onClick={() => setShowAddPerson((prev) => !prev)}
                    className="guide-add-pulse ml-auto inline-flex h-8 shrink-0 items-center gap-1 rounded-md border border-orange-200 bg-white px-2.5 text-xs font-medium text-orange-700 hover:bg-orange-50"
                  >
                    <Plus size={12} />
                    {t("firstUseGuide.page.add")}
                  </button>
                </div>
                <div className="mt-2 space-y-1">
                  {personList.map((item) => (
                    <div key={item.id} className="flex items-center rounded-md border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs text-slate-600">
                      <span className="truncate">{item.name}</span>
                    </div>
                  ))}
                  <div className="flex items-center rounded-md border border-dashed border-slate-200 px-2.5 py-1.5 text-xs text-slate-400">
                    <span className="truncate">{t("firstUseGuide.page.examplePerson")}</span>
                  </div>
                </div>
                {showAddPerson ? (
                  <div className="mt-2 flex flex-wrap items-center gap-2">
                    <input
                      value={personName}
                      onChange={(event) => setPersonName(event.target.value)}
                      onKeyDown={(event) => {
                        if (event.key === "Enter") void addCounterparty("person");
                      }}
                      placeholder={t("firstUseGuide.page.personPlaceholder")}
                      autoFocus
                      className="h-9 min-w-0 flex-1 rounded-md border border-slate-200 bg-white px-2.5 text-sm outline-none focus:border-blue-300"
                    />
                    <button
                      type="button"
                      onClick={() => {
                        setShowAddPerson(false);
                        setPersonName("");
                      }}
                      disabled={addingPerson}
                      className="inline-flex h-9 shrink-0 items-center rounded-md border border-slate-200 bg-white px-3 text-xs font-medium text-slate-600 hover:bg-slate-50 disabled:opacity-50"
                    >
                      {t("common.cancel")}
                    </button>
                    <button
                      type="button"
                      onClick={() => void addCounterparty("person")}
                      disabled={addingPerson || !personName.trim()}
                      className="inline-flex h-9 shrink-0 items-center gap-1 rounded-md bg-blue-600 px-3 text-xs font-medium text-white hover:bg-blue-700 disabled:opacity-50"
                    >
                      {addingPerson ? <Loader2 size={12} className="animate-spin" /> : null}
                      {t("firstUseGuide.page.confirm")}
                    </button>
                  </div>
                ) : null}
                {renderFeedback("person")}
              </section>

              <section className="min-w-0 rounded-lg border border-slate-200 bg-white p-4 shadow-sm">
                <div className="flex items-center gap-2">
                  <div className="text-sm font-semibold text-slate-900">{t("firstUseGuide.page.counterpartyOrganization")}</div>
                  <button
                    type="button"
                    onClick={() => setShowAddOrg((prev) => !prev)}
                    className="guide-add-pulse ml-auto inline-flex h-8 shrink-0 items-center gap-1 rounded-md border border-orange-200 bg-white px-2.5 text-xs font-medium text-orange-700 hover:bg-orange-50"
                  >
                    <Plus size={12} />
                    {t("firstUseGuide.page.add")}
                  </button>
                </div>
                <div className="mt-2 space-y-1">
                  {organizationList.map((item) => {
                    const checked = item.isReimbursable === true;
                    return (
                      <label
                        key={item.id}
                        className={`flex items-center justify-between gap-2 rounded-md border px-2.5 py-1.5 text-xs ${
                          checked ? "border-blue-200 bg-blue-50 text-blue-700" : "border-slate-200 bg-slate-50 text-slate-600"
                        }`}
                      >
                        <span className="truncate">{item.name}</span>
                        <span className="inline-flex shrink-0 items-center gap-1.5 text-[11px]">
                          <input
                            type="checkbox"
                            checked={checked}
                            disabled={updatingReimbursableId === item.id}
                            onChange={() => void toggleOrganizationReimbursable(item)}
                            className="h-3.5 w-3.5 rounded border-slate-300 text-blue-600"
                          />
                          {t("firstUseGuide.page.reimbursable")}
                        </span>
                      </label>
                    );
                  })}
                  <label className="flex items-center justify-between gap-2 rounded-md border border-dashed border-slate-200 px-2.5 py-1.5 text-xs text-slate-400">
                    <span className="truncate">{t("firstUseGuide.page.exampleOrg")}</span>
                    <span className="inline-flex shrink-0 items-center gap-1.5 text-[11px]">
                      <input
                        type="checkbox"
                        checked
                        readOnly
                        disabled
                        className="h-3.5 w-3.5 rounded border-slate-300 text-blue-600"
                      />
                      {t("firstUseGuide.page.reimbursable")}
                    </span>
                  </label>
                </div>
                {showAddOrg ? (
                  <div className="mt-2 flex flex-wrap items-center gap-2">
                    <input
                      value={orgName}
                      onChange={(event) => setOrgName(event.target.value)}
                      onKeyDown={(event) => {
                        if (event.key === "Enter") void addCounterparty("organization");
                      }}
                      placeholder={t("firstUseGuide.page.orgPlaceholder")}
                      autoFocus
                      className="h-9 min-w-0 flex-1 rounded-md border border-slate-200 bg-white px-2.5 text-sm outline-none focus:border-blue-300"
                    />
                    <label className="inline-flex shrink-0 cursor-pointer items-center gap-1.5 text-xs text-slate-600">
                      <input
                        type="checkbox"
                        checked={orgReimbursable}
                        onChange={(event) => setOrgReimbursable(event.target.checked)}
                        className="h-3.5 w-3.5 rounded border-slate-300 text-blue-600"
                      />
                      <span>{t("firstUseGuide.page.reimbursable")}</span>
                    </label>
                    <button
                      type="button"
                      onClick={() => {
                        setShowAddOrg(false);
                        setOrgName("");
                        setOrgReimbursable(false);
                      }}
                      disabled={addingOrg}
                      className="inline-flex h-9 shrink-0 items-center rounded-md border border-slate-200 bg-white px-3 text-xs font-medium text-slate-600 hover:bg-slate-50 disabled:opacity-50"
                    >
                      {t("common.cancel")}
                    </button>
                    <button
                      type="button"
                      onClick={() => void addCounterparty("organization")}
                      disabled={addingOrg || !orgName.trim()}
                      className="inline-flex h-9 shrink-0 items-center gap-1 rounded-md bg-blue-600 px-3 text-xs font-medium text-white hover:bg-blue-700 disabled:opacity-50"
                    >
                      {addingOrg ? <Loader2 size={12} className="animate-spin" /> : null}
                      {t("firstUseGuide.page.confirm")}
                    </button>
                  </div>
                ) : null}
                {renderFeedback("organization")}
              </section>
            </div>

            <section className="rounded-lg border border-slate-200 bg-white p-4 shadow-sm">
              <div className="flex items-center gap-2">
                <div className="text-sm font-semibold text-slate-900">{t("firstUseGuide.page.accountInstitutions")}</div>
                <button
                  type="button"
                  onClick={() => setShowAddInstitution((prev) => !prev)}
                  className="guide-add-pulse ml-auto inline-flex h-8 shrink-0 items-center gap-1 rounded-md border border-orange-200 bg-white px-2.5 text-xs font-medium text-orange-700 hover:bg-orange-50"
                >
                  <Plus size={12} />
                  {t("firstUseGuide.page.add")}
                </button>
              </div>
              {selectedRecommendedInstitutions.length > 0 ? (
                <div className="mt-2 flex flex-wrap gap-1">
                  {selectedRecommendedInstitutions.map((item) => (
                    <span
                      key={item.id}
                      className="inline-flex h-6 items-center gap-1 rounded-full border border-slate-200 bg-slate-50 pl-2 pr-1 text-[11px] text-slate-600"
                    >
                      <Check size={10} strokeWidth={3} className="shrink-0 text-emerald-600" />
                      <span className="shrink-0 text-slate-400">{institutionTypeLabel(item.type, t)}</span>
                      <span className="truncate" title={item.name}>{item.name}</span>
                      <button
                        type="button"
                        onClick={() => removeInstitutionFromSelection(item)}
                        title={t("common.delete")}
                        aria-label={`${t("common.delete")} ${item.name}`}
                        className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full text-slate-400 transition-colors hover:bg-red-100 hover:text-red-600"
                      >
                        <X size={10} />
                      </button>
                    </span>
                  ))}
                </div>
              ) : null}
              {addedCustomInstitutions.length > 0 ? (
                <div className="mt-2 space-y-1">
                  {addedCustomInstitutions.map((item) => (
                    <div key={item.id} className="flex items-center justify-between gap-2 rounded-md border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs text-slate-600">
                      <span className="truncate" title={item.name}>{item.name}</span>
                      <div className="flex shrink-0 items-center gap-2">
                        <span className="text-[11px] text-slate-400">{institutionTypeLabel(item.type, t)}</span>
                        <button
                          type="button"
                          onClick={() => removeInstitutionFromSelection(item)}
                          title={t("common.delete")}
                          aria-label={t("common.delete")}
                          className="inline-flex h-6 items-center gap-1 rounded-md border border-slate-200 bg-white px-2 text-[11px] text-slate-600 hover:border-red-200 hover:text-red-600"
                        >
                          <Trash2 size={11} />
                          {t("common.delete")}
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              ) : null}
              {showAddInstitution ? (
                <div className="mt-2 space-y-2">
                  {recommendedInstitutionGroups.length > 0 ? (
                    <div>
                      <div className="text-xs font-medium text-slate-500">{t("firstUseGuide.page.recommendedInstitutions")}</div>
                      <div className="mt-1.5 space-y-1">
                        {recommendedInstitutionGroups.map((group) => {
                          const open = expandedInstitutionGroups.includes(group.type);
                          return (
                            <div key={group.type} className="overflow-hidden rounded-md border border-slate-200">
                              <button
                                type="button"
                                onClick={() => toggleInstitutionGroup(group.type)}
                                aria-expanded={open}
                                className="flex w-full items-center gap-1.5 px-2.5 py-1.5 text-xs text-slate-600 hover:bg-slate-50"
                              >
                                {open ? <ChevronDown size={12} className="shrink-0 text-slate-400" /> : <ChevronRight size={12} className="shrink-0 text-slate-400" />}
                                <span className="font-medium">{t(institutionTypeKey(group.type as InstitutionType))}</span>
                                <span className="text-slate-400">{group.items.length}</span>
                              </button>
                              {open ? (
                                <div className="flex flex-wrap gap-1.5 border-t border-slate-100 px-2.5 py-2">
                                  {group.items.map((item) => (
                                    <button
                                      key={item.id}
                                      type="button"
                                      onClick={() => {
                                        addInstitutionToSelection(item.id);
                                        setFeedback({ section: "institution", kind: "ok", text: t("firstUseGuide.page.added", { name: item.name }) });
                                      }}
                                      className="inline-flex h-7 items-center gap-1 rounded-full border border-slate-200 bg-white px-2.5 text-xs text-slate-600 transition-colors hover:border-blue-200 hover:bg-blue-50 hover:text-blue-700"
                                    >
                                      <Plus size={12} />
                                      {item.name}
                                    </button>
                                  ))}
                                </div>
                              ) : null}
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  ) : null}
                  <select
                    value=""
                    onChange={(event) => addInstitutionFromDropdown(event.target.value)}
                    className="h-9 w-full rounded-md border border-slate-200 bg-white px-2 text-sm text-slate-600 outline-none focus:border-blue-300"
                  >
                    <option value="">{t("firstUseGuide.page.institutionSelectPlaceholder")}</option>
                    {commonInstitutionGroups.map((group) => (
                      <optgroup key={group.type} label={t(institutionTypeKey(group.type))}>
                        {group.items.map((item) => (
                          <option key={item.id} value={item.id}>{item.name}</option>
                        ))}
                      </optgroup>
                    ))}
                  </select>
                  <div className="flex flex-wrap items-center gap-2">
                    <input
                      value={customInstitutionName}
                      onChange={(event) => setCustomInstitutionName(event.target.value)}
                      onKeyDown={(event) => {
                        if (event.key === "Enter") void addCustomInstitution();
                      }}
                      placeholder={t("firstUseGuide.page.institutionPlaceholder")}
                      autoFocus
                      className="h-9 min-w-0 flex-1 rounded-md border border-slate-200 bg-white px-2.5 text-xs outline-none focus:border-blue-300"
                    />
                    <select
                      value={customInstitutionType}
                      onChange={(event) => setCustomInstitutionType(event.target.value as InstitutionType)}
                      className="h-9 shrink-0 rounded-md border border-slate-200 bg-white px-2 text-xs text-slate-600 outline-none focus:border-blue-300"
                    >
                      {INSTITUTION_TYPES.map((type) => (
                        <option key={type} value={type}>{t(institutionTypeKey(type))}</option>
                      ))}
                    </select>
                    <button
                      type="button"
                      onClick={() => {
                        setShowAddInstitution(false);
                        setCustomInstitutionName("");
                      }}
                      disabled={addingInstitution}
                      className="inline-flex h-9 shrink-0 items-center rounded-md border border-slate-200 bg-white px-3 text-xs font-medium text-slate-600 hover:bg-slate-50 disabled:opacity-50"
                    >
                      {t("common.cancel")}
                    </button>
                    <button
                      type="button"
                      onClick={() => void addCustomInstitution()}
                      disabled={addingInstitution || !customInstitutionName.trim()}
                      className="inline-flex h-9 shrink-0 items-center gap-1 rounded-md bg-blue-600 px-3 text-xs font-medium text-white hover:bg-blue-700 disabled:opacity-50"
                    >
                      {addingInstitution ? <Loader2 size={12} className="animate-spin" /> : null}
                      {t("firstUseGuide.page.confirm")}
                    </button>
                  </div>
                </div>
              ) : null}
              {renderFeedback("institution")}
            </section>
        </div>

        <div className={step === "accounts" ? "space-y-3" : "hidden"}>
            {groups.length > 0 ? (
              <section className="rounded-lg border border-slate-200 bg-white shadow-sm">
                <div role="tablist" className="flex items-end gap-1 overflow-x-auto border-b border-slate-200 px-3 pt-2">
                  {groups.map((group) => {
                    const active = group.id === activeGroupId;
                    const count = accountCountByGroup.get(group.id) ?? 0;
                    return (
                      <button
                        key={group.id}
                        type="button"
                        role="tab"
                        aria-selected={active}
                        onClick={() => setActiveGroupId(group.id)}
                        className={`-mb-px inline-flex shrink-0 items-center gap-1.5 border-b-2 px-3 py-2 text-sm transition-colors ${
                          active
                            ? "border-blue-600 font-semibold text-blue-700"
                            : "border-transparent text-slate-500 hover:text-slate-700"
                        }`}
                      >
                        {active ? <Check size={13} strokeWidth={3} className="shrink-0 text-emerald-600" /> : null}
                        <span className="truncate">{group.name}</span>
                        <span className={`text-[11px] ${active ? "text-blue-500" : "text-slate-400"}`}>
                          {t("firstUseGuide.page.accountCount", { count })}
                        </span>
                      </button>
                    );
                  })}
                </div>
                {activeGroup ? (
                  <div className="p-4">
                    <GuideQuickAccountSetup
                      ownerGroupId={activeGroup.id}
                      accounts={accounts}
                      institutions={addedInstitutions}
                      institutionDirectory={institutions}
                      counterparties={counterparties}
                      groups={groups}
                      onCreated={handleAccountCreated}
                    />
                  </div>
                ) : null}
              </section>
            ) : (
              <section className="rounded-lg border border-slate-200 bg-white p-4 shadow-sm">
                <div className="flex items-center gap-2 text-xs text-slate-500">
                  <span>{t("firstUseGuide.page.needFamily")}</span>
                  <button
                    type="button"
                    onClick={() => setStep("basic")}
                    className="inline-flex h-7 items-center rounded-md border border-slate-200 bg-white px-2 text-xs text-slate-600 hover:bg-slate-50"
                  >
                    {t("firstUseGuide.page.goBasic")}
                  </button>
                </div>
              </section>
            )}
        </div>

        <div className={step === "daily" ? "space-y-3" : "hidden"}>
          <p className="px-1 text-xs leading-relaxed text-slate-500">{t("firstUseGuide.page.dailyIntro")}</p>
          <section className="rounded-lg border border-slate-200 bg-white p-3 shadow-sm">
            <div
              className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-md border border-blue-100 bg-blue-50/60 px-3 py-2"
              data-guide-entry-cta
            >
              <div className="min-w-0 space-y-0.5">
                <div className="text-xs text-slate-600">{t("firstUseGuide.page.dailyRecordHint")}</div>
                {entrySaved ? (
                  <div className="flex items-center gap-1 text-xs text-emerald-700">
                    <CheckCircle2 size={13} className="shrink-0" />
                    <span>{t("firstUseGuide.page.dailyRecordSaved")}</span>
                  </div>
                ) : null}
                {entrySpendingAccounts.length === 0 ? (
                  <div className="text-xs text-amber-600">{t("firstUseGuide.page.dailyNoAccount")}</div>
                ) : null}
              </div>
              <UnifiedEntryLauncher
                defaultAction="transaction"
                actions={[
                  {
                    key: "transaction",
                    label: t("txForm.record"),
                    disabled: entrySpendingAccounts.length === 0,
                    children: [
                      { key: "transfer", label: t("transaction.type.transfer") },
                      { key: "advance", label: t("entry.kind.advance") },
                      { key: "income", label: t("transaction.type.income") },
                      { key: "expense", label: t("transaction.type.expense") },
                    ],
                  },
                ]}
                context={{ defaultAccountId: entryDefaultAccountId }}
              />
            </div>
            <GuideDailyTableDemo active={step === "daily"} onInteracted={() => setDailyDemoTried(true)} />
          </section>
        </div>
      </div>

      <TransactionFormModal
        hideTrigger
        guideTips
        accounts={entrySpendingAccounts}
        transferAccounts={entryTransferAccounts}
        expenseCategories={entryExpenseCategories}
        incomeCategories={entryIncomeCategories}
        advanceCategories={entryAdvanceCategories}
        allTags={entryTags.map((tag) => ({ id: tag.id, name: tag.name, color: tag.color, isActive: tag.isActive }))}
        defaultAccountId={entryDefaultAccountId || undefined}
        action={createTransaction}
        baseCurrency={entryBaseCurrency}
      />

      {deleteUserTarget ? (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 p-4"
          onClick={closeDeleteUserDialog}
        >
          <div
            className="modal-width-compact rounded-lg border border-slate-200 bg-white p-4 shadow-xl"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="text-sm font-semibold text-slate-900">
              {t("settings.users.delete.confirm", { name: deleteUserTarget.name })}
            </div>
            <div className="mt-1 text-xs text-slate-500">{t("settings.users.delete.passwordHint")}</div>
            <label className="mt-3 block text-xs font-medium text-slate-700" htmlFor="guide-delete-user-password">
              {t("settings.users.delete.passwordLabel")}
            </label>
            <input
              id="guide-delete-user-password"
              type="password"
              value={deleteUserPassword}
              onChange={(event) => {
                setDeleteUserPassword(event.target.value);
                setDeleteUserError("");
              }}
              onKeyDown={(event) => {
                if (event.key === "Enter") void deleteUser();
                if (event.key === "Escape") closeDeleteUserDialog();
              }}
              autoComplete="current-password"
              autoFocus
              className="mt-1 h-9 w-full rounded-md border border-slate-200 bg-white px-2.5 text-sm outline-none focus:border-blue-300"
            />
            {deleteUserError ? <div className="mt-2 text-xs text-red-600">{deleteUserError}</div> : null}
            <div className="mt-4 flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={closeDeleteUserDialog}
                disabled={deletingUser}
                className="inline-flex h-8 items-center rounded-md border border-slate-200 bg-white px-3 text-xs text-slate-600 hover:bg-slate-50 disabled:opacity-50"
              >
                {t("common.cancel")}
              </button>
              <button
                type="button"
                onClick={() => void deleteUser()}
                disabled={deletingUser || !deleteUserPassword.trim()}
                className="inline-flex h-8 items-center gap-1 rounded-md bg-red-600 px-3 text-xs font-medium text-white hover:bg-red-700 disabled:opacity-50"
              >
                {deletingUser ? <Loader2 size={12} className="animate-spin" /> : <Trash2 size={12} />}
                {t("common.delete")}
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
