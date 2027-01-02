export const TRANSACTION_BALANCE_IMPACT_FIELDS = [
  "id",
  "date",
  "postedAt",
  "createdAt",
  "dayOrder",
  "type",
  "amount",
  "accountId",
  "toAccountId",
  "toNote",
  "source",
  "principalAmount",
  // 券 / 包抵扣：到达账户的余额/明细按「实付 + 券包」计，改这个值就是改余额。
  "voucherAmount",
  "fundProductType",
  "fundSubtype",
  "fundConfirmDate",
  "fundArrivalDate",
  "fundArrivalAmount",
  "depositInterest",
  "depositSourceEntryId",
  "deletedAt",
  "reconciledAt",
  "reconciledBalance",
] as const;

export const TRANSACTION_CREDIT_BILL_IMPACT_FIELDS = [
  "date",
  "postedAt",
  "type",
  "amount",
  "accountId",
  "toAccountId",
  "statementMonth",
  "source",
  // 券 / 包抵扣会改变卡侧入账（转账还卡按全额）与券包收入腿金额。
  "voucherAmount",
  "fundSubtype",
  "fundProductType",
] as const;

export const TRANSACTION_LINKED_ASSET_IMPACT_FIELDS = [
  "date",
  "postedAt",
  "type",
  "amount",
  "accountId",
  "note",
] as const;

export const TRANSACTION_PRESENTATION_IMPACT_FIELDS = [
  "categoryId",
  "categoryName",
  "counterpartyInstitutionId",
  "counterpartyInstitutionName",
  "note",
  "toNote",
  "tagIds",
] as const;

type ImpactField =
  | (typeof TRANSACTION_BALANCE_IMPACT_FIELDS)[number]
  | (typeof TRANSACTION_CREDIT_BILL_IMPACT_FIELDS)[number]
  | (typeof TRANSACTION_LINKED_ASSET_IMPACT_FIELDS)[number]
  | (typeof TRANSACTION_PRESENTATION_IMPACT_FIELDS)[number];

export type TransactionEditImpactSnapshot = Partial<Record<ImpactField, unknown>>;

type TransactionEditAccountSnapshot = {
  accountId?: string | null;
  fromAccountId?: string | null;
  toAccountId?: string | null;
};

function sameAccountId(left: string | null | undefined, right: string | null | undefined) {
  return String(left ?? "").trim() === String(right ?? "").trim();
}

export function transactionEditAccountScopeUnchanged(
  type: string,
  before: TransactionEditAccountSnapshot,
  after: TransactionEditAccountSnapshot,
) {
  if (type === "transfer") {
    return sameAccountId(before.fromAccountId, after.fromAccountId)
      && sameAccountId(before.toAccountId, after.toAccountId);
  }
  return sameAccountId(before.accountId, after.accountId);
}

export function transactionEditTransferCounterpartyChanged(
  before: TransactionEditAccountSnapshot,
  after: TransactionEditAccountSnapshot,
) {
  return sameAccountId(before.fromAccountId, after.fromAccountId)
    && !sameAccountId(before.toAccountId, after.toAccountId);
}

type EditImpactField = {
  field: ImpactField;
  compareAs: "instant" | "day" | "money" | "billMoney" | "value";
};

const BALANCE_IMPACT: EditImpactField[] = TRANSACTION_BALANCE_IMPACT_FIELDS.map((field) => ({
  field,
  compareAs: field === "amount" || field === "principalAmount" || field === "fundArrivalAmount" ||
      field === "depositInterest" || field === "reconciledBalance"
    ? "money"
    : field === "date" || field === "postedAt" || field === "createdAt" ||
        field === "fundConfirmDate" || field === "fundArrivalDate" || field === "deletedAt" ||
        field === "reconciledAt"
      ? "instant"
      : "value",
}));

const CREDIT_BILL_IMPACT: EditImpactField[] = TRANSACTION_CREDIT_BILL_IMPACT_FIELDS.map((field) => ({
  field,
  compareAs: field === "date" || field === "postedAt"
    ? "day"
    : field === "amount"
      ? "billMoney"
      : "value",
}));

const LINKED_ASSET_IMPACT: EditImpactField[] = TRANSACTION_LINKED_ASSET_IMPACT_FIELDS.map((field) => ({
  field,
  compareAs: field === "date" || field === "postedAt"
    ? "instant"
    : field === "amount"
      ? "money"
      : "value",
}));

const PRESENTATION_IMPACT: EditImpactField[] = TRANSACTION_PRESENTATION_IMPACT_FIELDS.map((field) => ({
  field,
  compareAs: "value",
}));

function dateValue(value: unknown) {
  if (value == null || value === "") return null;
  const date = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(date.getTime()) ? null : date;
}

