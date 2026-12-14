import { FundSubtype } from "@prisma/client";

import { toNumber, todayDateBusinessYmd } from "@/lib/date-utils";
import { prisma } from "@/lib/db/prisma";
import { getHouseholdPreferences } from "@/lib/server/household-preferences";
import type { RepoOccupiedDaysMode } from "@/lib/preferences";
import { institutionFullName } from "@/lib/institution-display";
import {
  estimateRepoFee,
  estimateRepoInterest,
  repoOccupiedDays,
  repoProductFromLabel,
  stripRepoNotePrefix,
} from "@/lib/repo";
import { loadBondTransactionEntryLike } from "@/lib/server/business-transaction-entries";

/**
 * 逆回购视图（股票页 › 逆回购页签）的数据口径。
 *
 * 逆回购存单就是 bond_transactions 里 instrumentKind = "repo" 的 buy 行：
 *   - 本金固定、年化固定、到期一次还本付息，没有付息计划；
 *   - 回款 = 同一存单的 redeem 子行（sourceBondTransactionId 指回 buy 行）；
 *   - 利息按**占款天数**（自然日）计：周五 1 天期顺延到周一到账算 3 天，周末照付利息，
 *     与券商实付一致。
 * 这里只做投影，不写库；落账见 repo-transactions.ts。
 */

export type RepoShellLot = {
  id: string;
  /** 品种名，如 `GC001 · 1天`。 */
  name: string;
  /** 交易代码（从品种名回推，取不到时为空）。 */
  code: string | null;
  termDays: number | null;
  annualRate: number | null;
  /** 借出本金（未回款部分：在借 = 借出额，已回款 = 0）。 */
  principal: number;
  /** 借出时的本金（回款后不变：编辑 / 删除确认按它显示）。 */
  lentPrincipal: number;
  startDate: string | null;
  maturityDate: string | null;
  clearedDate: string | null;
  /** 占款天数：成交日 → 到期日（回款日）的自然日差，周五 1 天期顺延到周一是 3 天。 */
  occupiedDays: number | null;
  /** 距到期还剩几天（已回款为 null，过期未回款为负数）。 */
  remainingDays: number | null;
  /** 手续费（交易所按期限分档，借出时一次性收）。 */
  fee: number | null;
  /** 手续费率 %（= 手续费 ÷ 借出本金 × 100），整单一行时随存单展示。 */
  feeRatePercent: number | null;
  /** 预计利息（借出时按占款天数推算）。 */
  expectedInterest: number | null;
  /** 实际利息（回款后 = 回款行的 interest）。 */
  actualInterest: number | null;
  /** 已实现收益（= 实际利息 − 手续费）。 */
  realizedProfit: number;
  status: "open" | "closed";
  /** 该存单在明细表里的分录 id，用于点中收窄明细。 */
  relatedEntryIds: string[];
  /** 借出腿的现金分录 id：行内编辑 / 删除按它定位整张存单。 */
  lendEntryId: string | null;
  /** 借出时的资金账户：行内编辑要按它回填逆回购窗口的「现金账户」。 */
  cashAccountId: string | null;
  /** 这张存单（借出 + 回款各腿）的 EntryBusinessLink 有效条数：关联图标的点亮口径。 */
  businessLinkCount: number;
  /** 关联的业务类型标签（去重），悬停提示用。 */
  businessLinkLabels: string[];
  /** 借出腿的用户备注（已去掉系统前缀），行内编辑回填用。 */
  note?: string | null;
};

/**
 * 逆回购的**资金腿**投影：一条现金流一行。
 *
 * 一张存单在账上是两条独立的现金流水（借出 = 支出腿，回款 = 收入腿），
 * 收益也按腿记（2026-12-14 用户口径）：
 *   - 借出腿：手续费 −fee 记负收益（这笔钱当场从资金账户扣掉）；
 *   - 回款腿：利息 +interest 记正收益。
 * 表里两条都列出，用户能直接看到「7 分钱成本、5 毛 6 分收益、净 4 毛 9」。
 */
