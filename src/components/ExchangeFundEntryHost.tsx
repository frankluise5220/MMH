"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";

import { ExchangeFundTransactionFormModal, type ExchangeFundActionValue, type ExchangeFundTransactionEditPayload } from "./ExchangeFundTransactionFormModal";
import type { SmartSelectOption } from "./SmartSelect";

type CreateDetail = {
  requestId?: string;
  defaultAction?: ExchangeFundActionValue;
  defaultAccountId?: string;
  defaultCashAccountId?: string;
  defaultFundCode?: string;
  defaultFundName?: string;
};

/**
 * 场内基金记账窗的全局宿主。
 *
 * 胶囊菜单在任何视图都能点「场内基金」，所以这个窗口不能只挂在场内基金视图里：
 * 由它统一监听 `mmh:exchange-fund:create`（新建）与 `mmh:exchange-fund:edit`（编辑），
 * 场内视图只负责派发事件并把当前持仓带进 detail。
 */
export function ExchangeFundEntryHost({
  accountOptions,
  cashAccountOptions,
  defaultAccountId,
  defaultCashAccountId,
  nestedFieldData,
}: {
  accountOptions: SmartSelectOption[];
  cashAccountOptions: SmartSelectOption[];
  defaultAccountId: string;
  defaultCashAccountId: string;
  nestedFieldData?: Record<string, Array<{ id: string; name: string; type?: string }>>;
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [detail, setDetail] = useState<CreateDetail>({});
  const [edit, setEdit] = useState<ExchangeFundTransactionEditPayload | null>(null);

  useEffect(() => {
    const onCreate = (event: Event) => {
      const payload = (event as CustomEvent<CreateDetail>).detail ?? {};
      setEdit(null);
      setDetail(payload);
      setOpen(true);
    };
    const onEdit = (event: Event) => {
      const payload = (event as CustomEvent<ExchangeFundTransactionEditPayload>).detail;
      if (!payload?.id) return;
      setEdit(payload);
      setDetail({});
      setOpen(true);
    };
    window.addEventListener("mmh:exchange-fund:create", onCreate);
    window.addEventListener("mmh:exchange-fund:edit", onEdit);
    return () => {
      window.removeEventListener("mmh:exchange-fund:create", onCreate);
      window.removeEventListener("mmh:exchange-fund:edit", onEdit);
    };
  }, []);

  return (
    <ExchangeFundTransactionFormModal
      open={open}
      onClose={() => setOpen(false)}
      onReopen={() => setOpen(true)}
      onSaved={() => router.refresh()}
      accountOptions={accountOptions}
      cashAccountOptions={cashAccountOptions}
      defaultAccountId={detail.defaultAccountId || defaultAccountId}
      defaultCashAccountId={detail.defaultCashAccountId || defaultCashAccountId}
      defaultAction={detail.defaultAction ?? "buy"}
      defaultFundCode={detail.defaultFundCode}
      defaultFundName={detail.defaultFundName}
      edit={edit}
      nestedFieldData={nestedFieldData}
    />
  );
}
