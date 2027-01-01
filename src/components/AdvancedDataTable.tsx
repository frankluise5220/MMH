"use client";

import { SpriteIcon } from "./IconSprite";
import {
  isValidElement,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type DragEvent as ReactDragEvent,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type UIEvent as ReactUIEvent,
} from "react";
import { ArrowRightLeft, SlidersHorizontal, Trash2, X } from "lucide-react";
import { DateRangeColumnFilter, NumberRangeColumnFilter, TableColumnFilter, TextColumnFilter } from "./TableColumnFilter";
import { DateRangeSliderFilter } from "./DateRangeSliderFilter";
import { TABLE_HEADER_HINT_DELAY_MS, TABLE_HINT_MAX_SHOWS, hideHints, useHint, useHintTrigger, type HintItem } from "./HintLayer";
import { useVirtualizer } from "@tanstack/react-virtual";
import { useI18n } from "@/lib/i18n";
import {
  APP_PREFS_EVENT,
  APP_PREFS_SETTLED_EVENT,
  areRemotePreferencesSettled,
  DEFAULT_ROW_HEIGHT_MODE,
  getRowHeightModePreference,
  hasStoredRowHeightModePreference,
  ROW_HEIGHT_PRESETS,
  type RowHeightMode,
} from "@/lib/client/appPreferences";

/**
 * 「页数自适应」的测量必须在**浏览器绘制之前**完成，否则用户会先看到一帧
 * 按旧页大小渲染的表格，再跳到正确行数 —— 表现就是「自适应判断得太靠后 /
 * 打开账户先多出半屏，等一下才收缩」。客户端用 useLayoutEffect（commit 后、
 * paint 前，setState 会同步重渲染，中间态不会被画出来）；服务端渲染阶段没有
 * 布局可测，退回 useEffect 即可。
 */
const usePaintEffect = typeof window === "undefined" ? useEffect : useLayoutEffect;

const HORIZONTAL_SCROLL_TOLERANCE_PX = 4;
const ROW_VIRTUALIZATION_THRESHOLD = 200;
/**
 * 表头「双击」的自判窗口：超过这个间隔的两次点击算两次独立单击。
 *
 * 之所以自己判而不是靠浏览器 `dblclick` / `event.detail`：系统双击阈值（Windows 默认
 * 500ms）比排序延时宽得多，手慢一点的两下点击就不再被合成双击，第二下既没有
 * `detail === 2` 也不会发 `dblclick`——用户的心跳是「我双击开筛选」，实际发生的是
 * 「排序被点了两下」，2026-11-27 报障「筛选变排序」。
 */
const HEADER_DOUBLE_CLICK_WINDOW_MS = 450;
// Do not sort until the double-click recognition window closes. Sorting a large
// unfiltered list after the first click can block the second click and delay the filter.
const HEADER_SORT_CLICK_DELAY_MS = HEADER_DOUBLE_CLICK_WINDOW_MS + 50;
/**
 * 单击排序生效后短暂提示「按住 Shift 点第二个表头可二次排序」。
 * 提示属于动作反馈而不是悬停说明，不需要用户再把鼠标停在表头上等 0.9s。
 */
const SECONDARY_SORT_HINT_KEY = "advanced-table-secondary-sort-hint";
const SECONDARY_SORT_HINT_DURATION_MS = 3200;

/**
 * 表头点击记忆放在**模块级**，不是组件内的 ref。
 *
 * 排序会触发数据重载，父层多半给表格换一个 key 重新挂载，组件内的 ref 到第二下点击时
 * 已经清空——实测间隔 300ms 的双击仍被认成两次单击，用户看到的就是「想双击筛选，
 * 结果排序被点了两下」。按表格（`sortStorageKey`）分开存，超过双击窗口的记录自然失效。
 */
const headerClickMemory = new Map<string, { key: string; at: number }>();
const headerSortUndoMemory = new Map<string, { key: string; snapshot: AdvancedDataTableSortState | null }>();
/**
 * 长按整行进入拖拽的触发时长。400ms：短到不用刻意等，又长于普通点按的间隔，
 * 按住期间只做浅色高亮，不到点不起拖，不会和「滑动列表 / 点开记录」抢手势。
 */
const ROW_LONG_PRESS_DRAG_DELAY_MS = 400;
/** 长按待触发期间允许的抖动；超过即视为滚动或选字，取消本次长按。 */
const ROW_LONG_PRESS_MOVE_TOLERANCE_PX = 10;
/** 拖拽中手指贴近视口上下边缘时自动滚动，避免长列表拖不动。 */
const ROW_DRAG_AUTO_SCROLL_MARGIN_PX = 56;
const ROW_DRAG_AUTO_SCROLL_MAX_STEP = 22;
/**
 * 表头长按拾起一列的触发时长，与行长按拖拽（400ms）取同一档：短到不用刻意等，
 * 又长于普通点按的间隔；按住期间表头只做浅色高亮，不到点不起拖，点表头排序、
 * 拉手柄改列宽的手势都不被抢。松手前移动超过容忍距离则本次长按作废。
 */
const COLUMN_LONG_PRESS_DRAG_DELAY_MS = 400;
// Compact rows stay fixed; the user-facing row-height preference owns normal density.
const COMPACT_ROW_HEIGHT = 30;
const COMPACT_ROW_CONTENT_HEIGHT = 20;
const ROW_BORDER_HEIGHT = 1;
/**
 * 表头与页签条共用的纸面底色（米色 `#fbfaf7`）。持仓卡片的页签条（`.paper-card-header`）、
 * 文件卡片式页签（`FolderTabs` 的活动项）都直接复用这个类 —— 于是「页签 ≡ 表头」永远同色，
 * 不在各页面里各写一份色值，衔接处也不会出现色差。
 */
export const ADVANCED_TABLE_HEAD_SURFACE_CLASS = "bg-[#fbfaf7]";
/**
 * 表体底色（纯白）：表头是一片米色纸面、数据区是白，靠这一档明度差把表头与记录行分开。
 * 内置在组件里，调用方不必再给 `<tbody>` 传底色。
 */
export const ADVANCED_TABLE_BODY_SURFACE_CLASS = "bg-white";
/**
 * 单元格内的就地编辑控件（账单页金额格）打这个属性：焦点进入时不点亮整行、不进键盘活动行。
 *
 * 表格的「键盘活动行」会画一圈蓝色 outline（整行框）。鼠标点行是为了看明细，随后点金额
 * 就地编辑时焦点落进输入框，若照常落活动行就会一直框着这一行（2026-11-28 用户：
 * 「点中金额进入编辑状态时取消单行选择状态，不要整条记录的蓝色框选」）。
 */
const ROW_HIGHLIGHT_SKIP_ATTR = "data-advanced-table-skip-row-highlight";
const ROW_ACTIONS_COMPACT_CLASS = " [&_button]:min-h-0 [&_button]:max-h-5";
/**
 * 控制列（勾选框 + 反选按钮）的固定宽度。
 * 表头：勾选框 14 + 间距 4 + 反选按钮 20 = 38，加 `px-1`（8）刚好 46 ≤ 48；
 * 表体：勾选框 14 + `px-2`（16）= 30，多出来的余量给行内其它微元素。
 * 有行拖拽手柄时再加一个手柄位（手柄 16 + 间距 4）。
 */
const SELECT_CONTROL_WIDTH = 48;
const SELECT_CONTROL_WIDTH_WITH_DRAG = 56;
const ROW_DRAG_CONTROL_WIDTH = 30;
/**
 * 兜底上限：只约束**没走比例等式**的按钮（如设置页的 SettingsActionButton 自带
 * 移动端 40px 触达尺寸），别让它们撑破行高。按比例算出来的按钮永远小于这些上限。
 */
const ROW_ACTIONS_MAX_HEIGHT_CLASS: Record<RowHeightMode, string> = {
  41: " [&_button]:max-h-7",
  39: " [&_button]:max-h-[27px]",
  37: " [&_button]:max-h-[26px]",
  35: " [&_button]:max-h-[26px]",
  33: " [&_button]:max-h-6",
  31: " [&_button]:max-h-[22px]",
};
/**
 * 行操作按钮的**比例等式**（与页签那套一致：只有行内容高一个自由变量）。
 *
 *   按钮边长 = 行内容高 × 0.85
 *   图标边长 = 按钮边长 × 0.6（≈ 行内容高 × 0.51）
 *
 * 行内容高来自用户的「表格行高」偏好（41/39/37/35/33/31 → 28/27/26/26/24/22，
 * 紧凑行固定 20），所以行距放大按钮同比放大、行距收窄同比收窄，永远是正方形，
 * 不会出现「有的 24 有的 20」那种长短不一。
 *
 * 具体 px 由组件按当前行高算出来，以 CSS 变量 `--mmh-row-action-btn / -icon`
 * 挂在**整张表的根节点**上（不只是操作列），好让画在普通列里的行内按钮也一样，
 * 按钮通过 `ROW_ACTION_BUTTON_BOX_CLASS` 消费。需要更大尺寸的局部（如手机卡片
 * 的 32px 操作栏）只重写这两个变量，不给按钮本身写尺寸。
 * 刻意**不在容器上**用 `[&_button]:h-* w-*` 硬压：操作列里还可能有带文字的胶囊
 * 按钮（如「份额核对」是 `px-2 text-xs`），压成正方形会把文字挤没。
 */
const ROW_ACTION_BUTTON_RATIO = 0.85;
const ROW_ACTION_ICON_RATIO = 0.6;
/**
 * 行操作按钮的统一外盒：正方形、尺寸取上面的比例变量（不在表格里时回落到 20px），
 * 图标由 `[&>svg]` 一起缩放。`shrink-0` 是硬约束：操作列再窄也不许把按钮压小，
 * 宁可让按钮占掉单元格内边距。
 */
export const ROW_ACTION_BUTTON_BOX_CLASS =
  "flex h-[var(--mmh-row-action-btn,20px)] w-[var(--mmh-row-action-btn,20px)] shrink-0 items-center justify-center rounded border transition-colors [&>svg]:h-[var(--mmh-row-action-icon,12px)] [&>svg]:w-[var(--mmh-row-action-icon,12px)]";

const HEADER_PADDING_CLASS: Record<RowHeightMode, string> = {
  41: "px-3 py-1.5",
  39: "px-3 py-[5px]",
  37: "px-3 py-[5px]",
  35: "px-3 py-1",
  33: "px-2.5 py-[3px]",
  31: "px-2.5 py-[3px]",
};
// Body text size tracks row-height mode: 41px rows are 14px, 39/37px rows are 13px, and compact rows are 12px.
// Column render callbacks should inherit this instead of hardcoding text-xs.
// Small secondary labels and button text keep their own explicit sizing.
const BODY_TEXT_CLASS: Record<RowHeightMode, string> = {
  41: "text-sm",
  // Arbitrary font-size classes need an explicit line-height to keep rows stable.
  39: "text-[13px]/[18px]",
  37: "text-[13px]/[18px]",
  35: "text-xs",
  33: "text-xs",
  31: "text-xs",
};

function isInteractiveRowTarget(target: EventTarget | null) {
  return target instanceof Element && !!target.closest(
    "button, input, select, textarea, a, [role='button'], [data-row-double-click-ignore]",
  );
}

export type AdvancedDataTableColumn<T> = {
  key: string;
  label: ReactNode;
  width: number;
  minWidth?: number;
  /** Lowest width a user may choose by dragging. Defaults to 52px. */
  resizeMinWidth?: number;
  align?: "left" | "center" | "right";
  hideable?: boolean;
  defaultHidden?: boolean;
  /**
   * 临时列：默认隐藏，勾选只在当前表格实例内生效 —— 不写 localStorage，
   * 切换账户 / 数据集（storageKey 或 resetKey 变化）后自动恢复隐藏。
   */
  transient?: boolean;
  className?: string;
  headerClassName?: string;
  /**
   * 「表头设置」列表里该列条目的附加 class，只影响设置列表项（例如给它加一层底色），
   * 不影响表格单元格与表头。
   */
  menuClassName?: string;
  filterText?: (row: T) => string | null | undefined;
  /** 枚举列一行对应多个独立筛选值时使用（例如交易标签）。 */
  filterValues?: (row: T) => string[];
  /**
   * 自定义「这一行是否命中该列筛选值」。缺省按 `filterText` 与勾选值严格相等。
   *
   * 列显示的只是值的一个面（例如「关联账户」列只显示账户列的另一侧），而服务端同一
   * 条件的口径可能更宽（两侧任一命中）。本地筛选要和分页模式的结果一致时必须走这里，
   * 不能靠改 `filterText` —— 那会把单元格显示的值也一起改掉。
   */
  filterMatch?: (row: T, values: string[]) => boolean;
  sortValue?: (row: T) => string | number | null | undefined;
  /**
   * 双重排序时使用的「粗粒度」排序值。仅当该列参与双重排序（主键或次键）时生效，
   * 用来替代 sortValue 做这一级的比较。典型用途：日期列单列排序要精确到日内时间，
   * 但双重排序时只按「日期（YYYY-MM-DD）」比较，好让次级列决定同一天内的先后。
   * 未提供的列回退到 sortValue。
   */
  sortValueCoarse?: (row: T) => string | number | null | undefined;
  filterKind?: "multi" | "dateRange" | "numberRange" | "text";
  filterNumber?: (row: T) => number | null | undefined;
  /**
   * 批量编辑公式的引用取数口径（可选，缺省用 filterNumber）。
   * 用于「空值按 0 参与计算」这类与筛选口径不同的列。
   */
  referenceNumber?: (row: T) => number | null | undefined;
  filterTitle?: (row: T) => string;
  filterSearchText?: (row: T) => string;
  /**
   * 钉在水平滚动容器的一侧：横向滚动时该列保持可见。
   * 列宽仍计入表格总宽，滚动范围与滚动条不受影响；表头因为渲染在滚动容器外、
   * 靠 transform 跟随，需要 `syncHeaderToScrollLeft` 反向补偿（见 `data-advanced-table-sticky-header`）。
   */
  sticky?: "right";
  /** Render simple cell content as a single truncated line. */
  truncate?: boolean;
  /** Full text shown when the pointer rests over a clipped cell. */
  cellTitle?: (row: T) => string | null | undefined;
  render: (row: T, index: number) => ReactNode;
};

type AdvancedDataTableBatchAction = {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  icon?: ReactNode;
  title?: string;
  ariaLabel?: string;
  tone?: "default" | "primary" | "danger";
};

export type AdvancedDataTableSummaryRow = {
  cells: Readonly<Record<string, ReactNode | undefined>>;
  selectCell?: ReactNode;
  rowClassName?: string;
  cellClassName?: string;
};

export type AdvancedDataTableDropPosition = "before" | "after";
/** 单个排序级别：列 key + 升/降。主键保留在 sortState 顶层，兼容既有 sortRows 调用方。 */
export type AdvancedDataTableSortLevel = { key: string; direction: "asc" | "desc" };
/**
 * 双重排序状态：主键在顶层，Shift+点击追加的次级键在 `secondary`。
 * 只有主键时行为与旧的单列排序完全一致；带次级键时按「主键 → 次键」依次比较。
 */
export type AdvancedDataTableSortState = AdvancedDataTableSortLevel & {
  secondary?: AdvancedDataTableSortLevel;
};
/** 交易记录表的默认口径：按日期倒序，但不进入手工排序态（表头不标蓝、不出位次徽标）。 */
export const TRANSACTION_DATE_DESC_SORT: AdvancedDataTableSortState = { key: "date", direction: "desc" };
/** 同上，交易日期列 key 为 tradeDate 的表（股票 / 场外基金等）。 */
export const TRANSACTION_TRADE_DATE_DESC_SORT: AdvancedDataTableSortState = { key: "tradeDate", direction: "desc" };
type AdvancedDataTableRowDropTarget<T> = {
  row: T;
  index: number;
};

type AdvancedDataTablePagination = {
  page: number;
  pageSize: number;
  all?: boolean;
  onPageChange: (page: number) => void;
  onRowCountChange?: (count: number) => void;
};

type RowItem<T> = {
  row: T;
  index: number;
  key: string;
};

type ResizeGuide = {
  x: number;
  top: number;
  height: number;
};

type ColumnMenuAnchor = {
  top: number;
  right: number;
};

type ColumnMenuTriggerDetail = {
  anchorRect?: {
    left?: number;
    right?: number;
    bottom?: number;
  };
};

type ResizeSession = {
  key: string;
  width: number;
  baseWidths: Record<string, number>;
};

/** 已按下、尚未达到长按时长的行（到点后转成拖拽）。 */
type PendingRowLongPress = {
  key: string;
  pointerId: number;
  startX: number;
  startY: number;
  timer: number | null;
};

/** 长按已触发、手指/鼠标仍按住的拖拽会话。 */
type PointerDragSession = {
  key: string;
  pointerId: number;
  lastX: number;
  lastY: number;
};

/** 表头长按待触发：按住不动，满 `COLUMN_LONG_PRESS_DRAG_DELAY_MS` 才拾起该列。 */
type PendingColumnLongPress = {
  key: string;
  pointerId: number;
  startX: number;
  startY: number;
  timer: number | null;
};

/**
 * 长按拿起后跟随指针的「悬浮卡片」（行 / 列共用），是源节点的 DOM 克隆，
 * 不参与命中测试：落点判定仍然落在下面真实的表格行 / 表头单元格上。
 */
type DragGhost = {
  wrapper: HTMLDivElement;
  grabOffsetX: number;
  grabOffsetY: number;
};

/** 长按拿起后跟随指针的「悬浮整行」，是原行的 DOM 克隆，不参与命中测试。 */
type RowDragGhost = DragGhost;

/** 长按拿起后跟随指针的「悬浮表头列」，是原表头单元格的 DOM 克隆。 */
type ColumnDragGhost = DragGhost;

function reorderRowItems<T>(items: RowItem<T>[], sourceKey: string, targetKey: string, position: AdvancedDataTableDropPosition) {
  const sourceIndex = items.findIndex((item) => item.key === sourceKey);
  const targetIndex = items.findIndex((item) => item.key === targetKey);
  if (sourceIndex < 0 || targetIndex < 0 || sourceIndex === targetIndex) return items;
  const next = [...items];
  const [moving] = next.splice(sourceIndex, 1);
  const targetIndexAfterRemoval = next.findIndex((item) => item.key === targetKey);
  if (targetIndexAfterRemoval < 0) return items;
  next.splice(position === "after" ? targetIndexAfterRemoval + 1 : targetIndexAfterRemoval, 0, moving);
  return next.every((item, index) => item.key === items[index]?.key) ? items : next;
}

function getDropPositionFromClientY(rowElement: HTMLElement, clientY: number): AdvancedDataTableDropPosition {
  const rect = rowElement.getBoundingClientRect();
  return clientY < rect.top + rect.height / 2 ? "before" : "after";
}

/** 指针贴近表体上下边缘时返回本帧应滚动的像素（带方向），否则 0。 */
function getRowDragAutoScrollDelta(viewport: HTMLElement, clientY: number) {
  const rect = viewport.getBoundingClientRect();
  const stepFor = (distance: number) => Math.max(
    4,
    Math.min(ROW_DRAG_AUTO_SCROLL_MAX_STEP, Math.ceil(ROW_DRAG_AUTO_SCROLL_MAX_STEP * Math.min(1, distance / ROW_DRAG_AUTO_SCROLL_MARGIN_PX))),
  );
  const topEdge = rect.top + ROW_DRAG_AUTO_SCROLL_MARGIN_PX;
  const bottomEdge = rect.bottom - ROW_DRAG_AUTO_SCROLL_MARGIN_PX;
  if (clientY < topEdge) return -stepFor(topEdge - clientY);
  if (clientY > bottomEdge) return stepFor(clientY - bottomEdge);
  return 0;
}

/**
 * 长按拿起：把整行拷贝成一张跟随指针的「悬浮卡片」贴在 `body` 上。
 * 用 DOM 克隆而不是 React 再渲染一遍，是因为悬浮行必须与原行逐像素一致（列宽、选中态、行高），
 * 而列宽由表格布局实时算出来，React 侧拿不到。`pointer-events: none` 让它不参与命中测试，
 * 落点判定仍然落在下面真实的表格行上。
 */
function createRowDragGhost(
  sourceRow: HTMLElement,
  hintText: string,
  clientX: number,
  clientY: number,
): RowDragGhost {
  const rect = sourceRow.getBoundingClientRect();

  const wrapper = document.createElement("div");
  wrapper.setAttribute("data-row-drag-ghost", "");
  wrapper.style.cssText = [
    "position:fixed",
    "left:0",
    "top:0",
    "z-index:80",
    "pointer-events:none",
    `width:${rect.width}px`,
    "will-change:transform",
    `transform:translate3d(${rect.left}px, ${rect.top}px, 0)`,
  ].join(";");

  const surface = document.createElement("div");
  surface.style.cssText = [
    "position:relative",
    `width:${rect.width}px`,
    "border-radius:10px",
    // 卡片本身不填底色，整块悬浮行只留边框与文字。
    "background:transparent",
    "overflow:visible",
    "transform:scale(1.02)",
    "transform-origin:center center",
    "transition:transform 140ms ease-out",
    // 底色已经几乎全透，卡片的「悬浮感」全靠这圈不透明的蓝色描边和外投影。
    "box-shadow:0 18px 36px -14px rgba(15,23,42,0.4), 0 0 0 1px rgba(37,99,235,0.95), 0 0 0 4px rgba(37,99,235,0.14)",
  ].join(";");

  const table = document.createElement("table");
  // 只有边框和文字，底色几乎全透（背景透明度 90%）：拖起来的这一行必须能透出下面的落点槽位，
  // 否则卡片正好盖住「会插在哪两条之间」。透明度只作用在背景上，文字和边框保持不透明才读得清。
  table.style.cssText = [
    "table-layout:fixed",
    `width:${rect.width}px`,
    "border-collapse:separate",
    "border-spacing:0",
    "background:rgba(255,255,255,0.1)",
    "border-radius:10px",
    "overflow:hidden",
  ].join(";");

  const clone = sourceRow.cloneNode(true) as HTMLElement;
  clone.removeAttribute("data-index");
  clone.removeAttribute("data-advanced-row-key");
  clone.removeAttribute("data-advanced-table-body-row");
  // 选中行的 bg-blue-50/75 之类挂在 class 上，会盖住「只有边框和文字」的设定，用内联样式压掉。
  clone.style.background = "transparent";
  // 克隆不会带走事件监听，但会丢 checkbox 的 checked 状态，按源行抄一遍避免勾选态凭空消失。
  const sourceInputs = sourceRow.querySelectorAll("input");
  clone.querySelectorAll("input").forEach((input, index) => {
    const source = sourceInputs[index];
    if (input instanceof HTMLInputElement && source instanceof HTMLInputElement) input.checked = source.checked;
  });
  // 脱离原表后列宽会按内容重算，必须逐列锁定成源行的实际像素宽度。
  const sourceCells = Array.from(sourceRow.children) as HTMLElement[];
  const cloneCells = Array.from(clone.children) as HTMLElement[];
  cloneCells.forEach((cell, index) => {
    const sourceCell = sourceCells[index];
    if (!sourceCell) return;
    cell.style.width = `${sourceCell.getBoundingClientRect().width}px`;
    cell.style.boxSizing = "border-box";
    // 卡片没有底色，原来的 border-slate-100 网线等于看不见，换成可见的分隔线，让「只有边框和文字」成立。
    cell.style.borderBottom = "1px solid rgba(148,163,184,0.6)";
    if (index < cloneCells.length - 1) cell.style.borderRight = "1px solid rgba(148,163,184,0.45)";
  });
  // CSS 会给裸 <tr> 生成匿名 row-group，但显式补一个 <tbody> 更稳，也便于逐列锁定宽度。
  const tbody = document.createElement("tbody");
  tbody.appendChild(clone);
  table.appendChild(tbody);
  surface.appendChild(table);

  const hint = document.createElement("div");
  hint.textContent = hintText;
  const hintAbove = rect.top > 44;
  hint.style.cssText = [
    "position:absolute",
    "left:50%",
    "transform:translateX(-50%)",
    hintAbove ? "bottom:calc(100% + 8px)" : "top:calc(100% + 8px)",
    "white-space:nowrap",
    "padding:3px 10px",
    "border-radius:9999px",
    "background:#1e293b",
    "color:#ffffff",
    "font-size:12px",
    "line-height:18px",
    "font-weight:500",
    "box-shadow:0 8px 18px -8px rgba(15,23,42,0.65)",
  ].join(";");
  surface.appendChild(hint);
  wrapper.appendChild(surface);
  document.body.appendChild(wrapper);

  return { wrapper, grabOffsetX: clientX - rect.left, grabOffsetY: clientY - rect.top };
}

function moveRowDragGhost(ghost: RowDragGhost | null, clientX: number, clientY: number) {
  if (!ghost) return;
  ghost.wrapper.style.transform = `translate3d(${clientX - ghost.grabOffsetX}px, ${clientY - ghost.grabOffsetY}px, 0)`;
}

function removeRowDragGhost(ghost: RowDragGhost | null) {
  if (!ghost) return;
  const { wrapper } = ghost;
  wrapper.style.transition = "opacity 120ms ease-out";
  wrapper.style.opacity = "0";
  window.setTimeout(() => wrapper.remove(), 160);
}

// 悬浮卡片行 / 列共用一套搬运逻辑。
const moveDragGhost = moveRowDragGhost;
const removeDragGhost = removeRowDragGhost;

/** 按列 key 取表头单元格（key 来自列定义，仍按属性选择器转义，杜绝注入）。 */
/** 按列 key 取本表格表头里的单元格（key 来自列定义，仍按属性选择器转义，杜绝注入）。 */
function headerCellOf(headerRoot: HTMLElement | null, key: string): HTMLElement | null {
  if (!headerRoot) return null;
  return headerRoot.querySelector<HTMLElement>(
    `[data-advanced-table-header-cell="${key.replace(/["\\]/g, "\\$&")}"]`,
  );
}

/**
 * 长按拾起一列时指针应插入的位置：在表头行里找「离指针横向锚点最近」的可拖列，
 * 锚点是该列的左 / 右边界（按指针落在单元格前半还是后半定），返回 before / after。
 * 纵向放宽一整行表头的高度：按住后指针难免上下抖，不至于一抖就丢掉落点。
 * 指针彻底离开表头区域时返回 null（松手即取消，不改变列序）。
 */
function resolveColumnDropTarget(
  headerRoot: HTMLElement | null,
  clientX: number,
  clientY: number,
  excludeKey: string | null,
): { key: string; position: "before" | "after" } | null {
  if (!headerRoot) return null;
  const headerRow = headerRoot.querySelector<HTMLElement>("[data-advanced-table-header-row]");
  if (!headerRow) return null;
  const rowRect = headerRow.getBoundingClientRect();
  const verticalSlack = Math.max(48, rowRect.height);
  if (clientY < rowRect.top - verticalSlack || clientY > rowRect.bottom + verticalSlack) return null;
  let best: { key: string; position: "before" | "after"; distance: number } | null = null;
  for (const cell of Array.from(headerRow.querySelectorAll<HTMLElement>("[data-advanced-table-header-cell]"))) {
    const key = cell.dataset.advancedTableHeaderCell;
    if (!key || key === "__row_actions" || key === excludeKey) continue;
    const rect = cell.getBoundingClientRect();
    const position = clientX < rect.left + rect.width / 2 ? "before" : "after";
    const anchorX = position === "before" ? rect.left : rect.right;
    const distance = Math.abs(clientX - anchorX);
    if (!best || distance < best.distance) best = { key, position, distance };
  }
  return best ? { key: best.key, position: best.position } : null;
}

/**
 * 长按拾起一列：把表头单元格拷贝成一张跟随指针的「悬浮卡片」贴在 `body` 上。
 * 与行拖拽同理用 DOM 克隆：列宽由表格布局实时算出，React 侧拿不到，而克隆能逐像素
 * 保留原表头（文字、排序箭头、筛选图标）。`pointer-events: none` 让它不参与命中测试，
 * 落点判定仍然落在下面真实的表头单元格上。
 */
function createColumnDragGhost(
  sourceCell: HTMLElement,
  hintText: string,
  clientX: number,
  clientY: number,
): ColumnDragGhost {
  const rect = sourceCell.getBoundingClientRect();

  const wrapper = document.createElement("div");
  wrapper.setAttribute("data-column-drag-ghost", "");
  wrapper.style.cssText = [
    "position:fixed",
    "left:0",
    "top:0",
    "z-index:80",
    "pointer-events:none",
    `width:${rect.width}px`,
    "will-change:transform",
    `transform:translate3d(${rect.left}px, ${rect.top}px, 0)`,
  ].join(";");

  const surface = document.createElement("div");
  surface.style.cssText = [
    "position:relative",
    `width:${rect.width}px`,
    "border-radius:10px",
    "background:transparent",
    "overflow:visible",
    "transform:scale(1.04)",
    "transform-origin:center center",
    "transition:transform 140ms ease-out",
    // 卡片的「悬浮感」全靠这圈不透明的蓝色描边和外投影。
    "box-shadow:0 18px 36px -14px rgba(15,23,42,0.4), 0 0 0 1px rgba(37,99,235,0.95), 0 0 0 4px rgba(37,99,235,0.14)",
  ].join(";");

  const table = document.createElement("table");
  table.style.cssText = [
    "table-layout:fixed",
    `width:${rect.width}px`,
    "border-collapse:separate",
    "border-spacing:0",
    // 底色几乎全透（只留一点表头米色纸面的色调）：拖起来的这一列必须能透出下面
    // 表头上的蓝色插入竖线，否则正好盖住「会插在哪两条之间」。
    "background:rgba(251,250,247,0.12)",
    "border-radius:10px",
    "overflow:hidden",
  ].join(";");

  const clone = sourceCell.cloneNode(true) as HTMLElement;
  // 脱离原表后列宽会按内容重算，逐列锁定成源单元格的实际像素宽高。
  clone.style.width = `${rect.width}px`;
  clone.style.height = `${rect.height}px`;
  clone.style.boxSizing = "border-box";
  // 个别列可能自带底色（headerClassName），会盖住「近透明」的设定，用内联样式压掉。
  clone.style.background = "transparent";
  clone.removeAttribute("data-advanced-table-header-cell");
  // 调整列宽的手柄在悬浮卡片里没有意义，去掉，免得出现一个悬空的小热区。
  clone.querySelectorAll("[data-advanced-table-resize-handle]").forEach((node) => node.remove());
  // CSS 会给裸 <tr> 生成匿名 row-group，显式补一个 <tbody> 更稳。
  const tbody = document.createElement("tbody");
  const row = document.createElement("tr");
  row.appendChild(clone);
  tbody.appendChild(row);
  table.appendChild(tbody);
  surface.appendChild(table);

  const hint = document.createElement("div");
  hint.textContent = hintText;
  const hintAbove = rect.top > 44;
  hint.style.cssText = [
    "position:absolute",
    "left:50%",
    "transform:translateX(-50%)",
    hintAbove ? "bottom:calc(100% + 8px)" : "top:calc(100% + 8px)",
    "white-space:nowrap",
    "padding:3px 10px",
    "border-radius:9999px",
    "background:#1e293b",
    "color:#ffffff",
    "font-size:12px",
    "line-height:18px",
    "font-weight:500",
    "box-shadow:0 8px 18px -8px rgba(15,23,42,0.65)",
  ].join(";");
  surface.appendChild(hint);
  wrapper.appendChild(surface);
  document.body.appendChild(wrapper);

  return { wrapper, grabOffsetX: clientX - rect.left, grabOffsetY: clientY - rect.top };
}

