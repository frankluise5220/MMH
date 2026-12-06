"use client";

import { Search, X } from "lucide-react";
import { useI18n } from "@/lib/i18n";

type SettingsSearchInputProps = {
  value: string;
  onChange: (value: string) => void;
  className?: string;
  inputClassName?: string;
};

export function SettingsSearchInput({ value, onChange, className, inputClassName }: SettingsSearchInputProps) {
  const { t } = useI18n();
  const placeholder = t("settings.searchPlaceholder");

  return (
    <div className={`relative ${className ?? ""}`}>
      <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
      <input
        type="text"
        value={value}
        onChange={(event) => onChange(event.target.value)}
        placeholder={placeholder}
        aria-label={placeholder}
        className={`h-[var(--field-h-compact)] w-full rounded-md border border-slate-200 bg-white pl-8 pr-7 text-sm text-slate-800 outline-none transition-colors placeholder:text-slate-400 hover:border-slate-300 focus:border-blue-400 focus:ring-2 focus:ring-blue-100 ${inputClassName ?? ""}`}
      />
      {value ? (
        <button
          type="button"
          onClick={() => onChange("")}
          aria-label={t("settings.searchClear")}
          className="absolute right-1.5 top-1/2 flex h-5 w-5 -translate-y-1/2 items-center justify-center rounded text-slate-400 transition-colors hover:bg-slate-100 hover:text-slate-600"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      ) : null}
    </div>
  );
}
