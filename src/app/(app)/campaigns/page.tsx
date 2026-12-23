import type { Metadata } from "next";
import { requirePermissionPage } from "@/lib/auth/guards";
import { resolveRange, toDateParam } from "@/lib/dates";
import { getCampaignReport } from "@/lib/services/campaigns";
import { getSettings } from "@/lib/services/settings";
import { formatMoney } from "@/lib/format";
import { PageHeader } from "@/components/app/page-header";
import { ReportRangePicker } from "@/components/app/report-range-picker";
import { CampaignList, MetaProblem } from "@/components/app/campaigns-view";

export const metadata: Metadata = { title: "Campaigns" };

export default async function CampaignsPage({ searchParams }: { searchParams: Promise<{ range?: string; from?: string; to?: string }> }) {
  const user = await requirePermissionPage("report.view");
  const params = await searchParams;
  const range = resolveRange({ ...params, range: params.range ?? "30d" });
  const [report, settings] = await Promise.all([getCampaignReport(range, user), getSettings()]);
  const query = `?range=${range.key}${range.key === "custom" ? `&from=${toDateParam(range.from)}&to=${toDateParam(range.to)}` : ""}`;
  const t = report.totals;

  return (
    <div className="space-y-5">
      <PageHeader
        title="Campaigns"
        description="Each Meta ad campaign: who messaged on WhatsApp from it, how fast they got a reply, who came and what they spent, against what Meta charged. Tap a campaign to see its ads, or open its chats to reply."
      />
      <ReportRangePicker active={range.key} from={toDateParam(range.from)} to={toDateParam(range.to)} />
      <MetaProblem problem={report.problem} />
      <p className="text-sm text-muted-foreground">
        {t.leads} lead{t.leads === 1 ? "" : "s"} · {t.came} came · sales {formatMoney(t.sales, settings.currencySymbol)}
        {t.spend !== null ? ` · Meta spend ${formatMoney(t.spend, settings.currencySymbol)}` : ""}
      </p>
      <CampaignList report={report} symbol={settings.currencySymbol} query={query} />
    </div>
  );
}
