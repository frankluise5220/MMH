import { isCreditCardRepaymentBusinessType } from "@/lib/transaction-semantics";

type PreviewFlow = {
  rawText: string;
  type: "expense" | "income" | "transfer" | "investment";
  amount: number;
  inflow?: number;
  outflow?: number;
  transferDirection?: "in" | "out";
  remark?: string;
  fromAccount?: string;
  toAccount?: string;
};

type DirectionFields = Pick<PreviewFlow, "inflow" | "outflow" | "transferDirection">;

function directionFromAmounts({ inflow = 0, outflow = 0, transferDirection }: DirectionFields): "in" | "out" {
  if (transferDirection === "in" || transferDirection === "out") return transferDirection;
  return inflow > 0 && outflow <= 0 ? "in" : "out";
}

export function batchTransferDirection(item: DirectionFields & { importMode?: "normal" | "credit_card"; businessType?: string | null }) {
  if (isCreditCardRepaymentBusinessType(item.businessType)) return item.importMode === "credit_card" ? "in" : "out";
  return directionFromAmounts(item);
}

export function previewTransferDirection(item: PreviewFlow): "in" | "out" {
  const inflow = Math.abs(Number(item.inflow ?? 0)) || 0;
  const outflow = Math.abs(Number(item.outflow ?? 0)) || 0;
  const text = [item.rawText, item.remark, item.fromAccount, item.toAccount].filter(Boolean).join(" ");
  if (
    item.type === "transfer" &&
    outflow <= 0 &&
    /\u94f6\u8054\u5165\u8d26|\u94f6\u8054\u8f6c\u8d26|\u8fd8\u6b3e|\u81ea\u52a8\u6263\u6b3e|\u81ea\u52a8\u8fd8\u6b3e|repayment|payment|autopay/i.test(text)
  ) {
    return "in";
  }
  return directionFromAmounts({ inflow, outflow, transferDirection: item.transferDirection });
}

export function normalizeTransferFlow<T extends PreviewFlow>(item: T): T {
  if (item.type !== "transfer") return item;
  const inflow = Math.abs(Number(item.inflow ?? 0)) || 0;
  const outflow = Math.abs(Number(item.outflow ?? 0)) || 0;
  const amount = Math.abs(Number(item.amount ?? 0)) || inflow || outflow;
  const direction = previewTransferDirection(item);
  return {
    ...item,
    amount,
    transferDirection: direction,
    inflow: direction === "in" ? inflow || amount || undefined : undefined,
    outflow: direction === "out" ? outflow || amount || undefined : undefined,
  };
}

export function amountPatchForPreviewItem(item: PreviewFlow, nextAmount: number): Partial<PreviewFlow> {
  const amount = Math.abs(Number(nextAmount) || 0);
  if (item.type === "transfer") {
    return previewTransferDirection(item) === "in"
      ? { amount, inflow: amount, outflow: undefined, transferDirection: "in" }
      : { amount, inflow: undefined, outflow: amount, transferDirection: "out" };
  }
  const isAccountInflow = item.type === "income" || (Number(item.inflow ?? 0) > 0 && Number(item.outflow ?? 0) <= 0);
  return isAccountInflow
    ? { amount, inflow: amount, outflow: undefined }
    : { amount, inflow: undefined, outflow: amount };
}

export function flowAmountPatchForPreviewItem(item: PreviewFlow, side: "inflow" | "outflow", nextAmount: number): Partial<PreviewFlow> {
  const amount = Math.abs(Number(nextAmount) || 0);
  if (item.type === "transfer") {
    return side === "inflow"
      ? { amount, inflow: amount, outflow: undefined, transferDirection: "in" }
      : { amount, inflow: undefined, outflow: amount, transferDirection: "out" };
  }
  return side === "inflow"
    ? { type: "income", amount, inflow: amount, outflow: undefined }
    : { type: "expense", amount, inflow: undefined, outflow: amount };
}