export type RepoShellLeg = {
  /** 资金腿 id：就是该腿的 bond_transactions 行 id（借出腿即存单 id）。 */
  id: string;
  /** 所属存单 id；批量改条款时按它去重（一笔存单被选中几次都只改一次）。 */
  lotId: string;
  /** 借出（支出腿）或回款（收入腿）。 */
  side: "lend" | "return";
  name: string;
  code: string | null;
  termDays: number | null;
  annualRate: number | null;
  /** 这条腿自己的金额：借出腿 = 借出本金，回款腿 = 收回本金。 */
  principal: number;
  /** 这条腿自己的记账日期：借出腿 = 成交日，回款腿 = 回款日。 */
  date: string | null;
  /** 存单的借出日（两条腿共用，便于成对阅读）。 */
  startDate: string | null;
  maturityDate: string | null;
  clearedDate: string | null;
  occupiedDays: number | null;
  remainingDays: number | null;
  /** 手续费：只有借出腿有（回款时不再收费）。 */
  fee: number | null;
  /** 手续费率（% of 借出本金）= 手续费 ÷ 借出本金 × 100；借出腿才有。 */
  feeRatePercent: number | null;
  expectedInterest: number | null;
  actualInterest: number | null;
  /** 这条腿自己的已实现损益：借出 = −手续费，回款 = +利息。 */
  realizedProfit: number;
  status: "open" | "closed";
  /** 这条腿对应的明细分录 id。 */
  entryId: string | null;
  /** 借出腿的分录 id：行内编辑 / 删除始终指向整张存单的借出流水。 */
  lendEntryId: string | null;
  cashAccountId: string | null;
};

export type RepoShellData = {
  account: {
    id: string;
    name: string;
    institutionName: string;
    currency: string;
  };
  /** 存单聚合（未回款本金、到期日、下拉选项用）；表格展示用 `legs`。 */
  lots: RepoShellLot[];
  /** 现金流腿（借出 1 行 + 回款 1 行）。 */
  legs: RepoShellLeg[];
  entries: Awaited<ReturnType<typeof loadBondTransactionEntryLike>>;
  /** 未回款本金合计。 */
  totalPrincipal: number;
  /** 未回款存单的预计利息合计。 */
  totalExpectedInterest: number;
  /** 已实现收益合计（含已回款与部分回款）。 */
  totalRealizedProfit: number;
  openCount: number;
  /** 录入弹窗默认资金账户（取最近一笔借出的券商资金账户）。 */
  defaultCashAccountId: string | null;
};

const CLEAR_ACTIONS = new Set<string>([FundSubtype.redeem, FundSubtype.switch_out]);
const PRINCIPAL_EPSILON = 0.005;

type RepoRow = {
  id: string;
  accountId: string;
  cashAccountId: string | null;
  cashEntryId: string | null;
  productName: string | null;
  sourceBondTransactionId: string | null;
  action: string;
  tradeDate: Date;
  grossAmount: unknown;
  arrivalAmount: unknown;
  interest: unknown;
  fee: unknown;
  realizedProfit: unknown;
  annualRate: unknown;
  termDays: number | null;
  maturityDate: Date | null;
  createdAt: Date;
};

function ymd(value: Date | null | undefined): string | null {
  return value ? value.toISOString().slice(0, 10) : null;
}

function daysBetween(fromKey: string | null, toKey: string | null): number | null {
  if (!fromKey || !toKey) return null;
  const from = new Date(`${fromKey}T00:00:00.000Z`).getTime();
  const to = new Date(`${toKey}T00:00:00.000Z`).getTime();
  if (Number.isNaN(from) || Number.isNaN(to)) return null;
  return Math.round((to - from) / 86400000);
}

/**
 * 占款天数，口径由账簿设置决定（`RepoOccupiedDaysMode`，见 `repoOccupiedDays`）。
 * 未回款时才用品种期限兜底。
 * 与落账（repo-transactions）和录入预览（RepoEntryFields）共用 `repoOccupiedDays`，
 * 三处口径必须一致，否则列表写的利息和落库的利息会对不上。
 */
