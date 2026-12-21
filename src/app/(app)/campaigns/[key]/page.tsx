import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { ArrowLeft, MessagesSquare } from "lucide-react";
import { requirePermissionPage } from "@/lib/auth/guards";
import { resolveRange, toDateParam } from "@/lib/dates";
import { getCampaignDetail } from "@/lib/services/campaigns";
import { getSettings } from "@/lib/services/settings";
import { formatMoney } from "@/lib/format";
import { PageHeader } from "@/components/app/page-header";
import { ReportRangePicker } from "@/components/app/report-range-picker";
import { MetaProblem, replyTimeText, StatBoxes } from "@/components/app/campaigns-view";
import { Button } from "@/components/ui/button";

export const metadata: Metadata = { title: "Campaign" };

export default async function CampaignPage({ params, searchParams }: { params: Promise<{ key: string }>; searchParams: Promise<{ range?: string; from?: string; to?: string }> }) {
  const user = await requirePermissionPage("report.view");
  const [{ key: raw }, query] = await Promise.all([params, searchParams]);
  const key = decodeURIComponent(raw);
  const range = resolveRange({ ...query, range: query.range ?? "30d" });
  const [campaign, settings] = await Promise.all([getCampaignDetail(key, range, user), getSettings()]);
  if (!campaign) notFound();
  const back = `/campaigns?range=${range.key}${range.key === "custom" ? `&from=${toDateParam(range.from)}&to=${toDateParam(range.to)}` : ""}`;

  return (
    <div className="space-y-5">
      <Button variant="ghost" className="h-10 px-2" render={<Link href={back} />}>
        <ArrowLeft /> All campaigns
      </Button>
      <PageHeader title={campaign.name} description="This campaign's results for the dates below, and each of its ads." />
      <ReportRangePicker active={range.key} from={toDateParam(range.from)} to={toDateParam(range.to)} />
      <MetaProblem problem={campaign.problem} />
      <StatBoxes s={campaign} symbol={settings.currencySymbol} />
      <Button className="h-11" render={<Link href={`/inbox?campaign=${encodeURIComponent(key)}`} />}>
        <MessagesSquare /> Open its chats
      </Button>
      <section className="rounded-2xl border bg-card p-4 shadow-xs">
        <h2 className="font-heading text-lg">Ads in this campaign</h2>
        <p className="mt-1 text-sm text-muted-foreground">Meta reports spend per campaign, so ads show leads and results only.</p>
        {campaign.ads.length ? (
          <div className="mt-3 overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="text-left text-xs text-muted-foreground">
                <tr>
                  <th className="py-2 pr-3 font-medium">Ad</th>
                  <th className="py-2 pr-3 text-right font-medium">Leads</th>
                  <th className="py-2 pr-3 text-right font-medium">Replied</th>
                  <th className="py-2 pr-3 text-right font-medium">Avg reply</th>
                  <th className="py-2 pr-3 text-right font-medium">Came</th>
                  <th className="py-2 pr-3 text-right font-medium">Sales</th>
                  <th className="py-2" />
                </tr>
              </thead>
              <tbody className="divide-y">
                {campaign.ads.map((a) => (
                  <tr key={a.adId}>
                    <td className="py-2 pr-3">{a.name}</td>
                    <td className="py-2 pr-3 text-right tabular-nums">{a.leads}</td>
                    <td className="py-2 pr-3 text-right tabular-nums">{a.replied}</td>
                    <td className="py-2 pr-3 text-right tabular-nums">{replyTimeText(a.avgReplyMinutes)}</td>
                    <td className="py-2 pr-3 text-right tabular-nums">{a.came}</td>
                    <td className="py-2 pr-3 text-right tabular-nums">{formatMoney(a.sales, settings.currencySymbol)}</td>
                    <td className="py-2 text-right">
                      <Link href={`/inbox?campaign=${encodeURIComponent(`ad:${a.adId}`)}`} className="text-primary hover:underline">
                        Chats
                      </Link>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="mt-3 text-sm text-muted-foreground">No messages from this campaign&apos;s ads in these dates.</p>
        )}
      </section>
    </div>
  );
}
