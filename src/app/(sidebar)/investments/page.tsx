import { InvestmentsAccountsView } from "@/components/investments/InvestmentsAccountsView";

export const dynamic = "force-dynamic";

export default async function InvestmentsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  return <InvestmentsAccountsView searchParams={searchParams} scope="invest" />;
}
