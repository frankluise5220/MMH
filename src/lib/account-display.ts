import type { SmartSelectOption } from "@/components/SmartSelect";
import { kindLabel } from "@/lib/account-kinds";
import { isCreditCardCurrencyChild, normalizeUserFacingAccountKind } from "@/lib/account-kind-utils";
import { accountCurrencyLabelText, accountNameMentionsCurrency } from "@/lib/currency";
import { FIXED_ASSET_EXPENSE_CATEGORY_NAME, isFixedAssetAccountLike } from "@/lib/fixed-asset";
import { institutionFullName, institutionShortName } from "@/lib/institution-display";

export type SettingsAccountSource = AccountDisplaySource & {
  parentId?: string | null;
  institutionId?: string | null;
  cardRole?: string | null;
  creditBillMode?: string | null;
  isActive?: boolean;
  isPlaceholder?: boolean;
  recordCount?: number;
};

export function isSettingsAccountSource(value: unknown): value is SettingsAccountSource {
  return !!value && typeof value === "object" && "id" in value && typeof value.id === "string"
    && "name" in value && typeof value.name === "string" && "kind" in value && typeof value.kind === "string";
}

export type AccountDisplaySource = {
  id: string;
  name: string;
  kind: string;
  /** 账户币种。只有非账簿本位币才出现在标签里，见 `accountCurrencyLabelText`。 */
  currency?: string | null;
  /**
   * 账簿本位币。调用方没有显式传 `options.baseCurrency` 时用它兜底，避免
   * 「少传一个参数 → 非本位币既不显示也没有 hover」。
   */
  baseCurrency?: string | null;
  numberMasked?: string | null;
  groupId?: string | null;
  /**
   * 自定义分组标签（2026-11-13）。与 `groupId`/`AccountGroup` 的「所有人分组」
   * 完全是两件事：这是用户自己起的分类名（「日常现金」「孩子教育」），
   * 只用于侧边栏 / 账户下拉的分组显示，空 = 未分组。
   */
  accountGroup?: string | null;
  investProductType?: string | null;
  Institution?: { name: string | null; shortName?: string | null; type?: string | null } | null;
  AccountGroup?: { id: string; name: string | null } | null;
  /**
   * Qualifies loan/settlement labels without changing the account owner.
   */
  Counterparty?: { name?: string | null; shortName?: string | null } | null;
};

export type CreditCardLabelMode = "short_last4" | "full_name";

/**
 * Selectable pieces of a non-sidebar account display label. The stored order is
 * the render order: the user builds the label by clicking fields in sequence.
 */
const ACCOUNT_LABEL_FIELD_KEYS = [
  "owner",
  "institution",
  "institutionShort",
  "name",
  "last4",
  "kind",
  // 币种（2026-10-18）：只有账户币种不是账簿本位币时才渲染；父账户的币种就是
  // 本位币，所以多币种父账户本身不带币种后缀，只有币种子户带。
  "currency",
] as const;

export type AccountLabelField = (typeof ACCOUNT_LABEL_FIELD_KEYS)[number];

/**
 * 必显示字段（2026-11-28 用户裁定）：账户名不能从显示格式里移除。
 *
 * 没有名称的标签会退化成「招行·8333」这种认不出账户的串，所以设置页不提供移除，
 * 归一化时也统一补回——旧偏好、手工调接口、Cookie 里缺了 name 的都会被纠正。
 */
export const REQUIRED_ACCOUNT_LABEL_FIELDS: readonly AccountLabelField[] = ["name"];

/** 缺名称时插在这些字段之前，保持「机构 · 名称 · 尾号」的自然顺序。 */
const ACCOUNT_LABEL_FIELDS_AFTER_NAME: readonly AccountLabelField[] = ["last4", "kind", "currency"];

export function isRequiredAccountLabelField(field: AccountLabelField) {
  return REQUIRED_ACCOUNT_LABEL_FIELDS.includes(field);
}

const ACCOUNT_LABEL_SEPARATOR = "·";
/**
 * Legacy cookie value emitted before empty selections were migrated to the
 * default fields. It is kept only so older browsers get the default format
 * instead of a name-only label.
 */
const EMPTY_ACCOUNT_LABEL_FIELDS_VALUE = "__empty";

/**
 * Default selection matches the documented non-sidebar format:
 * account name · card last four, with the institution added only when the
 * account name does not already contain it.
 */
export const DEFAULT_ACCOUNT_LABEL_FIELDS: AccountLabelField[] = ["institutionShort", "name", "last4", "currency"];

/**
 * Stored preference version. The currency field arrived after most users had
 * already saved a field list, so an unversioned legacy value must be upgraded
 * once — otherwise multi-currency accounts never show their currency for them.
 */
const ACCOUNT_LABEL_FIELDS_VERSION_PREFIX = "v2:";

/** Full and short institution fields are two faces of the same selector slot. */
const ACCOUNT_LABEL_FIELD_CONFLICTS: Record<string, AccountLabelField[]> = {
  institution: ["institutionShort"],
  institutionShort: ["institution"],
};

