import type { EntryEditField } from "@/lib/entry-edit-refresh";

export type BatchViewAccountSide = "account" | "toAccount";

export type BatchReplaceField = "date" | "postedAt" | "type" | "amount" | "inflow" | "outflow" | "account" | "viewAccount" | "toAccount" | "outflowAccount" | "inflowAccount" | "liabilityAccount" | "counterpartyAccount" | "categoryId" | "institution" | "tagId" | "appendTagId" | "remark";

type BatchReplaceRequest = {
  ids: string[];
  field: BatchReplaceField;
  value: string;
  /** 逐行值（公式按每行算出不同结果时用）；未提供的 id 退回统一的 value。 */
  values?: Partial<Record<string, string>>;
  contextAccountId?: string | null;
  contextAccountIds?: string[];
  /** 每行界面「账户」列显示的是哪一侧；服务端按它定位本方/展示账户。 */
  viewAccountSides?: Partial<Record<string, BatchViewAccountSide>>;
  /** 每行界面金额列显示的带符号金额（展示账户视角）；批量改金额按它定方向。 */
  viewAmounts?: Partial<Record<string, number>>;
};

type BatchReplaceResult = {
  ok: boolean;
  updatedCount?: number;
  changed?: Array<{ id: string; date: string; oldValue: string; newValue: string; field: string }>;
  /** 本次实际改到的账户（事件影响域）。 */
  accountIds?: string[];
  /** 实际改到的编辑维度；未识别字段时缺省（保守按结构变化）。 */
  editFields?: EntryEditField[];
  /** false = 只改文本类字段，账户余额未变。 */
  balanceChanged?: boolean;
  /** 余额确实变了的账户（balanceChanged=false 时为空）。 */
  balanceAccountIds?: string[];
  notFoundIds?: string[];
  skippedNoFlowSide?: number;
  code?: string;
  error?: string;
};

export async function batchReplaceEntries(request: BatchReplaceRequest): Promise<BatchReplaceResult> {
  const ids = Array.from(new Set(request.ids.map((id) => id.trim()).filter(Boolean)));
  if (ids.length === 0) return { ok: false, error: "请先勾选记录" };

  const value = request.value.trim();
  const valueById = request.values;
  const hasPerRowValues = Boolean(valueById && Object.keys(valueById).length > 0);
  if (!["remark", "categoryId", "postedAt", "institution", "tagId", "appendTagId"].includes(request.field) && !value && !hasPerRowValues) return { ok: false, error: "请输入替换值" };

  const updates = ids.map((id) => {
    const side = request.viewAccountSides?.[id];
    const viewAmount = request.viewAmounts?.[id];
    const rowValue = valueById?.[id] !== undefined ? String(valueById[id]).trim() : value;
    return {
      id,
      [request.field]: rowValue,
      ...(side === "account" || side === "toAccount" ? { viewAccountSide: side } : {}),
      ...(typeof viewAmount === "number" && Number.isFinite(viewAmount) ? { viewAmount } : {}),
    };
  });
  const res = await fetch("/api/v1/entries/batch-update", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      updates,
      contextAccountId: request.contextAccountId ?? undefined,
      contextAccountIds: request.contextAccountIds?.length ? request.contextAccountIds : undefined,
    }),
  });
  const data = await res.json().catch(() => ({ ok: false, error: "批量替换失败" }));
  return data;
}
