"use client";

import { canRefreshCurrentRoute, replaceCurrentRouteUrl } from "@/lib/client/route-url-sync";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useRouter } from "next/navigation";

import { BasicDetailBatchDeleteMessage, BasicDetailSelectionProvider, type BasicDetailBatchCategoryOption } from "@/components/BasicDetailSelection";
import { DetailTablePaginationControls } from "@/components/DetailTablePaginationControls";
import { DetailViewClient, type DetailEntry } from "@/components/DetailViewClient";
import { TopStatusCard, useTopStatusVisibility } from "@/components/TopStatusCard";
import type { BatchReplaceField } from "@/lib/client/batchReplaceEntries";
import { withoutBasePath } from "@/lib/base-path";
import { CREDIT_BILL_DETAIL_SELECTION_EVENT, type CreditBillDetailSelectionDetail } from "@/lib/client/creditBillDetailSelection";
import { useI18n } from "@/lib/i18n";
import { useDetailPagination, type DetailRowsMode } from "@/lib/client/use-detail-pagination";
import { FINANCE_DATA_CHANGED_EVENT, financeChangeNeedsRowRefresh, type FinanceDataChangedDetail } from "@/lib/client/refresh";
import { creditBillDetailCache, type CreditBillDetailData } from "@/lib/client/credit-bill-detail-cache";
import {
  DETAIL_PAGE_SIZE_OPTIONS,
  clampDetailPage as clampPage,
  normalizeDetailPageSize,
  readStoredDetailPreference,
  writeStoredDetailPreference,
} from "@/lib/detail-pagination-preference";

type CreditBillDetailPanelProps = {
  householdId: string;
  accountId: string;
  reorderAccountIds?: string[];
  /** 账单账户组（合并账单时是多张卡）；流入 / 流出按它判定，与「账单统计」同口径。 */
  billAccountIds?: string[];
  showCardColumn?: boolean;
  entries: DetailEntry[];
  initialPage: number;
  initialPageSize: number;
  initialDetailAll: boolean;
  initialAutoFit?: boolean;
  resetKey: string;
  selectedBillMonth: string;
  title: ReactNode;
  /** 账户单元格的显示来源，应为全量账户（按「账户显示格式」渲染标签与 hover）。 */
  accountOptions: Array<{ id: string; label: string; listLabel?: string | null; selectorLabel?: string | null; fullLabel?: string | null; title?: string | null; hoverTitle?: string | null; tableHoverTitle?: string | null; kind?: string | null; liabilityDirection?: string | null; numberMasked?: string | null; isSettlementAccount?: boolean | null }>;
  /** 批量替换账户下拉的选项；缺省时沿用 `accountOptions`。 */
  batchReplaceAccountOptions?: Array<{ id: string; label: string; subLabel?: string | null; listLabel?: string | null; title?: string | null }>;
  categoryOptions?: BasicDetailBatchCategoryOption[];
  tagOptions?: BasicDetailBatchCategoryOption[];
  investmentProductTypeByAccountId: Record<string, string | undefined | null>;
};

const CREDIT_BILL_BATCH_REPLACE_FIELDS: BatchReplaceField[] = [
  "date",
  "postedAt",
  "type",
  // 界面是「流入 / 流出」两列，批量修改也只给这两个字段，不再混入「金额」。
  "inflow",
  "outflow",
  "viewAccount",
  "toAccount",
  "categoryId",
  "institution",
  "tagId",
  "appendTagId",
  "remark",
];

type CreditBillDetailPayload = {
  ok?: boolean;
  error?: string;
  data?: {
    billMonth?: string;
    showAllDetails?: boolean;
    totalCount?: number;
    entries?: DetailEntry[];
    cycle?: {
      statementMonth?: string;
      periodLabel?: string;
      isCurrentCycle?: boolean;
    } | null;
  };
};

