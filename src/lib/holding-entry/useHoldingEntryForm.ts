"use client";

/**
 * 持仓型记账表单的共享状态机：日期 / 动作页签 / 金额 / 份额 / 资金账户 /
 * 持仓（存单）选择 / 赎回份额守卫 / 编辑回填 / 打开与重置。
 *
 * 中性层只描述「持仓型记账」的通用行为；品种差异（账户品种、事件名、
 * 持仓来源、领域字段复位）通过选项注入，此处不出现具体品种词汇。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { SmartSelectOption } from "@/components/SmartSelect";
import { useAccountSSFilter } from "@/components/accountSSFilter";
import { restrictAccountsByType } from "@/lib/client/account-dropdown-filter";
import { useAccountUsage } from "@/lib/client/recentAccounts";
import { isEntryConversionRequest } from "@/lib/client/entry-conversion";
import { useI18n } from "@/lib/i18n";
import { formatAmountDraft } from "@/lib/format";
import { parseNumber } from "@/lib/investment-config";
import { isCashAccountAllowedForInvestAccount } from "@/lib/cash-invest-account-rules";
import {
  heldBeforeDate,
  holdingAmountAt,
  holdingUnitsAt,
  inferRedeemPrincipalAmount,
  isDividendArrivalAccount,
  isRedeemArrivalAccount,
  parseSignedNumber,
} from "./primitives";
import { todayDateLocalYmd } from "@/lib/date-utils";
import { eligibleWealthLots, hasWealthRedeemRestriction } from "@/lib/wealth-liquidity";
import type {
  HoldingEntryAccountOption,
  HoldingEntryEditDetail,
  HoldingEntryEntry,
  HoldingEntryHoldingOption,
  HoldingEntryNestedFieldData,
  HoldingEntryRedeemSource,
  HoldingEntrySubtype,
} from "./types";

type UseHoldingEntryFormOptions = {
  mode?: "create" | "edit";
  entry?: HoldingEntryEntry;
  defaultAccountId: string;
  openSignal?: number;
  listenForEditEvents?: boolean;
  /** 嵌入统一「期初建账」窗口：挂载即以「期初建账」口径打开（无资金账户、单边分录）。 */
  embeddedOpening?: boolean;
  cashAccounts?: HoldingEntryAccountOption[];
  investmentAccounts?: HoldingEntryAccountOption[];
  cashAccountSSOptions?: SmartSelectOption[];
  investmentAccountSSOptions?: SmartSelectOption[];
  nestedFieldData?: HoldingEntryNestedFieldData;
  /** 已按品种构建好的持仓 / 存单选项。 */
  typedHoldingOptions: HoldingEntryHoldingOption[];
  /** 投资账户品种值：用于过滤账户下拉（investProductType === productKind）。 */
  productKind: string;
  /** 事件命名空间：`mmh:<eventNamespace>:edit` / `mmh:<eventNamespace>:create`。 */
  eventNamespace: string;
  /**
   * 打开事件名覆盖：投顾组合等「独立窗口但复用同一表单」的场景用它拆开监听，
   * 避免和理财窗口互相抢事件。缺省回退 `mmh:<eventNamespace>:create|edit`。
   * 保存成功事件仍按 eventNamespace 派发（mmh:wealth:edit:success），刷新链路不变。
   */
  createEventName?: string;
  editEventName?: string;
  /** create 事件里「默认投资账户」字段名。 */
  defaultAccountKey: string;
  /**
   * 赎回回款目的地放开（投顾组合用，2026-11-03）：不限定「借记卡或同机构电子钱包」，
   * 任意资金账户都可作为回款账户（理财仍保持原口径）。
   */
  redeemArrivalAnyCash?: boolean;
  /** 买入已有份额型产品时是否必须有份额（默认 true；无份额品种传 false）。 */
  requiresUnitsOnBuy?: boolean;
  /** 产品 id → 名称，用于判断「买入同产品已有份额」。 */
  resolveProductName?: (productId: string) => string | undefined;
  /** 重置草稿时追加的品种动作（条款字段复位等）。 */
  onDomainReset?: () => void;
  /** 交易日期变化时追加的品种动作（条款触碰标记复位等）。 */
  onTradeDateChange?: () => void;
  /** 编辑回填时的持仓匹配（品种可覆盖，如存单 id 优先）。 */
  matchHolding?: (params: {
    detail: HoldingEntryEditDetail;
    nextAccountId: string;
    holdings: HoldingEntryHoldingOption[];
  }) => HoldingEntryHoldingOption | undefined;
  /** 回填「赎回前持仓」的额外 id（如存单 id）。 */
  resolveRestoredSourceId?: (params: { detail: HoldingEntryEditDetail }) => string | null;
  /** 编辑事件明细归一（如把品种自己的「来源单」字段映射成 sourceLotId）。 */
  mapEditDetail?: (detail: HoldingEntryEditDetail) => HoldingEntryEditDetail;
  /**
   * 编辑事件里 editEntryId 的取法：
   * `cashOnly` 只认 cashEntryId（默认）；`detail` 再用明细 entryId 兜底，避免编辑退化成新增。
   */
  editEventEntryIdMode?: "cashOnly" | "detail";
};

