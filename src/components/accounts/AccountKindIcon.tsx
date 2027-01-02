import { Banknote, Building2, CreditCard, Landmark, PiggyBank, Wallet, type LucideIcon } from "lucide-react";
import { kindIconName } from "@/lib/account-kinds";

const icons: Record<string, LucideIcon> = {
  "credit-card": CreditCard,
  landmark: Landmark,
  wallet: Wallet,
  banknote: Banknote,
  "piggy-bank": PiggyBank,
  "building-2": Building2,
};

export function AccountKindIcon({ kind }: { kind: string }) {
  const Icon = icons[kindIconName(kind)] ?? Building2;
  return <Icon className="w-3.5 h-3.5" />;
}