export function normalizeAccountLabelFields(
  input: unknown,
  fallback: AccountLabelField[] = DEFAULT_ACCOUNT_LABEL_FIELDS,
): AccountLabelField[] {
  const raw = Array.isArray(input)
    ? input
    : typeof input === "string"
      ? // Field keys contain digits (`last4`), so split on separators only.
        // Splitting on "everything that is not a letter" silently drops `last4`.
        input.split(/[\s,;]+/)
      : null;
  if (!raw) return [...fallback];

  const result: AccountLabelField[] = [];
  for (const item of raw) {
    const key = String(item ?? "").trim() as AccountLabelField;
    if (!ACCOUNT_LABEL_FIELD_KEYS.includes(key)) continue;

    // Picking the full institution while the short institution is selected replaces it in place
    // instead of moving it to the end, so swapping the two faces of the
    // institution keeps the click order the user already built.
    let replaced = false;
    for (const conflict of ACCOUNT_LABEL_FIELD_CONFLICTS[key] ?? []) {
      const index = result.indexOf(conflict);
      if (index < 0) continue;
      if (!replaced) {
        result[index] = key;
        replaced = true;
      } else {
        result.splice(index, 1);
      }
    }
    if (replaced) continue;

    if (result.includes(key)) continue;
    result.push(key);
  }
  // 空选择仍表示「未配置」（由调用方回退到默认格式），只在实际选了字段时补必显示项。
  if (result.length > 0) {
    for (const required of REQUIRED_ACCOUNT_LABEL_FIELDS) {
      if (result.includes(required)) continue;
      // 位置：跟在所有人/机构后面，再不行就插在尾号·类型·币种之前，
      // 保证补回来的名称仍是「机构 · 名称 · 尾号」这一段的中间。
      const prefixIndex = Math.max(
        result.indexOf("owner"),
        result.indexOf("institution"),
        result.indexOf("institutionShort"),
      );
      const trailingIndex = result.findIndex((key) => ACCOUNT_LABEL_FIELDS_AFTER_NAME.includes(key));
      const insertAt = prefixIndex >= 0
        ? prefixIndex + 1
        : trailingIndex >= 0
          ? trailingIndex
          : result.length;
      result.splice(insertAt, 0, required);
    }
  }
  return result;
}

export function serializeAccountLabelFields(fields: AccountLabelField[]) {
  const normalized = normalizeAccountLabelFields(fields);
  // An empty selection means "not configured", not "hide every field".
  // Name-only labels are represented explicitly by the `name` field.
  const value = normalized.length === 0
    ? DEFAULT_ACCOUNT_LABEL_FIELDS.join(",")
    : normalized.join(",");
  return `${ACCOUNT_LABEL_FIELDS_VERSION_PREFIX}${value}`;
}

export function parseAccountLabelFields(value: unknown): AccountLabelField[] {
  if (typeof value !== "string" || !value.trim()) return [...DEFAULT_ACCOUNT_LABEL_FIELDS];
  const raw = value.trim();
  if (raw === EMPTY_ACCOUNT_LABEL_FIELDS_VALUE) return [...DEFAULT_ACCOUNT_LABEL_FIELDS];
  const versioned = raw.startsWith(ACCOUNT_LABEL_FIELDS_VERSION_PREFIX);
  const body = versioned ? raw.slice(ACCOUNT_LABEL_FIELDS_VERSION_PREFIX.length) : raw;
  const parsed = normalizeAccountLabelFields(body, []);
  const result = parsed.length > 0 ? parsed : [...DEFAULT_ACCOUNT_LABEL_FIELDS];
  // v2 之前存下来的字段串里不可能有 currency（那时这个字段还不存在），所以
  // 老值一律补上；v2 之后用户明确取消勾选就不再强加。
  if (!versioned && !result.includes("currency")) result.push("currency");
  return result;
}

type AccountLabelRenderInput = {
  accountName: string;
  institution?: { name: string | null; shortName?: string | null } | null;
  numberMasked?: string | null;
  ownerName?: string | null;
  /**
   * Already-resolved account-kind text. `renderAccountLabel` stays free of i18n
   * wiring, so callers pass `kindLabel(kind, t)` when they have a translator.
   */
  kindLabelText?: string | null;
  /** 账户币种；非账簿本位币且名称里没写过时才渲染。 */
  currency?: string | null;
  /** 账簿本位币。缺省时不渲染币种（不拿 CNY 猜，避免本位币非 CNY 的账簿误标）。 */
  baseCurrency?: string | null;
  fields?: AccountLabelField[] | null;
};

/**
 * 账户名称/标签里显示的那截卡号：**只取后四位**。
 *
 * 库里 `numberMasked` 可能是完整卡号（例如 6225269706372445），也可能是用户直接
 * 填的后四位（3833）。前者写进列表既难读也泄露卡号，所以统一在这里裁成后四位；
 * 已经只有四位（或更短）的原样返回，去掉空格、`****` 之类的分隔符。
 */
export function accountNumberTail(numberMasked: string | null | undefined): string {
  const raw = (numberMasked ?? "").trim();
  if (!raw) return "";
  const digits = raw.replace(/\D+/g, "");
  const source = digits.length >= 4 ? digits : raw;
  return source.length > 4 ? source.slice(-4) : source;
}

// Match a complete digit run. A longer identifier containing the same digits is ambiguous.
export function accountLabelHasTail(label: string, tail: string): boolean {
  if (!tail) return false;
  for (let at = label.indexOf(tail); at !== -1; at = label.indexOf(tail, at + 1)) {
    if (!/\d/.test(label.charAt(at - 1)) && !/\d/.test(label.charAt(at + tail.length))) return true;
  }
  return false;
}

export function supplementalAccountTail(label: string, numberMasked?: string | null): string {
  const tail = accountNumberTail(numberMasked);
  return accountLabelHasTail(label, tail) ? "" : tail;
}

/**
 * 标签里该显示的币种文本（本位币、以及名称里已写过的币种都返回空串）。
 * 抽出来是因为 `buildAccountDisplayOption` 的 hover 补全也要用同一份判断。
 */
export function resolveAccountCurrencyText(
  accountName: string | null | undefined,
  currency: string | null | undefined,
  baseCurrency: string | null | undefined,
): string {
  if (!currency) return "";
  if (accountNameMentionsCurrency(accountName, currency)) return "";
  return accountCurrencyLabelText(currency, baseCurrency);
}

