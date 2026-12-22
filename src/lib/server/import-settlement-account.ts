import { AccountKind, type Prisma } from "@prisma/client";
import {
  parseSettlementAccountName,
  parseSettlementCounterpartyFromText,
  parseImportBarePersonName,
  parseImportPersonAttributedCandidate,
} from "@/lib/account-import-match";
import { assertCounterpartyDisplayNamesUnique } from "@/lib/server/counterparty-name-unique";
import { ensureInstitutionForCounterparty } from "@/lib/server/counterparty-sync";

type Db = Prisma.TransactionClient;
type CreatedImportAccount = { id: string; name: string; kind: string; institutionName?: string | null };

const resolutionCache = new Map<string, Map<string, { accountId: string | null; created: boolean }>>();

function liabilityResolveCacheGet(householdId: string, key: string): { accountId: string | null; created: boolean } | undefined {
  return resolutionCache.get(householdId)?.get(key);
}
function liabilityResolveCacheSet(householdId: string, key: string, val: { accountId: string | null; created: boolean }) {
  let m = resolutionCache.get(householdId);
  if (!m) { m = new Map(); resolutionCache.set(householdId, m); }
  m.set(key, val);
}

type LiabilityResolveOptions = {
  createCounterparty?: boolean;
  createAccount?: boolean;
  createdAccounts?: CreatedImportAccount[];
  /** 允许把纯人名对向账户建成往来款账户（转账两侧才开启）。 */
  allowBarePersonName?: boolean;
};

/**
 * Core: find-or-create a person Counterparty, then reuse/create a settlement
 * Account attributed to it. The account keeps the ORIGINAL import name
 * (原来是什么就是什么) — the 往来款 semantics live in kind=settlement +
 * counterpartyId, not in the name.
 *
 * 口径（2026-09-13）：只复用往来款账户。挂在往来对象上的 kind=loan 账户是贷款
 * 窗口建的贷款账户（按入口窗口判定），导入不得复用或改型——名下只有贷款账户时
 * 走下方 createAccount 新建往来款账户（同对象多账户允许）。
 */
async function resolveOrCreateSettlementForCounterparty(
  tx: Db,
  householdId: string,
  cacheKey: string,
  personName: string,
  accountName: string,
  options: LiabilityResolveOptions,
): Promise<string | null> {
  let counterparty = await tx.counterparty.findFirst({
    where: {
      householdId,
      OR: [
        { name: personName },
        { shortName: personName },
      ],
    },
    select: { id: true, name: true, shortName: true },
  });
  if (!counterparty && options.createCounterparty) {
    await assertCounterpartyDisplayNamesUnique(tx, { householdId, name: personName });
    const createdCounterparty = await tx.counterparty.create({
      data: { householdId, name: personName, shortName: null, type: "person" },
      select: { id: true, name: true, shortName: true, type: true, householdId: true, sourceInstitutionId: true },
    });
    await ensureInstitutionForCounterparty(tx, createdCounterparty);
    counterparty = createdCounterparty;
  }
  if (!counterparty) return null;

  const existing = await tx.account.findFirst({
    where: {
      householdId,
      counterpartyId: counterparty.id,
      kind: AccountKind.settlement,
      isPlaceholder: { not: true },
    },
    orderBy: [{ isActive: "desc" }, { createdAt: "asc" }],
  });
  if (existing) { liabilityResolveCacheSet(householdId, cacheKey, { accountId: existing.id, created: false });
    if (!existing.isActive) {
      await tx.account.update({
        where: { id: existing.id },
        data: { isActive: true },
      });
    }
    return existing.id;
  }

  if (!options.createAccount) return null;

  // Create a new settlement account for this counterparty, keeping the original name.
  const group =
    (await tx.accountGroup.findFirst({
      where: { householdId, name: { in: ["往来款", "借入/借出", "负债"] } },
      orderBy: [{ sortOrder: "asc" }, { name: "asc" }],
    })) ??
    (await tx.accountGroup.findFirst({
      where: { householdId },
      orderBy: [{ sortOrder: "asc" }, { name: "asc" }],
    }));
  if (!group) { liabilityResolveCacheSet(householdId, cacheKey, { accountId: null, created: false }); return null; }
  const created = await tx.account.create({
    data: {
      name: accountName,
      kind: AccountKind.settlement,
      liabilityDirection: "receivable",
      currency: "CNY",
      groupId: group.id,
      counterpartyId: counterparty.id,
      householdId,
      isActive: true,
      allowForeignCurrency: false,
    },
  });
  liabilityResolveCacheSet(householdId, cacheKey, { accountId: created.id, created: true });
  options.createdAccounts?.push({ id: created.id, name: created.name, kind: created.kind });
  return created.id;
}

