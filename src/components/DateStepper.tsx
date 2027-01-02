"use client";

import { type KeyboardEvent, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { todayDateLocalYmd as todayDateInputValue } from "@/lib/date-utils";
import { useI18n } from "@/lib/i18n";

function splitDateInputValue(value: string) {
  const match = /^(\d{4})-(\d{2})-(\d{2})(?=$|[T\s])/.exec(value.trim());
  if (!match) return null;
  return {
    year: match[1]!,
    month: match[2]!,
    day: match[3]!,
    date: `${match[1]}-${match[2]}-${match[3]}`,
  };
}

function splitTimeInputValue(value: string) {
  const match = /^\d{4}-\d{2}-\d{2}[T\s]+(\d{1,2}):(\d{2})(?::(\d{2}))?/.exec(value.trim());
  if (!match) return "";
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  const second = Number(match[3] ?? 0);
  if (hour > 23 || minute > 59 || second > 59) return "";
  return `${String(hour).padStart(2, "0")}:${match[2]}:${String(second).padStart(2, "0")}`;
}

function normalizeTimeInputValue(value: string) {
  const match = /^(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(value.trim());
  if (!match) return "";
  return `${match[1]}:${match[2]}:${match[3] ?? "00"}`;
}

/** `withTime` 模式下 value 是 `YYYY-MM-DD` 或 `YYYY-MM-DD HH:mm:ss`；没填时间保持日期形态。 */
function combineDateAndTime(date: string, time: string) {
  if (!date) return "";
  return time ? `${date} ${time}` : date;
}

function addDays(value: string, delta: number) {
  const base = splitDateInputValue(value)?.date ?? todayDateInputValue();
  const [year, month, day] = base.split("-").map(Number);
  const date = new Date(year, month - 1, day);
  date.setDate(date.getDate() + delta);
  const nextYear = date.getFullYear();
  const nextMonth = String(date.getMonth() + 1).padStart(2, "0");
  const nextDay = String(date.getDate()).padStart(2, "0");
  return `${nextYear}-${nextMonth}-${nextDay}`;
}

export function DateStepper({ value, onChange, onBlur, onKeyDown, onPickerDismiss, min = "1900-01-01", max = "2999-12-31", className, disabled, name, autoFocus, compact = false, withTime = false }: {
  value: string;
  onChange: (v: string) => void;
  onBlur?: () => void;
  onKeyDown?: (event: KeyboardEvent<HTMLInputElement>) => void;
  onPickerDismiss?: (value: string) => void;
  min?: string;
  max?: string;
  className?: string;
  disabled?: boolean;
  name?: string;
  autoFocus?: boolean;
  compact?: boolean;
  /** 开启后显示时间输入（HH:mm:ss），onChange 传 `YYYY-MM-DD HH:mm:ss`；未填时间仍是 `YYYY-MM-DD`。 */
  withTime?: boolean;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  // 日历打开期间用本地 draft 跟着翻年/翻月走，不把中间值交给父级。
  const [draft, setDraft] = useState<string | null>(null);
  // Chromium `showPicker()` 会在打开瞬间（空值时常填成今天）派 input/change，
  // 关闭未点选时也可能再提交一次。都不是用户点选。
  // 日历打开后翻年/翻月只派 input（React onChange 听的就是它），真正点某一天才派 change。
  const suppressPickerSideEffectRef = useRef(false);
  const suppressPickerTimerRef = useRef<number | null>(null);
  const ignorePickerCommitRef = useRef(false);
  const ignorePickerCommitTimerRef = useRef<number | null>(null);
  const pickerOpenRef = useRef(false);
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const onPickerDismissRef = useRef(onPickerDismiss);
  onPickerDismissRef.current = onPickerDismiss;
  const valueRef = useRef(value);
  valueRef.current = value;
  const withTimeRef = useRef(withTime);
  withTimeRef.current = withTime;
  const [calendarOpen, setCalendarOpen] = useState<false | "date" | "time">(false);
  const [calendarPos, setCalendarPos] = useState<{ top: number; left: number; width: number } | null>(null);
  const [viewMonth, setViewMonth] = useState(() => {
    const date = splitDateInputValue(value)?.date ?? todayDateInputValue();
    const [year, month] = date.split("-").map(Number);
    return { year: year ?? 1970, month: (month ?? 1) - 1 };
  });
  const calendarPopupRef = useRef<HTMLDivElement>(null);
  const { t, language } = useI18n();
  const selectedDate = withTime ? (splitDateInputValue(value)?.date ?? "") : value;
  const weekdays = useMemo(() => {
    const formatter = new Intl.DateTimeFormat(language, { weekday: "narrow" });
    // 2024-01-01 是周一；从周一开始排。
    return Array.from({ length: 7 }, (_, index) => formatter.format(new Date(2024, 0, 1 + index)));
  }, [language]);
  const monthLabel = useMemo(() => {
    const formatter = new Intl.DateTimeFormat(language, { year: "numeric", month: "long" });
    return formatter.format(new Date(viewMonth.year, viewMonth.month, 1));
  }, [language, viewMonth.year, viewMonth.month]);
  const calendarDays = useMemo(() => {
    if (!calendarOpen) return [];
    const firstWeekday = (new Date(viewMonth.year, viewMonth.month, 1).getDay() + 6) % 7;
    const daysInMonth = new Date(viewMonth.year, viewMonth.month + 1, 0).getDate();
    const cells: Array<{ key: string; date: string | null; day: number | null; disabled: boolean }> = [];
    for (let index = 0; index < firstWeekday; index += 1) {
      cells.push({ key: `blank-${index}`, date: null, day: null, disabled: true });
    }
    for (let day = 1; day <= daysInMonth; day += 1) {
      const date = `${viewMonth.year}-${String(viewMonth.month + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
      cells.push({ key: date, date, day, disabled: Boolean((min && date < min) || (max && date > max)) });
    }
    return cells;
  }, [calendarOpen, viewMonth.year, viewMonth.month, min, max]);
  const parentDateValue = () => (
    withTimeRef.current ? (splitDateInputValue(valueRef.current)?.date ?? "") : valueRef.current
  );
  const displayedValue = draft ?? (withTime ? (splitDateInputValue(value)?.date ?? "") : value);
  const timeValue = withTime ? splitTimeInputValue(value) : "";
  const emitDate = (nextDate: string) => {
    onChangeRef.current(
      withTimeRef.current
        ? combineDateAndTime(nextDate, splitTimeInputValue(valueRef.current))
        : nextDate,
    );
  };

  const stopSuppressingPickerSideEffect = () => {
    suppressPickerSideEffectRef.current = false;
    if (suppressPickerTimerRef.current != null) {
      window.clearTimeout(suppressPickerTimerRef.current);
      suppressPickerTimerRef.current = null;
    }
  };

  const revertInputToParentValue = (input: HTMLInputElement) => {
    const current = parentDateValue();
    input.value = current;
    const tracker = (input as HTMLInputElement & { _valueTracker?: { setValue: (next: string) => void } })._valueTracker;
    tracker?.setValue(current);
  };

  const closePickerWithoutCommit = (input: HTMLInputElement) => {
    const wasOpen = pickerOpenRef.current;
    pickerOpenRef.current = false;
    setPickerOpen(false);
    setDraft(null);
    stopSuppressingPickerSideEffect();
    revertInputToParentValue(input);
    armIgnorePickerCommit();
    if (wasOpen) onPickerDismissRef.current?.(valueRef.current);
  };

  const armIgnorePickerCommit = () => {
    ignorePickerCommitRef.current = true;
    if (ignorePickerCommitTimerRef.current != null) {
      window.clearTimeout(ignorePickerCommitTimerRef.current);
    }
    ignorePickerCommitTimerRef.current = window.setTimeout(() => {
      ignorePickerCommitTimerRef.current = null;
      ignorePickerCommitRef.current = false;
    }, 200);
  };

  useEffect(() => {
    const input = inputRef.current;
    if (!input) return;
    const onCancel = () => {
      // 打开瞬间 Chromium 可能立刻 cancel（无头/showPicker 失败）；那不是用户关掉。
      if (suppressPickerSideEffectRef.current) return;
      closePickerWithoutCommit(input);
    };
    const onNativeChange = () => {
      if (suppressPickerSideEffectRef.current || ignorePickerCommitRef.current) {
        revertInputToParentValue(input);
        return;
      }
      // 键盘输入走 React onChange（input）。这里只收日历里真正点某一天的 change。
      if (!pickerOpenRef.current) return;
      const next = input.value;
      pickerOpenRef.current = false;
      setPickerOpen(false);
      setDraft(null);
      emitDate(next);
    };
    input.addEventListener("cancel", onCancel);
    input.addEventListener("change", onNativeChange);
    return () => {
      input.removeEventListener("cancel", onCancel);
      input.removeEventListener("change", onNativeChange);
    };
  }, []);

  useEffect(() => () => {
    if (suppressPickerTimerRef.current != null) {
      window.clearTimeout(suppressPickerTimerRef.current);
    }
    if (ignorePickerCommitTimerRef.current != null) {
      window.clearTimeout(ignorePickerCommitTimerRef.current);
    }
  }, []);

  const updateCalendarPosition = () => {
    const input = inputRef.current;
    if (!input) return;
    const rect = input.getBoundingClientRect();
    const width = Math.round(rect.width);
    const left = Math.max(8, Math.min(rect.left, window.innerWidth - width - 8));
    const estimatedHeight = 352;
    const below = rect.bottom + 6;
    const top = below + estimatedHeight > window.innerHeight && rect.top - estimatedHeight - 6 >= 8
      ? rect.top - estimatedHeight - 6
      : below;
    setCalendarPos({ top, left, width });
  };

  const openCalendar = (target: "date" | "time") => {
    if (disabled) return;
    const date = splitDateInputValue(valueRef.current)?.date ?? todayDateInputValue();
    const [year, month] = date.split("-").map(Number);
    setViewMonth({ year: year ?? 1970, month: (month ?? 1) - 1 });
    updateCalendarPosition();
    setCalendarOpen(target);
  };

  useEffect(() => {
    if (!calendarOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (calendarPopupRef.current?.contains(target)) return;
      if (inputRef.current?.contains(target)) return;
      setCalendarOpen(false);
    };
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") setCalendarOpen(false);
    };
    const onViewportChange = () => updateCalendarPosition();
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown);
    window.addEventListener("scroll", onViewportChange, true);
    window.addEventListener("resize", onViewportChange);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("scroll", onViewportChange, true);
      window.removeEventListener("resize", onViewportChange);
    };
  }, [calendarOpen]);

  useEffect(() => {
    if (disabled) setCalendarOpen(false);
  }, [disabled]);

  const changeByDays = (delta: number) => {
    if (disabled) return;
    const next = addDays(value, delta);
    if (min && next < min) return;
    if (max && next > max) return;
    emitDate(next);
  };

  const shiftMonth = (delta: number) => {
    setViewMonth((prev) => {
      const next = new Date(prev.year, prev.month + delta, 1);
      return { year: next.getFullYear(), month: next.getMonth() };
    });
  };

  const togglePicker = () => {
    if (disabled) return;
    if (withTimeRef.current) {
      if (calendarOpen) {
        setCalendarOpen(false);
      } else {
        openCalendar("date");
      }
      return;
    }
    const input = inputRef.current;
    if (!input) return;
    if (pickerOpen || pickerOpenRef.current) {
      input.blur();
      closePickerWithoutCommit(input);
      return;
    }
    // Chromium：空值 showPicker() 常同步把 value 填成今天并派 input/change；
    // 已有值时打开日历也可能再派一次相同日期。都不是用户点选。
    stopSuppressingPickerSideEffect();
    suppressPickerSideEffectRef.current = true;
    pickerOpenRef.current = true;
    setPickerOpen(true);
    setDraft(null);
    input.showPicker?.();
    if (input.value !== parentDateValue()) {
      revertInputToParentValue(input);
    }
    // 覆盖同步 + 下一个宏任务的自动填值。用户点选日历发生在弹层出现之后，远大于 100ms。
    suppressPickerTimerRef.current = window.setTimeout(() => {
      suppressPickerTimerRef.current = null;
      suppressPickerSideEffectRef.current = false;
    }, 100);
  };

  return (
    <div className={`relative min-w-0${timeValue ? " @container" : ""}`}>
      <input
        ref={inputRef}
        name={name}
        type="date"
        value={displayedValue}
        min={min}
        max={max}
        disabled={disabled}
        autoFocus={autoFocus}
        onChange={(event) => {
          if (suppressPickerSideEffectRef.current || ignorePickerCommitRef.current) {
            revertInputToParentValue(event.target);
            return;
          }
          if (pickerOpenRef.current) {
            // 日历内翻年/翻月：只派 input。跟着 draft 走，不向上提交。
            setDraft(event.target.value);
            return;
          }
          emitDate(event.target.value);
        }}
        onKeyDown={onKeyDown}
        onBlur={() => {
          // 打开日历常会立刻 blur；此时 overlay 仍在，不能清 pickerOpenRef，否则翻年的 input 会漏出去。
          const shouldRevert = suppressPickerSideEffectRef.current || ignorePickerCommitRef.current;
          stopSuppressingPickerSideEffect();
          if (shouldRevert && inputRef.current) {
            revertInputToParentValue(inputRef.current);
          }
          onBlur?.();
        }}
        className={`form-input date-stepper-input min-w-0 ${compact ? "pr-1" : "pr-12"} disabled:cursor-not-allowed disabled:bg-slate-50 disabled:text-slate-500 invalid:border-rose-400 invalid:text-rose-700 invalid:focus:border-rose-400 ${className ?? ""}`}
      />
      {timeValue && (
        <button
          type="button"
          tabIndex={-1}
          disabled={disabled}
          title={t("dateStepper.pickTime")}
          aria-label={`${t("dateStepper.pickTime")} ${timeValue}`}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => openCalendar("time")}
          className={`absolute inset-y-1 left-[6.5rem] cursor-pointer rounded pt-0.5 text-xs whitespace-nowrap tabular-nums text-slate-500 hover:bg-slate-100 hover:text-blue-600 disabled:cursor-not-allowed ${compact ? "@max-[12rem]:hidden" : "@max-[13.5rem]:hidden"}`}
        >
          {timeValue}
        </button>
      )}
      <button
        type="button"
        onMouseDown={(event) => event.preventDefault()}
        onClick={togglePicker}
        disabled={disabled}
        className={`absolute bottom-px ${compact ? "right-0.5" : "right-5"} top-px flex ${compact ? "w-6" : "w-7"} items-center justify-center text-slate-500 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-40`}
        title={t("dateStepper.pickDate")}
        aria-label={t("dateStepper.pickDate")}
      >
        <svg viewBox="0 0 24 24" aria-hidden="true" className="h-[1.1rem] w-[1.1rem]">
          <path d="M7 3v3M17 3v3M4.5 9h15M6.5 5h11a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2h-11a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2Z" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.8" />
        </svg>
      </button>
      {!compact && (
      <div className="absolute inset-y-0.5 right-0.5 flex w-5 flex-col overflow-hidden rounded-r-[8px] border-l border-slate-200/60 bg-white/80">
        <button
          type="button"
          onClick={() => changeByDays(1)}
          disabled={disabled || Boolean(max && addDays(value, 1) > max)}
          className="flex flex-1 items-center justify-center text-[9px] leading-none text-slate-500 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-40"
          title={t("dateStepper.nextDay")}
          aria-label={t("dateStepper.nextDay")}
        >
          <span className="rotate-90 text-[13px] leading-none">‹</span>
        </button>
        <button
          type="button"
          onClick={() => changeByDays(-1)}
          disabled={disabled || Boolean(min && addDays(value, -1) < min)}
          className="flex flex-1 items-center justify-center border-t border-slate-200 text-[9px] leading-none text-slate-500 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-40"
          title={t("dateStepper.prevDay")}
          aria-label={t("dateStepper.prevDay")}
        >
          <span className="rotate-90 text-[13px] leading-none">›</span>
        </button>
      </div>
      )}
      {withTime && calendarOpen && calendarPos && typeof document !== "undefined" && createPortal(
        <div
          ref={calendarPopupRef}
          role="dialog"
          aria-label={t("dateStepper.pickDate")}
          style={{ position: "fixed", top: calendarPos.top, left: calendarPos.left, width: calendarPos.width, zIndex: 1000000 }}
          className="rounded-lg border border-slate-200 bg-white p-2.5 shadow-xl"
        >
          <div className="mb-2 flex items-center justify-between">
            <button
              type="button"
              onClick={() => shiftMonth(-1)}
              className="flex h-7 w-7 items-center justify-center rounded-md text-slate-500 hover:bg-slate-100"
              title={t("dateStepper.prevMonth")}
              aria-label={t("dateStepper.prevMonth")}
            >
              <span className="text-[15px] leading-none">‹</span>
            </button>
            <div className="text-sm font-medium text-slate-700">{monthLabel}</div>
            <button
              type="button"
              onClick={() => shiftMonth(1)}
              className="flex h-7 w-7 items-center justify-center rounded-md text-slate-500 hover:bg-slate-100"
              title={t("dateStepper.nextMonth")}
              aria-label={t("dateStepper.nextMonth")}
            >
              <span className="text-[15px] leading-none">›</span>
            </button>
          </div>
          <div className="mb-1 grid grid-cols-7 text-center text-[11px] text-slate-400">
            {weekdays.map((label, index) => (
              <div key={`${label}-${index}`} className="py-1">{label}</div>
            ))}
          </div>
          <div className="grid grid-cols-7 gap-y-0.5 text-center text-xs">
            {calendarDays.map((cell) => {
              if (!cell.date) return <div key={cell.key} />;
              const isSelected = cell.date === selectedDate;
              const isToday = cell.date === todayDateInputValue();
              return (
                <button
                  key={cell.key}
                  type="button"
                  disabled={cell.disabled}
                  onClick={() => emitDate(cell.date!)}
                  aria-pressed={isSelected}
                  className={`mx-auto flex h-7 w-full items-center justify-center rounded-md ${isSelected ? "bg-blue-600 text-white hover:bg-blue-600" : isToday ? "bg-blue-50 text-blue-600 hover:bg-blue-100" : "text-slate-700 hover:bg-slate-100"} disabled:cursor-not-allowed disabled:opacity-30 disabled:hover:bg-transparent`}
                >
                  {cell.day}
                </button>
              );
            })}
          </div>
          <div className="mt-2 flex flex-wrap items-center gap-1.5 border-t border-slate-100 pt-2">
            <input
              type="time"
              autoFocus={calendarOpen === "time"}
              step={1}
              value={timeValue}
              disabled={disabled}
              aria-label={t("dateStepper.pickTime")}
              onChange={(event) => {
                if (disabled) return;
                const nextTime = normalizeTimeInputValue(event.target.value);
                const nextDate = splitDateInputValue(valueRef.current)?.date ?? todayDateInputValue();
                onChangeRef.current(combineDateAndTime(nextDate, nextTime));
              }}
              className="form-input !w-[7.5rem] max-w-full shrink-0 px-2 text-center disabled:cursor-not-allowed disabled:bg-slate-50 disabled:text-slate-500"
            />
            <button
              type="button"
              disabled={disabled || !timeValue}
              onClick={() => {
                const nextDate = splitDateInputValue(valueRef.current)?.date ?? todayDateInputValue();
                onChangeRef.current(nextDate);
              }}
              className="h-[var(--field-h)] shrink-0 rounded-md px-2 text-xs text-slate-600 hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-40"
            >
              {t("dateStepper.clearTime")}
            </button>
            <button
              type="button"
              onClick={() => setCalendarOpen(false)}
              className="h-[var(--field-h)] shrink-0 rounded-md bg-blue-600 px-2.5 text-xs text-white hover:bg-blue-700"
            >
              {t("common.confirm")}
            </button>
          </div>
        </div>,
        document.body,
      )}
    </div>
  );
}