/**
 * Renders an account label from the configured field list. Repeated content is
 * merged: the institution is dropped when the account name already contains it,
 * the last four digits are dropped when the account name already shows them,
 * and identical fragments never repeat.
 */
export function renderAccountLabel(input: AccountLabelRenderInput) {
  return renderLabelFields(input, normalizeAccountLabelFields(input.fields));
}

function renderLabelFields(input: AccountLabelRenderInput, fields: readonly AccountLabelField[]) {
  const accountName = input.accountName.trim();
  const institutionShort = input.institution?.shortName?.trim() ?? "";
  const institutionFull = input.institution?.name?.trim() ?? "";
  const ownerName = input.ownerName?.trim() ?? "";
  const last4Tail = accountNumberTail(input.numberMasked);
  // 判重只看后四位：库里存完整卡号时，名称里的「2445」也要能压掉它。
  const last4 = accountLabelHasTail(accountName, last4Tail) ? "" : last4Tail;
  const institutionSuppressed = accountNameContainsInstitution(accountName, input.institution);
  // 币种：本位币不显示；名称里已经写了币种（子户默认名「原名 · USD」）也不再重复，
  // 否则会渲染成「… · USD · USD」。
  const currencyText = resolveAccountCurrencyText(accountName, input.currency, input.baseCurrency);

  const parts: string[] = [];
  const seen = new Set<string>();
  const push = (text: string) => {
    const value = text.trim();
    if (!value || seen.has(value)) return;
    seen.add(value);
    parts.push(value);
  };

  for (const field of fields) {
    if (field === "owner") {
      push(ownerName);
    } else if (field === "institution") {
      push(institutionSuppressed ? "" : institutionFull || institutionShort);
    } else if (field === "institutionShort") {
      push(institutionSuppressed ? "" : institutionShort || institutionFull);
    } else if (field === "name") {
      push(accountName);
    } else if (field === "last4") {
      push(last4);
    } else if (field === "kind") {
      push(input.kindLabelText ?? "");
    } else if (field === "currency") {
      push(currencyText);
    }
  }

  if (parts.length > 0) return parts.join(ACCOUNT_LABEL_SEPARATOR);
  return accountName || institutionShort || institutionFull || last4Tail || ownerName;
}

export const DEFAULT_CREDIT_CARD_LABEL_TEMPLATE = "{机构简称}·{信用卡后4位}";
export const FULL_NAME_CREDIT_CARD_LABEL_TEMPLATE = "{机构名称}·{信用卡名称}";
export const SIDEBAR_CREDIT_CARD_LABEL_TEMPLATE = "{机构简称}·{信用卡名称}·{信用卡后4位}";

export type AccountDisplayOption = {
  id: string;
  name: string;
  kind: string;
  label: string;
  /**
   * Label for data lists and table cells. It follows the configured display
   * fields exactly, so it includes the owner and the account kind when the user
   * selected them. Dropdowns render owner and kind on the right instead.
   */
  listLabel: string;
  selectorLabel: string;
  selectorCoreLabel: string;
  groupId: string;
  groupName: string;
  /** 账户自定义分组标签（`Account.accountGroup`），空串 = 未分组。 */
  accountGroupName: string;
  /** 账户标签里用的机构名（简称优先）——账户语境。 */
  institutionName: string;
  /**
   * 机构全称（全称优先），只用于机构作为独立主体展示的位置，
   * 例如「按机构分组」的表头。账户标签仍然用 `institutionName`。
   */
  institutionFullName: string;
  investProductType: string | null;
  subLabel: string;
  fullLabel: string;
  hoverTitle: string;
  accountLast4?: string;
  currency?: string | null;
  tableHoverTitle: string;
};

export type AccountTableDisplaySource = {
  isAggregate?: boolean | null;
  accountParentId?: string | null;
  name?: string | null;
  /**
   * Configured list/table label produced by `buildAccountDisplayOption`. It is
   * preferred over `selectorLabel`/`label` because those may be the
   * dropdown-oriented labels, which intentionally drop the owner and the
   * account kind.
   */
  listLabel?: string | null;
  label?: string | null;
  selectorLabel?: string | null;
  fullLabel?: string | null;
  hoverTitle?: string | null;
  tableHoverTitle?: string | null;
  title?: string | null;
  numberMasked?: string | null;
  kind?: string | null;
  currency?: string | null;
  Institution?: { name?: string | null; shortName?: string | null } | null;
  AccountGroup?: { name?: string | null } | null;
};

function firstTrimmedText(parts: Array<string | null | undefined>) {
  for (const part of parts) {
    const text = part?.trim();
    if (text) return text;
  }
  return "";
}

function joinAccountSubLabel(parts: Array<string | null | undefined>) {
  const result: string[] = [];
  const seen = new Set<string>();
  for (const part of parts) {
    const text = part?.trim();
    if (!text || seen.has(text)) continue;
    seen.add(text);
    result.push(text);
  }
  return result.join(" · ");
}

// Identity fields are positional: a name and its owner may have identical text.
export function formatAccountHoverTitle(input: {
  label: string;
  institution?: string | null;
  numberMasked?: string | null;
  currency?: string | null;
  groupName?: string | null;
  subLabel?: string | null;
  counterparty?: string | null;
}) {
  return [input.institution, input.label, accountNumberTail(input.numberMasked), input.currency,
    input.groupName, input.subLabel, input.counterparty]
    .map(part => part?.trim()).filter(Boolean).join(" · ");
}

function accountNameContainsInstitution(accountName: string, institution?: { name: string | null; shortName?: string | null } | null) {
  const account = accountName.trim();
  const institutionNames = [
    institution?.shortName?.trim(),
    institution?.name?.trim(),
  ].filter((name): name is string => Boolean(name));
  return institutionNames.some((name) => account === name || account.includes(name));
}

