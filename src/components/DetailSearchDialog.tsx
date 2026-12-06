"use client";

import { useEffect, useState } from "react";
import { Search } from "lucide-react";
import { SimpleModal } from "./SimpleModal";
import { SmartSelect } from "./SmartSelect";
import { useI18n } from "@/lib/i18n";
import {
  DETAIL_SEARCH_TYPES,
  detailSearchFormConditionCount,
  detailSearchFormIsEmpty,
  emptyDetailSearchForm,
  normalizeDetailSearchForm,
  type DetailSearchForm,
  type DetailSearchType,
} from "@/lib/detail-search";

export type DetailSearchAutoOption = { value: string; label: string };

/**
 * 明细「查找」窗。
 *
 * 只做条件录入，**不做任何候选值汇总**：账户 / 分类选项来自页面已有的
 * `accountOptions` / `categoryOptions`，类型是固定枚举，其余是输入框。
 * 所以点开窗口是 O(1)，不会因为账本有几万行而卡住（旧表头漏斗那种
 * 「遍历全部已取回行再 distinct」的活不在这里干）。
 *
 * 条件最终由 `detailSearchFormToFilters` 翻成服务端 filters 下推 SQL，
 * 与时间轴 `range` 同级：总数 / 页码 / 导出都按筛选后的结果集算。
 */