export function CreditBillDetailPanel({
  householdId,
  accountId,
  reorderAccountIds,
  billAccountIds,
  showCardColumn = false,
  entries,
  initialPage,
  initialPageSize,
  initialDetailAll,
  initialAutoFit = true,
  resetKey,
  selectedBillMonth,
  title,
  accountOptions,
  batchReplaceAccountOptions,
  categoryOptions = [],
  tagOptions = [],
  investmentProductTypeByAccountId,
}: CreditBillDetailPanelProps) {
  const router = useRouter();
  const { t } = useI18n();
  const normalizedInitialPageSize = normalizeDetailPageSize(initialPageSize);
  const [localEntries, setLocalEntries] = useState(entries);
  const [isSwitchLoading, setIsSwitchLoading] = useState(false);
  const [clientTitle, setClientTitle] = useState(title);
  const [clientSelectedBillMonth, setClientSelectedBillMonth] = useState(selectedBillMonth);
  const [clientScopeKey, setClientScopeKey] = useState(resetKey || `${accountId}:credit-bill-detail`);
  const propScopeKey = resetKey || `${accountId}:credit-bill-detail`;
  const scopeKey = clientScopeKey;
  const lastScopeKeyRef = useRef<string | null>(null);
  const selectionFetchSeqRef = useRef(0);
  // 页码 / 每页行数 / 全部只有一个状态点：初值来自服务端 props，之后换账户、
  // 换账单月都走 `replace`，用户操作走 `select` / `showAll` / `restoreFit`。
  // URL 与 cookie 是它的镜像，只在下面这一处写。
  const billPager = useDetailPagination({
    scopeKey: propScopeKey,
    rowCount: localEntries.length,
    initial: {
      mode: initialDetailAll ? "all" : initialAutoFit ? "fit" : "manual",
      rows: normalizedInitialPageSize,
      page: initialPage,
    },
    onPersist: (state, safePage) => {
      const url = new URL(window.location.href);
      url.searchParams.set("view", "bill");
      url.searchParams.set("pageSize", String(state.rows));
      if (state.mode === "all") {
        url.searchParams.set("detailAll", "1");
        url.searchParams.delete("detailPage");
      } else {
        url.searchParams.delete("detailAll");
        url.searchParams.set("detailPage", String(safePage));
      }
      // 「全部」不改变行数来源：进入前是自适应，退出 / 刷新后仍是自适应，不能被
      // 冻结成当时量到的那个数字（11/14 行）当成手选值；进入前的来源丢了（整页
      // 直接落在全部口径）时传 undefined，由写入口保留上一次的值。
      const autoFitSource = state.mode === "fit"
        ? true
        : state.mode === "all"
          ? (state.beforeAll ? state.beforeAll.mode === "fit" : undefined)
          : false;
      // 「全部」和 40 / 80 / 自适应一样是账户级的每页行数选择：切账单月、编辑保存、
      // 刷新页面都要保持「全部」，不能只在「所有账单明细」口径里才算数。
      writeStoredDetailPreference(accountId, state.rows, state.mode === "all", safePage, autoFitSource);
      const nextHref = `${url.pathname}${url.search}${url.hash}`;
      const currentHref = `${window.location.pathname}${window.location.search}${window.location.hash}`;
      if (nextHref !== currentHref) replaceCurrentRouteUrl(nextHref);
    },
  });
  const { replace: replaceBillPagination } = billPager;

  useEffect(() => {
    selectionFetchSeqRef.current += 1;
    setIsSwitchLoading(false);
    setLocalEntries(entries);
    setClientTitle(title);
    setClientSelectedBillMonth(selectedBillMonth);
    setClientScopeKey(propScopeKey);
    if (lastScopeKeyRef.current !== propScopeKey) {
      lastScopeKeyRef.current = propScopeKey;
      // 挂载与换作用域都按账户落地偏好对齐一次。批量修改后整页刷新（RSC 重渲染）
      // 会用服务端 props 重挂这个面板：服务端 cookie 里没有这个账户的落地值
      // （上限 16 个作用域、超 4KB 会被挤掉）时初值退回默认行数，「全部」就被
      // 打回 40。cookie 缺失时客户端 sessionStorage/localStorage 里还有一份，
      // 这里必须补读，否则用户选的行数只在「换账户」时生效、刷新后就丢。
      const storedPreference = readStoredDetailPreference(accountId);
      const nextPageSize = storedPreference?.pageSize ?? normalizedInitialPageSize;
      // 「全部」也是账户级行数选择：具体账单月同样按偏好恢复，不再按 scope 是否
      // 「所有账单明细」区分（否则具体月里选「全部」编辑保存后就被打回分页）。
      const nextDetailAll = storedPreference?.detailAll ?? initialDetailAll;
      const nextTotalPages = Math.max(1, Math.ceil(entries.length / nextPageSize));
      replaceBillPagination({
        mode: nextDetailAll ? "all" : (storedPreference?.autoFit ?? initialAutoFit) ? "fit" : "manual",
        rows: nextPageSize,
        page: nextDetailAll ? 1 : clampPage(storedPreference?.detailPage ?? initialPage, nextTotalPages),
      });
    }
  }, [accountId, entries, initialAutoFit, initialDetailAll, initialPage, normalizedInitialPageSize, propScopeKey, replaceBillPagination, selectedBillMonth, title]);

  useEffect(() => {
    const handleSelection = (event: Event) => {
      const detail = (event as CustomEvent<CreditBillDetailSelectionDetail>).detail;
      if (!detail?.accountId || detail.accountId !== accountId) return;
      const billMonth = detail.billMonth || "all";
      // 明细范围币种：汇总行不传（整期），人民币行 "CNY"，外币行该币种。
      const scopeCurrency = (detail.currency ?? "").toUpperCase();
      const seq = ++selectionFetchSeqRef.current;
      // 账单月切换（含「所有账单明细」的 all）统一走客户端取数换表格：
      // URL 已由发起方用 replaceCurrentRouteUrl 记好，这里不再 router.replace ——
      // 那是 RSC 导航，会把整页（汇总、侧栏、统计）重跑一遍。
      // /api/v1/bill/details 本身支持 billMonth=all，返回的就是整份账单明细。
      const scope = { householdId, accountId, billMonth, currency: scopeCurrency, accountIds: billAccountIds ?? [accountId] };
      const cached = creditBillDetailCache.read(scope);
      setIsSwitchLoading(!cached);
      const request = cached
        ? Promise.resolve(cached)
        : creditBillDetailCache.load(scope, async () => {
            const params = new URLSearchParams({ accountId, billMonth });
            if (scopeCurrency) params.set("currency", scopeCurrency);
            const response = await fetch(`/api/v1/bill/details?${params.toString()}`, { cache: "no-store" });
            const payload = await response.json().catch(() => null) as CreditBillDetailPayload | null;
            if (!response.ok || !payload?.ok) {
              throw new Error(payload?.error ?? t("basicDetail.loadFailed"));
            }
            const data = payload.data ?? {};
            const value: CreditBillDetailData = {
              ...data,
              billMonth,
              showAllDetails: data.showAllDetails ?? billMonth === "all",
              entries: Array.isArray(data.entries) ? data.entries : [],
              totalCount: data.totalCount ?? 0,
            };
            return value;
          });
      request
        .then((data) => {
          if (!data || seq !== selectionFetchSeqRef.current) return;
          const nextEntries = data.entries;
          const storedPreference = readStoredDetailPreference(accountId);
          const nextPageSize = storedPreference?.pageSize ?? billPager.rows;
          // 「全部」属于账户级行数选择：切账单月不改变它，和手选 40 / 80 一样保持。
          const nextDetailAll = storedPreference?.detailAll ?? initialDetailAll;
          const nextTotalPages = Math.max(1, Math.ceil(nextEntries.length / nextPageSize));
          const nextMode: DetailRowsMode = nextDetailAll
            ? "all"
            : (storedPreference?.autoFit ?? billPager.autoFit)
              ? "fit"
              : "manual";
          const nextPage = nextDetailAll ? 1 : clampPage(storedPreference?.detailPage ?? 1, nextTotalPages);
          setLocalEntries(nextEntries);
          setClientSelectedBillMonth(billMonth === "all" ? "" : billMonth);
          replaceBillPagination({ mode: nextMode, rows: nextPageSize, page: nextPage });
          // 记账单月 / 切回所有账单明细：这是「换了一份账单」，不是用户重设了每页行数。
          // 行数来源（自适应 / 手选 / 全部）属于这个账户，切月不改变它。
          // 「全部」时 autoFit 来源由写入口保留上一次的值（退出全部后回到原来源）。
          // 同时把地址栏对齐：URL 里留着 detailAll=1（旧口径）会让刷新后服务端仍按
          // 「全部」算页大小，且 pageSize 是上一份口径的落地值。
          writeStoredDetailPreference(
            accountId,
            nextPageSize,
            nextDetailAll,
            nextPage,
            nextMode === "all" ? undefined : nextMode === "fit",
          );
          const nextUrl = new URL(window.location.href);
          nextUrl.searchParams.set("view", "bill");
          nextUrl.searchParams.set("pageSize", String(nextPageSize));
          if (nextDetailAll) {
            nextUrl.searchParams.set("detailAll", "1");
            nextUrl.searchParams.delete("detailPage");
          } else {
            nextUrl.searchParams.delete("detailAll");
            nextUrl.searchParams.set("detailPage", String(nextPage));
          }
          const nextHref = withoutBasePath(`${nextUrl.pathname}${nextUrl.search}${nextUrl.hash}`);
          const currentHref = withoutBasePath(`${window.location.pathname}${window.location.search}${window.location.hash}`);
          if (nextHref !== currentHref) replaceCurrentRouteUrl(nextHref);
          setClientScopeKey(`${accountId}:${billMonth}:${scopeCurrency || "all"}:credit-bill-detail`);
          // 标题标注明细口径：汇总行=整期全部，人民币行/外币行带币种短名。
          const currencyKey = `entityForm.currency.${scopeCurrency.toLowerCase()}`;
          const currencyText = scopeCurrency ? (t(currencyKey) === currencyKey ? scopeCurrency : t(currencyKey)) : "";
          const currencySuffix = currencyText ? ` · ${currencyText.replace(new RegExp(`\\s*${scopeCurrency}$`, "i"), "").trim() || scopeCurrency}` : "";
          if (data.showAllDetails) {
            setClientTitle(`${t("creditBill.allDetails")}${currencySuffix}`);
          } else {
            const cycle = data.cycle;
            const statementMonth = cycle?.statementMonth || billMonth;
            setClientTitle(`${t("creditBill.detailTitleWithMonth", { month: statementMonth })}${currencySuffix}`);
          }
        })
        .catch((error) => {
          if (seq !== selectionFetchSeqRef.current) return;
          console.error("Load credit bill details failed:", error);
          if (canRefreshCurrentRoute()) router.replace(detail.href, { scroll: false });
        })
        .finally(() => {
          if (seq === selectionFetchSeqRef.current) setIsSwitchLoading(false);
        });
    };
    window.addEventListener(CREDIT_BILL_DETAIL_SELECTION_EVENT, handleSelection as EventListener);
    return () => {
      selectionFetchSeqRef.current += 1;
      window.removeEventListener(CREDIT_BILL_DETAIL_SELECTION_EVENT, handleSelection as EventListener);
    };
  }, [householdId, accountId, billAccountIds, billPager.autoFit, billPager.rows, initialDetailAll, replaceBillPagination, router, t]);

  useEffect(() => {
    const handleFinanceChange = (event: Event) => {
      const detail = (event as CustomEvent<FinanceDataChangedDetail>).detail ?? {};
      if (detail?.reason === "bill-override" || detail?.reason === "bill-override-reset") return;
      if (!financeChangeNeedsRowRefresh(detail)) return;
      const accountIds = detail?.accountIds ?? [];
      const scopeAccountIds = [accountId, ...(billAccountIds ?? [])];
      if (accountIds.length > 0 && !scopeAccountIds.some((id) => accountIds.includes(id))) return;
      selectionFetchSeqRef.current += 1;
      setIsSwitchLoading(false);
      // The bill-month selector uses the browser history API for a lightweight
      // client-side switch. Refreshing through the router alone can therefore
      // use an older router URL and fall back to an empty/current bill scope.
      // Re-submit the URL currently visible in the address bar so the selected
      // bill month remains part of the server-render request.
      // The address bar already carries the fnOS gateway prefix, and
      // router.replace() adds basePath itself -- without the strip a saving
      // entry on the credit-card page navigated to /app/mmh/app/mmh?... (404).
      const currentHref = withoutBasePath(
        `${window.location.pathname}${window.location.search}${window.location.hash}`,
      );
      // A background refresh while /settings is still compiling would submit
      // the OLD dashboard URL through the router and cancel that navigation.
      if (canRefreshCurrentRoute()) router.replace(currentHref, { scroll: false });
    };
    window.addEventListener(FINANCE_DATA_CHANGED_EVENT, handleFinanceChange);
    return () => window.removeEventListener(FINANCE_DATA_CHANGED_EVENT, handleFinanceChange);
  }, [accountId, billAccountIds, router]);

  const pageEntries = billPager.slice(localEntries);

  const showAllBillDetails = () => {
    if (!clientSelectedBillMonth) return;
    const url = new URL(window.location.href);
    url.searchParams.set("view", "bill");
    url.searchParams.set("billMonth", "all");
    // Same double-prefix trap as above: url.pathname comes from the address bar.
    const href = withoutBasePath(`${url.pathname}${url.search}${url.hash}`);
    replaceCurrentRouteUrl(href);
    window.dispatchEvent(
      new CustomEvent(CREDIT_BILL_DETAIL_SELECTION_EVENT, {
        detail: { accountId, billMonth: "all", href },
      }),
    );
  };

  const tableResetKey = scopeKey;
  /** 顶部中央状态槽（与后台任务提示同一个位置）：条数 / 加载状态挂在那里，不进表头。 */
  const [topStatusHost, setTopStatusHost] = useState<HTMLElement | null>(null);
  useEffect(() => {
    setTopStatusHost(document.getElementById("mmh-top-status-slot"));
  }, []);
  const topStatusVisible = useTopStatusVisibility(isSwitchLoading, String(localEntries.length));

  return (
    <BasicDetailSelectionProvider resetKey={scopeKey}>
      <div className="panel-surface flex h-full min-h-0 flex-col overflow-hidden">
        <BasicDetailBatchDeleteMessage />
        {topStatusHost && topStatusVisible ? createPortal((
          <TopStatusCard
            title={clientTitle}
            message={`${t("creditBillDetail.recordCount", { count: localEntries.length })}${isSwitchLoading ? t("basicDetail.loadingSuffix") : ""}`}
            status={isSwitchLoading ? "running" : "done"}
            percent={isSwitchLoading ? 0 : 100}
          />
        ), topStatusHost) : null}
        <DetailViewClient
          accountId={accountId}
          isInvestAccount={false}
          initialEntries={pageEntries}
          accountOptions={accountOptions}
          batchReplaceAccountOptions={batchReplaceAccountOptions}
          categoryOptions={categoryOptions}
          tagOptions={tagOptions}
          investmentProductTypeByAccountId={investmentProductTypeByAccountId}
          showAccountColumn={showCardColumn}
          accountColumnLabel={t("creditBillDetail.accountNo")}
          accountColumnMode="cardLast4"
          accountColumnDefaultHidden
          relatedAccountDefaultHidden
          showRunningBalance={false}
          // 信用卡账单明细复选时同样允许「对账」锁定；卡族可能含多币种子户，
          // 不传单一上下文账户，由服务端按每行自己的账户计算本行事后余额。
          reconcileEnabled
          reconcileContextAccountId={null}
          reorderAccountIds={reorderAccountIds}
          billFlowAccountIds={billAccountIds}
          storageKey="mmh_credit_bill_detail_table_v1"
          resetKey={tableResetKey}
          refreshOnGlobalEvent={false}
          toolbarMode="custom"
          batchReplaceFields={CREDIT_BILL_BATCH_REPLACE_FIELDS}
          onRowsFitChange={billPager.autoFit ? billPager.fit : undefined}
          toolbarTitle={clientTitle}
          toolbarRightContent={
            <div className="flex min-w-0 flex-wrap items-center justify-end gap-2 text-xs text-slate-500 tabular-nums">
              <button
                type="button"
                onClick={showAllBillDetails}
                disabled={!clientSelectedBillMonth}
                className={`inline-flex h-7 items-center rounded-md border px-2 text-xs ${
                  clientSelectedBillMonth
                    ? "border-slate-200 bg-white text-slate-700 hover:bg-slate-50"
                    : "border-blue-300 bg-blue-50 text-blue-700"
                }`}
              >
                {t("creditBill.showAllDetails")}
              </button>
              <DetailTablePaginationControls pager={billPager} pageSizeOptions={DETAIL_PAGE_SIZE_OPTIONS} />
            </div>
          }
          emptyText={t("detail.empty")}
        />
      </div>
    </BasicDetailSelectionProvider>
  );
}