/**
 * Resolves or creates a settlement Account for a counterparty whose name
 * appears in a "XX的往来款" style account name during import.
 *
 * 1. Extract the counterparty name from the "XX的往来款" style account name.
 * 2. Look up a Counterparty by name or shortName within the household.
 * 3. If found, look for an existing settlement Account linked to that Counterparty.
 * 4. If no account exists, create one (kind=settlement, counterpartyId set, 原名保留).
 *
 * Ordinary counterparty settlement accounts are object-owned. Do not split or
 * rewrite them by payable/receivable direction during import.
 *
 * Returns the account ID, or null if the name doesn't match the pattern
 * or no matching Counterparty was found.
 */
export async function resolveSettlementAccountByCounterpartyName(
  tx: Db,
  householdId: string,
  accountName: string,
  options: LiabilityResolveOptions = {},
): Promise<string | null> {
  const cacheKey = accountName;
  const cached = options.createCounterparty || options.createAccount
    ? undefined
    : liabilityResolveCacheGet(householdId, cacheKey);
  if (cached !== undefined) return cached.accountId;
  // Try "XX的往来款/应收款/应付款" pattern first, then fall back to the raw name.
  // 新建往来对象只认 5 字以内的对象名（自由文本口径），避免把整句备注建成对象；
  // 复用既有对象时允许长对象名（账本里确有「旅游专用帐户的往来款」这种 6 字名字）。
  const parsedCounterpartyName = parseSettlementCounterpartyFromText(accountName);
  if (!parsedCounterpartyName && (options.createCounterparty || options.createAccount)) return null;
  const counterpartyName = parsedCounterpartyName ?? parseSettlementAccountName(accountName) ?? accountName.trim();
  if (!counterpartyName) { liabilityResolveCacheSet(householdId, cacheKey, { accountId: null, created: false }); return null; }

  const resolved = await resolveOrCreateSettlementForCounterparty(tx, householdId, cacheKey, counterpartyName, accountName.trim(), options);
  return resolved;
}

/**
 * Loose fallback for non-owner person-prefixed names (「XX的YYY」):
 * the prefix is not a ledger owner (not in AccountGroup names), so the name
 * can only be attributed to a settlement account under that counterparty (原名保留).
 *
 * Called LATE in the account-resolution chain (after every existing-account
 * match has failed) and only when the "创建往来款账户" option is enabled —
 * never during resolve-only lookups, and never for owner names (those go
 * through the owned-money-account path) or bank-like prefixes.
 */
export async function resolveSettlementAccountByLoosePersonName(
  tx: Db,
  householdId: string,
  accountName: string,
  options: LiabilityResolveOptions = {},
): Promise<string | null> {
  // 缓存键要区分是否允许纯人名：同一个原文在未勾选时算出 null，
  // 若共用键会把 null 结果留给后续勾选了「创建往来款账户」的导入（模块级缓存跨请求存活）。
  const cacheKey = options.allowBarePersonName ? `${accountName}\u001fperson` : accountName;
  const cached = liabilityResolveCacheGet(householdId, cacheKey);
  if (cached !== undefined) return cached.accountId;
  const ownerNames = await loadHouseholdOwnerNames(tx, householdId);
  const attributed = parseImportPersonAttributedCandidate(accountName, ownerNames);
  const barePersonName = attributed || !options.allowBarePersonName
    ? null
    : parseImportBarePersonName(accountName, ownerNames);
  const candidate = attributed ?? (barePersonName ? { personName: barePersonName, restName: "" } : null);
  if (!candidate) return null;
  const resolved = await resolveOrCreateSettlementForCounterparty(tx, householdId, cacheKey, candidate.personName, accountName.trim(), options);
  if (resolved) return resolved;
  return null;
}

async function loadHouseholdOwnerNames(tx: Db, householdId: string): Promise<string[]> {
  const groups = await tx.accountGroup.findMany({
    where: { householdId },
    select: { name: true },
  });
  return groups.map((group) => group.name).filter(Boolean);
}
