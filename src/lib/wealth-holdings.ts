/**
 * 理财「可赎回持仓」聚合。
 *
 * 一笔理财业务记录只有「本金金额 + 份额」，赎回页签要的是**按产品聚合后的剩余本金与
 * 剩余份额**，并且按交易日回放（`movements` / `unitMovements`），这样选日期时才能算出
 * 「该日期可交易份额」。同时维护逐笔份额批次（lots，先进先出），配合产品赎回规则
 * （`wealth-liquidity.ts`）算出「截至某日已解锁的份额/本金」。
 *
 * 这份聚合是唯一的真源：服务端页面（RSC props）与 `/api/v1/wealth/holdings` 都调它。
 * 页面侧不能只在 RSC 里算——理财保存走的是 tag 失效、不重渲染当前路由（见
 * `revalidateAfterFundShellChange`），弹窗保存后必须自己从接口重取，否则新增买入
 * 在赎回页签里看不到，非得手动刷新浏览器。
 */
import { formatDateUtc, toNumber } from "@/lib/date-utils";
import { isCashManagementProduct, type WealthLot } from "@/lib/wealth-liquidity";

type WealthHoldingMovement = { date: string; delta: number };

export type WealthHoldingOption = {
  id: string;
  /** 下拉展示名：产品简称优先。 */
  label: string;
  fundName: string;
  wealthProductId?: string | null;
  wealthAccountId: string;
  wealthAccountLabel?: string | null;
  remainingAmount: number;
  remainingUnits?: number | null;
  hasUnits?: boolean;
  annualRate?: number | null;
  termDays?: number | null;
  /** 赎回规则（见 `wealth-liquidity.ts`）。 */
  liquidityType?: string | null;
  holdDays?: number | null;
  openDayOfMonth?: number | null;
  openEveryMonths?: number | null;
  maturityDate?: string | null;
  isCashManagement?: boolean;
  /** 逐笔份额批次（先进先出），用于按日期判断可赎份额。 */
  lots?: WealthLot[];
  /** 最近一次分红/收益结转金额（现金管理类「按上次收益补记」的默认值）。 */
  lastIncomeAmount?: number | null;
  firstDate: string;
  movements: WealthHoldingMovement[];
  unitMovements: WealthHoldingMovement[];
};

type WealthHoldingAccount = {
  id: string;
  name: string;
  /** 账户展示名（含机构等）；缺省时用 `name`。 */
  label?: string | null;
};

/** 业务记录（`loadWealthTransactionEntryLike` 的投影），字段按需读取。 */
type WealthHoldingEntry = Record<string, any>;

function toYmdOrNull(value: unknown): string | null {
  if (value == null) return null;
  const date = value instanceof Date ? value : new Date(value as string | number);
  if (Number.isNaN(date.getTime())) return null;
  return formatDateUtc(date);
}

/** 赎回时按先进先出消耗批次：有份额按份额消耗并等比扣本金，无份额按本金消耗。 */
function consumeLotsFifo(lots: WealthLot[], unitsToConsume: number, principalToConsume: number) {
  let uLeft = unitsToConsume;
  let pLeft = principalToConsume;
  for (const lot of lots) {
    if (lot.units > 1e-9 && uLeft > 1e-9) {
      const take = Math.min(lot.units, uLeft);
      const ratio = take / lot.units;
      lot.units -= take;
      lot.principal = Math.max(0, lot.principal - lot.principal * ratio);
      uLeft -= take;
    } else if (uLeft <= 1e-9 && lot.units <= 1e-9 && pLeft > 1e-9 && lot.principal > 1e-9) {
      const take = Math.min(lot.principal, pLeft);
      lot.principal -= take;
      pLeft -= take;
    }
  }
}

