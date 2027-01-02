import type { ReactNode } from "react";
import {
  getAccountDisplay,
  type AccountDisplayMode,
  type AccountDisplaySource,
  type AccountRenderSettings,
} from "@/lib/account-display";

type DisplayFields = { label: string; subLabel?: string | null; title?: string | null };
type AccountDisplayProps = {
  className?: string;
  children?: ReactNode;
} & (
  | { account: AccountDisplaySource; mode: AccountDisplayMode; settings?: AccountRenderSettings; display?: never }
  | { display: DisplayFields; mode: AccountDisplayMode; account?: never; settings?: never }
);

// The same title drives native hover and the delegated touch handler in HintLayer.
export function accountHintProps(title?: string | null) {
  return { title: title || undefined, "data-account-hint": title || undefined };
}

// Accept precomputed fields for server projections and highlighted search results.
export function AccountDisplay(props: AccountDisplayProps) {
  const display: DisplayFields = props.display ?? getAccountDisplay(props.account, props.mode, props.settings);
  const label = props.children ?? display.label;
  const hint = accountHintProps(display.title);
  if (props.mode !== "dropdown") {
    return <span className={`min-w-0 truncate ${props.className ?? ""}`} {...hint}>{label}</span>;
  }
  return (
    <span className={`flex min-w-0 flex-1 items-center gap-1 ${props.className ?? ""}`} {...hint}>
      <span className="min-w-0 flex-1 truncate" title={hint.title}>{label}</span>
      {display.subLabel && (
        <span className="ml-auto max-w-[48%] shrink-0 truncate text-[10px] text-slate-400" title={hint.title}>
          {display.subLabel}
        </span>
      )}
    </span>
  );
}