export function formatAccountDisplayName(accountName: string, institutionName?: string | null) {
  const account = accountName.trim();
  const institution = institutionName?.trim() ?? "";
  if (!institution) return account;
  if (!account || account === institution || account.includes(institution)) return account;
  return `${institution}·${account}`;
}

/**
 * Qualifies a loan/settlement account name with its linked counterparty name
 * when the account name does not already contain it, e.g. an account named
 * "current-account" with counterparty "Li Si" renders as "Li Si·current-account".
 * The containment check is case-insensitive and covers both the short and the
 * full counterparty names. Returns the trimmed account name unchanged when
 * there is no counterparty or the name already contains one of its names.
 */
export function counterpartyQualifiedAccountName(
  accountName: string,
  counterparty?: { name?: string | null; shortName?: string | null } | null,
): string {
  const name = accountName.trim();
  if (!name) return name;
  const counterpartyShort = counterparty?.shortName?.trim() || "";
  const counterpartyFull = counterparty?.name?.trim() || "";
  const counterpartyName = counterpartyShort || counterpartyFull;
  if (!counterpartyName) return name;
  const lowerName = name.toLocaleLowerCase();
  const contained = [counterpartyShort, counterpartyFull]
    .filter(Boolean)
    .some((candidate) => {
      const lowerCandidate = candidate.toLocaleLowerCase();
      return lowerCandidate.length > 0 && (lowerName === lowerCandidate || lowerName.includes(lowerCandidate));
    });
  if (contained) return name;
  return `${counterpartyName}${ACCOUNT_LABEL_SEPARATOR}${name}`;
}

/** 导出/导入模板用账户形状：只读字段，Prisma 行与接口行都能直接传。 */
export type ExportAccountLike = {
  name?: string | null;
  kind?: string | null;
  numberMasked?: string | null;
  parentId?: string | null;
  isAggregate?: boolean | null;
  Institution?: { name?: string | null; shortName?: string | null } | null;
  AccountGroup?: { name?: string | null } | null;
  Counterparty?: { name?: string | null; shortName?: string | null } | null;
} | null | undefined;

/**
 * 导出与导入模板里的「账户」身份串：**所有人·机构·尾号/名称·类型**。
 *
 * 导入匹配器（account-import-match）的账户候选正是按这几段展开的，带上所有人和机构
 * 才能让同名账户（不同人 / 不同机构下的「余额」「理财账户」）唯一匹配；
 * 导出明细与模板示例行共用这一份写法，复制出来就能回导。
 *
 * 与界面上的账户标签无关：界面标签跟随「显示 → 账户显示格式」设置，导出/模板要的是
 * 可读且不随设置漂移的完整身份串（guardrail 已显式豁免本函数）。
 */
export function exportAccountLabel(account: ExportAccountLike, fallbackName?: string | null) {
  // 贷款/往来款不挂「所有人」：导入匹配器的 accountOwnerNames 对这两类返回空，
  // 写进导出串反而会让匹配器按所有人把账户自己筛掉。
  const owner = account?.kind === "loan" || account?.kind === "settlement" ? "" : account?.AccountGroup?.name?.trim() || "";
  const institution = account?.Institution?.shortName?.trim() || account?.Institution?.name?.trim() || "";
  const accountName = account?.name?.trim() || fallbackName?.trim() || "";
  const isSettlementOrLoan = account?.kind === "loan" || account?.kind === "settlement";
  const qualifiedName = isSettlementOrLoan ? counterpartyQualifiedAccountName(accountName, account?.Counterparty) : accountName;
  // 卡号一律只写后四位：库里可能存着完整卡号，导出里不该出现整串数字。
  const tail = accountNumberTail(account?.numberMasked);
  // 多币种信用卡的父卡与各币种子卡共用同一个尾号，只写尾号三张卡会撞成同一串
  // （「付斌·华夏·2615·信用卡」），回导时无法区分；这类账户把账户名（自带币种）补上。
  const isMultiCurrencyFamily = account?.isAggregate === true || !!account?.parentId;
  const tailOrName = tail
    ? isMultiCurrencyFamily && qualifiedName
      ? `${qualifiedName}·${tail}`
      : tail
    : qualifiedName;
  const accountType = account?.kind ? kindLabel(account.kind) : "";
  return [owner, institution, tailOrName, accountType].filter(Boolean).join("·");
}

/**
 * 账户标签里的机构名：**简称优先**（2026-11-14 用户裁定，只有账户语境用简称）。
 * 机构作为独立主体展示时走 `institutionFullName`（src/lib/institution-display.ts）。
 */
function formatDisplayInstitutionName(
  institution?: { name: string | null; shortName?: string | null } | null,
  preferShort = true,
) {
  return preferShort ? institutionShortName(institution) : institutionFullName(institution);
}

export function formatAccountSelectorLabel(input: {
  accountName: string;
  institution?: { name: string | null; shortName?: string | null } | null;
  numberMasked?: string | null;
  /** 表格回退路径用它补齐所有人（下拉仍按自己的规则不传）。 */
  ownerName?: string | null;
  kindLabelText?: string | null;
  currency?: string | null;
  baseCurrency?: string | null;
  fields?: AccountLabelField[] | null;
}) {
  // The default field list reproduces the historical selector label exactly, so
  // callers that do not pass a configuration keep their current output.
  return renderAccountLabel({
    accountName: input.accountName,
    institution: input.institution,
    numberMasked: input.numberMasked,
    ownerName: input.ownerName,
    kindLabelText: input.kindLabelText,
    currency: input.currency,
    baseCurrency: input.baseCurrency,
    fields: input.fields,
  });
}

