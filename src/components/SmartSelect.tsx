"use client";

import { toggleSelection } from "@/lib/filter-selection";
import { AccountDisplay, accountHintProps } from "@/components/AccountDisplay";
import { distinguishAccountOptions } from "@/lib/account-display";
import { SpriteIcon } from "./IconSprite";
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import {
  Check,
  ChevronDown,
  ChevronRight,
  Plus,
  Repeat,
  X,
} from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { matchesPinyinInitials, findPinyinInitialMatch } from "@/lib/pinyin-initials";

/**
 * 控件高度阶梯的唯一来源是 `globals.css` 的 `--field-h`（= 字号 × 18/7，14px 字号下 36px）。
 * 下拉的行高、估算高度必须跟触发器/输入框共用同一把尺子，所以这里把变量读回像素值。
 * SSR 与首帧先按 36px 走（默认字号下与真实值相等，不会闪），量到真实值后校正。
 */
let fieldHeightPxCache = 0;

/** 自定义属性的 computed value 是不求值的 token 流（读出来是 `calc(0.875rem * 18 / 7)`），
 *  所以挂一个隐形探针让布局系统算成 px，而不是自己手写 calc 解析。整页量一次即可。 */
function measureFieldHeightPx(): number {
  if (fieldHeightPxCache > 0) return fieldHeightPxCache;
  const probe = document.createElement("div");
  probe.style.cssText = "position:absolute;left:-9999px;top:0;width:0;height:var(--field-h);visibility:hidden;pointer-events:none";
  document.body.appendChild(probe);
  const resolved = probe.getBoundingClientRect().height;
  probe.remove();
  if (resolved > 0) fieldHeightPxCache = resolved;
  return fieldHeightPxCache || 36;
}

function useFieldHeightPx() {
  const [height, setHeight] = useState(36);
  useEffect(() => {
    setHeight(measureFieldHeightPx());
  }, []);
  return height;
}

export type SmartSelectOption = {
  /** Selectable option IDs should be real entity IDs. Use synthetic IDs only for non-selectable headers/groups. */
  id: string;
  label: string;
  subLabel?: string;
  accountLast4?: string;
  listLabel?: string;
  /** Short label used only inside the closed trigger (e.g. the ISO code in a
   * narrow currency cell). The dropdown list keeps rendering `label`, so the
   * list can stay in the UI language while the trigger stays compact. */
  triggerLabel?: string;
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
  /**
   * 只参与搜索、不显示的额外文本。账户选项用它带上**机构全称**：
   * 标签里是简称「招行·2758」，但用户会按全称打 zsyh（招商银行）。
   */
  searchAliases?: string[];
};

type SmartSelectCycleAction = {
  onClick: () => void;
  label?: string;
  title?: string;
  ariaLabel?: string;
  icon?: ReactNode;
};

/**
 * 下拉底部的操作行：不属于「选项」，而是与这份选择相关的一个动作
 * （例如账户编辑里的「改为多币种父账户…」）。点击先关闭下拉再执行，
 * 避免下拉遮挡后续弹出的确认框。
 */
export type SmartSelectFooterAction = {
  label: string;
  /** 行内一行小字：说明这个动作会造成什么，别把长文案写到表单里。 */
  hint?: string;
  /** 悬浮说明（默认回落到 hint）：完整后果写在这里，不占行内空间。 */
  title?: string;
  icon?: ReactNode;
  tone?: "default" | "accent";
  disabled?: boolean;
  onClick: () => void;
};

/** 搜索框下方的快捷选择行（如「最近使用」「常用分类」）。点一下即选中并关闭。 */
export type SmartSelectQuickPickGroup = {
  /** React key，也用于区分不同行。 */
  key: string;
  /** 行首标签。 */
  label: string;
  /** 按显示顺序排列的 option id；不在 options 里的 id 会被忽略，重复 id 只保留一次。 */
  optionIds: string[];
};

const SMART_SELECT_CREATED_EVENT = "mmh:smart-select:created";

function mergeSmartSelectOptions(base: SmartSelectOption[], extra: SmartSelectOption[]) {
  const merged = [...base];
  const seen = new Set(merged.map((option) => option.id));
  for (const option of extra) {
    if (!seen.has(option.id)) {
      merged.push(option);
      seen.add(option.id);
    }
  }
  return merged;
}

export function notifySmartSelectOptionCreated(option: SmartSelectOption) {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent<SmartSelectOption>(SMART_SELECT_CREATED_EVENT, { detail: option }));
}

type SearchBehavior = boolean | "auto";
type HierarchyBehavior = boolean | "auto";
type SmartSelectDensity = "regular" | "compact" | "dense" | "micro";

type SmartSelectSharedBehavior = {
  search?: SearchBehavior;
  hierarchy?: HierarchyBehavior;
  collapsibleGroups?: boolean;
  initialCollapsedAll?: boolean;
  /**
   * 默认收起的分组 id（组头 id）。`initialCollapsedAll` 是「所有组都收起」的粗暴版，
   * 这里只收起指定组——「当前持仓展开、已清仓收起」这类历史组用它，不必让整份列表都折起来。
   * 选中的选项所在分组会自动展开，所以收起的组不会藏住当前值。
   */
  defaultCollapsedGroupIds?: string[];
  accordionGroups?: boolean;
  groupSelectOnDoubleClick?: boolean;
  expandOnGroupSelect?: boolean;
  selectableGroups?: boolean;
  clearable?: boolean;
  cycleSelectionWithArrowKeys?: boolean;
  headerExtra?: ReactNode;
  cycleAction?: SmartSelectCycleAction;
  /** 下拉底部的相关动作（见 SmartSelectFooterAction）。 */
  footerAction?: SmartSelectFooterAction;
  minDropdownWidth?: number;
  /** Upper bound for content-sized dropdowns. Viewport constraints still win. */
  maxDropdownWidth?: number;
  /** Expand the dropdown to the smallest width that fits its option labels. */
  fitContent?: boolean;
  dropdownMaxHeight?: number;
  density?: SmartSelectDensity;
  expandedGroupColumns?: number;
  resizableDropdown?: boolean;
  autoOpen?: boolean;
  showGroupCounts?: boolean;
  onDropdownClose?: () => void;
};

type SmartSelectSingleBehavior = SmartSelectSharedBehavior & {
  /** 搜索框下方的快捷选择行；搜索中自动隐藏。 */
  quickPicks?: SmartSelectQuickPickGroup[];
  create?: {
    type: "button";
    onClick: () => void;
    label?: string;
  };
};

type SmartSelectMultiBehavior = SmartSelectSharedBehavior & {
  create?: {
    type: "inline";
    onCreate: (name: string, color: string) => Promise<SmartSelectOption>;
    onCreated?: (tag: SmartSelectOption) => void;
    buttonLabel?: string;
  };
  /** 在触发器里给每个已选 chip 增加 X，点一下即从 value 中移除该选项（不打开下拉）。 */
  removableChips?: boolean;
};

type SingleModeProps = {
  mode: "single";
  value: string;
  onChange: (id: string) => void;
  options: SmartSelectOption[];
  placeholder?: string;
  searchable?: boolean;
  onCreateClick?: () => void;
  createLabel?: string;
  headerExtra?: ReactNode;
  cycleAction?: SmartSelectCycleAction;
  onCycleOwnerFilter?: () => void;
  ownerFilterLabel?: string;
  behavior?: SmartSelectSingleBehavior;
};

type MultiModeProps = {
  mode: "multi";
  value: string[];
  onChange: (ids: string[]) => void;
  options: SmartSelectOption[];
  placeholder?: string;
  onInlineCreate?: (name: string, color: string) => Promise<SmartSelectOption>;
  onCreated?: (tag: SmartSelectOption) => void;
  behavior?: SmartSelectMultiBehavior;
};

export type SmartSelectProps = SingleModeProps | MultiModeProps;

const PRESET_COLORS = [
  "#7BA05B",
  "#10B981",
  "#F59E0B",
  "#8B5CF6",
  "#EC4899",
  "#06B6D4",
  "#F43F5E",
  "#84CC16",
  "#6366F1",
  "#14B8A6",
  "#E11D48",
  "#0EA5E9",
];

function stripIndent(label: string) {
  return label.replace(/^[\u3000\s]+/, "");
}

function optionSearchText(option: SmartSelectOption) {
  return `${stripIndent(option.label)} ${option.subLabel ?? ""} ${option.title ?? ""} ${(option.searchAliases ?? []).join(" ")}`.toLowerCase();
}

/** 文本包含匹配之外再加拼音首字母匹配：银行分期 → yh / yhf / yhfq。
 *  拼音只看主标签与隐藏别名：subLabel/title 常是类型说明（如「支出」），按拼音入索引会把整类都筛出来。 */
function optionMatchesQuery(option: SmartSelectOption, query: string) {
  const text = optionSearchText(option);
  if (text.includes(query)) return true;
  if (matchesPinyinInitials(stripIndent(option.label), query)) return true;
  return (option.searchAliases ?? []).some((alias) => matchesPinyinInitials(alias, query));
}

type HighlightRange = { start: number; end: number };

/** 文本命中的所有区间（用于把命中的字符框出来）。 */
function textHighlightRanges(label: string, query: string): HighlightRange[] {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const text = label.toLowerCase();
  const ranges: HighlightRange[] = [];
  let cursor = 0;
  while (cursor <= text.length - q.length) {
    const index = text.indexOf(q, cursor);
    if (index < 0) break;
    ranges.push({ start: index, end: index + q.length });
    cursor = index + q.length;
  }
  return ranges;
}

/** 命中区间：优先按文字命中，否则按拼音首字母命中的那几个汉字。 */
function labelHighlightRanges(label: string, query: string): HighlightRange[] {
  const ranges = textHighlightRanges(label, query);
  if (ranges.length > 0) return ranges;
  const pinyinMatch = findPinyinInitialMatch(label, query);
  return pinyinMatch ? [pinyinMatch] : [];
}

