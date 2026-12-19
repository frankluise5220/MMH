"use client";

import type { ReactNode } from "react";
import { X } from "lucide-react";

import { useI18n } from "@/lib/i18n";

/**
 * 导入预览窗口的标题栏 —— 账单预览与基金预览**共用同一个组件**，两边的字号、行高、
 * 高度完全一致，切换页签时标题栏不会变高变矮、内容不会上下跳（用户 2026-10-30：
 * 「两边的字体应该一样大写，在切换标签时，不至于闪烁」）。
 *
 * 标题用 `text-base`（弹窗级标题的惯例字号，用户 2026-10-30：「主题字体应该大一点」），
 * 说明一行截断。**标题栏只放这两行**：账单侧原来的第三行（账单金额 / 账期 / 还款日）
 * 已挪进账单卡片内部顶部 —— 否则基金侧要么跟着留一行空白（用户：「下面空了一行」），
 * 要么两边高度差一行、切换时页签条又跳回去。
 *
 * 导入前的提醒（账单档案不一致、账单汇总与识别合计不一致等）统一走 `notice` 槽位，
 * 固定在窗口标题栏下方这一处，不散落在各页签/卡片内部。
 */
export function ImportPreviewHeader({
  title,
  description,
  onClose,
  closeDisabled = false,
  notice = null,
}: {
  title: string;
  description?: string | null;
  onClose: () => void;
  closeDisabled?: boolean;
  notice?: ReactNode;
}) {
  const { t } = useI18n();
  return (
    <div className="shrink-0 border-b border-slate-200">
      <div className="flex items-start justify-between gap-3 pl-4 pr-3 py-3">
        <div className="min-w-0 flex-1">
          <div className="truncate text-base font-semibold leading-6 text-slate-800">{title}</div>
          {description ? <div className="mt-0.5 truncate text-xs leading-4 text-slate-500">{description}</div> : null}
        </div>
        <button
          type="button"
          className="secondary-button inline-flex h-8 w-8 shrink-0 items-center justify-center px-0"
          onClick={onClose}
          disabled={closeDisabled}
          title={t("table.close")}
          aria-label={t("table.close")}
        >
          <X className="h-4 w-4 shrink-0" />
        </button>
      </div>
      {notice ? (
        <div
          className="space-y-0.5 border-t border-amber-100 bg-amber-50 px-4 py-2 text-xs leading-4 text-amber-700"
          role="status"
          aria-live="polite"
        >
          {notice}
        </div>
      ) : null}
    </div>
  );
}
