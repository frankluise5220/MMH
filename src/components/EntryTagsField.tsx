"use client";

import { useEffect, useMemo, useState } from "react";
import { SmartSelect } from "./SmartSelect";
import { fetchSettingsTags } from "@/lib/client/settingsCache";
import { useI18n } from "@/lib/i18n";

type EntryTagOption = { id: string; name: string; color: string | null; isActive?: boolean };

/**
 * Reusable tag picker for a transaction entry. Loads the household tag list on
 * mount and supports inline tag creation (POST /api/v1/tags). Used by the
 * investment transaction modals (fund/metal/wealth/deposit/insurance) to let
 * users attach tags to investment entries, mirroring the income/expense form.
 */
export function EntryTagsField({
  value,
  onChange,
  className,
  extraTags,
  excludeInactive = false,
}: {
  value: string[];
  onChange: (ids: string[]) => void;
  className?: string;
  /**
   * 已选但可能已被停用的标签。停用标签不会出现在可选列表里，但编辑历史记录时
   * 仍需显示它的名字（value 里带着 id，不补名称就会显示成空白 chips）。
   */
  extraTags?: Array<{ id?: string; tagId?: string; name?: string | null; color?: string | null }> | null;
  /** 新建交易时隐藏停用标签；编辑旧记录传 false，已选的停用标签仍照常显示。 */
  excludeInactive?: boolean;
}) {
  const { t } = useI18n();
  const [tagList, setTagList] = useState<EntryTagOption[]>([]);

  useEffect(() => {
    const target = (window as unknown as { __mmhTagsReady?: boolean }).__mmhTagsReady === true;
    void fetchSettingsTags({ force: !target }).then((tags) => {
      setTagList(tags.map((tag) => ({ id: tag.id, name: tag.name, color: tag.color, isActive: tag.isActive })));
    }).catch(() => {});
  }, []);

  const options = useMemo(() => {
    const merged = excludeInactive ? tagList.filter((tag) => tag.isActive !== false) : [...tagList];
    const seen = new Set(merged.map((tag) => tag.id));
    for (const tag of extraTags ?? []) {
      const id = String(tag.id ?? tag.tagId ?? "").trim();
      const name = String(tag.name ?? "").trim();
      if (!id || !name || seen.has(id)) continue;
      merged.push({ id, name, color: tag.color ?? null });
      seen.add(id);
    }
    return merged.map((tag) => ({ id: tag.id, label: tag.name, color: tag.color }));
  }, [excludeInactive, tagList, extraTags]);

  return (
    <div className={className}>
      <div className="text-xs font-medium text-slate-600">{t("detail.column.tags")}</div>
      <SmartSelect
        mode="multi"
        value={value}
        onChange={onChange}
        options={options}
        placeholder={t("txForm.selectTags")}
        behavior={{ removableChips: true }}
        onInlineCreate={async (name, color) => {
          const res = await fetch("/api/v1/tags", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ name, color }),
          });
          const data = await res.json();
          if (!data.ok || !data.tag) throw new Error(data.error ?? t("txForm.createFailed"));
          return { id: data.tag.id, label: data.tag.name, color: data.tag.color };
        }}
        onCreated={(tag) => {
          setTagList((prev) => [...prev, { id: tag.id, name: tag.label, color: tag.color ?? null }]);
          onChange([...(value ?? []), tag.id]);
        }}
      />
    </div>
  );
}