function occupiedDaysOf(
  startKey: string,
  endKey: string | null,
  termDays: number | null | undefined,
  mode: RepoOccupiedDaysMode,
): number | null {
  if (!endKey) return termDays ?? null;
  return repoOccupiedDays(startKey, endKey, termDays, mode) || termDays || null;
}

/**
 * 逆回购投影（视图与回款弹窗共用同一份口径）。
 *
 * 存单聚合解决「这笔借出还欠多少本金、哪张存单还在借」；
 * 资金腿解决「账上实际发生了哪两条现金流、每条各记多少收益」。
 */
/** 业务行的资金侧关联摘要（来自 `loadBondTransactionEntryLike` 的 linkSummary 投影）。 */
export type RepoRowLinkInfo = {
  count: number;
  labels: readonly string[];
};

export function projectRepoLedger(
  rows: RepoRow[],
  todayKey: string,
  occupiedDaysMode: RepoOccupiedDaysMode = "actual",
  linkInfoByRowId?: ReadonlyMap<string, RepoRowLinkInfo>,
  cashNoteByEntryId?: ReadonlyMap<string, string>,
): { lots: RepoShellLot[]; legs: RepoShellLeg[] } {
  type LotAcc = {
    id: string;
    name: string;
    annualRate: number | null;
    termDays: number | null;
    startKey: string;
    maturityKey: string | null;
    /** 未回款余额（回款后归零）。 */
    principal: number;
    /** 借出时的本金（回款后也不变：编辑 / 删除确认要按它显示）。 */
    lentPrincipal: number;
    fee: number | null;
    expectedInterest: number | null;
    actualInterest: number | null;
    realizedProfit: number;
    clearedDate: string | null;
    relatedEntryIds: string[];
    cashAccountId: string | null;
    businessLinkCount: number;
    businessLinkLabels: Set<string>;
    note: string | null;
  };

  const lots: LotAcc[] = [];
  const lotById = new Map<string, LotAcc>();
  const lotsByName = new Map<string, LotAcc[]>();
  const entryIdOf = (row: RepoRow) => row.cashEntryId ?? row.id;
  /** 每条业务行归属哪张存单（借出行归自己；回款行按 sourceBondTransactionId / 同品种兜底）。 */
  const lotIdByRowId = new Map<string, string>();
  /** 把某条业务行的资金侧关联累计到存单上（关联图标按整张存单点亮）。 */
  const accrueRowLinks = (lot: LotAcc, rowId: string) => {
    const info = linkInfoByRowId?.get(rowId);
    if (!info || info.count <= 0) return;
    lot.businessLinkCount += info.count;
    for (const label of info.labels) lot.businessLinkLabels.add(label);
  };

  for (const row of rows) {
    if (row.action !== FundSubtype.buy) continue;
    const name = row.productName ?? "";
    const startKey = ymd(row.tradeDate) ?? todayKey;
    const maturityKey = ymd(row.maturityDate);
    const principal = Math.abs(toNumber(row.grossAmount));
    const occupiedDays = occupiedDaysOf(startKey, maturityKey, row.termDays, occupiedDaysMode);
    // 手续费记在借出这条支出腿上当作负收益（2026-12-14 口径）：回款腿记 +利息，
    // 借出腿记 −手续费，汇总净收益 = 利息 − 手续费。老数据借出腿 realizedProfit 为 null，
    // 这里按 fee 兜底补上，保证历史存单也显示净收益。
    const lendLegProfit = row.realizedProfit == null
      ? -Math.max(0, toNumber(row.fee))
      : toNumber(row.realizedProfit);
    const lot: LotAcc = {
      id: row.id,
      name,
      annualRate: row.annualRate == null ? null : Number(row.annualRate),
      termDays: row.termDays ?? null,
      startKey,
      maturityKey,
      principal,
      lentPrincipal: principal,
      fee: row.fee == null ? null : Number(row.fee),
      expectedInterest: row.interest == null ? null : Number(row.interest),
      actualInterest: null,
      realizedProfit: lendLegProfit,
      clearedDate: null,
      relatedEntryIds: [entryIdOf(row)],
      cashAccountId: row.cashAccountId ?? null,
      businessLinkCount: 0,
      businessLinkLabels: new Set<string>(),
      note: row.cashEntryId ? cashNoteByEntryId?.get(row.cashEntryId) ?? null : null,
    };
    accrueRowLinks(lot, row.id);
    // 借出行没有落利息时，用同一公式补一个预计值（占款天数口径）。
    if (lot.expectedInterest == null && occupiedDays) {
      const estimated = estimateRepoInterest({
        principal,
        annualRate: lot.annualRate,
        occupiedDays,
      });
      lot.expectedInterest = estimated > 0 ? estimated : null;
    }
    lots.push(lot);
    lotById.set(lot.id, lot);
    lotIdByRowId.set(row.id, lot.id);
    const list = lotsByName.get(name) ?? [];
    list.push(lot);
    lotsByName.set(name, list);
  }

  for (const row of rows) {
    if (row.action === FundSubtype.buy) continue;
    const explicit = row.sourceBondTransactionId ? lotById.get(row.sourceBondTransactionId) : undefined;
    const candidates = lotsByName.get(row.productName ?? "") ?? [];
    // 没有关联列的老数据：只有一张同品种存单时才自动归属（多张不摊派）。
    const lot = explicit ?? (candidates.length === 1 ? candidates[0] : undefined);
    if (!lot) continue;
    lotIdByRowId.set(row.id, lot.id);

    lot.relatedEntryIds.push(entryIdOf(row));
    accrueRowLinks(lot, row.id);
    if (CLEAR_ACTIONS.has(row.action)) {
      lot.principal -= Math.abs(toNumber(row.grossAmount));
      const interest = toNumber(row.interest);
      lot.actualInterest = (lot.actualInterest ?? 0) + (interest > 0 ? interest : Math.max(0, toNumber(row.realizedProfit)));
      lot.realizedProfit += toNumber(row.realizedProfit);
      const clearedKey = ymd(row.tradeDate);
      if (clearedKey && (!lot.clearedDate || clearedKey > lot.clearedDate)) lot.clearedDate = clearedKey;
    }
  }

  const projectedLots = lots
    .map((lot) => {
      const principal = Math.max(0, Number(lot.principal.toFixed(2)));
      const status: RepoShellLot["status"] = principal > PRINCIPAL_EPSILON ? "open" : "closed";
      const product = repoProductFromLabel(lot.name);
      const occupiedDays = occupiedDaysOf(
        lot.startKey,
        lot.clearedDate ?? lot.maturityKey,
        lot.termDays,
        occupiedDaysMode,
      );
      // 手续费：先认存单上落的值，没有再按品种费率估。
      // 估算基数与费率分母都用借出时的本金（lentPrincipal）：回款后未回款余额归零，
      // 按它算会估出 0 手续费、0 费率（与腿上同一口径：fee ÷ 借出本金）。
      const feeBase = lot.lentPrincipal > 0 ? lot.lentPrincipal : principal;
      const fee = lot.fee ?? (product ? estimateRepoFee(feeBase, product.termDays) : null);
      return {
        id: lot.id,
        name: lot.name,
        code: product?.code ?? null,
        termDays: lot.termDays ?? product?.termDays ?? null,
        annualRate: lot.annualRate,
        principal,
        /** 借出时的本金：回款后 `principal` 归零，编辑/删除仍按它显示。 */
        lentPrincipal: lot.lentPrincipal,
        startDate: lot.startKey,
        maturityDate: lot.maturityKey,
        clearedDate: lot.clearedDate,
        occupiedDays,
        remainingDays:
          status === "open" && lot.maturityKey ? daysBetween(todayKey, lot.maturityKey) : null,
        fee,
        feeRatePercent:
          fee != null && feeBase > 0
            ? Number(((fee / feeBase) * 100).toFixed(5))
            : null,
        expectedInterest: lot.expectedInterest,
        actualInterest:
          lot.actualInterest == null ? null : Number(lot.actualInterest.toFixed(2)),
        realizedProfit: Number(lot.realizedProfit.toFixed(2)),
        status,
        relatedEntryIds: lot.relatedEntryIds,
        // 行内编辑 / 删除按借出腿的现金分录定位整张存单。
        lendEntryId: lot.relatedEntryIds[0] ?? null,
        cashAccountId: lot.cashAccountId,
        businessLinkCount: lot.businessLinkCount,
        businessLinkLabels: Array.from(lot.businessLinkLabels),
        note: lot.note,
      } satisfies RepoShellLot;
    })
    .sort(compareLots);

  const lotOrder = new Map(projectedLots.map((lot, index) => [lot.id, index]));
  const projectedById = new Map(projectedLots.map((lot) => [lot.id, lot]));
  const legs: RepoShellLeg[] = [];

  for (const row of rows) {
    const lotId = lotIdByRowId.get(row.id);
    const lot = lotId ? projectedById.get(lotId) : undefined;
    if (!lot) continue;
    const isLend = row.action === FundSubtype.buy;
    const principal = Number(Math.abs(toNumber(row.grossAmount)).toFixed(2));
    const product = repoProductFromLabel(lot.name);
    // 手续费只发生在借出行：先认这一行自己落的 fee，再退回存单（可能按品种费率估的）。
    const fee = isLend
      ? row.fee != null
        ? Number(row.fee)
        : (lot.fee ?? (product ? estimateRepoFee(principal, product.termDays) : null))
      : null;
    const interest = row.interest == null ? null : Number(row.interest);
    const realizedProfit = row.realizedProfit == null
      ? (isLend ? -Math.max(0, fee ?? 0) : Math.max(0, interest ?? 0))
      : toNumber(row.realizedProfit);
    const actualInterest = isLend
      ? null
      : interest != null && interest !== 0
        ? Number(interest.toFixed(2))
        : realizedProfit > 0
          ? Number(realizedProfit.toFixed(2))
          : null;
    legs.push({
      id: row.id,
      lotId: lot.id,
      side: isLend ? "lend" : "return",
      name: lot.name,
      code: lot.code,
      termDays: lot.termDays,
      annualRate: row.annualRate == null ? lot.annualRate : Number(row.annualRate),
      principal,
      date: ymd(row.tradeDate),
      startDate: lot.startDate,
      maturityDate: lot.maturityDate,
      clearedDate: isLend ? null : ymd(row.tradeDate),
      occupiedDays: lot.occupiedDays,
      remainingDays: lot.remainingDays,
      fee,
      feeRatePercent:
        isLend && fee != null && principal > 0
          ? Number(((fee / principal) * 100).toFixed(5))
          : null,
      expectedInterest: isLend ? lot.expectedInterest : null,
      actualInterest,
      realizedProfit: Number(realizedProfit.toFixed(2)),
      status: lot.status,
      entryId: entryIdOf(row),
      // 借出腿永远是 relatedEntryIds[0]（上面先 push 借出行）。
      lendEntryId: lot.relatedEntryIds[0] ?? null,
      cashAccountId: row.cashAccountId ?? lot.cashAccountId,
    });
  }

  // 整表按这条腿自己的日期倒序（2026-12-14 用户：「默认新日期在上」，与明细表同一口径）；
  // 同一天再按存单顺序（在借在前、存单日期新在前），同一天的两条腿借出在前。
  legs.sort((a, b) => {
    const dateA = a.date ?? a.startDate ?? "";
    const dateB = b.date ?? b.startDate ?? "";
    if (dateA !== dateB) return dateB.localeCompare(dateA);
    const orderA = lotOrder.get(a.lotId) ?? 0;
    const orderB = lotOrder.get(b.lotId) ?? 0;
    if (orderA !== orderB) return orderA - orderB;
    if (a.side !== b.side) return a.side === "lend" ? -1 : 1;
    return 0;
  });

  return { lots: projectedLots, legs };
}

