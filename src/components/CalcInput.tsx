"use client";

import { forwardRef, useEffect, useRef, useState, useCallback } from "react";
import { Calculator } from "lucide-react";
import { createPortal } from "react-dom";
import { hasAmountFieldReference } from "@/lib/amount-field-expression";
import { evaluateArithmeticExpression } from "@/lib/arithmetic-expression";
import { useI18n } from "@/lib/i18n";

/**
 * 计算器按钮占用的右侧留白：按钮宽度 + 与文字之间的空隙。
 * **必须写进内联样式，不能用 `pr-10` 之类的工具类**：`globals.css` 里的 `.form-input`
 * 把 `padding-inline` 声明在同一个 `@layer utilities` 里，且排在 Tailwind 生成的
 * 工具类之后——同层同优先级下后者胜，实测 `pr-10` 算出来仍是 12px。于是按钮
 * （右侧内缩 1px、宽 34px）会盖住输入框右端约 23px 的文字；左对齐时不明显，
 * 余额校准弹窗的金额是 `text-right`，被压住的就是小数部分。
 */
const TRIGGER_RESERVED_PX = 40; // 默认：1px 内缩 + 34px 按钮 + 5px 间隙
const TRIGGER_RESERVED_COMPACT_PX = 20; // 紧凑：20px 按钮正好贴右边缘

/**
 * 全角字符 → 半角：中文输入法在「全角标点」状态下打出的是全角句点（．/。）和
 * 全角数字（１２３），必须先归一化，否则会被下面的白名单整段清掉——用户看到的
 * 现象就是「小数点打不进去、只剩整数」。千分位逗号（, 或 ，）不做等价换算，
 * 直接丢弃（1,234.56 → 1234.56）。
 */
const HALF_WIDTH_MAP: Record<string, string> = {
  "０": "0", "１": "1", "２": "2", "３": "3", "４": "4",
  "５": "5", "６": "6", "７": "7", "８": "8", "９": "9",
  "．": ".", "。": ".",
  "＋": "+", "－": "-", "＊": "*", "／": "/",
  "（": "(", "）": ")", "｛": "{", "｝": "}", "　": " ",
  // 中文标点状态下的方头括号 / 空心括号也当花括号：算式里没有方括号语义，
  // 用户按「{」却打出「【」时，落进来只会被白名单清掉（表现为按键没反应）。
  "【": "{", "】": "}", "〖": "{", "〗": "}", "﹛": "{", "﹜": "}",
};

function sanitizeCalcInputValue(raw: string, allowAmountFieldReferences = false) {
  const normalized = raw.replace(/[０-９．。＋－＊／（）｛｝【】〖〗﹛﹜　]/g, (ch) => HALF_WIDTH_MAP[ch] ?? ch);
  return allowAmountFieldReferences
    ? normalized.replace(/[^\d+\-*/().\s{}A-Za-z\u3400-\u9fff]/g, "")
    : normalized.replace(/[^\d+\-*/().\s]/g, "");
}

/** `text` 是否整段被一对括号包住（允许内部再嵌套括号）。 */
function isSingleParenthesizedGroup(text: string) {
  if (!text.startsWith("(") || !text.endsWith(")")) return false;
  let depth = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth < 0) return false;
      if (depth === 0 && i !== text.length - 1) return false;
    }
  }
  return depth === 0;
}

/**
 * 首字符是运算符的「相对简写」——在当前值上做一次运算，例如 `*2`、`/4`、
 * `-20`、`+.01`、`-(30+5)`。
 *
 * **不能只看首字符**：用户把整笔算式写全时（原值 -3800.00，光标在末尾再敲
 * `-20`，得到 `-3800.00-20`），首字符只是这个数字自己的负号。无脑拼当前值
 * 会把原值算两遍（-3800 - 3800 - 20 = -7620），正是「计算框算出看不懂的数」。
 */
