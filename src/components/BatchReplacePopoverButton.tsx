"use client";

import { ChevronDown, Pencil, X } from "lucide-react";
import { createPortal } from "react-dom";
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { CalcInput, evaluateCalcInputExpression } from "@/components/CalcInput";
import { DateStepper } from "@/components/DateStepper";
import { useDerivedLayerZIndex } from "@/components/ModalLayer";
import { TABLE_HINT_MAX_SHOWS, useHint } from "@/components/HintLayer";
import { SmartSelect, type SmartSelectOption, type SmartSelectProps } from "@/components/SmartSelect";
import { evaluateAmountFieldExpression, hasAmountFieldReference } from "@/lib/amount-field-expression";
import { batchReferenceNames, buildBatchReferenceValues, type BatchReferenceColumn } from "@/lib/batch-column-references";
import { useI18n } from "@/lib/i18n";

type BatchReplaceInputKind = "date" | "text" | "number" | "select" | "smartSelect";

export type BatchReplaceOption = {
  value: string;
  label: string;
  subLabel?: string;
  title?: string;
  color?: string | null;
  isHeader?: boolean;
  isGroup?: boolean;
  parentId?: string;
  kind?: string | null;
  investProductType?: string | null;
  liabilityDirection?: string | null;
  institutionId?: string | null;
  currency?: string | null;
  categoryType?: string | null;
};

type BatchReplaceSmartSelectBehavior = Extract<SmartSelectProps, { mode: "single" }>["behavior"];

const nativeControlClassName = "form-input appearance-none text-sm";
const nativeControlStyle = { paddingRight: 34 };

export type BatchReplaceFieldConfig<Field extends string> = {
  value: Field;
  label: string;
  kind: BatchReplaceInputKind;
  options?: BatchReplaceOption[];
  placeholder?: string;
  allowEmpty?: boolean;
  precision?: number;
  allowAmountFieldReferences?: boolean;
  smartSelectBehavior?: BatchReplaceSmartSelectBehavior;
  /**
   * 选中该字段时显示在面板里的说明（灰底小字）。
   * 「流入 / 流出 / 金额」这类看起来相近、实际语义差别很大的字段必须写清楚，
   * 否则用户不知道改的是数值还是方向（2026-11-17 用户在往来款界面提出）。
   */
  hint?: string;
};

type Props<Field extends string, Row = unknown> = {
  fields: BatchReplaceFieldConfig<Field>[];
  targetCount: number;
  targetLabel?: string;
  disabledTitle?: string;
  buttonTitle?: string;
  /** 额外挂在触发按钮上的 data-* 属性（例如向导示例表需要稳定的定位标记）。 */
  triggerProps?: Record<`data-${string}`, string>;
  panelAlign?: "left" | "right";
  buttonClassName?: string;
  messageClassName?: string;
  children?: ReactNode;
  onApply: (field: Field, value: string) => Promise<string | void> | string | void;
  /**
   * 批量编辑所在表格的列（内置公式能力）：传了它，数字字段就能写 `{列名}` 表达式，
   * 按每行自己的值逐行计算。引用名自动从数字列的标题派生，新表格接入零成本。
   */
  referenceColumns?: readonly BatchReferenceColumn<Row>[];
  /** 选中的行（表达式逐行求值的取数对象）。 */
  referenceRows?: readonly Row[];
  /** 行 id：逐行结果以它为键交回调用方。 */
  getRowId?: (row: Row) => string;
  /** 各行算出的值不完全一致时走它（各行落各自的值）；全部一致时仍走 onApply。 */
  onApplyRows?: (field: Field, values: Array<{ id: string; value: string }>) => Promise<string | void> | string | void;
};