function formatAccountSelectorCoreLabel(input: {
  accountName: string;
  numberMasked?: string | null;
}) {
  const accountName = input.accountName.trim();
  const last4 = accountNumberTail(input.numberMasked);
  const parts = [accountName];
  if (last4 && !accountLabelHasTail(accountName, last4)) parts.push(last4);
  return parts.filter(Boolean).join("·").trim() || accountName;
}

/**
 * 表格渲染设置。裸字段数组的旧分支已删除：只传数组时 `baseCurrency` 必然是缺的，
 * 外币账户的币种会从标签和 hover 里消失——那正是这条规则原本要拦的写法。
 * 现在传数组会直接编译失败，必须走 `accountRenderSettings()`。
 */
type AccountTableRenderSettings = AccountRenderSettings | null | undefined;

function normalizeTableRenderSettings(input: AccountTableRenderSettings): {
  fields: AccountLabelField[];
  baseCurrency: string | null;
} {
  return {
    fields: normalizeAccountLabelFields(input?.fields ?? DEFAULT_ACCOUNT_LABEL_FIELDS),
    baseCurrency: input?.baseCurrency ?? null,
  };
}

export function formatAccountTableLabel(
  account: AccountTableDisplaySource,
  fallback = "",
  settings?: AccountTableRenderSettings,
) {
  if (account.listLabel?.trim()) return account.listLabel.trim();
  if (!settings && account.label?.trim()) return account.label.trim();
  const accountName = account.name?.trim();
  if (accountName) {
    const { fields, baseCurrency } = normalizeTableRenderSettings(settings);
    return formatAccountSelectorLabel({
      accountName,
      institution: account.Institution
        ? {
            name: account.Institution.name ?? null,
            shortName: account.Institution.shortName ?? null,
          }
        : null,
      numberMasked: account.numberMasked,
      // 回退路径也要遵循配置：以前这里只传机构+名称，所有人/类型/币种全丢。
      ownerName: account.AccountGroup?.name?.trim() ?? "",
      kindLabelText: account.kind
        ? kindLabel(normalizeUserFacingAccountKind({ kind: account.kind }))
        : "",
      currency: account.currency ?? null,
      baseCurrency,
      fields,
    });
  }
  return firstTrimmedText([account.label, account.selectorLabel, fallback]);
}

export function formatAccountTableTitle(
  account: AccountTableDisplaySource,
  fallback = "",
  settings?: AccountTableRenderSettings,
) {
  const provided = firstTrimmedText([account.tableHoverTitle, account.hoverTitle, account.title]);
  if (provided) return provided;
  if (!account.name?.trim()) return account.fullLabel || formatAccountTableLabel(account, fallback, settings);
  return formatAccountHoverTitle({
    institution: account.Institution?.shortName?.trim() || account.Institution?.name,
    label: account.name, numberMasked: account.numberMasked, currency: account.currency,
    groupName: account.AccountGroup?.name,
    subLabel: account.kind ? kindLabel(normalizeUserFacingAccountKind({ kind: account.kind })) : null,
  });
}

/** 表格账户列用的「按账户 id 预渲染好的标签 / hover」查表。 */
export type AccountTableLabelLookup = {
  labels?: Map<string, string> | Record<string, string> | null;
  titles?: Map<string, string> | Record<string, string> | null;
};

// Scope this projection to the current options and settings, never to the process.
export function buildAccountTableCells(
  options: ReadonlyMap<string, AccountTableDisplaySource>,
  settings: AccountRenderSettings,
) {
  const cells = new Map<string, AccountDisplayText>();
  for (const [id, account] of options) {
    const parent = account.kind === "bank_credit" && account.accountParentId
      ? options.get(account.accountParentId) : undefined;
    // Show the parent card, but preserve the posted currency in the child title.
    const source = parent?.kind === "bank_credit" && parent.isAggregate ? parent : account;
    const label = formatAccountTableLabel(source, "", settings);
    cells.set(id, { label, title: formatAccountTableTitle(account, label, settings) });
  }
  return cells;
}

function lookupAccountTableText(
  source: Map<string, string> | Record<string, string> | null | undefined,
  accountId: string | null | undefined,
) {
  if (!source || !accountId) return "";
  if (source instanceof Map) return (source.get(accountId) ?? "").trim();
  return (source[accountId] ?? "").trim();
}

/**
 * 表格账户单元格的唯一解析入口：标签与 hover 都来自同一份按「系统设置 - 显示 -
 * 账户显示格式」预渲染好的映射；查不到时才回退到原始账户名。
 *
 * 不要在表格里再手工拼 `机构 · 名称`：那样会绕过设置（这也是「表格里的账户只显示
 * 名字、hover 没有所有人/类型」的根因）。
 */
export function resolveAccountTableLabel(
  accountId: string | null | undefined,
  fallbackName: string | null | undefined,
  lookup?: AccountTableLabelLookup | null,
) {
  const label = lookupAccountTableText(lookup?.labels, accountId) || (fallbackName ?? "").trim();
  const title = lookupAccountTableText(lookup?.titles, accountId) || label;
  return { label, title };
}

export function formatOwnerQualifiedAccountLabel(input: {
  accountName: string;
  kind?: string | null;
  institution?: { name: string | null; shortName?: string | null } | null;
  numberMasked?: string | null;
  ownerName?: string | null;
}) {
  const ownerName = input.ownerName?.trim() ?? "";
  const accountLabel = formatAccountSelectorLabel({
    accountName: input.accountName,
    institution: input.institution,
    numberMasked: input.numberMasked,
  });
  const accountType = input.kind ? kindLabel(input.kind) : "";
  return [ownerName, accountLabel, accountType].filter(Boolean).join("·") || accountLabel;
}