function isOperatorLedShorthand(raw: string) {
  const lead = raw[0];
  if (!/[+\-*/]/.test(lead)) return false;
  // 完整表达式不可能以乘除开头，一定是简写。
  if (lead === "*" || lead === "/") return true;
  const rest = raw.slice(1);
  if (!rest) return true;
  // `-20` / `+.01`：运算符后面只有一个操作数。
  if (/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(rest)) return true;
  // `-(30+5)`：括号组整体作为一个操作数。
  return isSingleParenthesizedGroup(rest) && /^[\d+\-*/().\s]+$/.test(rest);
}

export function evaluateCalcInputExpression(expression: string, currentValue = 0) {
  let full = sanitizeCalcInputValue(expression).trim();
  if (!full) return null;
  if (isOperatorLedShorthand(full)) full = `${Number(currentValue) || 0}${full}`;
  if (!/^[\d+\-*/().\s]+$/.test(full)) return null;
  const computed = evaluateArithmeticExpression(full);
  return typeof computed === "number" && Number.isFinite(computed) ? computed : null;
}

// A plain (optionally signed) number such as "-100" or "+12.5" is a value,
// not an expression. Only strings with a real operator beyond the leading
// sign should be evaluated in place; plain numbers must pass through so
// Enter submits the surrounding form (e.g. negative refund amounts in the
// expense dialog) and blur keeps/normalizes the sign.
// Note: operator-led shorthand like "+.01" (leading-dot decimal) is
// deliberately NOT a plain number here — it is treated as an expression
// evaluated against the current value (i.e. current + 0.01).
function isPlainSignedNumber(raw: string) {
  return /^[+-]?\d+(\.\d+)?$/.test(raw);
}

type CalcInputProps = {
  value: string;
  onChange: (v: string) => void;
  onBlur?: () => void;
  placeholder?: string;
  className?: string;
  label?: string;
  precision?: number;
  disabled?: boolean;
  /**
   * 只读汇总框：值由别的字段算出来，用户不能改，但仍要长得像计算框
   * （同一套 form-input 边框 / 等宽数字），所以不走 `disabled`——禁用态无法选中复制数值。
   * 只读时自动隐藏计算器按钮：算出来的结果写不回去，弹出来只会误导。
   */
  readOnly?: boolean;
  hideCalculator?: boolean;
  inputClassName?: string;
  ariaLabel?: string;
  autoFocus?: boolean;
  /**
   * 表格单元格模式：不套 `form-input`（那个类自带圆角、边框、焦点阴影、min-height），
   * 输入框完全由 `inputClassName` 决定，用来做「表格线即边界」的格内编辑。
   */
  bare?: boolean;
  /**
   * 紧凑模式（表格行内金额单元格用）：输入框样式同样交给 `inputClassName`，
   * 但保留一个 20px 的小计算器按钮内嵌在右侧，避免整行被 36px 高的标准控件撑开。
   */
  compact?: boolean;
  allowAmountFieldReferences?: boolean;
};

