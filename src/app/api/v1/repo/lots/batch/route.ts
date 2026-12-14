import { FundSubtype } from "@prisma/client";
import { NextResponse } from "next/server";

import { prisma } from "@/lib/db/prisma";
import {
  applyEntryChangesToAccountBalances,
  type EntryBalanceChange,
} from "@/lib/server/account-balance";
import { invalidateCreditCardCycleCacheForAccountIds } from "@/lib/server/credit-card-cycle-cache";
import { getHouseholdScope } from "@/lib/server/household-scope";
import { applyRepoLotFee } from "@/lib/server/repo-transactions";
import { revalidateAfterFundShellChange } from "@/lib/server/revalidate";

/**
 * POST /api/v1/repo/lots/batch —— 逆回购存单批量改手续费。
 *
 * 逆回购页面一行就是一张存单，批量改字段落在「借出」这条腿上：
 *   - 手续费率 % → 手续费 = 本金 × 费率 ÷ 100（有成交至少 0.01，与录入口径一致）；
 *   - 手续费 金额 → 直接按填的数落账。
 * 两种入参形态（后者供 {列名} 公式逐行求值用——各行算出的数可能不同）：
 *   - { lotIds, ratePercent? | fee? }：全部存单同一个值（历史形态，保留兼容）；
 *   - { updates: [{ lotId, ratePercent? | fee? }] }：每张存单各自的值。
 * 回款腿不受影响：到期只回本金 + 利息，手续费在借出时已经扣过。
 *
 * 落库三处（存单行、资金腿、余额重折）统一走 `applyRepoLotFee`——与记账窗口
 * （editBondEntry）共用 lib/repo 里的同一组规则（repoLendLegAmount /
 * repoLendLegRealizedProfit / repoFeeFromRatePercent），改口径两边同时生效：
 *   - bond_transactions.fee / realizedProfit（存单投影读它）；
 *   - tx_records.bondFee / realizedProfit（明细与报表读它）；
 *   - tx_records.amount = −(本金 + 手续费)（资金腿实扣金额，余额折叠读它）。
 */
export async function POST(req: Request) {
  try {
    const { householdId } = await getHouseholdScope();
    const body = await req.json().catch(() => ({}));
    type LotFeeUpdate = { lotId: string; ratePercent?: number; fee?: number };
    const rawUpdates: unknown[] = Array.isArray(body?.updates) ? body.updates : [];
    const rowUpdates: LotFeeUpdate[] = [];
    const seenLotIds = new Set<string>();
    for (const item of rawUpdates) {
      if (!item || typeof item !== "object") continue;
      const lotId = String((item as Record<string, unknown>).lotId ?? "").trim();
      if (!lotId || seenLotIds.has(lotId)) continue;
      seenLotIds.add(lotId);
      const rateRaw = (item as Record<string, unknown>).ratePercent;
      const feeRaw = (item as Record<string, unknown>).fee;
      const ratePercent = rateRaw == null || String(rateRaw).trim() === "" ? undefined : Number(rateRaw);
      const fee = feeRaw == null || String(feeRaw).trim() === "" ? undefined : Number(feeRaw);
      if (ratePercent !== undefined && (!Number.isFinite(ratePercent) || ratePercent < 0)) {
        return NextResponse.json({ ok: false, error: "手续费率不正确" }, { status: 400 });
      }
      if (fee !== undefined && (!Number.isFinite(fee) || fee < 0)) {
        return NextResponse.json({ ok: false, error: "手续费不正确" }, { status: 400 });
      }
      if (ratePercent === undefined && fee === undefined) continue;
      rowUpdates.push({ lotId, ratePercent, fee });
    }

    const legacyLotIds: string[] = rowUpdates.length === 0
      ? Array.from(
          new Set(
            (Array.isArray(body?.lotIds) ? body.lotIds : [])
              .filter((id: unknown): id is string => typeof id === "string" && id.trim().length > 0),
          ),
        )
      : [];
    if (rowUpdates.length === 0 && legacyLotIds.length === 0) {
      return NextResponse.json({ ok: false, error: "请先勾选存单" }, { status: 400 });
    }
    const hasRate = rowUpdates.length === 0 && body?.ratePercent != null && String(body.ratePercent).trim() !== "";
    const hasFee = rowUpdates.length === 0 && body?.fee != null && String(body.fee).trim() !== "";
    const ratePercent = Number(body?.ratePercent);
    const feeInput = Number(body?.fee);
    if (rowUpdates.length === 0) {
      if (!hasRate && !hasFee) {
        return NextResponse.json({ ok: false, error: "请填写手续费率或手续费" }, { status: 400 });
      }
      if (hasRate && (!Number.isFinite(ratePercent) || ratePercent < 0)) {
        return NextResponse.json({ ok: false, error: "手续费率不正确" }, { status: 400 });
      }
      if (hasFee && (!Number.isFinite(feeInput) || feeInput < 0)) {
        return NextResponse.json({ ok: false, error: "手续费不正确" }, { status: 400 });
      }
      for (const lotId of legacyLotIds) {
        rowUpdates.push({ lotId, ratePercent: hasRate ? ratePercent : undefined, fee: hasFee ? feeInput : undefined });
      }
    }

    // 连一张匹配的存单都没有 → 404（个别 id 不匹配只跳过，不整批失败）。
    const lotCount = await prisma.bondTransaction.count({
      where: {
        householdId,
        id: { in: rowUpdates.map((item) => item.lotId) },
        instrumentKind: "repo",
        action: FundSubtype.buy,
        deletedAt: null,
      },
    });
    if (lotCount === 0) {
      return NextResponse.json({ ok: false, error: "没有找到可修改的逆回购存单" }, { status: 404 });
    }

    const touchedAccountIds = new Set<string>();
    const changes: EntryBalanceChange[] = [];
    let updatedCount = 0;

    for (const update of rowUpdates) {
      const applied = await applyRepoLotFee({ ...update, householdId });
      if (!applied) continue;
      if (applied.cashEntryId) changes.push({ entryId: applied.cashEntryId, previous: applied.previous });
      touchedAccountIds.add(applied.accountId);
      updatedCount += 1;
    }

    // 资金腿金额变了，余额要跟着重折（增量维护失败会标脏交给后台全量重算）。
    await applyEntryChangesToAccountBalances(changes).catch(() => {});
    await invalidateCreditCardCycleCacheForAccountIds(Array.from(touchedAccountIds)).catch(() => {});
    revalidateAfterFundShellChange();

    return NextResponse.json({ ok: true, updatedCount });
  } catch (error) {
    const message = error instanceof Error ? error.message : "批量修改逆回购失败";
    return NextResponse.json({ ok: false, error: message }, { status: 500 });
  }
}
