"use client";
import { ModalLayer } from "@/components/ModalLayer";

import { useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { ChevronDown, Download, FileSpreadsheet, MailSearch, Upload } from "lucide-react";
import { CreditBillMailImportDialog, prefetchMailImportPanel } from "@/components/CreditBillMailImportButton";
import { DateStepper } from "@/components/DateStepper";
import { FundImportPreviewDialog, type FundImportDialogContext } from "@/components/FundImportPreviewDialog";
import { StatementImportPreviewDialog, type StatementImportPreviewItem } from "@/components/StatementImportPreviewDialog";
import { ImportPreviewTabs } from "@/components/ImportPreviewTabs";
import { SimpleModal } from "@/components/SimpleModal";
import { StockImportPreviewDialog, type StockImportDialogContext, type StockImportUploadItem } from "@/components/StockImportPreviewDialog";
import { dispatchFinanceDataChanged } from "@/lib/client/refresh";
import { parseFlexibleDateToYmd } from "@/lib/date-utils";
import {
  dropTemplateSampleRows,
  findTemplateGuideTitleRowIndex,
  findTemplateSampleColumnIndex,
  rowsBeforeTemplateGuide,
} from "@/lib/import-template-sample";
import { useI18n } from "@/lib/i18n";
import {
  STATEMENT_IMPORT_FIELD_HEADERS,
  buildStatementImportFieldHeaders,
  createStatementHeaderReader,
} from "@/lib/statement/header-catalog";
import {
  alignStatementRecognitionToLedger,
  type StatementHistoricalCategorySample,
} from "@/lib/statement/import-normalization";
import {
  hasImportableStatementRows,
  normalizeStatementExcelParsedItems,
  parseStatementExcelFile,
  parseStatementTemplateRows,
  readStatementWorkbookRowsAndText,
} from "@/lib/statement/excel-preview";
import { convertCaizhiFundImportFile } from "@/lib/statement/caizhi-template";
import { readStatementSheetRows } from "@/lib/statement/statement-sheet-reader";
import { routeAlipayFundBill } from "@/lib/statement/alipay-fund-bill";
import { excludeFundTradeRows } from "@/lib/statement/fund-trade-split";

/**
 * 手持设备上隐藏导入导出入口的类名（唯一写入点，四处入口共用）。
 *
 * 判据是**设备**而不是宽度：`@media (pointer: coarse)` 只在主指针是手指（手机 / 平板 /
 * PWA standalone）时命中，与屏幕宽度无关 —— iPhone 横屏 844~932px 依然隐藏，桌面窗口
 * 拖到 700px 也不会误伤（鼠标是 `fine`）。带触摸屏的笔记本主指针仍是鼠标，同上。
 */
export const HANDSET_HIDDEN_CLASS = "pointer-coarse:hidden";

type ViewExcelImportExportItem = {
  label: string;
  href?: string;
  download?: string;
  onClick?: () => void;
  /** 条件未满足时置灰占位，让入口始终可见。 */
  disabled?: boolean;
};

type ExportCellValue = string | number | boolean | null | undefined;

type ViewExcelImportMailImportSpec = {
  accountId?: string;
  accountName: string;
};

type ViewExcelRangeExportScope = {
  key: string;
  label: string;
  /** 该范围固定的日期区间（如当前账单周期）；设置后弹层日期不可改。 */
  fixedDateRange?: { start: string; end: string };
  defaultDateRange?: { start: string; end: string };
  loadDefaultDateRange?: () => Promise<{ start: string; end: string } | null>;
  rows?: ExportCellValue[][];
  filename?: string;
  loadRows?: (range: { start: string; end: string }) => Promise<ExportCellValue[][]>;
};

type ViewExcelRangeExportSpec = {
  rows: ExportCellValue[][];
  /** 菜单项文案；缺省为「导出 EXCEL 表」。 */
  label?: string;
  filename: string;
  sheetName?: string;
  title?: string;
  description?: string;
  dateColumnIndex?: number;
  /** 导出范围选项（如「当前账单 / 全部」）；提供时弹层显示范围选择。 */
  scopeOptions?: ViewExcelRangeExportScope[];
  defaultScope?: string;
  /** 是否在弹层显示日期范围（默认 true）；仅按范围导出的场景可关掉。 */
  showDateRange?: boolean;
  /**
   * 弹窗里交易日期范围的初值。
   *
   * 必须是**视图内最早 / 最晚一条记录**，不能从 `rows` 推：`rows` 是表格当前显示
   * 的那部分（分页 / 显示范围都会裁掉），拿它当初值就等于「只导出眼前这一段」。
   * 缺省时才回退到 `rows` 的跨度。
   */
  defaultDateRange?: { start: string; end: string };
  /**
   * 弹窗打开时现取一次整份视图边界。`defaultDateRange` 可能还没算出来，
   * 这时绝不能退回 `rows`（它可能已被分页 / 时间轴 / 表头筛选裁过）。
   */
  loadDefaultDateRange?: () => Promise<{ start: string; end: string } | null>;
  /**
   * 按用户选的区间向服务端重新取数（含表头）。
   *
   * 有它时导出内容不再受表格显示范围 / 分页 / 表头筛选限制：用户选的是
   * 「账户或视图 × 交易日期范围」，导出的就是那个区间里整份明细。
   */
  loadRows?: (range: { start: string; end: string }) => Promise<ExportCellValue[][]>;
};

type ViewExcelImportMenuButtonBaseProps = {
  exportItems?: ViewExcelImportExportItem[];
  className?: string;
  dataBasicDetailImport?: boolean;
  mailImport?: ViewExcelImportMailImportSpec;
  excelExport?: ViewExcelRangeExportSpec;
  /** 当前视图账户类型（用于区分信用卡模板，账户名不含「信用卡」时也能识别）。 */
  accountKind?: string | null;
};

type ViewExcelImportMenuButtonProps =
  | ({
      kind: "normal";
      accountId: string;
      accountName: string;
      /**
       * 模板示例行里的账户写法（所有人·机构·尾号/名称·类型）。
       * 导入匹配器按这几段展开候选，只写裸名时同名账户（不同人 / 不同机构）会匹配不上。
       */
      accountExportLabel?: string;
    } & ViewExcelImportMenuButtonBaseProps)
  | ({
      kind: "fund";
      accountId: string;
      fundAccountName: string;
      fundAccountExportLabel?: string;
      fundCode?: string;
      fundName?: string;
      /** 当前投资账户的产品类型（wealth/advisor 走理财模板，其余走基金模板）。 */
      fundProductType?: string | null;
    } & ViewExcelImportMenuButtonBaseProps)
  | ({
      kind: "stock";
      accountId: string;
      stockAccountName: string;
      stockAccountExportLabel?: string;
    } & ViewExcelImportMenuButtonBaseProps);

type TranslateFn = (key: string, params?: Record<string, string | number>) => string;

/** 字段填写范围里的一个取值；gloss 会写在说明列做补充说明。 */
type TemplateGuideValue = {
  value: string;
  gloss?: string;
};

type TemplateGuideRow = {
  /** 与表头一致的字段显示名 */
  label: string;
  /** 填写范围；有值时每个取值单独占一行 */
  values?: TemplateGuideValue[];
  /** 说明文字；不要重复写「必填 / 选填」，模板会自动补前缀 */
  note: string;
  /** 必填字段：表头与说明区字段名标红 */
  required?: boolean;
  /** 用特殊颜色突出该字段（如总费用，突出其覆盖其他费用的行为） */
  highlight?: boolean;
};

type TemplateSpec = {
  filename: string;
  sheetName: string;
  headers: string[];
  requiredHeaderIndexes?: number[];
  /** 突出字段的表头列索引（用特殊颜色标记，提醒用户注意） */
  highlightHeaderIndexes?: number[];
  /** 示例数据，导出时样板行列填「是」，导入时会被跳过 */
  sampleRows: string[][];
  /** 说明区里除了通用提示外的补充说明，每条一行 */
  introNotes: string[];
  guideRows: TemplateGuideRow[];
};

const NORMAL_HEADER_KEYS = [
  "detail.column.date",
  "detail.column.postedAt",
  "viewImport.activityType",
  "detail.column.outflow",
  "detail.column.inflow",
  "viewImport.account",
  "viewImport.counterAccount",
  "detail.column.category",
  "detail.column.counterparty",
  "detail.column.tags",
  "detail.column.remark",
] as const;
const FUND_HEADER_KEYS = [
  "detail.column.date",
  "viewImport.fundSubtype",
  "viewImport.cashAccount",
  "viewImport.fundAccount",
  "viewImport.fundCode",
  "viewImport.amount",
  "viewImport.feeRate",
  "viewImport.fee",
  "viewImport.nav",
  "viewImport.units",
  "viewImport.navDate",
  "detail.column.postedAt",
  "detail.column.tags",
  "detail.column.remark",
] as const;
const WEALTH_HEADER_KEYS = [
  "detail.column.date",
  "viewImport.wealthSubtype",
  "viewImport.cashAccount",
  "viewImport.wealthAccount",
  "viewImport.wealthProductName",
  "fundShell.amount.wealth",
  "viewImport.feeRate",
  "viewImport.fee",
  "viewImport.wealthNav",
  "viewImport.units",
  "viewImport.wealthNavDate",
  "detail.column.postedAt",
  "detail.column.tags",
  "detail.column.remark",
] as const;
const STOCK_HEADER_KEYS = [
  "detail.column.date",
  "stockTx.settleDateLabel",
  "viewImport.stockAccount",
  "depositShell.colAction",
  "reports.stock.market",
  "stockTx.stockCodeLabel",
  "stockHoldingReport.colQuantity",
  "stockPanel.colPrice",
  "stockPanel.colGrossAmount",
  "stockTx.netAmountLabel",
  "viewImport.bankAccount",
  "stockPanel.colFee",
  "stockFee.feeType.commission",
  "stockFee.feeType.stamp_tax",
  "stockFee.feeType.transfer_fee",
  "stockFee.feeType.exchange_fee",
  "stockFee.feeType.regulatory_fee",
  "stockFee.feeType.other",
  "detail.column.tags",
  "detail.column.remark",
] as const;

type StockImportItem = StockImportUploadItem;
type StockImportHeaderField = Exclude<keyof StockImportItem, "rawText" | "stockName" | "stockAccountId" | "accountId" | "bankAccountId" | "cashAccountId" | "exchange">;

type ImportCategoryOption = {
  name: string;
  type: string;
};

function localizedHeaders(keys: readonly string[], t: TranslateFn) {
  return keys.map((key) => t(key));
}

function templateFor(props: ViewExcelImportMenuButtonProps, t: TranslateFn): TemplateSpec {
  if (props.kind === "stock") {
    // 模板是通用教学样板，示例行一律用虚构账户（张三…），不输出当前真实账户/所有人/机构等敏感信息。
    const stockAccountSample = t("viewImport.sampleAccountStock");
    return {
      filename: `${t("viewImport.stockTemplateFile")}.xlsx`,
      sheetName: t("viewImport.sheetStockTransactions"),
      headers: localizedHeaders(STOCK_HEADER_KEYS, t),
      requiredHeaderIndexes: [0, 2, 3, 5, 6],
      highlightHeaderIndexes: [6, 7, 8, 9, 11, 12, 13, 14, 15, 16, 17],
      introNotes: [t("viewImport.notesIntroStock"), t("viewImport.notesRecognitionStock")],
      sampleRows: [
        ["2026-06-08", "2026-06-08", stockAccountSample, t("stockPanel.action.buy"), "CN_SH", "600519", "100", "1580.00", "", "", "", "5.00", "3.00", "", "1.00", "0.50", "0.50", "", t("viewImport.sampleTagInvest"), t("viewImport.sampleRemarkStockBuy")],
        ["2026-06-20", "2026-06-20", stockAccountSample, t("stockPanel.action.sell"), "CN_SZ", "000001", "50", "12.00", "", "", "", "10.00", "3.00", "", "1.00", "0.50", "0.50", "5.00", "", t("viewImport.sampleRemarkStockSell")],
        ["2026-06-25", "2026-06-25", stockAccountSample, t("viewImport.stockActionBankTransfer"), "", "", "", "", "10000.00", "", t("viewImport.sampleStockBankAccount"), "", "", "", "", "", "", "", "", t("viewImport.sampleRemarkStockTransferIn")],
        ["2026-06-30", "2026-06-30", stockAccountSample, t("stockPanel.action.dividend"), "CN_SH", "600519", "", "", "300.00", "300.00", "", "", "", "", "", "", "", "", "", t("viewImport.sampleRemarkStockDividend")],
      ],
      guideRows: [
        { label: t("detail.column.date"), note: t("viewImport.notesDate"), required: true },
        { label: t("stockTx.settleDateLabel"), note: t("viewImport.notesStockSettleDate") },
        { label: t("viewImport.stockAccount"), note: t("viewImport.notesStockAccount"), required: true },
        {
          label: t("depositShell.colAction"),
          note: t("viewImport.notesStockAction"),
          required: true,
          values: [
            { value: t("stockPanel.action.buy") },
            { value: t("stockPanel.action.sell") },
            { value: t("stockPanel.action.dividend") },
            { value: t("stockPanel.action.bonus_share") },
            { value: t("stockPanel.action.split_share") },
            { value: t("stockPanel.action.merge_share") },
            { value: t("stockPanel.action.fee_adjustment") },
            { value: t("stockPanel.action.tax_adjustment") },
            { value: t("stockPanel.action.tax_refund") },
            { value: t("viewImport.stockActionBankTransfer") },
          ],
        },
        {
          label: t("reports.stock.market"),
          note: t("viewImport.notesStockMarket"),
          values: [
            { value: "CN_SH", gloss: t("stockFee.scope.CN_SH") },
            { value: "CN_SZ", gloss: t("stockFee.scope.CN_SZ") },
            { value: "CN_BJ", gloss: t("stockFee.scope.CN_BJ") },
            { value: "CN", gloss: t("viewImport.stockMarketGloss.auto") },
            { value: "HK", gloss: t("viewImport.stockMarketGloss.hk") },
            { value: "US", gloss: t("viewImport.stockMarketGloss.us") },
          ],
        },
        { label: t("stockTx.stockCodeLabel"), note: t("viewImport.notesStockCode"), required: true },
        { label: t("stockHoldingReport.colQuantity"), note: t("viewImport.notesStockQuantity"), required: true, highlight: true },
        { label: t("stockPanel.colPrice"), note: t("viewImport.notesStockPrice"), highlight: true },
        { label: t("stockPanel.colGrossAmount"), note: t("viewImport.notesStockAmount"), highlight: true },
        { label: t("stockTx.netAmountLabel"), note: t("viewImport.notesStockNetAmount"), highlight: true },
        { label: t("viewImport.bankAccount"), note: t("viewImport.notesStockBankAccount") },
        { label: t("stockPanel.colFee"), note: t("viewImport.notesStockFees"), highlight: true },
        { label: t("stockFee.feeType.commission"), note: t("viewImport.notesStockFeeComponent") },
        { label: t("stockFee.feeType.stamp_tax"), note: t("viewImport.notesStockFeeComponent") },
        { label: t("stockFee.feeType.transfer_fee"), note: t("viewImport.notesStockFeeComponent") },
        { label: t("stockFee.feeType.exchange_fee"), note: t("viewImport.notesStockFeeComponent") },
        { label: t("stockFee.feeType.regulatory_fee"), note: t("viewImport.notesStockFeeComponent") },
        { label: t("stockFee.feeType.other"), note: t("viewImport.notesStockFeeComponent") },
        { label: t("detail.column.tags"), note: t("viewImport.notesTags") },
        { label: t("detail.column.remark"), note: t("viewImport.notesRemark") },
      ],
    };
  }

  if (props.kind === "fund") {
    // 模板是通用教学样板，示例行一律用虚构账户/示例基金代码，不输出当前真实账户与持仓信息。
    const fundAccountSample = props.fundProductType === "wealth" || props.fundProductType === "advisor"
      ? t("viewImport.sampleAccountWealth")
      : t("viewImport.sampleAccountFund");
    const fundCode = "000001";
    const isWealthTemplate = props.fundProductType === "wealth" || props.fundProductType === "advisor";
    if (isWealthTemplate) {
      return {
        filename: `${t("viewImport.wealthTemplateFile")}.xlsx`,
        sheetName: t("viewImport.sheetWealthTransactions"),
        headers: localizedHeaders(WEALTH_HEADER_KEYS, t),
        requiredHeaderIndexes: [0, 1, 2, 3, 4, 5],
        introNotes: [t("viewImport.notesIntroWealth"), t("viewImport.notesRecognitionWealth")],
        sampleRows: [
          ["2026-06-03", t("viewImport.fundActionBuy"), t("viewImport.sampleAccountDebit"), fundAccountSample, t("viewImport.sampleWealthProduct"), "1000.00", "1", "", "1.0000", "1000.00", "2026-06-04", "2026-06-04", t("viewImport.sampleTagWealth"), ""],
          ["2026-06-10", t("viewImport.fundActionRedeem"), t("viewImport.sampleAccountDebit"), fundAccountSample, t("viewImport.sampleWealthProduct"), "500.00", "", "0.50", "1.0500", "476.19", "2026-06-11", "2026-06-12", "", ""],
          ["2026-06-15", t("viewImport.fundActionDividendCash"), t("viewImport.sampleAccountDebit"), fundAccountSample, t("viewImport.sampleWealthProduct"), "30.00", "", "", "", "", "", "2026-06-16", "", ""],
          ["2026-06-20", t("viewImport.fundActionWriteOff"), "", fundAccountSample, t("viewImport.sampleWealthProduct"), "200.00", "", "", "", "", "", "", "", ""],
        ],
        guideRows: [
          { label: t("detail.column.date"), note: t("viewImport.notesDate"), required: true },
          {
            label: t("viewImport.wealthSubtype"),
            note: t("viewImport.notesWealthSubtype"),
            required: true,
            values: [
              { value: t("viewImport.fundActionBuy") },
              { value: t("viewImport.fundActionRedeem") },
              { value: t("viewImport.fundActionDividendCash") },
              { value: t("viewImport.fundActionWriteOff") },
            ],
          },
          { label: t("viewImport.cashAccount"), note: t("viewImport.notesWealthCashAccount"), required: true },
          { label: t("viewImport.wealthAccount"), note: t("viewImport.notesWealthAccount"), required: true },
          { label: t("viewImport.wealthProductName"), note: t("viewImport.notesWealthProduct"), required: true },
          { label: t("fundShell.amount.wealth"), note: t("viewImport.notesWealthAmount"), required: true },
          { label: t("viewImport.feeRate"), note: t("viewImport.notesFundFeeRate") },
          { label: t("viewImport.fee"), note: t("viewImport.notesFundFee") },
          { label: t("viewImport.wealthNav"), note: t("viewImport.notesWealthNav") },
          { label: t("viewImport.units"), note: t("viewImport.notesWealthUnits") },
          { label: t("viewImport.wealthNavDate"), note: t("viewImport.notesWealthConfirmDate") },
          { label: t("detail.column.postedAt"), note: t("viewImport.notesWealthArrivalDate") },
          { label: t("detail.column.tags"), note: t("viewImport.notesTags") },
          { label: t("detail.column.remark"), note: t("viewImport.notesRemark") },
        ],
      };
    }
    return {
      filename: `${t("viewImport.fundTemplateFile")}.xlsx`,
      sheetName: t("viewImport.sheetFundTransactions"),
      headers: localizedHeaders(FUND_HEADER_KEYS, t),
      requiredHeaderIndexes: [0, 1, 2, 3, 4, 5],
      introNotes: [t("viewImport.notesIntroFund"), t("viewImport.notesRecognitionFund")],
      sampleRows: [
        ["2026-06-03", t("viewImport.fundActionBuy"), t("viewImport.sampleAccountDebit"), fundAccountSample, fundCode, "1000.00", "1", "", "1.3521", "738.99", "2026-06-04", "2026-06-04", t("viewImport.sampleTagInvest"), ""],
        ["2026-06-10", t("viewImport.fundActionRedeem"), t("viewImport.sampleAccountDebit"), fundAccountSample, fundCode, "500.00", "", "0.50", "1.3889", "360.00", "2026-06-11", "2026-06-12", "", ""],
        ["2026-06-15", t("viewImport.fundActionDividendCash"), t("viewImport.sampleAccountDebit"), fundAccountSample, fundCode, "300.00", "", "", "", "", "", "2026-06-16", "", ""],
        ["2026-06-18", t("viewImport.fundActionDividendReinvest"), "", fundAccountSample, fundCode, "", "", "", "1.4200", "210.00", "2026-06-18", "", "", ""],
      ],
      guideRows: [
        { label: t("detail.column.date"), note: t("viewImport.notesDate"), required: true },
        {
          label: t("viewImport.fundSubtype"),
          note: t("viewImport.notesFundSubtype"),
          required: true,
          values: [
            { value: t("viewImport.fundActionBuy") },
            { value: t("viewImport.fundActionRecurringBuy") },
            { value: t("viewImport.fundActionRedeem") },
            { value: t("viewImport.fundActionDividendCash") },
            { value: t("viewImport.fundActionDividendReinvest") },
          ],
        },
        { label: t("viewImport.cashAccount"), note: t("viewImport.notesCashAccount"), required: true },
        { label: t("viewImport.fundAccount"), note: t("viewImport.notesFundAccount"), required: true },
        { label: t("viewImport.fundCode"), note: t("viewImport.notesFundCode"), required: true },
        { label: t("viewImport.amount"), note: t("viewImport.notesFundAmount"), required: true },
        { label: t("viewImport.feeRate"), note: t("viewImport.notesFundFeeRate") },
        { label: t("viewImport.fee"), note: t("viewImport.notesFundFee") },
        { label: t("viewImport.nav"), note: t("viewImport.notesFundNav") },
        { label: t("viewImport.units"), note: t("viewImport.notesFundUnits") },
        { label: t("viewImport.navDate"), note: t("viewImport.notesFundConfirmDate") },
        { label: t("detail.column.postedAt"), note: t("viewImport.notesFundArrivalDate") },
        { label: t("detail.column.tags"), note: t("viewImport.notesTags") },
        { label: t("detail.column.remark"), note: t("viewImport.notesRemark") },
      ],
    };
  }

  const accountName = props.accountName || t("viewImport.currentAccount");
  const creditCardAliases = splitImportAliases(t("viewImport.creditCardAccountAliases"));
  const isCreditCardTemplate = props.accountKind === "bank_credit"
    || creditCardAliases.some((alias) => accountName.toLowerCase().includes(alias.toLowerCase()));
  // 模板是通用教学样板，示例行一律用虚构账户（张三…），不输出当前真实账户/所有人/机构/尾号等敏感信息。
  const accountSample = isCreditCardTemplate
    ? t("viewImport.sampleAccountCreditCard")
    : t("viewImport.sampleAccountDebit");
  // 信用卡模板在「账户」后多一列「卡号末四位」（选填）：账单上通常只有卡号尾号，
  // 导入时按 Account.numberMasked 尾号匹配，比写账户名更可靠，也能区分同银行多张卡。
  const cardNumberColumnIndex = isCreditCardTemplate ? NORMAL_HEADER_KEYS.indexOf("viewImport.account") + 1 : -1;
  const headers = localizedHeaders(NORMAL_HEADER_KEYS, t);
  if (cardNumberColumnIndex >= 0) headers.splice(cardNumberColumnIndex, 0, t("viewImport.cardNumber"));
  const withCardNumber = (row: string[]) => cardNumberColumnIndex < 0
    ? row
    : [...row.slice(0, cardNumberColumnIndex), "1234", ...row.slice(cardNumberColumnIndex)];
  return {
    filename: `${t("viewImport.billTemplateFile")}.xlsx`,
    sheetName: t("viewImport.sheetBillRecords"),
    headers,
    requiredHeaderIndexes: [0, 2, 3, 4, 5],
    // 账单模板不再带「说明 / 识别原则」两行说明（用户 2026-12-27 要求删除）。
    introNotes: [],
    sampleRows: isCreditCardTemplate
      ? [
        withCardNumber(["2026-06-08", "2026-06-09", t("transaction.type.expense"), "32.50", "", accountSample, "", t("viewImport.sampleCategoryDining"), t("viewImport.sampleMerchantFastFood"), t("viewImport.sampleTagLunch"), t("viewImport.sampleRemarkCreditCardSpend")]),
        withCardNumber(["2026-06-05", "2026-06-06", t("transaction.type.expense"), "", "20.00", accountSample, "", t("viewImport.sampleCategoryDining"), t("viewImport.sampleMerchantRestaurant"), "", t("viewImport.sampleRemarkCreditCardRefund")]),
        withCardNumber(["2026-06-20", "2026-06-20", t("transaction.type.transfer"), "", "108.00", accountSample, t("viewImport.sampleAccountDebit"), "", "", "", t("viewImport.sampleRemarkCreditCardRepayment")]),
      ]
      : [
        ["2026-06-08", "2026-06-09", t("transaction.type.expense"), "32.50", "", accountSample, "", t("viewImport.sampleCategoryDining"), t("viewImport.sampleMerchantFastFood"), t("viewImport.sampleTagLunch"), t("viewImport.sampleRemarkLunch")],
        ["2026-06-08", "", t("transaction.type.income"), "", "1.28", accountSample, "", t("viewImport.sampleCategoryInterestIncome"), "", t("viewImport.sampleTagInterest"), t("viewImport.sampleRemarkDemandInterest")],
        ["2026-06-20", "", t("transaction.type.transfer"), "1000.00", "", accountSample, t("viewImport.sampleAccountCash"), "", "", "", t("viewImport.sampleRemarkTransfer")],
      ],
    guideRows: [
      { label: t("detail.column.date"), note: t("viewImport.notesDate"), required: true },
      { label: t("detail.column.postedAt"), note: t("viewImport.notesPostedAt") },
      {
        label: t("viewImport.activityType"),
        note: t("viewImport.notesActivityType"),
        required: true,
        values: [
          { value: t("transaction.type.expense") },
          { value: t("transaction.type.income") },
          { value: t("transaction.type.transfer") },
        ],
      },
      { label: t("detail.column.outflow"), note: t("viewImport.notesOutflow"), required: true },
      { label: t("detail.column.inflow"), note: t("viewImport.notesInflow"), required: true },
      { label: t("viewImport.account"), note: t("viewImport.notesAccount"), required: true },
      ...(isCreditCardTemplate
        ? [{ label: t("viewImport.cardNumber"), note: t("viewImport.notesCardNumber") }]
        : []),
      { label: t("viewImport.counterAccount"), note: t("viewImport.notesCounterAccount") },
      { label: t("detail.column.category"), note: t("viewImport.notesCategory") },
      { label: t("detail.column.counterparty"), note: t("viewImport.notesCounterparty") },
      { label: t("detail.column.tags"), note: t("viewImport.notesTags") },
      { label: t("detail.column.remark"), note: t("viewImport.notesRemark") },
    ],
  };
}

async function exportViewImportTemplate(spec: TemplateSpec, t: TranslateFn) {
  const XLSX = await import("xlsx-js-style");
  const workbook = XLSX.utils.book_new();
  const layout = buildTemplateLayout(spec, t);
  const sheet = XLSX.utils.aoa_to_sheet(layout.rows);
  applyTemplateColumnWidths(sheet, layout);
  const noteEndColumn = applyTemplateGuideMerges(sheet, layout);
  styleTemplateSheet(XLSX, sheet, layout, noteEndColumn);
  applyTemplateGuideRowHeights(sheet, layout);
  XLSX.utils.book_append_sheet(workbook, sheet, spec.sheetName);
  XLSX.writeFile(workbook, spec.filename, { compression: true });
}

type StyledXlsxModule = typeof import("xlsx-js-style");
type StyledWorksheet = ReturnType<StyledXlsxModule["utils"]["aoa_to_sheet"]>;
type ExcelCellStyle = Record<string, unknown>;
type SheetMergeRange = { s: { r: number; c: number }; e: { r: number; c: number } };

/** 说明区结构：样板行之后空一行，再依次是标题行、通用提示行、补充说明行、字段表头行。 */
const GUIDE_NOTE_COLUMN_START = 2;
const GUIDE_NOTE_COLUMN_SPAN = 5;
const GUIDE_NOTE_COLUMN_END = GUIDE_NOTE_COLUMN_START + GUIDE_NOTE_COLUMN_SPAN - 1;
const GUIDE_MIN_COLUMN_COUNT = GUIDE_NOTE_COLUMN_END + 1;
// 说明区一行文本的磅值；用于按内容估算行高，最小化行高（够显示即可，不额外留白）。
const GUIDE_BODY_LINE_HEIGHT = 15;
type TemplateLayout = {
  rows: string[][];
  columnCount: number;
  headerCount: number;
  dataRowCount: number;
  guideStartRow: number;
  guideHeaderRow: number;
  requiredHeaderIndexes: Set<number>;
  highlightHeaderIndexes: Set<number>;
  requiredGuideLabels: Set<string>;
  highlightGuideLabels: Set<string>;
  sampleColumnIndex: number;
};

function guideWideRow(cells: string[], columnCount: number) {
  return [...cells, ...Array.from({ length: Math.max(0, columnCount - cells.length) }, () => "")];
}

function buildTemplateLayout(spec: TemplateSpec, t: TranslateFn): TemplateLayout {
  const headerRow = [...spec.headers, t("settings.accounts.import.sampleRow")];
  const sampleMark = t("settings.accounts.import.sampleRowYes");
  const dataRows = [headerRow, ...spec.sampleRows.map((row) => [...row, sampleMark])];
  const columnCount = Math.max(headerRow.length, GUIDE_MIN_COLUMN_COUNT);
  const introRows = [
    t("viewImport.sheetGuideTitleCombined"),
    t("settings.accounts.import.guideNoRepeatImport"),
    ...spec.introNotes,
  ];
  const guideStartRow = dataRows.length + 1;
  const guideHeaderRow = guideStartRow + introRows.length;
  const rows: string[][] = [
    ...dataRows.map((row) => guideWideRow(row, columnCount)),
    guideWideRow([], columnCount),
    ...introRows.map((text) => guideWideRow([text], columnCount)),
    guideWideRow(
      [
        t("settings.accounts.import.guideField"),
        t("settings.accounts.import.guideValue"),
        t("settings.accounts.import.guideNote"),
      ],
      columnCount,
    ),
  ];
  const requiredGuideLabels = new Set<string>();
  const highlightGuideLabels = new Set<string>();
  for (const guide of spec.guideRows) {
    const values = guide.values ?? [];
    const required = guide.required === true;
    if (required) requiredGuideLabels.add(guide.label);
    if (guide.highlight === true) highlightGuideLabels.add(guide.label);
    const prefix = values.length > 0
      ? t(required ? "settings.accounts.import.requiredEnumGuide" : "settings.accounts.import.optionalEnumGuide")
      : required
        ? t("settings.accounts.import.requiredFieldGuide")
        : "";
    // 字段名行同时承载第一个取值：这样「几个选填项就合并几行」，与基础资料模板一致。
    const firstValue = values[0];
    rows.push(guideWideRow(
      [guide.label, firstValue?.value ?? "", [prefix, guide.note, firstValue?.gloss].filter(Boolean).join(" ")],
      columnCount,
    ));
    // 其余取值每个单独一行，避免挤在一个单元格里。
    for (const item of values.slice(1)) {
      rows.push(guideWideRow(["", item.value, item.gloss ?? ""], columnCount));
    }
  }
  return {
    rows,
    columnCount,
    headerCount: headerRow.length,
    dataRowCount: dataRows.length,
    guideStartRow,
    guideHeaderRow,
    requiredHeaderIndexes: new Set(spec.requiredHeaderIndexes ?? []),
    highlightHeaderIndexes: new Set(spec.highlightHeaderIndexes ?? []),
    requiredGuideLabels,
    highlightGuideLabels,
    sampleColumnIndex: headerRow.length - 1,
  };
}

function templateNoteEndColumn(layout: TemplateLayout) {
  // 说明行与数据表同宽（用户 2026-12-27 要求）：说明列一直合并到表格最后一列。
  return layout.columnCount - 1;
}

const templateBorder = {
  top: { style: "thin", color: { rgb: "E2E8F0" } },
  bottom: { style: "thin", color: { rgb: "E2E8F0" } },
  left: { style: "thin", color: { rgb: "E2E8F0" } },
  right: { style: "thin", color: { rgb: "E2E8F0" } },
};

const templateHeaderStyle: ExcelCellStyle = {
  fill: { patternType: "solid", fgColor: { rgb: "E2E8F0" } },
  font: { bold: true, color: { rgb: "1F2937" } },
  alignment: { horizontal: "center", vertical: "center", wrapText: true },
  border: templateBorder,
};

const templateRequiredHeaderStyle: ExcelCellStyle = {
  fill: { patternType: "solid", fgColor: { rgb: "FCE4D6" } },
  font: { bold: true, color: { rgb: "C00000" } },
  alignment: { horizontal: "center", vertical: "center", wrapText: true },
  border: templateBorder,
};

// 突出字段（数量、价格/成交金额/净金额、总费用等）：灰绿色填充，深绿字。
const templateHighlightHeaderStyle: ExcelCellStyle = {
  fill: { patternType: "solid", fgColor: { rgb: "C9E4CA" } },
  font: { bold: true, color: { rgb: "1B5E20" } },
  alignment: { horizontal: "center", vertical: "center", wrapText: true },
  border: templateBorder,
};

// 既是必填又是突出字段（如数量）：保留红色字强调必填，同时用灰绿底色提醒。
const templateRequiredHighlightHeaderStyle: ExcelCellStyle = {
  fill: { patternType: "solid", fgColor: { rgb: "C9E4CA" } },
  font: { bold: true, color: { rgb: "C00000" } },
  alignment: { horizontal: "center", vertical: "center", wrapText: true },
  border: templateBorder,
};

const templateSampleHeaderStyle: ExcelCellStyle = {
  fill: { patternType: "solid", fgColor: { rgb: "FEF3C7" } },
  font: { bold: true, color: { rgb: "92400E" } },
  alignment: { horizontal: "center", vertical: "center", wrapText: true },
  border: templateBorder,
};

const templateSampleValueStyle: ExcelCellStyle = {
  fill: { patternType: "solid", fgColor: { rgb: "FFFBEB" } },
  font: { italic: true, color: { rgb: "92400E" } },
  alignment: { horizontal: "center", vertical: "center" },
  border: templateBorder,
};

const templateGuideIntroStyle = (isTitle: boolean): ExcelCellStyle => ({
  fill: { patternType: "solid", fgColor: { rgb: "DBEAFE" } },
  font: { bold: isTitle, color: { rgb: isTitle ? "1F2937" : "374151" } },
  alignment: { horizontal: "left", vertical: "center", wrapText: true },
  border: templateBorder,
});

const templateGuideHeaderStyle: ExcelCellStyle = {
  fill: { patternType: "solid", fgColor: { rgb: "E2E8F0" } },
  font: { bold: true, color: { rgb: "1F2937" } },
  alignment: { horizontal: "left", vertical: "center", wrapText: true },
  border: templateBorder,
};

function templateGuideBodyStyle(
  columnIndex: number,
  required: boolean,
  highlight: boolean,
  mergedLabel: boolean,
  mergedNote: boolean,
): ExcelCellStyle {
  const isFieldLabel = columnIndex === 0;
  const isNoteColumn = columnIndex >= GUIDE_NOTE_COLUMN_START;
  // 特殊颜色：突出字段（数量、价格/成交金额/净金额、总费用等）的字段名与说明都标灰绿色。
  // 既必填又突出时，字段名用红色（强调必填）其余（说明）用灰绿。
  const isRequiredLabel = required && isFieldLabel;
  const fontColor = isRequiredLabel ? "C02626" : highlight ? "1B5E20" : required && isFieldLabel ? "C00000" : "374151";
  const bold = (isFieldLabel && (required || highlight)) || (isNoteColumn && highlight);
  return {
    font: { bold, color: { rgb: fontColor } },
    alignment: {
      horizontal: isFieldLabel && mergedLabel ? "left" : undefined,
      // 字段名或说明跨行合并时垂直居中，单个取值行仍顶部对齐，与基础资料模板一致。
      vertical: (isFieldLabel && mergedLabel) || (isNoteColumn && mergedNote) ? "center" : isNoteColumn ? "top" : "center",
      wrapText: true,
    },
    border: templateBorder,
  };
}

function setTemplateCellStyle(
  XLSX: StyledXlsxModule,
  sheet: StyledWorksheet,
  rowIndex: number,
  columnIndex: number,
  style: ExcelCellStyle,
) {
  const address = XLSX.utils.encode_cell({ r: rowIndex, c: columnIndex });
  const cell = sheet[address] ?? (sheet[address] = { t: "s", v: "" });
  cell.s = style;
}

const TEMPLATE_MIN_COL_WIDTH = 6;
const TEMPLATE_MAX_COL_WIDTH = 18;

/** 文本宽度统一以 wch 单位计量：中文/全角按 2，其余按 1。 */
function templateTextUnits(text: string) {
  let units = 0;
  for (const ch of String(text ?? "")) units += /[\u3000-\u9fff\uff00-\uffef\u3400-\u4dbf]/.test(ch) ? 2 : 1;
  return units;
}

function applyTemplateColumnWidths(sheet: StyledWorksheet, layout: TemplateLayout) {
  const dataRowEnd = Math.min(layout.dataRowCount, layout.rows.length);
  sheet["!cols"] = Array.from({ length: layout.columnCount }, (_, columnIndex) => {
    // 数据区列宽只看表头 + 样板行；说明区里跨列合并的说明文字不能把某一列撑宽。
    let contentWidth = 0;
    if (columnIndex < layout.headerCount) {
      for (let rowIndex = 0; rowIndex < dataRowEnd; rowIndex += 1) {
        for (const line of String(layout.rows[rowIndex]?.[columnIndex] ?? "").split("\n")) {
          contentWidth = Math.max(contentWidth, templateTextUnits(line));
        }
      }
    }
    // 说明区的字段名列（第 0 列）与取值列（第 1 列）共用同样的列宽，按内容兜底。
    if (columnIndex === 0 || columnIndex === 1) {
      for (let rowIndex = layout.guideHeaderRow + 1; rowIndex < layout.rows.length; rowIndex += 1) {
        const text = String(layout.rows[rowIndex]?.[columnIndex] ?? "");
        if (!text) continue;
        contentWidth = Math.max(contentWidth, templateTextUnits(text));
      }
    }
    return {
      wch: Math.min(TEMPLATE_MAX_COL_WIDTH, Math.max(TEMPLATE_MIN_COL_WIDTH, contentWidth + 1)),
    };
  });
}

function applyTemplateGuideMerges(sheet: StyledWorksheet, layout: TemplateLayout) {
  const { rows, guideStartRow, guideHeaderRow } = layout;
  const noteEndColumn = templateNoteEndColumn(layout);
  const merges = sheet["!merges"] ?? [];
  // 「本页字段说明」标题与提示行铺满整个表格宽度（用户 2026-12-27 要求）：
  // 字段说明区只有前 7 列，标题行只合并到第 7 列会比上面的数据表窄一截。
  const introEndColumn = layout.columnCount - 1;
  for (let rowIndex = guideStartRow; rowIndex < guideHeaderRow; rowIndex += 1) {
    merges.push({ s: { r: rowIndex, c: 0 }, e: { r: rowIndex, c: introEndColumn } });
  }
  // 「说明」表头单元格与说明列同宽。
  merges.push({ s: { r: guideHeaderRow, c: GUIDE_NOTE_COLUMN_START }, e: { r: guideHeaderRow, c: noteEndColumn } });
  // 按字段块分组：字段名有内容的行作为块起点，块覆盖该字段名行及其取值行。
  const blocks: Array<{ start: number; end: number }> = [];
  let fieldStartRow = guideHeaderRow;
  for (let rowIndex = fieldStartRow + 1; rowIndex <= rows.length; rowIndex += 1) {
    const startsNextField = rowIndex === rows.length || Boolean(String(rows[rowIndex]?.[0] ?? "").trim());
    if (!startsNextField) continue;
    blocks.push({ start: fieldStartRow, end: rowIndex - 1 });
    fieldStartRow = rowIndex;
  }
  const isNoteEmpty = (row: number) => !String(rows[row]?.[GUIDE_NOTE_COLUMN_START] ?? "").trim();
  for (const block of blocks) {
    const isMultiRow = block.end > block.start;
    const hasLabel = Boolean(String(rows[block.start]?.[0] ?? "").trim());
    if (isMultiRow && hasLabel) {
      // 字段名跨取值行纵向合并（收支大类、基金大类、股票动作等枚举字段）。
      merges.push({ s: { r: block.start, c: 0 }, e: { r: block.end, c: 0 } });
      // 取值行若没有各自的补充说明，说明区也整体纵向跨行合并，并垂直居中。
      let hasPerRowNote = false;
      for (let r = block.start + 1; r <= block.end; r += 1) {
        if (!isNoteEmpty(r)) { hasPerRowNote = true; break; }
      }
      if (!hasPerRowNote) {
        merges.push({ s: { r: block.start, c: GUIDE_NOTE_COLUMN_START }, e: { r: block.end, c: noteEndColumn } });
        continue;
      }
    }
    // 否则（单行字段，或取值行带各自补充说明如股票市场），说明区按行横向填充。
    for (let rowIndex = block.start; rowIndex <= block.end; rowIndex += 1) {
      merges.push({ s: { r: rowIndex, c: GUIDE_NOTE_COLUMN_START }, e: { r: rowIndex, c: noteEndColumn } });
    }
  }
  sheet["!merges"] = merges;
  return noteEndColumn;
}

function mergedTemplateGuideLabelRows(sheet: StyledWorksheet) {
  const startRows = new Set<number>();
  for (const merge of (sheet["!merges"] ?? []) as SheetMergeRange[]) {
    if (merge.s.c === 0 && merge.e.c === 0 && merge.e.r > merge.s.r) startRows.add(merge.s.r);
  }
  return startRows;
}

/** 说明列中纵向跨行合并的起始行（用于垂直居中）。 */
function mergedTemplateGuideNoteRows(sheet: StyledWorksheet) {
  const startRows = new Set<number>();
  for (const merge of (sheet["!merges"] ?? []) as SheetMergeRange[]) {
    if (merge.s.c >= GUIDE_NOTE_COLUMN_START && merge.s.r < merge.e.r) startRows.add(merge.s.r);
  }
  return startRows;
}

function styleTemplateSheet(
  XLSX: StyledXlsxModule,
  sheet: StyledWorksheet,
  layout: TemplateLayout,
  noteEndColumn: number,
) {
  const { rows, guideStartRow, guideHeaderRow, requiredHeaderIndexes, highlightHeaderIndexes, requiredGuideLabels, highlightGuideLabels, sampleColumnIndex } = layout;

  for (let columnIndex = 0; columnIndex < layout.headerCount; columnIndex += 1) {
    const style = columnIndex === sampleColumnIndex
      ? templateSampleHeaderStyle
      : highlightHeaderIndexes.has(columnIndex)
        ? (requiredHeaderIndexes.has(columnIndex) ? templateRequiredHighlightHeaderStyle : templateHighlightHeaderStyle)
        : requiredHeaderIndexes.has(columnIndex)
          ? templateRequiredHeaderStyle
          : templateHeaderStyle;
    setTemplateCellStyle(XLSX, sheet, 0, columnIndex, style);
  }
  for (let rowIndex = 1; rowIndex < layout.dataRowCount; rowIndex += 1) {
    setTemplateCellStyle(XLSX, sheet, rowIndex, sampleColumnIndex, templateSampleValueStyle);
  }

  for (let rowIndex = guideStartRow; rowIndex < guideHeaderRow; rowIndex += 1) {
    const style = templateGuideIntroStyle(rowIndex === guideStartRow);
    // 标题/提示行与数据表同宽（合并到最后一列），样式也要铺到最后一列。
    for (let columnIndex = 0; columnIndex < layout.columnCount; columnIndex += 1) {
      setTemplateCellStyle(XLSX, sheet, rowIndex, columnIndex, style);
    }
  }
  for (let columnIndex = 0; columnIndex <= noteEndColumn; columnIndex += 1) {
    setTemplateCellStyle(XLSX, sheet, guideHeaderRow, columnIndex, templateGuideHeaderStyle);
  }

  const mergedLabelRows = mergedTemplateGuideLabelRows(sheet);
  const mergedNoteRows = mergedTemplateGuideNoteRows(sheet);
  let currentFieldRequired = false;
  let currentFieldHighlight = false;
  for (let rowIndex = guideHeaderRow + 1; rowIndex < rows.length; rowIndex += 1) {
    const label = String(rows[rowIndex]?.[0] ?? "").trim();
    if (label) {
      currentFieldRequired = requiredGuideLabels.has(label);
      currentFieldHighlight = highlightGuideLabels.has(label);
    }
    for (let columnIndex = 0; columnIndex <= noteEndColumn; columnIndex += 1) {
      setTemplateCellStyle(
        XLSX,
        sheet,
        rowIndex,
        columnIndex,
        templateGuideBodyStyle(columnIndex, currentFieldRequired, currentFieldHighlight, mergedLabelRows.has(rowIndex), mergedNoteRows.has(rowIndex)),
      );
    }
  }
}

function applyTemplateGuideRowHeights(sheet: StyledWorksheet, layout: TemplateLayout) {
  // 合并单元格不会自动撑高，说明区各行按内容估算最小行高（够显示即可，不额外留白）。
  const heights = sheet["!rows"] ?? [];
  const guideCols = sheet["!cols"] ?? [];
  const wch = (columnIndex: number) => guideCols[columnIndex]?.wch ?? 8;
  const noteEnd = templateNoteEndColumn(layout);
  const noteWidth = Array.from({ length: noteEnd - GUIDE_NOTE_COLUMN_START + 1 }, (_, i) => GUIDE_NOTE_COLUMN_START + i)
    .reduce((sum, c) => sum + wch(c), 0);
  const fullWidth = Array.from({ length: layout.columnCount }, (_, i) => i)
    .reduce((sum, c) => sum + wch(c), 0);
  // 一行（磅）；文本确实换行时才按 N 行抬行高。
  const lineHeight = GUIDE_BODY_LINE_HEIGHT;
  const calcLines = (width: number, text: string) => {
    if (!text) return 1;
    const charsPerLine = Math.max(2, Math.floor(width));
    return Math.max(1, Math.ceil(templateTextUnits(text) / charsPerLine));
  };
  const setHeight = (row: number, lines: number) => {
    const h = Math.max(1, Math.min(lines, 8)) * lineHeight;
    heights[row] = { hpt: h };
  };
  // 标题/提示行铺满整表宽度，按整表宽度估算行数。
  for (let rowIndex = layout.guideStartRow; rowIndex < layout.guideHeaderRow; rowIndex += 1) {
    setHeight(rowIndex, calcLines(fullWidth, String(layout.rows[rowIndex]?.[0] ?? "").trim()));
  }
  const isNoteEmpty = (row: number) => !String(layout.rows[row]?.[GUIDE_NOTE_COLUMN_START] ?? "").trim();
  // 字段块分组：字段名行 + 取值行（与 applyTemplateGuideMerges 一致）。
  const blocks: Array<{ start: number; end: number }> = [];
  let fieldStartRow = layout.guideHeaderRow;
  for (let rowIndex = fieldStartRow + 1; rowIndex <= layout.rows.length; rowIndex += 1) {
    const startsNextField = rowIndex === layout.rows.length || Boolean(String(layout.rows[rowIndex]?.[0] ?? "").trim());
    if (!startsNextField) continue;
    blocks.push({ start: fieldStartRow, end: rowIndex - 1 });
    fieldStartRow = rowIndex;
  }
  const labelWidth = (text: string, width: number) => (text ? calcLines(width, text) : 1);
  for (const block of blocks) {
    const start = block.start;
    const rowCount = block.end - block.start + 1;
    const label = String(layout.rows[start]?.[0] ?? "").trim();
    const labelValue = String(layout.rows[start]?.[1] ?? "").trim();
    const blockNote = String(layout.rows[start]?.[GUIDE_NOTE_COLUMN_START] ?? "").trim();
    const hasLabel = Boolean(label);
    const baseLine = Math.max(labelWidth(label, wch(0)), labelWidth(labelValue, wch(1)));
    if (rowCount === 1) {
      // 单行字段（如成交金额）：说明按行横向合并，需按说明实际换行行数定高。
      const lines = Math.max(baseLine, labelWidth(blockNote, noteWidth));
      setHeight(start, lines);
      continue;
    }
    // 多取值行：取值行是否各自带独立说明（如股票「市场」）。
    let hasPerRowNote = false;
    for (let r = start + 1; r <= block.end; r += 1) {
      if (!isNoteEmpty(r)) { hasPerRowNote = true; break; }
    }
    if (hasPerRowNote) {
      // 每行独立计高。
      for (let r = start; r <= block.end; r += 1) {
        const l = String(layout.rows[r]?.[0] ?? "").trim();
        const v = String(layout.rows[r]?.[1] ?? "").trim();
        const n = String(layout.rows[r]?.[GUIDE_NOTE_COLUMN_START] ?? "").trim();
        const lines = Math.max(labelWidth(l, wch(0)), labelWidth(v, wch(1)), labelWidth(n, noteWidth));
        setHeight(r, lines);
      }
    } else {
      // 说明纵向合并到整个块：按整块所需行数平均摊到每一行，块内所有取值行同高，
      // 避免只有第一行（如「收支大类」的支出）被拉高、其余行矮一截。
      const noteLines = calcLines(noteWidth, blockNote);
      const totalLines = Math.max(1, baseLine, noteLines);
      const perRowLines = Math.ceil(totalLines / rowCount);
      for (let r = start; r <= block.end; r += 1) setHeight(r, perRowLines);
    }
  }
  // 单行字段若未命中（说明为空等），给一行基准高度即可，不特殊处理。
  sheet["!rows"] = heights;
}

export async function exportRowsToXlsx(rows: ExportCellValue[][], filename: string, sheetName: string) {
  const XLSX = await import("xlsx");
  const workbook = XLSX.utils.book_new();
  const sheet = XLSX.utils.aoa_to_sheet(rows.map((row) => row.map((cell) => cell ?? "")));
  const columnCount = Math.max(0, ...rows.map((row) => row.length));
  sheet["!cols"] = Array.from({ length: columnCount }, (_, columnIndex) => {
    const width = Math.max(
      10,
      Math.min(
        36,
        ...rows.map((row) => String(row[columnIndex] ?? "").length + 2),
      ),
    );
    return { wch: width };
  });
  XLSX.utils.book_append_sheet(workbook, sheet, sheetName);
  XLSX.writeFile(workbook, filename, { compression: true });
}


function normalizeHeaderText(value: unknown) {
  return String(value ?? "").trim().replace(/\s+/g, " ").toLowerCase();
}

function normalizeCellText(value: unknown) {
  return String(value ?? "").trim();
}

function parseOptionalNumber(value: unknown) {
  const raw = normalizeCellText(value).replace(/,/g, "");
  if (!raw) return null;
  const num = Number(raw);
  return Number.isFinite(num) ? num : null;
}

function parseDateCell(value: unknown) {
  return parseFlexibleDateToYmd(value) ?? "";
}

const STOCK_FIELDS = [
  "tradeDate",
  "settleDate",
  "stockAccount",
  "action",
  "market",
  "stockCode",
  "quantity",
  "price",
  "grossAmount",
  "netAmount",
  "bankAccount",
  "fee",
  "commission",
  "stampTax",
  "transferFee",
  "exchangeFee",
  "regulatoryFee",
  "otherFee",
  "tags",
  "note",
] as const satisfies readonly StockImportHeaderField[];

const STOCK_FIELD_ALIAS_KEYS: Record<StockImportHeaderField, string> = {
  tradeDate: "viewImport.stockAlias.tradeDate",
  settleDate: "viewImport.stockAlias.settleDate",
  stockAccount: "viewImport.stockAlias.stockAccount",
  action: "viewImport.stockAlias.action",
  market: "viewImport.stockAlias.market",
  stockCode: "viewImport.stockAlias.stockCode",
  quantity: "viewImport.stockAlias.quantity",
  price: "viewImport.stockAlias.price",
  grossAmount: "viewImport.stockAlias.grossAmount",
  netAmount: "viewImport.stockAlias.netAmount",
  bankAccount: "viewImport.stockAlias.bankAccount",
  fee: "viewImport.stockAlias.fee",
  commission: "viewImport.stockAlias.commission",
  stampTax: "viewImport.stockAlias.stampTax",
  transferFee: "viewImport.stockAlias.transferFee",
  exchangeFee: "viewImport.stockAlias.exchangeFee",
  regulatoryFee: "viewImport.stockAlias.regulatoryFee",
  otherFee: "viewImport.stockAlias.otherFee",
  tags: "viewImport.stockAlias.tags",
  note: "viewImport.stockAlias.note",
};

function splitImportAliases(value: string) {
  return value.split("|").map((item) => item.trim()).filter(Boolean);
}

function buildStockHeaderIndex(headers: unknown[], t: TranslateFn) {
  const aliases = new Map<string, StockImportHeaderField>();
  STOCK_FIELDS.forEach((field, index) => {
    aliases.set(normalizeHeaderText(field), field);
    aliases.set(normalizeHeaderText(STOCK_HEADER_KEYS[index]), field);
    aliases.set(normalizeHeaderText(t(STOCK_HEADER_KEYS[index])), field);
    splitImportAliases(t(STOCK_FIELD_ALIAS_KEYS[field])).forEach((alias) => aliases.set(normalizeHeaderText(alias), field));
  });
  const normalizedHeaders = headers.map(normalizeHeaderText);
  const map = new Map<StockImportHeaderField, number>();
  normalizedHeaders.forEach((header, index) => {
    if (!header) return;
    const field = aliases.get(header);
    if (field && !map.has(field)) map.set(field, index);
  });
  return map;
}

type DetectedImportKind = "statement" | "fund" | "stock";

const FUND_DETECT_HEADER_KEYS = {
  date: ["date", "detail.column.date", "batchImport.template.fund.label.date", "交易日期", "申请日期"],
  fundSubtype: ["fundSubtype", "viewImport.fundSubtype", "batchImport.template.fund.label.fundSubtype", "分类", "业务类型", "基金类型", "动作", "现金分红", "红利再投", "viewImport.wealthSubtype", "理财动作", "交易类型"],
  cashAccount: ["cashAccount", "viewImport.cashAccount", "batchImport.template.fund.label.cashAccount", "现金账户", "付款账户"],
  fundAccount: ["fundAccount", "viewImport.fundAccount", "batchImport.template.fund.label.fundAccount", "投资账户", "viewImport.wealthAccount", "理财账户", "投顾账户"],
  fundCode: ["fundCode", "viewImport.fundCode", "batchImport.template.fund.label.fundCode", "代码", "viewImport.wealthProductName", "理财产品名称", "理财产品ID", "产品名称"],
  amount: ["amount", "viewImport.amount", "batchImport.template.fund.label.amount", "发生金额", "入账金额", "入账/出账金额", "Settlement Amount", "入金金額"],
  units: ["units", "viewImport.units", "batchImport.template.fund.label.units", "确认份额", "份额"],
  nav: ["nav", "viewImport.nav", "batchImport.template.fund.label.nav", "成交净值", "viewImport.wealthNav", "净值/估值"],
  feeRate: ["feeRate", "feeRateInput", "viewImport.feeRate", "batchImport.template.fund.label.feeRate"],
  fee: ["fee", "viewImport.fee", "batchImport.template.fund.label.fee", "手数料"],
  confirmDate: ["confirmDate", "viewImport.navDate", "batchImport.template.fund.label.confirmDate", "viewImport.wealthNavDate", "净值/估值日期"],
  arrivalDate: ["arrivalDate", "detail.column.postedAt", "batchImport.template.fund.label.arrivalDate", "入帳日"],
} as const;

function hasDetectedHeader(normalizedHeaders: Set<string>, keys: readonly string[], t: TranslateFn) {
  return keys.some((key) => normalizedHeaders.has(normalizeHeaderText(key)) || normalizedHeaders.has(normalizeHeaderText(t(key))));
}

function fundHeaderDetectionScore(headers: unknown[], t: TranslateFn) {
  const normalizedHeaders = new Set(headers.map(normalizeHeaderText).filter(Boolean));
  const hasDate = hasDetectedHeader(normalizedHeaders, FUND_DETECT_HEADER_KEYS.date, t);
  const hasFundSubtype = hasDetectedHeader(normalizedHeaders, FUND_DETECT_HEADER_KEYS.fundSubtype, t);
  const hasFundAccount = hasDetectedHeader(normalizedHeaders, FUND_DETECT_HEADER_KEYS.fundAccount, t);
  const hasFundCode = hasDetectedHeader(normalizedHeaders, FUND_DETECT_HEADER_KEYS.fundCode, t);
  const hasAmount = hasDetectedHeader(normalizedHeaders, FUND_DETECT_HEADER_KEYS.amount, t);
  const hasUnits = hasDetectedHeader(normalizedHeaders, FUND_DETECT_HEADER_KEYS.units, t);
  if (!hasDate || !hasFundAccount || !hasFundCode || (!hasAmount && !hasUnits)) return 0;
  let score = 0;
  if (hasDate) score += 4;
  if (hasFundAccount) score += 4;
  if (hasFundCode) score += 4;
  if (hasAmount) score += 4;
  if (hasFundSubtype) score += 2;
  if (hasUnits) score += 2;
  if (hasDetectedHeader(normalizedHeaders, FUND_DETECT_HEADER_KEYS.cashAccount, t)) score += 1;
  if (hasDetectedHeader(normalizedHeaders, FUND_DETECT_HEADER_KEYS.nav, t)) score += 1;
  if (hasDetectedHeader(normalizedHeaders, FUND_DETECT_HEADER_KEYS.feeRate, t)) score += 1;
  if (hasDetectedHeader(normalizedHeaders, FUND_DETECT_HEADER_KEYS.fee, t)) score += 1;
  if (hasDetectedHeader(normalizedHeaders, FUND_DETECT_HEADER_KEYS.confirmDate, t)) score += 1;
  if (hasDetectedHeader(normalizedHeaders, FUND_DETECT_HEADER_KEYS.arrivalDate, t)) score += 1;
  return score;
}

function stockHeaderDetectionScore(headers: unknown[], t: TranslateFn) {
  const index = buildStockHeaderIndex(headers, t);
  if (!index.has("tradeDate") || !index.has("action") || (!index.has("stockCode") && !index.has("bankAccount"))) return 0;
  let score = 0;
  if (index.has("tradeDate")) score += 4;
  if (index.has("action")) score += 4;
  if (index.has("stockCode")) score += 4;
  if (index.has("stockAccount")) score += 1;
  if (index.has("market")) score += 2;
  if (index.has("quantity")) score += 2;
  if (index.has("price")) score += 2;
  if (index.has("grossAmount")) score += 2;
  if (index.has("bankAccount")) score += 1;
  if (index.has("fee")) score += 1;
  return score;
}

function statementHeaderDetectionScore(headers: unknown[]) {
  const reader = createStatementHeaderReader(headers.map((header) => String(header ?? "")), buildStatementImportFieldHeaders());
  const hasDate = reader.hasField("transactionDate");
  const hasAmount = reader.hasField("amount") || reader.hasField("outflow") || reader.hasField("inflow");
  const hasStatementContext = reader.hasField("sourceAccount")
    || reader.hasField("transferCounterAccount")
    || reader.hasField("majorType")
    || reader.hasField("explicitType")
    || reader.hasField("category")
    || reader.hasField("institution");
  if (!hasDate || !hasAmount || !hasStatementContext) return 0;
  let score = 0;
  if (reader.hasField("transactionDate")) score += 4;
  if (reader.hasField("amount")) score += 3;
  if (reader.hasField("outflow")) score += 3;
  if (reader.hasField("inflow")) score += 3;
  if (reader.hasField("sourceAccount")) score += 3;
  if (reader.hasField("transferCounterAccount")) score += 2;
  if (reader.hasField("majorType")) score += 2;
  if (reader.hasField("explicitType")) score += 2;
  if (reader.hasField("postedAt")) score += 1;
  if (reader.hasField("category")) score += 1;
  if (reader.hasField("institution")) score += 1;
  if (reader.hasField("tags")) score += 1;
  if (reader.hasField("remark")) score += 1;
  return score;
}

async function detectImportFileKind(sheets: readonly { rows: string[][] }[], t: TranslateFn): Promise<DetectedImportKind> {
  let bestKind: DetectedImportKind = "statement";
  let bestScore = 0;
  for (const { rows } of sheets) {
    for (const row of rows.slice(0, 8)) {
      const statementScore = statementHeaderDetectionScore(row ?? []);
      if (statementScore > bestScore) {
        bestKind = "statement";
        bestScore = statementScore;
      }
      const stockScore = stockHeaderDetectionScore(row ?? [], t);
      if (stockScore > bestScore) {
        bestKind = "stock";
        bestScore = stockScore;
      }
      const fundScore = fundHeaderDetectionScore(row ?? [], t);
      if (fundScore > bestScore) {
        bestKind = "fund";
        bestScore = fundScore;
      }
    }
  }
  return bestScore > 0 ? bestKind : "statement";
}

function normalizeStockImportAction(raw: string, t: TranslateFn) {
  const value = normalizeHeaderText(raw);
  if (!value) return "";
  const candidates: Array<[string, string[]]> = [
    ["buy", ["buy", t("stockPanel.action.buy"), ...splitImportAliases(t("viewImport.stockActionAlias.buy"))]],
    ["sell", ["sell", t("stockPanel.action.sell"), ...splitImportAliases(t("viewImport.stockActionAlias.sell"))]],
    ["dividend", ["dividend", t("stockPanel.action.dividend"), ...splitImportAliases(t("viewImport.stockActionAlias.dividend"))]],
    ["bonus_share", ["bonus_share", "bonus share", t("stockPanel.action.bonus_share"), ...splitImportAliases(t("viewImport.stockActionAlias.bonus_share"))]],
    ["split_share", ["split_share", "split", t("stockPanel.action.split_share"), ...splitImportAliases(t("viewImport.stockActionAlias.split_share"))]],
    ["merge_share", ["merge_share", "merge", t("stockPanel.action.merge_share"), ...splitImportAliases(t("viewImport.stockActionAlias.merge_share"))]],
    ["fee_adjustment", ["fee_adjustment", "fee adjustment", t("stockPanel.action.fee_adjustment"), ...splitImportAliases(t("viewImport.stockActionAlias.fee_adjustment"))]],
    ["tax_adjustment", ["tax_adjustment", "tax adjustment", t("stockPanel.action.tax_adjustment"), ...splitImportAliases(t("viewImport.stockActionAlias.tax_adjustment"))]],
    ["tax_refund", ["tax_refund", "tax refund", t("stockPanel.action.tax_refund"), ...splitImportAliases(t("viewImport.stockActionAlias.tax_refund"))]],
    ["bank_transfer", ["bank_transfer", t("viewImport.stockActionBankTransfer"), ...splitImportAliases(t("viewImport.stockActionAlias.bank_transfer"))]],
  ];
  for (const [action, labels] of candidates) {
    if (labels.some((label) => normalizeHeaderText(label) === value)) return action;
  }
  return "";
}

async function parseStockImportFile(file: File, t: TranslateFn): Promise<StockImportItem[]> {
  const sheets = await readStatementSheetRows(file);
  let bestRows: unknown[][] = [];
  let bestHeaderRow: unknown[] = [];
  let bestHeader = new Map<StockImportHeaderField, number>();
  for (const { rows } of sheets) {
    for (let index = 0; index < Math.min(rows.length, 8); index++) {
      const header = buildStockHeaderIndex(rows[index] ?? [], t);
      const score = ["tradeDate", "action"].filter((field) => header.has(field as StockImportHeaderField)).length + (header.has("stockCode") || header.has("bankAccount") ? 1 : 0) + header.size / 100;
      if (score > 2 && score > (bestHeader.has("tradeDate") ? 2 : 0) + bestHeader.size / 100) {
        bestHeader = header;
        bestHeaderRow = rows[index] ?? [];
        bestRows = rows.slice(index + 1);
      }
    }
  }
  if (!bestHeader.has("tradeDate") || !bestHeader.has("action") || (!bestHeader.has("stockCode") && !bestHeader.has("bankAccount"))) return [];
  // 模板自带的样板行与底部字段说明区都不是真实数据。
  const guideTitleRowIndex = findTemplateGuideTitleRowIndex(bestRows, t("settings.accounts.import.sheetGuideTitle"));
  const sampleColumnIndex = findTemplateSampleColumnIndex(bestHeaderRow);
  const dataRows = dropTemplateSampleRows(rowsBeforeTemplateGuide(bestRows, guideTitleRowIndex), sampleColumnIndex);
  const readField = (row: unknown[], field: StockImportHeaderField) => {
    const index = bestHeader.get(field);
    return index == null ? "" : normalizeCellText(row[index]);
  };
  const unsupportedActions = new Set<string>();
  const items = dataRows.map((row) => {
    const rawAction = readField(row, "action");
    const action = normalizeStockImportAction(rawAction, t);
    const tradeDate = parseDateCell(row[bestHeader.get("tradeDate") ?? -1]);
    const stockAccount = readField(row, "stockAccount");
    const stockCode = readField(row, "stockCode");
    const bankAccount = readField(row, "bankAccount");
    if (tradeDate && (stockCode || bankAccount) && rawAction && !action) unsupportedActions.add(rawAction);
    return {
      rawText: row.map((cell) => normalizeCellText(cell)).filter(Boolean).join(" "),
      tradeDate,
      settleDate: bestHeader.has("settleDate") ? parseDateCell(row[bestHeader.get("settleDate") ?? -1]) || null : null,
      stockAccount,
      action,
      market: readField(row, "market"),
      stockCode,
      quantity: parseOptionalNumber(row[bestHeader.get("quantity") ?? -1]),
      price: parseOptionalNumber(row[bestHeader.get("price") ?? -1]),
      grossAmount: parseOptionalNumber(row[bestHeader.get("grossAmount") ?? -1]),
      netAmount: parseOptionalNumber(row[bestHeader.get("netAmount") ?? -1]),
      bankAccount,
      fee: parseOptionalNumber(row[bestHeader.get("fee") ?? -1]),
      commission: parseOptionalNumber(row[bestHeader.get("commission") ?? -1]),
      stampTax: parseOptionalNumber(row[bestHeader.get("stampTax") ?? -1]),
      transferFee: parseOptionalNumber(row[bestHeader.get("transferFee") ?? -1]),
      exchangeFee: parseOptionalNumber(row[bestHeader.get("exchangeFee") ?? -1]),
      regulatoryFee: parseOptionalNumber(row[bestHeader.get("regulatoryFee") ?? -1]),
      otherFee: parseOptionalNumber(row[bestHeader.get("otherFee") ?? -1]),
      note: readField(row, "note") || null,
      tags: readField(row, "tags") || null,
    };
  });
  if (unsupportedActions.size > 0) {
    throw new Error(t("viewImport.stockUnsupportedAction", { action: Array.from(unsupportedActions).join(", ") }));
  }
  return items.filter((item) => item.tradeDate && item.action && (item.stockCode || (item.action === "bank_transfer" && item.bankAccount)));
}

function parseExportDate(value: unknown) {
  const text = String(value ?? "").trim().slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(text) ? text : "";
}

function exportDateBounds(rows: ExportCellValue[][], dateColumnIndex: number) {
  const dates = rows.slice(1).map((row) => parseExportDate(row[dateColumnIndex])).filter(Boolean).sort();
  return {
    start: dates[0] ?? "",
    end: dates[dates.length - 1] ?? "",
  };
}

function resolveExportScope(spec: ViewExcelRangeExportSpec | undefined, scopeKey: string) {
  if (!spec?.scopeOptions?.length) return null;
  return spec.scopeOptions.find((option) => option.key === scopeKey)
    ?? spec.scopeOptions.find((option) => option.key === spec.defaultScope)
    ?? spec.scopeOptions[0];
}

function filenameWithDateRange(filename: string, start: string, end: string, fallback: string) {
  const suffix = start && end ? `${start}_${end}` : start || end || fallback;
  return filename.replace(/\.xlsx$/i, `-${suffix}.xlsx`);
}

function waitForBrowserPaint() {
  return new Promise<void>((resolve) => {
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        setTimeout(resolve, 0);
      });
    });
  });
}