export const CalcInput = forwardRef<HTMLInputElement, CalcInputProps>(function CalcInput(
  {
    value,
    onChange,
    onBlur,
    placeholder,
  className,
  label,
  precision = 2,
  disabled = false,
  readOnly = false,
  hideCalculator = false,
  inputClassName,
  ariaLabel,
  autoFocus = false,
  bare = false,
  compact = false,
  allowAmountFieldReferences = false,
  },
  ref,
) {
  const [open, setOpen] = useState(false);
  const [dialogPos, setDialogPos] = useState<{ top: number; left: number } | null>(null);
  const [expr, setExpr] = useState("");
  /**
   * 汇总框还没算出数值时，调用方会把「-」当值传进来占位。用户点进来是要填数，
   * 这个「-」不能变成值得删半天的字符（跟着输入还会变成「-5」这种负数）。
   * 聚焦时让位成空串，失焦且仍为空就恢复显示那个占位。
   *
   * **只在「-」是调用方传进来的占位符时让位**：用户自己敲下「-」就是要记负数
   * （支出退款、明细批量改金额的 -50 等），不能被当成占位符吞掉，否则负号永远
   * 打不进去。`dashTyped` 记录当前这次编辑里「-」是不是用户敲的。
   */
  const [dashPlaceholderCleared, setDashPlaceholderCleared] = useState(false);
  const [dashTyped, setDashTyped] = useState(false);
  /**
   * 中文输入法打「（）」是组合输入：onChange 期间把全角括号归一成半角会让受控值
   * 在组合途中被重写，后半个「）」就吞掉了（2026-12-14 用户「无法输入右括号」）。
   * 组合期间原样收下，组合结束再归一化。
   */
  const composingRef = useRef(false);
  const isDashOnly = value.trim() === "-";
  const visibleValue = isDashOnly && dashPlaceholderCleared && !dashTyped ? "" : value;
  const triggerRef = useRef<HTMLButtonElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const numVal = parseFloat(value) || 0;
  const { t } = useI18n();

  const formatValue = useCallback((num: number) => num.toFixed(precision), [precision]);

  const doEval = useCallback((expression: string) => {
    const trimmed = expression.trim();
    if (allowAmountFieldReferences && hasAmountFieldReference(trimmed)) {
      // {列名} 没法在弹层里算出数（每行/每笔的基数不同）：原样回填到字段，
      // 由批量应用逐行求值。以前这里直接 return，表现为「按什么都没反应」。
      onChange(trimmed);
      return;
    }
    const computed = evaluateCalcInputExpression(expression, numVal);
    if (computed != null) onChange(formatValue(computed));
  }, [allowAmountFieldReferences, formatValue, numVal, onChange]);

  useEffect(() => {
    if (readOnly) setOpen(false);
  }, [readOnly]);

  useEffect(() => {
    if (!open) return;
    setExpr("");
    if (!triggerRef.current) return;
    const rect = triggerRef.current.getBoundingClientRect();
    const width = 272;
    const height = 248;
    const left = Math.max(8, Math.min(rect.right - width, window.innerWidth - width - 8));
    const top = rect.bottom + height > window.innerHeight
      ? Math.max(8, rect.top - height - 8)
      : Math.max(8, Math.min(rect.bottom + 4, window.innerHeight - height - 8));
    setDialogPos({ top, left });
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = prev;
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const handler = (e: MouseEvent) => {
      if (dialogRef.current && !dialogRef.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const handler = (e: KeyboardEvent) => {
      // 中文输入法的全角标点（（）＋－＊／１２３）按同一套映射归一，否则按不出来。
      const key = HALF_WIDTH_MAP[e.key] ?? e.key;
      // 能引用列名的字段，小键盘也收 { }：公式在这里算不了，回车时原样送回字段。
      const accepted = /^[\d+\-*/().]$/.test(key)
        || (allowAmountFieldReferences && (key === "{" || key === "}"));
      if (accepted) {
        e.preventDefault();
        setExpr((prev) => prev + key);
      } else if (key === "Enter" || key === "=") {
        e.preventDefault();
        doEval(expr);
        setOpen(false);
      } else if (e.key === "Escape") {
        e.preventDefault();
        setOpen(false);
      } else if (e.key === "Backspace") {
        e.preventDefault();
        setExpr((prev) => prev.slice(0, -1));
      }
    };
    document.addEventListener("keydown", handler);
    return () => document.removeEventListener("keydown", handler);
  }, [open, expr, doEval, allowAmountFieldReferences]);

  function press(key: string) {
    if (key === "=") {
      doEval(expr);
      setOpen(false);
      return;
    }
    if (key === "C") {
      setExpr("");
      return;
    }
    if (key === "1/4") {
      onChange(formatValue(numVal * 0.25));
      return;
    }
    if (key === "1/3") {
      onChange(formatValue(numVal * 0.333333));
      return;
    }
    if (key === "1/2") {
      onChange(formatValue(numVal * 0.5));
      return;
    }
    setExpr((prev) => prev + key);
  }

  function handleInputKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    if (e.key !== "Enter") return;
    const raw = sanitizeCalcInputValue(visibleValue, allowAmountFieldReferences).trim();
    if (allowAmountFieldReferences && hasAmountFieldReference(raw)) return;
    // Plain signed numbers (including negatives) are values, not expressions:
    // let Enter submit the form instead of swallowing it and mutating the value.
    if (!raw || isPlainSignedNumber(raw)) return;
    e.preventDefault();
    e.stopPropagation();
    doEval(raw);
  }

  function handleInputBlur() {
    setDashPlaceholderCleared(false);
    setDashTyped(false);
    const raw = sanitizeCalcInputValue(visibleValue, allowAmountFieldReferences).trim();
    // 输入法组合结束时没归一掉的全角字符（如「（）」），失焦时统一归一。
    if (raw !== visibleValue.trim()) onChange(raw);
    if (isPlainSignedNumber(raw)) {
      const parsed = Number(raw);
      if (Number.isFinite(parsed)) {
        onChange(formatValue(parsed));
      }
    }
    onBlur?.();
  }

  function handleInputChange(raw: string) {
    const next = sanitizeCalcInputValue(raw, allowAmountFieldReferences);
    // 用户亲手敲的「-」是负号，不是调用方传进来的占位符。
    if (next.trim() === "-") setDashTyped(true);
    onChange(next);
  }

  const keyRows = [
    ["7", "8", "9", "/"],
    ["4", "5", "6", "*"],
    ["1", "2", "3", "-"],
    ["C", "0", ".", "+"],
  ];

  const fractionBtns = [
    { label: "1/4", val: "1/4" },
    { label: "1/3", val: "1/3" },
    { label: "1/2", val: "1/2" },
  ];

  // 金额 / 表达式框**不加**「清空 ×」：右侧要么是计算器按钮，要么是表格单元格里的一格数字，
  // 都不是「填一段文字再整段删掉」的输入。全局的清空机制也靠下面容器上的 `data-no-clear` 跳过它。
  const showCalculator = !bare && !compact && !hideCalculator && !readOnly;
  const reservedPaddingRight = bare
    ? undefined
    : compact
      ? TRIGGER_RESERVED_COMPACT_PX
      : showCalculator
        ? TRIGGER_RESERVED_PX
        : undefined;

  return (
    <div className={`relative ${className ?? ""}`} data-no-clear="">
      <input
        ref={ref}
        inputMode={allowAmountFieldReferences ? "text" : "decimal"}
        value={visibleValue}
        disabled={disabled}
        readOnly={readOnly}
        onChange={(e) => {
          if (composingRef.current) onChange(e.target.value);
          else handleInputChange(e.target.value);
        }}
        onCompositionStart={() => { composingRef.current = true; }}
        onCompositionEnd={(e) => {
          composingRef.current = false;
          handleInputChange(e.currentTarget.value);
        }}
        onFocus={() => { setDashPlaceholderCleared(true); setDashTyped(false); }}
        onKeyDown={readOnly ? undefined : handleInputKeyDown}
        onBlur={readOnly ? () => { setDashPlaceholderCleared(false); setDashTyped(false); } : handleInputBlur}
        placeholder={placeholder}
        autoFocus={autoFocus}
        aria-label={ariaLabel}
        style={{
          caretColor: "var(--foreground)",
          ...(reservedPaddingRight === undefined ? {} : { paddingRight: reservedPaddingRight }),
        }}
        className={
          bare
            ? `h-full w-full min-w-0 rounded-none bg-transparent outline-none placeholder:text-slate-300 caret-slate-800 disabled:cursor-not-allowed disabled:bg-transparent disabled:text-slate-500 ${inputClassName ?? ""}`
            : compact
              // 紧凑模式：视觉完全由调用方（表格单元格样式）决定，这里只留
              // 计算器按钮的右侧留白（`style.paddingRight`）与禁用态。
              ? `placeholder:text-slate-300 caret-slate-800 disabled:cursor-not-allowed disabled:text-slate-400 ${inputClassName ?? ""}`
              : `form-input font-mono placeholder:text-slate-300 caret-slate-800 disabled:cursor-not-allowed disabled:bg-slate-50 disabled:text-slate-500 ${readOnly ? "!bg-slate-50 text-slate-900 cursor-default" : ""} ${inputClassName ?? ""}`
        }
      />

      {/* 计算器按钮**内缩 1px**、尺寸减 2px：与输入框边框留出 1px 缝，
          否则它会盖住输入框右侧边框与焦点环（红/蓝外框在右侧缺一段）。
          `rounded-r-[9px]` = 输入框 10px 圆角内缩 1px 的同心圆角。
          按钮**不带任何边框**（包括左侧分隔线）：内缩后这些边框会与输入框自身的边框平行贴在一起
          （右侧能看到两层描边 + 抗锯齿造成的“模糊重影”），而左侧一条竖线与整体外框不搭。
          外框（描边 + 红/蓝环）统一由输入框负责，图标本身就够区分按钮。 */}
      {compact && !hideCalculator && !readOnly && (
        <div className="absolute right-0 top-1/2 -translate-y-1/2">
          <button
            ref={triggerRef}
            type="button"
            disabled={disabled}
            onClick={() => setOpen(true)}
            className="flex h-5 w-5 items-center justify-center rounded bg-transparent text-slate-400 hover:bg-blue-50 hover:text-blue-600 disabled:cursor-not-allowed disabled:text-slate-300"
            title={label ? t("calcInput.titleWithLabel").replace("{label}", label) : t("calcInput.title")}
          >
            <Calculator className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {!bare && !compact && !hideCalculator && !readOnly && <div className="absolute right-px top-px">
        <button
          ref={triggerRef}
          type="button"
          disabled={disabled}
          onClick={() => setOpen(true)}
          className="flex h-[34px] w-[34px] items-center justify-center rounded-r-[9px] bg-white text-blue-600 hover:bg-blue-50 disabled:cursor-not-allowed disabled:bg-slate-50 disabled:text-slate-400 disabled:hover:bg-white"
          title={label ? t("calcInput.titleWithLabel").replace("{label}", label) : t("calcInput.title")}
        >
          <Calculator className="h-4 w-4" />
        </button>
      </div>}

      {open && dialogPos ? createPortal(
        <div className="fixed inset-0 z-[9999] flex items-start justify-start" style={{ pointerEvents: "none" }}>
          <div className="absolute inset-0" style={{ pointerEvents: "auto" }} onClick={() => setOpen(false)} />
          <div
            ref={dialogRef}
            style={{
              position: "fixed",
              top: dialogPos.top,
              left: dialogPos.left,
              pointerEvents: "auto",
            }}
            className="viewport-floater w-[272px] select-none rounded-xl border bg-surface-white shadow-elevated"
          >
            <div className="border-b border-slate-100 bg-slate-50 px-3 pb-2 pt-2.5">
              <div className="tabular-nums text-[11px] text-slate-400">{t("calcInput.currentValue")} {formatValue(numVal)}</div>
              <div className="mt-0.5 h-5 text-right font-mono text-sm tabular-nums text-slate-800">
                {expr || <span className="text-xs text-slate-300">{t("calcInput.expressionPlaceholder")}</span>}
              </div>
            </div>

            <div className="flex gap-2 px-3 py-2">
              {fractionBtns.map((item) => (
                <button
                  key={item.val}
                  type="button"
                  onClick={() => press(item.val)}
                  className="h-7 flex-1 rounded-[10px] border border-amber-200 bg-amber-50 text-xs font-medium text-amber-700 hover:bg-amber-100 active:bg-amber-200"
                >
                  {item.label}
                </button>
              ))}
            </div>

            <div className="grid grid-cols-4 gap-1 px-3 pb-3">
              {keyRows.flat().map((key) => (
                <button
                  key={key}
                  type="button"
                  onClick={() => press(key)}
                  className={`h-9 rounded-[10px] text-sm font-medium transition-transform active:scale-95 ${
                    /[+\-*/]/.test(key)
                      ? "bg-blue-50 text-base text-blue-600 hover:bg-blue-100"
                      : key === "C"
                        ? "bg-red-50 text-red-500 hover:bg-red-100"
                        : "bg-slate-100 text-slate-700 hover:bg-slate-200"
                  }`}
                >
                  {key}
                </button>
              ))}
            </div>

            <div className="px-3 pb-3">
              <button
                type="button"
                onClick={() => press("=")}
                className="primary-button h-9 w-full rounded-[10px] text-sm font-semibold active:bg-blue-800"
              >
                = {t("calcInput.calculate")}
              </button>
            </div>
          </div>
        </div>,
        document.body,
      ) : null}
    </div>
  );
});

CalcInput.displayName = "CalcInput";
