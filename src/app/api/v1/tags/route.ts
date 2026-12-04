import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db/prisma";
import { z } from "zod";
import type { Prisma } from "@prisma/client";
import { getHouseholdScope } from "@/lib/server/household-scope";
import { revalidateAfterSettingsChange } from "@/lib/server/revalidate";
import { loadReadableTagsByRecentUse } from "@/lib/server/tag-scope";

export const runtime = "nodejs";

/**
 * GET /api/v1/tags
 * Returns readable tags in the active household: current-household tags plus global/system tags.
 * Disabled tags are included by default; `?activeOnly=1` returns only enabled tags.
 * Response: { ok: true, tags } or { ok: false, code, error }.
 *
 * POST /api/v1/tags
 * Body: { name: string, color?: string }. Creates a current-household tag.
 *
 * PUT /api/v1/tags
 * Body: { id: string, name?, color?, isActive? }. Updates a readable tag's display fields
 * or toggles `isActive` (disabled tags stay on historical entries but leave pickers).
 *
 * DELETE /api/v1/tags?id=...
 * Deletes a current-household tag or a global/system tag when it exists.
 */
export async function GET(req: NextRequest) {
  try {
    const { householdId } = await getHouseholdScope();
    const activeOnly = ["1", "true", "yes"].includes(
      (req.nextUrl.searchParams.get("activeOnly") ?? "").toLowerCase(),
    );
    const tags = await loadReadableTagsByRecentUse(householdId, { activeOnly });
    return NextResponse.json({ ok: true, tags });
  } catch {
    return NextResponse.json({ ok: false, code: "INTERNAL_ERROR", error: "Failed to fetch tags" }, { status: 500 });
  }
}

const CreateSchema = z.object({
  name: z.string().min(1).max(40),
  color: z.string().optional(),
});

const UpdateSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1).max(40).optional(),
  color: z.string().nullable().optional(),
  isActive: z.boolean().optional(),
});

export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => null);
  const parsed = CreateSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ ok: false, code: "NAME_REQUIRED", error: "Name is required (1-40 characters)" }, { status: 400 });
  }

  const { hidFilter } = await getHouseholdScope();
  const { name, color } = parsed.data;
  const tag = await prisma.tag.create({ data: { name, color: color || null, ...hidFilter } });
  revalidateAfterSettingsChange();
  // Client-side handles page refresh
  return NextResponse.json({ ok: true, tag });
}

export async function PUT(req: NextRequest) {
  const body = await req.json().catch(() => null);
  const parsed = UpdateSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ ok: false, code: "INVALID_INPUT", error: "Invalid tag payload" }, { status: 400 });
  }

  const { householdId } = await getHouseholdScope();
  const existing = await prisma.tag.findUnique({ where: { id: parsed.data.id } });
  if (!existing) return NextResponse.json({ ok: false, code: "TAG_NOT_FOUND", error: "Tag not found" }, { status: 404 });
  if (householdId && existing.householdId && existing.householdId !== householdId) {
    return NextResponse.json({ ok: false, code: "FORBIDDEN", error: "Forbidden" }, { status: 403 });
  }

  const data: Prisma.TagUpdateInput = {};
  if (parsed.data.name !== undefined) data.name = parsed.data.name.trim();
  if (parsed.data.color !== undefined) data.color = parsed.data.color || null;
  if (parsed.data.isActive !== undefined) data.isActive = parsed.data.isActive;

  const tag = await prisma.tag.update({
    where: { id: parsed.data.id },
    data,
  });
  revalidateAfterSettingsChange();
  return NextResponse.json({ ok: true, tag });
}

export async function DELETE(req: NextRequest) {
  const id = req.nextUrl.searchParams.get("id");
  if (!id) return NextResponse.json({ ok: false, code: "MISSING_ID", error: "Missing id" }, { status: 400 });

  const { householdId } = await getHouseholdScope();
  const existing = await prisma.tag.findUnique({ where: { id } });
  if (!existing) return NextResponse.json({ ok: false, code: "TAG_NOT_FOUND", error: "Tag not found" }, { status: 404 });
  if (householdId && existing.householdId && existing.householdId !== householdId) {
    return NextResponse.json({ ok: false, code: "FORBIDDEN", error: "Forbidden" }, { status: 403 });
  }

  await prisma.tag.delete({ where: { id } });
  revalidateAfterSettingsChange();
  // Client-side handles page refresh
  return NextResponse.json({ ok: true });
}
