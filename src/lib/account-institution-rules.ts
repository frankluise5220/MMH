import {
  EWALLET_INSTITUTION_TYPE_VALUES,
  isInstitutionTypeOf,
  LOAN_ACCOUNT_INSTITUTION_TYPE_VALUES,
  LOAN_DIALOG_INSTITUTION_TYPE_VALUES,
} from "@/lib/account-kinds";

export const STOCK_ACCOUNT_INSTITUTION_ERROR = "Stock accounts must use a brokerage institution";
export const ACCOUNT_INSTITUTION_REQUIRED_ERROR = "This account type requires an institution";
export const ACCOUNT_INSTITUTION_TYPE_ERROR = "Institution type does not match the account type";

export function isStockInvestmentAccount(kind: string | null | undefined, investProductType: string | null | undefined) {
  return kind === "investment" && investProductType === "stock";
}

export function isStockAccountInstitutionType(type: string | null | undefined) {
  return type === "brokerage";
}

// Consumer loans use financial institutions; counterparty-backed settlement accounts
// 贷款机构类型子集统一引用 account-kinds（bank/公积金中心/往来款），不要在这里手抄。
export function isConsumerLoanInstitutionType(type: string | null | undefined) {
  return isInstitutionTypeOf(type, LOAN_DIALOG_INSTITUTION_TYPE_VALUES);
}

export function allowedInstitutionTypesForAccount(
  kind: string | null | undefined,
  investProductType: string | null | undefined,
  options?: { includeLegacyLiabilityInstitution?: boolean },
) {
  const accountKind = kind ?? "";
  const productType = investProductType ?? "";
  if (accountKind === "fixed_asset" || productType === "property") return [];
  if (accountKind === "bank_credit") return ["bank", "payment"];
  if (accountKind === "bank_debit" || accountKind === "deposit") return ["bank"];
  // 电子钱包 2026-11-15 起放开机构类型（银行/基金公司/证券/保险等），见 EWALLET_INSTITUTION_TYPE_VALUES。
  if (accountKind === "ewallet") return [...EWALLET_INSTITUTION_TYPE_VALUES];
  if (accountKind === "insurance") return ["insurance"];
  if (accountKind === "loan") {
    const base = LOAN_ACCOUNT_INSTITUTION_TYPE_VALUES;
    return options?.includeLegacyLiabilityInstitution ? [...base, "lender"] : [...base];
  }
  if (accountKind === "settlement") {
    return options?.includeLegacyLiabilityInstitution ? ["person", "organization"] : [];
  }
  if (accountKind === "investment") {
    if (productType === "stock") return ["brokerage"];
    // 场内基金只能通过券商席位买卖（ETF/LOF/封闭式/REITs 都是场内竞价交易）。
    if (productType === "exchange_fund") return ["brokerage"];
    if (productType === "fund" || productType === "money") return ["bank", "brokerage", "fund_company", "payment"];
    // 投顾组合挂在基金公司/代销平台（蚂蚁、天天、盈米等），机构口径与基金一致。
    if (productType === "advisor") return ["bank", "brokerage", "fund_company", "payment"];
    if (productType === "wealth" || productType === "deposit") return ["bank"];
    if (productType === "bond") return ["bank", "brokerage", "other"];
    if (productType === "metal") return ["bank", "brokerage", "other"];
    return ["other"];
  }
  if (accountKind === "cash") return [];
  return ["bank", "payment", "other"];
}

export function accountRequiresInstitution(kind: string | null | undefined, investProductType: string | null | undefined) {
  const accountKind = kind ?? "";
  const productType = investProductType ?? "";
  if (accountKind === "fixed_asset" || productType === "property") return false;
  return accountKind === "bank_credit" ||
    accountKind === "bank_debit" ||
    accountKind === "ewallet" ||
    accountKind === "deposit" ||
    accountKind === "investment" ||
    accountKind === "insurance";
}

export function accountInstitutionTypeIsAllowed(
  kind: string | null | undefined,
  investProductType: string | null | undefined,
  institutionType: string | null | undefined,
  options?: { includeLegacyLiabilityInstitution?: boolean },
) {
  if (!institutionType) return false;
  return allowedInstitutionTypesForAccount(kind, investProductType, options).includes(institutionType);
}