function creditCardLabelTemplateFromMode(mode: CreditCardLabelMode = "short_last4") {
  return mode === "full_name" ? FULL_NAME_CREDIT_CARD_LABEL_TEMPLATE : DEFAULT_CREDIT_CARD_LABEL_TEMPLATE;
}

export function normalizeCreditCardLabelTemplate(
  input: unknown,
  fallbackMode: CreditCardLabelMode = "short_last4",
) {
  const value = String(input ?? "").trim();
  if (!value) return creditCardLabelTemplateFromMode(fallbackMode);
  return value.slice(0, 120);
}


export function buildAccountDisplayOption(
  account: AccountDisplaySource,
  creditCardLabelTemplateOrMode: string | CreditCardLabelMode = DEFAULT_CREDIT_CARD_LABEL_TEMPLATE,
  /**
   * 要么完全不传设置（回退到默认格式），要么传 `accountRenderSettings()` 的产物。
   * 中间态「手拼 fields + baseCurrency」不存在——它既可能漏 baseCurrency，也可能
   * 与服务端读到的配置不一致。
   */
  options?:
    | { suppressDuplicateCreditCardLast4?: boolean }
    | (AccountRenderSettings & { suppressDuplicateCreditCardLast4?: boolean }),
): AccountDisplayOption {
  // `fields` is the global "account display format" setting. Callers that do not
  // pass it MUST still follow the rule — falling back to a hand-joined
  // `institution·name` is what produced "只显示名称/不按设置渲染" reports — so the
  // fallback is the documented default field list, never a bespoke shape.
  const settings = options && "fields" in options ? options : undefined;
  const labelFields = settings?.fields ?? DEFAULT_ACCOUNT_LABEL_FIELDS;
  const baseCurrency = settings?.baseCurrency ?? account.baseCurrency ?? null;
  const isFixedAsset = isFixedAssetAccountLike(account);
  // User-facing kind: legacy deposit (`investment` + `deposit`) and fixed assets
  // (`investment` + `property`) must render as their real type, not "investment",
  // so the dropdown/table sub-label matches what the account actually is.
  const displayKind = normalizeUserFacingAccountKind(account);
  const institutionName = formatDisplayInstitutionName(account.Institution, true);
  const institutionFull = institutionFullName(account.Institution);
  const groupId = account.groupId ?? account.AccountGroup?.id ?? "";
  const groupName = account.AccountGroup?.name?.trim() ?? "";
  // `creditCardLabelTemplateOrMode` is kept for call-site compatibility only.
  // The rendered label is now driven by `options.fields` (the account display
  // format setting), so the credit-card template string is no longer consumed
  // here; see `formatCreditCardDisplayName` for the retained template renderer.
  void creditCardLabelTemplateOrMode;

  // Keep the counterparty qualifier even in ungrouped selectors.
  const accountDisplayName =
    (account.kind === "loan" || account.kind === "settlement")
      ? counterpartyQualifiedAccountName(account.name, account.Counterparty)
      : account.name.trim();
  const kindText = isFixedAsset ? FIXED_ASSET_EXPENSE_CATEGORY_NAME : kindLabel(displayKind);
  const identity = { accountName: accountDisplayName, institution: account.Institution, currency: account.currency, baseCurrency };
  const label = renderLabelFields({
    ...identity, numberMasked: account.numberMasked, ownerName: groupName, kindLabelText: kindText,
  }, labelFields);
  const selectorLabel = renderLabelFields(identity, ["institutionShort", "name", "currency"]);
  const selectorCoreLabel = formatAccountSelectorCoreLabel({
    accountName: account.name,
    numberMasked: account.numberMasked,
  });
  const ownerQualifiedLabel =
    account.kind === "bank_credit"
      ? label
      : isFixedAsset
        ? joinAccountSubLabel([groupName, account.name, FIXED_ASSET_EXPENSE_CATEGORY_NAME])
        : joinAccountSubLabel([
            // Owner and kind are already part of the configured label when
            // selected, so appending them again would repeat the text.
            labelFields.includes("owner") ? "" : groupName,
            label,
            labelFields.includes("kind") ? "" : kindText,
          ]);

  const subLabel = [groupName, kindText].filter(Boolean).join(" · ");
  const hoverTitle = formatAccountHoverTitle({
    institution: institutionName, label: account.name, numberMasked: account.numberMasked,
    currency: account.currency, groupName, subLabel: kindText,
    counterparty: accountDisplayName !== account.name.trim()
      ? account.Counterparty?.shortName?.trim() || account.Counterparty?.name : null,
  });

  return {
    id: account.id,
    name: account.name,
    kind: account.kind,
    label,
    accountLast4: accountNumberTail(account.numberMasked),
    currency: account.currency,
    listLabel: label,
    selectorLabel,
    selectorCoreLabel,
    groupId,
    groupName,
    accountGroupName: (account.accountGroup ?? "").trim(),
    institutionName,
    institutionFullName: institutionFull,
    investProductType: account.investProductType ?? null,
    subLabel,
    fullLabel: ownerQualifiedLabel,
    hoverTitle,
    tableHoverTitle: hoverTitle,
  };
}

declare const ACCOUNT_RENDER_SETTINGS_BRAND: unique symbol;

/**
 * 唯一合法的账户渲染设置。
 *
 * `fields` 决定标签显示哪些字段，`baseCurrency` 决定非本位币账户要不要带币种后缀
 * —— 两者缺一个就会渲染出错误的标签。以前它是个普通对象字面量，任何组件都能自己
 * 拼一份，于是「按设置渲染」只能靠 `check-account-label.cjs` 扫源码兜底。
 *
 * 加私有 brand 之后，手拼 `{ fields, baseCurrency }` 直接编译失败，只有
 * `accountRenderSettings()` 能产出。守卫不再是唯一防线。
 */