/** 指针贴近表体左右边缘时返回本帧应横向滚动的像素（带方向），否则 0。 */
function getColumnDragAutoScrollDelta(viewport: HTMLElement, clientX: number) {
  if (viewport.scrollWidth <= viewport.clientWidth) return 0;
  const rect = viewport.getBoundingClientRect();
  const stepFor = (distance: number) => Math.max(
    4,
    Math.min(ROW_DRAG_AUTO_SCROLL_MAX_STEP, Math.ceil(ROW_DRAG_AUTO_SCROLL_MAX_STEP * Math.min(1, distance / ROW_DRAG_AUTO_SCROLL_MARGIN_PX))),
  );
  const leftEdge = rect.left + ROW_DRAG_AUTO_SCROLL_MARGIN_PX;
  const rightEdge = rect.right - ROW_DRAG_AUTO_SCROLL_MARGIN_PX;
  if (clientX < leftEdge) return -stepFor(leftEdge - clientX);
  if (clientX > rightEdge) return stepFor(clientX - rightEdge);
  return 0;
}

/** 取出单元格渲染结果里的纯文本，用来判断 hover 是否只是把同一句话重复一遍。 */
function plainTextOf(node: ReactNode): string {
  if (node === null || node === undefined || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(plainTextOf).join("");
  if (isValidElement(node)) return plainTextOf((node.props as { children?: ReactNode }).children);
  return "";
}

/** 单元格（或其内层 .truncate 元素）是否真的被 CSS 截断了文字。 */
function isCellTextClipped(el: HTMLElement): boolean {
  if (el.clientWidth > 0 && el.scrollWidth > el.clientWidth + 1) return true;
  for (const node of el.querySelectorAll<HTMLElement>(".truncate")) {
    if (node.clientWidth > 0 && node.scrollWidth > node.clientWidth + 1) return true;
  }
  return false;
}

type ResizeFrameColumn = { key: string; resizeMinWidth: number };

/**
 * 「用户能把这一列拖到多窄」的下限：显式 `resizeMinWidth` 优先，否则用列自己声明的
 * `minWidth`，都没有才退回 52px。
 *
 * 不能直接退回 52px（2026-11-04 用户：基金导入预览「拖一列，其余全挤成一条」）：
 * 列多的表一拖宽，右侧所有列都被压到 52px 并落盘，表格看起来就塌了。`minWidth`
 * 本来就是这一列的最小可读宽度，拖拽没有理由越过它 —— 放不下就让表格横向滚动。
 */
function resolveResizeMinWidth(column: { resizeMinWidth?: number; minWidth?: number }) {
  return column.resizeMinWidth ?? column.minWidth ?? 52;
}

/** 按权重把 target 分给若干列，任何列都不低于 min；分不下时这些列取 min（总量会超出 target）。 */
function distributeByWeight(
  columns: { key: string; weight: number; min: number }[],
  target: number,
): Record<string, number> {
  const result: Record<string, number> = {};
  let active = columns.slice();
  let poolTarget = target;
  let poolWeight = active.reduce((sum, column) => sum + column.weight, 0);
  while (active.length > 0) {
    const scale = poolWeight > 0 ? poolTarget / poolWeight : 0;
    const tooSmall = active.filter((column) => column.weight * scale < column.min);
    if (tooSmall.length === 0) {
      active.forEach((column) => { result[column.key] = column.weight * scale; });
      break;
    }
    tooSmall.forEach((column) => {
      result[column.key] = column.min;
      poolTarget -= column.min;
      poolWeight -= column.weight;
    });
    active = active.filter((column) => !tooSmall.includes(column));
  }
  return result;
}

/**
 * 列宽拖拽过程中的整表列宽：默认在容器可用宽度内调整，尽量不产生横向滚动条；
 * `growTable` 模式下反过来——只加宽被拖那一列，总宽度不设上限（导入预览用）。
 * - 被拖列左侧的列一律冻结：它们一变宽/变窄，被拖列的左边界就跟着挪，手柄与鼠标脱节。
 * - 空间由右侧的列按原比例吸收/让出，且各自不低于最小列宽；右侧全压到最小仍不够时，
 *   才允许整表超出容器（此时才出现横向滚动条）。
 * - 被拖的是最后一列时右侧无可调，改从左侧（由近及远）压缩，并把压缩量补回被拖列，
 *   右边界因此仍钉在鼠标位置。
 * 松手落盘复用同一份结果，保证「松手前最后一帧」与「松手后第一帧」完全一致。
 */
function computeResizeFrame(
  columns: ResizeFrameColumn[],
  startWidths: Record<string, number>,
  draggedKey: string,
  draggedWidth: number,
  availableColumnWidth: number,
  options?: { growTable?: boolean },
): { colWidths: Record<string, number>; columnsTotal: number } {
  const index = columns.findIndex((column) => column.key === draggedKey);
  const widthOf = (column: ResizeFrameColumn) =>
    Math.max(column.resizeMinWidth, startWidths[column.key] ?? column.resizeMinWidth);
  if (index < 0) {
    const colWidths = Object.fromEntries(columns.map((column) => [column.key, widthOf(column)]));
    const columnsTotal = Object.values(colWidths).reduce((sum, width) => sum + width, 0);
    return { colWidths, columnsTotal };
  }

  const dragged = columns[index];
  if (options?.growTable) {
    // 「不限制总宽度」模式：只改被拖那一列，其它列一律保持拖拽开始时的宽度
    // （不再从右侧列刮空间），整表跟着变宽，超出容器就横向滚动。
    const colWidths = Object.fromEntries(columns.map((column) => [column.key, widthOf(column)]));
    colWidths[dragged.key] = Math.max(dragged.resizeMinWidth, draggedWidth);
    const columnsTotal = Object.values(colWidths).reduce((sum, width) => sum + width, 0);
    return { colWidths, columnsTotal };
  }

  const leftColumns = columns.slice(0, index);
  const rightColumns = columns.slice(index + 1);
  const colWidths: Record<string, number> = {};
  leftColumns.forEach((column) => { colWidths[column.key] = widthOf(column); });
  const leftTotal = leftColumns.reduce((sum, column) => sum + colWidths[column.key], 0);
  let targetWidth = Math.max(dragged.resizeMinWidth, draggedWidth);

  if (rightColumns.length > 0) {
    const rest = availableColumnWidth - leftTotal - targetWidth;
    const distributed = distributeByWeight(
      rightColumns.map((column) => ({ key: column.key, weight: widthOf(column), min: column.resizeMinWidth })),
      rest,
    );
    rightColumns.forEach((column) => {
      colWidths[column.key] = distributed[column.key] ?? column.resizeMinWidth;
    });
  } else {
    // 最后一列：已经没有右侧列可让，只能从左侧（由近及远）压缩来把表格收回容器内；
    // 压到最小列宽仍然放不下时，才允许超出容器。
    let deficit = leftTotal + targetWidth - availableColumnWidth;
    for (let i = leftColumns.length - 1; i >= 0 && deficit > 0; i -= 1) {
      const column = leftColumns[i];
      const shrinkable = Math.max(0, colWidths[column.key] - column.resizeMinWidth);
      const shrink = Math.min(shrinkable, deficit);
      colWidths[column.key] -= shrink;
      deficit -= shrink;
    }
  }
  colWidths[dragged.key] = targetWidth;
  const columnsTotal = Object.values(colWidths).reduce((sum, width) => sum + width, 0);
  return { colWidths, columnsTotal };
}

type AdvancedDataTableProps<T> = {
  storageKey: string;
  sortStorageKey?: string;
  columns: AdvancedDataTableColumn<T>[];
  rows: T[];
  rowKey: (row: T, index: number) => string;
  emptyText?: ReactNode;
  minTableWidth?: number;
  /**
   * 拖拽列宽时允许整表变宽（默认 false：始终在容器宽度内调整，右侧列按比例让出空间）。
   *
   * 导入预览这类「列多、每列内容长短差很大」的表开启：用户手动拖宽一列，就是想把这
   * 一列放大看清楚，不该为了不出现横向滚动条去压缩其它列（2026-11-05 用户：
   * 「账单导入的表格，用户手动调节表头放大时，应该不限制总宽度」）。
   */
  resizeGrowsTable?: boolean;
  rowClassName?: (row: T, index: number) => string;
  /**
   * 列之间的竖线（表头 + 表体的 `border-right`）。默认 true。
   *
   * 分组列表这类靠「组头横线 + 底色」分层的表格可以关掉：竖线会和分组横线打架，
   * 一整片网格线反而看不出组边界（2026-11-13 设置 → 账户列表）。
   */
  columnDividers?: boolean;
  rowBackgroundGroupKey?: (row: T, index: number) => string | null | undefined;
  rowBackgroundEnabled?: boolean;
  onRowClick?: (row: T, index: number) => void;
  onRowDoubleClick?: (row: T, index: number) => void;
  draggableRows?: boolean;
  rowDragDisabled?: (row: T, index: number) => boolean;
  /**
   * 握把位（控制列里拖拽手柄那一格）的自定义内容：返回非空即替换默认握把。
   *
   * 典型用法是「不可拖的行在该位置显示它自己的状态图标」——例如明细页的对账锁定行：
   * 锁定后本来就拖不动（`rowDragDisabled` 返回 true），与其摆一个置灰的握把，
   * 不如把解锁用的锁图标放在握把的位置上。返回 `null` / `undefined` 时仍渲染默认握把。
   */
  rowDragHandleContent?: (row: T, index: number, dragDisabled: boolean) => ReactNode;
  rowDropAllowed?: (sourceRow: T, targetRow: T, sourceIndex: number, targetIndex: number, position: AdvancedDataTableDropPosition) => boolean;
  rowDropTargetAtEnd?: (sourceRow: T, sourceIndex: number, orderedRows: T[]) => AdvancedDataTableRowDropTarget<T> | null;
  /**
   * `position` 是相对 `rows` **原顺序**的落点：排序只改变显示顺序，落点会按显示顺序
   * 与 `rows` 顺序的对应关系换算（日期升序时「放到目标上方」= 原数组里「放到目标之后」）。
   * `sourceIndex` / `targetIndex` 仍是显示（orderedRows）下标，调用方通常只用 row 本身。
   */
  onRowReorder?: (sourceRow: T, targetRow: T, sourceIndex: number, targetIndex: number, position: AdvancedDataTableDropPosition) => void | Promise<void>;
  onDisplayRowsChange?: (rows: T[]) => void;
  selectable?: boolean;
  selectOnRowClick?: boolean;
  selectAllScope?: "allRows" | "renderedRows";
  rowSelectable?: (row: T, index: number) => boolean;
  /**
   * 全选的优先选取范围：显示行中存在满足该谓词的行时，全选只选中这些行；
   * 一行都不满足时全选退化为全选所有可勾选行。单行勾选不受影响。
   * （如导入预览：有可导入行时全选只选可导入行，全是未匹配行时允许全选便于批量修改。）
   */
  selectAllPreferred?: (row: T, index: number) => boolean;
  selectedKeys?: Set<string>;
  onSelectionChange?: (keys: Set<string>) => void;
  batchActions?: AdvancedDataTableBatchAction[];
  batchActionSlot?: ReactNode;
  rowActions?: (row: T, index: number) => ReactNode;
  rowActionsWidth?: number;
  rowActionsMinWidth?: number;
  /** 行操作列钉在右侧，横向滚动时保持可见（默认不钉，跟随滚动）。 */
  stickyRowActions?: boolean;
  showFilters?: boolean;
  fillHeight?: boolean;
  compactRows?: boolean;
  toolbarMode?: "default" | "custom" | "none";
  toolbarTitle?: ReactNode;
  toolbarLeftContent?: ReactNode;
  toolbarRightContent?: ReactNode;
  showTableStateInCustomToolbar?: boolean;
  /**
   * 自定义工具栏里是否自动渲染「已选 N 条」胶囊，默认 true。
   * 页面需要把徽标钉在自己那组批量按钮右侧（而不是排在自定义内容末尾）时传 false，
   * 并在按钮组后面自己渲染 `<AdvancedDataTableSelectionBadge />`——组件只有一份，
   * 变的只是位置。筛选胶囊仍由 showTableStateInCustomToolbar 控制。
   */
  showSelectionBadgeInCustomToolbar?: boolean;
  showColumnVisibilityButton?: boolean;
  // 表格默认永远是「无排序」状态：表头不着色、不翻转，行序就是调用方传入的顺序。
  // 排序只能由用户点表头产生（并落盘记住），不要再提供「初始排序 / 默认排序」之类的入口。
  sortable?: boolean;
  /**
   * 数据默认口径（不显示排序标识）：未点表头时按它排序，表头不着色、不出位次徽标；
   * 存档里与它完全相同的排序也视为「默认态」，不显示标识（如信用卡交易明细默认按日期倒序）。
   */
  defaultSort?: AdvancedDataTableSortState | null;
  filterRows?: (
    rows: T[],
    filters: Partial<Record<string, string[]>>,
    columns: AdvancedDataTableColumn<T>[],
  ) => T[];
  sortRows?: (
    rows: T[],
    sortState: AdvancedDataTableSortState | null,
    columns: AdvancedDataTableColumn<T>[],
  ) => T[] | null | undefined;
  /**
   * 排序分组：给返回同一非空 key 的行（以及它们之间的相邻位置）打组。
   *
   * 明细里的「合并还款」是把多笔转账合成一行 + 若干展开子行，子行的排序值（金额、
   * 日期时间戳）和汇总行不同，按列排序会把子行甩到别处、和它的父行分家。调用方
   * 用这个钩子把同一组行绑定：排序后整组跟着组内第一条命中的位置走，组内顺序仍按
   * 调用方传入的行序（父行在前、子行在后）。
   */
  rowSortGroupKey?: (row: T) => string | null | undefined;
  pagination?: AdvancedDataTablePagination;
  columnVisibilityTriggerId?: string;
  /**
   * 自绘「表头设置」菜单（持仓 / 明细等）派发该事件名时，把列宽恢复成列定义里的默认宽度。
   * 列宽由表格内部 state + localStorage 管理，外部菜单只能通过这个入口重置。
   */
  resetWidthsTriggerId?: string;
  summaryRow?: AdvancedDataTableSummaryRow;
  /**
   * 汇总行的位置：
   * - `sticky`（默认）：表格末尾的 `<tfoot>`，纵向滚动时吸在视口底边；
   * - `footer`：移出表格，作为卡片底边的一条**独立底色**固定条。数据不足一屏时也贴在卡片底边，
   *   不会跟着最后一行浮在中间；列宽与表头/表体保持一致，横向滚动会同步平移。
   */
  summaryRowPlacement?: "sticky" | "footer";
  resetKey?: string;
  resetDisplayStateOnMount?: boolean;
  scrollToRowKey?: string | null;
  /** Change this request id to scroll to the same row key again. */
  scrollToRowRequestId?: number;
  /**
   * 键盘 PageUp / PageDown 的翻页入口：页码由调用方自己管（如明细页，页数据是
   * 调用方切好/取好再传进来的）时提供它。返回 true 表示这一下已翻页。
   *
   * 只要传了它，PageUp / PageDown 就归调用方所有（到头返回 false 时不动作）；
   * 想保留「翻一屏」的场合（如「全部」模式）就别传。表格内置分页（`pagination`）优先。
   */
  onPageStep?: (delta: 1 | -1) => boolean;
  /**
   * Report how many body rows fit the current viewport height (fillHeight mode).
   * Fired only when the integer count changes; parents can use it as the
   * auto-fit page size. Requires a height-constrained viewport (fillHeight).
   */
  onRowsFitChange?: (rows: number) => void;
  /**
   * 表头的时间筛选器（双滑块）。开启后在工具栏右侧增加一枚 chip。
   *
   * 它是**数据范围**，不是日期列的取值筛选：值只走 `dateRange` / `onDateRangeChange`，
   * 绝不写进 `filters.date`。写进去的话，用户改一次日期列漏斗就把滑块范围冲掉，
   * 拖一次滑块又看起来像改了日期列筛选 —— 两个控件互相踩。
   */
  showDateRangeFilter?: boolean;
  /** 受控的时间范围。给了就完全受控（父层负责重取数据），不给则组件内部自管。 */
  dateRange?: { from: string; to: string };
  /** 非受控时的初始范围（如「默认只看最近 5 年」）。 */
  initialDateRange?: { from: string; to: string };
  /** 时间范围变化：父层据此按范围重取（服务端下推），不是本地筛一行两行。 */
  onDateRangeChange?: (next: { from: string; to: string }) => void;
  /**
   * 时间轴两端。调用方一旦接管（传 `null` 表示「还在取」），就绝不退回用 `rows`
   * 推导 —— 分页模式下 `rows` 只有当前一页，推导出来的时间轴只有几天。
   * 完全不传（`undefined`）时才会从当前 `rows` 推导。
   *
   * `max` 是默认上界（到今天为止），`futureMax` 是今天之后还有记账时的最晚一天：
   * 只有后者存在时，滑轨右端才会伸进未来，用户把截止日拖过去才能看到未来记账。
   */
  dateRangeBounds?: { min: string; max: string; futureMax?: string | null } | null;
  /** 「显示范围」弹层打开时回调：调用方据此刷新边界（刚记的未来流水也要能拖到）。 */
  onDateRangeBoundsRefresh?: () => void;
  /** 时间轴两端还在取数：chip 照常显示，弹层里提示「正在读取时间轴」。 */
  dateRangeBoundsLoading?: boolean;
  /**
   * 挂载时的初始筛选（如「默认只看最近 5 年」）。
   *
   * 只作为 `filters` 的初值注入、不进 effect：曾用 effect 写默认值，父级收到
   * 筛选后重取 → props 变化 → 组件重挂 → effect 再写一次，直接把页面刷成
   * 「Maximum update depth exceeded」。初值注入没有这个回头路。
   */
  initialFilters?: Partial<Record<string, string[]>>;
  /**
   * 服务端筛选模式：列筛选不在这里过滤 `rows`（传进来的行已经是服务端筛过的结果），
   * 变更只通过 `onFiltersChange` 上抛，由调用方下推服务端重取；也不读写 localStorage
   * （筛选状态归调用方持有，例如服务端保存的 `DetailFilterState`；多个账户共用一个 storage key 会互相污染）。
   *
   * 候选值仍按行汇总，只是不再用 `rows`：服务端分页下 `rows` 只有当前一页，
   * 由调用方通过 `filterOptionRows` 把「时间轴范围内的整份记录」送进来，
   * 这样漏斗里能看到全量候选值、计数也是全量计数（`rows` 仍然只决定显示哪些行）。
   */
  remoteFilters?: boolean;
  /** 列筛选变更回调（`remoteFilters` 时表示需要下推服务端）。 */
  onFiltersChange?: (filters: Partial<Record<string, string[]>>) => void;
  /**
   * 本地筛选模式（`remoteFilters=false`）也把筛选上抛给调用方。
   *
   * 只影响「是否通知」，不改变过滤行为、不读写 localStorage。用于把筛选外化到调用方
   * 持有的单一真源：明细页的「全部」模式由表格本地过滤，但筛选值必须和分页模式共用
   * 调用方那份 state（分页时落库到 `DetailFilterState`），否则从「全部」切回分页时服务端
   * 拿不到用户刚筛的条件，结果会静默退回上一次的筛选。
   */
  notifyLocalFiltersChange?: boolean;
  /**
   * 筛选徽标（`筛选后/全部`）的数字口径。
   *
   * `remoteFilters` 下 `rows` 只有当前一页，按 `filteredRows.length / rows.length` 算
   * 出来恒等于「23/23」——徽标变得毫无信息量。调用方知道服务端口径的总数，传进来即可。
   *
   * 两项都可以只给一项：分母由服务端给出、分子由表格本地算（「全部」模式整份在本
   * 地，命中数只有表格自己知道；而分母不能拿「已加载的行数」充数，否则加载到一半
   * 会显示成「133/133」）。
   */
  filterCounts?: { filtered?: number; total?: number };
  /**
   * 漏斗候选值的行集（缺省 = `rows`）。
   *
   * 与 `rows` 分开是刻意的：`remoteFilters` 下 `rows` 已是服务端筛过的一页，
   * 拿它汇总只能看到「这一页出现过的值」。调用方传入时间轴范围内的整份记录，
   * 候选值 / 计数 / 搜索文本就都按全量算；已选条件仍按 `excludeKey` 逻辑参与
   * 联动（汇总 A 列时不含 A 列自己的筛选）。
   */
  filterOptionRows?: T[];
  /**
   * 某列漏斗被打开（双击表头 / 点漏斗）时回调。分页模式用它去同步一份最新的
   * 全量行集给 `filterOptionRows` —— 后台备料是分块到达的，打开时取一次快照，
   * 没备齐时继续订阅补齐（弹层关掉时回调 `null`，调用方据此退订）。
   */
  onFilterColumnOpen?: (columnKey: string | null) => void;
  /**
   * `filterOptionRows` 是否已经是「这一列在当前窗口内的完整集合」。
   *
   * 后台备料按 5000 行一块到达：只拿到前几块时，候选值只是其中一部分，
   * 此时勾选框的「取消一项＝排除它」会把没列出来的值一起排掉（筛出来只剩几百行）。
   * 未完成期间勾选框禁用（见 `TableColumnFilter` 的 `optionsComplete`），
   * 单点选项名仍然可以立即「只看这一条」。
   */
  filterOptionRowsComplete?: boolean;
};

// Center a row inside the table viewport without scrolling ancestor containers.
function scrollViewportToRowCenter(viewport: HTMLElement, target: HTMLElement) {
  const viewportRect = viewport.getBoundingClientRect();
  const targetRect = target.getBoundingClientRect();
  viewport.scrollTop += targetRect.top - viewportRect.top - Math.max(0, (viewportRect.height - targetRect.height) / 2);
}

/**
 * 键盘导航把活动行滚进视口时**只贴边滚动**，不做居中：连按 ↓ 时表格不会每走一行
 * 就重新居中一次，视觉上和原生列表逐行跟进的手感一致。
 */
function scrollViewportToRowNearest(viewport: HTMLElement, target: HTMLElement) {
  const viewportRect = viewport.getBoundingClientRect();
  const targetRect = target.getBoundingClientRect();
  const topOverflow = targetRect.top - viewportRect.top;
  if (topOverflow < 0) {
    viewport.scrollTop += topOverflow;
    return;
  }
  const bottomOverflow = targetRect.bottom - viewportRect.bottom;
  if (bottomOverflow > 0) viewport.scrollTop += bottomOverflow;
}

function alignClass(align?: "left" | "center" | "right") {
  if (align === "right") return "text-right";
  if (align === "center") return "text-center";
  return "text-left";
}

function batchActionToneClass(tone: AdvancedDataTableBatchAction["tone"]) {
  if (tone === "danger") return "border-red-200 bg-red-50 text-red-700 hover:bg-red-100";
  if (tone === "primary") return "border-blue-200 bg-blue-50 text-blue-700 hover:bg-blue-100";
  return "border-slate-200 bg-white text-slate-700 hover:bg-slate-50";
}

function groupedRowBackgroundClass(groupIndex: number, rowInGroupIndex: number) {
  const isFirstPalette = groupIndex % 2 === 0;
  const isStrongShade = rowInGroupIndex % 2 === 1;
  if (isFirstPalette) {
    return isStrongShade ? "bg-sky-100/75 hover:bg-sky-200" : "bg-sky-50/90 hover:bg-sky-100";
  }
  return isStrongShade ? "bg-amber-100/75 hover:bg-amber-200" : "bg-amber-50/90 hover:bg-amber-100";
}

function inferBatchActionIcon(action: AdvancedDataTableBatchAction) {
  if (action.icon) return action.icon;
  if (action.tone === "danger") return <Trash2 className="h-3.5 w-3.5" />;
  return null;
}

function readJson<T>(key: string, fallback: T): T {
  if (typeof window === "undefined") return fallback;
  try {
    const raw = window.localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

function writeJson(key: string, value: unknown) {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch {}
}

function normalizeStoredFilters(
  value: Partial<Record<string, string[]>> | null | undefined,
  filterableColumnKeys: ReadonlySet<string>,
) {
  const next: Partial<Record<string, string[]>> = {};
  for (const [key, values] of Object.entries(value ?? {})) {
    if (!filterableColumnKeys.has(key) || !Array.isArray(values)) continue;
    next[key] = values.filter((item): item is string => typeof item === "string");
  }
  return next;
}

/** 两份勾选态是否逐列逐值一致（换作用域时决定要不要真的 setState）。 */
function sameFilters(
  a: Partial<Record<string, string[]>>,
  b: Partial<Record<string, string[]>>,
) {
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  return aKeys.length === bKeys.length
    && bKeys.every((key) => a[key]?.length === b[key]?.length
      && (b[key] ?? []).every((value, index) => a[key]?.[index] === value));
}


function normalizeStoredSortState(
  value: AdvancedDataTableSortState | null | undefined,
  sortableColumnKeys: ReadonlySet<string>,
) {
  if (!value || !sortableColumnKeys.has(value.key)) return null;
  if (value.direction !== "asc" && value.direction !== "desc") return null;
  const secondary = value.secondary;
  // 次级键必须合法、可排序，且不能和主键同列（同列的次级排序没有意义）。
  if (!secondary
    || !sortableColumnKeys.has(secondary.key)
    || secondary.key === value.key
    || (secondary.direction !== "asc" && secondary.direction !== "desc")) {
    return { key: value.key, direction: value.direction };
  }
  return { key: value.key, direction: value.direction, secondary: { key: secondary.key, direction: secondary.direction } };
}

/** 比较两个排序状态是否等价（含次级键），用于 hydration 同值短路，避免无限重渲染。 */
function sameSortState(a: AdvancedDataTableSortState | null, b: AdvancedDataTableSortState | null) {
  if (a === b) return true;
  if (!a || !b) return false;
  if (a.key !== b.key || a.direction !== b.direction) return false;
  return a.secondary?.key === b.secondary?.key && a.secondary?.direction === b.secondary?.direction;
}

function labelText(label: ReactNode, fallback: string) {
  return typeof label === "string" ? label : fallback;
}

function sortFilterValue(a: string, b: string) {
  if (a === "-") return 1;
  if (b === "-") return -1;
  return a.localeCompare(b, "zh-CN", { numeric: true });
}

function rowMatchesColumnFilter<T>(row: T, column: AdvancedDataTableColumn<T>, values: string[] | undefined) {
  if (!column.filterText || (values?.length ?? 0) === 0) return true;
  if (column.filterMatch) return column.filterMatch(row, values ?? []);
  const rawValue = column.filterText(row);
  if (rawValue == null) return false;
  const value = rawValue.trim() || "-";
  if (column.filterKind === "dateRange") {
    const [from = "", to = ""] = values ?? [];
    const dateValue = value.match(/^\d{4}-\d{2}-\d{2}/)?.[0] ?? value;
    if (from && dateValue < from) return false;
    if (to && dateValue > to) return false;
    return true;
  }
  if (column.filterKind === "numberRange") {
    const [from = "", to = ""] = values ?? [];
    const fromNumber = from.trim() === "" ? null : Number(from);
    const toNumber = to.trim() === "" ? null : Number(to);
    if ((fromNumber != null && !Number.isFinite(fromNumber)) || (toNumber != null && !Number.isFinite(toNumber))) return true;
    const rawNumber = column.filterNumber?.(row);
    if (rawNumber == null || !Number.isFinite(rawNumber)) return false;
    if (fromNumber != null && rawNumber < fromNumber) return false;
    if (toNumber != null && rawNumber > toNumber) return false;
    return true;
  }
  if (column.filterKind === "text") {
    const query = values?.[0]?.trim().toLowerCase() ?? "";
    if (!query) return true;
    const haystack = [
      value,
      column.filterSearchText?.(row) ?? "",
      column.filterTitle?.(row) ?? "",
    ].join(" ").toLowerCase();
    return haystack.includes(query);
  }
  if (column.filterValues) {
    return column.filterValues(row).some((item) => values?.includes(item.trim() || "-"));
  }
  return values?.includes(value) ?? true;
}

function rowMatchesFilters<T>(
  row: T,
  columns: AdvancedDataTableColumn<T>[],
  filters: Partial<Record<string, string[]>>,
  options?: { excludeKey?: string },
) {
  for (const [key, values] of Object.entries(filters)) {
    if (key === options?.excludeKey || (values?.length ?? 0) === 0) continue;
    const column = columns.find((item) => item.key === key);
    if (!column?.filterText) continue;
    if (!rowMatchesColumnFilter(row, column, values)) return false;
  }
  return true;
}

export function AdvancedDataTableSelectionBadge({
  count,
  onClear,
  title,
  className = "",
}: {
  count: number;
  onClear: () => void;
  /** 默认与徽标文字一致；需要补充「跨了几页 / 包含哪些范围」时由调用方传入。 */
  title?: string;
  className?: string;
}) {
  const { t } = useI18n();
  const text = t("table.selectedCount", { count }) as string;
  const clearLabel = t("table.clearSelection") as string;
  const badgeHint = useHint("advanced-table-selection-badge", [{ id: "selection", label: title ?? text, wrap: true }], { maxShows: TABLE_HINT_MAX_SHOWS });
  const clearHint = useHint("advanced-table-clear-selection", [{ id: "clear", label: clearLabel }], { maxShows: TABLE_HINT_MAX_SHOWS });
  return (
    <span
      data-advanced-table-selection-badge=""
      className={`flex h-6 shrink-0 items-stretch overflow-hidden rounded border border-blue-200 bg-blue-50 text-xs font-medium tabular-nums text-blue-700 ${className}`}
    >
      <span className="flex items-center px-2" {...badgeHint}>
        {text}
      </span>
      <button
        type="button"
        onClick={onClear}
        data-advanced-table-clear-selection=""
        className="flex w-6 items-center justify-center border-l border-blue-200 text-blue-600 transition-colors hover:bg-blue-100 hover:text-blue-700"
        {...clearHint}
        aria-label={clearLabel}
      >
        <X className="h-3.5 w-3.5" />
      </button>
    </span>
  );
}

export function AdvancedDataTableFilterStateBadge({
  filteredCount,
  totalCount,
  onClear,
  className = "",
}: {
  filteredCount: number;
  totalCount: number;
  onClear: () => void;
  className?: string;
}) {
  const { t } = useI18n();
  const clearLabel = t("table.clearFilters") as string;
  const badgeHint = useHint("advanced-table-filter-badge", [{ id: "filtered", label: clearLabel, icon: "filter" }], { maxShows: TABLE_HINT_MAX_SHOWS });
  const clearHint = useHint("advanced-table-clear-filters", [{ id: "clear", label: clearLabel }], { maxShows: TABLE_HINT_MAX_SHOWS });
  return (
    <span
      data-advanced-table-filter-badge=""
      className={`flex h-6 shrink-0 items-stretch overflow-hidden rounded border border-purple-200 bg-purple-50 text-xs font-medium tabular-nums text-purple-700 ${className}`}
    >
      <span className="flex items-center px-2" {...badgeHint}>
        {filteredCount}/{totalCount}
      </span>
      <button
        type="button"
        onClick={onClear}
        data-advanced-table-clear-filters=""
        className="flex w-6 items-center justify-center border-l border-purple-200 text-purple-600 transition-colors hover:bg-purple-100 hover:text-purple-700"
        {...clearHint}
        aria-label={clearLabel}
      >
        <X className="h-3.5 w-3.5" />
      </button>
    </span>
  );
}

export function AdvancedDataTable<T>({
  storageKey,
  sortStorageKey: sortStorageKeyProp,
  columns,
  rows,
  rowKey,
  emptyText,
  minTableWidth,
  resizeGrowsTable = false,
  rowClassName,
  columnDividers = true,
  rowBackgroundGroupKey,
  rowBackgroundEnabled = false,
  onRowClick,
  onRowDoubleClick,
  draggableRows = false,
  rowDragDisabled,
  rowDragHandleContent,
  rowDropAllowed,
  rowDropTargetAtEnd,
  onRowReorder,
  onDisplayRowsChange,
  selectable = false,
  selectOnRowClick = false,
  selectAllScope = "allRows",
  rowSelectable,
  selectAllPreferred,
  selectedKeys,
  onSelectionChange,
  batchActions = [],
  batchActionSlot,
  rowActions,
  rowActionsWidth = 96,
  rowActionsMinWidth = 76,
  stickyRowActions = false,
  showFilters = true,
  fillHeight = false,
  compactRows = false,
  toolbarMode = "default",
  toolbarTitle,
  toolbarLeftContent,
  toolbarRightContent,
  showTableStateInCustomToolbar = false,
  showSelectionBadgeInCustomToolbar = true,
  showColumnVisibilityButton = true,
  sortable = true,
  defaultSort,
  filterRows,
  sortRows,
  rowSortGroupKey,
  pagination,
  columnVisibilityTriggerId,
  resetWidthsTriggerId,
  summaryRow,
  summaryRowPlacement = "sticky",
  resetKey,
  resetDisplayStateOnMount = false,
  scrollToRowKey,
  scrollToRowRequestId,
  onPageStep,
  onRowsFitChange,
  showDateRangeFilter = false,
  dateRange,
  initialDateRange,
  onDateRangeChange,
  dateRangeBounds,
  onDateRangeBoundsRefresh,
  dateRangeBoundsLoading = false,
  initialFilters,
  remoteFilters = false,
  onFiltersChange,
  notifyLocalFiltersChange = false,
  filterCounts,
  filterOptionRows,
  filterOptionRowsComplete = true,
  onFilterColumnOpen,
}: AdvancedDataTableProps<T>) {
  const { t } = useI18n();
  const tf = (key: string, values: Record<string, string | number>) => {
    let text: string = t(key);
    for (const [name, value] of Object.entries(values)) {
      text = text.replaceAll(`{${name}}`, String(value));
    }
    return text;
  };
  const viewportRef = useRef<HTMLDivElement>(null);
  // 整张表（含工具栏/表头/表体）的根节点：表头提示挂在它外面（上方），不遮住表头与数据行。
  const tableRootRef = useRef<HTMLDivElement>(null);
  // 表头渲染在表体滚动容器**之外**，横向滚动时用 transform 平移跟随（直接改 DOM，不触发 React 重渲染）。
  const headerInnerRef = useRef<HTMLDivElement>(null);
  // 钉住的表头列（只支持最右一列）：DOM 引用与当前位移。
  const stickyHeaderCellRef = useRef<HTMLElement | null>(null);
  const stickyHeaderShiftRef = useRef(0);
  // 表体里对应的那一格：表头固定列的定位基准（它的右边缘就是「应该对齐的那根线」）。
  const stickyBodyCellRef = useRef<HTMLElement | null>(null);
  // 汇总条固定在卡片底边（`summaryRowPlacement="footer"`）：同样脱离表格，单独渲染一张同列宽的窄表。
  const summaryFooterRef = useRef<HTMLDivElement>(null);
  const syncHeaderToScrollLeft = useCallback((scrollLeft: number) => {
    const translate = `translateX(${-scrollLeft}px)`;
    if (headerInnerRef.current) headerInnerRef.current.style.transform = translate;
    if (summaryFooterRef.current) summaryFooterRef.current.style.transform = translate;
    // 钉住的表头列：表体那一格靠原生 sticky 定在滚动容器的**内容区**右边缘，表头不在滚动容器里、
    // 只靠父级平移跟随，所以要给它反向补偿，让它贴住同一根线；滚到最右时补偿量归零，两边重合。
    // 基准必须量表体那一格，不能量 viewport 的 rect：经典滚动条占 16px，viewport 的右边界包含它，
    // 表头这一格就会比表体偏右 16px，两条竖线错开（overlay 滚动条的环境里反而是对的，所以别图省事）。
    const inner = headerInnerRef.current;
    const viewport = viewportRef.current;
    if (!inner || !viewport) return;
    let cell = stickyHeaderCellRef.current;
    if (!cell || !cell.isConnected) {
      cell = inner.querySelector<HTMLElement>("[data-advanced-table-sticky-header]");
      stickyHeaderCellRef.current = cell;
      stickyHeaderShiftRef.current = 0;
    }
    if (!cell) return;
    let bodyCell = stickyBodyCellRef.current;
    if (!bodyCell || !bodyCell.isConnected) {
      bodyCell = viewport.querySelector<HTMLElement>("[data-advanced-table-sticky-body]");
      stickyBodyCellRef.current = bodyCell;
    }
    const targetRight = bodyCell
      ? bodyCell.getBoundingClientRect().right
      // 没有数据行（空表）时没有表体可参照：用内容区右边缘，同样排除竖直滚动条。
      : viewport.getBoundingClientRect().left + viewport.clientLeft + viewport.clientWidth;
    // 这一格在表格里的**自然**右边缘 = 当前 rect 减去自己身上的位移。这样每次都是现算，
    // 不缓存「相对表头右边缘的偏移」——表头右侧让出的滚动条宽度、表格总宽都会在挂载后才落定，
    // 缓存的偏移一旦量早了一次，滚动到 0 位置时两条竖线就会差一条滚动条的宽度。
    const naturalRight = cell.getBoundingClientRect().right - stickyHeaderShiftRef.current;
    const shift = targetRight - naturalRight;
    stickyHeaderShiftRef.current = shift;
    cell.style.transform = `translateX(${shift}px)`;
  }, []);
  const columnMenuRef = useRef<HTMLDivElement>(null);
  const [viewportWidth, setViewportWidth] = useState(0);
  /** 表体滚动条占位宽度：表头在滚动容器外面，靠它补齐右侧宽度，两边列才对得齐。 */
  const [scrollbarGutterWidth, setScrollbarGutterWidth] = useState(0);
  const [needsHorizontalScroll, setNeedsHorizontalScroll] = useState(false);
  const [columnWidths, setColumnWidths] = useState<Record<string, number>>({});
  const [hiddenKeys, setHiddenKeys] = useState<Set<string>>(new Set());
  // 临时列（transient）的显隐只存在于当前表格实例，从不落盘。
  const [transientShownKeys, setTransientShownKeys] = useState<Set<string>>(new Set());
  const [menuOpen, setMenuOpen] = useState(false);
  const [externalColumnMenuAnchor, setExternalColumnMenuAnchor] = useState<ColumnMenuAnchor | null>(null);
  const [filters, setFilters] = useState<Partial<Record<string, string[]>>>(() => ({ ...initialFilters }));
  /** hydration 里要用初值兜底，但初值不能进依赖：调用方传内联对象会让 effect 每渲染重跑。 */
  const initialFiltersRef = useRef(initialFilters);
  // 初值必须跟着最新 props 走：`notifyLocalFiltersChange` 的调用方（如明细「全部」模式）
  // 在切到本地模式时 effect 才第一次回填，此时要读到**那一刻**的调用方筛选条件，
  // 而不是首屏冻结的那份（用户可能是进页面之后才筛的）。
  initialFiltersRef.current = initialFilters;
  /** 已经 hydrate 过的 storage key，保证回填只做一次。 */
  const hydratedDisplayStateKeyRef = useRef<string | null>(null);
  /** 服务端筛选模式下已经认过的数据集 key（换账户 / 换数据集要清掉旧筛选）。 */
  const remoteFiltersScopeKeyRef = useRef<string | null>(null);
  const [activeFilterColumn, setActiveFilterColumn] = useState<string | null>(null);
  /**
   * 漏斗打开时通知调用方一次：分页模式下它据此把「时间轴范围内的整份记录」同步进
   * `filterOptionRows`（后台备料分块到达，打开这一刻取最新快照就够）。
   * 回调走 ref，避免调用方传内联函数时 effect 每次渲染都触发。
   */
  const onFilterColumnOpenRef = useRef(onFilterColumnOpen);
  onFilterColumnOpenRef.current = onFilterColumnOpen;
  useEffect(() => {
    // 关掉弹层也通知一次（`null`）：调用方据此停掉候选值的订阅，别让后台每来一块
    // 就整表重渲染一次（几万行时这一步很贵，用户可能早就把漏斗关了）。
    onFilterColumnOpenRef.current?.(activeFilterColumn);
  }, [activeFilterColumn]);
  const [sortState, setSortState] = useState<AdvancedDataTableSortState | null>(null);
  /**
   * 键盘导航的「活动行」：一次只在行之间移动一枚高亮，不把每一行都变成 Tab 停靠点
   * （几百行会变成几百次 Tab）。焦点在滚动容器上时由 ↑ / ↓ / Home / End 驱动。
   */
  const [activeRowKey, setActiveRowKey] = useState<string | null>(null);
  /** 焦点是否在表体滚动容器内（含行内按钮）：只有这时才画活动行的高亮环。 */
  const [tableViewportFocused, setTableViewportFocused] = useState(false);
  /** Shift+方向键扩展选区的锚点行（不是 Shift 导航时为 null）。 */
  const keyboardSelectionAnchorRef = useRef<string | null>(null);
  /**
   * 键盘翻页后要在新页落哪个活动行：往后翻落首行、往前翻落末行（等新页渲染出来再落）。
   * `page` 有值 = 表格内置分页，等页码到位；为 null = 调用方翻页（`onPageStep`），
   * 等行的首尾键真的变了才落点。
   */
  const pendingPageLandingRef = useRef<{
    page: number | null;
    landing: "first" | "last";
    beforeFirstKey?: string | null;
    beforeLastKey?: string | null;
  } | null>(null);
  const [rowHeightMode, setRowHeightMode] = useState<RowHeightMode>(DEFAULT_ROW_HEIGHT_MODE);
  /** 行高偏好是否已同步到位；未到位前不做自适应测量，避免按默认行高量出错误行数。 */
  const [rowSizingSynced, setRowSizingSynced] = useState(false);
  const rowHeightPreset = ROW_HEIGHT_PRESETS[rowHeightMode];
  const rowHeight = compactRows ? COMPACT_ROW_HEIGHT : rowHeightPreset.height;
  const rowPaddingY = compactRows
    ? Math.max(2, Math.floor((COMPACT_ROW_HEIGHT - COMPACT_ROW_CONTENT_HEIGHT - ROW_BORDER_HEIGHT) / 2))
    : rowHeightPreset.padding;
  const rowCellPaddingStyle = { paddingTop: rowPaddingY, paddingBottom: rowPaddingY };
  // 行操作按钮尺寸：按比例等式从当前行内容高算出来（见 ROW_ACTION_BUTTON_RATIO）。
  const rowContentHeight = compactRows ? COMPACT_ROW_CONTENT_HEIGHT : rowHeightPreset.content;
  const rowActionButtonSize = Math.max(16, Math.round(rowContentHeight * ROW_ACTION_BUTTON_RATIO));
  const rowActionIconSize = Math.max(10, Math.round(rowActionButtonSize * ROW_ACTION_ICON_RATIO));
  const rowActionsSizeStyle = useMemo(() => ({
    "--mmh-row-action-btn": `${rowActionButtonSize}px`,
    "--mmh-row-action-icon": `${rowActionIconSize}px`,
  } as CSSProperties), [rowActionButtonSize, rowActionIconSize]);
  const rowActionsMaxHeightClass = ROW_ACTIONS_MAX_HEIGHT_CLASS[rowHeightMode];
  const [internalSelectedKeys, setInternalSelectedKeys] = useState<Set<string>>(new Set());
  const [draggedRowKey, setDraggedRowKey] = useState<string | null>(null);
  const [dragTarget, setDragTarget] = useState<{ key: string; position: AdvancedDataTableDropPosition } | null>(null);
  // 长按拖拽：draggedRowKey 由 pointer 手势驱动（触屏上 HTML5 drag 不会触发，握把在手机上等于没用）。
  const [longPressRowKey, setLongPressRowKey] = useState<string | null>(null);
  const [pointerDragActive, setPointerDragActive] = useState(false);
  const longPressRef = useRef<PendingRowLongPress | null>(null);
  const pointerDragRef = useRef<PointerDragSession | null>(null);
  const rowDragGhostRef = useRef<RowDragGhost | null>(null);
  const pointerDragClickResetRef = useRef<number | null>(null);
  const [resizeGuide, setResizeGuide] = useState<ResizeGuide | null>(null);
  const [resizeSession, setResizeSession] = useState<ResizeSession | null>(null);
  // 列顺序：表头长按拾起后左右拖动调整，落盘 `${storageKey}:order:v1`；空数组 = 列定义的默认顺序。
  const [columnOrder, setColumnOrder] = useState<string[]>([]);
  const [draggedColumnKey, setDraggedColumnKey] = useState<string | null>(null);
  const [columnDropTarget, setColumnDropTarget] = useState<{ key: string; position: "before" | "after" } | null>(null);
  // 表头长按拖拽：longPressColumnKey 是待触发高亮，pointerColumnDragActive 是已拾起。
  const [longPressColumnKey, setLongPressColumnKey] = useState<string | null>(null);
  const [pointerColumnDragActive, setPointerColumnDragActive] = useState(false);
  const columnLongPressRef = useRef<PendingColumnLongPress | null>(null);
  const columnPointerDragRef = useRef<PointerDragSession | null>(null);
  const columnDragGhostRef = useRef<ColumnDragGhost | null>(null);
  const columnDragClickResetRef = useRef<number | null>(null);
  // 表头提示（可拖拽 + 排序/筛选）走全站统一提示层；这里只负责把「每一列」的文案交给它。
  // placement 取 top + boundary 传整张表容器：提示横向跟随鼠标所在的列，纵向浮在表格外侧上方。
  // 所有列共用同一个显示上限：说明看够两遍后不再弹出打扰。
  const headerHint = useHintTrigger({
    placement: "top",
    delayMs: TABLE_HEADER_HINT_DELAY_MS,
    maxShows: TABLE_HINT_MAX_SHOWS,
    countKey: "advanced-table-header",
  });
  // 行内小图标（拖拽手柄、清列筛选、工具栏按钮）各自一个锚点，共用一个全局提示层。
  const cellHint = useHintTrigger({ placement: "bottom" });
  // 单击排序后的「Shift+点击另一列可二次排序」动作提示：立即出现、几秒后自动收起。
  const secondarySortHint = useHintTrigger({ placement: "top", delayMs: 0 });
  const secondarySortHintTimerRef = useRef<number | null>(null);
  const clearSecondarySortHint = useCallback(() => {
    if (secondarySortHintTimerRef.current != null) {
      window.clearTimeout(secondarySortHintTimerRef.current);
      secondarySortHintTimerRef.current = null;
    }
    hideHints(SECONDARY_SORT_HINT_KEY);
  }, []);
  const showSecondarySortHint = useCallback((anchor: HTMLElement | null) => {
    if (!anchor || typeof window === "undefined") return;
    // 触屏没有 Shift 键，这条提示只会误导。
    if (window.matchMedia("(hover: none)").matches) return;
    const cell = (anchor.closest("th") as HTMLElement | null) ?? anchor;
    if (secondarySortHintTimerRef.current != null) window.clearTimeout(secondarySortHintTimerRef.current);
    secondarySortHint.enter(cell, {
      key: SECONDARY_SORT_HINT_KEY,
      items: [{ id: "secondary-sort", icon: "sort", label: t("advancedTable.sortSecondaryHint") }],
      boundary: tableRootRef.current ?? undefined,
    });
    secondarySortHintTimerRef.current = window.setTimeout(() => {
      secondarySortHintTimerRef.current = null;
      hideHints(SECONDARY_SORT_HINT_KEY);
    }, SECONDARY_SORT_HINT_DURATION_MS);
  }, [secondarySortHint, t]);
  useEffect(() => () => {
    if (secondarySortHintTimerRef.current != null) {
      window.clearTimeout(secondarySortHintTimerRef.current);
      secondarySortHintTimerRef.current = null;
    }
  }, []);
  // 拾起列松手后浏览器会在源表头补一个 click，屏蔽掉，别顺手触发排序。
  const suppressHeaderSortClickRef = useRef(false);
  const suppressNextClickRef = useRef(false);
  const dragCancelledRef = useRef(false);
  const headerSortClickTimerRef = useRef<number | null>(null);
  const resizeCleanupRef = useRef<(() => void) | null>(null);
  const lastResetKeyRef = useRef(resetKey);
  const tableDisplayStateHydratedRef = useRef(false);
  const skipNextFiltersWriteRef = useRef(false);
  /**
   * hydration 引起的 setFilters 不该上抛：那不是用户改筛选，而是「换作用域后把
   * 本地勾选态对齐到新作用域」的一次内部同步。上抛出去，调用方会把它当成一次
   * 用户操作再落一遍库（还会用展示值口径覆盖服务端口径）。
   */
  const skipNextFiltersNotifyRef = useRef(false);
  const skipNextSortWriteRef = useRef(false);
  const paginationPage = pagination?.page;
  const paginationPageSize = pagination?.pageSize;
  const paginationAll = pagination?.all ?? false;
  const paginationOnPageChange = pagination?.onPageChange;
  const paginationOnRowCountChange = pagination?.onRowCountChange;

  // 行高偏好在 paint 前就位：首帧（服务端同样用默认行高）与随后的自适应测量
  // 必须在同一个绘制周期里统一，否则会先按 35px 量一次、再按 31px 量一次，
  // 页数连着跳两下。
  usePaintEffect(() => {
    let fallbackTimer: number | null = null;
    const applyRowSizing = () => {
      setRowHeightMode(getRowHeightModePreference());
      setRowSizingSynced(true);
    };
    const syncRowSizing = () => {
      // 本机还没有行高镜像时（首次打开 / 清了站点数据），先等 PreferencesSync
      // 从数据库拉回真值再测，否则会按默认 35px 量出 20 行、再按偏好 31px
      // 量出 23 行，连发两次整页请求。拿不到远端（或组件独立使用）时兜底放行。
      if (!hasStoredRowHeightModePreference() && !areRemotePreferencesSettled()) {
        if (fallbackTimer == null) {
          fallbackTimer = window.setTimeout(() => {
            fallbackTimer = null;
            syncRowSizing();
          }, 1500);
        }
        return;
      }
      if (fallbackTimer != null) {
        window.clearTimeout(fallbackTimer);
        fallbackTimer = null;
      }
      applyRowSizing();
    };
    syncRowSizing();
    window.addEventListener(APP_PREFS_EVENT, syncRowSizing);
    window.addEventListener(APP_PREFS_SETTLED_EVENT, syncRowSizing);
    return () => {
      if (fallbackTimer != null) window.clearTimeout(fallbackTimer);
      window.removeEventListener(APP_PREFS_EVENT, syncRowSizing);
      window.removeEventListener(APP_PREFS_SETTLED_EVENT, syncRowSizing);
    };
  }, []);

  const clearPendingHeaderSortClick = useCallback(() => {
    if (headerSortClickTimerRef.current == null) return;
    window.clearTimeout(headerSortClickTimerRef.current);
    headerSortClickTimerRef.current = null;
  }, []);

  const effectiveSelectedKeys = selectedKeys ?? internalSelectedKeys;
  const tableColumns = useMemo<AdvancedDataTableColumn<T>[]>(() => {
    if (!rowActions) return columns;
    return [
      ...columns,
      {
        key: "__row_actions",
        label: "",
        width: rowActionsWidth,
        minWidth: rowActionsMinWidth,
        align: "right",
        ...(stickyRowActions ? { sticky: "right" as const } : null),
        render: (row, index) => (
          <div
            data-row-double-click-ignore
            data-advanced-table-row-actions
            className={`flex items-center justify-end gap-1${compactRows ? ROW_ACTIONS_COMPACT_CLASS : rowActionsMaxHeightClass}`}
            onClick={(event) => event.stopPropagation()}
          >
            {rowActions(row, index)}
          </div>
        ),
      },
    ];
  }, [columns, compactRows, rowActions, rowActionsMaxHeightClass, rowActionsMinWidth, rowActionsWidth, stickyRowActions]);
  const hiddenStorageKey = `${storageKey}:hidden:v2`;
  const hideableColumnKeys = useMemo(
    () => new Set(tableColumns.filter((column) => column.hideable).map((column) => column.key)),
    [tableColumns],
  );
  const defaultHiddenKeys = useMemo(
    () => tableColumns.filter((column) => column.defaultHidden && column.hideable).map((column) => column.key),
    [tableColumns],
  );
  const transientColumnKeys = useMemo(
    () => new Set(tableColumns.filter((column) => column.transient).map((column) => column.key)),
    [tableColumns],
  );
  const filterableColumnKeysSignature = useMemo(
    () => tableColumns.filter((column) => column.filterText).map((column) => column.key).join("\u001F"),
    [tableColumns],
  );
  const filterableColumnKeys = useMemo(
    () => new Set(filterableColumnKeysSignature ? filterableColumnKeysSignature.split("\u001F") : []),
    [filterableColumnKeysSignature],
  );
  const sortableColumnKeysSignature = useMemo(
    () => tableColumns.filter((column) => column.sortValue || column.filterText).map((column) => column.key).join("\u001F"),
    [tableColumns],
  );
  const sortableColumnKeys = useMemo(
    () => new Set(sortableColumnKeysSignature ? sortableColumnKeysSignature.split("\u001F") : []),
    [sortableColumnKeysSignature],
  );
  /**
   * 时间筛选器（工具栏双滑块）落到哪一列：优先主日期列 `date`，否则取第一个
   * 日期区间列。它只用来读这一列的显示文本（本地模式下裁行），**不再**用这一列
   * 存范围值 —— 范围值走独立的 `dateRange`。
   */
  const dateRangeColumnKey = useMemo(() => {
    const dateColumns = tableColumns.filter((column) => column.filterKind === "dateRange");
    return dateColumns.find((column) => column.key === "date")?.key ?? dateColumns[0]?.key ?? null;
  }, [tableColumns]);
  // 临时列（transient）的显隐不持久化，它的筛选也不能持久化：否则列回到隐藏状态后
  // 筛选仍然生效，用户看不到漏斗图标也取消不掉，表现成「表格里的行莫名少了」。
  // 同理：开了工具栏时间滑块时，日期列上不再有「取值筛选」的意义，旧存档里那条
  // （历史版本把滑块范围写进 `filters.date`）必须随读取一起丢掉，否则升级后
  // 日期列凭空多出一个筛选，而 chip 却显示「全部时间」。
  const persistedFilterKeys = useMemo(
    () => new Set(Array.from(filterableColumnKeys).filter((key) => (
      !transientColumnKeys.has(key)
      && !(showDateRangeFilter && key === dateRangeColumnKey)
    ))),
    [dateRangeColumnKey, filterableColumnKeys, showDateRangeFilter, transientColumnKeys],
  );
  const filtersStorageKey = `${storageKey}:filters:v2`;
  // v2：旧版本的 `:sort:v1` 会把「默认排序」写进浏览器（首屏带排序态），
  // 升版一次性作废这些伪用户选择，让每张表首次打开都回到无排序的默认态。
  const sortStorageKey = sortStorageKeyProp ?? `${storageKey}:sort:v2`;
  const columnOrderStorageKey = `${storageKey}:order:v1`;

  useEffect(() => {
    const storedWidths = readJson<Record<string, number>>(`${storageKey}:widths`, {});
    // 同值短路：调用方传入不稳定的 columns/rowActions 引用（如内联箭头）会让本 effect 每渲染重跑，
    // 直接 setState 新对象/新 Set 会造成"新引用 → 重渲染 → effect 再跑"的无限循环
    // （Maximum update depth exceeded，2026-09-16 设置→账户表格化实测）。同内容时保持旧引用。
    setColumnWidths((prev) => {
      const prevKeys = Object.keys(prev);
      const nextKeys = Object.keys(storedWidths);
      if (prevKeys.length === nextKeys.length && prevKeys.every((key) => prev[key] === storedWidths[key])) return prev;
      return storedWidths;
    });
    const savedHiddenKeys = readJson<string[] | null>(hiddenStorageKey, null);
    const legacyHiddenKeys = savedHiddenKeys == null ? readJson<string[]>(`${storageKey}:hidden`, []) : [];
    const rawHiddenKeys = savedHiddenKeys ?? [...defaultHiddenKeys, ...legacyHiddenKeys];
    // 临时列不进入持久化显隐集合：它只由 transientShownKeys 控制，切换后重新隐藏。
    const nextHiddenKeys = new Set(
      rawHiddenKeys.filter((key) => hideableColumnKeys.has(key) && !transientColumnKeys.has(key)),
    );
    setHiddenKeys((prev) => {
      if (prev.size === nextHiddenKeys.size && Array.from(nextHiddenKeys).every((key) => prev.has(key))) return prev;
      return nextHiddenKeys;
    });
  }, [defaultHiddenKeys, hiddenStorageKey, hideableColumnKeys, storageKey, transientColumnKeys]);

  useEffect(() => {
    // 列顺序存档：只认当前存在的列（列被下线后键自动失效），「行操作」列不参与排序。
    const stored = readJson<string[]>(columnOrderStorageKey, []);
    const known = new Set(tableColumns.map((column) => column.key));
    const next = stored.filter((key) => known.has(key) && key !== "__row_actions");
    // 同值短路：调用方传入不稳定的 columns 引用会让本 effect 每渲染重跑。
    setColumnOrder((prev) => (
      prev.length === next.length && prev.every((key, index) => key === next[index]) ? prev : next
    ));
  }, [columnOrderStorageKey, tableColumns]);

  useEffect(() => {
    // 切换账户 / 数据集时清空临时列的勾选，让它们回到隐藏状态。
    setTransientShownKeys((prev) => (prev.size === 0 ? prev : new Set()));
  }, [resetKey, storageKey]);

  useEffect(() => {
    // 只在首次挂载或 storage key 变化（换账户 / 数据集）时回填一次。调用方的
    // columns / filters 传内联对象时本 effect 会每渲染重跑，没有这道门的话
    // 每次渲染都拿初值覆盖 filters：刚点的「全部时间」被瞬间写回，再配上新对象
    // 触发渲染，就是「Maximum update depth exceeded」+ 页面一直闪。
    // 服务端筛选模式：筛选态由调用方（如服务端保存的 DetailFilterState）持有，初值已进 useState，
    // 不能再到 localStorage 里找 —— 那里存的是上一次本地筛选的旧条件，会莫名
    // 生效到别的账户 / 别的日期范围上。
    if (remoteFilters) {
      // 筛选态由调用方持有（`DetailFilterState` / 查询串）：初值已进 useState，不去
      // localStorage 找旧条件。换账户 / 换数据集（key 变）时，勾选态要换成**新作用域**
      // 的初值 —— 不能只清零：新账户自己保存过筛选时，清零会让「筛选还在生效、漏斗却
      // 没有勾选、也没有可点的清除按钮」，用户根本没法取消；更不能沿用上一账户的勾选
      // 态（那会把旧条件再次上抛、落库到新账户）。
      const scopeKey = `${filtersStorageKey}|${resetDisplayStateOnMount ? "1" : "0"}`;
      tableDisplayStateHydratedRef.current = true;
      if (remoteFiltersScopeKeyRef.current === null) {
        remoteFiltersScopeKeyRef.current = scopeKey;
        return;
      }
      if (remoteFiltersScopeKeyRef.current === scopeKey) return;
      remoteFiltersScopeKeyRef.current = scopeKey;
      const nextFilters = normalizeStoredFilters(initialFiltersRef.current ?? {}, persistedFilterKeys);
      if (!sameFilters(filters, nextFilters)) {
        skipNextFiltersWriteRef.current = true;
        skipNextFiltersNotifyRef.current = true;
        setFilters(nextFilters);
        setActiveFilterColumn(null);
      }
      return;
    }
    const hydrationKey = `${filtersStorageKey}|${sortStorageKey}|${resetDisplayStateOnMount ? "1" : "0"}`;
    if (hydratedDisplayStateKeyRef.current === hydrationKey) return;
    hydratedDisplayStateKeyRef.current = hydrationKey;
    tableDisplayStateHydratedRef.current = false;
    skipNextFiltersWriteRef.current = true;
    skipNextSortWriteRef.current = true;
    if (resetDisplayStateOnMount) {
      if (Object.keys(filters).length > 0) skipNextFiltersNotifyRef.current = true;
      setFilters({});
      setSortState(null);
      writeJson(sortStorageKey, null);
      writeJson(filtersStorageKey, {});
    } else {
      /**
       * `notifyLocalFiltersChange` 的表格把筛选真源交给调用方（如服务端保存的
       * `DetailFilterState`）：localStorage 里存的是上一次本地筛选的旧条件（同一
       * storage key 跨会话复用）。一旦在这里回填，它会被当成用户刚选的值上抛并写回
       * 调用方 —— 用户从分页切「全部记录」时，筛选就被换成上次筛过的另一个账户。
       * 所以这类表格只认调用方给的初值，并把遗留存档清掉，免得以后又被别的路径读到。
       */
      if (notifyLocalFiltersChange) writeJson(filtersStorageKey, {});
      const storedFilters = notifyLocalFiltersChange
        ? {}
        : normalizeStoredFilters(
          readJson<Partial<Record<string, string[]>>>(filtersStorageKey, {}),
          persistedFilterKeys,
        );
      // 没有任何存档筛选时落回调用方给的初值（默认只看最近 5 年 / 调用方保存的表头筛选）。
      // 不这样做，这次 hydration 会用空对象把刚注入的默认值直接抹掉，chip 又显示「全部时间」。
      const nextFilters = Object.keys(storedFilters).length === 0
        ? normalizeStoredFilters(initialFiltersRef.current ?? {}, persistedFilterKeys)
        : storedFilters;
      // 内部对齐不是用户改筛选：不要上抛（会把「展示值口径」当成用户条件再落一次库）。
      if (!sameFilters(filters, nextFilters)) skipNextFiltersNotifyRef.current = true;
      setFilters((prev) => {
        const prevKeys = Object.keys(prev);
        const nextKeys = Object.keys(nextFilters);
        if (prevKeys.length === nextKeys.length
          && nextKeys.every((key) => prev[key]?.length === nextFilters[key]?.length
            && (nextFilters[key] ?? []).every((value, index) => prev[key]?.[index] === value))) return prev;
        return nextFilters;
      });
      if (!sortable) {
        setSortState(null);
        writeJson(sortStorageKey, null);
      } else {
        // 默认态永远是无排序：只有用户点过表头（落盘记录）才回填排序。
        const storedSort = readJson<AdvancedDataTableSortState | null | undefined>(sortStorageKey, undefined);
        const normalizedSort = normalizeStoredSortState(
          storedSort === undefined ? null : storedSort,
          sortableColumnKeys,
        );
        // 存档里就是默认口径（如信用卡明细的日期倒序）时按无排序态处理：行序照旧，表头不标蓝、不出「1」。
        const nextSort = defaultSort && sameSortState(normalizedSort, defaultSort) ? null : normalizedSort;
        // 同值短路：setState 新对象会造成"新引用 → 重渲染 → effect 再跑"的无限循环（Maximum update depth）。
        setSortState((prev) => (sameSortState(prev, nextSort) ? prev : nextSort));
      }
    }
    setActiveFilterColumn(null);
    tableDisplayStateHydratedRef.current = true;
  }, [defaultSort, filters, filtersStorageKey, notifyLocalFiltersChange, persistedFilterKeys, remoteFilters, resetDisplayStateOnMount, sortable, sortStorageKey, sortableColumnKeys]);

  useEffect(() => {
    if (!tableDisplayStateHydratedRef.current) return;
    if (remoteFilters) return;
    // URL 持有筛选时不落盘：存档会在下一次进入本地筛选模式时被回填（见上面的 hydration）。
    if (notifyLocalFiltersChange) return;
    if (skipNextFiltersWriteRef.current) {
      skipNextFiltersWriteRef.current = false;
      return;
    }
    // 只落盘非临时列的筛选：临时列的筛选是会话级的，随列一起消失。
    const persisted = Object.fromEntries(
      Object.entries(filters).filter(([key]) => persistedFilterKeys.has(key)),
    ) as Partial<Record<string, string[]>>;
    writeJson(filtersStorageKey, persisted);
  }, [filters, filtersStorageKey, notifyLocalFiltersChange, persistedFilterKeys, remoteFilters]);

  /**
   * 服务端筛选模式：筛选一变就上抛（跳过挂载时那一帧，初值不算一次「用户操作」）。
   * 调用方通常据此重置到第 1 页并重取。
   */
  const onFiltersChangeRef = useRef(onFiltersChange);
  onFiltersChangeRef.current = onFiltersChange;
  const filtersNotifyMountedRef = useRef(false);
  useEffect(() => {
    if (!remoteFilters && !notifyLocalFiltersChange) return;
    if (!filtersNotifyMountedRef.current) {
      filtersNotifyMountedRef.current = true;
      return;
    }
    // 换作用域时的内部对齐（见上面的 hydration）：不是用户操作，不上抛。
    if (skipNextFiltersNotifyRef.current) {
      skipNextFiltersNotifyRef.current = false;
      return;
    }
    onFiltersChangeRef.current?.(filters);
  }, [filters, remoteFilters, notifyLocalFiltersChange]);

  useEffect(() => {
    if (!tableDisplayStateHydratedRef.current) return;
    if (skipNextSortWriteRef.current) {
      skipNextSortWriteRef.current = false;
      return;
    }
    writeJson(sortStorageKey, sortState);
  }, [sortState, sortStorageKey]);

  useEffect(() => {
    if (!resetDisplayStateOnMount) return;
    return () => {
      writeJson(filtersStorageKey, {});
      writeJson(sortStorageKey, null);
    };
  }, [filtersStorageKey, resetDisplayStateOnMount, sortStorageKey]);

  useEffect(() => {
    return () => clearPendingHeaderSortClick();
  }, [clearPendingHeaderSortClick]);

  useEffect(() => {
    return () => {
      resizeCleanupRef.current?.();
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
    };
  }, []);

  useEffect(() => {
    if (resetKey == null) return;
    if (lastResetKeyRef.current === resetKey) return;
    lastResetKeyRef.current = resetKey;
    // 只清「还没提交的表头单击」。
    // 排序和筛选跟 storageKey 走，翻页或切数据集时不得写空 localStorage。
    //
    // 这里刻意**不关**已打开的筛选弹层，也刻意**不清**表头点击记忆：
    // resetKey 在每次筛选/排序/翻页后都会变，关弹层会让「勾选即生效」变成
    // 「勾一下就没了」，也会把慢双击刚打开的弹层立刻关掉（2026-11-27 实测）；
    // 清点击记忆则会让跨过一次数据重载的第二下点击认不出第一下。
    clearPendingHeaderSortClick();
  }, [clearPendingHeaderSortClick, resetKey]);

  // 量宽度必须在首帧绘制**之前**完成：用 useEffect 会先按保底宽度画一遍，再整表重渲染成容器宽，
  // 打开视图时就会看到「表格先缩着、过一会才撑满」。useLayoutEffect 在 paint 前同步量完并重渲染。
  useLayoutEffect(() => {
    const node = viewportRef.current;
    if (!node) return;
    const update = () => {
      setViewportWidth(Math.floor(node.clientWidth));
      // 表体容器恒有纵向滚动条（`overflow-y-scroll`），表头容器在它外面，必须让出同样宽度，
      // 否则两边的可视宽度差一条滚动条，列会错位。
      setScrollbarGutterWidth(Math.max(0, node.offsetWidth - node.clientWidth));
      syncHeaderToScrollLeft(node.scrollLeft);
    };
    update();
    if (typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", update);
      return () => window.removeEventListener("resize", update);
    }
    const observer = new ResizeObserver(update);
    observer.observe(node);
    return () => observer.disconnect();
  }, [syncHeaderToScrollLeft]);

  useEffect(() => {
    const node = viewportRef.current;
    if (!node) return;
    const update = () => setNeedsHorizontalScroll(node.scrollWidth > node.clientWidth + HORIZONTAL_SCROLL_TOLERANCE_PX);
    update();
    if (typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", update);
      return () => window.removeEventListener("resize", update);
    }
    const observer = new ResizeObserver(update);
    observer.observe(node);
    const table = node.querySelector("table");
    if (table) observer.observe(table);
    return () => observer.disconnect();
  }, [fillHeight, hiddenKeys, minTableWidth, selectable, tableColumns, viewportWidth, rows.length]);

  const onRowsFitChangeRef = useRef(onRowsFitChange);
  /** 最近一次上报的行数：同值不上报，避免和调用方的页大小来回抖动。 */
  const lastReportedRowsFitRef = useRef<number | null>(null);
  /**
   * 「落地复核」记过账的行数：同一个行数只补测一次（见下方 rowItems.length 那条
   * 统一的补测效应）。没有它，25 → 26 → 25 这类跨 1 行的摆动会无限往返。
   */
  const landedFitRowsRef = useRef<number | null>(null);
  const rowsFitObserverTimerRef = useRef<number | null>(null);
  // 「容器还没尺寸」时的自我重试（见 measureRowsFit）：定时器 + 次数上限。
  const rowsFitRetryTimerRef = useRef<number | null>(null);
  const rowsFitRetryCountRef = useRef(0);
  const measureRowsFitRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    onRowsFitChangeRef.current = onRowsFitChange;
  }, [onRowsFitChange]);

  const measureRowsFit = useCallback(() => {
    if (!fillHeight) return;
    if (!rowSizingSynced) return;
    const report = onRowsFitChangeRef.current;
    if (!report) return;
    // 容器还没有尺寸 / 行还没渲染出来时不能就此放弃：这两种「早退」若没人再来
    // 叫一次，页数就永远停在上一次的值上（实测：打开账户时视口 clientHeight
    // 还是 0，测了一轮直接返回，之后既没有行数变化也没有 ResizeObserver 回调，
    // 表格就一直按 cookie 里的旧页大小铺满/溢出，看起来就是「自适应判断得太
    // 靠后、根本没生效」）。这里自己排一次短重试，最多 ~4 秒，拿到有效尺寸为止。
    const retry = () => {
      if (rowsFitRetryTimerRef.current != null) return;
      if (rowsFitRetryCountRef.current >= 40) return;
      rowsFitRetryCountRef.current += 1;
      rowsFitRetryTimerRef.current = window.setTimeout(() => {
        rowsFitRetryTimerRef.current = null;
        measureRowsFitRef.current?.();
      }, 100);
    };
    const viewport = viewportRef.current;
    if (!viewport || viewport.clientHeight <= 0) {
      retry();
      return;
    }
    const bodyRows = viewport.querySelectorAll<HTMLElement>("[data-advanced-table-body-row]");
    if (bodyRows.length === 0) {
      retry();
      return;
    }
    const rowHeights: number[] = [];
    for (const row of bodyRows) {
      const height = row.getBoundingClientRect().height;
      if (height <= 0) continue;
      rowHeights.push(height);
    }
    if (rowHeights.length === 0) {
      retry();
      return;
    }
    rowsFitRetryCountRef.current = 0;
    // 表头和 `summaryRowPlacement="footer"` 的汇总条都渲染在滚动容器**外面**，
    // 是高 flex 列里的兄弟节点：它们的高度本来就不含在 viewport.clientHeight 里，
    // 再减一次就是双重扣除。只有吸在视口内的 <tfoot> 汇总行同在容器内，占的是
    // 同一份高度，必须减掉。
    const summaryRowElement = viewport.querySelector<HTMLElement>("[data-advanced-table-summary-row]");
    const summaryHeight = summaryRowElement ? summaryRowElement.getBoundingClientRect().height : 0;
    // 末尾再留 1px 余量：最后一行自带的 1px 下边框不贴死视口下沿，避免逼出
    // 一根「差了不到一行」的内部滚动条。
    const available = viewport.clientHeight - summaryHeight - ROW_BORDER_HEIGHT;
    if (available <= 0) return;
    // 行的实测高度（getBoundingClientRect）已含单元格自身的 1px 下边框，每行
    // 占地就是它的高度，不能再补 +1。此前每行多算 1px、外推时再 +3px，页数系统
    // 性偏小 1~3 行，表格底部永远空着一块——「自适应」名不副实。
    let usedHeight = 0;
    let count = 0;
    for (const height of rowHeights) {
      if (usedHeight + height > available + 0.5) break;
      usedHeight += height;
      count += 1;
    }
    if (count === rowHeights.length) {
      // 当前页全部放得下（初始页大小小于视口容量）：按平均行高外推还能再放几行，
      // 免得首屏只显示 stored pageSize 那么点行、底部空一大片。混合行高下平均
      // 值会偏保守（高行把均值抬上去），落地后的复核（下面 rowItems.length 那条
      // 补测效应）会用真实行高再修一次。
      const averageRowHeight = usedHeight / rowHeights.length;
      count = Math.max(count, Math.floor((available + 0.5) / averageRowHeight));
    }
    count = Math.max(1, count);
    if (lastReportedRowsFitRef.current === count) return;
    lastReportedRowsFitRef.current = count;
    report(count);
    // `rowHeight` 变了（行高偏好加载/切换、compactRows 切换）必须重算：首帧渲染
    // 用的是 DEFAULT_ROW_HEIGHT_MODE，偏好是挂载后才同步进来的，若只算一次就会
    // 按错误行高冻结页数（实测 35px 档量出 21 行，偏好落到 31px 后能放 24 行）。
  }, [fillHeight, rowHeight, rowSizingSynced]);
  measureRowsFitRef.current = measureRowsFit;

  useEffect(() => () => {
    if (rowsFitRetryTimerRef.current != null) {
      window.clearTimeout(rowsFitRetryTimerRef.current);
      rowsFitRetryTimerRef.current = null;
    }
  }, []);

  // 自适应页数在三种时机重算：
  //  1. 挂载 / report 回调 identity 变化 —— 调用方用换一个新的 report 函数来表达
  //     "视图重开或重新选自适应"（换账户、切回自适应都会换新）；
  //  2. 行高变化 —— measureRowsFit 依赖 rowHeight：行高偏好挂载后才同步进来
  //     （首帧是 DEFAULT_ROW_HEIGHT_MODE）、用户在设置里切换、compactRows 切换，
  //     都必须重算，否则会按错误行高把页数冻结住；
  //  3. 视口高度变化（见下方 ResizeObserver）——「自适应」跟着视口走。
  // 另外「渲染行数变化」只走下面那一条统一通道，避免几条效应同时叫测量函数互相抢。
  // 刻意不跟随每次渲染：翻页、筛选、局部刷新不重算。
  usePaintEffect(() => {
    lastReportedRowsFitRef.current = null;
    landedFitRowsRef.current = null;
    measureRowsFit();
  }, [measureRowsFit, onRowsFitChange]);

  // 视口高度变化（窗口 resize、拖动分栏）后重算，防抖 250ms 等拖拽停当再量。
  // 首帧若因容器还没有尺寸而量不到，这里补测。行数没变时测量函数直接早退，
  // 不上报、不惊动调用方——所以平时的翻页 / 筛选 / 数据刷新都不会触发重算，
  // 也不会和调用方的页大小来回抖动；分栏拖过头也就每跨一行边界才更新一次。
  usePaintEffect(() => {
    if (!onRowsFitChange) return;
    const node = viewportRef.current;
    if (!node) return;
    const schedule = () => {
      if (rowsFitObserverTimerRef.current != null) window.clearTimeout(rowsFitObserverTimerRef.current);
      rowsFitObserverTimerRef.current = window.setTimeout(() => measureRowsFit(), 250);
    };
    const observer = new ResizeObserver(schedule);
    observer.observe(node);
    return () => {
      observer.disconnect();
      if (rowsFitObserverTimerRef.current != null) {
        window.clearTimeout(rowsFitObserverTimerRef.current);
        rowsFitObserverTimerRef.current = null;
      }
    };
  }, [measureRowsFit, onRowsFitChange]);

  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      const node = columnMenuRef.current;
      if (!node || !(event.target instanceof Node) || node.contains(event.target)) return;
      setMenuOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [menuOpen]);

  useEffect(() => {
    if (!columnVisibilityTriggerId) return;
    const onTrigger = (event: Event) => {
      const detail = (event as CustomEvent<ColumnMenuTriggerDetail>).detail;
      const rect = detail?.anchorRect ?? (
        document.activeElement instanceof HTMLElement
          ? document.activeElement.getBoundingClientRect()
          : null
      );
      if (rect && Number.isFinite(rect.right) && Number.isFinite(rect.bottom)) {
        setExternalColumnMenuAnchor({
          top: Math.max(8, rect.bottom ?? 8) + 4,
          right: Math.max(8, window.innerWidth - (rect.right ?? window.innerWidth - 8)),
        });
      } else {
        setExternalColumnMenuAnchor(null);
      }
      setMenuOpen(true);
    };
    window.addEventListener(columnVisibilityTriggerId, onTrigger);
    return () => window.removeEventListener(columnVisibilityTriggerId, onTrigger);
  }, [columnVisibilityTriggerId]);

  // 列顺序：用户拖过的列按 `columnOrder` 排，没拖过的列保持定义顺序跟在后面；
  // 「行操作」列永远钉在最后。渲染顺序（表头 / 表体 / 汇总条 / 列宽布局）全部
  // 由 `visibleColumns` 决定，所以只改这一处即可全表生效。
  const fullColumnOrder = useMemo(() => {
    const keys = tableColumns.map((column) => column.key).filter((key) => key !== "__row_actions");
    const known = new Set(keys);
    const stored = columnOrder.filter((key) => known.has(key));
    const missing = keys.filter((key) => !stored.includes(key));
    return [...stored, ...missing];
  }, [columnOrder, tableColumns]);
  // 拖拽会话里的 moveColumn 要走 ref 取最新顺序：调用方常传内联 columns 数组，
  // 直接依赖 fullColumnOrder 会让 moveColumn 每次渲染都换引用，拖拽中的 effect
  // 跟着反复重挂窗口监听。列序本身只在松手时变，ref 读数不会读到旧值。
  const fullColumnOrderRef = useRef(fullColumnOrder);
  fullColumnOrderRef.current = fullColumnOrder;
  const orderedColumns = useMemo(() => {
    const rank = new Map(fullColumnOrder.map((key, index) => [key, index]));
    return [...tableColumns].sort((a, b) => {
      const aActions = a.key === "__row_actions";
      const bActions = b.key === "__row_actions";
      if (aActions !== bActions) return aActions ? 1 : -1;
      return (rank.get(a.key) ?? Number.MAX_SAFE_INTEGER) - (rank.get(b.key) ?? Number.MAX_SAFE_INTEGER);
    });
  }, [fullColumnOrder, tableColumns]);
  const visibleColumns = useMemo(
    () => orderedColumns.filter((column) => (
      (!column.hideable || !hiddenKeys.has(column.key))
      && (!column.transient || transientShownKeys.has(column.key))
    )),
    [hiddenKeys, orderedColumns, transientShownKeys],
  );
  const activeFilterOtherFiltersSignature = useMemo(() => JSON.stringify(
    Object.entries(filters)
      .filter(([key, values]) => key !== activeFilterColumn && (values?.length ?? 0) > 0)
      .sort(([a], [b]) => a.localeCompare(b)),
  ), [activeFilterColumn, filters]);
  const activeFilterOtherFilters = useMemo(
    () => Object.fromEntries(JSON.parse(activeFilterOtherFiltersSignature) as Array<[string, string[]]>),
    [activeFilterOtherFiltersSignature],
  );
  const activeFilterMeta = useMemo(() => {
    const empty = {
      columnKey: null as string | null,
      options: [] as string[],
      counts: undefined as Record<string, number> | undefined,
      titles: undefined as Record<string, string> | undefined,
      searchText: undefined as Record<string, string> | undefined,
    };
    if (!activeFilterColumn) return empty;
    const column = tableColumns.find((item) => item.key === activeFilterColumn);
    if (!column?.filterText) return empty;
    if (column.filterKind === "dateRange" || column.filterKind === "numberRange" || column.filterKind === "text") {
      return empty;
    }
    // 候选值行集：分页模式下 `rows` 只是当前一页，调用方通过 `filterOptionRows`
    // 送来「时间轴范围内的整份记录」——候选值、计数、搜索文本因此都是全量口径。
    // 没送（或还没备好）时退回 `rows`，与本地模式行为一致。
    const optionRows = filterOptionRows && filterOptionRows.length > 0 ? filterOptionRows : rows;
    // 没有任何已选条件时不必逐行跑谓词（全量行集下这一步是纯浪费）。
    const hasActiveFilters = Object.keys(activeFilterOtherFilters).length > 0;
    const baseRows = showFilters && hasActiveFilters
      ? optionRows.filter((row) => rowMatchesFilters(row, tableColumns, activeFilterOtherFilters))
      : optionRows;
    const values = new Set<string>();
    const counts: Record<string, number> = {};
    const titles: Record<string, string> = {};
    const searchTextParts: Record<string, Set<string>> = {};
    for (const row of baseRows) {
      const rawValues = column.filterValues
        ? column.filterValues(row)
        : [column.filterText(row) ?? ""];
      for (const rawValue of rawValues) {
        const value = rawValue.trim() || "-";
        values.add(value);
        counts[value] = (counts[value] ?? 0) + 1;
        const title = column.filterTitle?.(row)?.trim();
        // 同一条写死规则：筛选项的 hover 与可见值一样时就不要，免得悬浮重复同一句话。
        if (title && title !== value && !titles[value]) titles[value] = title;
        const searchParts = [
          column.filterSearchText?.(row) ?? "",
          column.filterTitle?.(row) ?? "",
        ].map((item) => item.trim()).filter(Boolean);
        if (searchParts.length === 0) continue;
        searchTextParts[value] ??= new Set<string>();
        for (const item of searchParts) searchTextParts[value].add(item);
      }
    }
    return {
      columnKey: column.key,
      options: Array.from(values).sort(sortFilterValue),
      counts,
      titles,
      searchText: Object.fromEntries(
        Object.entries(searchTextParts).map(([value, parts]) => [value, Array.from(parts).join(" ")]),
      ),
    };
  }, [activeFilterColumn, activeFilterOtherFilters, filterOptionRows, rows, showFilters, tableColumns]);
  /**
   * 漏斗候选值的**打开时快照**。
   *
   * 一次筛选提交后，调用方会按新条件重取行（「全部」模式也会回填成结果集），
   * 候选值若跟着重算，刚取消勾选的那一项就从列表里消失，既没法再勾回来，也没法
   * 接着取消第二项。打开漏斗这一刻取一份快照，弹窗关掉再清空；父级异步补齐的
   * 全量候选值（`filterOptionRows`）只会让列表变大，不会被筛选结果缩小。
   */
  const [filterMetaSnapshot, setFilterMetaSnapshot] = useState<typeof activeFilterMeta | null>(null);
  useEffect(() => {
    if (!activeFilterColumn) {
      setFilterMetaSnapshot(null);
      return;
    }
    setFilterMetaSnapshot((prev) => {
      if (prev && prev.columnKey === activeFilterColumn) {
        return activeFilterMeta.options.length > prev.options.length ? activeFilterMeta : prev;
      }
      return activeFilterMeta;
    });
  }, [activeFilterColumn, activeFilterMeta]);
  const effectiveFilterMeta = filterMetaSnapshot && filterMetaSnapshot.columnKey === activeFilterColumn
    ? filterMetaSnapshot
    : activeFilterMeta;
  /**
   * 时间筛选器的滑块刻度。
   *
   * 只要调用方接管了边界（`dateRangeBounds` 不是 `undefined`，哪怕现在是 `null`
   * 表示「服务端还没给」），就一律以它为准，绝不退回用 `rows` 推导：分页模式下
   * `rows` 只有当前一页，推导出来的时间轴只有几天，手感就是「范围被钉死、想选回
   * 全部却拉不到」—— 这跟 ADT 自己怎么翻页、怎么筛选毫无关系。
   */
  const effectiveDateRangeBounds = useMemo(() => {
    if (dateRangeBounds?.min && dateRangeBounds?.max) return dateRangeBounds;
    if (dateRangeBounds !== undefined) return null;
    const dateColumn = tableColumns.find((column) => column.filterKind === "dateRange" && column.filterText);
    if (!dateColumn?.filterText) return null;
    let min = "";
    let max = "";
    for (const row of rows) {
      const match = String(dateColumn.filterText(row) ?? "").match(/^\d{4}-\d{2}-\d{2}/);
      if (!match) continue;
      const ymd = match[0];
      if (!min || ymd < min) min = ymd;
      if (!max || ymd > max) max = ymd;
    }
    return min && max && max > min ? { min, max } : null;
  }, [dateRangeBounds, rows, tableColumns]);
  // 时间范围是独立状态：受控时以父层为准（父层负责按范围重取数据），非受控时内部自管。
  const [innerDateRange, setInnerDateRange] = useState(() => initialDateRange ?? { from: "", to: "" });
  const activeDateRange = dateRange ?? innerDateRange;
  const hasActiveDateRange = !!(activeDateRange.from || activeDateRange.to);
  const applyDateRange = (next: { from: string; to: string }) => {
    setInnerDateRange(next);
    onDateRangeChange?.(next);
  };
  /**
   * 本地模式下先把行裁到时间范围内。
   *
   * 服务端模式已经由 SQL 下推，不能再筛一遍（会变成页内二次筛选）；本地模式
   * （如明细分页视图）在这里生效，同时父层也会按同一范围重取，两处结果一致。
   */
  const rowsInDateRange = useMemo(() => {
    // 服务端分页与「全部」结果集都已由父层按同一范围取回，不在浏览器重复裁剪。
    if (remoteFilters || !hasActiveDateRange) return rows;
    const column = tableColumns.find((item) => item.key === dateRangeColumnKey);
    const readText = column?.filterText;
    if (!readText) return rows;
    const { from, to } = activeDateRange;
    return rows.filter((row) => {
      const ymd = String(readText(row) ?? "").match(/^\d{4}-\d{2}-\d{2}/)?.[0] ?? "";
      if (!ymd) return false;
      if (from && ymd < from) return false;
      if (to && ymd > to) return false;
      return true;
    });
  }, [activeDateRange, dateRangeColumnKey, hasActiveDateRange, remoteFilters, rows, tableColumns]);
  const filteredRows = useMemo(() => {
    const scoped = rowsInDateRange;
    if (!showFilters) return scoped;
    // 服务端筛选模式：行已经是服务端按同一批条件筛过的结果，再本地筛一次会把
    // 当前页再切碎（而且页是服务端按筛选后总数切的，本地一筛就空）。
    if (remoteFilters) return scoped;
    if (filterRows) return filterRows(scoped, filters, tableColumns);
    const activeFilters = Object.entries(filters).filter(([, values]) => (values?.length ?? 0) > 0);
    if (activeFilters.length === 0) return scoped;
    return scoped.filter((row) => rowMatchesFilters(row, tableColumns, filters));
  }, [dateRangeColumnKey, filterRows, filters, remoteFilters, rows, rowsInDateRange, showFilters, tableColumns]);

  const orderedRows = useMemo(() => {
    const activeSort = sortState ?? defaultSort ?? null;
    if (!sortable || !activeSort) return filteredRows;
    // 双重排序：主键 + 次级键。此时每一级都读 sortValueCoarse（若该列提供）——
    // 日期列借它只取「日期」，从而让次级列决定同一天内的先后。单列排序不受影响。
    const dual = !!activeSort.secondary;
    // 比较单个级别，返回 -1 / 0 / 1；0 表示这一级相等，交给下一级（或原始行序）决出。
    // 空值恒沉底，与单列排序一致，且不受升/降方向影响。
    const compareLevel = (a: T, b: T, key: string, direction: "asc" | "desc"): number => {
      const column = tableColumns.find((item) => item.key === key);
      const readValue = (dual ? column?.sortValueCoarse : undefined) ?? column?.sortValue ?? column?.filterText;
      if (!readValue) return 0;
      const av = readValue(a);
      const bv = readValue(b);
      const aEmpty = av == null || av === "";
      const bEmpty = bv == null || bv === "";
      if (aEmpty && bEmpty) return 0;
      if (aEmpty) return 1;
      if (bEmpty) return -1;
      const compared = typeof av === "number" && typeof bv === "number"
        ? av - bv
        : String(av).localeCompare(String(bv), "zh-CN", { numeric: true });
      if (compared === 0) return 0;
      return direction === "asc" ? compared : -compared;
    };
    const sortByColumns = (source: T[]): T[] => source
      .map((row, index) => ({ row, index }))
      .sort((a, b) => {
        const primary = compareLevel(a.row, b.row, activeSort.key, activeSort.direction);
        if (primary !== 0) return primary;
        if (activeSort.secondary) {
          const secondary = compareLevel(a.row, b.row, activeSort.secondary.key, activeSort.secondary.direction);
          if (secondary !== 0) return secondary;
        }
        return a.index - b.index;
      })
      .map((item) => item.row);
    let sortedRows: T[] = filteredRows;
    if (sortRows && !dual) {
      // 单列排序：调用方可用 sortRows 完全接管（如明细日期列的规范比较器）。
      // 双重排序时必须走通用比较器：自定义比较器往往给出全序、没有相等项，
      // 次级键根本没有机会生效；也需要 sortValueCoarse 的「日期-only」口径。
      const customRows = sortRows(filteredRows, activeSort, tableColumns);
      sortedRows = customRows ?? sortByColumns(filteredRows);
    } else {
      sortedRows = sortByColumns(filteredRows);
    }
    if (!rowSortGroupKey) return sortedRows;
    // 分组行（如合并还款的汇总行 + 展开子行）整组跟着组内首条的行序走，
    // 组内顺序沿用调用方传入的行序，避免按金额 / 时间排序时父子分家。
    const groups = new Map<string, T[]>();
    for (const row of filteredRows) {
      const key = rowSortGroupKey(row);
      if (!key) continue;
      const bucket = groups.get(key);
      if (bucket) bucket.push(row);
      else groups.set(key, [row]);
    }
    const emitted = new Set<string>();
    const result: T[] = [];
    for (const row of sortedRows) {
      const key = rowSortGroupKey(row);
      if (!key) {
        result.push(row);
        continue;
      }
      if (emitted.has(key)) continue;
      emitted.add(key);
      result.push(...(groups.get(key) ?? [row]));
    }
    return result;
  }, [defaultSort, filteredRows, rowSortGroupKey, sortRows, sortState, sortable, tableColumns]);
  const orderedRowsRef = useRef(orderedRows);
  useEffect(() => {
    const changed = orderedRowsRef.current !== orderedRows;
    orderedRowsRef.current = orderedRows;
    if (!changed) return;
    onDisplayRowsChange?.(orderedRows);
  }, [onDisplayRowsChange, orderedRows]);
  const hasPagination = paginationPage != null && !!paginationOnPageChange;
  const pageSize = paginationAll ? Math.max(1, orderedRows.length) : paginationPageSize && paginationPageSize > 0 ? paginationPageSize : orderedRows.length || 1;
  const pageCount = paginationAll ? 1 : Math.max(1, Math.ceil(orderedRows.length / pageSize));
  const currentPage = paginationAll ? 1 : Math.min(Math.max(1, paginationPage ?? 1), pageCount);
  const pageStartIndex = hasPagination ? (currentPage - 1) * pageSize : 0;
  const paginatedRows = useMemo(
    () => hasPagination ? orderedRows.slice(pageStartIndex, pageStartIndex + pageSize) : orderedRows,
    [hasPagination, orderedRows, pageSize, pageStartIndex],
  );
  useEffect(() => {
    paginationOnRowCountChange?.(orderedRows.length);
  }, [orderedRows.length, paginationOnRowCountChange]);
  useEffect(() => {
    if (paginationPage == null || !paginationOnPageChange) return;
    if (paginationPage !== currentPage) paginationOnPageChange(currentPage);
  }, [currentPage, paginationOnPageChange, paginationPage]);
  const allRowKeys = useMemo(() => orderedRows.map((row, index) => rowKey(row, index)), [orderedRows, rowKey]);
  // 排序只决定「怎么看」，不该决定「能不能拖」。落点提示用的是显示顺序，但
  // `onRowReorder` 的 before / after 是相对调用方的 `rows` 原顺序落位的；日期升序
  // 这类排序会把当天的整段顺序完全倒过来，同一个「放到目标上方」在原数组里其实是
  // 「放到目标之后」——不翻这一下，松手后行会落到相反的一侧。
  const resolveRawDropPosition = useCallback((
    sourceKey: string,
    targetKey: string,
    position: AdvancedDataTableDropPosition,
  ): AdvancedDataTableDropPosition => {
    // Look up just the two endpoints on drop, not two whole maps on each edit.
    if (orderedRows === rows) return position;
    const sourceDisplay = allRowKeys.indexOf(sourceKey);
    const targetDisplay = allRowKeys.indexOf(targetKey);
    const sourceRaw = rows.findIndex((row, index) => rowKey(row, index) === sourceKey);
    const targetRaw = rows.findIndex((row, index) => rowKey(row, index) === targetKey);
    if (sourceDisplay < 0 || targetDisplay < 0 || sourceRaw < 0 || targetRaw < 0) return position;
    const inverted = (sourceDisplay > targetDisplay) !== (sourceRaw > targetRaw);
    if (!inverted) return position;
    return position === "before" ? "after" : "before";
  }, [allRowKeys, orderedRows, rowKey, rows]);
  const rowItems = useMemo(
    () => paginatedRows.map((row, index) => {
      const globalIndex = pageStartIndex + index;
      return { row, index: globalIndex, key: rowKey(row, globalIndex) };
    }),
    [pageStartIndex, paginatedRows, rowKey],
  );
  const displayRowItems = useMemo(() => {
    if (!draggedRowKey || !dragTarget) return rowItems;
    return reorderRowItems(rowItems, draggedRowKey, dragTarget.key, dragTarget.position);
  }, [dragTarget, draggedRowKey, rowItems]);
  // 自适应行数的**唯一**「行数变化」通道。这里同时承担两件事：
  //
  //  1. 首帧还没成功上报过（`reported == null`）：异步数据到位时渲染行数从 0 变起来，
  //     补测一次。
  //  2. 页大小「落地」后再复核一次：上报值一旦被调用方接受，表格渲染的行数就等于它
  //     （`rowItems.length === lastReportedRowsFitRef`）。此刻重量一遍几乎不花钱
  //     （同值直接早退），却能兜住「上报时视口还不是最终高度」这类一次性偏差 ——
  //     实测表现就是「打开账户只铺 28 行、底部留一大片，重新选一次『自适应』才填满」：
  //     手动切换会换一个新的 report identity 强制重测，而这条自动路径补了视图重开那一次。
  //     外推值（首帧按平均行高估的容量、那时视口可能还是整屏高度）也在这里收敛：
  //     它落地后渲染行数等于上报值，用真实行高再量一遍即可。
  //
  // 只复核「新落实的行数」一次（`landedFitRowsRef` 记账），翻页 / 刷新拿到同样行数时
  // 直接跳过，不会和调用方的页大小来回抖动。
  //
  // 依赖必须是**真实渲染出来的行数**（`rowItems.length`），不是 `rows.length`：
  // 走表格内置分页的那几张表（基金 / 存款 / 房产 / 国债 / 持仓）传入的是整份数据，
  // 渲染行数还受 pageSize 与页码裁剪；明细这类调用方自己切好的两种口径才相等。
  usePaintEffect(() => {
    const reported = lastReportedRowsFitRef.current;
    if (reported == null) {
      measureRowsFit();
      return;
    }
    if (rowItems.length !== reported) return;
    if (landedFitRowsRef.current === rowItems.length) return;
    landedFitRowsRef.current = rowItems.length;
    measureRowsFit();
  }, [measureRowsFit, rowItems.length]);
  const rowBackgroundClassByKey = useMemo(() => {
    const classByKey = new Map<string, string>();
    if (!rowBackgroundEnabled || !rowBackgroundGroupKey) return classByKey;
    let currentGroupKey = "";
    let groupIndex = -1;
    let rowInGroupIndex = 0;
    for (const { row, index, key } of displayRowItems) {
      const groupKey = String(rowBackgroundGroupKey(row, index) ?? "");
      if (!groupKey) continue;
      if (groupKey !== currentGroupKey) {
        currentGroupKey = groupKey;
        groupIndex += 1;
        rowInGroupIndex = 0;
      }
      classByKey.set(key, groupedRowBackgroundClass(groupIndex, rowInGroupIndex));
      rowInGroupIndex += 1;
    }
    return classByKey;
  }, [displayRowItems, rowBackgroundEnabled, rowBackgroundGroupKey]);

  const shouldVirtualizeRows = displayRowItems.length > ROW_VIRTUALIZATION_THRESHOLD;
  // TanStack Virtual intentionally returns imperative helpers; keep it isolated here.
  // eslint-disable-next-line react-hooks/incompatible-library
  const rowVirtualizer = useVirtualizer({
    count: shouldVirtualizeRows ? displayRowItems.length : 0,
    getScrollElement: () => viewportRef.current,
    estimateSize: () => rowHeight,
    overscan: 12,
  });
  const virtualRows = rowVirtualizer.getVirtualItems();
  const renderedRowItems = shouldVirtualizeRows
    ? virtualRows.map((virtualRow) => ({
        item: displayRowItems[virtualRow.index],
        displayIndex: virtualRow.index,
        virtualRow,
      })).filter((entry): entry is { item: RowItem<T>; displayIndex: number; virtualRow: (typeof virtualRows)[number] } => !!entry.item)
    : displayRowItems.map((item, displayIndex) => ({ item, displayIndex, virtualRow: null }));
  const selectableRowKeys = useMemo(
    () => selectAllScope === "renderedRows"
      ? displayRowItems.filter(({ row, index }) => rowSelectable?.(row, index) ?? true).map(({ key }) => key)
      : rowSelectable ? rowItems.filter(({ row, index }) => rowSelectable(row, index)).map(({ key }) => key) : allRowKeys,
    [allRowKeys, displayRowItems, rowItems, rowSelectable, selectAllScope],
  );
  // 全选优先集：selectAllPreferred 命中的行；一行都不命中时全选退化为全部可勾选行
  const preferredSelectableKeys = useMemo(
    () => {
      if (!selectAllPreferred) return selectableRowKeys;
      const rowByKey = new Map((selectAllScope === "renderedRows" ? displayRowItems : rowItems)
        .map((item) => [item.key, item] as const));
      const preferred = selectableRowKeys.filter((key) => {
        const entry = rowByKey.get(key);
        return entry ? selectAllPreferred(entry.row, entry.index) : false;
      });
      return preferred.length > 0 ? preferred : selectableRowKeys;
    },
    [displayRowItems, rowItems, selectAllPreferred, selectableRowKeys, selectAllScope],
  );
  const preferredSelectableKeySet = useMemo(() => new Set(preferredSelectableKeys), [preferredSelectableKeys]);
  const selectableRowKeySet = useMemo(() => new Set(selectableRowKeys), [selectableRowKeys]);
  const selectedSelectableKeys = useMemo(() => {
    if (!selectable || effectiveSelectedKeys.size === 0) return new Set<string>();
    const next = new Set<string>();
    for (const key of effectiveSelectedKeys) {
      if (selectableRowKeySet.has(key)) next.add(key);
    }
    return next;
  }, [effectiveSelectedKeys, selectable, selectableRowKeySet]);
  const virtualPaddingTop = shouldVirtualizeRows ? virtualRows[0]?.start ?? 0 : 0;
  const virtualPaddingBottom = shouldVirtualizeRows
    ? Math.max(0, rowVirtualizer.getTotalSize() - (virtualRows[virtualRows.length - 1]?.end ?? 0))
    : 0;

  const scrollAnchorRequest = scrollToRowKey ? `${scrollToRowKey}:${scrollToRowRequestId ?? 0}` : null;
  const scrolledAnchorRequestRef = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (!scrollToRowKey) {
      scrolledAnchorRequestRef.current = null;
      return;
    }
    // Scroll once per request; later row-data refreshes must not yank the viewport back.
    if (scrolledAnchorRequestRef.current === scrollAnchorRequest) return;
    const targetIndex = displayRowItems.findIndex((item) => item.key === scrollToRowKey);
    if (targetIndex < 0) return;
    scrolledAnchorRequestRef.current = scrollAnchorRequest;
    const viewport = viewportRef.current;
    if (shouldVirtualizeRows) {
      rowVirtualizer.scrollToIndex(targetIndex, { align: "center" });
      // Dynamic row measurement can leave the estimate-based scroll off; fine-tune once the row is mounted.
      const frame = window.requestAnimationFrame(() => {
        const target = viewport?.querySelector<HTMLElement>(`[data-advanced-row-key="${CSS.escape(scrollToRowKey)}"]`);
        if (viewport && target) scrollViewportToRowCenter(viewport, target);
      });
      return () => window.cancelAnimationFrame(frame);
    }
    const target = viewport?.querySelector<HTMLElement>(`[data-advanced-row-key="${CSS.escape(scrollToRowKey)}"]`);
    if (viewport && target) scrollViewportToRowCenter(viewport, target);
  }, [displayRowItems, rowVirtualizer, scrollAnchorRequest, scrollToRowKey, shouldVirtualizeRows]);

  /** 活动行在**当前显示行**里的下标；行被筛选/翻页挤掉时回落成 -1（没有活动行）。 */
  const activeRowIndex = useMemo(
    () => (activeRowKey ? displayRowItems.findIndex((item) => item.key === activeRowKey) : -1),
    [activeRowKey, displayRowItems],
  );
  /**
   * 指针刚按下的行键。
   *
   * 行内没有可聚焦元素，鼠标按在行上时浏览器会把焦点给到表体容器自己，
   * `focusin` 若在这里默认落「第一行」，`useLayoutEffect` 就会把视口滚回顶部
   * （虚拟列表 `scrollToIndex(0)`）—— 抬手时指针下面已经不是原来那一行，
   * 浏览器补发的 click 落到 TBODY 空白上，行点击彻底丢失。
   * 用户看到的就是「点某个账户行，光标跳到第一行且没选中」（2026-11-17 报的
   * 往来款「点毕蕾跳到姜爷爷」）。按刚按下的那一行落高亮即可。
   */
  const pointerDownRowKeyRef = useRef<string | null>(null);
  /**
   * 这次按下是不是按在「不要行高亮」的单元格上（见 `ROW_HIGHLIGHT_SKIP_ATTR`）。
   *
   * 光标交给这些单元格里的输入控件时只解一次，别影响之后用 Tab 回表体的高亮起点。
   */
  const pointerDownSkipsRowHighlightRef = useRef(false);
  /** 键盘走到哪一行就把它拉进视口；同一个活动行只滚一次，数据刷新不会把视口拽回去。 */
  const scrolledActiveRowKeyRef = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (!activeRowKey) {
      scrolledActiveRowKeyRef.current = null;
      return;
    }
    if (scrolledActiveRowKeyRef.current === activeRowKey) return;
    if (activeRowIndex < 0) return;
    scrolledActiveRowKeyRef.current = activeRowKey;
    if (shouldVirtualizeRows) {
      rowVirtualizer.scrollToIndex(activeRowIndex, { align: "auto" });
      return;
    }
    const viewport = viewportRef.current;
    if (!viewport) return;
    const target = viewport.querySelector<HTMLElement>(`[data-advanced-row-key="${CSS.escape(activeRowKey)}"]`);
    if (target) scrollViewportToRowNearest(viewport, target);
  }, [activeRowIndex, activeRowKey, rowVirtualizer, shouldVirtualizeRows]);

  /**
   * 键盘翻页（PageUp/PageDown）后把活动行落到新页：往后翻落在首行、往前翻落在末行，
   * 这样连按 PageDown 就是「一页一页往下走」，活动行不会停在上一页被裁掉的行上。
   * 页码在调用方手里，所以必须等新页的行真正渲染出来：内置分页看页码，外部翻页
   * 看行的首尾键是否真的换了。条件不满足就继续等，中途改筛选/刷新数据不会被误触发。
   */
  useEffect(() => {
    const pending = pendingPageLandingRef.current;
    if (!pending || displayRowItems.length === 0) return;
    const firstKey = displayRowItems[0].key;
    const lastKey = displayRowItems[displayRowItems.length - 1].key;
    if (pending.page != null) {
      if (currentPage !== pending.page) return;
    } else if (firstKey === pending.beforeFirstKey && lastKey === pending.beforeLastKey) {
      // 调用方还没换掉这一页的行（请求还在路上），等它回来。
      return;
    }
    pendingPageLandingRef.current = null;
    setActiveRowKey(pending.landing === "first" ? firstKey : lastKey);
  }, [currentPage, displayRowItems]);

  /**
   * 焦点进出表体用**原生** focusin / focusout 跟踪。
   *
   * 不用 React 的 `onFocus` / `onBlur`：本项目的 React 19.2 + Next 16 dev 下
   * `focusin` 能一路冒泡到 document（原生监听可见），却不会进 `onFocus`（同一元素上的
   * `onClick` / `onKeyDown` 都正常），实测键盘焦点进表后高亮永远不出现。原生监听对
   * 这件事只需要「焦点在不在容器里」，不依赖 React 的事件委托，dev 与生产一致。
   */
  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    const markFocused = (target: EventTarget | null) => {
      // 单元格里的就地编辑控件（如账单页金额格）带了这个标记：焦点进来只是「在输入框里」，
      // 不该把整行点亮，还要顺手撤掉点行时留下的蓝色行框。
      if (target instanceof Element && target.closest(`[${ROW_HIGHLIGHT_SKIP_ATTR}]`)) {
        pointerDownSkipsRowHighlightRef.current = false;
        setActiveRowKey(null);
        return;
      }
      if (pointerDownSkipsRowHighlightRef.current) {
        // 同一次点击：先按在跳过行高亮的单元格上、焦点被表体容器拿走，别给这一行落高亮。
        pointerDownSkipsRowHighlightRef.current = false;
        setActiveRowKey(null);
        return;
      }
      setTableViewportFocused(true);
      // 焦点落在行内的按钮 / 输入框上时只标记「表内有焦点」，不动活动行。
      if (target !== viewport) return;
      // 鼠标按在行上时，浏览器把焦点交给表体容器自己：活动行必须按刚按下的那一行落，
      // 不能默认第一行，否则视口被滚回顶部、这次 click 也会丢失（见 pointerDownRowKeyRef）。
      const pressedRowKey = pointerDownRowKeyRef.current;
      // 只服务这一次点击，别让它影响之后用 Tab 回到表体时的高亮起点。
      pointerDownRowKeyRef.current = null;
      // 用 Tab 进来时先给一行落高亮，用户立刻知道方向键会从这里开始走。
      const firstRowKey = viewport.querySelector<HTMLElement>("[data-advanced-row-key]")?.dataset.advancedRowKey ?? null;
      setActiveRowKey((current) => current ?? pressedRowKey ?? firstRowKey);
    };
    /** 捕获阶段记下按在哪一行：`focusin` 由这次 mousedown 的默认动作触发，冒泡阶段的 React 处理器来不及。 */
    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target instanceof Element ? event.target : null;
      pointerDownSkipsRowHighlightRef.current = Boolean(target?.closest(`[${ROW_HIGHLIGHT_SKIP_ATTR}]`));
      const rowElement = target?.closest<HTMLElement>("[data-advanced-row-key]") ?? null;
      pointerDownRowKeyRef.current = rowElement?.dataset.advancedRowKey ?? null;
    };
    const handleFocusIn = (event: FocusEvent) => markFocused(event.target);
    const handleFocusOut = (event: FocusEvent) => {
      const next = event.relatedTarget;
      // 焦点只是走进行内的按钮 / 勾选框时，表格仍然「在焦点内」，高亮别闪掉。
      if (next instanceof Node && viewport.contains(next)) return;
      setTableViewportFocused(false);
      keyboardSelectionAnchorRef.current = null;
      pointerDownSkipsRowHighlightRef.current = false;
    };
    viewport.addEventListener("focusin", handleFocusIn);
    viewport.addEventListener("focusout", handleFocusOut);
    viewport.addEventListener("mousedown", handlePointerDown, true);
    // 挂载时焦点已经在表里（页面刷新后浏览器恢复焦点、或水合晚于用户 Tab）：
    // focusin 那次已经错过了，这里按当前 activeElement 补一次初始化。
    if (viewport.contains(document.activeElement)) markFocused(document.activeElement);
    return () => {
      viewport.removeEventListener("focusin", handleFocusIn);
      viewport.removeEventListener("focusout", handleFocusOut);
      viewport.removeEventListener("mousedown", handlePointerDown, true);
    };
  }, []);

  /**
   * 拖列宽时要不要允许整表变宽（横向滚动条留着）。
   *
   * 默认（`resizeGrowsTable=false`）的语义是「表格永远铺满卡片、不产生滚动条」：拖宽一列
   * 从右侧列借宽度，松手再把总和截回可用宽度。这对本来就装得下的小表是对的，但对列多的表
   * （报表下钻 12 列 ≈1780px、卡片才 935px）是灾难——它本来就必须横向滚动，一旦落盘过列宽，
   * layout 会把整表压缩回 935px，用户看到的就是「怎么拉都拉不大，松手缩回没有滚动条的宽度」。
   *
   * 判据用「列定义声明宽度之和 / minTableWidth」这类与 `columnWidths` 无关的量，
   * 落盘前后稳定，不会被拖拽自己改掉。
   */
  const resizeGrowsTableEffective = useMemo(() => {
    if (resizeGrowsTable) return true;
    if (viewportWidth <= 0) return false;
    const controlWidth = selectable
      ? (draggableRows ? SELECT_CONTROL_WIDTH_WITH_DRAG : SELECT_CONTROL_WIDTH)
      : (draggableRows ? ROW_DRAG_CONTROL_WIDTH : 0);
    const declaredColumnsTotal = visibleColumns.reduce(
      (sum, column) => sum + Math.max(column.minWidth ?? 52, column.width),
      0,
    );
    return Math.max(minTableWidth ?? 0, controlWidth + declaredColumnsTotal) > viewportWidth;
  }, [draggableRows, minTableWidth, resizeGrowsTable, selectable, viewportWidth, visibleColumns]);

  const layout = useMemo(() => {
    const controlWidth = selectable
      ? (draggableRows ? SELECT_CONTROL_WIDTH_WITH_DRAG : SELECT_CONTROL_WIDTH)
      : (draggableRows ? ROW_DRAG_CONTROL_WIDTH : 0);
    const baseWidths = visibleColumns.map((column) => {
      const saved = columnWidths[column.key];
      const defaultMinWidth = column.minWidth ?? 52;
      const resizeMinWidth = resolveResizeMinWidth(column);
      const hasSavedWidth = Number.isFinite(saved);
      const preferredWidth = hasSavedWidth
        ? Math.max(resizeMinWidth, saved)
        : Math.max(defaultMinWidth, column.width);
      // 历史落盘的过窄宽度（旧拖拽下限 52px 留下的值）一律被 preferredWidth 抬回
      // 最小列宽；这里不再为「用户拖得比 minWidth 还窄」保留第二套下限。
      const minWidth = defaultMinWidth;
      return { key: column.key, minWidth, resizeMinWidth, preferredWidth } as const;
    });
    const minColumnsTotal = baseWidths.reduce((sum, column) => sum + column.minWidth, 0);
    const basePreferredColumnsTotal = baseWidths.reduce((sum, column) => sum + column.preferredWidth, 0);
    const basePreferredTotal = controlWidth + basePreferredColumnsTotal;
    const preferredTotal = Math.max(minTableWidth ?? 0, basePreferredTotal);
    const preferredScale =
      basePreferredColumnsTotal > 0 && preferredTotal > basePreferredTotal
        ? Math.max(0, preferredTotal - controlWidth) / basePreferredColumnsTotal
        : 1;
    const preferredWidths = baseWidths.map((column) => ({
      ...column,
      preferredWidth: Math.max(column.minWidth, column.preferredWidth * preferredScale),
    }));
    const preferredColumnsTotal = preferredWidths.reduce((sum, column) => sum + column.preferredWidth, 0);
    const minTotal = controlWidth + minColumnsTotal;
    const availableWidth = viewportWidth || preferredTotal;
    const hasManualWidths = Object.keys(columnWidths).length > 0;

    if (resizeSession) {
      const frame = computeResizeFrame(
        baseWidths,
        resizeSession.baseWidths,
        resizeSession.key,
        resizeSession.width,
        Math.max(0, availableWidth - controlWidth),
        { growTable: resizeGrowsTableEffective },
      );
      return { tableWidth: controlWidth + frame.columnsTotal, controlWidth, colWidths: frame.colWidths };
    }

    if (!hasManualWidths && availableWidth >= controlWidth + preferredColumnsTotal) {
      const availableColumnWidth = Math.max(0, availableWidth - controlWidth);
      const growScale = preferredColumnsTotal > 0 ? availableColumnWidth / preferredColumnsTotal : 1;
      return {
        tableWidth: availableWidth,
        controlWidth,
        colWidths: Object.fromEntries(
          preferredWidths.map((column) => [column.key, column.preferredWidth * growScale]),
        ),
      };
    }

    if (hasManualWidths) {
      const availableColumnWidth = Math.max(0, availableWidth - controlWidth);
      if (basePreferredColumnsTotal <= availableColumnWidth) {
        // 手动列宽只冻结列之间的相对比例，整表仍要按容器宽度铺满：总和装得下时等比放大到
        // availableWidth，否则只要落盘过一次列宽（明细表还会把旧 key 的列宽迁移到每个账户），
        // 表格就永久比卡片窄一截。松手落盘的总和本来就贴着可用列宽，放大系数≈1，不会回弹。
        const growScale = basePreferredColumnsTotal > 0 ? availableColumnWidth / basePreferredColumnsTotal : 1;
        return {
          tableWidth: availableWidth,
          controlWidth,
          colWidths: Object.fromEntries(
            baseWidths.map((column) => [column.key, column.preferredWidth * growScale]),
          ),
        };
      }
      if (resizeGrowsTableEffective) {
        // 「不限制总宽度」：落盘的列宽原样渲染，整表比容器宽就横向滚动。
        // 不压缩回来，否则用户刚拖宽的列下一帧又被挤回原样。
        return {
          tableWidth: controlWidth + basePreferredColumnsTotal,
          controlWidth,
          colWidths: Object.fromEntries(
            baseWidths.map((column) => [column.key, column.preferredWidth]),
          ),
        };
      }
      // 装不下（窗口变窄或手动调宽）就等比压缩到容器内，且不低于最小列宽；
      // 只有全压到最小列宽仍放不下时才出现横向滚动条。
      // 注意：能走到这里说明这张表没有「天生超宽」（否则上面 growTable 分支已接管），
      // 压缩回容器宽是这类小表的既有约定，不要删。
      const colWidths = distributeByWeight(
        baseWidths.map((column) => ({ key: column.key, weight: column.preferredWidth, min: column.minWidth })),
        availableColumnWidth,
      );
      const columnsTotal = Object.values(colWidths).reduce((sum, width) => sum + width, 0);
      return { tableWidth: controlWidth + columnsTotal, controlWidth, colWidths };
    }

    if (!hasManualWidths && availableWidth >= minTotal) {
      const availableColumnWidth = Math.max(0, availableWidth - controlWidth);
      const shrinkNeeded = Math.max(0, preferredColumnsTotal - availableColumnWidth);
      const shrinkCapacity = preferredWidths.reduce(
        (sum, column) => sum + Math.max(0, column.preferredWidth - column.minWidth),
        0,
      );
      return {
        tableWidth: availableWidth,
        controlWidth,
        colWidths: Object.fromEntries(
          preferredWidths.map((column) => {
            if (shrinkCapacity <= 0) return [column.key, column.minWidth];
            const capacity = Math.max(0, column.preferredWidth - column.minWidth);
            return [column.key, column.preferredWidth - shrinkNeeded * (capacity / shrinkCapacity)];
          }),
        ),
      };
    }

    return {
      tableWidth: Math.max(minTableWidth ?? 0, controlWidth + basePreferredColumnsTotal),
      controlWidth,
      colWidths: Object.fromEntries(baseWidths.map((column) => [column.key, column.preferredWidth])),
    };
  }, [
    columnWidths,
    draggableRows,
    minTableWidth,
    resizeGrowsTableEffective,
    resizeSession,
    selectable,
    viewportWidth,
    visibleColumns,
  ]);

  const setSelection = useCallback((next: Set<string>) => {
    if (onSelectionChange) onSelectionChange(next);
    else setInternalSelectedKeys(next);
  }, [onSelectionChange]);

  useLayoutEffect(() => {
    if (!selectable || effectiveSelectedKeys.size === 0) return;
    let needsPrune = false;
    for (const key of effectiveSelectedKeys) {
      if (!selectableRowKeySet.has(key)) {
        needsPrune = true;
        break;
      }
    }
    if (!needsPrune) return;
    const next = new Set<string>();
    for (const key of effectiveSelectedKeys) {
      if (selectableRowKeySet.has(key)) next.add(key);
    }
    setSelection(next);
  }, [effectiveSelectedKeys, selectable, selectableRowKeySet, setSelection]);

  const beginResize = useCallback((event: ReactMouseEvent, column: AdvancedDataTableColumn<T>) => {
    event.preventDefault();
    event.stopPropagation();
    resizeCleanupRef.current?.();
    const minWidth = resolveResizeMinWidth(column);
    const startX = event.clientX;
    const startWidth = layout.colWidths[column.key] ?? columnWidths[column.key] ?? column.width;
    // 整表列宽的落盘依据：可见列顺序 + 拖拽开始时的实际宽度（与 layout 预览用的是同一份快照）。
    const frameColumns: ResizeFrameColumn[] = visibleColumns.map((item) => ({
      key: item.key,
      resizeMinWidth: resolveResizeMinWidth(item),
    }));
    const availableColumnWidth = Math.max(0, (viewportWidth || layout.tableWidth) - layout.controlWidth);
    setResizeSession({ key: column.key, width: startWidth, baseWidths: layout.colWidths });
    const updateResizeGuide = (clientX: number) => {
      const viewportRect = viewportRef.current?.getBoundingClientRect();
      if (!viewportRect) return;
      // 拖拽辅助线要从表头上沿画起：表头在滚动容器之外，单独把它并进来。
      const headerRect = headerInnerRef.current?.parentElement?.getBoundingClientRect();
      const top = headerRect ? Math.min(headerRect.top, viewportRect.top) : viewportRect.top;
      setResizeGuide({ x: clientX, top, height: viewportRect.bottom - top });
    };
    // 被拖的那一格：拉宽时如果它的右边缘越过了可视区，要让滚动跟上（见 onMove）。
    const resizeCell = (event.currentTarget as HTMLElement | null)?.closest("th") ?? null;
    /** 被拖列右边缘超出「真正看得见」的右边界多少（>0 表示有看不见的新增宽度）。 */
    const rightOverflow = () => {
      const viewport = viewportRef.current;
      if (!viewport || !resizeCell) return 0;
      let visibleRight = viewport.getBoundingClientRect().left + viewport.clientLeft + viewport.clientWidth;
      // 钉住的列压在最右边，它盖住的那 128px 其实看不见；否则最后一列永远「没超过边界」，不会跟随。
      const stickyCell = headerInnerRef.current?.querySelector<HTMLElement>("[data-advanced-table-sticky-header]");
      if (stickyCell) visibleRight = Math.min(visibleRight, stickyCell.getBoundingClientRect().left);
      return resizeCell.getBoundingClientRect().right - visibleRight;
    };
    let latestWidth = startWidth;
    const onMove = (moveEvent: MouseEvent) => {
      updateResizeGuide(moveEvent.clientX);
      // 只更新拖拽会话（layout 直接据此预览）；落盘留到松手时做一次 ——
      // 每个 mousemove 都同步写一次 localStorage 会卡顿，手柄就跟不上鼠标了。
      latestWidth = Math.max(minWidth, startWidth + moveEvent.clientX - startX);
      setResizeSession((current) => current ? { ...current, width: latestWidth } : current);
      // 拉宽紧贴固定列的最后一列（备注）时，新增的宽度全落在可视区右侧外面：不跟着滚的话
      // 松手看到的还是原来那么宽，像是「根本拉不宽」。把手柄始终留在可视区里，列向左长出来。
      const overflow = rightOverflow();
      const viewport = viewportRef.current;
      if (viewport && overflow > 0.5) viewport.scrollLeft += overflow;
    };
    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      window.removeEventListener("blur", onUp);
      resizeCleanupRef.current = null;
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
      setResizeGuide(null);
      setResizeSession(null);
      if (Math.round(latestWidth) === Math.round(startWidth)) return;
      // 松手时把整表列宽一起冻结成「最后看到的宽度」：layout 之后按手动宽度直接渲染，
      // 与被拖动的最后一帧完全一致，因此松手不回弹。
      const frame = computeResizeFrame(
        frameColumns,
        layout.colWidths,
        column.key,
        latestWidth,
        availableColumnWidth,
        { growTable: resizeGrowsTableEffective },
      );
      const minWidthByKey = new Map(frameColumns.map((item) => [item.key, item.resizeMinWidth]));
      const frozen = Object.entries(frame.colWidths).map(([key, width]) => ({
        key,
        width: Math.max(minWidthByKey.get(key) ?? 52, Math.round(width)),
      }));
      // 取整后可能比容器多出几像素；从最宽的列里扣掉，免得刚松手就冒出一条横向滚动条。
      // 「不限制总宽度」模式下不做这件事——用户要的就是整表变宽后滚动。
      if (!resizeGrowsTableEffective) {
        let roundedTotal = frozen.reduce((sum, item) => sum + item.width, 0);
        const limit = Math.round(availableColumnWidth);
        while (roundedTotal > limit) {
          const widest = frozen.reduce((a, b) => (b.width > a.width ? b : a));
          const take = Math.min(roundedTotal - limit, widest.width - (minWidthByKey.get(widest.key) ?? 52));
          if (take <= 0) break;
          widest.width -= take;
          roundedTotal -= take;
        }
      }
      setColumnWidths((prev) => {
        const next = { ...prev };
        frozen.forEach((item) => { next[item.key] = item.width; });
        writeJson(`${storageKey}:widths`, next);
        return next;
      });
      // 松手时再补一次：最后一次 mousemove 之后布局还会再宽一帧，别把那一截留在屏幕外。
      requestAnimationFrame(() => {
        const overflow = rightOverflow();
        const viewport = viewportRef.current;
        if (viewport && overflow > 0.5) viewport.scrollLeft += overflow;
      });
    };
    updateResizeGuide(startX);
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    window.addEventListener("blur", onUp);
    resizeCleanupRef.current = onUp;
  }, [
    columnWidths,
    layout.colWidths,
    layout.controlWidth,
    layout.tableWidth,
    resizeGrowsTableEffective,
    storageKey,
    viewportWidth,
    visibleColumns,
  ]);

  const resetColumnWidths = useCallback(() => {
    // 清空即可：没有手动列宽时 layout 会回到「按列定义的默认宽度铺满/压缩」的那套算法。
    setColumnWidths({});
    writeJson(`${storageKey}:widths`, {});
    setResizeSession(null);
  }, [storageKey]);

  // 自绘「表头设置」菜单（持仓 / 明细）派发事件时恢复默认列宽。
  useEffect(() => {
    if (!resetWidthsTriggerId) return;
    const onResetWidths = () => resetColumnWidths();
    window.addEventListener(resetWidthsTriggerId, onResetWidths);
    return () => window.removeEventListener(resetWidthsTriggerId, onResetWidths);
  }, [resetColumnWidths, resetWidthsTriggerId]);

  function toggleColumn(key: string) {
    const column = tableColumns.find((item) => item.key === key);
    if (!column?.hideable) return;
    if (column.transient) {
      // 临时列：只改本次表格的内存状态，不写 localStorage（切换即恢复隐藏）。
      setTransientShownKeys((prev) => {
        const next = new Set(prev);
        if (next.has(key)) next.delete(key);
        else next.add(key);
        return next;
      });
      return;
    }
    setHiddenKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      writeJson(hiddenStorageKey, Array.from(next));
      return next;
    });
  }

  /**
   * 表头长按拾起一列：把 source 插到 target 列的前 / 后。以「当前完整顺序」
   * （含没拖过的列）为基准整份重排，避免只存一半把其它列挤去默认序后面。
   */
  const moveColumn = useCallback((sourceKey: string, targetKey: string, position: "before" | "after") => {
    if (sourceKey === targetKey) return;
    const next = fullColumnOrderRef.current.filter((key) => key !== sourceKey);
    const targetIndex = next.indexOf(targetKey);
    if (targetIndex < 0) return;
    next.splice(position === "before" ? targetIndex : targetIndex + 1, 0, sourceKey);
    setColumnOrder(next);
    writeJson(columnOrderStorageKey, next);
  }, [columnOrderStorageKey]);

  const clearPendingColumnLongPress = useCallback(() => {
    const pending = columnLongPressRef.current;
    if (pending?.timer != null) window.clearTimeout(pending.timer);
    columnLongPressRef.current = null;
    setLongPressColumnKey(null);
  }, []);

  const activateColumnLongPressDrag = useCallback((press: PendingColumnLongPress) => {
    if (columnLongPressRef.current !== press) return;
    columnLongPressRef.current = null;
    setLongPressColumnKey(null);
    columnPointerDragRef.current = {
      key: press.key,
      pointerId: press.pointerId,
      lastX: press.startX,
      lastY: press.startY,
    };
    // 长按结束时浏览器仍会补发一次 click（表头 click = 排序），提前吞掉。
    suppressNextClickRef.current = true;
    suppressHeaderSortClickRef.current = true;
    // 「拾起」：表头拷贝成一张悬浮卡片跟着指针走，原表头留在原位当占位。
    removeDragGhost(columnDragGhostRef.current);
    columnDragGhostRef.current = null;
    const sourceCell = headerCellOf(headerInnerRef.current, press.key);
    if (sourceCell) {
      columnDragGhostRef.current = createColumnDragGhost(
        sourceCell,
        t("advancedTable.longPressColumnDragHint"),
        press.startX,
        press.startY,
      );
    }
    setPointerColumnDragActive(true);
    setDraggedColumnKey(press.key);
    setColumnDropTarget(null);
    // 长按往往已经选中了文字，清掉再进入拖拽，否则会出现"拖着一段蓝色选字"的错觉。
    try {
      window.getSelection()?.removeAllRanges();
    } catch {
      // 无 Selection API 的环境直接跳过，不影响拖拽。
    }
    if (typeof navigator !== "undefined") {
      const vibrate = (navigator as unknown as { vibrate?: (pattern: number | number[]) => boolean }).vibrate;
      if (typeof vibrate === "function") {
        try {
          void vibrate.call(navigator, 12);
        } catch {
          // 震动只是反馈增强，失败也不影响拖拽。
        }
      }
    }
  }, [t]);

  const endPointerColumnDrag = useCallback((clientX: number, clientY: number, commit: boolean) => {
    const session = columnPointerDragRef.current;
    columnPointerDragRef.current = null;
    removeDragGhost(columnDragGhostRef.current);
    columnDragGhostRef.current = null;
    setPointerColumnDragActive(false);
    setDraggedColumnKey(null);
    setColumnDropTarget(null);
    if (commit && session) {
      const target = resolveColumnDropTarget(headerInnerRef.current, clientX, clientY, session.key);
      if (target) moveColumn(session.key, target.key, target.position);
    }
    // pointerup 与随后的 click 是两个任务，抑制标记要留到 click 之后才能放开。
    suppressNextClickRef.current = true;
    suppressHeaderSortClickRef.current = true;
    if (columnDragClickResetRef.current != null) window.clearTimeout(columnDragClickResetRef.current);
    columnDragClickResetRef.current = window.setTimeout(() => {
      columnDragClickResetRef.current = null;
      suppressNextClickRef.current = false;
      suppressHeaderSortClickRef.current = false;
    }, 400);
  }, [moveColumn]);

  function handleColumnPointerDown(event: ReactPointerEvent<HTMLElement>, key: string) {
    // 「行操作」列固定在最右，不参与拖拽。
    if (key === "__row_actions") return;
    if (event.button !== 0) return;
    if (columnPointerDragRef.current || columnLongPressRef.current) return;
    // 调整列宽的手柄、筛选按钮等交互元素自己的手势优先，不长按。
    if (event.target instanceof Element) {
      if (event.target.closest("[data-advanced-table-resize-handle]")) return;
      if (isInteractiveRowTarget(event.target)) return;
    }
    if (hasActiveTextSelection()) return;
    const press: PendingColumnLongPress = {
      key,
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      timer: null,
    };
    columnLongPressRef.current = press;
    setLongPressColumnKey(key);
    press.timer = window.setTimeout(() => activateColumnLongPressDrag(press), COLUMN_LONG_PRESS_DRAG_DELAY_MS);
  }

  // 待触发阶段：一旦移动 / 滚动 / 松手就取消，保证点表头排序、拉手柄改列宽的手感不变。
  useEffect(() => {
    if (!longPressColumnKey) return;
    const cancelPending = () => clearPendingColumnLongPress();
    const handlePointerMove = (event: PointerEvent) => {
      const press = columnLongPressRef.current;
      if (!press || event.pointerId !== press.pointerId) return;
      const moved = Math.hypot(event.clientX - press.startX, event.clientY - press.startY);
      if (moved <= ROW_LONG_PRESS_MOVE_TOLERANCE_PX) return;
      cancelPending();
    };
    const handlePointerRelease = (event: PointerEvent) => {
      const press = columnLongPressRef.current;
      if (!press || event.pointerId !== press.pointerId) return;
      cancelPending();
    };
    window.addEventListener("pointermove", handlePointerMove, { passive: true });
    window.addEventListener("pointerup", handlePointerRelease, { passive: true });
    window.addEventListener("pointercancel", handlePointerRelease, { passive: true });
    const blockContextMenu = (event: Event) => event.preventDefault();
    window.addEventListener("scroll", cancelPending, true);
    window.addEventListener("contextmenu", blockContextMenu, true);
    window.addEventListener("dragstart", cancelPending, true);
    return () => {
      window.removeEventListener("pointermove", handlePointerMove);
      window.removeEventListener("pointerup", handlePointerRelease);
      window.removeEventListener("pointercancel", handlePointerRelease);
      window.removeEventListener("scroll", cancelPending, true);
      window.removeEventListener("contextmenu", blockContextMenu, true);
      window.removeEventListener("dragstart", cancelPending, true);
    };
  }, [clearPendingColumnLongPress, longPressColumnKey]);

  // 拖拽阶段：跟手更新落点、贴边横向自动滚动，松手落位；Esc 取消。
  useEffect(() => {
    if (!pointerColumnDragActive) return;
    let autoScrollFrame: number | null = null;

    const stopAutoScroll = () => {
      if (autoScrollFrame == null) return;
      window.cancelAnimationFrame(autoScrollFrame);
      autoScrollFrame = null;
    };

    const runAutoScroll = () => {
      autoScrollFrame = null;
      const session = columnPointerDragRef.current;
      const viewport = viewportRef.current;
      if (!session || !viewport) return;
      const delta = getColumnDragAutoScrollDelta(viewport, session.lastX);
      if (delta === 0) return;
      viewport.scrollLeft += delta;
      setColumnDropTarget(resolveColumnDropTarget(headerInnerRef.current, session.lastX, session.lastY, session.key));
      autoScrollFrame = window.requestAnimationFrame(runAutoScroll);
    };

    const ensureAutoScroll = () => {
      if (autoScrollFrame != null) return;
      const session = columnPointerDragRef.current;
      const viewport = viewportRef.current;
      if (!session || !viewport) return;
      if (getColumnDragAutoScrollDelta(viewport, session.lastX) === 0) return;
      autoScrollFrame = window.requestAnimationFrame(runAutoScroll);
    };

    const handlePointerMove = (event: PointerEvent) => {
      const session = columnPointerDragRef.current;
      if (!session || event.pointerId !== session.pointerId) return;
      session.lastX = event.clientX;
      session.lastY = event.clientY;
      moveDragGhost(columnDragGhostRef.current, event.clientX, event.clientY);
      setColumnDropTarget(resolveColumnDropTarget(headerInnerRef.current, event.clientX, event.clientY, session.key));
      ensureAutoScroll();
    };
    const handlePointerUp = (event: PointerEvent) => {
      const session = columnPointerDragRef.current;
      if (!session || event.pointerId !== session.pointerId) return;
      // 阻止随后的 click / 长按菜单。
      event.preventDefault();
      stopAutoScroll();
      endPointerColumnDrag(event.clientX, event.clientY, true);
    };
    const handlePointerCancel = () => {
      if (!columnPointerDragRef.current) return;
      stopAutoScroll();
      endPointerColumnDrag(0, 0, false);
    };
    // 手指已经按住才进入拖拽，此时必须挡住页面继续滚动；
    // 非 passive 的 touchmove 是唯一可靠的拦截点（触摸滚动无法用 pointer 事件取消）。
    const blockTouchScroll = (event: TouchEvent) => {
      if (event.cancelable) event.preventDefault();
    };
    const blockBrowserGesture = (event: Event) => event.preventDefault();
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      stopAutoScroll();
      endPointerColumnDrag(0, 0, false);
    };

    window.addEventListener("pointermove", handlePointerMove, { passive: true });
    window.addEventListener("pointerup", handlePointerUp);
    window.addEventListener("pointercancel", handlePointerCancel);
    window.addEventListener("touchmove", blockTouchScroll, { passive: false });
    window.addEventListener("contextmenu", blockBrowserGesture, true);
    window.addEventListener("selectstart", blockBrowserGesture, true);
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      stopAutoScroll();
      window.removeEventListener("pointermove", handlePointerMove);
      window.removeEventListener("pointerup", handlePointerUp);
      window.removeEventListener("pointercancel", handlePointerCancel);
      window.removeEventListener("touchmove", blockTouchScroll);
      window.removeEventListener("contextmenu", blockBrowserGesture, true);
      window.removeEventListener("selectstart", blockBrowserGesture, true);
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [endPointerColumnDrag, pointerColumnDragActive]);

  useEffect(() => () => {
    if (columnLongPressRef.current?.timer != null) window.clearTimeout(columnLongPressRef.current.timer);
    if (columnDragClickResetRef.current != null) window.clearTimeout(columnDragClickResetRef.current);
    columnDragGhostRef.current?.wrapper.remove();
    columnLongPressRef.current = null;
    columnPointerDragRef.current = null;
    columnDragGhostRef.current = null;
  }, []);

  function toggleAllRows(checked: boolean) {
    // 有全选优先集时，全选只选优先集（如"可导入行"）；优先集为空则全选所有可勾选行
    setSelection(checked ? new Set(preferredSelectableKeys) : new Set());
  }

  function toggleRow(key: string, checked: boolean) {
    const next = new Set(selectedSelectableKeys);
    if (checked) next.add(key);
    else next.delete(key);
    setSelection(next);
  }

  /**
   * 反选**当前可见行**：只翻转这一屏（当前页 + 当前筛选/排序结果）里可勾选的行，
   * 不跨页扩散 —— 用户看到哪些行就反哪些行，翻到别页已勾选的记录保持原样。
   * （与「全选」不同，这里不走 selectAllPreferred：反选就是逐行取反，所见即所得。）
   */
  function invertVisibleSelection() {
    const next = new Set(effectiveSelectedKeys);
    for (const { row, index, key } of displayRowItems) {
      if (!(rowSelectable?.(row, index) ?? true)) continue;
      if (next.has(key)) next.delete(key);
      else next.add(key);
    }
    setSelection(next);
  }

  /**
   * 排序状态机：
   * - 普通单击：只操作主键，循环「无 → 升 → 降 → 无」。点了一个新列会从单列排序重新开始
   *   （丢掉旧次级键）；点当前主键时保留次级键，仅翻转主键方向。
   * - Shift+单击：操作次级键。没有主键时把这一列设为主键（优雅降级）；点当前主键无意义；
   *   点当前次键循环「升 → 降 → 移除次级」；点到新列则追加为次级（升序）。
   */
  function toggleSort(key: string, shift: boolean) {
    setSortState((current) => {
      if (shift) {
        if (!current) return { key, direction: "asc" };
        if (current.key === key) return current;
        if (current.secondary?.key === key) {
          if (current.secondary.direction === "asc") {
            return { key: current.key, direction: current.direction, secondary: { key, direction: "desc" } };
          }
          return { key: current.key, direction: current.direction };
        }
        return { key: current.key, direction: current.direction, secondary: { key, direction: "asc" } };
      }
      if (!current || current.key !== key) return { key, direction: "asc" };
      if (current.direction === "asc") {
        return current.secondary
          ? { key, direction: "desc", secondary: current.secondary }
          : { key, direction: "desc" };
      }
      return null;
    });
  }

  /**
   * 表头文字的唯一入口：单击排序、双击开筛选。
   *
   * 双击由这里自己识别（`HEADER_DOUBLE_CLICK_WINDOW_MS`），不依赖浏览器 `dblclick`：
   * 慢一点的两次点击会被浏览器当成两次独立单击，那套判定给不出第二语义，用户就只能
   * 眼睁睁看着排序被点起来（2026-11-27 报障）。第一下若已经排过序，第二下顺手回滚。
   */
  /**
   * 普通单击排序后是否该提示「Shift+点击另一列可二次排序」：
   * 结果仍是单列排序时提示；已经带次级排序（用户会用 Shift）或这一下是取消排序时不提示。
   */
  function shouldHintSecondarySort(current: AdvancedDataTableSortState | null, key: string): boolean {
    if (!current || current.key !== key) return true;
    if (current.direction === "asc") return !current.secondary;
    return false;
  }

  function handleHeaderLabelClick(key: string, options: { sortable: boolean; canOpenFilter: boolean }, shift = false, anchor: HTMLElement | null = null) {
    const { sortable, canOpenFilter } = options;
    const memoryKey = sortStorageKey;
    // 表头拖拽落幕后浏览器会在源表头补一个 click：吞掉，不触发排序。
    if (suppressHeaderSortClickRef.current) {
      suppressHeaderSortClickRef.current = false;
      clearPendingHeaderSortClick();
      headerClickMemory.delete(memoryKey);
      return;
    }
    // Shift+单击是「追加次级排序」的明确手势，不走双击开筛选的判定，也不必等延时：
    // 立刻清掉待提交的单击和点击记忆，避免它和随后可能到来的单击互相干扰。
    if (shift) {
      clearSecondarySortHint();
      clearPendingHeaderSortClick();
      headerClickMemory.delete(memoryKey);
      headerSortUndoMemory.delete(memoryKey);
      if (sortable) toggleSort(key, true);
      return;
    }
    if (!canOpenFilter) {
      // 这一列没有可筛选的值（勾选列 / 操作列）：双击没有第二语义，点一下就是排序。
      headerClickMemory.delete(memoryKey);
      headerSortUndoMemory.delete(memoryKey);
      if (sortable) {
        const snapshot = sortState;
        toggleSort(key, false);
        if (shouldHintSecondarySort(snapshot, key)) showSecondarySortHint(anchor);
        else clearSecondarySortHint();
      }
      return;
    }
    const now = performance.now();
    const last = headerClickMemory.get(memoryKey);
    const isDoubleClick = !!last && last.key === key && now - last.at <= HEADER_DOUBLE_CLICK_WINDOW_MS;
    if (isDoubleClick) headerClickMemory.delete(memoryKey);
    else headerClickMemory.set(memoryKey, { key, at: now });
    if (isDoubleClick) {
      clearSecondarySortHint();
      clearPendingHeaderSortClick();
      const undo = headerSortUndoMemory.get(memoryKey);
      headerSortUndoMemory.delete(memoryKey);
      // 慢速双击：第一下已经排过序了，回滚掉再开筛选，别留下「想筛选却变成排序」。
      if (undo && undo.key === key) setSortState(undo.snapshot);
      setActiveFilterColumn(key);
      return;
    }
    headerSortUndoMemory.delete(memoryKey);
    if (!sortable) return;
    clearPendingHeaderSortClick();
    const snapshot = sortState;
    headerSortClickTimerRef.current = window.setTimeout(() => {
      headerSortClickTimerRef.current = null;
      toggleSort(key, false);
      headerSortUndoMemory.set(memoryKey, { key, snapshot });
      if (shouldHintSecondarySort(snapshot, key)) showSecondarySortHint(anchor);
      else clearSecondarySortHint();
    }, HEADER_SORT_CLICK_DELAY_MS);
  }

  function handleRowDragStart(event: ReactDragEvent<HTMLElement>, key: string, dragDisabled: boolean) {
    const fromHandle = event.target instanceof Element && !!event.target.closest("[data-row-drag-handle]");
    if (!draggableRows || dragDisabled || !fromHandle) {
      event.preventDefault();
      return;
    }
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData("text/plain", key);
    dragCancelledRef.current = false;
    setDraggedRowKey(key);
    suppressNextClickRef.current = true;
  }

  function getDropPosition(event: ReactDragEvent<HTMLTableRowElement>): AdvancedDataTableDropPosition {
    return getDropPositionFromClientY(event.currentTarget, event.clientY);
  }

  const canDropOnRow = useCallback((targetRow: T, targetIndex: number, targetKey: string, dragDisabled: boolean, position: AdvancedDataTableDropPosition) => {
    if (!draggableRows || dragDisabled || !draggedRowKey || draggedRowKey === targetKey) return false;
    const sourceIndex = orderedRows.findIndex((row, index) => rowKey(row, index) === draggedRowKey);
    if (sourceIndex < 0) return false;
    return rowDropAllowed?.(orderedRows[sourceIndex], targetRow, sourceIndex, targetIndex, position) ?? true;
  }, [draggableRows, draggedRowKey, orderedRows, rowDropAllowed, rowKey]);

  function handleRowDragOver(event: ReactDragEvent<HTMLTableRowElement>, row: T, index: number, key: string, dragDisabled: boolean) {
    const position = getDropPosition(event);
    if (!canDropOnRow(row, index, key, dragDisabled, position)) {
      if (key === draggedRowKey && dragTarget) {
        event.preventDefault();
        event.dataTransfer.dropEffect = "move";
      }
      return;
    }
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    setDragTarget({ key, position });
  }

  const getRowItemByKey = useCallback((key: string) => {
    const targetIndex = orderedRows.findIndex((row, index) => rowKey(row, index) === key);
    const targetRow = targetIndex >= 0 ? orderedRows[targetIndex] : undefined;
    return targetRow ? { row: targetRow, index: targetIndex, key } : null;
  }, [orderedRows, rowKey]);

  const getGlobalDragTarget = useCallback((clientX: number, clientY: number) => {
    const viewport = viewportRef.current;
    if (!viewport) return null;

    const element = document.elementFromPoint(clientX, clientY);
    const rowElementFromPoint = element instanceof Element
      ? element.closest<HTMLElement>("[data-advanced-row-key]")
      : null;
    if (rowElementFromPoint && viewport.contains(rowElementFromPoint)) {
      const key = rowElementFromPoint.dataset.advancedRowKey;
      const item = key ? getRowItemByKey(key) : null;
      return item
        ? { ...item, position: getDropPositionFromClientY(rowElementFromPoint, clientY) }
        : null;
    }

    const viewportRect = viewport.getBoundingClientRect();
    const rowElements = Array.from(viewport.querySelectorAll<HTMLElement>("[data-advanced-row-key]"));
    if (rowElements.length === 0) return null;

    const visibleRowElements = rowElements
      .map((rowElement) => ({ rowElement, rect: rowElement.getBoundingClientRect() }))
      .filter(({ rect }) => rect.bottom >= viewportRect.top && rect.top <= viewportRect.bottom);
    if (visibleRowElements.length === 0) return null;

    const edgeTarget = clientY < viewportRect.top
      ? { rowElement: visibleRowElements[0].rowElement, position: "before" as const }
      : clientY > viewportRect.bottom
        ? { rowElement: visibleRowElements[visibleRowElements.length - 1].rowElement, position: "after" as const }
        : null;
    if (edgeTarget) {
      const key = edgeTarget.rowElement.dataset.advancedRowKey;
      const item = key ? getRowItemByKey(key) : null;
      return item ? { ...item, position: edgeTarget.position } : null;
    }

    const nearest = visibleRowElements.reduce((best, candidate) => {
      const bestDistance = Math.abs(clientY - (best.rect.top + best.rect.height / 2));
      const candidateDistance = Math.abs(clientY - (candidate.rect.top + candidate.rect.height / 2));
      return candidateDistance < bestDistance ? candidate : best;
    });
    const key = nearest.rowElement.dataset.advancedRowKey;
    const item = key ? getRowItemByKey(key) : null;
    return item
      ? { ...item, position: getDropPositionFromClientY(nearest.rowElement, clientY) }
      : null;
  }, [getRowItemByKey]);

  const getAllowedGlobalDragTarget = useCallback((clientX: number, clientY: number) => {
    if (!draggedRowKey) return null;
    const target = getGlobalDragTarget(clientX, clientY);
    if (target) {
      const dragDisabled = rowDragDisabled?.(target.row, target.index) ?? false;
      if (canDropOnRow(target.row, target.index, target.key, dragDisabled, target.position)) return target;
    }
    if (!rowDropTargetAtEnd) return null;
    const sourceIndex = orderedRows.findIndex((row, index) => rowKey(row, index) === draggedRowKey);
    if (sourceIndex < 0) return null;
    const tailTarget = rowDropTargetAtEnd(orderedRows[sourceIndex], sourceIndex, orderedRows);
    if (!tailTarget || tailTarget.index < 0 || tailTarget.index >= orderedRows.length) return null;
    const tailKey = rowKey(tailTarget.row, tailTarget.index);
    if (tailKey === draggedRowKey) return null;
    const tailElement = Array.from(
      viewportRef.current?.querySelectorAll<HTMLElement>("[data-advanced-row-key]") ?? [],
    ).find((element) => element.dataset.advancedRowKey === tailKey);
    if (!tailElement || clientY < tailElement.getBoundingClientRect().bottom) return null;
    const dragDisabled = rowDragDisabled?.(tailTarget.row, tailTarget.index) ?? false;
    if (!canDropOnRow(tailTarget.row, tailTarget.index, tailKey, dragDisabled, "after")) return null;
    return { ...tailTarget, key: tailKey, position: "after" as const };
  }, [canDropOnRow, draggedRowKey, getGlobalDragTarget, orderedRows, rowDropTargetAtEnd, rowDragDisabled, rowKey]);

  const updateGlobalDragTarget = useCallback((clientX: number, clientY: number) => {
    const target = getAllowedGlobalDragTarget(clientX, clientY);
    if (!target) return false;
    setDragTarget({ key: target.key, position: target.position });
    return true;
  }, [getAllowedGlobalDragTarget]);

  const handleRowDragEnd = useCallback(() => {
    setDraggedRowKey(null);
    setDragTarget(null);
    window.setTimeout(() => {
      suppressNextClickRef.current = false;
    }, 0);
  }, []);

  const cancelRowDrag = useCallback(() => {
    dragCancelledRef.current = true;
    handleRowDragEnd();
  }, [handleRowDragEnd]);

  function hasActiveTextSelection(root?: Node | null) {
    if (typeof window === "undefined") return false;
    const selection = window.getSelection();
    if (!selection || selection.isCollapsed || selection.toString().trim().length === 0) return false;
    // 只拦「在当前行里拖选文本」的点击：页面其他位置残留的选区不该让所有行都点不动。
    if (!root) return true;
    const { anchorNode, focusNode } = selection;
    return !!anchorNode && !!focusNode && root.contains(anchorNode) && root.contains(focusNode);
  }

  const dropOnPreviewTarget = useCallback((sourceKey: string) => {
    if (!dragTarget) return false;
    const sourceIndex = orderedRows.findIndex((row, index) => rowKey(row, index) === sourceKey);
    const targetIndex = orderedRows.findIndex((row, index) => rowKey(row, index) === dragTarget.key);
    if (sourceIndex < 0 || targetIndex < 0 || sourceIndex === targetIndex) return false;
    const targetRow = orderedRows[targetIndex];
    const targetDragDisabled = rowDragDisabled?.(targetRow, targetIndex) ?? false;
    if (targetDragDisabled) return false;
    if (!(rowDropAllowed?.(orderedRows[sourceIndex], targetRow, sourceIndex, targetIndex, dragTarget.position) ?? true)) return false;
    void onRowReorder?.(
      orderedRows[sourceIndex],
      targetRow,
      sourceIndex,
      targetIndex,
      resolveRawDropPosition(sourceKey, dragTarget.key, dragTarget.position),
    );
    return true;
  }, [dragTarget, onRowReorder, orderedRows, resolveRawDropPosition, rowDropAllowed, rowDragDisabled, rowKey]);

  const dropOnResolvedTarget = useCallback((
    sourceKey: string,
    target: RowItem<T> & { position: AdvancedDataTableDropPosition },
  ) => {
    const sourceIndex = orderedRows.findIndex((row, index) => rowKey(row, index) === sourceKey);
    if (sourceIndex < 0 || sourceIndex === target.index) return false;
    const sourceRow = orderedRows[sourceIndex];
    const targetDragDisabled = rowDragDisabled?.(target.row, target.index) ?? false;
    if (targetDragDisabled) return false;
    if (!(rowDropAllowed?.(sourceRow, target.row, sourceIndex, target.index, target.position) ?? true)) return false;
    void onRowReorder?.(
      sourceRow,
      target.row,
      sourceIndex,
      target.index,
      resolveRawDropPosition(sourceKey, target.key, target.position),
    );
    return true;
  }, [onRowReorder, orderedRows, resolveRawDropPosition, rowDropAllowed, rowDragDisabled, rowKey]);

  function handleRowDrop(event: ReactDragEvent<HTMLTableRowElement>, targetRow: T, targetIndex: number, targetKey: string, dragDisabled: boolean) {
    if (!draggableRows || dragDisabled) return;
    const sourceKey = draggedRowKey ?? event.dataTransfer.getData("text/plain");
    if (!sourceKey) return;
    if (sourceKey === targetKey) {
      if (!dragTarget) return;
    } else if (!canDropOnRow(targetRow, targetIndex, targetKey, dragDisabled, getDropPosition(event))) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    const position = getDropPosition(event);
    dropOnRowAtPosition(event, sourceKey, targetRow, targetIndex, targetKey, dragDisabled, position);
  }

  function dropOnRowAtPosition(
    event: ReactDragEvent<HTMLTableRowElement>,
    sourceKey: string,
    targetRow: T,
    targetIndex: number,
    targetKey: string,
    dragDisabled: boolean,
    position: AdvancedDataTableDropPosition,
  ) {
    if (dragDisabled || !sourceKey) return;
    if (sourceKey === targetKey) {
      dropOnPreviewTarget(sourceKey);
      handleRowDragEnd();
      return;
    }
    const sourceIndex = orderedRows.findIndex((row, index) => rowKey(row, index) === sourceKey);
    if (sourceIndex < 0) return;
    if (!(rowDropAllowed?.(orderedRows[sourceIndex], targetRow, sourceIndex, targetIndex, position) ?? true)) return;
    handleRowDragEnd();
    void onRowReorder?.(
      orderedRows[sourceIndex],
      targetRow,
      sourceIndex,
      targetIndex,
      resolveRawDropPosition(sourceKey, targetKey, position),
    );
  }

  useEffect(() => {
    if (!draggableRows || !draggedRowKey) return;

    const handleGlobalDragOver = (event: DragEvent) => {
      const viewport = viewportRef.current;
      if (viewport && event.clientX < viewport.getBoundingClientRect().left) {
        event.preventDefault();
        cancelRowDrag();
        return;
      }
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
      updateGlobalDragTarget(event.clientX, event.clientY);
    };
    const handleGlobalDrop = (event: DragEvent) => {
      if (event.defaultPrevented) return;
      event.preventDefault();
      if (dragCancelledRef.current || event.dataTransfer?.dropEffect !== "move") {
        handleRowDragEnd();
        return;
      }
      const sourceKey = draggedRowKey;
      const target = getAllowedGlobalDragTarget(event.clientX, event.clientY);
      if (target) {
        dropOnResolvedTarget(sourceKey, target);
      } else {
        dropOnPreviewTarget(sourceKey);
      }
      handleRowDragEnd();
    };
    const handleGlobalDragEnd = () => {
      handleRowDragEnd();
    };
    const handleGlobalKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      cancelRowDrag();
    };

    window.addEventListener("dragover", handleGlobalDragOver);
    window.addEventListener("drop", handleGlobalDrop);
    window.addEventListener("dragend", handleGlobalDragEnd);
    window.addEventListener("keydown", handleGlobalKeyDown);
    return () => {
      window.removeEventListener("dragover", handleGlobalDragOver);
      window.removeEventListener("drop", handleGlobalDrop);
      window.removeEventListener("dragend", handleGlobalDragEnd);
      window.removeEventListener("keydown", handleGlobalKeyDown);
    };
  }, [cancelRowDrag, draggableRows, draggedRowKey, dropOnPreviewTarget, dropOnResolvedTarget, getAllowedGlobalDragTarget, handleRowDragEnd, updateGlobalDragTarget]);

  /* ---------- 长按整行拖拽（pointer 手势，触屏可用） ---------- */

  const clearPendingRowLongPress = useCallback(() => {
    const pending = longPressRef.current;
    longPressRef.current = null;
    if (pending?.timer != null) window.clearTimeout(pending.timer);
    setLongPressRowKey(null);
  }, []);

  const activateRowLongPressDrag = useCallback((press: PendingRowLongPress) => {
    if (longPressRef.current !== press) return;
    longPressRef.current = null;
    setLongPressRowKey(null);
    pointerDragRef.current = {
      key: press.key,
      pointerId: press.pointerId,
      lastX: press.startX,
      lastY: press.startY,
    };
    dragCancelledRef.current = false;
    // 长按结束时浏览器仍会补发一次 click（会选中行或打开编辑弹窗），提前吞掉。
    suppressNextClickRef.current = true;
    // 「拿起」：整行拷贝成悬浮卡片跟着指针走，原行留在原位当占位。
    removeRowDragGhost(rowDragGhostRef.current);
    rowDragGhostRef.current = null;
    const sourceRow = viewportRef.current?.querySelector<HTMLElement>(
      `[data-advanced-row-key="${press.key.replace(/["\\]/g, "\\$&")}"]`,
    );
    if (sourceRow) {
      rowDragGhostRef.current = createRowDragGhost(
        sourceRow,
        t("advancedTable.longPressDragHint"),
        press.startX,
        press.startY,
      );
    }
    setPointerDragActive(true);
    setDraggedRowKey(press.key);
    setDragTarget(null);
    // 长按往往已经选中了文字，清掉再进入拖拽，否则会出现"拖着一段蓝色选字"的错觉。
    try {
      window.getSelection()?.removeAllRanges();
    } catch {
      // 无 Selection API 的环境直接跳过，不影响拖拽。
    }
    if (typeof navigator !== "undefined") {
      const vibrate = (navigator as unknown as { vibrate?: (pattern: number | number[]) => boolean }).vibrate;
      if (typeof vibrate === "function") {
        try {
          void vibrate.call(navigator, 12);
        } catch {
          // 震动只是反馈增强，失败也不影响拖拽。
        }
      }
    }
  }, [t]);

  const endPointerRowDrag = useCallback((clientX: number, clientY: number, commit: boolean) => {
    const session = pointerDragRef.current;
    pointerDragRef.current = null;
    removeRowDragGhost(rowDragGhostRef.current);
    rowDragGhostRef.current = null;
    setPointerDragActive(false);
    setDraggedRowKey(null);
    setDragTarget(null);
    if (commit && session) {
      const target = getAllowedGlobalDragTarget(clientX, clientY);
      if (target) dropOnResolvedTarget(session.key, target);
      else dropOnPreviewTarget(session.key);
    }
    // pointerup 与随后的 click 是两个任务，抑制标记要留到 click 之后才能放开。
    suppressNextClickRef.current = true;
    if (pointerDragClickResetRef.current != null) window.clearTimeout(pointerDragClickResetRef.current);
    pointerDragClickResetRef.current = window.setTimeout(() => {
      pointerDragClickResetRef.current = null;
      suppressNextClickRef.current = false;
    }, 400);
  }, [dropOnPreviewTarget, dropOnResolvedTarget, getAllowedGlobalDragTarget]);

  function handleRowPointerDown(event: ReactPointerEvent<HTMLTableRowElement>, key: string, dragDisabled: boolean) {
    if (!draggableRows || dragDisabled) return;
    if (event.button !== 0) return;
    if (pointerDragRef.current || longPressRef.current) return;
    // 握把自己也是长按入口：触屏上 HTML5 drag 不触发，握把在手机上只有长按才有用。
    const fromDragHandle = event.target instanceof Element && !!event.target.closest("[data-row-drag-handle]");
    // 其余按钮、输入框、链接自己的手势（勾选、打开弹窗、删除）优先级更高。
    if (!fromDragHandle && isInteractiveRowTarget(event.target)) return;
    if (hasActiveTextSelection()) return;
    const press: PendingRowLongPress = {
      key,
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      timer: null,
    };
    longPressRef.current = press;
    setLongPressRowKey(key);
    press.timer = window.setTimeout(() => activateRowLongPressDrag(press), ROW_LONG_PRESS_DRAG_DELAY_MS);
  }

  // 待触发阶段：一旦移动/滚动/松手就取消，保证正常滑动列表与点选行的手感不变。
  useEffect(() => {
    if (!longPressRowKey) return;
    const cancelPending = () => clearPendingRowLongPress();
    const handlePointerMove = (event: PointerEvent) => {
      const press = longPressRef.current;
      if (!press || event.pointerId !== press.pointerId) return;
      const moved = Math.hypot(event.clientX - press.startX, event.clientY - press.startY);
      if (moved <= ROW_LONG_PRESS_MOVE_TOLERANCE_PX) return;
      cancelPending();
    };
    const handlePointerRelease = (event: PointerEvent) => {
      const press = longPressRef.current;
      if (!press || event.pointerId !== press.pointerId) return;
      cancelPending();
    };
    window.addEventListener("pointermove", handlePointerMove, { passive: true });
    window.addEventListener("pointerup", handlePointerRelease, { passive: true });
    window.addEventListener("pointercancel", handlePointerRelease, { passive: true });
    // 按住满 ROW_LONG_PRESS_DRAG_DELAY_MS 才起拖，中间这段时间足够移动端弹出自己的长按菜单（选中/复制），
    // 一旦弹出，本次长按就废了，所以在待触发阶段就要把它按回去。
    const blockContextMenu = (event: Event) => event.preventDefault();
    window.addEventListener("scroll", cancelPending, true);
    window.addEventListener("contextmenu", blockContextMenu, true);
    // 桌面端从握把直接拖走是原生 HTML5 拖拽，长按不能与它抢同一个手势。
    window.addEventListener("dragstart", cancelPending, true);
    return () => {
      window.removeEventListener("pointermove", handlePointerMove);
      window.removeEventListener("pointerup", handlePointerRelease);
      window.removeEventListener("pointercancel", handlePointerRelease);
      window.removeEventListener("scroll", cancelPending, true);
      window.removeEventListener("contextmenu", blockContextMenu, true);
      window.removeEventListener("dragstart", cancelPending, true);
    };
  }, [clearPendingRowLongPress, longPressRowKey]);

  // 拖拽阶段：跟手更新目标行、贴边自动滚动，松手落位。
  useEffect(() => {
    if (!pointerDragActive) return;
    let autoScrollFrame: number | null = null;

    const stopAutoScroll = () => {
      if (autoScrollFrame == null) return;
      window.cancelAnimationFrame(autoScrollFrame);
      autoScrollFrame = null;
    };

    const runAutoScroll = () => {
      autoScrollFrame = null;
      const session = pointerDragRef.current;
      const viewport = viewportRef.current;
      if (!session || !viewport) return;
      const delta = getRowDragAutoScrollDelta(viewport, session.lastY);
      if (delta === 0) return;
      viewport.scrollTop += delta;
      updateGlobalDragTarget(session.lastX, session.lastY);
      autoScrollFrame = window.requestAnimationFrame(runAutoScroll);
    };

    const ensureAutoScroll = () => {
      if (autoScrollFrame != null) return;
      const session = pointerDragRef.current;
      const viewport = viewportRef.current;
      if (!session || !viewport) return;
      if (getRowDragAutoScrollDelta(viewport, session.lastY) === 0) return;
      autoScrollFrame = window.requestAnimationFrame(runAutoScroll);
    };

    const handlePointerMove = (event: PointerEvent) => {
      const session = pointerDragRef.current;
      if (!session || event.pointerId !== session.pointerId) return;
      session.lastX = event.clientX;
      session.lastY = event.clientY;
      moveRowDragGhost(rowDragGhostRef.current, event.clientX, event.clientY);
      updateGlobalDragTarget(event.clientX, event.clientY);
      ensureAutoScroll();
    };
    const handlePointerUp = (event: PointerEvent) => {
      const session = pointerDragRef.current;
      if (!session || event.pointerId !== session.pointerId) return;
      // 阻止随后的 click / 长按菜单。
      event.preventDefault();
      stopAutoScroll();
      endPointerRowDrag(event.clientX, event.clientY, true);
    };
    const handlePointerCancel = () => {
      if (!pointerDragRef.current) return;
      stopAutoScroll();
      endPointerRowDrag(0, 0, false);
    };
    // 手指已经按住满长按时长才进入拖拽，此时必须挡住页面继续滚动；
    // 非 passive 的 touchmove 是唯一可靠的拦截点（触摸滚动无法用 pointer 事件取消）。
    const blockTouchScroll = (event: TouchEvent) => {
      if (event.cancelable) event.preventDefault();
    };
    const blockBrowserGesture = (event: Event) => event.preventDefault();
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      stopAutoScroll();
      endPointerRowDrag(0, 0, false);
    };

    window.addEventListener("pointermove", handlePointerMove, { passive: true });
    window.addEventListener("pointerup", handlePointerUp);
    window.addEventListener("pointercancel", handlePointerCancel);
    window.addEventListener("touchmove", blockTouchScroll, { passive: false });
    window.addEventListener("contextmenu", blockBrowserGesture, true);
    window.addEventListener("selectstart", blockBrowserGesture, true);
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      stopAutoScroll();
      window.removeEventListener("pointermove", handlePointerMove);
      window.removeEventListener("pointerup", handlePointerUp);
      window.removeEventListener("pointercancel", handlePointerCancel);
      window.removeEventListener("touchmove", blockTouchScroll);
      window.removeEventListener("contextmenu", blockBrowserGesture, true);
      window.removeEventListener("selectstart", blockBrowserGesture, true);
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [endPointerRowDrag, pointerDragActive, updateGlobalDragTarget]);

  useEffect(() => () => {
    if (longPressRef.current?.timer != null) window.clearTimeout(longPressRef.current.timer);
    if (pointerDragClickResetRef.current != null) window.clearTimeout(pointerDragClickResetRef.current);
    rowDragGhostRef.current?.wrapper.remove();
    longPressRef.current = null;
    pointerDragRef.current = null;
    rowDragGhostRef.current = null;
  }, []);

  const selectedCount = selectedSelectableKeys.size;
  const selectedSelectableCount = selectedSelectableKeys.size;
  // 表头全选框以"全选优先集"为准：优先集全部选中=全选；部分优先集选中、或选中了优先集之外的行=半选
  const preferredSelectedCount = useMemo(
    () => {
      if (!selectAllPreferred) return selectedSelectableCount;
      let count = 0;
      for (const key of selectedSelectableKeys) {
        if (preferredSelectableKeySet.has(key)) count += 1;
      }
      return count;
    },
    [preferredSelectableKeySet, selectAllPreferred, selectedSelectableCount, selectedSelectableKeys],
  );
  const allSelected = preferredSelectableKeys.length > 0 && preferredSelectedCount === preferredSelectableKeys.length;
  const partiallySelected = !allSelected && (preferredSelectedCount > 0 || (preferredSelectableKeys.length > 0 && effectiveSelectedKeys.size > preferredSelectedCount));
  const hasAnyFilters = showFilters && Object.values(filters).some((values) => (values?.length ?? 0) > 0);
  const clearFilters = () => {
    setFilters({});
    setActiveFilterColumn(null);
  };
  /** 清掉单列筛选：表头字段名右侧的 X 用它，不影响其它列。 */
  const clearColumnFilter = (key: string) => {
    setFilters((prev) => {
      if (!(key in prev)) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
    setActiveFilterColumn((current) => (current === key ? null : current));
  };
  const clearSelection = () => setSelection(new Set());
  const hasCustomColumnWidths = Object.keys(columnWidths).length > 0;
  const columnVisibilityMenuContent = (
    <>
      <div className="mb-1 px-1 text-[11px] font-semibold text-slate-500">{t("table.visibleColumns")}</div>
      <div className="max-h-56 space-y-1 overflow-y-auto">
        {/* 没有表头文字的是勾选/合并这类非数据列，进菜单也说不清是哪一项，直接不列。 */}
        {orderedColumns.filter((column) => (
          column.key !== "__row_actions" && column.label != null && column.label !== ""
        )).map((column) => (
          <label
            key={column.key}
            className={[
              "flex items-center gap-2 rounded px-1.5 py-1 text-xs",
              column.hideable ? "cursor-pointer text-slate-700" : "text-slate-400",
              // 带底色的条目自带 hover 色，避免和默认灰底两套 hover 打架。
              column.menuClassName ?? (column.hideable ? "hover:bg-slate-50" : ""),
            ].join(" ")}
          >
            <input
              type="checkbox"
              checked={!hiddenKeys.has(column.key) && (!column.transient || transientShownKeys.has(column.key))}
              disabled={!column.hideable}
              onChange={() => toggleColumn(column.key)}
              className="h-3.5 w-3.5 rounded border-slate-300"
            />
            <span className="truncate">{column.label}</span>
          </label>
        ))}
      </div>
      <div className="mt-2 border-t border-slate-100 pt-1.5">
        <button
          type="button"
          onClick={resetColumnWidths}
          disabled={!hasCustomColumnWidths}
          className={[
            "w-full rounded px-1.5 py-1 text-left text-xs",
            hasCustomColumnWidths ? "text-slate-600 hover:bg-slate-50" : "cursor-not-allowed text-slate-300",
          ].join(" ")}
        >
          {t("table.resetColumnWidths")}
        </button>
      </div>
    </>
  );
  /**
   * 表格级状态只用这两枚胶囊：选中数、筛选命中数。自绘工具栏（持仓 / 债券 / 存款 / 明细）
   * 与内置工具栏共用同一组组件，不要再各写一份「已选 N 条 / 清除选择」。
   */
  const selectionBadge = selectedCount > 0 ? (
    <AdvancedDataTableSelectionBadge count={selectedCount} onClear={clearSelection} />
  ) : null;
  const filterStateBadge = hasAnyFilters ? (
    <AdvancedDataTableFilterStateBadge
      filteredCount={filterCounts?.filtered ?? filteredRows.length}
      totalCount={filterCounts?.total ?? rows.length}
      onClear={clearFilters}
    />
  ) : null;
  /** 内置工具栏（default）一次给全两枚；custom 工具栏可以只留筛选胶囊，选择徽标由页面钉在按钮旁。 */
  const tableStateControls = (
    <>
      {selectionBadge}
      {filterStateBadge}
    </>
  );
  const headerPaddingClass = compactRows ? "px-3 py-1" : HEADER_PADDING_CLASS[rowHeightMode];
  const cellPaddingClass = "px-3";
  const selectPaddingClass = "px-2";
  const bodyTextClass = compactRows ? "text-xs" : BODY_TEXT_CLASS[rowHeightMode];
  const bodyColSpan = ((selectable || draggableRows) ? 1 : 0) + visibleColumns.length || 1;
  const showToolbar =
    toolbarMode !== "none" &&
    (
      toolbarMode === "default" ||
      !!toolbarLeftContent ||
      !!toolbarRightContent ||
      showColumnVisibilityButton
    );
  // 还没量到视口宽度时（首帧、或容器刚从隐藏转为可见）先按 100% 撑住，
  // 不让表格以 minTableWidth 这类保底宽度先画一帧。
  const tableWidthStyle: number | "100%" = viewportWidth > 0 ? layout.tableWidth : "100%";
  const hasHorizontalScroll =
    needsHorizontalScroll ||
    (viewportWidth > 0 && layout.tableWidth > viewportWidth + HORIZONTAL_SCROLL_TOLERANCE_PX);

  // 表格总宽变化（拖列宽、显隐列）或滚动容器变宽（窗口 resize，滚动条可能随之出现/消失）后，
  // 钉住的表头列要重新贴一次右边缘，否则会和表体那一列错开。viewportWidth / scrollbarGutterWidth
  // 必须进依赖：只改容器宽度时不会触发 scroll 事件，表头会停在旧位置；滚动条占位也是挂载后才量出来的。
  // 行数也要：首帧没有表体行时只能按内容区右边缘定位，数据到齐后表体那一格才会出现。
  useLayoutEffect(() => {
    syncHeaderToScrollLeft(viewportRef.current?.scrollLeft ?? 0);
  }, [syncHeaderToScrollLeft, tableWidthStyle, viewportWidth, scrollbarGutterWidth, filteredRows.length]);

  const handleViewportScroll = useCallback((event: ReactUIEvent<HTMLDivElement>) => {
    syncHeaderToScrollLeft(event.currentTarget.scrollLeft);
    // 提示层自己监听 scroll（capture）后立即收起，与这里不必重复。
  }, [syncHeaderToScrollLeft]);

  /**
   * 键盘操作（行导航）。
   *
   *    ↑ / ↓            上一行 / 下一行（首帧没有活动行时，↓ 落到第一行、↑ 落到最后一行）
   *    Home / End       第一行 / 最后一行
   *    PageUp/PageDown  上一页 / 下一页（内置分页或调用方给了 `onPageStep` 时翻页；
   *                     两者都没有时才按视口高度翻一屏）
   *    Shift + 上述     从锚点行扩展选区（勾选，仅 selectable）
   *    Enter            等同「点这一行」：需要时先勾选，再触发 onRowClick
   *    空格             只勾选，不打开
   *    Esc              收起活动行（焦点仍留在表里，Tab 可继续离开）
   *
   * 只在按键**落在滚动容器本身**时处理：焦点在行内的按钮 / 输入框 / 勾选框上时，
   * 方向键和空格属于那个控件，表格不抢。
   */
  function handleViewportKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (event.defaultPrevented) return;
    if (event.target !== event.currentTarget) return;
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    // 拖拽进行中（行长按拾起、列长按拾起）键盘不是当前手势，别插一脚。
    if (draggedRowKey || longPressRowKey || longPressColumnKey) return;
    const rowCount = displayRowItems.length;
    if (rowCount === 0) return;

    const currentIndex = activeRowIndex;
    const currentItem = currentIndex >= 0 ? displayRowItems[currentIndex] : null;
    // 不分页的表格（明细这类由调用方自己切页）没有「下一页」可翻，退化成翻一屏。
    const pageStep = (() => {
      const viewportHeight = viewportRef.current?.clientHeight ?? 0;
      if (viewportHeight <= 0) return 10;
      return Math.max(1, Math.floor(viewportHeight / Math.max(1, rowHeight)) - 1);
    })();
    const canFlipPage = hasPagination && pageCount > 1;
    const flipPage = (delta: 1 | -1) => {
      const nextPage = Math.min(pageCount, Math.max(1, currentPage + delta));
      if (nextPage === currentPage) return;
      // 页码在调用方手里，等活动页的行真正渲染出来再落活动行（见 pendingPageLanding 的 effect）。
      pendingPageLandingRef.current = { page: nextPage, landing: delta > 0 ? "first" : "last" };
      paginationOnPageChange?.(nextPage);
    };
    // 外部翻页（明细页这类自己管页码的表）：记下翻页前的首尾行，等新页数据到了再落活动行。
    const requestExternalPageStep = (delta: 1 | -1) => {
      const beforeFirstKey = displayRowItems[0]?.key ?? null;
      const beforeLastKey = displayRowItems[displayRowItems.length - 1]?.key ?? null;
      const handled = onPageStep?.(delta) ?? false;
      if (!handled) return;
      pendingPageLandingRef.current = {
        page: null,
        landing: delta > 0 ? "first" : "last",
        beforeFirstKey,
        beforeLastKey,
      };
    };

    const focusRow = (targetIndex: number, options?: { extendSelection?: boolean }) => {
      const clamped = Math.max(0, Math.min(rowCount - 1, targetIndex));
      const item = displayRowItems[clamped];
      if (!item) return;
      if (options?.extendSelection && selectable) {
        const anchorKey = keyboardSelectionAnchorRef.current
          ?? (currentIndex >= 0 ? displayRowItems[currentIndex]?.key : null)
          ?? item.key;
        const anchorIndex = displayRowItems.findIndex((entry) => entry.key === anchorKey);
        if (anchorIndex >= 0) {
          keyboardSelectionAnchorRef.current = anchorKey;
          const [from, to] = anchorIndex <= clamped ? [anchorIndex, clamped] : [clamped, anchorIndex];
          const nextKeys = new Set(effectiveSelectedKeys);
          for (let index = from; index <= to; index += 1) {
            const entry = displayRowItems[index];
            if (entry && (rowSelectable?.(entry.row, entry.index) ?? true)) nextKeys.add(entry.key);
          }
          setSelection(nextKeys);
        }
      } else {
        keyboardSelectionAnchorRef.current = null;
      }
      setActiveRowKey(item.key);
    };

    const extendSelection = event.shiftKey;
    switch (event.key) {
      case "ArrowDown":
        event.preventDefault();
        focusRow(currentIndex < 0 ? 0 : currentIndex + 1, { extendSelection });
        return;
      case "ArrowUp":
        event.preventDefault();
        focusRow(currentIndex < 0 ? rowCount - 1 : currentIndex - 1, { extendSelection });
        return;
      case "Home":
        event.preventDefault();
        focusRow(0, { extendSelection });
        return;
      case "End":
        event.preventDefault();
        focusRow(rowCount - 1, { extendSelection });
        return;
      case "PageDown":
        event.preventDefault();
        if (canFlipPage) {
          flipPage(1);
          return;
        }
        // 调用方接管分页时，到头就停（不再退化成翻一屏）。
        if (onPageStep) {
          requestExternalPageStep(1);
          return;
        }
        focusRow((currentIndex < 0 ? 0 : currentIndex) + pageStep, { extendSelection });
        return;
      case "PageUp":
        event.preventDefault();
        if (canFlipPage) {
          flipPage(-1);
          return;
        }
        if (onPageStep) {
          requestExternalPageStep(-1);
          return;
        }
        focusRow((currentIndex < 0 ? 0 : currentIndex) - pageStep, { extendSelection });
        return;
      case "Enter": {
        event.preventDefault();
        if (!currentItem) {
          focusRow(0);
          return;
        }
        // 与鼠标点行完全同一条路径：需要先勾选的外层（selectOnRowClick）先勾选，再打开。
        const isSelectableRow = selectable && (rowSelectable?.(currentItem.row, currentItem.index) ?? true);
        if (isSelectableRow && selectOnRowClick) {
          toggleRow(currentItem.key, !effectiveSelectedKeys.has(currentItem.key));
        }
        onRowClick?.(currentItem.row, currentIndex);
        return;
      }
      case " ":
      case "Spacebar": {
        if (!currentItem) {
          event.preventDefault();
          focusRow(0);
          return;
        }
        const isSelectableRow = selectable && (rowSelectable?.(currentItem.row, currentItem.index) ?? true);
        if (!isSelectableRow) return;
        // 空格默认会滚动视口，勾选时必须吃掉。
        event.preventDefault();
        toggleRow(currentItem.key, !effectiveSelectedKeys.has(currentItem.key));
        return;
      }
      case "Escape":
        if (!activeRowKey) return;
        event.preventDefault();
        keyboardSelectionAnchorRef.current = null;
        setActiveRowKey(null);
        return;
      default:
        return;
    }
  }

  const summaryAtFooter = summaryRow && summaryRowPlacement === "footer" ? summaryRow : null;

  return (
    <div
      ref={tableRootRef}
      className={fillHeight ? "flex h-full min-h-0 flex-col" : "min-h-0"}
      // 行操作按钮的比例变量挂在整张表上：行内按钮无论画在 rowActions 还是普通列里，
      // 都按同一个「行内容高 × 0.85」显示。
      style={rowActionsSizeStyle}
    >
      {showToolbar ? (
        <div
          data-batch-popover-boundary
          data-advanced-table-toolbar
          className="flex shrink-0 items-center justify-between gap-x-3 border-b border-slate-100 bg-white px-3 py-1.5"
        >
          {/* 工具栏恒为一行（2026-12-14 用户：「所有 ADT 表格的表头最多一行」）：
              不换行，左区放不下就横向滚动（滚动条不占高度），右侧「表头设置」等按钮始终钉住。 */}
          <div className="advanced-table-toolbar-scroll flex min-w-0 flex-1 items-center gap-2 overflow-x-auto text-[11px] text-slate-500 [&>*]:shrink-0">
            {toolbarMode === "custom" ? (
              <>
                {toolbarLeftContent}
                <span
                  aria-live="polite"
                  className={`whitespace-nowrap text-[11px] font-medium text-blue-700 transition-opacity ${draggedRowKey ? "opacity-100" : "pointer-events-none w-0 overflow-hidden opacity-0"}`}
                >
                  {t("advancedTable.cancelDragHint")}
                </span>
                {showTableStateInCustomToolbar && showSelectionBadgeInCustomToolbar ? selectionBadge : null}
                {showTableStateInCustomToolbar ? filterStateBadge : null}
              </>
            ) : (
              <>
                {toolbarLeftContent}
                {selectedCount > 0 ? batchActionSlot : null}
                {selectedCount > 0 ? batchActions.map((action) => {
                  const icon = inferBatchActionIcon(action);
                  const title = action.title ?? action.label;
                  return (
                    <button
                      key={action.label}
                      type="button"
                      onClick={action.onClick}
                      disabled={action.disabled}
                      onPointerEnter={icon ? (event) => {
                        if (event.pointerType === "touch" || action.disabled) return;
                        cellHint.enter(event.currentTarget, {
                          key: `advanced-table-batch:${action.label}`,
                          items: [{ id: "batch-action", label: title }],
                          maxShows: TABLE_HINT_MAX_SHOWS,
                        });
                      } : undefined}
                      onPointerLeave={icon ? () => cellHint.leave(`advanced-table-batch:${action.label}`) : undefined}
                      className={
                        icon
                          ? `flex h-6 w-6 items-center justify-center rounded border transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${batchActionToneClass(action.tone ?? "primary")}`
                          : "secondary-button h-7 px-2 text-xs"
                      }
                      aria-label={action.ariaLabel ?? title}
                    >
                      {icon ?? action.label}
                    </button>
                  );
                }) : null}
                {tableStateControls}
                {toolbarTitle ? <span className="font-semibold text-slate-700">{toolbarTitle}</span> : null}
                <span
                  aria-live="polite"
                  className={`whitespace-nowrap text-[11px] font-medium text-blue-700 transition-opacity ${draggedRowKey ? "opacity-100" : "pointer-events-none w-0 overflow-hidden opacity-0"}`}
                >
                  {t("advancedTable.cancelDragHint")}
                </span>
              </>
            )}
          </div>
          <div data-advanced-table-toolbar-actions className="flex shrink-0 items-center justify-end gap-2">
            {/*
              「显示范围」常驻渲染：它的出现时机不能挂在 `effectiveDateRangeBounds` 上，
              否则时间轴还没到（表格已经画完了）这一格才补出来，工具栏整体右移一下；
              而且那一刻值看起来像是「ADT 算完才有的」。范围值只来自父层受控 props，
              这里不读 rows、不读筛选、不读分页。
            */}
            {showDateRangeFilter ? (
              <DateRangeSliderFilter
                from={activeDateRange.from}
                to={activeDateRange.to}
                min={effectiveDateRangeBounds?.min ?? ""}
                max={effectiveDateRangeBounds?.max ?? ""}
                futureMax={effectiveDateRangeBounds?.futureMax ?? undefined}
                boundsLoading={dateRangeBoundsLoading}
                onOpen={onDateRangeBoundsRefresh}
                onChange={applyDateRange}
              />
            ) : null}
            {toolbarRightContent ? (
              /* 基宽取内容（auto）而不是固定的 24rem：固定基宽与实际内容宽不符时，
                 （基宽+设置按钮）会被判为放不下，把设置按钮单独挤到第二行
                 （2026-11-04 用户反馈账单导入预览里「创建往来款账户/共 N 条」一行
                 与「表头设置」分家）。内容宽上不封顶（max-w-full），窄行时整组
                 仍会作为整体换行，行为与原来一致。 */
              <div className="min-w-0 max-w-full flex-[1_1_auto]">
                {toolbarRightContent}
              </div>
            ) : null}
            {showColumnVisibilityButton ? (
              /* `flex` 不是摆设：只有 `relative` 时这里会走行内格式化，外层 strut 的
                 line-height（24px）会把容器撑到 24px，比里面的按钮高 4px，按钮在工具栏
                 里垂直居中后就离卡片上边缘比左右多 2px。flex 让容器高度只跟按钮走。 */
              <div ref={columnMenuRef} className="relative flex">
                <button
                  type="button"
                  data-advanced-table-column-settings
                  onClick={() => {
                    setExternalColumnMenuAnchor(null);
                    setMenuOpen((open) => !open);
                  }}
                  onPointerEnter={(event) => {
                    if (event.pointerType === "touch") return;
                    cellHint.enter(event.currentTarget, {
                      key: "advanced-table-column-settings",
                      items: [{ id: "column-settings", label: t("table.columnSettings") }],
                      maxShows: TABLE_HINT_MAX_SHOWS,
                    });
                  }}
                  onPointerLeave={() => cellHint.leave("advanced-table-column-settings")}
                  onPointerDown={() => cellHint.press()}
                  className="secondary-button h-7 px-2 text-xs"
                  aria-label={t("table.columnSettings")}
                >
                  <SlidersHorizontal className="h-3.5 w-3.5" />
                </button>
                {menuOpen && !externalColumnMenuAnchor ? (
                  <div className="absolute right-0 top-8 z-50 w-44 rounded-lg border border-slate-200 bg-white p-2 shadow-soft">
                    {columnVisibilityMenuContent}
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>
        </div>
      ) : null}
      {menuOpen && externalColumnMenuAnchor ? (
        <div
          ref={columnMenuRef}
          className="fixed z-50 w-44 rounded-lg border border-slate-200 bg-white p-2 shadow-soft"
          style={{ top: externalColumnMenuAnchor.top, right: externalColumnMenuAnchor.right }}
        >
          {columnVisibilityMenuContent}
        </div>
      ) : null}

      {/* 表头：与表体共用同一份列宽，但渲染在滚动容器**外面** ——
          纵向滚动条因此只覆盖数据区，不从表头上沿开始；横向滚动时内层用 transform 跟随。
          `advanced-table-header` 是给 FT 卡片画表格外框用的锚点（与表体 `.advanced-table-viewport`
          是一对兄弟，边框拆成「表头上/左/右 + 表体左/右/下」，见 globals.css）。不要删这个类名，
          否则卡片里的表格会重新贴边、并且丢掉圆角。 */}
      <div
        className={`advanced-table-header shrink-0 overflow-hidden ${ADVANCED_TABLE_HEAD_SURFACE_CLASS}`}
        style={{ paddingRight: scrollbarGutterWidth }}
      >
        <div ref={headerInnerRef} className="will-change-transform" style={{ width: tableWidthStyle }}>
          <table className={`table-fixed border-separate border-spacing-0${columnDividers ? " [&_th]:border-r [&_th]:border-slate-200" : ""}`} style={{ width: tableWidthStyle }}>
            <colgroup>
              {(selectable || draggableRows) ? <col style={{ width: layout.controlWidth }} /> : null}
              {visibleColumns.map((column) => <col key={column.key} style={{ width: layout.colWidths[column.key] ?? column.width }} />)}
            </colgroup>
            <thead className={ADVANCED_TABLE_HEAD_SURFACE_CLASS}>
              <tr data-advanced-table-header-row style={{ height: rowHeight }}>
                {/* 勾选列的表头多一个「反选」按钮，所以内边距比表体紧一档（px-1），
                    否则勾选框 + 反选按钮放不进控制列。 */}
                {(selectable || draggableRows) ? (
                  <th className={`border-b border-slate-200 text-center ${selectable ? "px-1" : selectPaddingClass}`}>
                    {selectable ? (
                      <div className="flex items-center justify-center gap-1">
                        <input
                          type="checkbox"
                          checked={allSelected}
                          ref={(input) => {
                            if (input) input.indeterminate = partiallySelected;
                          }}
                          onChange={(event) => toggleAllRows(event.target.checked)}
                          className="h-3.5 w-3.5 shrink-0 rounded border-slate-300"
                          aria-label={t("table.selectAll")}
                        />
                        {/* 反选只作用于当前可见行（当前页），不跨页 —— 见 invertVisibleSelection。 */}
                        <button
                          type="button"
                          onClick={invertVisibleSelection}
                          disabled={displayRowItems.length === 0}
                          onPointerEnter={(event) => {
                            if (event.pointerType === "touch" || displayRowItems.length === 0) return;
                            cellHint.enter(event.currentTarget, {
                              key: "advanced-table-invert-selection",
                              items: [{ id: "invert", label: t("table.invertSelectionHint") }],
                              maxShows: TABLE_HINT_MAX_SHOWS,
                            });
                          }}
                          onPointerLeave={() => cellHint.leave("advanced-table-invert-selection")}
                          onPointerDown={() => cellHint.press()}
                          aria-label={t("table.invertSelection")}
                          data-advanced-table-invert-selection
                          className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-slate-500 transition-colors hover:bg-slate-200/70 hover:text-blue-600 disabled:cursor-not-allowed disabled:opacity-40"
                        >
                          <ArrowRightLeft className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    ) : null}
                  </th>
                ) : null}
                {visibleColumns.map((column) => {
                  const isDraggedColumn = draggedColumnKey === column.key;
                  const isLongPressPending = longPressColumnKey === column.key;
                  const columnDrop = columnDropTarget?.key === column.key ? columnDropTarget : null;
                  // 表头提示的内容和顺序在这里定死：第一条永远讲「这一列能不能被拾起」，
                  // 第二条永远讲「点 / 双击这一列的字段名会发生什么」，Shift 双击排序说明并入第二条，
                  // 避免三枚药丸纵向堆叠过高遮住下方内容。
                  const canReorderColumn = column.key !== "__row_actions";
                  const sortableColumn = !!sortable && !!(column.sortValue || column.filterText);
                  const filterableColumn = !!showFilters && !!column.filterText;
                  // 这一列的排序位次：1=主键，2=次级键，0=未参与。方向取各自那一级的方向。
                  const sortRank = sortState?.key === column.key
                    ? 1
                    : sortState?.secondary?.key === column.key ? 2 : 0;
                  const columnSortDirection = sortRank === 1
                    ? sortState!.direction
                    : sortRank === 2 ? sortState!.secondary!.direction : null;
                  const columnHintKey = `advanced-table-header:${column.key}`;
                  const columnHintItems: HintItem[] = [];
                  if (canReorderColumn) {
                    columnHintItems.push({ id: "drag", icon: "drag", label: t("advancedTable.columnDragHint") });
                  }
                  if (sortableColumn || filterableColumn) {
                    const sortedAsc = columnSortDirection === "asc";
                    const sortedDesc = columnSortDirection === "desc";
                    // 文案复用既有的「排序 + 双击筛选」组合键：同一列在三种状态下说的是同一件事，
                    // 只是把「点击之后会变成什么」讲清楚。
                    const actionHint = sortableColumn
                      ? filterableColumn
                        ? sortedAsc
                          ? t("advancedTable.sortAscDesc")
                          : sortedDesc
                            ? t("advancedTable.sortDescCancel")
                            : t("advancedTable.sortClickFilter")
                        : sortedAsc
                          ? t("advancedTable.sortAsc")
                          : sortedDesc
                            ? t("advancedTable.sortDesc")
                            : t("advancedTable.sortClick")
                      : t("advancedTable.doubleClickFilter", { label: labelText(column.label, column.key) });
                    columnHintItems.push({
                      id: "sort-filter",
                      icon: sortableColumn ? "sort" : "filter",
                      label: sortableColumn ? `${actionHint}${t("advancedTable.sortShiftHint")}` : actionHint,
                    });
                  }
                  return (
                  <th
                    key={column.key}
                    data-advanced-table-header-cell={column.key}
                    // 钉住的列：transform 由 syncHeaderToScrollLeft 反向补偿（表头在滚动容器外）。
                    data-advanced-table-sticky-header={column.sticky === "right" ? "" : undefined}
                    // 排序状态用 aria-sort 播报，视觉提示（点击排序 / 双击筛选）走统一提示层。
                    aria-sort={sortableColumn ? (columnSortDirection ? (columnSortDirection === "asc" ? "ascending" : "descending") : "none") : undefined}
                    // 按住表头 0.4s 拾起该列，左右拖动调整位置（「行操作」列钉在最右，不参与）。
                    onPointerDown={(event) => {
                      // 按下即收起刚刚弹出的提示：手势已经开始，提示会挡住落点。
                      headerHint.press(columnHintKey);
                      handleColumnPointerDown(event, column.key);
                    }}
                    onPointerEnter={(event) => {
                      // 触屏没有 hover 语义；长按另有手势提示，不在指针进入时弹。
                      if (event.pointerType === "touch") return;
                      // 横向锚点仍是当前表头单元格（贴近鼠标所在的列），纵向以整张表容器的上边界为界：
                      // 提示浮到表格外侧上方，不盖住表头字段名或表体数据行。
                      headerHint.enter(event.currentTarget, { key: columnHintKey, items: columnHintItems, boundary: tableRootRef.current ?? undefined });
                    }}
                    onPointerLeave={() => headerHint.leave(columnHintKey)}
                    className={["relative select-none border-b border-slate-200 text-center text-xs font-semibold text-slate-600", headerPaddingClass, column.headerClassName ?? "", isDraggedColumn ? "opacity-40" : "", isLongPressPending ? "bg-blue-50/70" : "", column.sticky === "right" ? "z-[3] bg-[#fbfaf7] shadow-[-6px_0_6px_-6px_rgba(15,23,42,0.14)]" : ""].join(" ")}
                    style={columnDrop
                      ? { boxShadow: columnDrop.position === "before" ? "inset 2px 0 0 #3b82f6" : "inset -2px 0 0 #3b82f6" }
                      : undefined}
                  >
                    <div className="flex min-w-0 items-center justify-center gap-1">
                      {sortableColumn ? (
                        <>
                          <span
                            className={`block min-w-0 truncate cursor-pointer select-none text-xs font-semibold transition-transform duration-200 ${sortRank > 0 ? "text-blue-600" : (filters[column.key]?.length ?? 0) > 0 ? "text-purple-600" : "text-slate-600"} ${columnSortDirection === "desc" ? "rotate-180" : ""}`}
                            onClick={(event) => handleHeaderLabelClick(column.key, { sortable: true, canOpenFilter: showFilters && !!column.filterText }, event.shiftKey, event.currentTarget)}
                          >
                            {labelText(column.label, column.key)}
                          </span>
                          {/* 双重排序时给出 1 / 2 位次徽标：实心为主键、浅色为次键，让两级一目了然。 */}
                          {sortRank > 0 ? (
                            <span
                              aria-hidden="true"
                              className={`shrink-0 rounded px-1 text-[10px] font-bold leading-tight ${sortRank === 1 ? "bg-blue-600 text-white" : "bg-blue-100 text-blue-700"}`}
                            >
                              {sortRank}
                            </span>
                          ) : null}
                        </>
                      ) : (
                        <span
                          className={`block min-w-0 truncate text-xs font-semibold ${((filters[column.key]?.length ?? 0) > 0) ? "text-purple-600" : "text-slate-600"} ${showFilters && column.filterText ? "cursor-pointer hover:text-purple-600" : ""}`}
                          onClick={showFilters && column.filterText
                            ? (event) => handleHeaderLabelClick(column.key, { sortable: false, canOpenFilter: true }, event.shiftKey, event.currentTarget)
                            : undefined}
                        >
                          {labelText(column.label, column.key)}
                        </span>
                      )}
                      {/* 该列有筛选时，字段名右侧就地给一个 X：只清这一列的筛选，不动其它列。
                          用绝对定位挂在单元格右侧留白里，窄列（如「交易类型」）不会被挤成省略号。 */}
                      {(filters[column.key]?.length ?? 0) > 0 ? (
                        <button
                          type="button"
                          data-advanced-table-clear-column-filter={column.key}
                          onPointerDown={(event) => event.stopPropagation()}
                          onClick={(event) => {
                            event.stopPropagation();
                            clearColumnFilter(column.key);
                          }}
                          className="absolute right-0.5 top-1/2 z-[5] flex h-3.5 w-3.5 -translate-y-1/2 items-center justify-center rounded text-purple-600 transition-colors hover:bg-purple-100 hover:text-purple-700"
                          aria-label={t("table.clearFilters")}
                        >
                          <X className="h-2.5 w-2.5" />
                        </button>
                      ) : null}
                      {showFilters && column.filterText ? (
                        column.filterKind === "dateRange" ? (
                          <DateRangeColumnFilter
                            label={labelText(column.label, column.key)}
                            from={filters[column.key]?.[0] ?? ""}
                            to={filters[column.key]?.[1] ?? ""}
                            open={activeFilterColumn === column.key}
                            labelClassName="hidden"
                            showTrigger={false}
                            onToggleOpen={() => setActiveFilterColumn((current) => current === column.key ? null : column.key)}
                            onClose={() => setActiveFilterColumn(null)}
                            onChange={({ from, to }) =>
                              setFilters((prev) => {
                                if (!from && !to) {
                                  const next = { ...prev };
                                  delete next[column.key];
                                  return next;
                                }
                                return { ...prev, [column.key]: [from, to] };
                              })
                            }
                          />
                        ) : column.filterKind === "numberRange" ? (
                          <NumberRangeColumnFilter
                            label={labelText(column.label, column.key)}
                            from={filters[column.key]?.[0] ?? ""}
                            to={filters[column.key]?.[1] ?? ""}
                            open={activeFilterColumn === column.key}
                            labelClassName="hidden"
                            showTrigger={false}
                            onToggleOpen={() => setActiveFilterColumn((current) => current === column.key ? null : column.key)}
                            onClose={() => setActiveFilterColumn(null)}
                            onChange={({ from, to }) =>
                              setFilters((prev) => {
                                if (!from && !to) {
                                  const next = { ...prev };
                                  delete next[column.key];
                                  return next;
                                }
                                return { ...prev, [column.key]: [from, to] };
                              })
                            }
                          />
                        ) : column.filterKind === "text" ? (
                          <TextColumnFilter
                            label={labelText(column.label, column.key)}
                            value={filters[column.key]?.[0] ?? ""}
                            open={activeFilterColumn === column.key}
                            labelClassName="hidden"
                            showTrigger={false}
                            onToggleOpen={() => setActiveFilterColumn((current) => current === column.key ? null : column.key)}
                            onClose={() => setActiveFilterColumn(null)}
                            onChange={(value) =>
                              setFilters((prev) => {
                                if (!value) {
                                  const next = { ...prev };
                                  delete next[column.key];
                                  return next;
                                }
                                return { ...prev, [column.key]: [value] };
                              })
                            }
                          />
                        ) : (
                          <TableColumnFilter
                            label={labelText(column.label, column.key)}
                            options={effectiveFilterMeta.columnKey === column.key ? effectiveFilterMeta.options : []}
                            optionCounts={effectiveFilterMeta.columnKey === column.key ? effectiveFilterMeta.counts : undefined}
                            optionTitles={effectiveFilterMeta.columnKey === column.key ? effectiveFilterMeta.titles : undefined}
                            optionSearchText={effectiveFilterMeta.columnKey === column.key ? effectiveFilterMeta.searchText : undefined}
                            selectedValues={filters[column.key] ?? []}
                            // 反选语义只有在候选值齐全时才成立：服务端分页却没拿到
                            // 整窗口的行（备料分块还在路上）时，`options` 只是其中一部分，
                            // 按「排除它」下发会把没列出来的值一起排掉。
                            optionsComplete={!remoteFilters || ((filterOptionRows?.length ?? 0) > 0 && filterOptionRowsComplete)}
                            open={activeFilterColumn === column.key}
                            showLabel={false}
                            showTrigger={false}
                            onToggleOpen={() => setActiveFilterColumn((current) => current === column.key ? null : column.key)}
                            onClose={() => setActiveFilterColumn(null)}
                            onChange={(values) =>
                              setFilters((prev) => {
                                if (!values || values.length === 0) {
                                  const next = { ...prev };
                                  delete next[column.key];
                                  return next;
                                }
                                return { ...prev, [column.key]: values };
                              })
                            }
                          />
                        )
                      ) : null}
                    </div>
                    <div
                      aria-hidden="true"
                      data-advanced-table-resize-handle={column.key}
                      className="absolute right-[-3px] top-0 z-20 h-full w-2 cursor-col-resize touch-none select-none bg-transparent transition-colors hover:bg-blue-300/40"
                      onMouseDown={(event) => beginResize(event, column)}
                    />
                  </th>
                  );
                })}
              </tr>
            </thead>
          </table>
        </div>
      </div>
      <div
        ref={viewportRef}
        onScroll={handleViewportScroll}
        // 键盘入口：表体滚动容器本身是一个 Tab 停靠点（行内的按钮/输入框照旧各自成停靠点），
        // 进来后方向键在行间移动活动行，不再额外给每一行加 tabIndex。
        tabIndex={displayRowItems.length > 0 ? 0 : -1}
        role="region"
        aria-label={t("advancedTable.keyboardNav")}
        onKeyDown={handleViewportKeyDown}
        className={
          fillHeight
            ? `advanced-table-viewport outline-none ${ADVANCED_TABLE_BODY_SURFACE_CLASS} ${hasHorizontalScroll ? "overflow-x-auto" : "overflow-x-hidden"} min-h-0 flex-1 overflow-y-scroll [scrollbar-gutter:stable]`
            : `advanced-table-viewport outline-none ${ADVANCED_TABLE_BODY_SURFACE_CLASS} ${hasHorizontalScroll ? "overflow-x-auto" : "overflow-x-hidden"} overflow-y-scroll [scrollbar-gutter:stable]`
        }
      >
        <table className={`table-fixed border-separate border-spacing-0${columnDividers ? " [&_td]:border-r [&_td]:border-slate-100" : ""}`} style={{ width: tableWidthStyle }}>
          <colgroup>
            {(selectable || draggableRows) ? <col style={{ width: layout.controlWidth }} /> : null}
            {visibleColumns.map((column) => <col key={column.key} style={{ width: layout.colWidths[column.key] ?? column.width }} />)}
          </colgroup>
          <tbody className={`${bodyTextClass} ${ADVANCED_TABLE_BODY_SURFACE_CLASS}`}>
            {shouldVirtualizeRows && virtualPaddingTop > 0 ? (
              <tr aria-hidden="true">
                <td colSpan={bodyColSpan} style={{ height: virtualPaddingTop, padding: 0, border: 0 }} />
              </tr>
            ) : null}
            {displayRowItems.length > 0 ? renderedRowItems.map(({ item: { row, index, key }, displayIndex, virtualRow }) => {
              const isSelected = effectiveSelectedKeys.has(key);
              const hasSelectedPreviousRow = displayIndex > 0
                && effectiveSelectedKeys.has(displayRowItems[displayIndex - 1]?.key ?? "");
              const hasSelectedNextRow = displayIndex < displayRowItems.length - 1
                && effectiveSelectedKeys.has(displayRowItems[displayIndex + 1]?.key ?? "");
              const isSelectableRow = selectable && (rowSelectable?.(row, index) ?? true);
              const dragDisabled = rowDragDisabled?.(row, index) ?? false;
              const isDragging = draggedRowKey != null;
              const isDraggedRow = draggedRowKey === key;
              const isLongPressPending = longPressRowKey === key;
              const isAllowedDropTarget = dragTarget
                ? canDropOnRow(row, index, key, dragDisabled, dragTarget.position)
                : false;
              const isBlockedDropTarget = isDragging && !isDraggedRow && !isAllowedDropTarget;
              // 键盘活动行：只在表格真的有焦点时画环，鼠标点完就去别处时不会留一圈「幽灵高亮」。
              const isKeyboardActive = tableViewportFocused && activeRowKey === key;
              const toggleCurrentRow = () => {
                if (!isSelectableRow || !selectOnRowClick) return;
                toggleRow(key, !isSelected);
              };
              const rowBackgroundClass = rowBackgroundClassByKey.get(key);
              const baseRowClassName = rowClassName?.(row, displayIndex) ?? (rowBackgroundClass ? "" : "hover:bg-slate-50");
              const selectionShadow = isSelected
                ? [
                    "inset 4px 0 0 #2563eb",
                    "inset -1px 0 0 #60a5fa",
                    hasSelectedPreviousRow ? "" : "inset 0 1px 0 #2563eb",
                    hasSelectedNextRow ? "" : "inset 0 -1px 0 #2563eb",
                  ].filter(Boolean).join(", ")
                : undefined;
              const selectionEndCellStyle = isSelected && !hasSelectedNextRow
                ? { borderBottom: "2px solid #2563eb" }
                : undefined;
              return (
                <tr
                  key={key}
                  data-index={virtualRow?.index}
                  data-advanced-row-key={key}
                  data-advanced-table-body-row
                  ref={shouldVirtualizeRows ? rowVirtualizer.measureElement : undefined}
                  onClick={(event) => {
                    if (suppressNextClickRef.current) {
                      suppressNextClickRef.current = false;
                      return;
                    }
                    if (hasActiveTextSelection(event.currentTarget)) return;
                    // 点过哪一行，Tab 回表格时方向键就从哪一行继续走。
                    setActiveRowKey(key);
                    toggleCurrentRow();
                    onRowClick?.(row, displayIndex);
                  }}
                  onDoubleClick={onRowDoubleClick ? (event) => {
                    if (isInteractiveRowTarget(event.target)) return;
                    onRowDoubleClick(row, displayIndex);
                  } : undefined}
                  onPointerDown={draggableRows
                    ? (event) => handleRowPointerDown(event, key, dragDisabled)
                    : undefined}
                  onDragOver={(event) => handleRowDragOver(event, row, index, key, dragDisabled)}
                  onDrop={(event) => handleRowDrop(event, row, index, key, dragDisabled)}
                  className={[
                    rowBackgroundClass,
                    baseRowClassName,
                    isSelectableRow && selectOnRowClick ? "cursor-pointer" : "",
                    isBlockedDropTarget ? "cursor-not-allowed" : "",
                    isLongPressPending ? "select-none bg-slate-100/80" : "",
                    isDraggedRow
                      ? (pointerDragActive
                        // 整行已被「拿起」悬浮在指针下面，原位留一个空的蓝色虚线槽位，明确标出「松手插这里」。
                        ? "relative z-10 select-none bg-blue-50/70 outline outline-2 outline-dashed outline-blue-500 outline-offset-[-2px] [&>td>*]:invisible"
                        : "relative z-10 bg-blue-50/80 outline outline-2 outline-blue-500 outline-offset-[-2px] shadow-[inset_0_0_0_1px_#2563eb]")
                      : "",
                    isKeyboardActive
                      ? "relative z-[2] outline outline-2 outline-blue-600 outline-offset-[-2px]"
                      : "",
                    isSelected
                      ? "relative z-[1] bg-blue-50/75 hover:bg-blue-100/80"
                      : "",
                  ].filter(Boolean).join(" ")}
                  style={{
                    height: rowHeight,
                    ...(selectionShadow ? { boxShadow: selectionShadow } : {}),
                    // iOS 的「长按呼出菜单」不受 user-select 控制，只能靠 touch-callout 关掉。
                    ...(isLongPressPending || (isDraggedRow && pointerDragActive) ? { WebkitTouchCallout: "none" as const } : {}),
                  }}
                >
                  {(selectable || draggableRows) ? (
                    <td
                      data-advanced-table-row-controls
                      className={`border-b border-slate-100 text-center ${selectPaddingClass}`}
                      style={{ ...rowCellPaddingStyle, ...selectionEndCellStyle }}
                    >
                      <div className="flex items-center justify-center gap-1">
                        {draggableRows ? (
                          rowDragHandleContent?.(row, index, dragDisabled) ?? (
                            <button
                              type="button"
                              draggable={!dragDisabled}
                              data-row-drag-handle
                              onClick={(event) => event.stopPropagation()}
                              onDragStart={(event) => handleRowDragStart(event, key, dragDisabled)}
                              onDragEnd={handleRowDragEnd}
                              onPointerEnter={(event) => {
                                if (event.pointerType === "touch" || dragDisabled) return;
                                cellHint.enter(event.currentTarget, {
                                  key: `advanced-table-row-drag:${key}`,
                                  countKey: "advanced-table-row-drag",
                                  items: [{ id: "row-drag", icon: "drag", label: t("advancedTable.dragSort") }],
                                  maxShows: TABLE_HINT_MAX_SHOWS,
                                });
                              }}
                              onPointerLeave={() => cellHint.leave(`advanced-table-row-drag:${key}`)}
                              onPointerDown={() => cellHint.press()}
                              className={`flex h-5 w-4 items-center justify-center rounded text-slate-300 transition hover:bg-slate-100 hover:text-slate-500 ${dragDisabled ? "cursor-not-allowed opacity-30" : "cursor-grab active:cursor-grabbing"}`}
                              aria-label={t("advancedTable.dragSort")}
                            >
                              <SpriteIcon name="grip-vertical" className="h-3.5 w-3.5" />
                            </button>
                          )
                        ) : null}
                        {selectable ? (
                          <input
                            type="checkbox"
                            checked={isSelected}
                            disabled={!isSelectableRow}
                            onClick={(event) => event.stopPropagation()}
                            onChange={(event) => {
                              if (isSelectableRow) toggleRow(key, event.target.checked);
                            }}
                            className="h-3.5 w-3.5 rounded border-slate-300 disabled:cursor-not-allowed disabled:opacity-40"
                            aria-label={t("table.selectRow")}
                          />
                        ) : null}
                      </div>
                    </td>
                  ) : null}
                  {visibleColumns.map((column) => {
                    const cellContent = column.render(row, displayIndex);
                    const rawTitle = column.cellTitle?.(row) ?? column.filterText?.(row) ?? null;
                    const contentText = plainTextOf(cellContent).trim();
                    // 写死规则：hover 只有比可见文字多出信息时才挂 title，
                    // 否则（例如 filterText 顺手兜底成 title）悬浮只是把同一句话再说一遍。
                    const titleText = rawTitle && rawTitle.trim() !== contentText
                      ? rawTitle
                      : null;
                    const cellHintKey = `advanced-table-cell:${key}:${column.key}`;
                    // 截断的单元格用统一提示补全文（与表头提示同一套触发/视觉）：
                    // title 比 DOM 文字多出信息时照常提示；此外若文字被 CSS 截断（如长备注），
                    // 即使 title 与 DOM 全文相同，也要在悬浮时显示完整内容。
                    const clippedHintText = column.truncate
                      ? (titleText || rawTitle?.trim() || contentText)
                      : null;
                    const wrappedContent = column.truncate ? (
                      <div
                        className="min-w-0 truncate"
                        onPointerEnter={clippedHintText ? (event) => {
                          if (event.pointerType === "touch") return;
                          if (!titleText && !isCellTextClipped(event.currentTarget)) return;
                          cellHint.enter(event.currentTarget, {
                            key: cellHintKey,
                            items: [{ id: "cell-text", label: clippedHintText, wrap: true }],
                          });
                        } : undefined}
                        onPointerLeave={clippedHintText ? () => cellHint.leave(cellHintKey) : undefined}
                        onPointerDown={clippedHintText ? () => cellHint.press() : undefined}
                      >
                        {cellContent}
                      </div>
                    ) : cellContent;
                    return (
                      <td
                        key={column.key}
                        // 钉住的表头列以这一格的右边缘为定位基准（见 syncHeaderToScrollLeft）。
                        data-advanced-table-sticky-body={column.sticky === "right" ? "" : undefined}
                        // 钉住的列必须自带不透明底色，否则横向滚动时被压在下层的内容会透上来；
                        // 代价是这一格不跟随行 hover / 斑马纹变色（看起来像独立的浮条）。
                        className={["select-text border-b border-slate-100", bodyTextClass, cellPaddingClass, alignClass(column.align), column.className ?? "", column.sticky === "right" ? "sticky right-0 z-[2] bg-white shadow-[-6px_0_6px_-6px_rgba(15,23,42,0.14)]" : ""].join(" ")}
                        style={{ ...rowCellPaddingStyle, ...selectionEndCellStyle }}
                      >
                        {wrappedContent}
                      </td>
                  );
                })}
                </tr>
              );
            }) : (
              <tr>
                <td className={`px-4 py-8 text-center text-slate-400 ${bodyTextClass}`} colSpan={bodyColSpan}>
                  {emptyText == null ? t("table.empty") : emptyText}
                </td>
              </tr>
            )}
            {shouldVirtualizeRows && virtualPaddingBottom > 0 ? (
              <tr aria-hidden="true">
                <td colSpan={bodyColSpan} style={{ height: virtualPaddingBottom, padding: 0, border: 0 }} />
              </tr>
            ) : null}
          </tbody>
          {summaryRow && !summaryAtFooter ? (
            <tfoot className="sticky bottom-0 z-[1] bg-slate-50/95 backdrop-blur-sm">
              <tr className={summaryRow.rowClassName ?? ""} data-advanced-table-summary-row style={{ height: rowHeight }}>
                {(selectable || draggableRows) ? (
                  <td
                    className={`border-t border-slate-200 text-center ${selectPaddingClass} ${summaryRow.cellClassName ?? ""}`}
                    style={rowCellPaddingStyle}
                  >
                    {summaryRow.selectCell ?? null}
                  </td>
                ) : null}
                {visibleColumns.map((column) => (
                  <td
                    key={column.key}
                    className={[
                      "border-t border-slate-200 font-medium text-slate-700",
                      bodyTextClass,
                      cellPaddingClass,
                      alignClass(column.align),
                      summaryRow.cellClassName ?? "",
                    ].join(" ")}
                    style={rowCellPaddingStyle}
                  >
                    {summaryRow.cells[column.key] ?? null}
                  </td>
                ))}
              </tr>
            </tfoot>
          ) : null}
        </table>
      </div>
      {summaryAtFooter ? (
        <div
          data-advanced-table-summary-footer
          className="shrink-0 overflow-hidden border-t border-slate-200 bg-slate-100"
          // 与表头一样让出滚动条宽度，列才对得齐表体。
          style={{ paddingRight: scrollbarGutterWidth }}
        >
          <div ref={summaryFooterRef} className="will-change-transform" style={{ width: tableWidthStyle }}>
            <table
              className={`table-fixed border-separate border-spacing-0${columnDividers ? " [&_td]:border-r [&_td]:border-slate-200/70" : ""}`}
              style={{ width: tableWidthStyle }}
            >
              <colgroup>
                {(selectable || draggableRows) ? <col style={{ width: layout.controlWidth }} /> : null}
                {visibleColumns.map((column) => <col key={column.key} style={{ width: layout.colWidths[column.key] ?? column.width }} />)}
              </colgroup>
              <tbody>
                <tr className={summaryAtFooter.rowClassName ?? ""} data-advanced-table-summary-row style={{ height: rowHeight }}>
                  {(selectable || draggableRows) ? (
                    <td
                      className={`text-center ${selectPaddingClass} ${summaryAtFooter.cellClassName ?? ""}`}
                      style={rowCellPaddingStyle}
                    >
                      {summaryAtFooter.selectCell ?? null}
                    </td>
                  ) : null}
                  {visibleColumns.map((column) => (
                    <td
                      key={column.key}
                      className={[
                        "font-medium text-slate-700",
                        bodyTextClass,
                        cellPaddingClass,
                        alignClass(column.align),
                        summaryAtFooter.cellClassName ?? "",
                      ].join(" ")}
                      style={rowCellPaddingStyle}
                    >
                      {summaryAtFooter.cells[column.key] ?? null}
                    </td>
                  ))}
                </tr>
              </tbody>
            </table>
          </div>
        </div>
      ) : null}
      {resizeGuide ? (
        <div
          aria-hidden="true"
          data-advanced-table-resize-guide
          className="pointer-events-none fixed z-50 w-px bg-blue-500"
          style={{ left: resizeGuide.x, top: resizeGuide.top, height: resizeGuide.height }}
        />
      ) : null}
    </div>
  );
}
