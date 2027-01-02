import { createHash } from "node:crypto";
import { Prisma } from "@prisma/client";

export function detailEtagOf(parts: Array<string | number | null | undefined>) {
  return `W/"${createHash("sha256").update(parts.map((part) => String(part ?? "")).join("|")).digest("base64url").slice(0, 40)}"`;
}

// A later import timestamp can mask edits under MAX(updatedAt). Include every
// active row version, movement sides and manual day order, even on timestamp ties.
export function detailVersionQuery(accountIds: string[], householdId: string, sqlite: boolean) {
  if (!accountIds.length) throw new Error("Empty detail version scope");
  const ids = Prisma.join(accountIds);
  const fields = Prisma.sql`"id", "updatedAt", "createdAt", "type", "accountId", "toAccountId", "dayOrder"`;
  const scope = Prisma.sql`FROM "transactions"
    WHERE "householdId" = ${householdId} AND "deletedAt" IS NULL
      AND ("accountId" IN (${ids}) OR "toAccountId" IN (${ids}))`;
  // SQLite runs in-process and has no built-in row hash. Keep the input to
  // the ETag digest deterministic regardless of which account index is used.
  if (sqlite) {
    return Prisma.sql`SELECT group_concat(json_array(${fields})) AS "version"
      FROM (SELECT ${fields} ${scope} ORDER BY "id") AS scoped`;
  }
  // Order-independent, constant-size result from PostgreSQL, including counts
  // implicitly through the sum. Cast to text to preserve the full numeric sum.
  return Prisma.sql`SELECT CAST(SUM(hashtextextended(CAST(ROW(${fields}) AS text), 0)) AS text) AS "version"
    ${scope}`;
}