export type AccountRenderSettings = {
  fields: AccountLabelField[];
  baseCurrency: string | null;
  readonly [ACCOUNT_RENDER_SETTINGS_BRAND]: true;
};

/**
 * 账户渲染设置的唯一构造入口。
 *
 * `fields` 收 unknown 是因为两条来源形态不同：客户端 hook 给数组，服务端从 DB/cookie
 * 读出来的可能是字符串。归一化在这里做，调用方不必知道 `normalizeAccountLabelFields`。
 */
export function accountRenderSettings(
  fields: unknown,
  baseCurrency: string | null | undefined,
): AccountRenderSettings {
  return {
    fields: normalizeAccountLabelFields(fields),
    baseCurrency: baseCurrency ?? null,
  } as AccountRenderSettings;
}

export type AccountDisplayMode = "dropdown" | "table" | "sidebar" | "management";
export type AccountDisplayText = { label: string; title: string };

// Reuse a precomputed identity when a caller also needs grouping or export metadata.
type AccountOptionSource = AccountSearchAliasSource & Pick<AccountDisplayOption, "label" | "subLabel"> & {
  selectorLabel?: string;
  listLabel?: string;
  title?: string | null;
  hoverTitle?: string | null;
  currency?: string | null;
  searchAliases?: string[];
};

export function accountDropdownFields<T extends AccountOptionSource>(display: T) {
  const listLabel: T["listLabel"] = display.listLabel;
  const accountLast4 = display.accountLast4 ?? undefined;
  const label = display.selectorLabel || display.label;
  return {
    label,
    subLabel: display.subLabel,
    accountLast4,
    searchAliases: display.searchAliases ?? accountSearchAliases(display),
    title: display.hoverTitle || display.title || formatAccountHoverTitle({ label, subLabel: display.subLabel, currency: display.currency }),
    listLabel,
  };
}

function sidebarFields(display: AccountDisplayOption) {
  return {
    label: display.listLabel,
    shortLabel: display.selectorCoreLabel,
    title: display.hoverTitle,
    groupName: display.groupName,
    accountGroupName: display.accountGroupName,
    institutionName: display.institutionName,
    institutionFullName: display.institutionFullName,
  };
}

// The visible label depends on context. The full title never depends on it.
export function getAccountDisplay(account: AccountDisplaySource, mode: "dropdown", settings?: AccountRenderSettings): ReturnType<typeof accountDropdownFields<AccountDisplayOption>>;
export function getAccountDisplay(account: AccountDisplaySource, mode: "sidebar", settings?: AccountRenderSettings): ReturnType<typeof sidebarFields>;
export function getAccountDisplay(account: AccountDisplaySource, mode: AccountDisplayMode, settings?: AccountRenderSettings): AccountDisplayText;
export function getAccountDisplay(account: AccountDisplaySource, mode: AccountDisplayMode, settings?: AccountRenderSettings) {
  const display = buildAccountDisplayOption(account, undefined, settings);
  switch (mode) {
    case "dropdown": return accountDropdownFields(display);
    case "sidebar": return sidebarFields(display);
    case "management": return accountManagementLabel(account, display.hoverTitle);
    case "table": return { label: display.listLabel, title: display.hoverTitle };
  }
}

export function accountManagementLabel(account: Pick<AccountDisplaySource, "name">, title: string) {
  return { label: account.name, title };
}

export function accountTableCell(account: AccountDisplaySource, settings?: AccountRenderSettings) {
  return getAccountDisplay(account, "table", settings);
}

export function accountOptionRow(account: AccountDisplaySource, settings?: AccountRenderSettings) {
  return getAccountDisplay(account, "dropdown", settings);
}

export function primaryCardRows(accounts: SettingsAccountSource[], settings: AccountRenderSettings, excludeId?: string) {
  return accounts.filter(account => account.kind === "bank_credit" && !isCreditCardCurrencyChild(account)
    && account.id !== excludeId && account.creditBillMode !== "supplementary" && account.cardRole !== "supplementary")
    .map(account => ({
      id: account.id, name: account.name, institutionId: account.institutionId,
      ...accountOptionRow(account, settings),
    }));
}

/**
 * 给「只有零散字段」的调用方用（表单里刚创建/刚拉取的账户）：
 * 不用自己拼 `机构·名称`，也不用构造 Institution 对象。
 */
export function accountOptionFromParts(
  parts: {
    id?: string | null;
    name: string;
    kind?: string | null;
    institutionName?: string | null;
    institutionShortName?: string | null;
    counterpartyName?: string | null;
    numberMasked?: string | null;
    currency?: string | null;
    groupName?: string | null;
    investProductType?: string | null;
  },
  settings?: AccountRenderSettings,
) {
  const institutionNameText = parts.institutionName?.trim() || parts.institutionShortName?.trim() || "";
  const display = buildAccountDisplayOption(
    {
      id: parts.id ?? parts.name,
      name: parts.name,
      kind: parts.kind ?? "other",
      numberMasked: parts.numberMasked ?? null,
      currency: parts.currency,
      groupId: null,
      investProductType: parts.investProductType ?? null,
      Counterparty: parts.counterpartyName ? { name: parts.counterpartyName } : null,
      AccountGroup: parts.groupName ? { id: "", name: parts.groupName } : null,
      Institution: institutionNameText
        ? { name: institutionNameText, shortName: parts.institutionShortName ?? null }
        : null,
    },
    undefined,
    settings,
  );
  return { ...accountDropdownFields(display), tableHoverTitle: display.tableHoverTitle };
}

