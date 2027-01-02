"use client";

import { useCallback, useEffect, useState } from "react";

export type NestedFieldData = Record<string, Array<{ id: string; name: string; type?: string }>>;
type OptionExtra = { kind?: string; type?: string };

export function appendNestedAccountOption(base: NestedFieldData, id: string, name: string, extra?: OptionExtra): NestedFieldData {
  const field = extra?.type === undefined ? "groupId" : "institutionId";
  const existing = base[field] ?? [];
  if (existing.some((item) => item.id === id)) return base;
  const option = extra?.type === undefined ? { id, name } : { id, name, type: extra.type };
  return { ...base, [field]: [...existing, option] };
}

// Keep newly created choices available when an account dialog reopens within the same form.
export function useNestedAccountOptions(source?: NestedFieldData) {
  const [localNestedFieldData, setData] = useState(source);
  useEffect(() => {
    if (source) setData(source);
  }, [source]);
  const handleNestedOptionCreated = useCallback((id: string, name: string, extra?: OptionExtra) => {
    setData((prev) => appendNestedAccountOption(prev ?? source ?? {}, id, name, extra));
  }, [source]);
  return { localNestedFieldData, handleNestedOptionCreated };
}
