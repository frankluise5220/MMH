/**
 * 保险视图当前选中的保单（模块级快照，仅客户端）。
 *
 * 保单列表的选中行是 InsuranceShell 内部 state，保险记账窗口由胶囊菜单
 * （UnifiedEntryLauncher，另一个 client 组件）打开，两者之间没有 props 通路。
 * 这里放一个极小的快照，让窗口打开时默认选中用户正在看的那张保单，
 * 切换页签也沿用这一张。
 *
 * 只在选中的保单属于同一个保险账户时才使用，离开保险视图（组件卸载）即清空。
 */
export type SelectedInsurancePolicySnapshot = {
  accountId: string;
  productId: string;
};

let selectedInsurancePolicy: SelectedInsurancePolicySnapshot | null = null;

export function setSelectedInsurancePolicy(next: SelectedInsurancePolicySnapshot | null) {
  selectedInsurancePolicy = next;
}

export function getSelectedInsurancePolicy(): SelectedInsurancePolicySnapshot | null {
  return selectedInsurancePolicy;
}

/** 取「属于这个保险账户」的选中保单；账户对不上（或没有选中）时返回 null。 */
export function selectedInsurancePolicyForAccount(
  accountId?: string | null,
): SelectedInsurancePolicySnapshot | null {
  if (!accountId || !selectedInsurancePolicy) return null;
  if (selectedInsurancePolicy.accountId !== accountId) return null;
  return selectedInsurancePolicy;
}
