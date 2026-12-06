/**
 * 合并还款「汇总行」的编辑回填：把同一 `transferGroupId` 的各笔转账还原成
 * 合并还款弹窗里的若干资金来源行。
 *
 * 每行实付 = 该腿金额；券包优先按「本金 − 实付」还原（往来款 / 贷款的本金含券包），
 * 没有本金口径（信用卡还款）时按各行实付比例拆分总额、最后一行吃余数 ——
 * 与 `createTransaction` 的分摊口径一致，保存时服务端还会按同一规则重算。
 */
export type RepayGroupEditLeg = {
  /** 资金账户（转账的 `accountId`）。 */
  fundingAccountId?: string | null;
  /** 该腿实付（正数）。 */
  paidAmount: number;
  /** 往来款 / 贷款口径的本金（含券包）；信用卡还款为 null。 */
  principalAmount?: number | null;
  /** 该腿记录的券包总额（同组通常只落在第一条腿上）。 */
  voucherAmount?: number | string | null;
};

export type RepayGroupEditRow = {
  accountId: string;
  amount: number;
  voucher: number;
};

const roundMoney = (value: number) => Math.round(value * 100) / 100;

export function buildRepayGroupEditRows(legs: RepayGroupEditLeg[]): {
  rows: RepayGroupEditRow[];
  total: number;
} {
  const paid = legs.map((leg) => roundMoney(Math.abs(Number(leg.paidAmount) || 0)));
  const totalVoucher = roundMoney(
    legs.reduce((sum, leg) => sum + Math.abs(Number(leg.voucherAmount) || 0), 0),
  );
  const principalShares = legs.map((leg, index) => {
    if (leg.principalAmount == null) return null;
    const principal = Math.abs(Number(leg.principalAmount) || 0);
    if (!Number.isFinite(principal)) return null;
    return Math.max(0, roundMoney(principal - paid[index]));
  });

  let vouchers: number[];
  if (principalShares.every((share): share is number => share != null)) {
    vouchers = [...principalShares];
    const assigned = roundMoney(vouchers.reduce((sum, value) => sum + value, 0));
    const leftover = roundMoney(totalVoucher - assigned);
    if (Math.abs(leftover) >= 0.005 && vouchers.length > 0) {
      vouchers[0] = roundMoney(vouchers[0] + leftover);
    }
  } else {
    const totalPaid = roundMoney(paid.reduce((sum, value) => sum + value, 0));
    let assigned = 0;
    vouchers = legs.map((_, index) => {
      const share = totalPaid > 0
        ? index === legs.length - 1
          ? roundMoney(totalVoucher - assigned)
          : roundMoney(totalVoucher * (paid[index] / totalPaid))
        : index === 0 ? totalVoucher : 0;
      assigned = roundMoney(assigned + share);
      return Math.max(0, share);
    });
  }

  const rows = legs
    .map((leg, index) => ({
      accountId: String(leg.fundingAccountId ?? ""),
      amount: paid[index],
      voucher: vouchers[index] ?? 0,
    }))
    .filter((row) => row.accountId && row.amount > 0);
  const total = roundMoney(rows.reduce((sum, row) => sum + row.amount + row.voucher, 0));
  return { rows, total };
}

/**
 * 把弹窗里提交的资金来源行对回组内已有的腿。
 *
 * 明细汇总行的展开顺序取决于当页排序（金额 / 日期 / 自动适配都可能改变），
 * 而服务端只能按 `createdAt` 取腿，两者顺序并不保证一致；按下标硬对齐会把
 * 账户写到别的腿上（实测出现过「现金」与「余额宝」互换）。这里先按账户精确
 * 匹配，剩下的行再按原顺序补建、剩下的腿再软删。
 */
export function alignRepayRowsToExistingLegs<T extends { accountId?: string | null }, R extends { accountId: string }>(
  rows: R[],
  legs: T[],
): { legByRow: Array<T | null>; leftovers: T[] } {
  const remaining = [...legs];
  const legByRow = rows.map((row) => {
    const index = remaining.findIndex((leg) => String(leg.accountId ?? "") === row.accountId);
    if (index < 0) return null;
    return remaining.splice(index, 1)[0];
  });
  return { legByRow, leftovers: remaining };
}