/** 上传的文件是不是 PDF 账单：扩展名优先（部分系统给不出 MIME）。 */
function isPdfStatementFile(file: File) {
  return file.type === "application/pdf" || /\.pdf$/i.test(file.name);
}

function statementDefaultAccountName(props: ViewExcelImportMenuButtonProps) {
  return props.kind === "normal" ? props.accountName : "";
}

function fundImportContextFromProps(props: ViewExcelImportMenuButtonProps): FundImportDialogContext | null {
  if (props.kind !== "fund") return null;
  return {
    fundAccountId: props.accountId,
    fundAccount: props.fundAccountName,
    fundCode: props.fundCode,
    fundName: props.fundName,
    fundProductType: props.fundProductType,
  };
}

function stockImportContextFromProps(props: ViewExcelImportMenuButtonProps): StockImportDialogContext | null {
  if (props.kind !== "stock") return null;
  return {
    stockAccountId: props.accountId,
    stockAccountName: props.stockAccountName,
  };
}

export function ViewExcelImportMenuButton(props: ViewExcelImportMenuButtonProps) {
  const { t } = useI18n();
  const menuRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [open, setOpen] = useState(false);
  const [mailImportOpen, setMailImportOpen] = useState(false);
  const [excelExportOpen, setExcelExportOpen] = useState(false);
  const [excelExportStart, setExcelExportStart] = useState("");
  const [excelExportEnd, setExcelExportEnd] = useState("");
  const [excelExportError, setExcelExportError] = useState("");
  const [excelExportScope, setExcelExportScope] = useState("");
  const [busy, setBusy] = useState(false);
  const [processingFile, setProcessingFile] = useState(false);
  // 加密 PDF（农商行等电子流水默认加密）：同一条导入链路补密码后重试，不当作失败。
  const [pdfPasswordPrompt, setPdfPasswordPrompt] = useState<{ file: File; password: string; error: string } | null>(null);
  const [status, setStatus] = useState("");
  const [previewOpen, setPreviewOpen] = useState(false);
  const [previewItems, setPreviewItems] = useState<StatementImportPreviewItem[]>([]);
  // 流水文件名常带所有人，预览里用它给同名账户消歧。
  const [previewSourceFileName, setPreviewSourceFileName] = useState("");
  // 分批导入进度（数据量大时拆成多批顺序提交，避免单请求超时/卡死）
  const [importProgress, setImportProgress] = useState<{ imported: number; total: number } | null>(null);
  const [fundPreviewFile, setFundPreviewFile] = useState<File | null>(null);
  // 同一张账单可能拆成两个页签（资金收支 / 基金买卖），这里记当前停在哪个。
  const [previewTab, setPreviewTab] = useState<"statement" | "fund">("statement");
  const [fundTradeCount, setFundTradeCount] = useState(0);
  // 财智余额调整行（余额校准）：随导入确认一起提交
  const [balanceAdjustments, setBalanceAdjustments] = useState<Array<{ date?: string; balance: number }>>([]);
  const [fundPreviewContext, setFundPreviewContext] = useState<FundImportDialogContext | null>(null);
  const [stockPreviewOpen, setStockPreviewOpen] = useState(false);
  const [stockPreviewItems, setStockPreviewItems] = useState<StockImportUploadItem[]>([]);
  const [stockPreviewContext, setStockPreviewContext] = useState<StockImportDialogContext | null>(null);
  const [recognitionSamples, setRecognitionSamples] = useState<StatementHistoricalCategorySample[]>([]);

  useEffect(() => {
    if (!open) return;

    function handlePointerDown(event: PointerEvent) {
      const target = event.target;
      if (target instanceof Node && menuRef.current?.contains(target)) return;
      setOpen(false);
    }

    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") setOpen(false);
    }

    document.addEventListener("pointerdown", handlePointerDown, true);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown, true);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [open]);

  useEffect(() => {
    if (props.kind !== "normal") return;
    let cancelled = false;
    fetch("/api/v1/statement/recognition-rules")
      .then((res) => res.json())
      .then((data) => {
        if (!cancelled) setRecognitionSamples(Array.isArray(data?.samples) ? data.samples : []);
      })
      .catch(() => {
        if (!cancelled) setRecognitionSamples([]);
      });
    return () => { cancelled = true; };
  }, [props.kind]);

  async function refreshRecognitionSamples() {
    const res = await fetch("/api/v1/statement/recognition-rules", { cache: "no-store" });
    const data = await res.json().catch(() => null) as { samples?: StatementHistoricalCategorySample[] } | null;
    if (!res.ok || !Array.isArray(data?.samples)) {
      throw new Error(t("viewImport.recognitionFailed"));
    }
    setRecognitionSamples(data.samples);
    return data.samples;
  }

  async function loadImportCategories() {
    const res = await fetch("/api/v1/category", { cache: "no-store" });
    const data = await res.json().catch(() => null) as { categories?: ImportCategoryOption[] } | null;
    if (!res.ok || !Array.isArray(data?.categories)) return [];
    return data.categories;
  }

  async function handleExportTemplate() {
    setOpen(false);
    setBusy(true);
    try {
      await exportViewImportTemplate(templateFor(props, t), t);
    } catch (error) {
      setStatus(t("viewImport.failed", { reason: error instanceof Error ? error.message : String(error) }));
    } finally {
      setBusy(false);
    }
  }

  async function handleImportFile(file: File, pdfPassword?: string) {
    flushSync(() => {
      setOpen(false);
      setBusy(true);
      setProcessingFile(true);
      setStatus(t("viewImport.importing"));
      // 上一次导入的预览（流水 / 基金）不能留到这一次：旧 previewItems 会让
      // 「只有基金」的文件被误判成双页签，页签状态一错，两个窗口就都不显示。
      setPreviewOpen(false);
      setPreviewItems([]);
      setFundPreviewFile(null);
      setFundPreviewContext(null);
      setFundTradeCount(0);
      setPreviewTab("statement");
    });
    await waitForBrowserPaint();
    try {
      setPreviewSourceFileName(file.name);
      // PDF 账单（信用卡电子账单等）：服务端抽文字 → 与 Excel 完全相同的识别/预览链路。
      // 邮件附件通道与本通道共用 extractPdfContent，只是文字来源不同。
      if (isPdfStatementFile(file)) {
        let text: string;
        try {
          text = await extractPdfTextOnServer(file, pdfPassword);
        } catch (pdfError) {
          // 加密 PDF 不是失败：弹密码框，用户补密码后整条链路重跑一遍。
          if ((pdfError as { code?: string })?.code === "PDF_ENCRYPTED") {
            setPdfPasswordPrompt({
              file,
              password: "",
              error: pdfPassword ? t("viewImport.pdfPasswordIncorrect") : "",
            });
            setStatus("");
            return;
          }
          throw pdfError;
        }
        const latestRecognitionSamples = await refreshRecognitionSamples().catch(() => recognitionSamples);
        const categories = await loadImportCategories();
        const serverItems = await parseByServer(text);
        const items = alignStatementRecognitionToLedger(
          serverItems,
          categories,
          latestRecognitionSamples,
        ).filter((item) => item.date && Number(item.amount) > 0);
        if (items.length === 0) throw new Error(t("viewImport.noRows"));
        setPreviewItems(items);
        setPreviewOpen(true);
        setPreviewTab("statement");
        setStatus(t("viewImport.recognizedCount", { count: items.length }));
        return;
      }
      const billSheets = await readStatementSheetRows(file);
      const detectedKind = await detectImportFileKind(billSheets, t);

      if (detectedKind === "stock") {
        const items = await parseStockImportFile(file, t);
        if (items.length === 0) throw new Error(t("viewImport.noRows"));
        setStockPreviewContext(stockImportContextFromProps(props));
        setStockPreviewItems(items);
        setStockPreviewOpen(true);
        setStatus(t("viewImport.recognizedCount", { count: items.length }));
        return;
      }

      if (detectedKind === "fund") {
        setFundPreviewContext(fundImportContextFromProps(props));
        setFundPreviewFile(file);
        // 纯基金文件只有一个基金页：必须停在基金页签上，否则窗口被 hidden 掉。
        setPreviewTab("fund");
        setStatus("");
        return;
      }

      // 支付宝账单里的基金买卖（「蚂蚁财富-摩根标普500指数(QDII)A-买入」）被记成
      // 「不计收支」，走普通流水只能落成转账，投资资产因此不可见。同一张账单拆成
      // 两个页签：资金收支（剔除这些行）/ 基金买卖（走真正的买入 / 赎回链路）。
      const fundRoute = await routeAlipayFundBill(billSheets, file.name);
      const billSheetsForStatement = fundRoute
        ? billSheets.map((sheet) => ({
            ...sheet,
            rows: excludeFundTradeRows(sheet.rows, fundRoute.trades),
          }))
        : billSheets;

      {
        // 财智8检测：文件名含 "财智"，或命中财智导出命名「XXX的YYY_明细_YYYY-MM-DD」。
        // 注意：财智8 自己导出的文件名里没有"财智"两个字，只认"财智"会让专用通道永不生效。
        // 中石化加油卡账单也是「XXX_明细_日期」命名、表头与财智同形，一并纳入本通道；
        // 具体归属由识别器按活动类型内容判据区分（sinopec 优先于 caizhi）。
        const isCaizhiFile = /财智|_明细_\d{4}-\d{2}-\d{2}/.test(file.name)
          || /中石化|中国石化|加油卡|sinopec/i.test(file.name);

        if (isCaizhiFile) {
          // 财智基金账户明细模板（第二个财智模板）：活动类型+基金名称表头 → 转换为基金导入格式，
          // 路由到基金预览导入窗口。资金转账行（转入|/转出|）与余额调整行剔除，由资金账户明细文件处理。
          const caizhiFund = await convertCaizhiFundImportFile(file);
          if (caizhiFund) {
            // 在基金账户页面导入时带上页面上下文：行内基金账户解析不到则落到当前基金账户
            setFundPreviewContext(fundImportContextFromProps(props));
            setFundPreviewFile(caizhiFund.file);
            // 纯基金文件只有一个基金页：必须停在基金页签上，否则窗口被 hidden 掉
            //（用户看到「已识别 N 条，进入导入预览」却什么也没弹出来）。
            setPreviewTab("fund");
            setStatus(t("viewImport.recognizedCount", { count: caizhiFund.rowCount }));
            return;
          }
          // caizhiRows / sinopecRows 都已带 MMH 标准表头（与京东/支付宝/微信模板同一形态），可直接解析。
          // sinopec 命中时行内账户已固定为钱包账户「中石化加油卡」，无需文件名猜测。
          const { caizhiRows, sinopecRows, caizhiBalanceAdjustRows } = await readStatementWorkbookRowsAndText(file, STATEMENT_IMPORT_FIELD_HEADERS);
          setBalanceAdjustments(
            (caizhiBalanceAdjustRows ?? [])
              .filter((row) => row.targetBalance != null && row.date)
              .map((row) => ({ date: row.date, balance: Number(row.targetBalance) })),
          );
          const specialRows = sinopecRows && sinopecRows.length > 0 ? sinopecRows : caizhiRows;
          if (specialRows && specialRows.length > 0) {
            const localItems = normalizeStatementExcelParsedItems(
              parseStatementTemplateRows(
                specialRows,
                statementDefaultAccountName(props),
                STATEMENT_IMPORT_FIELD_HEADERS,
                t("settings.accounts.import.sheetGuideTitle"),
              )
            );
            const items = localItems.filter((item) => item.date && Number(item.amount) > 0);
            if (items.length === 0) throw new Error(t("viewImport.noRows"));
            setPreviewItems(items);
            setPreviewOpen(true);
            setStatus(t("viewImport.recognizedCount", { count: items.length }));
            return;
          }
          // 文件名像财智/中石化但格式不符（如已结构化的对向账户表格）→ 落回下方通用链路解析。
        }

        // 普通文件：走原有京东/支付宝/微信/标准模板链路
        const latestRecognitionSamples = await refreshRecognitionSamples().catch(() => recognitionSamples);
        const categories = await loadImportCategories();
        const latestFieldHeaders = buildStatementImportFieldHeaders(latestRecognitionSamples);
        const { localItems, preferServerRecognition, text } = await parseStatementExcelFile(
          file,
          statementDefaultAccountName(props),
          latestFieldHeaders,
          t("settings.accounts.import.sheetGuideTitle"),
          billSheetsForStatement,
        );
        let serverError: unknown = null;
        const serverItems = preferServerRecognition || !hasImportableStatementRows(localItems)
          ? await parseByServer(text).catch((error) => {
            serverError = error;
            return [] as StatementImportPreviewItem[];
          })
          : [];
        const parsedItems = hasImportableStatementRows(serverItems)
          ? serverItems
          : hasImportableStatementRows(localItems)
            ? localItems
            : [];
        if (parsedItems.length === 0 && serverError) throw serverError;
        const recognizedItems = alignStatementRecognitionToLedger(
          parsedItems,
          categories,
          latestRecognitionSamples,
        );
        const items = recognizedItems.filter((item) => item.date && Number(item.amount) > 0);
        if (fundRoute) {
          setFundPreviewContext(fundImportContextFromProps(props));
          setFundPreviewFile(fundRoute.file);
          setFundTradeCount(fundRoute.count);
        }
        if (items.length === 0) {
          // 整张账单都是基金买卖：流水页签是空的，直接停在基金页签。
          if (!fundRoute) throw new Error(t("viewImport.noRows"));
          setPreviewItems([]);
          setPreviewOpen(false);
          setPreviewTab("fund");
          setStatus(t("viewImport.recognizedCount", { count: fundRoute.count }));
          return;
        }
        setPreviewItems(items);
        setPreviewOpen(true);
        setPreviewTab("statement");
        setStatus(t("viewImport.recognizedCount", { count: items.length }));
        return;
      }
    } catch (error) {
      setStatus(t("viewImport.failed", { reason: error instanceof Error ? error.message : String(error) }));
    } finally {
      setBusy(false);
      setProcessingFile(false);
      if (inputRef.current) inputRef.current.value = "";
    }
  }

  /**
   * PDF 账单的文字抽取必须放服务端：pdf-parse 会连带 pdfjs 与原生 canvas，
   * 一旦进了 client bundle，页面直接编译失败。抽完的文字再走同一条识别链路。
   */
  async function extractPdfTextOnServer(file: File, password?: string) {
    const form = new FormData();
    form.append("file", file);
    if (password) form.append("password", password);
    const res = await fetch("/api/v1/statement/parse-pdf", { method: "POST", body: form });
    const data = await res.json().catch(() => null) as { ok?: boolean; code?: string; error?: string; text?: string } | null;
    if (!res.ok || !data?.ok || !data.text) {
      const message = data?.error || t("viewImport.recognitionFailed");
      const error = new Error(message) as Error & { code?: string };
      error.code = data?.code;
      throw error;
    }
    return data.text;
  }

  async function parseByServer(text: string) {
    const res = await fetch("/api/v1/statement/parse", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text }),
    });
    const data = await res.json().catch(() => null) as { ok?: boolean; error?: string; items?: StatementImportPreviewItem[] } | null;
    if (!res.ok || !data?.ok) throw new Error(data?.error || t("viewImport.recognitionFailed"));
    return Array.isArray(data.items) ? data.items : [];
  }

  /**
   * 一次「确认导入」只登记一条撤销记录。10 个分批请求各自返回的新建明细 id 在这里
   * 汇总后一次提交，不能每批各登记一次（那会变成 10 条，而通用撤销只撤最新一条）。
   * 登记失败不影响已经落账的导入结果。
   */
  async function registerImportUndo(entryIds: string[]) {
    if (entryIds.length === 0) return;
    try {
      await fetch("/api/v1/undo/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ entryIds }),
      });
    } catch {
      // 撤销登记是附加能力，失败时保留原导入结果
    }
  }

  async function confirmImport(
    items: StatementImportPreviewItem[],
    options?: { createLiabilityAccounts?: boolean; forceCreateOwnedMoneyAccounts?: boolean },
  ) {
    if (items.length === 0) return;
    // 重复检测统一在预览弹窗确认时做（StatementImportPreviewDialog.confirmSelected），
    // 那里拿到的是全量勾选行，不会被下面的 10 批拆分切碎。
    setBusy(true);
    setStatus(t("viewImport.importingBills"));
    setImportProgress({ imported: 0, total: items.length });
    let createdCount = 0;
    let skippedCount = 0;
    let importedRows = 0;
    const createdEntryIds: string[] = [];
    try {
      const requestBody = (batchItems: StatementImportPreviewItem[], isLastBatch: boolean) => JSON.stringify({
        items: batchItems,
        defaultAccountName: statementDefaultAccountName(props),
        autoCreateAccounts: false,
        createLiabilityAccounts: options?.createLiabilityAccounts === true,
        forceCreateOwnedMoneyAccounts: options?.forceCreateOwnedMoneyAccounts === true,
        // 末批标记：服务端只在末批对全部受影响账户做一次余额重算
        isLastBatch,
        // 10 批同属一次确认：撤销记录在循环结束后由前端统一登记一条
        skipUndoRegistration: true,
        // 余额校准行放最后一批：所有交易记录落库后再校准余额
        ...(isLastBatch && balanceAdjustments.length > 0 ? { balanceAdjustments } : {}),
      });

      // 与基金/股票导入一致：拆成最多 10 批顺序提交，单批事务小、避免 NAS 反代超时。
      // 但小账单不该被切成 10 个 2 行的请求：每批都有固定开销（分类规整、归属校验、
      // 缓存预热），至少 200 行一批，几百行的账单实际只发 1-2 次。
      const IMPORT_BATCH_SIZE = Math.max(200, Math.ceil(items.length / 10));
      // 服务端每批都回报「本次真正碰过的账户」（含转账对手账户、余额校准账户）。
      // 这里取并集，导入结束后一次性用它触发刷新；只刷当前打开的那个账户会漏掉对手账户。
      const refreshedAccountIds = new Set<string>();
      for (let start = 0; start < items.length; start += IMPORT_BATCH_SIZE) {
        const batchItems = items.slice(start, start + IMPORT_BATCH_SIZE);
        const isLastBatch = start + IMPORT_BATCH_SIZE >= items.length;
        setImportProgress({ imported: importedRows, total: items.length });
        const res = await fetch("/api/v1/statement/import", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: requestBody(batchItems, isLastBatch),
        });
        const data = await res.json().catch(() => null) as { ok?: boolean; error?: string; createdCount?: number; skippedCount?: number; accountIds?: string[]; ids?: string[]; createdAnchorIds?: string[]; errors?: Array<{ error?: string }> } | null;
        if (!res.ok || !data?.ok) {
          throw new Error(data?.error || data?.errors?.[0]?.error || t("creditBill.importFailed"));
        }
        createdCount += data.createdCount ?? 0;
        skippedCount += data.skippedCount ?? 0;
        for (const id of data.ids ?? []) if (typeof id === "string" && id) createdEntryIds.push(id);
        for (const id of data.createdAnchorIds ?? []) if (typeof id === "string" && id) createdEntryIds.push(id);
        for (const accountId of data.accountIds ?? []) {
          if (typeof accountId === "string" && accountId) refreshedAccountIds.add(accountId);
        }
        importedRows += batchItems.length;
        setImportProgress({ imported: importedRows, total: items.length });
      }
      await registerImportUndo(createdEntryIds);
      setStatus(t("creditBill.importExcelSuccess", { created: createdCount, skipped: skippedCount }));
      setBalanceAdjustments([]);
      setPreviewOpen(false);
      setPreviewItems([]);
      // 流水导完还有基金页签在等：直接切过去，别把用户关在门外。
      if (fundPreviewFile) setPreviewTab("fund");
      dispatchFinanceDataChanged({
        reason: "statement-excel-import",
        accountIds: refreshedAccountIds.size > 0 ? Array.from(refreshedAccountIds) : [props.accountId],
      });
    } catch (error) {
      // 部分批次已落账但没有回滚：仍要能用一次撤销把它们整体撤掉。
      await registerImportUndo(createdEntryIds);
      const reason = error instanceof Error ? error.message : String(error);
      if (importedRows > 0 && items.length > importedRows) {
        setStatus(t("viewImport.statementImportPartialFailed", {
          imported: importedRows,
          remaining: items.length - importedRows,
          reason,
        }));
      } else {
        setStatus(t("viewImport.failed", { reason }));
      }
    } finally {
      setBusy(false);
      setImportProgress(null);
    }
  }

  async function openExcelExportDialog() {
    const spec = props.excelExport;
    if (!spec) return;
    const dateColumnIndex = spec.dateColumnIndex ?? 0;
    const scope = resolveExportScope(spec, spec.defaultScope ?? "");
    setOpen(false);
    setExcelExportScope(scope?.key ?? "");
    const bounds = exportDateBounds(scope?.rows ?? spec.rows, dateColumnIndex);
    let defaultRange = scope?.fixedDateRange ?? scope?.defaultDateRange ?? spec.defaultDateRange;
    if (!scope?.fixedDateRange) {
      const loadDefault = scope?.loadDefaultDateRange ?? spec.loadDefaultDateRange;
      if (loadDefault) {
        try {
          const fresh = await loadDefault();
          if (fresh) defaultRange = fresh;
        } catch {
          // 取整份边界失败就沿用调用方已经算好的初值；rows 仍是最后兜底。
        }
      }
    }
    setExcelExportStart(parseExportDate(defaultRange?.start) || bounds.start);
    setExcelExportEnd(parseExportDate(defaultRange?.end) || bounds.end);
    setExcelExportError("");
    setExcelExportOpen(true);
  }

  async function handleExcelExportScopeChange(nextKey: string) {
    const spec = props.excelExport;
    if (!spec) return;
    const scope = resolveExportScope(spec, nextKey);
    setExcelExportScope(scope?.key ?? nextKey);
    setExcelExportError("");
    if (!scope) return;
    const dateColumnIndex = spec.dateColumnIndex ?? 0;
    const bounds = exportDateBounds(scope.rows ?? spec.rows, dateColumnIndex);
    let range = scope.fixedDateRange ?? scope.defaultDateRange;
    if (!scope.fixedDateRange && scope.loadDefaultDateRange) {
      try {
        const fresh = await scope.loadDefaultDateRange();
        if (fresh) range = fresh;
      } catch {
        // 保持该范围已有初值，拿不到就回退 rows 推导。
      }
    }
    setExcelExportStart(parseExportDate(range?.start) || bounds.start);
    setExcelExportEnd(parseExportDate(range?.end) || bounds.end);
  }

  async function handleExcelExport() {
    const spec = props.excelExport;
    if (!spec || busy) return;
    const dateColumnIndex = spec.dateColumnIndex ?? 0;
    if (excelExportStart && excelExportEnd && excelExportStart > excelExportEnd) {
      setExcelExportError(t("viewImport.dateRangeInvalid"));
      return;
    }
    setBusy(true);
    setExcelExportError("");
    try {
      const scope = resolveExportScope(spec, excelExportScope);
      const loadRows = scope?.loadRows ?? spec.loadRows;
      const baseFilename = scope?.filename ?? spec.filename;
      // 有 `loadRows` 就以服务端按区间重取的那份为准：表格里的 `rows` 只是当前
      // 显示范围 / 当前页，而且可能已经过了表头筛选，拿它导出会漏记录。
      const sourceRows = loadRows
        ? await loadRows({ start: excelExportStart, end: excelExportEnd })
        : scope?.rows ?? spec.rows;
      const [header = [], ...bodyRows] = sourceRows;
      const filteredRows = bodyRows.filter((row) => {
        const date = parseExportDate(row[dateColumnIndex]);
        if (!date) return false;
        if (excelExportStart && date < excelExportStart) return false;
        if (excelExportEnd && date > excelExportEnd) return false;
        return true;
      });
      if (filteredRows.length === 0) {
        setExcelExportError(t("viewImport.noRowsInRange"));
        return;
      }
      const filename = spec.showDateRange === false
        ? baseFilename
        : filenameWithDateRange(baseFilename, excelExportStart, excelExportEnd, t("creditBill.all"));
      await exportRowsToXlsx(
        [header, ...filteredRows],
        filename,
        spec.sheetName ?? t("viewImport.details"),
      );
      setExcelExportOpen(false);
      setStatus(t("viewImport.exportedCount", { count: filteredRows.length }));
    } catch (error) {
      setExcelExportError(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  }

  // 一张账单拆成两个页签：资金收支（已剔除基金行）/ 基金买卖。
  // 只有两者都在时才有页签条；只有基金（基金交易表 / 财智基金明细）时基金页是唯一一页。
  const splitPreviewTabs = Boolean(fundPreviewFile) && previewItems.length > 0;
  // 当前实际要显示的页：**不能**直接用 previewTab —— 纯基金导入时没有页签条可切，
  // previewTab 还停在初始值 "statement"，两个窗口就都被 hidden 掉（用户 2026-11-04：
  // 「已识别 N 条，进入导入预览」但没有任何窗口弹出）。
  const activePreviewTab: "statement" | "fund" = splitPreviewTabs
    ? previewTab
    : fundPreviewFile
      ? "fund"
      : "statement";
  const importPreviewTabs = splitPreviewTabs ? (
    <ImportPreviewTabs
      tabs={[
        { key: "statement", label: t("batchImport.previewTab.cashFlow"), count: previewItems.length },
        { key: "fund", label: t("batchImport.previewTab.fundTrades"), count: fundTradeCount },
      ]}
      active={activePreviewTab}
      onChange={(key) => setPreviewTab(key === "fund" ? "fund" : "statement")}
    />
  ) : null;

  const activeExportScope = props.excelExport ? resolveExportScope(props.excelExport, excelExportScope) : null;

  return (
    <div ref={menuRef} className={["relative inline-flex items-center", props.className ?? ""].filter(Boolean).join(" ")}>
      {processingFile ? (
        <ModalLayer className="fixed inset-0 flex items-center justify-center bg-slate-900/45 px-4 py-6">
          <div role="status" aria-live="polite" className="modal-width-compact rounded-xl border border-blue-200 bg-white p-5 text-sm shadow-2xl">
            <div className="flex items-start gap-3">
              <div className="mt-0.5 h-5 w-5 shrink-0 animate-spin rounded-full border-2 border-blue-200 border-t-blue-600" />
              <div className="min-w-0">
                <div className="text-base font-semibold text-slate-800">{t("batchImport.processingDataTitle")}</div>
                <div className="mt-1 whitespace-normal break-words leading-5 text-slate-600">{t("batchImport.loadingOverlay")}</div>
                <div className="mt-2 whitespace-normal break-words text-xs leading-5 text-slate-500">{t("batchImport.processingDataHint")}</div>
              </div>
            </div>
          </div>
        </ModalLayer>
      ) : null}
      {pdfPasswordPrompt ? (
        <ModalLayer className="fixed inset-0 z-[60] flex items-center justify-center bg-slate-900/45 px-4 py-6">
          <form
            className="modal-width-compact rounded-xl border border-slate-200 bg-white p-5 shadow-2xl"
            onSubmit={(event) => {
              event.preventDefault();
              const password = pdfPasswordPrompt.password.trim();
              if (!password) {
                setPdfPasswordPrompt({ ...pdfPasswordPrompt, error: t("viewImport.pdfPasswordEmpty") });
                return;
              }
              const pending = pdfPasswordPrompt.file;
              setPdfPasswordPrompt(null);
              void handleImportFile(pending, password);
            }}
          >
            <div className="text-sm font-semibold text-slate-800">{t("viewImport.pdfPasswordTitle")}</div>
            <div className="mt-1 text-xs leading-5 text-slate-500">{t("viewImport.pdfPasswordHint")}</div>
            <input
              type="password"
              autoFocus
              autoComplete="off"
              className="form-input mt-3 w-full text-sm"
              value={pdfPasswordPrompt.password}
              placeholder={t("viewImport.pdfPasswordPlaceholder")}
              onChange={(event) => setPdfPasswordPrompt({ ...pdfPasswordPrompt, password: event.target.value })}
            />
            {pdfPasswordPrompt.error ? (
              <div className="mt-1.5 text-xs text-red-600">{pdfPasswordPrompt.error}</div>
            ) : null}
            <div className="mt-4 flex items-center justify-end gap-2">
              <button
                type="button"
                className="rounded-md border border-slate-200 bg-white px-3 py-1.5 text-xs text-slate-600 hover:bg-slate-50"
                onClick={() => setPdfPasswordPrompt(null)}
              >
                {t("common.cancel")}
              </button>
              <button
                type="submit"
                className="rounded-md bg-blue-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-blue-700"
              >
                {t("viewImport.pdfPasswordSubmit")}
              </button>
            </div>
          </form>
        </ModalLayer>
      ) : null}
      <button
        type="button"
        data-basic-detail-import={props.dataBasicDetailImport ? true : undefined}
        onClick={() => setOpen((value) => !value)}
        disabled={busy}
        className="inline-flex h-7 items-center gap-1.5 rounded-md border border-slate-200 bg-white px-2 text-xs text-slate-600 hover:bg-blue-50 hover:text-blue-600 disabled:cursor-not-allowed disabled:opacity-50"
        title={t("viewImport.title")}
      >
        <Upload className="h-3.5 w-3.5" />
        {t("creditBill.importMenu")}
        <ChevronDown className="h-3 w-3" />
      </button>
      {open ? (
        <div className="absolute left-0 top-8 z-50 w-max min-w-full max-w-[min(80vw,260px)] overflow-hidden rounded-md border border-slate-200 bg-white py-1 text-left shadow-lg">
          {props.exportItems?.map((item) => item.href ? (
            <a
              key={`${item.label}:${item.href}`}
              href={item.href}
              download={item.download}
              onClick={() => setOpen(false)}
              className="flex w-full items-center justify-start gap-2 whitespace-nowrap px-3 py-2 text-left text-xs text-slate-700 hover:bg-slate-50"
            >
              <Download className="h-3.5 w-3.5 shrink-0" />
              <span className="min-w-0 truncate">{item.label}</span>
            </a>
          ) : (
            <button
              key={item.label}
              type="button"
              disabled={item.disabled}
              onClick={() => {
                if (item.disabled) return;
                setOpen(false);
                item.onClick?.();
              }}
              className="flex w-full items-center justify-start gap-2 whitespace-nowrap px-3 py-2 text-left text-xs text-slate-700 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent"
            >
              <Download className="h-3.5 w-3.5 shrink-0" />
              <span className="min-w-0 truncate">{item.label}</span>
            </button>
          ))}
          {props.excelExport ? (
            <button
              type="button"
              onClick={() => void openExcelExportDialog()}
              className="flex w-full items-center justify-start gap-2 whitespace-nowrap px-3 py-2 text-left text-xs text-slate-700 hover:bg-slate-50"
            >
              <FileSpreadsheet className="h-3.5 w-3.5 shrink-0" />
              <span className="min-w-0 truncate">{props.excelExport.label ?? t("viewImport.exportExcel")}</span>
            </button>
          ) : null}
          <button
            type="button"
            onClick={() => void handleExportTemplate()}
            className="flex w-full items-center justify-start gap-2 whitespace-nowrap px-3 py-2 text-left text-xs text-slate-700 hover:bg-slate-50"
          >
            <Download className="h-3.5 w-3.5 shrink-0" />
            <span className="min-w-0 truncate">{t("creditBill.exportTemplate")}</span>
          </button>
          <button
            type="button"
            onClick={() => {
              setOpen(false);
              inputRef.current?.click();
            }}
            className="flex w-full items-center justify-start gap-2 whitespace-nowrap px-3 py-2 text-left text-xs text-slate-700 hover:bg-slate-50"
          >
            <FileSpreadsheet className="h-3.5 w-3.5 shrink-0" />
            <span className="min-w-0 truncate">{t("creditBill.importExcel")}</span>
          </button>
          {props.mailImport ? (
            <button
              type="button"
              onMouseEnter={() => prefetchMailImportPanel()}
              onClick={() => {
                setOpen(false);
                setMailImportOpen(true);
              }}
              className="flex w-full items-center justify-start gap-2 whitespace-nowrap px-3 py-2 text-left text-xs text-slate-700 hover:bg-slate-50"
            >
              <MailSearch className="h-3.5 w-3.5 shrink-0" />
              <span className="min-w-0 truncate">{t("creditBill.importMail")}</span>
            </button>
          ) : null}
        </div>
      ) : null}
      <input
        ref={inputRef}
        type="file"
        accept={
          // PDF 只能进流水通道（基金/股票页签的文件仍然是 Excel 模板）。
          props.kind === "normal"
            ? ".pdf,application/pdf,.eml,message/rfc822,.xlsx,.xls,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,application/vnd.ms-excel"
            : ".xlsx,.xls,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,application/vnd.ms-excel"
        }
        className="hidden"
        onChange={(event) => {
          const file = event.target.files?.[0];
          if (file) void handleImportFile(file);
        }}
      />
      {props.mailImport ? (
        <CreditBillMailImportDialog
          open={mailImportOpen}
          onClose={() => setMailImportOpen(false)}
          accountId={props.mailImport.accountId ?? props.accountId}
          accountName={props.mailImport.accountName}
        />
      ) : null}
      <StatementImportPreviewDialog
        open={previewOpen}
        // 切到「基金买卖」时只隐藏、不卸载：卸载会重新拉账本、重建表格，整页闪一下。
        hidden={activePreviewTab !== "statement"}
        title={t("viewImport.previewTitle")}
        // 描述行取消（2026-11-04 用户）：「普通账户和信用卡账户使用同一张账单记录 Excel 表…」
        // 与标题重复解释用法，标题栏只留标题一行。
        items={previewItems}
        balanceAdjustments={balanceAdjustments}
        defaultAccountName={statementDefaultAccountName(props)}
        sourceAccountId={props.kind === "normal" ? props.accountId : null}
        sourceFileName={previewSourceFileName}
        busy={busy}
        importProgress={importProgress}
        tabs={importPreviewTabs}
        onClose={() => setPreviewOpen(false)}
        onConfirm={confirmImport}
      />
      <FundImportPreviewDialog
        open={Boolean(fundPreviewFile)}
        // 与「收支明细」窗口并存：切页签只切显示，基金预览保持已解析状态（切回去不用再等）。
        hidden={activePreviewTab !== "fund"}
        file={fundPreviewFile}
        context={fundPreviewContext}
        tabs={importPreviewTabs}
        sourceLabel={previewSourceFileName}
        onClose={() => {
          setFundPreviewFile(null);
          setFundPreviewContext(null);
          setFundTradeCount(0);
          setPreviewTab("statement");
        }}
        onImported={({ count }) => {
          setStatus(t("batchImport.fundImportSuccess", { count, redirectNote: "" }));
        }}
      />
      <StockImportPreviewDialog
        open={stockPreviewOpen}
        items={stockPreviewItems}
        context={stockPreviewContext}
        onClose={() => {
          setStockPreviewOpen(false);
          setStockPreviewItems([]);
          setStockPreviewContext(null);
        }}
        onImported={({ created, skipped }) => {
          setStatus(t("viewImport.stockImportSuccess", { created, skipped }));
        }}
      />
      {props.excelExport && excelExportOpen ? (
        <SimpleModal
          open={excelExportOpen}
          onClose={() => setExcelExportOpen(false)}
          closeDisabled={busy}
          title={props.excelExport.title ?? t("viewImport.exportExcel")}
          description={props.excelExport.description ?? t("viewImport.exportDescription")}
          footer={
            <button type="button" onClick={() => void handleExcelExport()} className="primary-button h-8 px-3 text-xs" disabled={busy}>
              {busy ? t("viewImport.exporting") : t("viewImport.export")}
            </button>
          }
        >
          <div className="space-y-3">
            {props.excelExport.scopeOptions?.length ? (
              <label className="block">
                <span className="mb-1 block text-xs font-medium text-slate-600">{t("viewImport.exportScope")}</span>
                <select
                  value={activeExportScope?.key ?? ""}
                  onChange={(event) => void handleExcelExportScopeChange(event.target.value)}
                  className="form-input"
                  disabled={busy}
                >
                  {props.excelExport.scopeOptions.map((option) => (
                    <option key={option.key} value={option.key}>{option.label}</option>
                  ))}
                </select>
              </label>
            ) : null}
            {props.excelExport.showDateRange !== false ? (
              <>
                <label className="block">
                  <span className="mb-1 block text-xs font-medium text-slate-600">{t("viewImport.exportStartDate")}</span>
                  <DateStepper value={excelExportStart} onChange={setExcelExportStart} disabled={busy || Boolean(activeExportScope?.fixedDateRange)} />
                </label>
                <label className="block">
                  <span className="mb-1 block text-xs font-medium text-slate-600">{t("viewImport.exportEndDate")}</span>
                  <DateStepper value={excelExportEnd} onChange={setExcelExportEnd} disabled={busy || Boolean(activeExportScope?.fixedDateRange)} />
                </label>
              </>
            ) : null}
            {excelExportError ? <div className="rounded bg-red-50 px-3 py-2 text-xs text-red-700">{excelExportError}</div> : null}
          </div>
        </SimpleModal>
      ) : null}
      {status ? <span className="ml-2 max-w-64 truncate text-xs text-slate-500" title={status}>{status}</span> : null}
    </div>
  );
}