// 默认「新日期在上」（2026-12-14 用户）：按借出日（交易日期）倒序，不再按在借/已回款分组。
function compareLots(a: RepoShellLot, b: RepoShellLot) {
  return (b.startDate ?? "").localeCompare(a.startDate ?? "");
}

export async function loadRepoShellData(params: {
  householdId: string;
  accountId: string;
  /** 业务日（家庭时区）；不传则按家庭偏好现算。 */
  todayKey?: string;
}): Promise<RepoShellData | null> {
  const { householdId, accountId } = params;
  const account = await prisma.account.findFirst({
    where: { id: accountId, householdId, isPlaceholder: { not: true } },
    include: { Institution: true },
  });
  if (!account) return null;
  const preferences = await getHouseholdPreferences(householdId);
  const todayKey = params.todayKey ?? todayDateBusinessYmd(preferences.timeZone);

  const [rows, entries] = await Promise.all([
    prisma.bondTransaction.findMany({
      where: { householdId, accountId, deletedAt: null, instrumentKind: "repo" },
      select: {
        id: true,
        accountId: true,
        cashAccountId: true,
        cashEntryId: true,
        productName: true,
        sourceBondTransactionId: true,
        action: true,
        tradeDate: true,
        grossAmount: true,
        arrivalAmount: true,
        interest: true,
        fee: true,
        realizedProfit: true,
        annualRate: true,
        termDays: true,
        maturityDate: true,
        createdAt: true,
      },
      orderBy: [{ tradeDate: "asc" }, { createdAt: "asc" }],
    }),
    loadBondTransactionEntryLike({
      householdId,
      accountIds: [accountId],
      instrumentKinds: ["repo"],
    }),
  ]);

  // 关联信息不用再查库：`entries`（loadBondTransactionEntryLike）已经把每条业务行的
  // EntryBusinessLink 摘好（businessLinkCount / businessLinkLabels），按业务行 id 建索引喂给投影。
  const linkInfoByRowId = new Map<string, RepoRowLinkInfo>();
  for (const entry of entries) {
    const rowId = entry.businessTransactionId ?? null;
    if (!rowId) continue;
    linkInfoByRowId.set(rowId, {
      count: entry.businessLinkCount ?? 0,
      labels: entry.businessLinkLabels ?? [],
    });
  }

  // 借出腿的用户备注（TxRecord.note，去掉系统前缀）：行内编辑要回填备注，
  // 不能拿 BondTransaction.note（业务侧备注，不是用户写的备注）。
  const repoCashEntryIds = Array.from(
    new Set(rows.map((row) => row.cashEntryId).filter((id): id is string => Boolean(id))),
  );
  const repoCashNotes = repoCashEntryIds.length > 0
    ? await prisma.txRecord.findMany({
        where: { id: { in: repoCashEntryIds } },
        select: { id: true, note: true },
      })
    : [];
  const repoNoteByEntryId = new Map(repoCashNotes.map((row) => [row.id, row.note ?? ""]));
  const cashNoteByEntryId = new Map<string, string>();
  for (const row of rows) {
    if (!row.cashEntryId || row.action !== FundSubtype.buy) continue;
    const rawNote = repoNoteByEntryId.get(row.cashEntryId);
    if (rawNote == null) continue;
    cashNoteByEntryId.set(row.cashEntryId, stripRepoNotePrefix(rawNote, row.productName));
  }
  const { lots, legs } = projectRepoLedger(
    rows,
    todayKey,
    preferences.repoOccupiedDaysMode,
    linkInfoByRowId,
    cashNoteByEntryId,
  );
  const openLots = lots.filter((lot) => lot.status === "open");
  const latestBuy = [...rows].reverse().find((row) => row.action === FundSubtype.buy);

  return {
    account: {
      id: account.id,
      name: account.name,
      // 账户所属机构作为范围说明展示时用全称（账户标签里才用简称）。
      institutionName: institutionFullName(account.Institution),
      currency: account.currency,
    },
    lots,
    legs,
    entries,
    totalPrincipal: Number(openLots.reduce((sum, lot) => sum + lot.principal, 0).toFixed(2)),
    totalExpectedInterest: Number(
      openLots.reduce((sum, lot) => sum + (lot.expectedInterest ?? 0), 0).toFixed(2),
    ),
    // 净收益按资金腿汇总：借出腿 −手续费、回款腿 +利息，与明细表逐行相加一致。
    totalRealizedProfit: Number(legs.reduce((sum, leg) => sum + leg.realizedProfit, 0).toFixed(2)),
    openCount: openLots.length,
    defaultCashAccountId: latestBuy?.cashAccountId ?? null,
  };
}
