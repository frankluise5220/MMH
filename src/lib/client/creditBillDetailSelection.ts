"use client";

export const CREDIT_BILL_DETAIL_SELECTION_EVENT = "mmh:credit-bill-detail-selection";

export type CreditBillDetailSelectionDetail = {
  accountId: string;
  billMonth: string;
  href: string;
  /**
   * 明细范围币种：空 = 该期全部流水（汇总折算行）；"CNY" = 只看人民币流水；
   * 其它币种 = 只看该外币流水。缺省保持旧行为（整期）。
   */
  currency?: string;
};