function renderHighlightedLabel(label: string, query: string): ReactNode {
  const ranges = labelHighlightRanges(label, query);
  if (ranges.length === 0) return label;

  const nodes: ReactNode[] = [];
  let cursor = 0;
  for (const range of ranges) {
    if (range.start > cursor) nodes.push(label.slice(cursor, range.start));
    nodes.push(
      <span
        key={`${range.start}:${range.end}`}
        className="rounded-[3px] border border-amber-400/70 bg-amber-50/70 px-[1px]"
      >
        {label.slice(range.start, range.end)}
      </span>,
    );
    cursor = range.end;
  }
  if (cursor < label.length) nodes.push(label.slice(cursor));
  return nodes;
}

/**
 * Whether a row's right-side subLabel only repeats text already shown in the
 * main label (e.g. label "人民币 CNY" + subLabel "CNY", or an account label
 * "张四·招行·信用卡" whose subLabel repeats the kind/owner text). Such subLabels
 * are suppressed by the renderer.
 */
const SELECT_TEXT_NORMALIZE_RE = /[\s·・•|/\\()（）\-—_]+/g;

function subLabelDuplicatesLabel(label: string, subLabel?: string | null): boolean {
  if (!subLabel) return false;
  const normalizedLabel = label.toLowerCase().replace(SELECT_TEXT_NORMALIZE_RE, "");
  if (!normalizedLabel) return false;
  const tokens = subLabel.split(/[·|/]/)
    .map((token) => token.toLowerCase().replace(SELECT_TEXT_NORMALIZE_RE, ""))
    .filter(Boolean);
  if (tokens.length === 0) return false;
  return tokens.every((token) => normalizedLabel.includes(token));
}

function isAccountOption(option?: SmartSelectOption) {
  return option?.accountLast4 != null || option?.listLabel != null || !!option?.kind;
}

function rowSubLabel(option: Pick<SmartSelectOption, "label" | "subLabel" | "accountLast4" | "kind">): string | null {
  if (option.accountLast4 != null || option.kind) return option.subLabel || null;
  if (!option.subLabel) return null;
  return subLabelDuplicatesLabel(option.label, option.subLabel) ? null : option.subLabel;
}

function hasHierarchy(options: SmartSelectOption[]) {
  return options.some((option) => option.isHeader || option.isGroup || option.parentId);
}

function resolveHierarchyBehavior(options: SmartSelectOption[], behavior?: HierarchyBehavior) {
  if (behavior === true) return true;
  if (behavior === false) return false;
  return hasHierarchy(options);
}

function resolveSearchBehavior(
  options: SmartSelectOption[],
  behavior: SearchBehavior | undefined,
  hierarchy: boolean,
) {
  if (behavior === true) return true;
  if (behavior === false) return false;
  if (hierarchy) return true;
  return options.length > 10;
}

function filterFlatOptions(options: SmartSelectOption[], search: string) {
  if (!search.trim()) return options;
  const q = search.trim().toLowerCase();
  return options.filter((option) => optionMatchesQuery(option, q));
}

type HierarchyFilterResult = {
  options: SmartSelectOption[];
  /** 搜索时为了让命中的子项露出来而必须展开的组（命中项的所有祖先）。 */
  autoExpanded: Set<string>;
};

function filterWithGroups(options: SmartSelectOption[], search: string): HierarchyFilterResult {
  if (!search.trim()) return { options, autoExpanded: new Set() };
  const q = search.trim().toLowerCase();
  const optionById = new Map(options.map((option) => [option.id, option]));
  const matchedIds = new Set<string>();
  const keepIds = new Set<string>();

  for (const option of options) {
    if (option.isHeader) continue;
    if (optionMatchesQuery(option, q)) matchedIds.add(option.id);
  }

  // 命中的是分组（例如二级分类）时，连它的子项一起保留：
  // 只留下组名会让这一行变成点不开的空壳，用户没法再往下选。
  const childrenByParentId = new Map<string, SmartSelectOption[]>();
  for (const option of options) {
    if (!option.parentId) continue;
    const list = childrenByParentId.get(option.parentId) ?? [];
    list.push(option);
    childrenByParentId.set(option.parentId, list);
  }
  function keepDescendants(groupId: string) {
    for (const child of childrenByParentId.get(groupId) ?? []) {
      if (keepIds.has(child.id)) continue;
      keepIds.add(child.id);
      keepDescendants(child.id);
    }
  }

  for (const id of matchedIds) {
    keepIds.add(id);
    const matched = optionById.get(id);
    if (matched?.isGroup) keepDescendants(id);
  }

  // 命中项自己所在的分组要打开（否则看不到命中项）；但命中的分组本身不强开，
  // 让用户自己决定要不要展开下一级。
  const autoExpanded = new Set<string>();
  for (const id of matchedIds) {
    let current = optionById.get(id);
    while (current?.parentId) {
      keepIds.add(current.parentId);
      autoExpanded.add(current.parentId);
      current = optionById.get(current.parentId);
    }
  }

  return { options: options.filter((option) => keepIds.has(option.id)), autoExpanded };
}

function buildGroupChildCounts(options: SmartSelectOption[]) {
  const counts = new Map<string, number>();
  for (const option of options) {
    if (!option.parentId || option.isHeader) continue;
    counts.set(option.parentId, (counts.get(option.parentId) ?? 0) + 1);
  }
  return counts;
}

function initialCollapsedGroups(
  options: SmartSelectOption[],
  selectedValue: string,
  enabled: boolean,
  collapseAll = false,
  defaultCollapsedIds?: Set<string>,
) {
  const collapsed = new Set<string>();
  if (!enabled) return collapsed;

  for (const option of options) {
    if (option.isGroup || (collapseAll && option.isHeader)) collapsed.add(option.id);
    else if (option.isHeader && defaultCollapsedIds?.has(option.id)) collapsed.add(option.id);
  }

  if (!selectedValue) return collapsed;

  const optionById = new Map(options.map((option) => [option.id, option]));
  let current = optionById.get(selectedValue);
  while (current) {
    collapsed.delete(current.id);
    current = current.parentId ? optionById.get(current.parentId) : undefined;
  }
  return collapsed;
}

function hasCollapsedAncestor(
  option: SmartSelectOption,
  collapsedGroups: Set<string>,
  optionById: Map<string, SmartSelectOption>,
) {
  let parentId = option.parentId;
  while (parentId) {
    if (collapsedGroups.has(parentId)) return true;
    parentId = optionById.get(parentId)?.parentId;
  }
  return false;
}

function buildVisibleOptions(
  filtered: SmartSelectOption[],
  collapsedGroups: Set<string>,
  forceExpanded: boolean,
  hierarchy: boolean,
) {
  if (!hierarchy || forceExpanded) return filtered;
  const optionById = new Map(filtered.map((option) => [option.id, option]));
  return filtered.filter((option) => !hasCollapsedAncestor(option, collapsedGroups, optionById));
}

function isDescendantOf(
  option: SmartSelectOption,
  ancestorId: string,
  optionById: Map<string, SmartSelectOption>,
) {
  let parentId = option.parentId;
  while (parentId) {
    if (parentId === ancestorId) return true;
    parentId = optionById.get(parentId)?.parentId;
  }
  return false;
}

function findInitialFocusedIndex(
  visible: SmartSelectOption[],
  mode: "single" | "multi",
  value: string | string[],
  preferredIndex?: "first" | "last",
) {
  if (visible.length === 0) return -1;
  if (preferredIndex === "first") return 0;
  if (preferredIndex === "last") return visible.length - 1;
  if (mode === "single") {
    const selectedIndex = visible.findIndex((option) => option.id === value);
    return selectedIndex >= 0 ? selectedIndex : 0;
  }
  return 0;
}

function isSelectable(option: SmartSelectOption, selectableGroups = true) {
  return !option.isHeader && (selectableGroups || !option.isGroup);
}

function groupLabelCapsuleClass(selected: boolean, focused: boolean) {
  if (selected) return "border-blue-200 bg-blue-50 font-medium text-blue-700 hover:bg-blue-100";
  if (focused) return "border-slate-300 bg-slate-200 text-slate-800";
  return "border-slate-200 bg-slate-100/90 text-slate-700 hover:border-slate-300 hover:bg-slate-200";
}

function groupToggleIndicatorClass(collapsed: boolean, roomier = false) {
  const sizeClass = roomier ? "h-7 w-7 rounded-md" : "h-5 w-5 rounded";
  return collapsed
    ? `inline-flex ${sizeClass} items-center justify-center bg-slate-200/90 text-slate-600 ring-1 ring-slate-300/70 transition-colors hover:bg-slate-300 hover:text-slate-700`
    : `inline-flex ${sizeClass} items-center justify-center bg-slate-100/80 text-slate-500 transition-colors hover:bg-slate-200 hover:text-slate-700`;
}

function renderCycleActionButton(action: SmartSelectCycleAction | undefined, t: (key: string, params?: Record<string, string | number>) => string) {
  if (!action) return undefined;
  const fallback = t("smartSelect.cycleSwitch");
  return (
    <button
      type="button"
      onClick={action.onClick}
      title={action.title ?? action.label ?? fallback}
      aria-label={action.ariaLabel ?? action.label ?? fallback}
      className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-[8px] border border-slate-200 bg-white text-slate-500 hover:bg-slate-50"
    >
      {action.icon ?? <Repeat className="h-3 w-3" />}
    </button>
  );
}

