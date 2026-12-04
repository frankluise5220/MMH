"use client";

import { useEffect } from "react";

/**
 * 全局「清空输入框」：所有手动输入的文本类 input / textarea，只要有内容就在右侧显示一个 ×，
 * 点它清空（并把焦点留在框里）。
 *
 * 为什么不逐个改表单：全站 400+ 个 `<input>`，写法各异（form-input / 表格内联编辑器 /
 * 快捷搜索框），逐个包组件既改不完也容易漏。这里用**事件委托 + 元素标记 + CSS 背景图**
 * 实现，不插入任何 DOM 节点——因此不会干扰 React 的协调，也不会和弹窗 / 下拉的层级打架。
 *
 * 规则：
 *  - 只处理 text / search / email / url / tel / password 与 textarea；number/date 等有自己的
 *    原生控件（spinner、日历按钮），加 × 会重叠，交给各自的组件。
 *  - 跳过 disabled / readOnly，跳过自带清除按钮或右侧挂件的框（`data-no-clear`、
 *    `[data-clearable]` 容器，例如 ClearableNoteField 的备注框，以及用绝对定位压在输入框
 *    右侧的眼睛 / 计算器 / 复制按钮）。
 *  - 值变空立即撤掉 ×；受控组件也能用：清空走原型上的 value setter 再派发 input 事件，
 *    React 的 value tracker 会把它当成一次真实输入。
 */

const CLEARABLE_INPUT_TYPES = new Set(["text", "search", "email", "url", "tel", "password"]);
const TAGGED_ATTR = "data-auto-clear";
const VALUE_ATTR = "data-auto-clear-value";
/** 右侧可点的宽度（px）：与 CSS 里给 × 预留的 1.5rem 内边距对应，触屏再放宽一点。 */
const HIT_ZONE_PX = 30;
/**
 * 小于这个尺寸的框不加 ×：× 本身要占掉右侧约 26px，表头页码那种 `w-8`(32px) 的跳转框
 * 加进去会把数字挤到框外，`h-6` 的行内小框同理。宁可让它靠键盘退格删。
 */
const MIN_FIELD_WIDTH_PX = 64;
const MIN_FIELD_HEIGHT_PX = 22;

function isTextField(target: EventTarget | null): target is HTMLInputElement | HTMLTextAreaElement {
  if (!(target instanceof Element)) return false;
  if (target instanceof HTMLTextAreaElement) return true;
  if (!(target instanceof HTMLInputElement)) return false;
  const type = (target.getAttribute("type") ?? "text").trim().toLowerCase();
  return CLEARABLE_INPUT_TYPES.has(type);
}

/**
 * 输入框右侧是否已经压着别的东西（眼睛、计算器、复制、备注自带的 × 按钮……）。
 * 命中就不加 ×，否则两个图标会叠在一起。只认「绝对定位且贴在右半边」的兄弟节点。
 */
function hasRightAdornment(el: HTMLElement, box: DOMRect) {
  const parent = el.parentElement;
  if (!parent) return false;
  for (const sibling of Array.from(parent.children)) {
    if (sibling === el) continue;
    const position = getComputedStyle(sibling).position;
    if (position !== "absolute" && position !== "fixed") continue;
    const rect = sibling.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) continue;
    if (rect.bottom < box.top || rect.top > box.bottom) continue;
    if (rect.left >= box.left + box.width * 0.55 && rect.right <= box.right + 16) return true;
  }
  return false;
}

function canClear(el: HTMLInputElement | HTMLTextAreaElement) {
  if (el.disabled || el.readOnly) return false;
  if (el.closest("[data-no-clear], [data-clearable]")) return false;
  const style = getComputedStyle(el);
  if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") return false;
  const box = el.getBoundingClientRect();
  // 太窄 / 太矮的框（表头页码跳转框、行内小输入）留不出 × 的位置，加了反而看不清内容。
  if (box.width < MIN_FIELD_WIDTH_PX || box.height < MIN_FIELD_HEIGHT_PX) return false;
  return !hasRightAdornment(el, box);
}

/**
 * 这个节点是否已经完成 React hydration。
 *
 * 关键：**不能给「还没 hydrate 的」输入框加属性**。Next 的流式页面里，客户端组件的
 * effect 可能先于某些 hydrate 边界执行；这时给那些输入框打上 data-* 属性，React 在随后
 * hydrate 该节点时会报「server rendered HTML 的属性和 client 不一致」，整棵树被重建成
 * 客户端渲染。React 在 hydrate 时会给真实 DOM 挂 `__reactFiber$…` / `__reactProps$…`，
 * 用它当「已接管」的判据最稳（给已 hydrate 的节点加属性不会触发这个警告）。
 */
function isReactHydrated(el: Element) {
  for (const key in el) {
    if (key.startsWith("__reactFiber$") || key.startsWith("__reactProps$")) return true;
  }
  return false;
}

function syncField(el: HTMLInputElement | HTMLTextAreaElement) {
  // 已经打过标的走快路径：一轮扫描几百个框时，只有「有没有值」会变。
  if (el.hasAttribute(TAGGED_ATTR)) {
    if (el.value.length > 0) el.setAttribute(VALUE_ATTR, "");
    else el.removeAttribute(VALUE_ATTR);
    return;
  }
  if (!canClear(el) || !isReactHydrated(el)) {
    el.removeAttribute(TAGGED_ATTR);
    el.removeAttribute(VALUE_ATTR);
    return;
  }
  el.setAttribute(TAGGED_ATTR, "");
  if (el.value.length > 0) el.setAttribute(VALUE_ATTR, "");
  else el.removeAttribute(VALUE_ATTR);
}