export function buildWealthHoldingOptions(params: {
  entries: WealthHoldingEntry[];
  accounts: WealthHoldingAccount[];
  /** 产品名称缺失时的兜底文案（由调用方按语言传入）。 */
  unnamedFallback: string;
}): WealthHoldingOption[] {
  const { entries, accounts, unnamedFallback } = params;
  const accountIds = accounts.map((account) => account.id);
  if (accountIds.length === 0) return [];
  const accountIdSet = new Set(accountIds);
  const accountNameById = new Map(accounts.map((account) => [account.id, account.label || account.name]));

  const buckets = new Map<string, {
    id: string;
    label: string;
    fundName: string;
    wealthProductId: string | null;
    wealthAccountId: string;
    wealthAccountLabel: string;
    remainingAmount: number;
    remainingUnits: number;
    hasUnits: boolean;
    annualRate: number | null;
    termDays: number | null;
    liquidityType: string | null;
    holdDays: number | null;
    openDayOfMonth: number | null;
    openEveryMonths: number | null;
    maturityDate: string | null;
    lots: WealthLot[];
    lastIncomeAmount: number | null;
    lastIncomeDate: string;
    firstDate: string;
    movements: WealthHoldingMovement[];
    unitMovements: WealthHoldingMovement[];
  }>();

  for (const entry of entries) {
    if ((entry.fundProductType !== "wealth" && entry.fundProductType !== "advisor" && entry.fundProductType !== "bond") || entry.deletedAt) continue;
    const amountValue = toNumber(entry.amount);
    const principalAmountValue = entry.wealthPrincipalAmount != null ? toNumber(entry.wealthPrincipalAmount) : amountValue;
    const isDividendEntry = entry.fundSubtype === "dividend_cash";
    const isDividendReinvestEntry = entry.fundSubtype === "dividend_reinvest";
    // 期初建账无资金腿，投影成「账户=理财账户、对方账户=null、金额为正」，方向与买入相反。
    // 不排除它的话会被下面的「金额为正且落在理财账户」当成赎回，本金记成负向 movement，
    // 只靠期初建账建仓的持仓就进不了可赎回下拉（issue #41）。
    const isOpeningEntry = entry.source === "opening";
    const isRedeemEntry =
      entry.fundSubtype === "redeem" ||
      entry.fundSubtype === "switch_out" ||
      (!isOpeningEntry &&
        amountValue > 0 &&
        accountIdSet.has(entry.accountId ?? "") &&
        entry.fundSubtype !== "dividend_cash" &&
        !isDividendReinvestEntry);
    const wealthAccountId = (isRedeemEntry || isOpeningEntry ? entry.accountId : entry.toAccountId) ?? "";
    if (!wealthAccountId || !accountIdSet.has(wealthAccountId)) continue;

    // 产品条款：理财读 WealthProduct，债券读自己的 BondProduct（两类独立主数据）。
    const productInfo = entry.WealthProduct ?? entry.BondProduct ?? null;
    // 名称只在展示层用：资料库优先，缺行时退回本行快照（历史兼容），最后才是兜底文案。
    // 原先读的 entry.fundName 在 wealthTransaction 上并不存在，等于丢掉了 productName 快照。
    const productName = productInfo?.name?.trim() || entry.productName?.trim() || unnamedFallback;
    const productLabel = productInfo?.shortName?.trim() || productName;
    // 分组键只用 id，名称不参与：实测 171 行理财记录全部有 wealthProductId，名称分支是
    // 死代码；万一将来出现无 id 的行，用行 id 单独成桶 —— 按名字合并会让同名不同产品串数据。
    const productKey = entry.wealthProductId ? `product:${entry.wealthProductId}` : `entry:${entry.id}`;
    const key = `${wealthAccountId}\u001f${productKey}`;
    const existing = buckets.get(key);
    const annualRate =
      entry.depositAnnualRate != null
        ? toNumber(entry.depositAnnualRate)
        : productInfo?.annualRate != null
          ? toNumber(productInfo.annualRate)
          : null;
    const principalDelta = isRedeemEntry
      ? -Math.abs(principalAmountValue)
      : isDividendEntry
        ? 0
        : Math.abs(principalAmountValue);
    const unitsValue = entry.fundUnits == null ? null : Math.abs(toNumber(entry.fundUnits));
    const unitsDelta = unitsValue == null || isDividendEntry ? 0 : isRedeemEntry ? -unitsValue : unitsValue;
    const movementDate = toYmdOrNull(entry.date) ?? "";
    const incomeAmount = isDividendEntry || isDividendReinvestEntry
      ? Math.abs(principalAmountValue) || Math.abs(amountValue)
      : 0;

    const bucket = existing ?? {
      id: key,
      label: productLabel,
      fundName: productName,
      wealthProductId: entry.wealthProductId ?? null,
      wealthAccountId,
      wealthAccountLabel: accountNameById.get(wealthAccountId) ?? entry.toAccountName ?? entry.accountName ?? "",
      remainingAmount: 0,
      remainingUnits: 0,
      hasUnits: false,
      annualRate,
      termDays: productInfo?.termDays ?? null,
      liquidityType: productInfo?.liquidityType ?? null,
      holdDays: productInfo?.holdDays ?? null,
      openDayOfMonth: productInfo?.openDayOfMonth ?? null,
      openEveryMonths: productInfo?.openEveryMonths ?? null,
      maturityDate: toYmdOrNull(productInfo?.maturityDate),
      lots: [] as WealthLot[],
      lastIncomeAmount: null,
      lastIncomeDate: "",
      firstDate: movementDate,
      movements: [] as WealthHoldingMovement[],
      unitMovements: [] as WealthHoldingMovement[],
    };
    if (!existing) buckets.set(key, bucket);

    bucket.remainingAmount += principalDelta;
    if (unitsValue != null) {
      bucket.hasUnits = true;
      bucket.remainingUnits += unitsDelta;
    }
    if (principalDelta !== 0 && movementDate) {
      bucket.movements.push({ date: movementDate, delta: Number(principalDelta.toFixed(2)) });
    }
    if (unitsValue != null && unitsDelta !== 0 && movementDate) {
      bucket.unitMovements.push({ date: movementDate, delta: Number(unitsDelta.toFixed(6)) });
    }
    if (bucket.annualRate == null && annualRate != null) bucket.annualRate = annualRate;
    if (bucket.termDays == null && productInfo?.termDays != null) bucket.termDays = productInfo.termDays;
    if (bucket.liquidityType == null && productInfo?.liquidityType != null) bucket.liquidityType = productInfo.liquidityType;
    if (bucket.holdDays == null && productInfo?.holdDays != null) bucket.holdDays = productInfo.holdDays;
    if (bucket.openDayOfMonth == null && productInfo?.openDayOfMonth != null) bucket.openDayOfMonth = productInfo.openDayOfMonth;
    if (bucket.openEveryMonths == null && productInfo?.openEveryMonths != null) bucket.openEveryMonths = productInfo.openEveryMonths;
    if (bucket.maturityDate == null && productInfo?.maturityDate != null) bucket.maturityDate = toYmdOrNull(productInfo.maturityDate);

    if (incomeAmount > 0 && movementDate >= bucket.lastIncomeDate) {
      bucket.lastIncomeDate = movementDate;
      bucket.lastIncomeAmount = Number(incomeAmount.toFixed(2));
    }

    if (isRedeemEntry) {
      consumeLotsFifo(bucket.lots, unitsValue ?? 0, Math.abs(principalAmountValue));
    } else if (!isDividendEntry && (movementDate || principalDelta !== 0)) {
      // 买入 / 期初 / 分红再投（收益结转）：形成新的份额批次（再投金额计入成本）。
      bucket.lots.push({
        date: movementDate,
        units: unitsValue ?? 0,
        principal: Number(Math.abs(principalAmountValue).toFixed(2)),
      });
    }
  }

  return Array.from(buckets.values())
    .filter((holding) => holding.movements.some((movement) => movement.delta > 0))
    .map((holding) => ({
      id: holding.id,
      label: holding.label,
      fundName: holding.fundName,
      wealthProductId: holding.wealthProductId,
      wealthAccountId: holding.wealthAccountId,
      wealthAccountLabel: holding.wealthAccountLabel,
      remainingAmount: Number(holding.remainingAmount.toFixed(2)),
      remainingUnits: Number(holding.remainingUnits.toFixed(6)),
      hasUnits: holding.hasUnits,
      annualRate: holding.annualRate,
      termDays: holding.termDays,
      liquidityType: holding.liquidityType,
      holdDays: holding.holdDays,
      openDayOfMonth: holding.openDayOfMonth,
      openEveryMonths: holding.openEveryMonths,
      maturityDate: holding.maturityDate,
      isCashManagement: isCashManagementProduct({ liquidityType: holding.liquidityType }),
      lots: holding.lots
        .filter((lot) => lot.units > 1e-9 || lot.principal > 1e-9)
        .map((lot) => ({
          date: lot.date,
          units: Number(lot.units.toFixed(6)),
          principal: Number(lot.principal.toFixed(2)),
        })),
      lastIncomeAmount: holding.lastIncomeAmount,
      firstDate: holding.firstDate,
      movements: holding.movements,
      unitMovements: holding.unitMovements,
    }))
    .sort((a, b) => {
      if (a.wealthAccountLabel !== b.wealthAccountLabel) return a.wealthAccountLabel.localeCompare(b.wealthAccountLabel, "zh-Hans-CN");
      return a.label.localeCompare(b.label, "zh-Hans-CN");
    });
}