function normalizeSingleBehavior(props: SingleModeProps, options: SmartSelectOption[], t: (key: string, params?: Record<string, string | number>) => string) {
  const behavior = props.behavior;
  const legacyCycleAction = props.onCycleOwnerFilter
    ? {
        onClick: props.onCycleOwnerFilter,
        title: t("liabilityTx.ownerFilterTitle", { label: props.ownerFilterLabel || t("common.all") }),
        ariaLabel: t("liabilityTx.ownerFilterAria", { label: props.ownerFilterLabel || t("common.all") }),
      }
    : undefined;
  const cycleAction = behavior?.cycleAction ?? props.cycleAction ?? legacyCycleAction;

  return {
    hierarchy: resolveHierarchyBehavior(options, behavior?.hierarchy),
    searchable: resolveSearchBehavior(
      options,
      behavior?.search ?? props.searchable,
      resolveHierarchyBehavior(options, behavior?.hierarchy),
    ),
    collapsibleGroups: behavior?.collapsibleGroups ?? true,
    clearable: behavior?.clearable ?? true,
    cycleSelectionWithArrowKeys: behavior?.cycleSelectionWithArrowKeys ?? true,
    initialCollapsedAll: behavior?.initialCollapsedAll ?? false,
    defaultCollapsedGroupIds: behavior?.defaultCollapsedGroupIds,
    accordionGroups: behavior?.accordionGroups ?? false,
    groupSelectOnDoubleClick: behavior?.groupSelectOnDoubleClick ?? false,
    expandOnGroupSelect: behavior?.expandOnGroupSelect ?? false,
    selectableGroups: behavior?.selectableGroups ?? true,
    headerExtra: behavior?.headerExtra ?? props.headerExtra,
    cycleAction,
    footerAction: behavior?.footerAction,
    minDropdownWidth: behavior?.minDropdownWidth,
    maxDropdownWidth: behavior?.maxDropdownWidth,
    fitContent: behavior?.fitContent ?? false,
    dropdownMaxHeight: behavior?.dropdownMaxHeight,
    density: behavior?.density ?? "regular",
    expandedGroupColumns: behavior?.expandedGroupColumns,
    resizableDropdown: behavior?.resizableDropdown ?? false,
    autoOpen: behavior?.autoOpen ?? false,
    showGroupCounts: behavior?.showGroupCounts ?? true,
    onDropdownClose: behavior?.onDropdownClose,
    create: behavior?.create ?? (props.onCreateClick
      ? {
          type: "button" as const,
          onClick: props.onCreateClick,
          label: props.createLabel,
        }
      : undefined),
    removableChips: false,
  };
}

function normalizeMultiBehavior(props: MultiModeProps, options: SmartSelectOption[]) {
  const behavior = props.behavior;
  return {
    hierarchy: resolveHierarchyBehavior(options, behavior?.hierarchy),
    searchable: resolveSearchBehavior(
      options,
      behavior?.search ?? false,
      resolveHierarchyBehavior(options, behavior?.hierarchy),
    ),
    collapsibleGroups: behavior?.collapsibleGroups ?? true,
    clearable: false,
    cycleSelectionWithArrowKeys: false,
    initialCollapsedAll: behavior?.initialCollapsedAll ?? false,
    defaultCollapsedGroupIds: behavior?.defaultCollapsedGroupIds,
    accordionGroups: behavior?.accordionGroups ?? false,
    groupSelectOnDoubleClick: behavior?.groupSelectOnDoubleClick ?? false,
    expandOnGroupSelect: behavior?.expandOnGroupSelect ?? false,
    selectableGroups: behavior?.selectableGroups ?? true,
    headerExtra: behavior?.headerExtra,
    cycleAction: behavior?.cycleAction,
    footerAction: behavior?.footerAction,
    minDropdownWidth: behavior?.minDropdownWidth,
    maxDropdownWidth: behavior?.maxDropdownWidth,
    fitContent: behavior?.fitContent ?? false,
    dropdownMaxHeight: behavior?.dropdownMaxHeight,
    density: behavior?.density ?? "regular",
    expandedGroupColumns: behavior?.expandedGroupColumns,
    resizableDropdown: behavior?.resizableDropdown ?? false,
    autoOpen: behavior?.autoOpen ?? false,
    showGroupCounts: behavior?.showGroupCounts ?? true,
    onDropdownClose: behavior?.onDropdownClose,
    create: behavior?.create ?? (props.onInlineCreate
      ? {
          type: "inline" as const,
          onCreate: props.onInlineCreate,
          onCreated: props.onCreated,
        }
      : undefined),
    removableChips: behavior?.removableChips ?? false,
  };
}