export function useHoldingEntryForm(options: UseHoldingEntryFormOptions) {
  const {
    mode = "create",
    entry,
    defaultAccountId,
    openSignal,
    listenForEditEvents,
    embeddedOpening = false,
    cashAccounts = [],
    investmentAccounts = [],
    cashAccountSSOptions,
    investmentAccountSSOptions,
    nestedFieldData,
    typedHoldingOptions,
    productKind,
    eventNamespace,
    createEventName: createEventNameOverride,
    editEventName: editEventNameOverride,
    defaultAccountKey,
    requiresUnitsOnBuy = true,
    redeemArrivalAnyCash = false,
  } = options;

  const today = todayDateLocalYmd();
  const { t } = useI18n();

  const initIsDividend = mode === "edit" && entry?.fundSubtype === "dividend_cash";
  const initIsDividendReinvest = mode === "edit" && entry?.fundSubtype === "dividend_reinvest";
  const initIsWriteOff = mode === "edit" && entry?.fundSubtype === "write_off";
  const initIsRedeem = mode === "edit" && entry
    ? entry.fundSubtype
      ? entry.fundSubtype === "redeem" || entry.fundSubtype === "switch_out"
      : entry.amount > 0
    : false;
  const initAmount = mode === "edit" && entry ? formatAmountDraft(inferRedeemPrincipalAmount(entry)) : "";
  const initDate = mode === "edit" && entry?.date ? entry.date.slice(0, 10) : today;
  const initArrivalDate = mode === "edit" && entry?.fundArrivalDate ? entry.fundArrivalDate.slice(0, 10) : initDate;
  const initName = mode === "edit" && entry?.fundName ? entry.fundName : "";
  const initMemo = mode === "edit" && entry?.note ? entry.note : "";
  const initUnits = mode === "edit" && entry?.fundUnits != null ? String(Math.abs(entry.fundUnits)) : "";
  const initNav = mode === "edit" && entry?.fundNav != null ? String(Math.abs(entry.fundNav)) : "";
  const initOutgoing = initIsRedeem || initIsDividend || initIsDividendReinvest || initIsWriteOff;
  const initCashAccountId = mode === "edit" && entry
    ? (initIsWriteOff ? "" : initOutgoing ? (entry.toAccountId ?? "") : (entry.accountId ?? ""))
    : "";
  const initToAccountId = mode === "edit" && entry
    ? (initOutgoing ? (entry.accountId ?? defaultAccountId) : (entry.toAccountId ?? defaultAccountId))
    : defaultAccountId;
  const [open, setOpen] = useState(false);
  const [subtype, setSubtype] = useState<HoldingEntrySubtype>(
    initIsDividend ? "dividend_cash"
      : initIsDividendReinvest ? "dividend_reinvest"
        : initIsWriteOff ? "write_off" : initIsRedeem ? "redeem" : "buy",
  );
  /** 期初建账：无资金来源、不生成现金分录（source 记 opening）。 */
  const [openingMode, setOpeningMode] = useState(false);
  const [date, setDate] = useState(initDate);
  const [holdingFilterDate, setHoldingFilterDate] = useState(initDate);
  const [arrivalDate, setArrivalDate] = useState(initArrivalDate);
  const arrivalDateTouchedRef = useRef(mode === "edit");
  const [amount, setAmount] = useState(initAmount);
  // 后台写库期间用户可能已经填下一笔：失败回调靠这个 ref 判断表单是否还停在刚清空的下一笔。
  const amountValueRef = useRef(amount);
  amountValueRef.current = amount;
  const [units, setUnits] = useState(initUnits);
  const [nav, setNav] = useState(initNav);
  const [productId, setProductId] = useState(mode === "edit" && entry?.wealthProductId ? entry.wealthProductId : "");
  const [fundName, setFundName] = useState(initName);
  const [annualRate, setAnnualRate] = useState("");
  const [termDays, setTermDays] = useState("");
  const [interestAmount, setInterestAmount] = useState(
    mode === "edit" && initIsRedeem && entry?.depositInterest != null ? formatAmountDraft(entry.depositInterest) : "",
  );
  const [arrivalAmount, setArrivalAmount] = useState(
    mode === "edit" && entry && entry.amount > 0 ? formatAmountDraft(Math.abs(entry.amount)) : "",
  );
  const [interestEdited, setInterestEdited] = useState(false);
  const [arrivalEdited, setArrivalEdited] = useState(false);
  const [cashAccountId, setCashAccountId] = useState(initCashAccountId);
  const [toAccountId, setToAccountId] = useState(initToAccountId);
  const [selectedHoldingId, setSelectedHoldingId] = useState("");
  const [editingRedeemSource, setEditingRedeemSource] = useState<HoldingEntryRedeemSource | null>(null);
  const [memo, setMemo] = useState(initMemo);
  const [pendingAttachmentFiles, setPendingAttachmentFiles] = useState<File[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [requestId, setRequestId] = useState<string | null>(null);
  /** 本次新建来自「转换交易」：保存后要删原记录，因此不提供「保存并再记一笔」。 */
  const [conversionEntry, setConversionEntry] = useState(false);
  const [editEntryId, setEditEntryId] = useState<string | null>(null);
  const [editBusinessTransactionId, setEditBusinessTransactionId] = useState<string | null>(null);
  const unitsEditedRef = useRef(mode === "edit");
  const autoFilledUnitsForRef = useRef<string | null>(null);
  /**
   * 金额被用户填过（或切页签时保留下来）就不能被「选中持仓自动带出剩余本金」覆盖。
   * 换持仓会把它复位，让新持仓的本金照旧带出来。
   */
  const amountEditedRef = useRef(mode === "edit");
  /** 最近一次做过「账户跟随持仓」反向同步的持仓 id；用于区分「持仓变了」与「用户改了账户」。 */
  const holdingSyncedIdRef = useRef<string | null>(null);

  const [cashAccountList, setCashAccountList] = useState(cashAccounts);
  const [investmentAccountList, setInvestmentAccountList] = useState(investmentAccounts);
  const [localCashSSOpts, setLocalCashSSOpts] = useState(cashAccountSSOptions);
  const [localInvestSSOpts, setLocalInvestSSOpts] = useState(investmentAccountSSOptions);
  const [nestedEntityType, setNestedEntityType] = useState<string | null>(null);
  const [localNestedFieldData, setLocalNestedFieldData] = useState<HoldingEntryNestedFieldData | undefined>(nestedFieldData);

  /** 领域回调走 ref，避免调用方内联函数导致依赖抖动。 */
  const domainResetRef = useRef(options.onDomainReset);
  domainResetRef.current = options.onDomainReset;
  const tradeDateChangeRef = useRef(options.onTradeDateChange);
  tradeDateChangeRef.current = options.onTradeDateChange;
  const matchHoldingRef = useRef(options.matchHolding);
  matchHoldingRef.current = options.matchHolding;
  const restoredSourceIdRef = useRef(options.resolveRestoredSourceId);
  restoredSourceIdRef.current = options.resolveRestoredSourceId;
  const resolveProductNameRef = useRef(options.resolveProductName);
  resolveProductNameRef.current = options.resolveProductName;
  const mapEditDetailRef = useRef(options.mapEditDetail);
  mapEditDetailRef.current = options.mapEditDetail;

  useEffect(() => {
    if (nestedFieldData) setLocalNestedFieldData(nestedFieldData);
  }, [nestedFieldData]);
  // 「不限账户种类」开关：打开后账户下拉解除种类/机构过滤（SS 下拉的锁形开关控制）。
  const [unrestrictedAccounts, setUnrestrictedAccounts] = useState(false);

  // 资金来源 SS：解锁时放开为「所有资金类」（借记卡/资金账户/电子钱包，跨组跨机构）。
  // 注意设置里「按类型筛选」关闭时会把投资账户也漏进资金候选，这里始终按资金类收口。
  const CASH_FAMILY_KINDS = new Set(["bank_debit", "cash", "ewallet"]);
  const baseCashSSOpts = useMemo(() => {
    if (!unrestrictedAccounts) return localCashSSOpts;
    const items = (localCashSSOpts ?? []).filter((option) => option.isHeader || CASH_FAMILY_KINDS.has(String(option.kind ?? "")));
    const usedParents = new Set(items.map((option) => option.parentId).filter(Boolean));
    return items.filter((option) => !option.isHeader || usedParents.has(option.id));
  }, [localCashSSOpts, unrestrictedAccounts]);
  const { ownerFilterLabel: cfLabel, cycleOwnerFilter: cfCycle, filteredOptions: cashFiltered } = useAccountSSFilter(baseCashSSOpts);
  const isRedeem = subtype === "redeem";
  const isDividend = subtype === "dividend_cash";
  const isDividendReinvest = subtype === "dividend_reinvest";
  const isWriteOff = subtype === "write_off";
  const isHoldingAction = isRedeem || isDividend || isDividendReinvest || isWriteOff;

  const selectedCashAccount = useMemo(
    () => cashAccountList.find((account) => account.id === cashAccountId) ?? null,
    [cashAccountId, cashAccountList],
  );

  const accountList = useMemo(
    () =>
      // 「不限账户种类」开关（2026-11-03）：打开后账户下拉不再按账户家族过滤，
      // 服务端规则（investProductType 匹配、机构口径）仍然兜底。
      unrestrictedAccounts
        ? investmentAccountList
        : restrictAccountsByType(investmentAccountList, (account) => account.investProductType === productKind),
    [investmentAccountList, productKind, unrestrictedAccounts],
  );
  const accountIds = useMemo(() => new Set(accountList.map((account) => account.id)), [accountList]);
  const isInvestAccountAllowed = useCallback(
    (cashAccount: HoldingEntryAccountOption, account: HoldingEntryAccountOption) =>
      isCashAccountAllowedForInvestAccount({
        cashGroupId: cashAccount.groupId ?? "",
        cashInstitutionId: cashAccount.institutionId,
        investGroupId: account.groupId ?? "",
        investInstitutionId: account.institutionId,
        investInstitutionType: account.institutionType,
      }),
    [],
  );

  const selectableAccountList = useMemo(() => {
    // 期初建账没有资金来源账户，不能再按「资金来源的机构/组」过滤投资账户。
    if (isHoldingAction || unrestrictedAccounts || openingMode) return accountList;
    if (!selectedCashAccount?.groupId) return [];
    return accountList.filter((account) => isInvestAccountAllowed(selectedCashAccount, account));
  }, [isHoldingAction, openingMode, selectedCashAccount, accountList, isInvestAccountAllowed, unrestrictedAccounts]);
  const selectableAccountIds = useMemo(
    () => new Set(selectableAccountList.map((account) => account.id)),
    [selectableAccountList],
  );
  const localAccountSSOpts = useMemo(
    () => (localInvestSSOpts ?? []).filter((option) => option.isHeader || selectableAccountIds.has(option.id)),
    [localInvestSSOpts, selectableAccountIds],
  );
  const { ownerFilterLabel, cycleOwnerFilter, filteredOptions: accountFiltered } = useAccountSSFilter(localAccountSSOpts);
  const cashAccountOptions = useMemo<SmartSelectOption[]>(
    () => cashAccountList.map((account) => ({ ...account, kind: account.kind ?? null })),
    [cashAccountList],
  );
  const accountOptions = useMemo<SmartSelectOption[]>(
    () => selectableAccountList.map((account) => ({ ...account, kind: account.kind ?? null })),
    [selectableAccountList],
  );
  const cashSelectOptions = cashFiltered ?? cashAccountOptions;
  const selectOptions = accountFiltered ?? accountOptions;
  const selectedInvestAccount = useMemo(
    () => accountList.find((account) => account.id === toAccountId) ?? null,
    [toAccountId, accountList],
  );
  const productInstitutionId = selectedInvestAccount?.institutionId ?? selectedCashAccount?.institutionId ?? null;
  const selectedInvestInstitutionId = selectedInvestAccount?.institutionId ?? null;
  const redeemCashOptions = useMemo(
    () =>
      cashAccountList.filter((account) =>
        isRedeem
          ? redeemArrivalAnyCash || unrestrictedAccounts || isRedeemArrivalAccount(account, selectedInvestInstitutionId)
          : unrestrictedAccounts || isDividendArrivalAccount(account, selectedInvestInstitutionId),
      ),
    [cashAccountList, isRedeem, redeemArrivalAnyCash, selectedInvestInstitutionId, unrestrictedAccounts],
  );

  const resolveAccountForCashAccount = useCallback((cashId: string, explicitAccountId?: string | null) => {
    const cashAccount = cashAccountList.find((account) => account.id === cashId);
    if (!cashAccount?.groupId) return "";
    // 开关打开时不再按机构匹配过滤（explicit 直通），服务端仍会校验。
    const allowedAccounts = unrestrictedAccounts
      ? accountList
      : accountList.filter((account) => isInvestAccountAllowed(cashAccount, account));
    if (explicitAccountId && allowedAccounts.some((account) => account.id === explicitAccountId)) return explicitAccountId;
    const sameInstitution = allowedAccounts.find((account) => account.institutionId === cashAccount.institutionId);
    if (sameInstitution) return sameInstitution.id;
    if (allowedAccounts.some((account) => account.id === defaultAccountId)) return defaultAccountId;
    return "";
  }, [cashAccountList, defaultAccountId, accountList, isInvestAccountAllowed, unrestrictedAccounts]);

  useEffect(() => { setCashAccountList(cashAccounts); }, [cashAccounts]);
  useEffect(() => { setInvestmentAccountList(investmentAccounts); }, [investmentAccounts]);
  useEffect(() => { setLocalCashSSOpts(cashAccountSSOptions); }, [cashAccountSSOptions]);
  useEffect(() => { setLocalInvestSSOpts(investmentAccountSSOptions); }, [investmentAccountSSOptions]);
  const accountUsage = useAccountUsage();
  const shouldListenForEditEvents = listenForEditEvents ?? (mode === "edit" && !entry);
  const effectiveHoldingOptions = useMemo(() => {
    if (!editingRedeemSource || !isRedeem) return typedHoldingOptions;
    const restored: HoldingEntryHoldingOption = {
      id: editingRedeemSource.id,
      label: editingRedeemSource.label,
      subLabel: [
        editingRedeemSource.wealthAccountLabel,
        t("wealthForm.editBeforePrincipal", { amount: editingRedeemSource.restoredRemainingAmount.toFixed(2) }),
        editingRedeemSource.annualRate != null ? t("wealthForm.annualRateShort", { rate: editingRedeemSource.annualRate }) : "",
        editingRedeemSource.termDays ? t("wealthForm.daysSuffix", { days: editingRedeemSource.termDays }) : "",
      ].filter(Boolean).join(" · "),
      fundName: editingRedeemSource.fundName,
      wealthProductId: editingRedeemSource.wealthProductId ?? null,
      wealthAccountId: editingRedeemSource.wealthAccountId,
      wealthAccountLabel: editingRedeemSource.wealthAccountLabel ?? null,
      remainingAmount: editingRedeemSource.restoredRemainingAmount,
      remainingUnits: editingRedeemSource.restoredRemainingUnits,
      hasUnits: editingRedeemSource.hasUnits,
      annualRate: editingRedeemSource.annualRate ?? null,
      termDays: editingRedeemSource.termDays ?? null,
      movements: [
        ...(editingRedeemSource.movements ?? []),
        { date: holdingFilterDate, delta: editingRedeemSource.restoredPrincipalAmount },
      ],
      unitMovements: [
        ...(editingRedeemSource.unitMovements ?? []),
        ...(editingRedeemSource.restoredUnits != null
          ? [{ date: holdingFilterDate, delta: editingRedeemSource.restoredUnits }]
          : []),
      ],
    };
    if (typedHoldingOptions.some((holding) => holding.id === editingRedeemSource.id)) {
      return typedHoldingOptions.map((holding) =>
        holding.id === editingRedeemSource.id ? { ...holding, ...restored } : holding,
      );
    }
    return [restored, ...typedHoldingOptions];
  }, [editingRedeemSource, holdingFilterDate, isRedeem, typedHoldingOptions, t]);

  const filteredHoldingOptions = useMemo(
    () =>
      effectiveHoldingOptions.filter((holding) => {
        if (toAccountId && holding.wealthAccountId !== toAccountId) return false;
        if (!isHoldingAction) return true;
        // 分红（现金分红/收息）：登记日之后清仓的产品仍会分红，申请日余额已是 0，
        // 改用「申请日或之前曾持有过」放行；赎回/核销仍必须当日有余额，避免赎回已清仓的 0 余额产品。
        if (isDividend || isDividendReinvest) return heldBeforeDate(holding, holdingFilterDate);
        if (holding.hasUnits) return holdingUnitsAt(holding, holdingFilterDate) > 0.000001;
        return holdingAmountAt(holding, holdingFilterDate) > 0.0001;
      }),
    [effectiveHoldingOptions, holdingFilterDate, isDividend, isDividendReinvest, isHoldingAction, toAccountId],
  );
  const holdingSelectOptions: SmartSelectOption[] = useMemo(
    () =>
      filteredHoldingOptions.map((holding) => ({
        id: holding.id,
        label: holding.label,
        subLabel: [
          holding.wealthAccountLabel,
          holding.hasUnits
            ? t("wealthForm.dayUnits", { units: holdingUnitsAt(holding, holdingFilterDate).toFixed(6) })
            : t("wealthForm.dayPrincipal", { amount: holdingAmountAt(holding, holdingFilterDate).toFixed(2) }),
          holding.annualRate != null ? t("wealthForm.annualRateShort", { rate: holding.annualRate }) : "",
          holding.termDays ? t("wealthForm.daysSuffix", { days: holding.termDays }) : "",
        ].filter(Boolean).join(" · "),
      })),
    [filteredHoldingOptions, holdingFilterDate, t],
  );
  const selectedHolding = useMemo(
    () => effectiveHoldingOptions.find((holding) => holding.id === selectedHoldingId) ?? null,
    [effectiveHoldingOptions, selectedHoldingId],
  );
  const selectedHoldingAmountAtDate = useMemo(
    () => (selectedHolding ? holdingAmountAt(selectedHolding, holdingFilterDate) : 0),
    [holdingFilterDate, selectedHolding],
  );
  const selectedHoldingUnitsAtDate = useMemo(
    () => (selectedHolding ? holdingUnitsAt(selectedHolding, holdingFilterDate) : 0),
    [holdingFilterDate, selectedHolding],
  );
  // 产品赎回规则（最短持有期/定期开放/封闭式）：按先进先出批次算截至申请日已解锁的份额/本金。
  // 没配置限制的产品（open/cash）或历史持仓没有批次时返回 null，沿用「全部剩余可赎」。
  const selectedHoldingEligibility = useMemo(() => {
    if (!selectedHolding) return null;
    if (!hasWealthRedeemRestriction(selectedHolding)) return null;
    const lots = selectedHolding.lots ?? [];
    if (lots.length === 0) return null;
    return eligibleWealthLots(
      {
        liquidityType: selectedHolding.liquidityType,
        holdDays: selectedHolding.holdDays,
        openDayOfMonth: selectedHolding.openDayOfMonth,
        openEveryMonths: selectedHolding.openEveryMonths,
        maturityDate: selectedHolding.maturityDate,
      },
      lots,
      holdingFilterDate || todayDateLocalYmd(),
    );
  }, [holdingFilterDate, selectedHolding]);
  const selectedHoldingRestricted = useMemo(
    () => (selectedHolding ? hasWealthRedeemRestriction(selectedHolding) : false),
    [selectedHolding],
  );
  const selectedBuyProductRequiresUnits = useMemo(() => {
    if (!requiresUnitsOnBuy || isHoldingAction || !toAccountId) return false;
    const productName = resolveProductNameRef.current?.(productId) ?? fundName.trim();
    return typedHoldingOptions.some((holding) => {
      if (!holding.hasUnits || holding.wealthAccountId !== toAccountId) return false;
      if (productId && holding.wealthProductId === productId) return true;
      return !!productName && holding.fundName === productName;
    });
  }, [fundName, isHoldingAction, productId, requiresUnitsOnBuy, toAccountId, typedHoldingOptions]);
  const amountNumber = parseNumber(amount);
  const unitsNumber = parseNumber(units);
  const navNumber = parseNumber(nav);
  const interestNumber = parseSignedNumber(interestAmount);
  const redeemPrincipalNumber = isRedeem && unitsNumber > 0 && navNumber > 0
    ? Number((unitsNumber * navNumber).toFixed(2))
    : amountNumber;
  const arrivalPreview = useMemo(() => {
    if (!isRedeem || redeemPrincipalNumber <= 0) return amountNumber;
    return Number(Math.max(0, redeemPrincipalNumber + interestNumber).toFixed(2));
  }, [amountNumber, interestNumber, isRedeem, redeemPrincipalNumber]);

  function changeRedeemPrincipal(value: string) {
    amountEditedRef.current = true;
    setAmount(value);
    if (isRedeem) setArrivalEdited(false);
  }
  function changeRedeemUnits(value: string) {
    unitsEditedRef.current = true;
    setUnits(value);
    if (isRedeem) setArrivalEdited(false);
  }
  function changeRedeemNav(value: string) {
    setNav(value);
    if (isRedeem) setArrivalEdited(false);
  }
  function changeRedeemInterest(value: string) {
    setInterestEdited(true);
    setInterestAmount(value);
    if (isRedeem) setArrivalEdited(false);
  }

  function changeTradeDate(nextDate: string) {
    setDate(nextDate);
    tradeDateChangeRef.current?.();
    if (isHoldingAction) {
      setHoldingFilterDate(nextDate);
      autoFilledUnitsForRef.current = null;
    }
    if (mode === "create" && isHoldingAction && !arrivalDateTouchedRef.current) {
      setArrivalDate(nextDate);
    }
  }
  function changeArrivalDate(nextDate: string) {
    arrivalDateTouchedRef.current = true;
    setArrivalDate(nextDate);
  }

  function reset() {
    setSubtype("buy");
    setDate(today);
    setHoldingFilterDate(today);
    setArrivalDate(today);
    arrivalDateTouchedRef.current = false;
    setAmount("");
    setUnits("");
    setNav("");
    unitsEditedRef.current = false;
    amountEditedRef.current = false;
    autoFilledUnitsForRef.current = null;
    setProductId("");
    setFundName("");
    setAnnualRate("");
    setTermDays("");
    setInterestAmount("");
    setArrivalAmount("");
    setInterestEdited(false);
    setArrivalEdited(false);
    setCashAccountId("");
    setToAccountId("");
    setSelectedHoldingId("");
    setEditingRedeemSource(null);
    setMemo("");
    setPendingAttachmentFiles([]);
    setRequestId(null);
    setConversionEntry(false);
    setEditEntryId(null);
    setEditBusinessTransactionId(null);
    domainResetRef.current?.();
  }

  /**
   * 保存并再记一笔：日期、产品、账户、利率、期限、所选持有项都留在原处；
   * 金额与由金额派生的份额/净值/利息/到账，以及备注清空 —— 必须让用户看到表单确实变了。
   * 只清理「这一笔」的会话态：已上传附件、requestId 与编辑态标识。
   */
  function resetAfterKeepAdding() {
    setAmount("");
    setUnits("");
    setNav("");
    unitsEditedRef.current = false;
    amountEditedRef.current = false;
    autoFilledUnitsForRef.current = null;
    setInterestAmount("");
    setArrivalAmount("");
    setInterestEdited(false);
    setArrivalEdited(false);
    setMemo("");
    setPendingAttachmentFiles([]);
    setRequestId(null);
    setConversionEntry(false);
    setEditEntryId(null);
    setEditBusinessTransactionId(null);
  }

  /** 在 resetAfterKeepAdding 清空表单之前抓一份「这一笔」的草稿，后台保存失败时填回。 */
  function captureKeepAddingDraft() {
    return {
      amount,
      units,
      nav,
      interestAmount,
      arrivalAmount,
      interestEdited,
      arrivalEdited,
      memo,
      pendingAttachmentFiles: [...pendingAttachmentFiles],
      requestId,
      conversionEntry,
      editEntryId,
      editBusinessTransactionId,
      unitsEdited: unitsEditedRef.current,
      amountEdited: amountEditedRef.current,
      autoFilledUnitsFor: autoFilledUnitsForRef.current,
    };
  }

  /** 后台保存失败且用户还没开始填下一笔时，把上一笔草稿填回表单。 */
  function restoreKeepAddingDraft(snapshot: ReturnType<typeof captureKeepAddingDraft>) {
    setAmount(snapshot.amount);
    setUnits(snapshot.units);
    setNav(snapshot.nav);
    setInterestAmount(snapshot.interestAmount);
    setArrivalAmount(snapshot.arrivalAmount);
    setInterestEdited(snapshot.interestEdited);
    setArrivalEdited(snapshot.arrivalEdited);
    setMemo(snapshot.memo);
    setPendingAttachmentFiles(snapshot.pendingAttachmentFiles);
    setRequestId(snapshot.requestId);
    setConversionEntry(snapshot.conversionEntry);
    setEditEntryId(snapshot.editEntryId);
    setEditBusinessTransactionId(snapshot.editBusinessTransactionId);
    unitsEditedRef.current = snapshot.unitsEdited;
    amountEditedRef.current = snapshot.amountEdited;
    autoFilledUnitsForRef.current = snapshot.autoFilledUnitsFor;
  }

  /**
   * 动作页签切换：**只换页签口径，不清用户已经填好的数字**（2026-11-18 用户裁定：
   * 理财窗四个页签切换时金额/份额/净值被清空，等于逼用户重新输入一遍）。
   *
   * 仍然要重置的只有「选择」：买入是在建新持仓，不能沿用上一页签选中的那只；
   * 各页签的自动回填口径不同，所以把「上次自动回填的份额」清掉，让新页签重算一次
   * （用户手改过的份额仍由 unitsEditedRef 保护，不会被覆盖）。
   */
  function selectSubtypeTab(next: HoldingEntrySubtype) {
    setSubtype(next);
    autoFilledUnitsForRef.current = null;
    if (next === "buy") {
      // 买入不是对已有持仓的操作，选中的那只得清掉。
      setSelectedHoldingId("");
      return;
    }
    // 钱已经填好时要留住它：切到赎回页签后「选中持仓自动带出剩余本金」不能把它换掉。
    if (next === "redeem" && parseNumber(amount) > 0) amountEditedRef.current = true;
    if (!arrivalDateTouchedRef.current) setArrivalDate(date);
  }
  /** 把一条记录摊回草稿；事件路径与 openSignal 路径的既有差异通过 opts 表达。 */
  function applyDraft(
    source: HoldingEntryEntry,
    opts: { nextSubtype: HoldingEntrySubtype; eventPath: boolean; requestId?: string | null; keepZeroAmount: boolean },
  ) {
    const baseDate = source.date?.slice(0, 10) || today;
    setConversionEntry(false);
    if (opts.eventPath) {
      setRequestId(opts.requestId ?? null);
      setEditEntryId(
        options.editEventEntryIdMode === "detail"
          ? (source.cashEntryId ?? source.entryId ?? null)
          : (source.cashEntryId ?? null),
      );
    } else {
      setEditEntryId(source.cashEntryId ?? source.id ?? source.transactionId ?? null);
    }
    setEditBusinessTransactionId(source.businessTransactionId ?? null);
    setSubtype(opts.nextSubtype);
    domainResetRef.current?.();
    setDate(baseDate);
    setHoldingFilterDate(baseDate);
    setArrivalDate(source.fundArrivalDate?.slice(0, 10) || baseDate);
    arrivalDateTouchedRef.current = true;
    const principal = inferRedeemPrincipalAmount(source);
    setAmount(opts.keepZeroAmount ? formatAmountDraft(principal) : principal ? formatAmountDraft(principal) : "");
    setUnits(source.fundUnits != null ? String(Math.abs(source.fundUnits)) : "");
    setNav(source.fundNav != null ? String(Math.abs(source.fundNav)) : "");
    unitsEditedRef.current = opts.nextSubtype === "redeem";
    // 编辑态的金额来自这条记录本身，不能再被「选中持仓带出本金」改写。
    amountEditedRef.current = true;
    setProductId(source.wealthProductId ?? "");
    setFundName(source.fundName ?? "");
    setInterestAmount(opts.nextSubtype === "redeem" && source.depositInterest != null ? formatAmountDraft(source.depositInterest) : "");
    setArrivalAmount(opts.nextSubtype === "redeem" ? formatAmountDraft(Math.abs(source.fundArrivalAmount ?? source.amount ?? 0)) : "");
    setInterestEdited(false);
    setArrivalEdited(false);
    setMemo(source.note ?? "");
    const isOpeningEntry = source.source === "opening";
    setOpeningMode(isOpeningEntry);
    const outgoing = opts.nextSubtype === "redeem" || opts.nextSubtype === "dividend_cash" || opts.nextSubtype === "dividend_reinvest" || opts.nextSubtype === "write_off";
    setCashAccountId(
      opts.nextSubtype === "write_off" || opts.nextSubtype === "dividend_reinvest" || isOpeningEntry
        ? ""
        : outgoing ? (source.toAccountId ?? "") : (source.accountId ?? ""),
    );
    const nextAccountId = isOpeningEntry
      ? (source.accountId ?? defaultAccountId)
      : outgoing ? (source.accountId ?? defaultAccountId) : (source.toAccountId ?? defaultAccountId);
    setToAccountId(
      opts.eventPath
        ? (accountIds.has(nextAccountId) ? nextAccountId : (accountList[0]?.id ?? ""))
        : nextAccountId,
    );
    const detail: HoldingEntryEditDetail = {
      requestId: opts.requestId ?? "",
      entryId: source.entryId ?? source.id ?? "",
      cashEntryId: source.cashEntryId ?? null,
      businessTransactionId: source.businessTransactionId ?? null,
      type: source.fundProductType ?? "",
      date: source.date ?? today,
      amount: source.amount ?? 0,
      note: source.note ?? "",
      accountId: source.accountId ?? undefined,
      toAccountId: source.toAccountId ?? undefined,
      fundName: source.fundName ?? undefined,
      wealthProductId: source.wealthProductId ?? null,
      fundSubtype: source.fundSubtype ?? undefined,
      fundArrivalDate: source.fundArrivalDate ?? null,
      fundUnits: source.fundUnits ?? null,
      fundNav: source.fundNav ?? null,
      depositInterest: source.depositInterest ?? null,
      fundArrivalAmount: source.fundArrivalAmount ?? null,
      fundProductType: source.fundProductType ?? undefined,
      sourceLotId: source.sourceLotId ?? null,
      nextSubtype: opts.nextSubtype,
    };
    const matchedHolding = matchHoldingRef.current
      ? matchHoldingRef.current({ detail, nextAccountId, holdings: typedHoldingOptions })
      : typedHoldingOptions.find((holding) => {
        if (holding.wealthAccountId !== nextAccountId) return false;
        if (detail.wealthProductId && holding.wealthProductId === detail.wealthProductId) return true;
        return !!detail.fundName && holding.fundName === detail.fundName;
      });
    setSelectedHoldingId(matchedHolding?.id ?? "");
    if (opts.nextSubtype !== "redeem") {
      setEditingRedeemSource(null);
      return;
    }
    const restoredPrincipalAmount = inferRedeemPrincipalAmount(source);
    const restoredUnits = source.fundUnits != null ? Math.abs(source.fundUnits) : null;
    const restoredHoldingId = matchedHolding?.id
      ?? restoredSourceIdRef.current?.({ detail })
      ?? `${nextAccountId}\u001f${detail.wealthProductId ? `product:${detail.wealthProductId}` : `name:${detail.fundName ?? t("wealthForm.unnamedProduct")}`}`;
    const restoreBaseDate = source.date || today;
    setEditingRedeemSource({
      id: restoredHoldingId,
      label: matchedHolding?.label ?? detail.fundName ?? t("wealthForm.unnamedProduct"),
      fundName: detail.fundName ?? matchedHolding?.fundName ?? t("wealthForm.unnamedProduct"),
      wealthProductId: detail.wealthProductId ?? matchedHolding?.wealthProductId ?? null,
      wealthAccountId: nextAccountId,
      wealthAccountLabel:
        matchedHolding?.wealthAccountLabel
        ?? accountList.find((account) => account.id === nextAccountId)?.label
        ?? t("wealthForm.accountLabel"),
      restoredPrincipalAmount: Number(restoredPrincipalAmount.toFixed(2)),
      restoredRemainingAmount: Number(
        ((matchedHolding ? holdingAmountAt(matchedHolding, restoreBaseDate) : 0) + restoredPrincipalAmount).toFixed(2),
      ),
      restoredUnits,
      restoredRemainingUnits: restoredUnits == null
        ? matchedHolding?.remainingUnits ?? null
        : Number(((matchedHolding ? holdingUnitsAt(matchedHolding, restoreBaseDate) : 0) + restoredUnits).toFixed(6)),
      hasUnits: matchedHolding?.hasUnits || restoredUnits != null,
      annualRate: matchedHolding?.annualRate ?? null,
      termDays: matchedHolding?.termDays ?? null,
      movements: matchedHolding?.movements ?? [],
      unitMovements: matchedHolding?.unitMovements ?? [],
    });
    setSelectedHoldingId(restoredHoldingId);
  }
  useEffect(() => {
    if (mode !== "edit" || !entry || !openSignal) return;
    const nextSubtype: HoldingEntrySubtype =
      entry.fundSubtype === "dividend_cash" ? "dividend_cash"
        : entry.fundSubtype === "dividend_reinvest" ? "dividend_reinvest"
          : entry.fundSubtype === "write_off" ? "write_off"
            : initIsRedeem ? "redeem" : "buy";
    applyDraft(entry, { nextSubtype, eventPath: false, keepZeroAmount: true });
    setOpen(true);
  }, [defaultAccountId, entry, initIsRedeem, mode, openSignal, today, accountList, typedHoldingOptions]);

  // 编辑事件：明细字段与 openSignal 路径一致，但 requestId / editEntryId / 账户兜底不同。
  useEffect(() => {
    if (!shouldListenForEditEvents) return;
    function onEdit(ev: Event) {
      const rawDetail = (ev as CustomEvent<HoldingEntryEditDetail>).detail;
      const detail = mapEditDetailRef.current ? mapEditDetailRef.current(rawDetail) : rawDetail;
      if (!detail?.requestId || !detail.entryId) return;
      const nextSubtype: HoldingEntrySubtype =
        detail.fundSubtype === "dividend_cash" ? "dividend_cash"
          : detail.fundSubtype === "dividend_reinvest" ? "dividend_reinvest"
            : detail.fundSubtype === "write_off" ? "write_off"
              : detail.fundSubtype === "redeem" ? "redeem" : "buy";
      applyDraft(
        { ...detail, id: detail.entryId, entryId: detail.entryId },
        { nextSubtype, eventPath: true, requestId: detail.requestId, keepZeroAmount: false },
      );
      setOpen(true);
    }
    const editEventName = editEventNameOverride ?? `mmh:${eventNamespace}:edit`;
    window.addEventListener(editEventName, onEdit as EventListener);
    return () => window.removeEventListener(editEventName, onEdit as EventListener);
  }, [accountIds, accountList, defaultAccountId, editEventNameOverride, eventNamespace, mode, shouldListenForEditEvents, today, typedHoldingOptions]);

  // 新建事件：外部（账户页/移动端）请求直接打开表单。
  useEffect(() => {
    if (mode !== "create") return;
    function onCreate(ev: Event) {
      const detail = (ev as CustomEvent<Record<string, unknown> & {
        requestId?: string;
        defaultCashAccountId?: string;
        defaultDate?: string;
        defaultAmount?: number;
        /** 转换「流入交易」时直接落在赎回页签上（理财/债券窗的页签只有买入 / 赎回）。 */
        defaultSubtype?: "buy" | "redeem";
      }>).detail;
      const nextDate = detail?.defaultDate || today;
      const isOpening = Boolean(detail?.opening);
      const nextCashAccountId = isOpening ? "" : detail?.defaultCashAccountId ?? "";
      reset();
      setOpeningMode(isOpening);
      setRequestId(detail?.requestId ?? null);
      setConversionEntry(isEntryConversionRequest(detail?.requestId));
      setCashAccountId(nextCashAccountId);
      if (isOpening) setSubtype("buy");
      setDate(nextDate);
      setHoldingFilterDate(nextDate);
      setArrivalDate(nextDate);
      arrivalDateTouchedRef.current = false;
      if (!isOpening && detail?.defaultSubtype === "redeem") setSubtype("redeem");
      if (typeof detail?.defaultAmount === "number" && detail.defaultAmount > 0) {
        // 转换带过来的金额是这笔交易的金额，不能被赎回页签的「持仓剩余本金」自动带出覆盖。
        amountEditedRef.current = true;
        setAmount(formatAmountDraft(detail.defaultAmount));
      }
      const explicitAccountId = detail?.[defaultAccountKey];
      setToAccountId(
        isOpening
          ? (typeof explicitAccountId === "string" ? explicitAccountId : "")
          : resolveAccountForCashAccount(
              nextCashAccountId,
              typeof explicitAccountId === "string" ? explicitAccountId : undefined,
            ),
      );
      setOpen(true);
    }
    const createEventName = createEventNameOverride ?? `mmh:${eventNamespace}:create`;
    window.addEventListener(createEventName, onCreate as EventListener);
    return () => window.removeEventListener(createEventName, onCreate as EventListener);
  }, [createEventNameOverride, defaultAccountKey, eventNamespace, mode, resolveAccountForCashAccount, today]);

  // 嵌入模式（统一期初建账窗口）：挂载即以「期初建账」口径打开（无资金账户、单边分录）。
  useEffect(() => {
    if (!embeddedOpening || mode !== "create") return;
    reset();
    setOpeningMode(true);
    setRequestId(`opening-${eventNamespace}-${Date.now()}`);
    setConversionEntry(false);
    setCashAccountId("");
    setSubtype("buy");
    setDate(today);
    setHoldingFilterDate(today);
    setArrivalDate(today);
    arrivalDateTouchedRef.current = false;
    setToAccountId("");
    setOpen(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [embeddedOpening, mode, eventNamespace, today]);

  useEffect(() => {
    setHoldingFilterDate(date);
  }, [date, isHoldingAction]);

  useEffect(() => {
    if (!open || mode !== "create" || !cashAccountId || subtype !== "buy") return;
    const nextAccountId = resolveAccountForCashAccount(cashAccountId, toAccountId);
    if (nextAccountId !== toAccountId) setToAccountId(nextAccountId);
  }, [cashAccountId, mode, open, resolveAccountForCashAccount, subtype, toAccountId]);
  useEffect(() => {
    if (!isHoldingAction) {
      setSelectedHoldingId("");
      autoFilledUnitsForRef.current = null;
      return;
    }
    if (!selectedHoldingId && filteredHoldingOptions.length > 0 && !editEntryId) {
      setSelectedHoldingId(filteredHoldingOptions[0].id);
      return;
    }
    if (selectedHoldingId && !filteredHoldingOptions.some((holding) => holding.id === selectedHoldingId)) {
      autoFilledUnitsForRef.current = null;
      setSelectedHoldingId("");
    }
  }, [editEntryId, filteredHoldingOptions, isHoldingAction, selectedHoldingId]);

  useEffect(() => {
    if (!isHoldingAction || !selectedHolding) return;
    setProductId(selectedHolding.wealthProductId ?? "");
    setFundName(selectedHolding.fundName);
    if (isRedeem && !editEntryId) {
      // 有限制的产品只按「已解锁」的份额/本金带出（未到期部分不能赎）。
      const eligibleAmount = selectedHoldingEligibility ? selectedHoldingEligibility.principal : selectedHoldingAmountAtDate;
      const eligibleUnits = selectedHoldingEligibility ? selectedHoldingEligibility.units : selectedHoldingUnitsAtDate;
      // 用户填过（或切页签时保留下来的）金额优先，只有没填过才按可赎本金带出。
      if (!amountEditedRef.current) {
        setAmount(eligibleAmount > 0 ? eligibleAmount.toFixed(2) : "");
      }
      const autoFillKey = `${selectedHoldingId}:${holdingFilterDate}`;
      // 用户手动改过份额后一律不覆盖；只有自动回填且日期/持仓变化时才刷新（见产品规则）。
      if (!unitsEditedRef.current && autoFilledUnitsForRef.current !== autoFillKey) {
        setUnits(selectedHolding.hasUnits && eligibleUnits > 0 ? eligibleUnits.toFixed(6) : "");
        autoFilledUnitsForRef.current = autoFillKey;
      }
    }
    if (isDividendReinvest && !editEntryId && !amountEditedRef.current) {
      // 现金管理类/分红再投：默认带出最近一次收益结转金额，减少重复输入。
      const lastIncome = selectedHolding.lastIncomeAmount;
      if (lastIncome != null && lastIncome > 0) setAmount(lastIncome.toFixed(2));
    }
    setAnnualRate(
      selectedHolding.annualRate != null && Number.isFinite(selectedHolding.annualRate)
        ? String(selectedHolding.annualRate)
        : "",
    );
    setTermDays(
      selectedHolding.termDays != null && Number.isFinite(selectedHolding.termDays) && selectedHolding.termDays > 0
        ? String(selectedHolding.termDays)
        : "",
    );
    // 账户跟随持仓只应发生在「选中持仓变化」时（编辑回填、自动选中首个持仓）。
    // 不能无条件反向同步：用户在分红/赎回页签切换理财账户时，本轮渲染里 selectedHolding
    // 还是旧账户的持仓（过滤清空 effect 与本 effect 同一提交、读到旧值），无条件同步会把
    // 账户弹回旧持仓所属账户，表现为「切换理财账户不生效、持仓理财不刷新」（2026-11-02）。
    if (holdingSyncedIdRef.current !== selectedHoldingId) {
      holdingSyncedIdRef.current = selectedHoldingId;
      if (selectedHolding.wealthAccountId && selectedHolding.wealthAccountId !== toAccountId) {
        setToAccountId(selectedHolding.wealthAccountId);
      }
    }
    if (!editEntryId) {
      setInterestEdited(false);
      setArrivalEdited(false);
    }
  }, [
    editEntryId, holdingFilterDate, isDividendReinvest, isHoldingAction, isRedeem, selectedHolding,
    selectedHoldingAmountAtDate, selectedHoldingEligibility, selectedHoldingId, selectedHoldingUnitsAtDate, toAccountId,
  ]);

  useEffect(() => {
    if (!isRedeem || arrivalEdited) return;
    setArrivalAmount(arrivalPreview > 0 ? arrivalPreview.toFixed(2) : "");
  }, [arrivalEdited, arrivalPreview, isRedeem]);

  useEffect(() => {
    if (!isRedeem || !arrivalEdited || interestEdited) return;
    const arrivalValue = parseNumber(arrivalAmount);
    if (arrivalValue <= 0 || redeemPrincipalNumber <= 0) return;
    const nextInterest = Number((arrivalValue - redeemPrincipalNumber).toFixed(2));
    setInterestAmount(nextInterest !== 0 ? nextInterest.toFixed(2) : "");
  }, [arrivalAmount, arrivalEdited, interestEdited, isRedeem, redeemPrincipalNumber]);

  useEffect(() => {
    if (isDividendReinvest) {
      if (cashAccountId) setCashAccountId("");
      return;
    }
    if (!isHoldingAction) return;
    if (cashAccountId && redeemCashOptions.some((account) => account.id === cashAccountId)) return;
    setCashAccountId(redeemCashOptions[0]?.id ?? "");
  }, [cashAccountId, isDividendReinvest, isHoldingAction, redeemCashOptions]);

  /** 账户弹窗里新建了分组/机构后，保持嵌套选项是最新的。 */
  function handleNestedOptionCreated(id: string, name: string, extra?: { kind?: string; type?: string }) {
    setLocalNestedFieldData((prev) => {
      const base = prev ?? nestedFieldData ?? {};
      if (extra?.type !== undefined) {
        const existing = base.institutionId ?? [];
        if (existing.some((item) => item.id === id)) return base;
        return { ...base, institutionId: [...existing, { id, name, type: extra.type }] };
      }
      const existing = base.groupId ?? [];
      if (existing.some((item) => item.id === id)) return base;
      return { ...base, groupId: [...existing, { id, name }] };
    });
  }
  return {
    // 开合与草稿
    open, setOpen,
    subtype, setSubtype,
    date, setDate,
    holdingFilterDate, setHoldingFilterDate,
    arrivalDate, setArrivalDate,
    amount, setAmount,
    units, setUnits,
    nav, setNav,
    productId, setProductId,
    fundName, setFundName,
    annualRate, setAnnualRate,
    termDays, setTermDays,
    interestAmount, setInterestAmount,
    arrivalAmount, setArrivalAmount,
    interestEdited, setInterestEdited,
    arrivalEdited, setArrivalEdited,
    memo, setMemo,
    pendingAttachmentFiles, setPendingAttachmentFiles,
    submitting, setSubmitting,
    requestId, setRequestId,
    conversionEntry,
    editEntryId, setEditEntryId,
    editBusinessTransactionId, setEditBusinessTransactionId,
    editingRedeemSource, setEditingRedeemSource,
    selectedHoldingId, setSelectedHoldingId,
    // 账户
    cashAccountId, setCashAccountId,
    toAccountId, setToAccountId,
    cashAccountList, setCashAccountList,
    investmentAccountList, setInvestmentAccountList,
    localCashSSOpts, setLocalCashSSOpts,
    localInvestSSOpts, setLocalInvestSSOpts,
    nestedEntityType, setNestedEntityType,
    localNestedFieldData,
    handleNestedOptionCreated,
    selectedCashAccount,
    accountList,
    accountIds,
    selectableAccountList,
    selectableAccountIds,
    accountOptions,
    selectOptions,
    cashAccountOptions,
    cashSelectOptions,
    selectedInvestAccount,
    productInstitutionId,
    selectedInvestInstitutionId,
    redeemCashOptions,
    unrestrictedAccounts,
    setUnrestrictedAccounts,
    resolveAccountForCashAccount,
    accountUsage,
    cfLabel,
    cfCycle,
    cashFiltered,
    ownerFilterLabel,
    cycleOwnerFilter,
    // 动作与持仓
    isRedeem,
    isDividend,
    isDividendReinvest,
    isWriteOff,
    openingMode,
    isHoldingAction,
    effectiveHoldingOptions,
    filteredHoldingOptions,
    holdingSelectOptions,
    selectedHolding,
    selectedHoldingAmountAtDate,
    selectedHoldingUnitsAtDate,
    selectedHoldingEligibility,
    selectedHoldingRestricted,
    selectedBuyProductRequiresUnits,
    shouldListenForEditEvents,
    // 数值
    amountNumber,
    unitsNumber,
    navNumber,
    interestNumber,
    redeemPrincipalNumber,
    arrivalPreview,
    // 交互
    reset,
    resetAfterKeepAdding,
    captureKeepAddingDraft,
    restoreKeepAddingDraft,
    amountValueRef,
    changeTradeDate,
    changeArrivalDate,
    changeRedeemPrincipal,
    changeRedeemUnits,
    changeRedeemNav,
    changeRedeemInterest,
    selectSubtypeTab,
    // 供调用方在输入框事件里读取/复位（赎回份额 / 本金守卫）
    unitsEditedRef,
    autoFilledUnitsForRef,
    amountEditedRef,
  };
}

/** 共享状态机的返回值，供通用字段块（`HoldingEntryFields`）整包接收。 */
export type HoldingEntryFormApi = ReturnType<typeof useHoldingEntryForm>;
