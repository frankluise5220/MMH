"use client";

import { ChevronDown, ChevronRight, Plus } from "lucide-react";
import { createPortal } from "react-dom";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { useI18n } from "@/lib/i18n";
import { MMH_BASE_PATH, withBasePath } from "@/lib/base-path";
import { openMetalExtract } from "@/lib/client/metal-extract-event";
import { selectedStockForAccount } from "@/lib/client/stock-selection";
import { selectedInsurancePolicyForAccount } from "@/lib/client/insurance-selection";
import { getLiabilitySelectionSnapshot } from "@/lib/client/liability-selection";
import type { LoanTypeValue } from "@/lib/loan-type";

type EntryKind =
  | "transaction"
  | "advance"
  | "transfer"
  | "income"
  | "expense"
  | "fx"
  | "fx-sell"
  | "investment"
  | "stock"
  | "stock-sell"
  | "stock-transfer"
  | "stock-dividend"
  | "stock-repo"
  | "exchange-fund"
  | "exchange-fund-sell"
  | "exchange-fund-dividend"
  | "exchange-fund-split"
  | "exchange-fund-merge"
  | "property"
  | "property-improvement"
  | "property-sell"
  | "property-expense"
  | "metal"
  | "metal-extract"
  | "wealth"
  | "bond"
  | "deposit"
  | "deposit-buy"
  | "deposit-redeem"
  | "insurance"
  | "settlement"
  | "loan"
  | "regular-task"
  | "opening-setup";

export type LoanType = LoanTypeValue;
type LoanMode = "repay_out" | "prepay_out";

type EntryAction = {
  key: EntryKind;
  label: string;
  disabled?: boolean;
  loanType?: LoanType;
  mode?: LoanMode;
  /** 基金二级菜单（开放式基金 / 货币基金）用它锁定弹窗的产品类型。 */
  productType?: "fund" | "money";
  children?: EntryAction[];
};

type Props = {
  defaultAction: EntryKind;
  actions: EntryAction[];
  className?: string;
  hideDefaultActionInMenu?: boolean;
  context?: {
    defaultAccountId?: string;
    defaultCashAccountId?: string;
    defaultTransferFromAccountId?: string;
    defaultTransferToAccountId?: string;
    defaultInvestmentAccountId?: string;
    /** 当前投资账户的产品类型（fund / money）。货基账户点「记一笔」必须带着 money 打开。 */
    defaultInvestmentProductType?: string;
    defaultStockAccountId?: string;
    defaultStockCashAccountId?: string;
    defaultStockTransferFromAccountId?: string;
    /** 场内基金（ETF/LOF/封闭式/REITs）账户与资金账户。 */
    defaultExchangeFundAccountId?: string;
    defaultExchangeFundCashAccountId?: string;
    defaultPropertyAccountId?: string;
    defaultMetalAccountId?: string;
    defaultWealthAccountId?: string;
    defaultBondAccountId?: string;
    defaultDepositAccountId?: string;
    defaultDepositSubtype?: "buy" | "redeem";
    defaultRedeemLotId?: string;
    defaultInsuranceAccountId?: string;
    defaultLiabilityAccountId?: string;
    defaultLiabilityInstitutionId?: string;
    defaultScheduledTaskType?: "fund_regular_invest" | "loan_repayment" | "transfer" | "insurance_premium";
    defaultFundCode?: string;
    defaultFundName?: string;
  };
};