function clearField(el: HTMLInputElement | HTMLTextAreaElement) {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  if (setter) setter.call(el, "");
  else el.value = "";
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
  el.removeAttribute(VALUE_ATTR);
  try {
    el.focus({ preventScroll: true });
  } catch {
    el.focus();
  }
}

/** 指针是否落在输入框右侧的 × 热区。 */
function isInHitZone(el: HTMLElement, event: PointerEvent) {
  const box = el.getBoundingClientRect();
  if (!box.width) return false;
  const zone = Math.min(HIT_ZONE_PX, box.width / 3);
  return (
    event.clientX >= box.right - zone
    && event.clientX <= box.right
    && event.clientY >= box.top
    && event.clientY <= box.bottom
  );
}

export function ClearableInputsHost() {
  useEffect(() => {
    let hovered: HTMLElement | null = null;
    let lastPointerTarget: EventTarget | null = null;
    let scanTimer = 0;
    let lastScan = 0;
    const SCAN_INTERVAL_MS = 250;

    const scanAll = () => {
      lastScan = Date.now();
      document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>("input, textarea").forEach((el) => {
        if (isTextField(el)) syncField(el);
      });
    };
    // 表格 / 弹窗会持续产生 DOM 变更，全量扫描必须限频：每 250ms 最多一次，
    // 否则一个高频刷新的页面会每帧对几百个输入框做布局读取。
    const scheduleScan = () => {
      if (scanTimer) return;
      const wait = Math.max(0, SCAN_INTERVAL_MS - (Date.now() - lastScan));
      scanTimer = window.setTimeout(() => {
        scanTimer = 0;
        if (document.hidden) return;
        scanAll();
      }, wait);
    };

    const handleInput = (event: Event) => {
      const target = event.target;
      if (isTextField(target)) syncField(target);
    };

    /**
     * 视口变化会让「这个框够不够宽」的判定失效（窗口收窄、触屏旋转）。已打标的先摘掉
     * 再重扫一遍，否则宽屏时打上的 × 会挤在变窄的框里。拖动窗口时高频触发，做个微延迟。
     */
    let resizeTimer = 0;
    const handleViewportResize = () => {
      window.clearTimeout(resizeTimer);
      resizeTimer = window.setTimeout(() => {
        if (hovered) {
          hovered.style.removeProperty("cursor");
          hovered = null;
        }
        document.querySelectorAll<HTMLElement>(`[${TAGGED_ATTR}]`).forEach((el) => {
          el.removeAttribute(TAGGED_ATTR);
          el.removeAttribute(VALUE_ATTR);
        });
        scanAll();
      }, 200);
    };
    const handleFocusIn = (event: FocusEvent) => {
      const target = event.target;
      if (isTextField(target)) syncField(target);
    };

    const handlePointerMove = (event: PointerEvent) => {
      const target = event.target;
      if (hovered && hovered !== target) {
        hovered.style.removeProperty("cursor");
        hovered = null;
      }
      if (!isTextField(target)) return;
      // hydrate 不会产生 DOM 变更事件，光靠定时全量扫描可能漏掉迟迟才接管的输入框；
      // 指针一进到框里就补一次（快路径，只判断有没有值）。
      if (target !== lastPointerTarget) {
        lastPointerTarget = target;
        syncField(target);
      }
      if (!target.hasAttribute(VALUE_ATTR)) return;
      if (isInHitZone(target, event)) {
        if (hovered !== target) {
          hovered = target;
          target.style.cursor = "pointer";
        }
      } else if (hovered === target) {
        hovered.style.removeProperty("cursor");
        hovered = null;
      }
    };

    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!isTextField(target)) return;
      if (!target.hasAttribute(VALUE_ATTR)) {
        // 值可能是脚本写进去的（预填、联动），点下去之前再确认一次。
        syncField(target);
        if (!target.hasAttribute(VALUE_ATTR)) return;
      }
      if (!isInHitZone(target, event)) return;
      event.preventDefault();
      if (hovered === target) {
        target.style.removeProperty("cursor");
        hovered = null;
      }
      clearField(target);
    };

    const observer = new MutationObserver(scheduleScan);

    document.addEventListener("input", handleInput, true);
    document.addEventListener("change", handleInput, true);
    document.addEventListener("focusin", handleFocusIn, true);
    document.addEventListener("pointermove", handlePointerMove, { capture: true, passive: true });
    document.addEventListener("pointerdown", handlePointerDown, true);
    window.addEventListener("resize", handleViewportResize);
    observer.observe(document.body, { childList: true, subtree: true });

    scheduleScan();
    // hydrate 是分批完成的，且不会产生 DOM 变更事件：开页后一段时间内低频补扫，
    // 把后接管的输入框（以及脚本预填的值）也认出来。之后交给 DOM 变更与
    // 指针 / 输入 / 聚焦事件——新出现的弹窗、下拉都会触发 MutationObserver。
    const warmupInterval = window.setInterval(() => {
      if (document.hidden) return;
      scanAll();
    }, 1500);
    const warmupStop = window.setTimeout(() => window.clearInterval(warmupInterval), 60000);

    return () => {
      document.removeEventListener("input", handleInput, true);
      document.removeEventListener("change", handleInput, true);
      document.removeEventListener("focusin", handleFocusIn, true);
      document.removeEventListener("pointermove", handlePointerMove, true);
      document.removeEventListener("pointerdown", handlePointerDown, true);
      window.removeEventListener("resize", handleViewportResize);
      observer.disconnect();
      if (scanTimer) window.clearTimeout(scanTimer);
      window.clearTimeout(resizeTimer);
      window.clearInterval(warmupInterval);
      window.clearTimeout(warmupStop);
      if (hovered) hovered.style.removeProperty("cursor");
    };
  }, []);

  return null;
}