export function SmartSelect(props: SmartSelectProps) {
  const { mode, value, onChange, options, placeholder } = props;
  const { t } = useI18n();
  const [createdOptions, setCreatedOptions] = useState<SmartSelectOption[]>([]);
  const selectedCreatedOptions = useMemo(() => {
    const selectedIds = new Set(
      mode === "single"
        ? (value ? [value] : [])
        : (value as string[]),
    );
    if (selectedIds.size === 0) return [];
    return createdOptions.filter((option) => selectedIds.has(option.id));
  }, [createdOptions, mode, value]);
  const effectiveOptions = useMemo(
    () => distinguishAccountOptions(mergeSmartSelectOptions(options, selectedCreatedOptions)),
    [options, selectedCreatedOptions],
  );
  const normalizedBehavior = mode === "single"
    ? normalizeSingleBehavior(props, effectiveOptions, t)
    : normalizeMultiBehavior(props, effectiveOptions);

  const {
    hierarchy,
    searchable,
    collapsibleGroups,
    clearable,
    cycleSelectionWithArrowKeys,
    initialCollapsedAll,
    defaultCollapsedGroupIds,
    accordionGroups,
    groupSelectOnDoubleClick,
    expandOnGroupSelect,
    selectableGroups,
    headerExtra,
    cycleAction,
    footerAction,
    minDropdownWidth,
    maxDropdownWidth,
    fitContent,
    dropdownMaxHeight,
    density,
    expandedGroupColumns,
    resizableDropdown,
    autoOpen,
    showGroupCounts,
    onDropdownClose,
    create,
    removableChips,
  } = normalizedBehavior;
  const micro = density === "micro";
  const dense = density === "dense" || micro;
  const compact = density === "compact" || dense;
  // 行高 / 触发框 / 输入框共用同一把尺子：`--field-h`（字号 × 18/7）与它的档位差
  // （字号 × 2/7 = 4px）。紧凑档逐级递减 4px，正好落在旧阶梯 36/32/28/20 上。
  const fieldHeight = useFieldHeightPx();
  const fieldStep = fieldHeight / 9;
  const rowHeight = micro
    ? fieldHeight - fieldStep * 4
    : dense
      ? fieldHeight - fieldStep * 2
      : compact
        ? fieldHeight - fieldStep
        : fieldHeight;
  const headerHeight = micro ? 24 : dense ? 30 : compact ? 34 : 42;
  const singleGridColumns = mode === "single" && expandedGroupColumns
    ? Math.max(2, Math.min(6, Math.floor(expandedGroupColumns)))
    : undefined;
  const fullGridRowStyle = singleGridColumns ? { gridColumn: "1 / -1" } : undefined;
  // 栅格（按 expandedGroupColumns 横排）里的格子跟着 density 收高度，横向间距保持 p-1/gap-x-1，
  // 纵向行距更紧一点，否则 12 个月排三列时整块太松散。
  const gridCellClass = micro ? "h-[var(--field-h-tight)] text-[11px]" : dense ? "h-[var(--field-h-micro)] text-xs" : compact ? "h-[var(--field-h-dense)] text-xs" : "h-[var(--field-h-compact)] text-sm";
  // 下拉最高 10 行（36px 行高 → 360px，32px 紧凑行 → 320px）：跟行高一起随字号收放，
  // 不再写死 320/360 这两个只对默认字号成立的数字。
  const resolvedDropdownMaxHeight = dropdownMaxHeight ?? rowHeight * 10;

  const isSingleCreateButton = mode === "single" && create?.type === "button" ? create : undefined;
  const isMultiInlineCreate = mode === "multi" && create?.type === "inline" ? create : undefined;
  // 底部动作行占位高度（只取尺寸，不把整个对象放进 calcPosition 依赖：
  // 调用方通常内联传对象，字面量每次渲染都是新引用，会把定位 effect 拖成每帧重算）。
  const footerActionHeight = footerAction ? (footerAction.hint ? 48 : 32) : 0;

  const listId = useId();
  const selectedOption = mode === "single"
    ? value
      ? effectiveOptions.find((option) => option.id === value)
      : undefined
    : undefined;
  const selectedLabel = selectedOption ? stripIndent(selectedOption.triggerLabel ?? selectedOption.label) : "";
  const selectedTitle = selectedOption
    ? (selectedOption.title || [selectedLabel, selectedOption.subLabel].filter(Boolean).join(" · "))
    : (placeholder || t("txForm.selectPlaceholder"));
  const groupChildCounts = useMemo(() => buildGroupChildCounts(effectiveOptions), [effectiveOptions]);
  const selectableOptions = useMemo(
    () => effectiveOptions.filter((option) => isSelectable(option, selectableGroups)),
    [effectiveOptions, selectableGroups],
  );
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [focusedIndex, setFocusedIndex] = useState(-1);
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(new Set());
  // 搜索态的展开状态：默认只展开「命中项所在的祖先组」，命中的分组本身保持收起，
  // 用户点箭头时的临时改动记在这里；换搜索词就清空。
  const [searchGroupOverrides, setSearchGroupOverrides] = useState<Map<string, boolean>>(new Map());
  const [dropdownPos, setDropdownPos] = useState({
    top: 0,
    bottom: null as number | null,
    left: 0,
    width: 0,
    minWidth: 0,
    maxHeight: 0,
  });
  // Multi-mode draft: checkbox/keyboard edits land here; committing happens
  // on confirm button, label click (single-select), or outside click.
  const [multiDraft, setMultiDraft] = useState<string[] | null>(null);

  const triggerRef = useRef<HTMLDivElement>(null);
  const dropdownRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const autoOpenedRef = useRef(false);

  const [showNew, setShowNew] = useState(false);
  const [newName, setNewName] = useState("");
  const [newColor, setNewColor] = useState(PRESET_COLORS[0]);
  const [creating, setCreating] = useState(false);
  const inlineCreateInputRef = useRef<HTMLInputElement>(null);

  const hierarchyFilter = useMemo(() => {
    if (!searchable) return { options: effectiveOptions, autoExpanded: new Set<string>() };
    if (!hierarchy) return { options: filterFlatOptions(effectiveOptions, search), autoExpanded: new Set<string>() };
    return filterWithGroups(effectiveOptions, search);
  }, [effectiveOptions, hierarchy, search, searchable]);

  const filtered = hierarchyFilter.options;
  const searchActive = search.trim().length > 0;
  const activeCollapsedGroups = useMemo(() => {
    if (!searchActive) return collapsedGroups;
    const collapsed = new Set<string>();
    for (const option of filtered) {
      if (!option.isGroup) continue;
      const open = searchGroupOverrides.get(option.id) ?? hierarchyFilter.autoExpanded.has(option.id);
      if (!open) collapsed.add(option.id);
    }
    return collapsed;
  }, [collapsedGroups, filtered, hierarchyFilter.autoExpanded, searchActive, searchGroupOverrides]);

  const visible = useMemo(
    () => buildVisibleOptions(filtered, activeCollapsedGroups, false, hierarchy),
    [activeCollapsedGroups, filtered, hierarchy],
  );
  const visibleOptionById = useMemo(
    () => new Map(visible.map((option) => [option.id, option])),
    [visible],
  );
  const visibleIndexById = useMemo(
    () => new Map(visible.map((option, index) => [option.id, index])),
    [visible],
  );
  const visibleChildrenByParentId = useMemo(() => {
    const children = new Map<string, SmartSelectOption[]>();
    for (const option of visible) {
      if (!option.parentId) continue;
      const list = children.get(option.parentId) ?? [];
      list.push(option);
      children.set(option.parentId, list);
    }
    return children;
  }, [visible]);
  const groupedSingleHierarchy = !!singleGridColumns && hierarchy && search.trim().length === 0;

  const quickPicks = mode === "single" ? props.behavior?.quickPicks : undefined;
  const quickPickGroups = useMemo(() => {
    if (!quickPicks?.length) return [];
    const optionById = new Map(effectiveOptions.map((option) => [option.id, option]));
    return quickPicks
      .map((group) => {
        const seen = new Set<string>();
        const options: SmartSelectOption[] = [];
        for (const id of group.optionIds) {
          if (seen.has(id)) continue;
          const option = optionById.get(id);
          if (!option) continue;
          seen.add(id);
          options.push(option);
        }
        return { key: group.key, label: group.label, options };
      })
      .filter((group) => group.options.length > 0);
  }, [effectiveOptions, quickPicks]);
  // 快捷选择行的高度只用于下拉定位估算：每行最多放 5 个 chip，超出会换行。
  const quickPickHeight = quickPickGroups.reduce(
    (total, group) => total + Math.ceil(group.options.length / 5) * 22 + 4,
    0,
  ) + (quickPickGroups.length > 0 ? 6 : 0);

  const closeDropdown = useCallback(() => {
    setOpen(false);
    setSearch("");
    setShowNew(false);
    setFocusedIndex(-1);
    setMultiDraft(null);
    onDropdownClose?.();
  }, [onDropdownClose]);

  // Commit the multi draft (if any) then close. Used by outside-click and
  // the confirm button so checkbox edits are not lost when closing.
  const commitMultiAndClose = useCallback(() => {
    if (multiDraft !== null) {
      (onChange as (ids: string[]) => void)(multiDraft);
    }
    closeDropdown();
  }, [closeDropdown, multiDraft, onChange]);
  const removeMultiChip = useCallback((id: string) => {
    const next = (multiDraft ?? (value as string[])).filter((item) => item !== id);
    if (multiDraft !== null) setMultiDraft(next);
    (onChange as (ids: string[]) => void)(next);
  }, [multiDraft, value, onChange]);

  const calcPosition = useCallback(() => {
    if (!triggerRef.current) return;
    const rect = triggerRef.current.getBoundingClientRect();
    const boundary = triggerRef.current.closest("[data-smart-select-boundary]");
    const boundaryRect = boundary instanceof HTMLElement ? boundary.getBoundingClientRect() : null;
    const boundaryPadding = 8;
    const boundaryTop = (boundaryRect?.top ?? 0) + boundaryPadding;
    const boundaryLeft = (boundaryRect?.left ?? 0) + boundaryPadding;
    const boundaryRight = (boundaryRect?.right ?? window.innerWidth) - boundaryPadding;
    const boundaryBottom = (boundaryRect?.bottom ?? window.innerHeight) - boundaryPadding;
    const minWidth = minDropdownWidth && minDropdownWidth > 0 ? minDropdownWidth : 0;
    const maxWidth = maxDropdownWidth && maxDropdownWidth > 0 ? maxDropdownWidth : Number.POSITIVE_INFINITY;
    const availableWidth = Math.max(120, boundaryRight - boundaryLeft);
    let contentWidth = 0;
    if (fitContent) {
      const canvas = document.createElement("canvas");
      const context = canvas.getContext("2d");
      if (context) {
        const font = window.getComputedStyle(triggerRef.current).font;
        context.font = font;
        contentWidth = effectiveOptions.reduce((maxWidth, option) => {
          const label = stripIndent(option.label);
          const detail = option.subLabel || option.title || "";
          const indentWidth = Math.max(0, option.label.length - label.length) * 5;
          const measured = context.measureText(detail ? `${label} · ${detail}` : label).width + indentWidth;
          return Math.max(maxWidth, measured);
        }, 0) + (dense ? 48 : 56);
        if (singleGridColumns && contentWidth > 0) {
          contentWidth = contentWidth * singleGridColumns + (singleGridColumns - 1) * 4 + 16;
        }
      }
    }
    const requiredWidth = Math.max(rect.width, minWidth, contentWidth);
    const width = Math.min(requiredWidth, availableWidth, maxWidth);
    const left = Math.min(Math.max(boundaryLeft, rect.left), Math.max(boundaryLeft, boundaryRight - width));
    const estimatedHeight = (searchable ? headerHeight : 0)
      + ((isSingleCreateButton || isMultiInlineCreate) ? headerHeight : 0)
      + (search.trim().length > 0 ? 0 : quickPickHeight)
      // 底部动作行也要占位，否则列表会被它挤得过窄（有说明文字时更高）。
      + footerActionHeight
      + Math.min(
        visible.length || effectiveOptions.length || 1,
        Math.max(4, Math.floor(resolvedDropdownMaxHeight / rowHeight)),
      ) * rowHeight
      + 16;
    const below = Math.max(48, boundaryBottom - rect.bottom - 4);
    const above = Math.max(48, rect.top - boundaryTop - 4);
    const openAbove = below < estimatedHeight && above > below;
    const availableHeight = openAbove ? above : below;
    const maxHeight = resizableDropdown
      ? Math.max(48, Math.min(resolvedDropdownMaxHeight, availableHeight))
      : Math.max(48, Math.min(estimatedHeight, availableHeight));
    const rawTop = openAbove ? rect.top - maxHeight - 4 : rect.bottom + 4;
    const top = Math.min(Math.max(boundaryTop, rawTop), Math.max(boundaryTop, boundaryBottom - maxHeight));
    const bottom = openAbove ? Math.max(8, window.innerHeight - rect.top + 4) : null;
    setDropdownPos({ top, bottom, left, width, minWidth: width, maxHeight });
  }, [dense, effectiveOptions, fitContent, footerActionHeight, headerHeight, isMultiInlineCreate, isSingleCreateButton, maxDropdownWidth, minDropdownWidth, quickPickHeight, resizableDropdown, resolvedDropdownMaxHeight, rowHeight, search, searchable, singleGridColumns, visible.length]);

  // 调用点常把 behavior 写成内联字面量，数组每次渲染都是新引用；用字符串键做依赖，
  // 免得 openDropdown 每帧重建、把 autoOpen 的 effect 拖成反复执行。
  const defaultCollapsedGroupKey = (defaultCollapsedGroupIds ?? []).join("\u0001");

  const openDropdown = useCallback((preferredIndex?: "first" | "last") => {
    const nextCollapsed = initialCollapsedGroups(
      effectiveOptions,
      mode === "single" ? value : "",
      hierarchy && collapsibleGroups,
      initialCollapsedAll,
      defaultCollapsedGroupKey ? new Set(defaultCollapsedGroupKey.split("\u0001")) : undefined,
    );
    const nextVisible = buildVisibleOptions(effectiveOptions, nextCollapsed, false, hierarchy);

    setCollapsedGroups(nextCollapsed);
    setSearchGroupOverrides(new Map());
    setSearch("");
    setShowNew(false);
    setOpen(true);
    setFocusedIndex(findInitialFocusedIndex(nextVisible, mode, value, preferredIndex));
    window.requestAnimationFrame(() => calcPosition());
  }, [calcPosition, collapsibleGroups, defaultCollapsedGroupKey, effectiveOptions, hierarchy, initialCollapsedAll, mode, value]);

  useEffect(() => {
    if (!autoOpen) {
      autoOpenedRef.current = false;
      return;
    }
    if (open || autoOpenedRef.current) return;
    autoOpenedRef.current = true;
    openDropdown("first");
  }, [autoOpen, open, openDropdown]);

  const toggleGroup = useCallback((groupId: string) => {
    const apply = (prev: Set<string>) => {
      if (accordionGroups) {
        const optionById = new Map(effectiveOptions.map((option) => [option.id, option]));
        const target = optionById.get(groupId);
        if (target && prev.has(groupId)) {
          const next = new Set(prev);
          next.delete(groupId);

          for (const option of effectiveOptions) {
            if (!(option.isHeader || option.isGroup) || option.id === groupId) continue;
            const sameParent = option.parentId === target.parentId;
            const underSibling = option.parentId
              ? effectiveOptions.some((sibling) =>
                  (sibling.isHeader || sibling.isGroup)
                  && sibling.id !== groupId
                  && sibling.parentId === target.parentId
                  && isDescendantOf(option, sibling.id, optionById),
                )
              : false;
            if (sameParent || underSibling) next.add(option.id);
          }

          let current: SmartSelectOption | undefined = target;
          while (current) {
            next.delete(current.id);
            current = current.parentId ? optionById.get(current.parentId) : undefined;
          }
          return next;
        }
      }
      const next = new Set(prev);
      if (next.has(groupId)) next.delete(groupId);
      else next.add(groupId);
      return next;
    };
    if (search.trim()) {
      setSearchGroupOverrides((prev) => {
        const next = new Map(prev);
        const currentlyOpen = prev.get(groupId) ?? hierarchyFilter.autoExpanded.has(groupId);
        next.set(groupId, !currentlyOpen);
        return next;
      });
      return;
    }
    setCollapsedGroups(apply);
  }, [accordionGroups, effectiveOptions, hierarchyFilter.autoExpanded, search]);

  // 搜索词一变就回到默认展开规则（只开命中项的祖先组），别沿用上一次搜索的手动开合。
  useEffect(() => {
    setSearchGroupOverrides(new Map());
  }, [search]);

  useEffect(() => {
    if (!open) return;
    const handleScroll = () => calcPosition();
    const handleResize = () => calcPosition();
    window.addEventListener("scroll", handleScroll, true);
    window.addEventListener("resize", handleResize);
    return () => {
      window.removeEventListener("scroll", handleScroll, true);
      window.removeEventListener("resize", handleResize);
    };
  }, [calcPosition, open]);

  useEffect(() => {
    if (!open) return;
    const frame = window.requestAnimationFrame(() => calcPosition());
    return () => window.cancelAnimationFrame(frame);
  }, [calcPosition, open]);

  useEffect(() => {
    if (!open) return;
    const handlePointerDownOutside = (event: PointerEvent) => {
      const path = event.composedPath();
      if (triggerRef.current && path.includes(triggerRef.current)) return;
      if (dropdownRef.current && path.includes(dropdownRef.current)) return;
      // Commit pending multi-mode draft edits before closing so checkbox
      // toggles made before clicking away are applied.
      if (mode === "multi" && multiDraft !== null) {
        (onChange as (ids: string[]) => void)(multiDraft);
      }
      closeDropdown();
    };
    document.addEventListener("pointerdown", handlePointerDownOutside, true);
    return () => document.removeEventListener("pointerdown", handlePointerDownOutside, true);
  }, [closeDropdown, mode, multiDraft, onChange, open]);

  useEffect(() => {
    if (!open || focusedIndex < 0) return;
    const listNode = listRef.current;
    const row =
      document.getElementById(`${listId}-${focusedIndex}`) ??
      (listNode?.children[focusedIndex] as HTMLElement | undefined);
    row?.scrollIntoView({ block: "nearest" });
  }, [focusedIndex, listId, open]);

  useEffect(() => {
    if (!showNew) return;
    inlineCreateInputRef.current?.focus();
  }, [showNew]);

  useEffect(() => {
    if (!open || !searchable) return;
    const input = dropdownRef.current?.querySelector<HTMLInputElement>("input[data-search]");
    input?.focus();
  }, [open, searchable]);

  useEffect(() => {
    const handleCreated = (event: Event) => {
      const option = (event as CustomEvent<SmartSelectOption>).detail;
      if (!option?.id || !option.label) return;
      setCreatedOptions((prev) => mergeSmartSelectOptions(prev, [option]));
    };
    window.addEventListener(SMART_SELECT_CREATED_EVENT, handleCreated);
    return () => window.removeEventListener(SMART_SELECT_CREATED_EVENT, handleCreated);
  }, []);

  function selectSingle(id: string, options?: { close?: boolean }) {
    (onChange as (id: string) => void)(id);
    if (options?.close !== false) closeDropdown();
  }

  function selectOrToggleSingleGroup(option: SmartSelectOption) {
    if (expandOnGroupSelect && selectableGroups && !groupSelectOnDoubleClick && hierarchy && collapsibleGroups) {
      selectSingle(option.id, { close: false });
      if (activeCollapsedGroups.has(option.id)) toggleGroup(option.id);
      return;
    }
    if ((!selectableGroups || groupSelectOnDoubleClick) && hierarchy && collapsibleGroups) {
      toggleGroup(option.id);
      return;
    }
    selectSingle(option.id);
  }

  function toggleMulti(id: string) {
    const current = multiDraft ?? (value as string[]);
    const next = toggleSelection(current, id);
    // Checkbox interaction only updates the draft; the dropdown stays open
    // until the user confirms, clicks a label (single-select), or clicks away.
    setMultiDraft(next);
  }

  function commitMultiSelection(ids: string[]) {
    (onChange as (ids: string[]) => void)(ids);
    closeDropdown();
  }

  function selectMultiOnly(id: string) {
    // Clicking the label row = single-select this option, commit and close.
    commitMultiSelection([id]);
  }

  async function createInlineOption() {
    if (!newName.trim()) return;
    setCreating(true);
    try {
      if (isMultiInlineCreate) {
        const newOption = await isMultiInlineCreate.onCreate(newName.trim(), newColor);
        setCreatedOptions((prev) => mergeSmartSelectOptions(prev, [newOption]));
        // Creating a tag is an explicit intent to select it: add to the
        // working draft (not auto-commit) so the user can still adjust.
        const current = multiDraft ?? (value as string[]);
        if (!current.includes(newOption.id)) setMultiDraft([...current, newOption.id]);
        isMultiInlineCreate.onCreated?.(newOption);
      } else {
        const res = await fetch("/api/v1/tags", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name: newName.trim(), color: newColor }),
        });
        const data = await res.json();
        if (!data.ok || !data.tag) {
          window.alert(data.error ?? t("smartSelect.createFailed"));
          return;
        }
        const newOption: SmartSelectOption = {
          id: data.tag.id,
          label: data.tag.name,
          color: data.tag.color,
        };
        const current = multiDraft ?? (value as string[]);
        if (!current.includes(newOption.id)) setMultiDraft([...current, newOption.id]);
      }
      setNewName("");
      setShowNew(false);
    } catch {
      window.alert(t("smartSelect.networkError"));
    } finally {
      setCreating(false);
    }
  }

  function handleDropdownKeyDown(event: React.KeyboardEvent) {
    const total = visible.length;
    if (total === 0 && event.key !== "Tab") return;

    switch (event.key) {
      case "ArrowDown":
        event.preventDefault();
        setFocusedIndex((prev) => (prev + 1 < total ? prev + 1 : 0));
        return;
      case "ArrowUp":
        event.preventDefault();
        setFocusedIndex((prev) => (prev > 0 ? prev - 1 : total - 1));
        return;
      case "Home":
        event.preventDefault();
        setFocusedIndex(0);
        return;
      case "End":
        event.preventDefault();
        setFocusedIndex(total - 1);
        return;
      case "Enter": {
        event.preventDefault();
        if (search.trim() && visible.length === 1) {
          const only = visible[0];
          if (only.isHeader) return;
          if (only.isGroup && mode === "single") {
            selectOrToggleSingleGroup(only);
            return;
          }
          if (only.isGroup && hierarchy && collapsibleGroups && (!selectableGroups || groupSelectOnDoubleClick)) {
            toggleGroup(only.id);
            return;
          }
          if (mode === "single") selectSingle(only.id);
          else toggleMulti(only.id);
          return;
        }
        if (focusedIndex < 0 || focusedIndex >= total) return;
        const focused = visible[focusedIndex];
        if (focused.isHeader) {
          if (hierarchy && collapsibleGroups) toggleGroup(focused.id);
          return;
        }
        if (focused.isGroup && hierarchy && collapsibleGroups) {
          if (mode === "single") selectOrToggleSingleGroup(focused);
          else if (!selectableGroups || groupSelectOnDoubleClick) toggleGroup(focused.id);
          else toggleMulti(focused.id);
          return;
        }
        if (mode === "single") selectSingle(focused.id);
        else toggleMulti(focused.id);
        return;
      }
      case "Escape":
        event.preventDefault();
        closeDropdown();
        return;
      case "Tab":
        closeDropdown();
        return;
      default:
        return;
    }
  }

  function handleTriggerKeyDown(event: React.KeyboardEvent<HTMLElement>) {
    if (!open && mode === "single" && cycleSelectionWithArrowKeys) {
      const currentIndex = selectableOptions.findIndex((option) => option.id === value);
      const selectByIndex = (index: number) => {
        const next = selectableOptions[index];
        if (next) (onChange as (id: string) => void)(next.id);
      };

      switch (event.key) {
        case "ArrowDown":
        case "ArrowRight":
          event.preventDefault();
          if (selectableOptions.length > 0) {
            selectByIndex(currentIndex >= 0 ? (currentIndex + 1) % selectableOptions.length : 0);
          }
          return;
        case "ArrowUp":
        case "ArrowLeft":
          event.preventDefault();
          if (selectableOptions.length > 0) {
            selectByIndex(
              currentIndex >= 0
                ? (currentIndex - 1 + selectableOptions.length) % selectableOptions.length
                : selectableOptions.length - 1,
            );
          }
          return;
        case "Home":
          event.preventDefault();
          if (selectableOptions.length > 0) selectByIndex(0);
          return;
        case "End":
          event.preventDefault();
          if (selectableOptions.length > 0) selectByIndex(selectableOptions.length - 1);
          return;
      }
    }

    if (!open) {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        openDropdown("first");
      }
      return;
    }

    if (!searchable) handleDropdownKeyDown(event);
  }

  function isGroupedPanelParent(option: SmartSelectOption) {
    return groupedSingleHierarchy
      && !!option.isGroup
      && !activeCollapsedGroups.has(option.id)
      && (visibleChildrenByParentId.get(option.id)?.length ?? 0) > 0;
  }

  function hasGroupedPanelAncestor(option: SmartSelectOption) {
    if (!groupedSingleHierarchy) return false;
    let parentId = option.parentId;
    while (parentId) {
      const parent = visibleOptionById.get(parentId);
      if (!parent) return false;
      if (isGroupedPanelParent(parent)) return true;
      parentId = parent.parentId;
    }
    return false;
  }

  function renderSingleGroupOption(option: SmartSelectOption, insidePanel = false) {
    const index = visibleIndexById.get(option.id) ?? 0;
    const selected = option.id === value;
    const collapsed = activeCollapsedGroups.has(option.id);
    const capsuleLayout = Boolean(singleGridColumns) || insidePanel;
    const focused = index === focusedIndex;
    const optionLabel = capsuleLayout ? stripIndent(option.label) : option.label;
    return (
      <button
        key={option.id}
        id={`${listId}-${index}`}
        style={insidePanel || singleGridColumns ? undefined : fullGridRowStyle}
        type="button"
        role="option"
        aria-selected={selected}
        title={option.title || stripIndent(option.label)}
        onClick={() => {
          selectOrToggleSingleGroup(option);
        }}
        onDoubleClick={() => {
          if (selectableGroups && groupSelectOnDoubleClick) selectSingle(option.id);
        }}
        onMouseEnter={() => setFocusedIndex(index)}
        className={
          capsuleLayout
            ? "flex h-8 min-w-0 items-center gap-1 text-center text-xs outline-none"
            : `flex ${micro ? "h-[var(--field-h-tight)] px-1.5 text-[11px]" : dense ? "h-[var(--field-h-dense)] px-2 text-xs" : compact ? "h-[var(--field-h-compact)] px-2 text-xs" : "h-[var(--field-h)] px-3 text-sm"} w-full items-center gap-1.5 text-left transition-colors ${
                focused ? "bg-blue-50" : ""
              } ${selected ? "font-medium text-blue-700" : "text-slate-700"}`
        }
      >
        <span
          onClick={(event) => {
            event.stopPropagation();
            if (hierarchy && collapsibleGroups) toggleGroup(option.id);
          }}
          className={capsuleLayout
            ? "order-2 z-10 flex shrink-0 cursor-pointer items-center justify-center"
            : "flex shrink-0 cursor-pointer items-center gap-1 px-0.5 text-slate-400 hover:text-slate-600"}
        >
          {hierarchy && collapsibleGroups ? (
            <>
              <span className={groupToggleIndicatorClass(collapsed, capsuleLayout)}>
                {collapsed ? (
                  <ChevronRight className="h-4 w-4" />
                ) : (
                  <ChevronDown className="h-4 w-4" />
                )}
              </span>
            </>
          ) : null}
        </span>
        <span
          className={capsuleLayout
            ? `order-1 min-w-0 flex-1 truncate rounded-md border px-2 py-1.5 ${groupLabelCapsuleClass(selected, focused)}`
            : "min-w-0 flex-1 truncate"}
          title={option.title || stripIndent(option.label)}
        >
          {renderHighlightedLabel(optionLabel, search)}
        </span>
        {!singleGridColumns && !insidePanel && rowSubLabel(option) ? (
          <span className="max-w-[48%] shrink-0 truncate text-[10px] text-slate-400" title={option.title || option.subLabel}>{option.subLabel}</span>
        ) : null}
      </button>
    );
  }

  function renderOptionText(option: SmartSelectOption, label: string, highlight: boolean, insidePanel = false) {
    const text = highlight ? renderHighlightedLabel(label, search) : label;
    if (isAccountOption(option)) return <AccountDisplay mode="dropdown" display={option}>{text}</AccountDisplay>;
    return <>
      <span className="min-w-0 flex-1 truncate" title={option.title || label}>{text}</span>
      {!insidePanel && rowSubLabel(option) ? (
        <span className="max-w-[48%] shrink-0 truncate text-[10px] text-slate-400" title={option.title || option.subLabel}>{option.subLabel}</span>
      ) : null}
    </>;
  }

  function renderSingleLeafOption(option: SmartSelectOption, insidePanel = false) {
    const index = visibleIndexById.get(option.id) ?? 0;
    const selected = option.id === value;
    const optionLabel = (singleGridColumns || insidePanel) ? stripIndent(option.label) : option.label;
    return (
      <button
        key={option.id}
        id={`${listId}-${index}`}
        type="button"
        role="option"
        aria-selected={selected}
        {...(isAccountOption(option) ? accountHintProps(option.title || optionLabel) : { title: option.title || optionLabel })}
        onClick={() => selectSingle(option.id)}
        onMouseEnter={() => setFocusedIndex(index)}
        className={
          insidePanel
            ? `flex h-8 min-w-0 items-center justify-center rounded-md border px-2 text-center text-xs transition-colors ${
                index === focusedIndex ? "border-blue-200 bg-blue-50" : "border-slate-200/70 bg-slate-50 hover:border-slate-300 hover:bg-slate-100"
              } ${selected ? "border-blue-200 bg-blue-50 font-medium text-blue-700" : "text-slate-700"}`
            : singleGridColumns
              ? `flex ${gridCellClass} min-w-0 items-center justify-center rounded-md px-2 text-center transition-colors ${
                  index === focusedIndex ? "bg-blue-50" : "hover:bg-slate-50"
                } ${selected ? "bg-blue-50 font-medium text-blue-700" : "text-slate-700"}`
              : `flex ${micro ? "h-[var(--field-h-tight)] px-1.5 text-[11px]" : dense ? "h-[var(--field-h-dense)] px-2 text-xs" : compact ? "h-[var(--field-h-compact)] px-2 text-xs" : "h-[var(--field-h)] px-3 text-sm"} w-full items-center gap-1.5 text-left transition-colors ${
                  index === focusedIndex ? "bg-blue-50" : ""
                } ${selected ? "font-medium text-blue-700" : "text-slate-700"}`
        }
      >
        {renderOptionText(option, optionLabel, false, insidePanel)}
      </button>
    );
  }

  function renderGroupedHeaderRow(option: SmartSelectOption) {
    const index = visibleIndexById.get(option.id) ?? 0;
    const collapsed = activeCollapsedGroups.has(option.id);
    return (
      <div
        key={option.id}
        style={fullGridRowStyle}
        className={`flex ${micro ? "h-[var(--field-h-mini)] px-1.5" : dense ? "h-[var(--field-h-micro)] px-2" : compact ? "h-[var(--field-h-dense)] px-2" : "h-[var(--field-h-compact)] px-3"} w-full items-center justify-between text-xs font-medium transition-colors ${
          index === focusedIndex ? "bg-blue-50 text-blue-700" : "hover:bg-slate-50"
        }`}
        onMouseEnter={() => setFocusedIndex(index)}
      >
        <button
          type="button"
          onClick={() => hierarchy && collapsibleGroups && toggleGroup(option.id)}
          className="flex min-w-0 flex-1 items-center gap-1.5 py-1 pl-0.5 text-left text-slate-600"
        >
          <span className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded">
            {hierarchy && collapsibleGroups ? (
              collapsed
                ? <ChevronRight className="h-4 w-4 shrink-0 text-slate-400" />
                : <ChevronDown className="h-4 w-4 shrink-0 text-slate-400" />
            ) : null}
          </span>
          <span className="truncate">{option.label}</span>
        </button>
        {!search.trim() && hierarchy && showGroupCounts ? (
          <span className="shrink-0 rounded px-1.5 py-0.5 text-[10px] text-slate-400">
            {groupChildCounts.get(option.id) ?? 0}
          </span>
        ) : null}
      </div>
    );
  }

  function renderGroupedChildrenPanel(parent: SmartSelectOption, depth = 0): ReactNode {
    if (!isGroupedPanelParent(parent)) return null;
    const children = visibleChildrenByParentId.get(parent.id) ?? [];
    return (
      <div
        key={`${parent.id}:children`}
        style={fullGridRowStyle}
        className={[
          "my-0.5 rounded-md border p-1.5",
          depth === 0
            ? "border-slate-400/70 bg-slate-200/95 shadow-inner"
            : "border-slate-400/60 bg-slate-300/70",
        ].join(" ")}
      >
        <div
          className="grid gap-1"
          style={{ gridTemplateColumns: `repeat(${singleGridColumns ?? 2}, minmax(0, 1fr))` }}
        >
          {renderGridRows(children, singleGridColumns ?? 2, depth + 1)}
        </div>
      </div>
    );
  }

  /**
   * 把一组合法选项按「行」分桶渲染成网格节点。
   *
   * 展开面板是整行宽（grid-column: 1 / -1），如果紧跟被展开的那一格插入，
   * 浏览器只能把它排到下一行，于是同一行里后面的兄弟格被挤到更下面 ——
   * 用户看到的就是「第二排展开后，这一排后面还有第三排」。
   * 所以先把整行的格子全部渲染完，再把这一行里展开的面板接在行尾：
   * 同级分类位置不动，下一级分类在本行下方展开。
   */
  function renderGridRows(options: SmartSelectOption[], columns: number, depth: number): ReactNode[] {
    const nodes: ReactNode[] = [];
    let row: SmartSelectOption[] = [];

    const flushRow = () => {
      if (row.length === 0) return;
      const cells = row;
      row = [];
      const insidePanel = depth > 0;
      for (const option of cells) {
        nodes.push(option.isGroup
          ? renderSingleGroupOption(option, insidePanel)
          : renderSingleLeafOption(option, insidePanel));
      }
      for (const option of cells) {
        if (!option.isGroup) continue;
        const panel = renderGroupedChildrenPanel(option, depth);
        if (panel) nodes.push(panel);
      }
    };

    for (const option of options) {
      if (option.isHeader) {
        // 类型分组头只在顶层出现；面板内的子项没有分组头。
        if (depth > 0) continue;
        flushRow();
        nodes.push(renderGroupedHeaderRow(option));
        continue;
      }
      row.push(option);
      if (row.length >= columns) flushRow();
    }
    flushRow();
    return nodes;
  }

  function renderGroupedSingleOptions() {
    return renderGridRows(
      visible.filter((option) => !hasGroupedPanelAncestor(option)),
      singleGridColumns ?? 1,
      0,
    );
  }

  // 底部相关动作：和「选中某项」区分开（分隔线 + 一行小字），先关下拉再执行。
  const footerActionNode = footerAction ? (
    <div className="shrink-0 border-t border-slate-200/70 p-1">
      <button
        type="button"
        title={footerAction.title || footerAction.hint || footerAction.label}
        aria-label={footerAction.label}
        disabled={footerAction.disabled}
        onClick={() => {
          closeDropdown();
          footerAction.onClick();
        }}
        className={`flex w-full min-w-0 items-start gap-1.5 rounded-[6px] px-2 py-1.5 text-left transition-colors disabled:cursor-not-allowed disabled:text-slate-300 ${
          footerAction.tone === "accent"
            ? "text-blue-700 hover:bg-blue-50"
            : "text-slate-600 hover:bg-slate-50"
        }`}
      >
        {footerAction.icon ? <span className="mt-px shrink-0">{footerAction.icon}</span> : null}
        <span className="min-w-0 flex-1">
          <span className="block truncate text-xs font-medium">{footerAction.label}</span>
          {footerAction.hint ? (
            <span className="mt-0.5 block whitespace-normal text-[10px] leading-4 text-slate-400">
              {footerAction.hint}
            </span>
          ) : null}
        </span>
      </button>
    </div>
  ) : null;

  const dropdown = (
    <div
      ref={dropdownRef}
      data-smart-select-dropdown="true"
      onKeyDown={handleDropdownKeyDown}
      className={`flex flex-col overflow-hidden ${resizableDropdown ? "resize" : ""} ${compact ? "rounded-[10px]" : "rounded-[12px]"} border border-slate-200/80 bg-surface-white shadow-[0_18px_40px_rgba(15,23,42,0.12)]`}
      style={{
        position: "fixed",
        top: dropdownPos.bottom === null ? dropdownPos.top : undefined,
        bottom: dropdownPos.bottom ?? undefined,
        left: dropdownPos.left,
        width: dropdownPos.width,
        minWidth: resizableDropdown ? dropdownPos.minWidth : dropdownPos.width,
        minHeight: resizableDropdown ? Math.min(180, dropdownPos.maxHeight || 180) : undefined,
        maxWidth: "calc(100vw - 16px)",
        maxHeight: dropdownPos.maxHeight || "calc(100vh - 16px)",
        zIndex: 30000,
      }}
    >
      {mode === "single" ? (
        <>
          {(searchable || isSingleCreateButton || cycleAction || headerExtra) ? (
            <div className={`flex min-w-0 items-center gap-1 border-b border-slate-200/70 px-2 ${compact ? "py-1" : "pt-2 pb-1"}`}>
              {searchable ? (
                <input
                  data-search
                  value={search}
                  onChange={(event) => {
                    setSearch(event.target.value);
                    setFocusedIndex(0);
                  }}
                  className="h-7 min-w-0 flex-1 rounded-[8px] border border-slate-300/70 bg-white px-2 text-xs outline-none transition-colors focus:border-blue-400 focus:ring-2 focus:ring-blue-100"
                  placeholder={t("smartSelect.search")}
                />
              ) : (
                <div className="min-w-0 flex-1" />
              )}
              <div className="flex shrink-0 items-center gap-1">
                {isSingleCreateButton ? (
                  <button
                    type="button"
                    data-smart-select-create-button="true"
                    onClick={() => {
                      closeDropdown();
                      isSingleCreateButton.onClick();
                    }}
                    title={isSingleCreateButton.label ?? t("smartSelect.add")}
                    aria-label={isSingleCreateButton.label ?? t("smartSelect.add")}
                    className="secondary-button !px-0 h-7 w-7 shrink-0 text-blue-600 hover:bg-blue-50"
                  >
                    <Plus className="h-[18px] w-[18px]" />
                  </button>
                ) : null}
                {renderCycleActionButton(cycleAction, t)}
                {headerExtra}
              </div>
            </div>
          ) : null}

          {quickPickGroups.length > 0 && search.trim().length === 0 ? (
            <div data-smart-select-quick-picks="true" className="space-y-1 border-b border-slate-200/70 px-2 py-1.5">
              {quickPickGroups.map((group) => (
                <div key={group.key} data-quick-pick-group={group.key} className="flex min-w-0 items-start gap-1.5">
                  <span className="min-w-[3.25rem] shrink-0 whitespace-nowrap pt-0.5 text-[10px] leading-4 text-slate-400" title={group.label}>
                    {group.label}
                  </span>
                  <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1">
                    {group.options.map((option) => {
                      const chipLabel = stripIndent(option.listLabel || option.label);
                      const active = option.id === value;
                      return (
                        <button
                          key={option.id}
                          type="button"
                          tabIndex={-1}
                          title={option.title || chipLabel}
                          onClick={() => selectSingle(option.id)}
                          className={`max-w-[11rem] truncate rounded-[6px] border px-1.5 py-0.5 text-[11px] leading-4 transition-colors ${
                            active
                              ? "border-blue-300 bg-blue-50 font-medium text-blue-700"
                              : "border-slate-200 bg-slate-50 text-slate-600 hover:border-blue-300 hover:bg-blue-50 hover:text-blue-700"
                          }`}
                        >
                          {chipLabel}
                        </button>
                      );
                    })}
                  </div>
                </div>
              ))}
            </div>
          ) : null}

          <div
            ref={listRef}
            id={listId}
            role="listbox"
            className={`min-h-0 flex-1 overflow-y-auto ${singleGridColumns ? "grid content-start gap-x-1 gap-y-0.5 p-1" : ""}`}
            style={{
              maxHeight: resizableDropdown ? undefined : resolvedDropdownMaxHeight,
              ...(singleGridColumns ? { gridTemplateColumns: `repeat(${singleGridColumns}, minmax(0, 1fr))` } : {}),
            }}
          >
            {groupedSingleHierarchy ? renderGroupedSingleOptions() : visible.map((option, index) => {
              if (option.isHeader) {
                const collapsed = activeCollapsedGroups.has(option.id);
                return (
                  <div
                    key={option.id}
                    style={fullGridRowStyle}
                    className={`flex ${micro ? "h-[var(--field-h-mini)] px-1.5" : dense ? "h-[var(--field-h-micro)] px-2" : compact ? "h-[var(--field-h-dense)] px-2" : "h-[var(--field-h-compact)] px-3"} w-full items-center justify-between text-xs font-medium transition-colors ${
                      index === focusedIndex ? "bg-blue-50 text-blue-700" : "hover:bg-slate-50"
                    }`}
                    onMouseEnter={() => setFocusedIndex(index)}
                  >
                    <button
                      type="button"
                      onClick={() => hierarchy && collapsibleGroups && toggleGroup(option.id)}
                      className="flex min-w-0 flex-1 items-center gap-1.5 py-1 pl-0.5 text-left text-slate-600"
                    >
                      <span className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded">
                        {hierarchy && collapsibleGroups ? (
                          collapsed
                            ? <ChevronRight className="h-4 w-4 shrink-0 text-slate-400" />
                            : <ChevronDown className="h-4 w-4 shrink-0 text-slate-400" />
                        ) : null}
                      </span>
                      <span className="truncate">{option.label}</span>
                    </button>
                    {!search.trim() && hierarchy && showGroupCounts ? (
                      <span className="shrink-0 rounded px-1.5 py-0.5 text-[10px] text-slate-400">
                        {groupChildCounts.get(option.id) ?? 0}
                      </span>
                    ) : null}
                  </div>
                );
              }
              if (option.isGroup) {
                return renderSingleGroupOption(option);
              }

              const selected = option.id === value;
              const optionLabel = singleGridColumns ? stripIndent(option.label) : option.label;
              return (
                <button
                  key={option.id}
                  id={`${listId}-${index}`}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  {...(isAccountOption(option) ? accountHintProps(option.title || optionLabel) : { title: option.title || optionLabel })}
                  onClick={() => selectSingle(option.id)}
                  onMouseEnter={() => setFocusedIndex(index)}
                  className={singleGridColumns
                    ? `flex ${gridCellClass} min-w-0 items-center justify-center rounded-md px-2 text-center transition-colors ${
                        index === focusedIndex ? "bg-blue-50" : "hover:bg-slate-50"
                      } ${selected ? "bg-blue-50 font-medium text-blue-700" : "text-slate-700"}`
                    : `flex ${micro ? "h-[var(--field-h-tight)] px-1.5 text-[11px]" : dense ? "h-[var(--field-h-dense)] px-2 text-xs" : compact ? "h-[var(--field-h-compact)] px-2 text-xs" : "h-[var(--field-h)] px-3 text-sm"} w-full items-center gap-1.5 text-left transition-colors ${
                        index === focusedIndex ? "bg-blue-50" : ""
                      } ${selected ? "font-medium text-blue-700" : "text-slate-700"}`}
                >
                  {renderOptionText(option, optionLabel, true)}
                </button>
              );
            })}
            {/* 没有可选项但底部有动作行时不再写「暂无选项」：空列表本身就是空状态，
                与其说没有选项，不如让底部那个动作成为唯一焦点（搜索中仍提示无匹配）。 */}
            {visible.length === 0 && (search.trim().length > 0 || !footerAction) ? (
              <div
                style={fullGridRowStyle}
                className="px-3 py-4 text-center text-xs text-slate-400"
              >
                {search ? t("smartSelect.noMatch", { search }) : t("smartSelect.noOptions")}
              </div>
            ) : null}
          </div>
          {footerActionNode}
        </>
      ) : (
        <>
          {(searchable || cycleAction || headerExtra) ? (
            <div className={`flex min-w-0 items-center gap-1 border-b border-slate-200/70 px-2 ${compact ? "py-1" : "pt-2 pb-1"}`}>
              {searchable ? (
                <input
                  data-search
                  value={search}
                  onChange={(event) => {
                    setSearch(event.target.value);
                    setFocusedIndex(0);
                  }}
                  className="h-7 min-w-0 flex-1 rounded-[8px] border border-slate-300/70 bg-white px-2 text-xs outline-none transition-colors focus:border-blue-400 focus:ring-2 focus:ring-blue-100"
                  placeholder={t("smartSelect.search")}
                />
              ) : (
                <div className="min-w-0 flex-1" />
              )}
              <div className="flex shrink-0 items-center gap-1">
                {renderCycleActionButton(cycleAction, t)}
                {headerExtra}
              </div>
            </div>
          ) : null}

          {isMultiInlineCreate ? (
            !showNew ? (
              <button
                type="button"
                data-smart-select-create-button="inline"
                onClick={() => setShowNew(true)}
                title={isMultiInlineCreate.buttonLabel ?? t("smartSelect.add")}
                aria-label={isMultiInlineCreate.buttonLabel ?? t("smartSelect.add")}
                className="flex h-9 w-full items-center justify-between border-b border-slate-200/70 bg-slate-50/90 px-3 text-sm transition-colors hover:bg-blue-50/70"
              >
                <span className="text-slate-500">{placeholder || t("txForm.selectTags")}</span>
                <span className="flex h-8 w-8 items-center justify-center rounded-lg border border-blue-200 bg-blue-50/80 text-blue-700">
                  <Plus className="h-[18px] w-[18px]" />
                </span>
              </button>
            ) : (
              <div className="space-y-2 border-b border-slate-200/70 bg-blue-50/60 px-3 py-2">
                <div className="flex gap-2">
                  <input
                    ref={inlineCreateInputRef}
                    value={newName}
                    onChange={(event) => setNewName(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") {
                        event.stopPropagation();
                        void createInlineOption();
                      }
                      if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
                        event.stopPropagation();
                      }
                    }}
                    className="h-8 flex-1 rounded-[8px] border border-slate-300/70 bg-white px-2 text-sm outline-none transition-colors focus:border-blue-400 focus:ring-2 focus:ring-blue-100"
                    placeholder={t("smartSelect.tagName")}
                  />
                  <button
                    type="button"
                    onClick={() => void createInlineOption()}
                    disabled={!newName.trim() || creating}
                    className="primary-button h-8 px-3 text-sm disabled:opacity-50"
                  >
                    {creating ? "..." : t("smartSelect.create")}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setShowNew(false);
                      setNewName("");
                    }}
                    className="secondary-button inline-flex h-8 w-8 shrink-0 items-center justify-center px-0 text-slate-400"
                    title={t("common.close")}
                    aria-label={t("common.close")}
                  >
                    <X className="h-4 w-4 shrink-0" />
                  </button>
                </div>
                <div className="flex gap-1.5">
                  {PRESET_COLORS.map((color) => (
                    <button
                      key={color}
                      type="button"
                      onClick={() => setNewColor(color)}
                      className={`h-5 w-5 rounded-full border-2 transition-colors ${
                        newColor === color ? "scale-110 border-foreground" : "border-transparent"
                      }`}
                      style={{ backgroundColor: color }}
                    />
                  ))}
                </div>
              </div>
            )
          ) : null}

          <div
            ref={listRef}
            id={listId}
            role="listbox"
            className="min-h-0 flex-1 overflow-y-auto"
            style={{ maxHeight: resizableDropdown ? undefined : 240 }}
          >
            {visible.map((option, index) => {
              const checked = (multiDraft ?? (value as string[])).includes(option.id);
              const color = option.color || PRESET_COLORS[0];
              return (
                <div
                  key={option.id}
                  id={`${listId}-${index}`}
                  role="option"
                  aria-selected={checked}
                  {...(isAccountOption(option) ? accountHintProps(option.title) : { title: option.title })}
                  onMouseEnter={() => setFocusedIndex(index)}
                  className={`flex ${micro ? "h-[var(--field-h-tight)] px-1.5 text-[11px]" : dense ? "h-[var(--field-h-dense)] px-2 text-xs" : compact ? "h-[var(--field-h-compact)] px-2 text-xs" : "h-[var(--field-h)] px-3 text-sm"} w-full items-center gap-2 text-left transition-colors cursor-pointer ${
                    index === focusedIndex ? "bg-blue-50" : ""
                  } ${checked ? "font-medium" : ""}`}
                  onClick={() => selectMultiOnly(option.id)}
                >
                  <span
                    role="checkbox"
                    aria-checked={checked}
                    tabIndex={-1}
                    className={`flex h-4 w-4 shrink-0 items-center justify-center rounded border ${
                      checked ? "border-blue-600 bg-blue-600 text-white" : "border-slate-300 bg-surface-white"
                    }`}
                    onClick={(event) => {
                      event.stopPropagation();
                      toggleMulti(option.id);
                    }}
                  >
                    {checked ? <Check className="h-3 w-3" /> : null}
                  </span>
                  <span className="h-2.5 w-2.5 shrink-0 rounded-full" style={{ backgroundColor: color }} />
                  {isAccountOption(option) ? renderOptionText(option, option.label, true) : <>
                    <span className="truncate text-slate-700">{renderHighlightedLabel(option.label, search)}</span>
                    {rowSubLabel(option) && <span className="ml-auto max-w-[48%] shrink-0 truncate text-[10px] text-slate-400">{option.subLabel}</span>}
                  </>}
                </div>
              );
            })}
            {visible.length === 0 && !showNew ? (
              <div className="px-3 py-4 text-center text-xs text-slate-400">{t("smartSelect.noOptions")}</div>
            ) : null}
          </div>
          {multiDraft !== null ? (
            <div className="border-t border-slate-200/70 bg-slate-50/90 px-3 py-2">
              <button
                type="button"
                onClick={commitMultiAndClose}
                className="primary-button h-8 w-full text-sm"
              >
                {t("table.confirm")}
              </button>
            </div>
          ) : null}
          {footerActionNode}
        </>
      )}
    </div>
  );

  return (
    <>
      <div
        ref={triggerRef}
        data-smart-select-trigger="true"
        {...(isAccountOption(selectedOption) ? accountHintProps(selectedTitle) : {})}
        role="button"
        tabIndex={0}
        onClick={() => (open ? commitMultiAndClose() : openDropdown())}
        onKeyDown={handleTriggerKeyDown}
        aria-expanded={open}
        aria-haspopup="listbox"
        aria-activedescendant={open && focusedIndex >= 0 ? `${listId}-${focusedIndex}` : undefined}
        className={`flex ${micro ? "h-[var(--field-h-micro)] rounded-[7px] px-1.5 text-[11px]" : dense ? "h-[var(--field-h-dense)] rounded-[8px] px-2 text-xs" : compact ? "h-[var(--field-h-compact)] rounded-[8px] px-2 text-xs" : "h-[var(--field-h)] smart-select-trigger rounded-[10px] px-3 text-sm"} w-full items-center justify-between border border-slate-300/70 bg-surface-white outline-none transition-colors hover:border-slate-400/60 focus-visible:border-blue-400 focus-visible:ring-2 focus-visible:ring-blue-100`}
      >
        {mode === "single" ? (
          selectedOption && isAccountOption(selectedOption) ? (
            <AccountDisplay mode="dropdown" display={selectedOption} className="text-slate-800">{selectedLabel}</AccountDisplay>
          ) : <span className={`${selectedLabel ? "text-slate-800" : "text-slate-400"} flex min-w-0 flex-1 items-center`} title={selectedTitle}>
            <span className="min-w-0 truncate">{selectedLabel || placeholder || t("txForm.selectPlaceholder")}</span>
            {selectedOption?.subLabel && rowSubLabel({ ...selectedOption, label: selectedLabel }) ? (
              <span className="ml-auto max-w-[48%] shrink-0 truncate pl-1 text-[10px] text-slate-400">{selectedOption.subLabel}</span>
            ) : null}
          </span>
        ) : (
          <MultiTriggerDisplay
            value={value as string[]}
            options={effectiveOptions}
            placeholder={placeholder}
            removableChips={removableChips}
            onRemove={removeMultiChip}
          />
        )}
        {mode === "single" && value && clearable ? (
          <span className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              onClick={(event) => {
                event.stopPropagation();
                (onChange as (id: string) => void)("");
              }}
              className="text-slate-300 transition-colors hover:text-slate-500"
              tabIndex={-1}
            >
              <X className="h-3.5 w-3.5 shrink-0" />
            </button>
            <ChevronDown className="h-3.5 w-3.5 shrink-0 text-slate-400" />
          </span>
        ) : (
          <ChevronDown className="h-3.5 w-3.5 shrink-0 text-slate-400" />
        )}
      </div>
      {open ? createPortal(dropdown, document.body) : null}
    </>
  );
}

