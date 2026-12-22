import type { Prisma, User } from "@prisma/client";
import { prisma } from "@/lib/db/prisma";
import { hashPassword } from "@/lib/auth/password";
import { createDefaultCategoriesForHousehold } from "@/lib/default-categories";
import { createDefaultInstitutionsForHousehold } from "@/lib/default-institutions";
import { getDefaultTradingCalendarForAccount } from "@/lib/fund/trading-calendar";
import { assertInstitutionDisplayNamesUnique } from "@/lib/server/institution-name-unique";
import { defaultAllowForeignCurrency } from "@/lib/account-kind-utils";

type LedgerWriter = typeof prisma | Prisma.TransactionClient;

export const LEDGER_CREATION_INVITE_CODE_KEY = "ledger_creation_invite_code";

type CreateLedgerInput = {
  name: string;
  adminName: string;
  adminPassword?: string;
  /**
   * Precomputed bcrypt hash of `adminPassword`.
   *
   * bcryptjs is pure JS and takes a noticeable amount of CPU on low-power NAS
   * hardware, and it does not need the database at all. Callers that already run
   * inside an interactive transaction should hash the password *before* opening
   * the transaction and pass it here, so the hash never counts against the
   * transaction timeout. When omitted, the hash is computed inline (unchanged
   * behaviour for callers that cannot precompute).
   */
  adminPasswordHash?: string | null;
  adminEmail?: string;
  fnosUid?: string;
  registrationPrincipalId?: string | null;
  /**
   * MMH membership address captured at binding time.
   *
   * Kept apart from `adminEmail`/`User.email`, which is the editable local
   * contact field: editing it must not lose track of which central account a
   * user is bound to. Backfilled for existing bindings on the next MMH login.
   */
  registrationEmail?: string | null;
};

export async function createLedgerWithDefaults(
  writer: LedgerWriter,
  input: CreateLedgerInput,
  options?: { currentUser?: Pick<User, "id" | "role" | "isSystem"> | null },
) {
  const household = await writer.household.create({
    data: { name: input.name },
  });

  const defaultOwner = await writer.accountGroup.create({
    data: { name: input.adminName, householdId: household.id, sortOrder: 0 },
  });

  const existingFamilyMember = await writer.institution.findFirst({
    where: {
      householdId: household.id,
      type: "family_member",
      name: input.adminName,
    },
    select: { id: true },
  });
  let familyMemberId = existingFamilyMember?.id ?? null;
  if (!familyMemberId) {
    await assertInstitutionDisplayNamesUnique(writer, {
      householdId: household.id,
      name: input.adminName,
    });
    const createdMember = await writer.institution.create({
      data: {
        householdId: household.id,
        type: "family_member",
        name: input.adminName,
        shortName: null,
      },
      select: { id: true },
    });
    familyMemberId = createdMember.id;
  }
  // Pair the default owner group with the member from the start so the
  // owner/member link never depends on the self-heal tick.
  if (familyMemberId) {
    await writer.accountGroup.update({
      where: { id: defaultOwner.id },
      data: { institutionId: familyMemberId },
    });
  }

  const defaultAccounts: Array<{
    name: string;
    kind: "cash" | "bank_debit" | "bank_credit" | "investment";
    investProductType?: "fund";
  }> = [
    { name: "现金账户", kind: "cash" },
    { name: "借记卡", kind: "bank_debit" },
    { name: "信用卡", kind: "bank_credit" },
    { name: "投资账户", kind: "investment", investProductType: "fund" },
  ];

  for (const account of defaultAccounts) {
    await writer.account.create({
      data: {
        name: account.name,
        kind: account.kind,
        liabilityDirection: account.kind === "bank_credit" ? "payable" : null,
        groupId: defaultOwner.id,
        investProductType: account.investProductType,
        tradingCalendar: getDefaultTradingCalendarForAccount(account.kind, account.investProductType) as any,
        householdId: household.id,
        isActive: true,
        currency: "CNY",
        allowForeignCurrency: defaultAllowForeignCurrency(account.kind),
      },
    });
  }

  await createDefaultCategoriesForHousehold(writer, household.id);
  await createDefaultInstitutionsForHousehold(writer, household.id);

  const passwordHash =
    input.adminPasswordHash !== undefined
      ? input.adminPasswordHash
      : input.adminPassword?.trim()
        ? await hashPassword(input.adminPassword)
        : null;
  const adminUser = await writer.user.create({
    data: {
      name: input.adminName,
      role: "admin",
      isSystem: false,
      passwordHash,
      email: input.adminEmail?.trim() ? input.adminEmail.trim().toLowerCase() : null,
      registrationPrincipalId: input.registrationPrincipalId?.trim() ? input.registrationPrincipalId.trim() : null,
      // Only meaningful alongside a principal id: the address that identity
      // was verified under, so the UI can keep naming the bound account even
      // after the local contact email is edited.
      registrationEmail:
        input.registrationPrincipalId?.trim() && input.adminEmail?.trim()
          ? input.adminEmail.trim().toLowerCase()
          : null,
      fnosUid: input.fnosUid?.trim() ? input.fnosUid.trim() : null,
      householdId: household.id,
    },
  });

  if (options?.currentUser && options.currentUser.role !== "admin" && options.currentUser.isSystem !== true) {
    await writer.user.update({
      where: { id: options.currentUser.id },
      data: { householdId: household.id },
    });
  }

  return { household, adminUser, defaultOwner };
}
