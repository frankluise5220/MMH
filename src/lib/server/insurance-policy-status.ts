import { RegularInvestStatus, type Prisma } from "@prisma/client";

/**
 * 保险终态动作（退保 / 满期）的联动：
 * - 保单状态改为 surrendered / matured；
 * - 停止该保单名下仍在运行的缴费计划任务（insurance_premium）。
 */
export async function applyInsuranceTerminalPolicyStatus(
  tx: Prisma.TransactionClient,
  params: {
    householdId: string;
    insuranceProductId: string;
    action: "refund" | "maturity";
  },
) {
  const status = params.action === "refund" ? "surrendered" : "matured";
  await tx.insuranceProduct.updateMany({
    where: { id: params.insuranceProductId, householdId: params.householdId },
    data: { status },
  });

  const plans = await tx.regularInvestPlan.findMany({
    where: {
      householdId: params.householdId,
      status: { in: [RegularInvestStatus.active, RegularInvestStatus.paused] },
      AND: [
        {
          OR: [
            { taskType: "insurance_premium" },
            { fundCode: "insurance_premium" },
            { memo: { contains: `"type":"insurance_premium"` } },
          ],
        },
        { memo: { contains: `"insuranceProductId":"${params.insuranceProductId}"` } },
      ],
    },
    select: { id: true },
  });
  if (plans.length > 0) {
    await tx.regularInvestPlan.updateMany({
      where: { id: { in: plans.map((plan) => plan.id) } },
      data: { status: RegularInvestStatus.stopped },
    });
  }
}