export function BatchReplacePopoverButton<Field extends string, Row = unknown>({
  fields,
  targetCount,
  targetLabel,
  disabledTitle,
  buttonTitle,
  triggerProps,
  panelAlign = "right",
  buttonClassName,
  messageClassName = "text-xs text-slate-500",
  children,
  onApply,
  referenceColumns,
  referenceRows,
  getRowId,
  onApplyRows,
}: Props<Field, Row>) {
  const { t } = useI18n();
  const effectiveTargetLabel = targetLabel ?? t("stockPanel.selected");
  const effectiveDisabledTitle = disabledTitle ?? t("stockPanel.error.selectRowsFirst");
  const firstField = fields[0]?.value;
  const triggerRef = useRef<HTMLDivElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const [open, setOpen] = useState(false);
  const [field, setField] = useState<Field | undefined>(firstField);
  const [value, setValue] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [message, setMessage] = useState("");
  const [panelStyle, setPanelStyle] = useState<CSSProperties | null>(null);
  // 面板 portal 到 body，层级必须从「所在弹窗层」派生：写死 z-[120] 会被 ModalLayer 的
  // 遮罩（1000 起）压在下面，表现为「点了批量编辑没有任何反应」。
  const zIndex = useDerivedLayerZIndex();

  const fieldConfig = useMemo(() => fields.find((item) => item.value === field) ?? fields[0], [field, fields]);
  const disabled = targetCount === 0 || fields.length === 0;
  /**
   * 内置公式能力（2026-12-14 用户裁定）：批量编辑能读取所在表格的数字列，
   * 数字字段可用 `{列名}` 表达式按每行各自的值计算（如 {本金}*{手续费率}/100），
   * 新表格传入列与行即得，不再逐表后补。
   * 引用名由数字列的标题派生（batch-column-references），数值走列自己的 filterNumber。
   */
  const expressionCapable = Boolean(
    referenceColumns && referenceColumns.length > 0 && Array.isArray(referenceRows) && typeof getRowId === "function",
  );
  const expressionActive = expressionCapable && fieldConfig?.kind === "number";
  const expressionNames = useMemo(
    () => (expressionActive && referenceColumns ? batchReferenceNames(referenceColumns) : []),
    [expressionActive, referenceColumns],
  );
  // 说明里的示例必须用当前表格真正能引用的列名（2026-12-25 用户裁定）：
  // 资金明细只有「流入 / 流出」，不能套用存单/基金的「本金 / 手续费率」示例。
  const expressionExample = useMemo(() => {
    if (!expressionActive || expressionNames.length === 0) return "";
    return `{${expressionNames[0]}}*0.5`;
  }, [expressionActive, expressionNames]);
  // 铅笔按钮是纯图标，说明走统一提示层（禁用时讲清为什么点不动）。
  const triggerHint = useHint("batch-replace-trigger", [{
    id: "batch-replace",
    label: disabled ? effectiveDisabledTitle : (buttonTitle ?? t("batchReplace.title", { label: effectiveTargetLabel, count: targetCount })),
    wrap: true,
  }], { maxShows: TABLE_HINT_MAX_SHOWS });
  const canApply = Boolean(fieldConfig) && !submitting && targetCount > 0 && (fieldConfig.allowEmpty || value.trim().length > 0);
  const preferredPanelWidth = useMemo(() => {
    if (fieldConfig?.kind !== "smartSelect") return 360;
    const behavior = fieldConfig.smartSelectBehavior;
    const dropdownWidth = behavior?.minDropdownWidth ?? 360;
    const hasExpandedGrid = Number(behavior?.expandedGroupColumns ?? 0) >= 2;
    return Math.max(360, dropdownWidth + (hasExpandedGrid ? 56 : 0));
  }, [fieldConfig]);

  /**
   * 值输入框的引用：点完字段下拉就直接敲键盘应该落在值上。焦点留在 `<select>` 里时，
   * 敲 `{` 只会触发它的首字母跳转，用户看到的就是「按键完全没反应」。
   * 下拉类字段不抢焦点（会让 SmartSelect 的候选列表自己弹出来）。
   */
  const valueFieldRef = useRef<HTMLDivElement | null>(null);
  const fieldKind = fieldConfig?.kind;
  const focusValueField = useCallback(() => {
    if (fieldKind === "select" || fieldKind === "smartSelect") return;
    // 触屏不自动抢焦点：一点开面板就弹软键盘反而挡住弹层。
    if (typeof window !== "undefined" && window.matchMedia("(hover: none)").matches) return;
    window.requestAnimationFrame(() => {
      const input = valueFieldRef.current?.querySelector("input");
      if (!input || input.disabled || input.readOnly) return;
      input.focus();
      const end = input.value.length;
      try {
        input.setSelectionRange(end, end);
      } catch {
        /* date / number 控件不支持选区，光标落在末尾即可 */
      }
    });
  }, [fieldKind]);

  useEffect(() => {
    if (open) focusValueField();
  }, [open, focusValueField]);

  useEffect(() => {
    if (!open) {
      setPanelStyle(null);
      return;
    }
    if (typeof window === "undefined") return;

    const viewportPadding = 12;
    const panelGap = 8;
    const boundaryPadding = 8;

    const updatePosition = () => {
      const trigger = triggerRef.current;
      const panel = panelRef.current;
      if (!trigger || !panel) return;

      const triggerRect = trigger.getBoundingClientRect();
      const boundary = trigger.closest("[data-batch-popover-boundary]");
      const boundaryRect =
        boundary instanceof HTMLElement ? boundary.getBoundingClientRect() : null;
      const horizontalMin = Math.max(
        viewportPadding,
        (boundaryRect?.left ?? viewportPadding) + boundaryPadding,
      );
      const horizontalMax = Math.min(
        window.innerWidth - viewportPadding,
        (boundaryRect?.right ?? window.innerWidth - viewportPadding) - boundaryPadding,
      );
      const availableWidth = Math.max(240, horizontalMax - horizontalMin);
      const nextWidth = Math.min(preferredPanelWidth, availableWidth);
      const panelHeight = panel.offsetHeight || 220;
      const leftBase = panelAlign === "right" ? triggerRect.right - nextWidth : triggerRect.left;
      const left = Math.min(Math.max(leftBase, horizontalMin), horizontalMax - nextWidth);
      const maxTop = window.innerHeight - viewportPadding - panelHeight;
      const topBelow = triggerRect.bottom + panelGap;
      const topAbove = triggerRect.top - panelHeight - panelGap;
      const shouldPlaceAbove = topBelow > maxTop && topAbove >= viewportPadding;
      const top = shouldPlaceAbove
        ? Math.max(viewportPadding, topAbove)
        : Math.max(viewportPadding, Math.min(topBelow, maxTop));

      setPanelStyle({
        position: "fixed",
        top,
        left,
        width: nextWidth,
        maxHeight: `min(24rem, calc(100vh - ${viewportPadding * 2}px))`,
      });
    };

    const rafId = window.requestAnimationFrame(updatePosition);
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (triggerRef.current?.contains(target) || panelRef.current?.contains(target)) return;
      if (target instanceof Element && target.closest("[data-smart-select-dropdown]")) return;
      setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };

    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    window.addEventListener("resize", updatePosition);
    window.addEventListener("scroll", updatePosition, true);

    return () => {
      window.cancelAnimationFrame(rafId);
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("resize", updatePosition);
      window.removeEventListener("scroll", updatePosition, true);
    };
  }, [open, panelAlign, preferredPanelWidth]);

  /**
   * 公式落值只改「数字从哪来」，不改落账路径：逐行算出的字面值仍交给调用方
   * 既有 onApply/onApplyRows（→ 既有批量端点），服务端的关联重算
   * （基金 feeRate→手续费→份额、逆回购 fee→资金腿/收益/余额）原样触发。
   */
  async function applyReplace() {
    if (!fieldConfig || !canApply) return;
    setSubmitting(true);
    setMessage("");
    try {
      const trimmed = value.trim();
      if (expressionActive && hasAmountFieldReference(trimmed)) {
        const results: Array<{ id: string; value: string }> = [];
        let failed = 0;
        for (const row of referenceRows ?? []) {
          const computed = evaluateAmountFieldExpression(
            trimmed,
            0,
            buildBatchReferenceValues(referenceColumns ?? [], row),
          );
          if (computed == null || !Number.isFinite(computed)) {
            failed += 1;
            continue;
          }
          if (!getRowId) continue;
          results.push({ id: getRowId(row), value: computed.toFixed(fieldConfig.precision ?? 2) });
        }
        if (failed > 0 || results.length === 0) {
          setMessage(t("batchReplace.expressionRowError", { count: failed || (referenceRows ?? []).length }));
          return;
        }
        const distinct = new Set(results.map((item) => item.value));
        if (distinct.size === 1) {
          // 各行算出来是同一个数：走原有统一值路径，调用方无需感知公式。
          const resultMessage = await onApply(fieldConfig.value, results[0].value);
          if (resultMessage) setMessage(resultMessage);
          setOpen(false);
          setValue("");
          return;
        }
        if (!onApplyRows) {
          setMessage(t("batchReplace.expressionNeedsPerRow"));
          return;
        }
        const resultMessage = await onApplyRows(fieldConfig.value, results);
        if (resultMessage) setMessage(resultMessage);
        setOpen(false);
        setValue("");
        return;
      }
      // `-50` / `+50` 是带符号字面量（批量改方向/金额），不是依赖当前值的相对简写，必须放行。
      const signedLiteral = /^[+-]?\d+(\.\d+)?$/.test(trimmed);
      if (expressionActive && !signedLiteral && /^[+\-*/]/.test(trimmed.replace(/[０-９．。＋－＊／（）]/g, (ch) => ch))) {
        // `*2` 这类相对简写依赖「当前值」，批量场景各行基数不同、语义不成立。
        setMessage(t("batchReplace.expressionShorthandHint"));
        return;
      }
      let valueToSend = value;
      if (expressionActive && !hasAmountFieldReference(trimmed)) {
        // 不带引用的普通算式（如 7000*0.001）也在本地折算成字面值，
        // 免得原样传下去被端点 Number() 判 NaN。
        const computed = evaluateCalcInputExpression(trimmed, 0);
        if (computed != null) valueToSend = computed.toFixed(fieldConfig.precision ?? 2);
      }
      const resultMessage = await onApply(fieldConfig.value, valueToSend);
      if (resultMessage) setMessage(resultMessage);
      setOpen(false);
      setValue("");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : t("stockPanel.error.batchUpdateFailed"));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div ref={triggerRef} className="flex items-center gap-2">
      {message ? <span className={messageClassName}>{message}</span> : null}
      <button
        type="button"
        data-batch-replace-trigger
        {...(triggerProps ?? {})}
        onClick={() => setOpen((current) => !current)}
        disabled={disabled}
        className={buttonClassName ?? "flex h-8 w-8 items-center justify-center rounded-md border border-blue-200 bg-blue-50 text-blue-700 hover:bg-blue-100 disabled:cursor-not-allowed disabled:opacity-40"}
        aria-label={disabled ? effectiveDisabledTitle : (buttonTitle ?? t("batchReplace.title", { label: effectiveTargetLabel, count: targetCount }))}
        {...triggerHint}
      >
        <Pencil className="h-4 w-4" />
      </button>
      {open && typeof document !== "undefined"
        ? createPortal(
            <div
              ref={panelRef}
              style={{
                ...(panelStyle ?? { position: "fixed", top: -9999, left: -9999, width: 320 }),
                zIndex,
              }}
              className="overflow-y-auto rounded-lg border border-blue-100 bg-white p-3 text-xs shadow-lg"
            >
              <div className="mb-2 flex items-center justify-between gap-3">
                <span className="font-medium text-slate-700">{t("batchReplace.panelTitle", { label: effectiveTargetLabel, count: targetCount })}</span>
                <button
                  type="button"
                  onClick={() => setOpen(false)}
                  className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded text-slate-400 hover:bg-slate-100 hover:text-slate-600"
                  aria-label={t("table.close")}
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
              {children ? <div className="mb-2 text-xs text-slate-500">{children}</div> : null}
              <div
                className="grid items-center gap-2"
                style={{ gridTemplateColumns: "repeat(auto-fit, minmax(128px, 1fr))" }}
              >
                <div className="relative min-w-0">
                  <select
                    value={fieldConfig?.value ?? ""}
                    onChange={(event) => {
                      setField(event.target.value as Field);
                      setValue("");
                    }}
                    className={nativeControlClassName}
                    style={nativeControlStyle}
                  >
                    {fields.map((item) => <option key={item.value} value={item.value}>{item.label}</option>)}
                  </select>
                  <ChevronDown className="pointer-events-none absolute right-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
                </div>
                <div ref={valueFieldRef} className="min-w-0">
                  {fieldConfig?.kind === "select" ? (
                    <div className="relative min-w-0">
                      <select value={value} onChange={(event) => setValue(event.target.value)} className={nativeControlClassName} style={nativeControlStyle}>
                        {(fieldConfig.options ?? []).map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
                      </select>
                      <ChevronDown className="pointer-events-none absolute right-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
                    </div>
                  ) : fieldConfig?.kind === "smartSelect" ? (
                    <div className="min-w-0 [&>[role=button]]:h-9 [&>[role=button]]:rounded-[8px] [&>[role=button]]:px-3 [&>[role=button]]:text-sm">
                      <SmartSelect
                        mode="single"
                        value={value}
                        onChange={setValue}
                        options={(fieldConfig.options ?? []).map((option) => ({
                          id: option.value,
                          label: option.label,
                          subLabel: option.subLabel,
                          title: option.title,
                          color: option.color,
                          isHeader: option.isHeader,
                          isGroup: option.isGroup,
                          parentId: option.parentId,
                          kind: option.kind,
                          investProductType: option.investProductType,
                          liabilityDirection: option.liabilityDirection,
                          institutionId: option.institutionId,
                          currency: option.currency,
                        } satisfies SmartSelectOption))}
                        placeholder={fieldConfig.placeholder ?? t("txForm.selectPlaceholder")}
                        searchable
                        behavior={fieldConfig.smartSelectBehavior ?? { search: true }}
                      />
                    </div>
                  ) : fieldConfig?.kind === "number" ? (
                    <CalcInput
                      value={value}
                      onChange={setValue}
                      placeholder={fieldConfig?.placeholder ?? t("batchReplace.numberPlaceholder")}
                      precision={fieldConfig?.precision ?? 2}
                      allowAmountFieldReferences={fieldConfig?.allowAmountFieldReferences || expressionActive}
                    />
                  ) : fieldConfig?.kind === "date" ? (
                    <DateStepper value={value} onChange={setValue} />
                  ) : (
                    <input
                      type="text"
                      value={value}
                      onChange={(event) => setValue(event.target.value)}
                      placeholder={fieldConfig?.placeholder ?? t("batchReplace.valuePlaceholder")}
                      className="form-input placeholder:text-slate-300"
                    />
                  )}
                </div>
              </div>
              {/* 字段说明放在 grid 外：grid 是 auto-fit 两列，塞进去会被挤成第三格。 */}
              {fieldConfig?.hint ? (
                <p className="mt-2 rounded bg-slate-50 px-2 py-1.5 text-[11px] leading-relaxed text-slate-500">
                  {fieldConfig.hint}
                </p>
              ) : null}
              {expressionActive && expressionNames.length > 0 ? (
                <div className="mt-2 rounded bg-blue-50 px-2 py-1.5 text-[11px] leading-relaxed text-blue-700">
                  <p>{t("batchReplace.expressionHint", { example: expressionExample })}</p>
                  {/* 列名做成按钮：不依赖输入法能不能打出 {}，点一下就插入 {列名}。 */}
                  <div className="mt-1.5 flex flex-wrap gap-1">
                    {expressionNames.map((name) => (
                      <button
                        key={name}
                        type="button"
                        onClick={() => {
                          setValue((current) => `${current}{${name}}`);
                          focusValueField();
                        }}
                        className="rounded border border-blue-200 bg-white px-1.5 py-0.5 font-mono text-[11px] text-blue-700 hover:bg-blue-100"
                      >
                        {`{${name}}`}
                      </button>
                    ))}
                  </div>
                </div>
              ) : null}
              <div className="mt-3 flex justify-end gap-2">
                <button type="button" onClick={() => { setOpen(false); setValue(""); }} className="h-9 rounded-[10px] border border-slate-300/70 bg-white px-3 text-sm text-slate-600 hover:bg-slate-50">{t("common.cancel")}</button>
                <button type="button" onClick={applyReplace} disabled={!canApply} className="h-9 rounded-[10px] bg-blue-600 px-3 text-sm text-white hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-50">
                  {submitting ? t("batchReplace.applying") : t("batchReplace.apply")}
                </button>
              </div>
            </div>,
            document.body,
          )
        : null}
    </div>
  );
}