function makeRequestId(prefix: string) {
  return `${prefix}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

/**
 * 当前路由，去掉 fnOS 网关前缀后再比较。
 *
 * 网关（5666）下 pathname 是 `/app/mmh/regular-invest`，裸 `"/regular-invest"`
 * 比较永远不成立；而局域网兼容端口（7777）直连时地址栏本身不带前缀。
 * 两种访问方式都要能命中，才能就地派发事件而不是整页跳转。
 */
function currentRoutePath(): string {
  const { pathname } = window.location;
  if (MMH_BASE_PATH && pathname.startsWith(MMH_BASE_PATH)) {
    return pathname.slice(MMH_BASE_PATH.length) || "/";
  }
  return pathname;
}

function getCurrentFundContext(context?: Props["context"]) {
  if (typeof window === "undefined") {
    return {
      fundCode: context?.defaultFundCode ?? "",
      fundName: context?.defaultFundName ?? "",
    };
  }
  try {
    const q = new URLSearchParams(window.location.search);
    const view = q.get("view") ?? "";
    const urlFundCode = view === "investfund" || view === "investmoney"
      ? q.get("fundCode")?.trim() ?? ""
      : "";
    const defaultFundCode = context?.defaultFundCode?.trim() ?? "";
    return {
      fundCode: urlFundCode || defaultFundCode,
      fundName: !urlFundCode || urlFundCode === defaultFundCode ? context?.defaultFundName?.trim() ?? "" : "",
    };
  } catch {
    return {
      fundCode: context?.defaultFundCode ?? "",
      fundName: context?.defaultFundName ?? "",
    };
  }
}

function dispatchEntryAction(
  kind: EntryKind,
  context?: Props["context"],
  loanType?: LoanType,
  loanMode?: LoanMode,
  productTypeOverride?: "fund" | "money",
) {
  if (typeof window === "undefined") return;
  const requestId = makeRequestId(kind);
  switch (kind) {
    case "transaction":
      window.dispatchEvent(
        new CustomEvent("mmh:create-transaction:open", {
          detail: {
            requestId,
            source: "launcher",
            item: { type: "expense" },
            defaultAccountId: context?.defaultAccountId ?? "",
          },
        }),
      );
      return;
    case "advance":
      window.dispatchEvent(
        new CustomEvent("mmh:create-transaction:open", {
          detail: {
            requestId,
            source: "launcher",
            item: { type: "advance" },
            defaultAccountId: context?.defaultAccountId ?? "",
          },
        }),
      );
      return;
    case "income":
      window.dispatchEvent(
        new CustomEvent("mmh:create-transaction:open", {
          detail: {
            requestId,
            source: "launcher",
            item: { type: "income" },
            defaultAccountId: context?.defaultAccountId ?? "",
          },
        }),
      );
      return;
    case "expense":
      window.dispatchEvent(
        new CustomEvent("mmh:create-transaction:open", {
          detail: {
            requestId,
            source: "launcher",
            item: { type: "expense" },
            defaultAccountId: context?.defaultAccountId ?? "",
          },
        }),
      );
      return;
    case "transfer":
      window.dispatchEvent(
        new CustomEvent("mmh:create-transaction:open", {
          detail: {
            requestId,
            source: "launcher",
            item: { type: "transfer" },
            defaultAccountId: context?.defaultTransferFromAccountId ?? context?.defaultAccountId ?? "",
            defaultFromAccountId: context?.defaultTransferFromAccountId ?? context?.defaultAccountId ?? "",
            defaultToAccountId: context?.defaultTransferToAccountId ?? "",
          },
        }),
      );
      return;
    case "fx":
      window.dispatchEvent(
        new CustomEvent("mmh:create-transaction:open", {
          detail: {
            requestId,
            source: "launcher",
            item: { type: "fx" },
            defaultAccountId: context?.defaultTransferFromAccountId ?? context?.defaultAccountId ?? "",
            defaultFromAccountId: context?.defaultTransferFromAccountId ?? context?.defaultAccountId ?? "",
            defaultToAccountId: context?.defaultTransferToAccountId ?? "",
          },
        }),
      );
      return;
    case "fx-sell":
      // 卖出外汇：外币账户 -> 人民币账户。方向由 TransactionFormModal 的 fxDirection 处理。
      window.dispatchEvent(
        new CustomEvent("mmh:create-transaction:open", {
          detail: {
            requestId,
            source: "launcher",
            item: { type: "fx" },
            fxDirection: "sell",
            defaultFromAccountId: "",
            defaultToAccountId: "",
          },
        }),
      );
      return;
    case "investment": {
      const currentFund = getCurrentFundContext(context);
      // 产品类型不能写死成开放式基金：货基账户点「记一笔」会带着 fund 打开，
      // 副标题显示「开放式基金」，后续净值与份额也按基金口径算。
      // 账户类型优先；拿不到时按当前视图兜底（investmoney 是货基专属视图）。
      // 「基金 ▸ 开放式基金 / 货币基金」二级菜单显式点选时以菜单为准。
      const accountProductType = context?.defaultInvestmentProductType ?? "";
      const onMoneyView =
        typeof window !== "undefined" &&
        new URLSearchParams(window.location.search).get("view") === "investmoney";
      const productType =
        productTypeOverride ?? (accountProductType === "money" || onMoneyView ? "money" : "fund");
      window.dispatchEvent(
        new CustomEvent("mmh:investment:create", {
          detail: {
            requestId,
            defaultAccountId: context?.defaultInvestmentAccountId ?? "",
            defaultCashAccountId: context?.defaultCashAccountId ?? context?.defaultAccountId ?? "",
            defaultProductType: productType,
            defaultFundCode: currentFund.fundCode,
            defaultFundName: currentFund.fundName,
          },
        }),
      );
      return;
    }
    // 「股票」按**当前页签**决定默认动作：已经停在逆回购页签（URL `stockTab=repo`，由
    // StockHoldingsPanel 维持）时，点它直接弹出**逆回购记账窗**，而不是买入
    // （2026-11-12 用户：「如果在股票逆回购，点击胶囊按钮，就出现逆回购记一笔的界面」）。
    // 其他情况仍是原来的买入。
    case "exchange-fund":
    case "exchange-fund-sell":
    case "exchange-fund-dividend":
    case "exchange-fund-split":
    case "exchange-fund-merge": {
      const action = kind === "exchange-fund-sell"
        ? "sell"
        : kind === "exchange-fund-dividend"
          ? "dividend"
          : kind === "exchange-fund-split"
            ? "split_share"
            : kind === "exchange-fund-merge"
              ? "merge_share"
              : "buy";
      // 具体基金由用户在弹窗里按代码选；视图内选中的那只由 ExchangeFundShell 自己带进 detail。
      window.dispatchEvent(new CustomEvent("mmh:exchange-fund:create", {
        detail: {
          requestId,
          defaultAction: action,
          defaultAccountId: context?.defaultExchangeFundAccountId ?? context?.defaultInvestmentAccountId ?? "",
          defaultCashAccountId: context?.defaultExchangeFundCashAccountId ?? context?.defaultCashAccountId ?? "",
        },
      }));
      return;
    }
    case "stock": {
      const onRepoLots = new URLSearchParams(window.location.search).get("stockTab") === "repo";
      const stockAccountId = context?.defaultStockAccountId ?? context?.defaultInvestmentAccountId ?? "";
      // 持仓页已经选中某只股票时直接带上它。买入页签（stock 入口默认落这里）先显示这只，
      // 用户切到卖出/分红时下拉里也已经是它，不必再点一次。逆回购与股票无关，不带。
      const pickedStock = onRepoLots ? null : selectedStockForAccount(stockAccountId);
      window.dispatchEvent(
        new CustomEvent("mmh:stock:create", {
          detail: {
            requestId,
            defaultAction: onRepoLots ? "repo" : "buy",
            defaultStockAccountId: stockAccountId,
            defaultCashAccountId: context?.defaultStockCashAccountId ?? context?.defaultCashAccountId ?? "",
            defaultSecurityId: pickedStock?.securityId || undefined,
            defaultStockCode: pickedStock?.stockCode || undefined,
            defaultStockName: pickedStock?.stockName || undefined,
            defaultMarket: pickedStock?.market || undefined,
          },
        }),
      );
      return;
    }
    case "stock-sell":
    case "stock-dividend": {
      const stockAccountId = context?.defaultStockAccountId ?? context?.defaultInvestmentAccountId ?? "";
      // 账号对不上（不在股票视图 / 已离开持仓页）时拿不到，退回让用户在弹窗里选。
      const pickedStock = selectedStockForAccount(stockAccountId);
      window.dispatchEvent(
        new CustomEvent("mmh:stock:create", {
          detail: {
            requestId,
            defaultAction: kind === "stock-sell" ? "sell" : "dividend",
            defaultStockAccountId: stockAccountId,
            defaultCashAccountId: context?.defaultStockCashAccountId ?? context?.defaultCashAccountId ?? "",
            defaultSecurityId: pickedStock?.securityId || undefined,
            defaultStockCode: pickedStock?.stockCode || undefined,
            defaultStockName: pickedStock?.stockName || undefined,
            defaultMarket: pickedStock?.market || undefined,
          },
        }),
      );
      return;
    }
    case "stock-transfer":
      window.dispatchEvent(
        new CustomEvent("mmh:create-transaction:open", {
          detail: {
            requestId,
            source: "launcher",
            item: { type: "transfer", remark: "银证转账" },
            defaultAccountId: context?.defaultStockTransferFromAccountId ?? context?.defaultCashAccountId ?? context?.defaultAccountId ?? "",
            defaultFromAccountId: context?.defaultStockTransferFromAccountId ?? context?.defaultCashAccountId ?? context?.defaultAccountId ?? "",
            defaultToAccountId: context?.defaultStockCashAccountId ?? "",
          },
        }),
      );
      return;
    case "property":
    case "property-improvement":
    case "property-sell": {
      // 固定资产记账一张弹窗、三个页签：资产变动（含新购入）/ 资产售出 / 资产处置（遗弃、赠送等无回款）。
      // 「出售」入口直接落到售出页签；原来这里派发的是通用支出表单，卖不了资产。
      window.dispatchEvent(
        new CustomEvent("mmh:property:create", {
          detail: {
            requestId,
            defaultAction: kind === "property-sell" ? "sale" : undefined,
            defaultPropertyAccountId: context?.defaultPropertyAccountId ?? context?.defaultInvestmentAccountId ?? "",
            defaultCashAccountId: context?.defaultCashAccountId ?? context?.defaultAccountId ?? "",
          },
        }),
      );
      return;
    }
    case "property-expense": {
      // 挂在固定资产上的费用化支出（物业费、税费…）仍走通用支出表单。
      const fixedAssetAccountId = context?.defaultPropertyAccountId ?? context?.defaultInvestmentAccountId ?? "";
      window.dispatchEvent(
        new CustomEvent("mmh:create-transaction:open", {
          detail: {
            requestId,
            source: "launcher",
            item: { type: "expense" },
            lockedType: "expense",
            defaultAccountId: context?.defaultCashAccountId ?? context?.defaultAccountId ?? "",
            fixedAssetAccountId,
            fixedAssetRequired: true,
            lockFixedAsset: Boolean(fixedAssetAccountId),
          },
        }),
      );
      return;
    }
    case "metal":
      window.dispatchEvent(
        new CustomEvent("mmh:investment:create", {
          detail: {
            requestId,
            defaultAccountId: context?.defaultMetalAccountId ?? "",
            defaultCashAccountId: context?.defaultCashAccountId ?? context?.defaultAccountId ?? "",
            defaultProductType: "metal",
          },
        }),
      );
      return;
    case "metal-extract": {
      // 提取实物（贵金属 → 固定资产）：打开贵金属投资记账窗的「提取实物」页签。
      const metalAccountId = context?.defaultMetalAccountId ?? "";
      if (!metalAccountId) return;
      openMetalExtract({ requestId, accountId: metalAccountId });
      return;
    }
    case "wealth":
      window.dispatchEvent(
        new CustomEvent("mmh:wealth:create", {
          detail: {
            requestId,
            defaultCashAccountId: context?.defaultCashAccountId ?? context?.defaultAccountId ?? "",
            defaultWealthAccountId: context?.defaultWealthAccountId ?? "",
          },
        }),
      );
      return;
    case "bond":
      // 债券有独立表单 BondFormModal（债券账户/债券产品/债单条款），不再走理财表单。
      window.dispatchEvent(
        new CustomEvent("mmh:bond:create", {
          detail: {
            requestId,
            defaultCashAccountId: context?.defaultCashAccountId ?? context?.defaultAccountId ?? "",
            defaultWealthAccountId: context?.defaultBondAccountId ?? "",
          },
        }),
      );
      return;
    // 逆回购只有一个动作（借出），落在股票（证券）账户上；到期自动回款，不再有「回款」入口。
    // 它跟买入/卖出/分红/股本变动同一个窗口，只是多一个「逆回购」页签。
    case "stock-repo":
      window.dispatchEvent(
        new CustomEvent("mmh:stock:create", {
          detail: {
            requestId,
            defaultAction: "repo",
            defaultStockAccountId: context?.defaultStockAccountId ?? context?.defaultInvestmentAccountId ?? "",
            defaultCashAccountId: context?.defaultStockCashAccountId ?? context?.defaultCashAccountId ?? "",
          },
        }),
      );
      return;
    case "deposit":
      window.dispatchEvent(
        new CustomEvent("mmh:deposit:create", {
          detail: {
            requestId,
            defaultSubtype: context?.defaultDepositSubtype ?? "buy",
            defaultCashAccountId: context?.defaultCashAccountId ?? context?.defaultAccountId ?? "",
            defaultDepositAccountId: context?.defaultDepositAccountId ?? context?.defaultAccountId ?? "",
          },
        }),
      );
      return;
    case "deposit-buy":
      window.dispatchEvent(
        new CustomEvent("mmh:deposit:create", {
          detail: {
            requestId,
            defaultSubtype: "buy",
            defaultCashAccountId: context?.defaultCashAccountId ?? context?.defaultAccountId ?? "",
            defaultDepositAccountId: context?.defaultDepositAccountId ?? context?.defaultAccountId ?? "",
          },
        }),
      );
      return;
    case "deposit-redeem":
      window.dispatchEvent(
        new CustomEvent("mmh:deposit:create", {
          detail: {
            requestId,
            defaultSubtype: "redeem",
            defaultCashAccountId: context?.defaultCashAccountId ?? context?.defaultAccountId ?? "",
            defaultDepositAccountId: context?.defaultDepositAccountId ?? context?.defaultAccountId ?? "",
            defaultRedeemLotId: context?.defaultRedeemLotId ?? "",
          },
        }),
      );
      return;
    case "insurance": {
      const insuranceAccountId =
        context?.defaultInsuranceAccountId ?? context?.defaultAccountId ?? "";
      const pickedPolicy = selectedInsurancePolicyForAccount(insuranceAccountId);
      window.dispatchEvent(
        new CustomEvent("mmh:insurance:create", {
          detail: {
            requestId,
            defaultCashAccountId: context?.defaultCashAccountId ?? context?.defaultAccountId ?? "",
            defaultInsuranceAccountId: insuranceAccountId,
            defaultInsuranceProductId: pickedPolicy?.productId ?? undefined,
          },
        }),
      );
      return;
    }
    case "settlement": {
      // 往来款视图本地切换后 RSC props 停在旧行，快照存在时以快照为准。
      const liabSelection = getLiabilitySelectionSnapshot();
      window.dispatchEvent(
        new CustomEvent("mmh:settlement:create", {
          detail: {
            requestId,
            defaultLiabilityAccountId: liabSelection
              ? liabSelection.defaultLiabilityAccountId
              : context?.defaultLiabilityAccountId ?? "",
            defaultLiabilityInstitutionId: liabSelection
              ? liabSelection.defaultLiabilityInstitutionId
              : context?.defaultLiabilityInstitutionId ?? "",
            defaultCashAccountId: context?.defaultCashAccountId ?? context?.defaultAccountId ?? "",
          },
        }),
      );
      return;
    }
    case "loan": {
      const liabSelection = getLiabilitySelectionSnapshot();
      // 还款/提前还款的 loanType 语义是「当前选中行的贷款类型」，本地切换后
      // 菜单项携带的旧值失效；显式选房贷/抵押贷/消费贷（无 mode）不受影响。
      const effectiveLoanType =
        loanMode && liabSelection?.loanType ? liabSelection.loanType : loanType;
      window.dispatchEvent(
        new CustomEvent("mmh:loan:create", {
          detail: {
            requestId,
            ...(loanMode
              ? { mode: loanMode, ...(effectiveLoanType ? { loanType: effectiveLoanType } : {}) }
              : { loanType: effectiveLoanType ?? "consumer" }),
            defaultLiabilityAccountId: liabSelection
              ? liabSelection.defaultLiabilityAccountId
              : context?.defaultLiabilityAccountId ?? "",
            defaultLiabilityInstitutionId: liabSelection
              ? liabSelection.defaultLiabilityInstitutionId
              : context?.defaultLiabilityInstitutionId ?? "",
            defaultCashAccountId: context?.defaultCashAccountId ?? context?.defaultAccountId ?? "",
          },
        }),
      );
      return;
    }
    case "regular-task":
      if (currentRoutePath() === "/regular-invest") {
        window.dispatchEvent(
          new CustomEvent("mmh:regular-task:create", {
            detail: {
              requestId,
              taskType: context?.defaultScheduledTaskType ?? "fund_regular_invest",
              defaultCashAccountId: context?.defaultCashAccountId ?? context?.defaultAccountId ?? "",
              defaultAccountId: context?.defaultAccountId ?? "",
            },
          }),
        );
      } else {
        window.location.assign(withBasePath("/regular-invest?create=1"));
      }
      return;
    case "opening-setup":
      // 统一「期初建账」窗口（股票 / 基金 / 货基 / 理财 / 存款 / 保险 / 固定资产 / 贷款 / 往来款 / 其他 多页签切换）。
      window.dispatchEvent(new CustomEvent("mmh:opening-setup:open", { detail: { requestId } }));
      return;
  }
}

export function UnifiedEntryLauncher({ defaultAction, actions, className, hideDefaultActionInMenu = false, context }: Props) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [menuStyle, setMenuStyle] = useState<CSSProperties | null>(null);
  // 二级菜单默认收起，悬浮分组行时才展开；点击分组行仍直接执行默认动作。
  const [openSubmenuKey, setOpenSubmenuKey] = useState<string | null>(null);
  const [submenuStyle, setSubmenuStyle] = useState<CSSProperties | null>(null);
  const submenuRef = useRef<HTMLDivElement>(null);
  const submenuRowRef = useRef<HTMLElement | null>(null);
  const submenuCloseTimerRef = useRef<number | null>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const { t } = useI18n();

  // 默认动作可以指向二级子项（如场内基金页把 defaultAction 传成 "exchange-fund"，
  // 而 "exchange-fund" 现在是「基金 ▸ 场内基金」这一项）：此时主按钮落到它所在的
  // 一级分组上，点击时仍派发子项的 key，标签也显示子项文案，避免误开别的记账窗。
  const defaultChild = useMemo(() => {
    if (actions.some((item) => item.key === defaultAction)) return null;
    for (const item of actions) {
      const child = item.children?.find((entry) => entry.key === defaultAction && !entry.disabled);
      if (child) return child;
    }
    return null;
  }, [actions, defaultAction]);

  const defaultItem = useMemo(
    () =>
      defaultChild
        ? actions.find((item) => item.children?.includes(defaultChild)) ?? null
        : actions.find((item) => item.key === defaultAction && !item.disabled) ?? actions.find((item) => !item.disabled),
    [actions, defaultAction, defaultChild],
  );

  // 主按钮真正派发的动作：默认动作是二级子项时用子项，否则就是一级项本身。
  const primaryAction = defaultChild ?? defaultItem;

  // 往来款视图本地切换后 defaultItem / item.loanType 停在旧行（RSC props 不随本地选中
  // 重渲染）。主按钮是「默认动作」，点击时按快照在 loan/settlement 间切换；贷款组行 /
  // 主按钮的 loanType 语义是「当前选中行的贷款类型」，也跟随快照。菜单里显式选
  // 房贷/抵押贷/消费贷的子项不走这里，仍尊重用户的显式选择。
  function resolveLauncherItemForClick(item: EntryAction): EntryAction {
    const snap = getLiabilitySelectionSnapshot();
    if (!snap) return item;
    if ((item.key === "loan" && !snap.isLoan) || (item.key === "settlement" && snap.isLoan)) {
      const alt = actions.find((a) => a.key === (snap.isLoan ? "loan" : "settlement") && !a.disabled);
      if (alt) return alt;
    }
    return item;
  }

  function launcherLoanTypeForClick(item: EntryAction): LoanType | undefined {
    const snap = getLiabilitySelectionSnapshot();
    if (item.key === "loan" && snap?.isLoan && snap.loanType && (item.mode || item.children?.length)) {
      return snap.loanType;
    }
    return item.loanType;
  }

  const openSubmenuAction = useMemo(
    () => actions.find((item) => item.key === openSubmenuKey && item.children && item.children.length > 0) ?? null,
    [actions, openSubmenuKey],
  );

  function cancelSubmenuCloseTimer() {
    if (submenuCloseTimerRef.current !== null) {
      window.clearTimeout(submenuCloseTimerRef.current);
      submenuCloseTimerRef.current = null;
    }
  }

  function scheduleSubmenuClose() {
    cancelSubmenuCloseTimer();
    submenuCloseTimerRef.current = window.setTimeout(() => {
      submenuCloseTimerRef.current = null;
      setOpenSubmenuKey(null);
    }, 160);
  }

  useEffect(() => () => cancelSubmenuCloseTimer(), []);

  // 二级菜单为独立 fixed 浮层（.viewport-menu 有 overflow-auto/max-h，放内部会被裁剪）。
  // 悬浮行后向左侧弹出；左侧空间不足时回退到右侧，垂直方向做视口钳制。
  useLayoutEffect(() => {
    if (!openSubmenuAction) return;
    const updatePosition = () => {
      const submenu = submenuRef.current;
      const row = submenuRowRef.current;
      if (!submenu || !row || !row.isConnected) return;
      const rowRect = row.getBoundingClientRect();
      const submenuWidth = submenu.offsetWidth;
      const submenuHeight = submenu.offsetHeight;
      const viewportPadding = 8;
      const spaceLeft = rowRect.left - viewportPadding;
      const left = spaceLeft >= submenuWidth + 6
        ? rowRect.left - submenuWidth - 6
        : Math.min(rowRect.right + 6, window.innerWidth - viewportPadding - submenuWidth);
      const top = Math.max(viewportPadding, Math.min(rowRect.top, window.innerHeight - viewportPadding - submenuHeight));
      setSubmenuStyle({ position: "fixed", top, left, zIndex: 9999 });
    };
    updatePosition();
    window.addEventListener("resize", updatePosition);
    window.addEventListener("scroll", updatePosition, true);
    return () => {
      window.removeEventListener("resize", updatePosition);
      window.removeEventListener("scroll", updatePosition, true);
    };
  }, [openSubmenuAction, menuStyle]);

  // 菜单整体关闭时收起所有二级菜单。
  useEffect(() => {
    if (!menuOpen) {
      setOpenSubmenuKey(null);
      return;
    }
  }, [menuOpen]);

  useEffect(() => {
    if (!menuOpen) return;
    const updatePosition = () => {
      const wrap = wrapRef.current;
      const menu = menuRef.current;
      if (!wrap) return;
      const rect = wrap.getBoundingClientRect();
      const menuWidth = menu?.offsetWidth ?? 224;
      const menuHeight = menu?.offsetHeight ?? 336;
      const viewportPadding = 8;
      const rightEdge = window.innerWidth - viewportPadding;
      const leftEdge = viewportPadding;
      const topEdge = viewportPadding;
      const bottomEdge = window.innerHeight - viewportPadding;
      const left = Math.max(leftEdge, Math.min(rect.right - menuWidth, rightEdge - menuWidth));
      const spaceBelow = bottomEdge - rect.bottom;
      const spaceAbove = rect.top - topEdge;
      const top =
        spaceBelow >= menuHeight || spaceBelow >= spaceAbove
          ? Math.max(topEdge, Math.min(rect.bottom + 6, bottomEdge - menuHeight))
          : Math.max(topEdge, rect.top - menuHeight - 6);
      setMenuStyle({
        position: "fixed",
        top,
        left,
        zIndex: 9999,
      });
    };
    const raf = window.requestAnimationFrame(updatePosition);
    function onPointerDown(event: MouseEvent) {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (wrapRef.current?.contains(target)) return;
      if (menuRef.current?.contains(target)) return;
      if (submenuRef.current?.contains(target)) return;
      setMenuOpen(false);
    }
    function onEscape(event: KeyboardEvent) {
      if (event.key === "Escape") setMenuOpen(false);
    }
    function onReposition() {
      updatePosition();
    }
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onEscape);
    window.addEventListener("resize", onReposition);
    window.addEventListener("scroll", onReposition, true);
    return () => {
      window.cancelAnimationFrame(raf);
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onEscape);
      window.removeEventListener("resize", onReposition);
      window.removeEventListener("scroll", onReposition, true);
    };
  }, [menuOpen]);

  return (
    <div ref={wrapRef} className={className ?? "relative inline-flex"}>
      <div className="inline-flex h-8 items-stretch overflow-hidden rounded-full bg-blue-600 text-white shadow-sm ring-1 ring-blue-600/90">
        <button
          type="button"
          data-entry-launcher-primary
          data-entry-launcher-primary-action={primaryAction?.key ?? ""}
          onClick={() => {
            setMenuOpen(false);
            if (primaryAction) {
              const clickItem = resolveLauncherItemForClick(primaryAction);
              dispatchEntryAction(
                clickItem.key,
                context,
                launcherLoanTypeForClick(clickItem),
                clickItem.mode,
                clickItem.productType,
              );
            }
          }}
          disabled={!primaryAction}
          className="inline-flex items-center gap-1.5 bg-transparent px-3 text-sm font-medium hover:bg-white/10 disabled:cursor-not-allowed disabled:opacity-50"
        >
          <Plus className="h-4 w-4" />
          {primaryAction?.label ?? t("txForm.record")}
        </button>
        <div className="my-1 w-px shrink-0 bg-white/35" aria-hidden="true" />
        <button
          type="button"
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          onClick={() => setMenuOpen((open) => !open)}
          className="inline-flex items-center justify-center bg-transparent px-2.5 hover:bg-white/10"
          title={t("unifiedEntry.moreEntries")}
        >
          <ChevronDown className="h-4 w-4 opacity-90" />
        </button>
      </div>
      {menuOpen && typeof document !== "undefined"
        ? createPortal(
            <div
              ref={menuRef}
              className="viewport-menu min-w-[180px] rounded-[12px] border border-slate-200 bg-white py-1 shadow-[0_12px_32px_rgba(15,23,42,0.16)]"
              data-menu-open="true"
              style={menuStyle ?? { position: "fixed", top: 0, left: 0, zIndex: 9999 }}
            >
              {actions.filter((item) => !hideDefaultActionInMenu || item.key !== defaultItem?.key).map((item) => {
                if (item.children && item.children.length > 0) {
                  const isSubmenuOpen = openSubmenuKey === item.key;
                  return (
                    <div
                      key={item.key}
                      className="py-1"
                      onMouseEnter={(event) => {
                        if (item.disabled) return;
                        cancelSubmenuCloseTimer();
                        submenuRowRef.current = event.currentTarget;
                        setOpenSubmenuKey(item.key);
                      }}
                      onMouseLeave={scheduleSubmenuClose}
                    >
                      <div className="flex items-stretch">
                        <button
                          type="button"
                          aria-haspopup="menu"
                          aria-expanded={isSubmenuOpen}
                          disabled={item.disabled}
                          onClick={() => {
                            setMenuOpen(false);
                            if (!item.disabled) {
                              dispatchEntryAction(
                                item.key,
                                context,
                                launcherLoanTypeForClick(item),
                                item.mode,
                                item.productType,
                              );
                            }
                          }}
                          className="flex-1 px-3 py-2 text-left text-sm font-medium text-slate-700 hover:bg-slate-50 disabled:cursor-not-allowed disabled:text-slate-300 disabled:hover:bg-white"
                        >
                          <span className="min-w-0 flex-1 truncate">{item.label}</span>
                        </button>
                        <button
                          type="button"
                          aria-label={`${item.label} submenu`}
                          aria-haspopup="menu"
                          aria-expanded={isSubmenuOpen}
                          disabled={item.disabled}
                          onClick={(event) => {
                            cancelSubmenuCloseTimer();
                            submenuRowRef.current = event.currentTarget.parentElement;
                            setOpenSubmenuKey(isSubmenuOpen ? null : item.key);
                          }}
                          className="my-auto mr-1.5 rounded p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-600 disabled:cursor-not-allowed disabled:text-slate-300 disabled:hover:bg-white"
                        >
                          <ChevronRight className={`h-3.5 w-3.5 transition-transform ${isSubmenuOpen ? "rotate-90" : ""}`} />
                        </button>
                      </div>
                    </div>
                  );
                }
                return (
                  <button
                    key={item.key}
                    type="button"
                    disabled={item.disabled}
                    onMouseEnter={() => {
                      cancelSubmenuCloseTimer();
                      setOpenSubmenuKey(null);
                    }}
                    onClick={() => {
                      setMenuOpen(false);
                      if (!item.disabled) {
                        dispatchEntryAction(item.key, context, item.loanType, item.mode, item.productType);
                      }
                    }}
                    className="flex w-full items-center px-3 py-2 text-left text-sm text-slate-700 hover:bg-slate-50 disabled:cursor-not-allowed disabled:text-slate-300 disabled:hover:bg-white"
                  >
                    {item.label}
                  </button>
                );
              })}
            </div>,
            document.body,
          )
        : null}
      {menuOpen && openSubmenuAction && typeof document !== "undefined"
        ? createPortal(
            <div
              ref={submenuRef}
              className="min-w-[150px] rounded-[12px] border border-slate-200 bg-white py-1 shadow-[0_12px_32px_rgba(15,23,42,0.16)]"
              data-menu-open="true"
              style={submenuStyle ?? { position: "fixed", top: -9999, left: -9999, zIndex: 9999 }}
              onMouseEnter={cancelSubmenuCloseTimer}
              onMouseLeave={scheduleSubmenuClose}
            >
              {openSubmenuAction.children?.map((child) => (
                <button
                  key={`${openSubmenuAction.key}:${child.key}:${child.loanType ?? child.mode ?? child.productType ?? "default"}`}
                  type="button"
                  disabled={child.disabled}
                  onClick={() => {
                    setMenuOpen(false);
                    if (!child.disabled) {
                      dispatchEntryAction(
                        child.key,
                        context,
                        child.loanType,
                        child.mode,
                        child.productType,
                      );
                    }
                  }}
                  className="flex w-full items-center whitespace-nowrap px-3 py-2 text-left text-sm text-slate-700 hover:bg-slate-50 disabled:cursor-not-allowed disabled:text-slate-300 disabled:hover:bg-white"
                >
                  {child.label}
                </button>
              ))}
            </div>,
            document.body,
          )
        : null}
    </div>
  );
}