function MultiTriggerDisplay({
  value,
  options,
  placeholder,
  removableChips,
  onRemove,
}: {
  value: string[];
  options: SmartSelectOption[];
  placeholder?: string;
  removableChips?: boolean;
  onRemove?: (id: string) => void;
}) {
  const { t } = useI18n();
  const selectedIds = new Set(value);
  const selected = options.filter((option) => selectedIds.has(option.id));

  if (selected.length === 0) {
    return <span className="text-slate-400">{placeholder || t("txForm.selectPlaceholder")}</span>;
  }

  return (
    <span className="flex min-w-0 items-center gap-1.5 overflow-hidden">
      {selected.slice(0, 3).map((option) => (
        <span
          key={option.id}
          {...(isAccountOption(option) ? accountHintProps(option.title) : { title: option.title })}
          className="inline-flex min-w-0 max-w-[120px] items-center gap-1 rounded-full border px-2 py-0.5 text-xs"
          style={{
            backgroundColor: `${option.color || PRESET_COLORS[0]}18`,
            borderColor: `${option.color || PRESET_COLORS[0]}60`,
            color: option.color || PRESET_COLORS[0],
          }}
        >
          <span
            className="h-2 w-2 shrink-0 rounded-full"
            style={{ backgroundColor: option.color || PRESET_COLORS[0] }}
          />
          <span className="truncate">{option.listLabel || option.label}</span>
          {removableChips && onRemove ? (
            <button
              type="button"
              title={t("settings.tags.delete")}
              aria-label={t("settings.tags.delete")}
              onClick={(event) => {
                event.preventDefault();
                event.stopPropagation();
                onRemove(option.id);
              }}
              className="inline-flex h-3 w-3 shrink-0 items-center justify-center rounded-full hover:bg-black/10"
            >
              <SpriteIcon name="x" className="h-2.5 w-2.5" />
            </button>
          ) : null}
        </span>
      ))}
      {selected.length > 3 ? (
        <span className="shrink-0 text-xs text-slate-500">+{selected.length - 3}</span>
      ) : null}
    </span>
  );
}