export function distinguishAccountOptions<T extends { label: string; subLabel?: string; accountLast4?: string }>(options: T[]): T[] {
  if (!options.some(option => option.accountLast4)) return options;
  const key = (option: T) => JSON.stringify([option.label, option.subLabel]);
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const option of options) {
    const identity = key(option);
    if (seen.has(identity)) duplicates.add(identity);
    seen.add(identity);
  }
  return options.map(option => option.accountLast4 && duplicates.has(key(option)) && !accountLabelHasTail(option.label, option.accountLast4)
    ? { ...option, label: [option.label, option.accountLast4].join(ACCOUNT_LABEL_SEPARATOR) }
    : option);
}

/**
 * 账户下拉的分组维度（2026-11-13）。`owner` = 历史行为（按所有人分组），
 * 另外两种是本次新增的「按账户自定义分组标签 / 按机构」。
 * 与 `src/lib/preferences.ts` 的 `accountDropdownGroupBy` 设置一一对应。
 */
export type AccountGroupByMode = "owner" | "accountGroup" | "institution";

type AccountGroupBucket = { id: string; name: string };

/**
 * 一个账户应该落进哪个表头。返回 null = 没有该维度 → 排到列表尾部（无表头），
 * 与 `owner` 模式下「贷款/往来账户没有所有人」的处理一致。
 *
 * 表头 id 保持 `group:` 前缀 + 维度前缀，避免三种维度同一账簿里撞 id；
 * `owner` 维度特意保留旧的 `group:<groupId>`（多处调用点手写了同样的 id）。
 */
function resolveAccountGroupBucket(
  account: AccountDisplayOption,
  groupBy: AccountGroupByMode,
): AccountGroupBucket | null {
  if (groupBy === "accountGroup") {
    const name = account.accountGroupName.trim();
    return name ? { id: `group:ag:${name}`, name } : null;
  }
  if (groupBy === "institution") {
    // 分组表头是机构作为独立主体出现，用全称（账户标签里才用简称）。
    const name = account.institutionFullName.trim();
    return name ? { id: `group:in:${name}`, name } : null;
  }
  if (account.groupId) {
    return { id: `group:${account.groupId}`, name: account.groupName || "未命名所有人" };
  }
  return null;
}

/**
 * 账户检索的隐藏别名：机构全称/简称、所有人、自定义分组、往来对象、尾号、备注。
 * 账户标签里通常只有机构简称或尾号，用户却会按机构全称（zsyh = 招商银行）、
 * 所有人或分组去搜索；这些字段只参与搜索，不显示，且逐条独立成项，
 * 避免跨字段拼出假命中。
 */
export type AccountSearchAliasSource = {
  accountLast4?: string | null;
  institutionFullName?: string | null;
  institutionName?: string | null;
  institutionShortName?: string | null;
  groupName?: string | null;
  accountGroupName?: string | null;
  counterpartyName?: string | null;
  numberMasked?: string | null;
  note?: string | null;
};

export function accountSearchAliases(account: AccountSearchAliasSource): string[] | undefined {
  const aliases = [
    account.institutionFullName?.trim(),
    account.institutionName?.trim(),
    account.institutionShortName?.trim(),
    account.groupName?.trim(),
    account.accountGroupName?.trim(),
    account.counterpartyName?.trim(),
    account.accountLast4 || accountNumberTail(account.numberMasked),
    account.note?.trim(),
  ].filter((value): value is string => !!value);
  return aliases.length > 0 ? Array.from(new Set(aliases)) : undefined;
}

export function buildGroupedAccountOptions(
  accounts: AccountDisplayOption[],
  groupBy: AccountGroupByMode = "owner",
): SmartSelectOption[] {
  const groups = new Map<string, { id: string; name: string }>();
  const grouped: Array<{ account: AccountDisplayOption; headerId: string; groupName: string }> = [];
  const ungrouped: AccountDisplayOption[] = [];

  for (const account of accounts) {
    const bucket = resolveAccountGroupBucket(account, groupBy);
    if (bucket) {
      groups.set(bucket.id, { id: bucket.id, name: bucket.name });
      grouped.push({ account, headerId: bucket.id, groupName: bucket.name });
    } else {
      ungrouped.push(account);
    }
  }

  const headers = Array.from(groups.values())
    .sort((a, b) => a.name.localeCompare(b.name, "zh-Hans-CN"))
    .map((group) => ({ id: group.id, label: group.name, isHeader: true }));

  const groupedItems = grouped
    .sort((a, b) =>
      (a.groupName + a.account.selectorLabel).localeCompare(b.groupName + b.account.selectorLabel, "zh-Hans-CN"),
    )
    .map(({ account, headerId }) => ({ id: account.id, parentId: headerId, ...accountDropdownFields(account) }));

  const ungroupedItems = ungrouped
    .sort((a, b) => a.selectorLabel.localeCompare(b.selectorLabel, "zh-Hans-CN"))
    .map(account => ({ id: account.id, ...accountDropdownFields(account) }));

  return [...headers, ...groupedItems, ...ungroupedItems];
}

export function buildFlatAccountOptions(
  accounts: Array<AccountOptionSource & {
    id: string;
    kind?: string | null;
    investProductType?: string | null;
    liabilityDirection?: string | null;
    institutionId?: string | null;
  }>,
): SmartSelectOption[] {
  return accounts.map((account) => ({
    id: account.id,
    ...accountDropdownFields(account),
    kind: account.kind ?? null,
    investProductType: account.investProductType ?? null,
    liabilityDirection: account.liabilityDirection ?? null,
    institutionId: account.institutionId ?? null,
    currency: account.currency ?? null,
  }));
}
