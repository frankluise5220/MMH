import type { LoanTypeValue } from "@/lib/loan-type";

/**
 * 往来款视图当前选中行的客户端快照（仿 src/lib/client/stock-selection.ts）。
 *
 * 为什么要它：点行切换往来对象已改为本地切换（LiabilityShell 不再整页导航，
 * 2026-12-10），但「记一笔」胶囊菜单与各记账弹窗的默认账户仍由 RSC props 提供，
 * 本地切换后 props 停在旧行。UnifiedEntryLauncher 在派发 settlement / loan 事件时
 * 读取这份快照补默认值；字段口径与 page.tsx 的 launcher context 完全一致
 * （defaultLiabilityAccountId = accountIds[0]，
 *   defaultLiabilityInstitutionId = counterparty:<id> | institution:<id>）。
 *
 * LiabilityShell 挂载/选中行变化时写入，卸载时清空；其他视图读到的恒是 null。
 */
export type LiabilitySelectionSnapshot = {
  key: string;
  isLoan: boolean;
  loanType: LoanTypeValue | null;
  isConsumerLoan: boolean | null;
  /** 记账入口默认账户（launcher context.defaultLiabilityAccountId 同口径）。 */
  defaultLiabilityAccountId: string;
  /** 记账入口默认往来对象（launcher context.defaultLiabilityInstitutionId 同口径）。 */
  defaultLiabilityInstitutionId: string;
};

let snapshot: LiabilitySelectionSnapshot | null = null;

export function setLiabilitySelectionSnapshot(next: LiabilitySelectionSnapshot) {
  snapshot = next;
}

export function clearLiabilitySelectionSnapshot() {
  snapshot = null;
}

export function getLiabilitySelectionSnapshot() {
  return snapshot;
}
