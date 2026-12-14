import { FundSubtype } from "@prisma/client";
import { NextResponse } from "next/server";

import { prisma } from "@/lib/db/prisma";
import { getHouseholdScope } from "@/lib/server/household-scope";
import { applyRepoLotTerms, type RepoLotTermsUpdate } from "@/lib/server/repo-transactions";
import { revalidateAfterFundShellChange } from "@/lib/server/revalidate";

/**
 * POST /api/v1/repo/lots/batch —— 逆回购存单批量改条款。
 *
 * 逆回购页面一行就是一张存单：批量改的字段按存单落在「借出」位上，已回款的
 * 存单由 `applyRepoLotTerms` → `editBondEntry` 连带重算回款腿（本金 + 利息），
 * 与单条编辑同一套口径。
 *
 * 可改：借出金额、成交年化、成交日、到期日、手续费率、手续费、备注。
 * 两种入参形态：
 *   - { lotIds, ratePercent? | fee? }：全部存单同一个值（历史形态，保留兼容）；
 *   - { updates: [{ lotId, amount? | annualRate? | tradeDate? | maturityDate? |
 *     fee? | ratePercent? | note? }] }：每张存单各自的值（{列名} 公式逐行求值也走它）。
 */
const YMD_RE = /^\d{4}-\d{2}-\d{2}$/;

type RawUpdate = Record<string, unknown>;

function readOptionalNumber(value: unknown): number | undefined | null {
  if (value == null) return undefined;
  const text = String(value).trim();
  if (!text) return undefined;
  const parsed = Number(text);
  return Number.isFinite(parsed) ? parsed : null;
}

export async function POST(req: Request) {
  try {
    const { householdId } = await getHouseholdScope();
    const body = await req.json().catch(() => ({}));
    const rawUpdates: unknown[] = Array.isArray(body?.updates) ? body.updates : [];
    const updates: RepoLotTermsUpdate[] = [];
    const seenLotIds = new Set<string>();

    for (const item of rawUpdates) {
      if (!item || typeof item !== "object") continue;
      const raw = item as RawUpdate;
      const lotId = String(raw.lotId ?? "").trim();
      if (!lotId || seenLotIds.has(lotId)) continue;
      seenLotIds.add(lotId);
      const update: RepoLotTermsUpdate = { lotId };

      const amount = readOptionalNumber(raw.amount);
      const annualRate = raw.annualRate === null ? null : readOptionalNumber(raw.annualRate);
      const fee = readOptionalNumber(raw.fee);
      const ratePercent = readOptionalNumber(raw.ratePercent);
      if (amount === null || annualRate === null || fee === null || ratePercent === null) {
        return NextResponse.json({ ok: false, error: "批量修改的数值不正确" }, { status: 400 });
      }
      if (amount !== undefined) {
        if (!(amount > 0)) return NextResponse.json({ ok: false, error: "借出金额不正确" }, { status: 400 });
        update.amount = Number(amount.toFixed(2));
      }
      if (annualRate !== undefined) {
        if (annualRate < 0) return NextResponse.json({ ok: false, error: "成交年化不正确" }, { status: 400 });
        update.annualRate = annualRate;
      }
      if (fee !== undefined) {
        if (fee < 0) return NextResponse.json({ ok: false, error: "手续费不正确" }, { status: 400 });
        update.fee = Number(fee.toFixed(2));
      }
      if (ratePercent !== undefined) {
        if (ratePercent < 0) return NextResponse.json({ ok: false, error: "手续费率不正确" }, { status: 400 });
        update.ratePercent = ratePercent;
      }
      for (const key of ["tradeDate", "maturityDate"] as const) {
        const text = String(raw[key] ?? "").trim();
        if (!text) continue;
        if (!YMD_RE.test(text)) {
          return NextResponse.json({ ok: false, error: "日期格式不正确" }, { status: 400 });
        }
        update[key] = text;
      }
      if (raw.note !== undefined) update.note = String(raw.note ?? "").trim();

      const hasField = update.amount !== undefined
        || update.annualRate !== undefined
        || update.tradeDate !== undefined
        || update.maturityDate !== undefined
        || update.fee !== undefined
        || update.ratePercent !== undefined
        || update.note !== undefined;
      if (hasField) updates.push(update);
    }

    // 历史形态：{ lotIds, ratePercent | fee } 全部存单同一个值。
    if (updates.length === 0) {
      const lotIds: string[] = Array.from(
        new Set(
          (Array.isArray(body?.lotIds) ? body.lotIds : [])
            .filter((id: unknown): id is string => typeof id === "string" && id.trim().length > 0),
        ),
      );
      const ratePercent = readOptionalNumber(body?.ratePercent);
      const fee = readOptionalNumber(body?.fee);
      const hasRate = ratePercent !== undefined && ratePercent !== null;
      const hasFee = fee !== undefined && fee !== null;
      if (!hasRate && !hasFee) {
        return NextResponse.json({ ok: false, error: "请先勾选存单并填写要修改的值" }, { status: 400 });
      }
      if (hasRate && (ratePercent as number) < 0) {
        return NextResponse.json({ ok: false, error: "手续费率不正确" }, { status: 400 });
      }
      if (hasFee && (fee as number) < 0) {
        return NextResponse.json({ ok: false, error: "手续费不正确" }, { status: 400 });
      }
      for (const lotId of lotIds) {
        updates.push({
          lotId,
          ...(hasRate ? { ratePercent: ratePercent as number } : {}),
          ...(hasFee ? { fee: fee as number } : {}),
        });
      }
    }

    if (updates.length === 0) {
      return NextResponse.json({ ok: false, error: "请先勾选存单" }, { status: 400 });
    }

    // 连一张匹配的存单都没有 → 404（个别 id 不匹配只跳过，不整批失败）。
    const lotCount = await prisma.bondTransaction.count({
      where: {
        householdId,
        id: { in: updates.map((item) => item.lotId) },
        instrumentKind: "repo",
        action: FundSubtype.buy,
        deletedAt: null,
      },
    });
    if (lotCount === 0) {
      return NextResponse.json({ ok: false, error: "没有找到可修改的逆回购存单" }, { status: 404 });
    }

    let updatedCount = 0;
    let firstError = "";
    for (const update of updates) {
      try {
        const applied = await applyRepoLotTerms({ ...update, householdId });
        if (applied) updatedCount += 1;
      } catch (error) {
        if (!firstError) firstError = error instanceof Error ? error.message : "批量修改逆回购失败";
      }
    }
    if (updatedCount === 0 && firstError) {
      return NextResponse.json({ ok: false, error: firstError }, { status: 500 });
    }
    revalidateAfterFundShellChange();

    return NextResponse.json({ ok: true, updatedCount, failedCount: updates.length - updatedCount });
  } catch (error) {
    const message = error instanceof Error ? error.message : "批量修改逆回购失败";
    return NextResponse.json({ ok: false, error: message }, { status: 500 });
  }
}