export function DetailSearchDialog({
  open,
  initialForm,
  accountOptions,
  categoryOptions,
  onClose,
  onApply,
  onReset,
}: {
  open: boolean;
  initialForm: DetailSearchForm | null;
  accountOptions: DetailSearchAutoOption[];
  categoryOptions: DetailSearchAutoOption[];
  onClose: () => void;
  onApply: (form: DetailSearchForm) => void;
  onReset: () => void;
}) {
  const { t } = useI18n();
  const [draft, setDraft] = useState<DetailSearchForm>(() =>
    initialForm ? normalizeDetailSearchForm(initialForm) : emptyDetailSearchForm(),
  );

  useEffect(() => {
    if (!open) return;
    setDraft(initialForm ? normalizeDetailSearchForm(initialForm) : emptyDetailSearchForm());
  }, [open, initialForm]);

  const accountSelectOptions = accountOptions.map((option) => ({ id: option.value, label: option.label }));
  const categorySelectOptions = categoryOptions.map((option) => ({ id: option.value, label: option.label }));
  const activeCount = detailSearchFormConditionCount(draft);
  const chipClass = (active: boolean) =>
    `inline-flex h-[var(--field-h-dense)] items-center rounded-full border px-3 text-xs transition-colors ${
      active
        ? "border-blue-500 bg-blue-50 text-blue-700"
        : "border-slate-200 bg-white text-slate-600 hover:bg-slate-50"
    }`;

  const toggleType = (type: DetailSearchType) => {
    setDraft((current) => ({
      ...current,
      types: current.types.includes(type)
        ? current.types.filter((item) => item !== type)
        : [...current.types, type],
    }));
  };

  return (
    <SimpleModal
      open={open}
      title={t("basicDetail.search.title")}
      description={t("basicDetail.search.hint")}
      icon={<Search className="h-4 w-4 text-blue-600" />}
      width="lg"
      onClose={onClose}
      footer={
        <>
          <button
            type="button"
            className="secondary-button px-3"
            onClick={() => {
              setDraft(emptyDetailSearchForm());
              onReset();
            }}
          >
            {t("basicDetail.search.reset")}
          </button>
          <button
            type="button"
            className="primary-button px-4"
            onClick={() => onApply(normalizeDetailSearchForm(draft))}
            disabled={detailSearchFormIsEmpty(draft)}
          >
            {activeCount > 0 ? t("basicDetail.search.applyWithCount", { count: activeCount }) : t("basicDetail.search.apply")}
          </button>
        </>
      }
    >
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <label className="block sm:col-span-2">
          <span className="mb-1 block text-xs font-medium text-slate-500">{t("basicDetail.search.keyword")}</span>
          <input
            className="form-input w-full"
            value={draft.keyword}
            placeholder={t("basicDetail.search.keywordPlaceholder")}
            onChange={(event) => setDraft((current) => ({ ...current, keyword: event.target.value }))}
          />
        </label>

        <label className="block">
          <span className="mb-1 block text-xs font-medium text-slate-500">{t("basicDetail.search.dateFrom")}</span>
          <input
            type="date"
            className="form-input w-full"
            value={draft.from}
            onChange={(event) => setDraft((current) => ({ ...current, from: event.target.value }))}
          />
        </label>
        <label className="block">
          <span className="mb-1 block text-xs font-medium text-slate-500">{t("basicDetail.search.dateTo")}</span>
          <input
            type="date"
            className="form-input w-full"
            value={draft.to}
            onChange={(event) => setDraft((current) => ({ ...current, to: event.target.value }))}
          />
        </label>

        <label className="block">
          <span className="mb-1 block text-xs font-medium text-slate-500">{t("basicDetail.search.amountFrom")}</span>
          <input
            inputMode="decimal"
            className="form-input w-full"
            value={draft.amountFrom}
            placeholder={t("basicDetail.search.amountPlaceholder")}
            onChange={(event) => setDraft((current) => ({ ...current, amountFrom: event.target.value }))}
          />
        </label>
        <label className="block">
          <span className="mb-1 block text-xs font-medium text-slate-500">{t("basicDetail.search.amountTo")}</span>
          <input
            inputMode="decimal"
            className="form-input w-full"
            value={draft.amountTo}
            placeholder={t("basicDetail.search.amountPlaceholder")}
            onChange={(event) => setDraft((current) => ({ ...current, amountTo: event.target.value }))}
          />
        </label>

        <div className="sm:col-span-2">
          <span className="mb-1 block text-xs font-medium text-slate-500">{t("basicDetail.search.amountDirection")}</span>
          <div className="flex flex-wrap gap-2">
            {(
              [
                ["", "basicDetail.search.flowAny"],
                ["out", "basicDetail.search.flowOut"],
                ["in", "basicDetail.search.flowIn"],
              ] as const
            ).map(([value, labelKey]) => (
              <button
                key={value || "any"}
                type="button"
                className={chipClass(draft.flow === value)}
                onClick={() => setDraft((current) => ({ ...current, flow: value }))}
              >
                {t(labelKey)}
              </button>
            ))}
          </div>
        </div>

        <div className="sm:col-span-2">
          <span className="mb-1 block text-xs font-medium text-slate-500">{t("basicDetail.search.type")}</span>
          <div className="flex flex-wrap gap-2">
            {DETAIL_SEARCH_TYPES.map((type) => (
              <button
                key={type}
                type="button"
                className={chipClass(draft.types.includes(type))}
                onClick={() => toggleType(type)}
              >
                {t(`transaction.type.${type}`)}
              </button>
            ))}
          </div>
        </div>

        <div className="sm:col-span-2">
          <span className="mb-1 block text-xs font-medium text-slate-500">{t("basicDetail.search.account")}</span>
          <SmartSelect
            mode="multi"
            value={draft.accountIds}
            onChange={(ids) => setDraft((current) => ({ ...current, accountIds: ids }))}
            options={accountSelectOptions}
            placeholder={t("basicDetail.search.allAccounts")}
            behavior={{ clearable: true, removableChips: true }}
          />
        </div>

        <div className="sm:col-span-2">
          <span className="mb-1 block text-xs font-medium text-slate-500">{t("basicDetail.search.category")}</span>
          <SmartSelect
            mode="multi"
            value={draft.categoryIds}
            onChange={(ids) => setDraft((current) => ({ ...current, categoryIds: ids }))}
            options={categorySelectOptions}
            placeholder={t("basicDetail.search.allCategories")}
            behavior={{ clearable: true, removableChips: true }}
          />
        </div>
      </div>
    </SimpleModal>
  );
}