function normalizedDay(value: unknown) {
  const date = dateValue(value);
  if (!date) return "";
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}-${String(date.getUTCDate()).padStart(2, "0")}`;
}

function sameImpactValue(field: ImpactField, mode: EditImpactField["compareAs"], left: unknown, right: unknown) {
  const normalizedLeft = typeof left === "string" && left.trim() === "" ? null : left;
  const normalizedRight = typeof right === "string" && right.trim() === "" ? null : right;
  left = normalizedLeft;
  right = normalizedRight;
  if (left == null || right == null) return left == null && right == null;
  if (mode === "instant") {
    return dateValue(left)?.getTime() === dateValue(right)?.getTime();
  }
  if (mode === "day") return normalizedDay(left) === normalizedDay(right);
  if (mode === "money" || mode === "billMoney") {
    const leftAmount = Number(left);
    const rightAmount = Number(right);
    if (!Number.isFinite(leftAmount) || !Number.isFinite(rightAmount)) return Object.is(left, right);
    const difference = Math.abs(leftAmount - rightAmount);
    return mode === "billMoney" ? difference <= 0.005 : difference < 0.005;
  }
  if (typeof left === "object" || typeof right === "object") {
    if (Array.isArray(left) && Array.isArray(right)) {
      if (left.length !== right.length) return false;
      const leftValues = left.map(String).sort();
      const rightValues = right.map(String).sort();
      return leftValues.every((value, index) => value === rightValues[index]);
    }
    return Object.is(left, right) || String(left) === String(right);
  }
  return Object.is(left, right);
}

function dimensionChanged(
  before: TransactionEditImpactSnapshot | null | undefined,
  after: TransactionEditImpactSnapshot | null | undefined,
  fields: EditImpactField[],
) {
  if (!before || !after) return true;
  return fields.some(({ field, compareAs }) =>
    !sameImpactValue(field, compareAs, before[field], after[field]),
  );
}

export function transactionEditImpactSelect<const T extends readonly string[]>(fields: T) {
  return Object.fromEntries(fields.map((field) => [field, true])) as {
    [K in T[number]]: true;
  };
}

export function classifyTransactionEditImpact(
  before: TransactionEditImpactSnapshot | null | undefined,
  after: TransactionEditImpactSnapshot | null | undefined,
) {
  return {
    balance: dimensionChanged(before, after, BALANCE_IMPACT),
    creditBill: dimensionChanged(before, after, CREDIT_BILL_IMPACT),
    linkedAsset: dimensionChanged(before, after, LINKED_ASSET_IMPACT),
    presentation: dimensionChanged(before, after, PRESENTATION_IMPACT),
  };
}

export function isTransferCounterpartyOnlyBalanceChange(
  before: TransactionEditImpactSnapshot | null | undefined,
  after: TransactionEditImpactSnapshot | null | undefined,
) {
  if (!before || !after || before.type !== "transfer" || after.type !== "transfer") return false;
  if (String(before.toAccountId ?? "").trim() === String(after.toAccountId ?? "").trim()) return false;
  const beforeAmount = Number(before.amount);
  const afterAmount = Number(after.amount);
  if (
    Number.isFinite(beforeAmount)
    && Number.isFinite(afterAmount)
    && Math.abs(Math.abs(beforeAmount) - Math.abs(afterAmount)) >= 0.005
  ) return false;
  return !classifyTransactionEditImpact(before, {
    ...after,
    amount: before.amount,
    toAccountId: before.toAccountId,
  }).balance;
}

/**
 * 只换了本行的记账账户（对方账户、金额、日期、类型都没动）。
 *
 * 适用于所有收支类记录（支出 / 收入 / 代付 / 转账的转出侧）：行还在原地，
 * 只有「账户」那一列换了值，新旧两个账户的余额各变一次。配合明细页的
 * 「这一行仍在当前视图里」判定，就能只补一行而不重拉整份明细。
 */
export function isPostingAccountOnlyBalanceChange(
  before: TransactionEditImpactSnapshot | null | undefined,
  after: TransactionEditImpactSnapshot | null | undefined,
) {
  if (!before || !after || before.type !== after.type) return false;
  if (String(before.accountId ?? "").trim() === String(after.accountId ?? "").trim()) return false;
  if (String(before.toAccountId ?? "").trim() !== String(after.toAccountId ?? "").trim()) return false;
  const beforeAmount = Number(before.amount);
  const afterAmount = Number(after.amount);
  if (
    Number.isFinite(beforeAmount)
    && Number.isFinite(afterAmount)
    && Math.abs(Math.abs(beforeAmount) - Math.abs(afterAmount)) >= 0.005
  ) return false;
  return !classifyTransactionEditImpact(before, {
    ...after,
    amount: before.amount,
    accountId: before.accountId,
  }).balance;
}

/** 转账只换了转出账户 —— `isPostingAccountOnlyBalanceChange` 的转账特例。 */
export function isTransferSourceOnlyBalanceChange(
  before: TransactionEditImpactSnapshot | null | undefined,
  after: TransactionEditImpactSnapshot | null | undefined,
) {
  return before?.type === "transfer"
    && after?.type === "transfer"
    && isPostingAccountOnlyBalanceChange(before, after);
}
