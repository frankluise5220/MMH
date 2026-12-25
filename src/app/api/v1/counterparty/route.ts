import { NextRequest, NextResponse } from "next/server";

import { prisma } from "@/lib/db/prisma";
import { getHouseholdScope } from "@/lib/server/household-scope";
import { ensureInstitutionForCounterparty } from "@/lib/server/counterparty-sync";
import {
  assertCounterpartyDisplayNamesUnique,
  isCounterpartyNameUniqueError,
} from "@/lib/server/counterparty-name-unique";
import { isInstitutionNameUniqueError } from "@/lib/server/institution-name-unique";
import { revalidateAfterSettingsChange } from "@/lib/server/revalidate";

export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => null);
  const name = typeof body?.name === "string" ? body.name.trim() : "";
  const shortName = typeof body?.shortName === "string" ? body.shortName.trim() : "";
  const type = typeof body?.type === "string" ? body.type.trim() : "person";
  const isReimbursable = body?.isReimbursable === true || String(body?.isReimbursable ?? "").trim().toLowerCase() === "true";

  if (!name) {
    return NextResponse.json({ ok: false, code: "NAME_REQUIRED", error: "往来对象名称不能为空" }, { status: 400 });
  }

  const { householdId } = await getHouseholdScope();
  const safeType = type === "organization" || type === "merchant" ? type : "person";

  let created: { id: string; name: string; shortName: string | null; type: string | null; isReimbursable: boolean };
  try {
    created = await prisma.$transaction(async (tx) => {
      await assertCounterpartyDisplayNamesUnique(tx, { householdId, name, shortName });
      const counterparty = await tx.counterparty.create({
        data: {
          name,
          shortName: shortName || null,
          type: safeType,
          isReimbursable,
          householdId,
        },
      });
      const institution = await ensureInstitutionForCounterparty(tx, counterparty);
      return {
        ...counterparty,
        sourceInstitutionId: institution?.id ?? counterparty.sourceInstitutionId,
      };
    });
  } catch (error) {
    if (isCounterpartyNameUniqueError(error)) {
      return NextResponse.json({ ok: false, code: "COUNTERPARTY_NAME_CONFLICT", error: error.message }, { status: error.status });
    }
    if (isInstitutionNameUniqueError(error)) {
      return NextResponse.json({ ok: false, code: "INSTITUTION_NAME_CONFLICT", error: error.message }, { status: error.status });
    }
    return NextResponse.json({ ok: false, code: "INTERNAL_ERROR", error: "创建失败" }, { status: 500 });
  }

  revalidateAfterSettingsChange();

  return NextResponse.json({
    ok: true,
    counterparty: {
      id: created.id,
      name: created.name,
      shortName: created.shortName,
      type: created.type,
      isReimbursable: created.isReimbursable,
    },
  });
}

export async function PATCH(req: NextRequest) {
  const body = await req.json().catch(() => null);
  const id = typeof body?.id === "string" ? body.id.trim() : "";
  if (!id) {
    return NextResponse.json({ ok: false, code: "MISSING_ID", error: "往来对象 ID 不能为空" }, { status: 400 });
  }
  const hasName = typeof body?.name === "string";
  const hasShortName = typeof body?.shortName === "string";
  const hasType = typeof body?.type === "string";
  const hasReimbursable = typeof body?.isReimbursable === "boolean"
    || typeof body?.isReimbursable === "string";
  if (!hasName && !hasShortName && !hasType && !hasReimbursable) {
    return NextResponse.json({ ok: false, code: "NO_FIELDS", error: "没有可更新的字段" }, { status: 400 });
  }
  const name = hasName ? String(body?.name).trim() : "";
  const shortName = hasShortName ? String(body?.shortName).trim() : "";
  const type = hasType ? String(body?.type).trim() : "";
  if (hasName && !name) {
    return NextResponse.json({ ok: false, code: "NAME_REQUIRED", error: "往来对象名称不能为空" }, { status: 400 });
  }
  const isReimbursable = body?.isReimbursable === true || String(body?.isReimbursable ?? "").trim().toLowerCase() === "true";

  const { householdId } = await getHouseholdScope();
  const existing = await prisma.counterparty.findFirst({ where: { id, householdId } });
  if (!existing) {
    return NextResponse.json({ ok: false, code: "COUNTERPARTY_NOT_FOUND", error: "往来对象不存在" }, { status: 404 });
  }

  try {
    const updated = await prisma.$transaction(async (tx) => {
      const nextName = hasName ? name : existing.name;
      const nextShortName = hasShortName ? shortName : (existing.shortName ?? "");
      if (hasName || hasShortName) {
        await assertCounterpartyDisplayNamesUnique(tx, {
          householdId,
          name: nextName,
          shortName: nextShortName,
          excludeId: id,
        });
      }
      const safeType = type === "person" || type === "organization" || type === "merchant"
        ? type
        : existing.type;
      const row = await tx.counterparty.update({
        where: { id },
        data: {
          ...(hasName ? { name: nextName } : {}),
          ...(hasShortName ? { shortName: nextShortName || null } : {}),
          ...(hasType ? { type: safeType } : {}),
          ...(hasReimbursable ? { isReimbursable } : {}),
        },
      });
      if (hasName || hasShortName || hasType) {
        await ensureInstitutionForCounterparty(tx, row);
      }
      return row;
    });
    revalidateAfterSettingsChange();
    return NextResponse.json({
      ok: true,
      counterparty: {
        id: updated.id,
        name: updated.name,
        shortName: updated.shortName,
        type: updated.type,
        isReimbursable: updated.isReimbursable,
      },
    });
  } catch (error) {
    if (isCounterpartyNameUniqueError(error)) {
      return NextResponse.json({ ok: false, code: "COUNTERPARTY_NAME_CONFLICT", error: error.message }, { status: error.status });
    }
    if (isInstitutionNameUniqueError(error)) {
      return NextResponse.json({ ok: false, code: "INSTITUTION_NAME_CONFLICT", error: error.message }, { status: error.status });
    }
    return NextResponse.json({ ok: false, code: "INTERNAL_ERROR", error: "更新失败" }, { status: 500 });
  }
}
