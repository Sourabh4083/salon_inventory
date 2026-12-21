import Link from "next/link";
import { AlertTriangle, MessagesSquare, Trophy } from "lucide-react";
import type { CampaignReport, CampaignStats } from "@/lib/services/campaigns";
import { formatMoney } from "@/lib/format";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";

const pct = (part: number, whole: number) => (whole ? `${Math.round((part / whole) * 100)}%` : "–");

export function replyTimeText(minutes: number | null) {
  if (minutes === null) return "–";
  if (minutes < 60) return `${minutes} min`;
  const h = Math.floor(minutes / 60);
  return `${h} h ${minutes % 60} min`;
}

export function MetaProblem({ problem }: { problem: string | null }) {
  if (!problem) return null;
  return (
    <p role="alert" className="flex items-start gap-2 rounded-xl border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-200">
      <AlertTriangle className="mt-0.5 size-4 shrink-0" /> {problem}
    </p>
  );
}

/** The numbers for one campaign (or one ad), as small labelled boxes. */
export function StatBoxes({ s, symbol }: { s: CampaignStats; symbol: string }) {
  const items: [string, string, string?][] = [
    ["Leads", String(s.leads)],
    ["Replied", `${s.replied} (${pct(s.replied, s.leads)})`, `avg ${replyTimeText(s.avgReplyMinutes)}`],
    ["Came", `${s.came} (${pct(s.came, s.leads)})`],
    ["Sales", formatMoney(s.sales, symbol)],
    ["Spend", s.spend === null ? "–" : formatMoney(s.spend, symbol)],
    ["Per customer", s.costPerCustomer === null ? "–" : formatMoney(s.costPerCustomer, symbol), s.costPerLead === null ? undefined : `${formatMoney(s.costPerLead, symbol)} per lead`],
    ["Sales ÷ spend", s.return === null ? "–" : `${s.return}×`],
  ];
  return (
    <dl className="grid grid-cols-2 gap-2 sm:grid-cols-4 lg:grid-cols-7">
      {items.map(([label, value, hint]) => (
        <div key={label} className="rounded-xl bg-muted/60 p-2.5">
          <dt className="text-xs text-muted-foreground">{label}</dt>
          <dd className="font-semibold tabular-nums">{value}</dd>
          {hint ? <dd className="text-[11px] text-muted-foreground">{hint}</dd> : null}
        </div>
      ))}
    </dl>
  );
}

export function CampaignList({ report, symbol, query }: { report: CampaignReport; symbol: string; query: string }) {
  if (!report.campaigns.length) {
    return <p className="rounded-2xl border bg-card p-6 text-center text-sm text-muted-foreground">No campaign brought a WhatsApp message in these dates, and Meta shows no ad spend.</p>;
  }
  return (
    <ul className="space-y-3">
      {report.campaigns.map((c) => {
        const best = c.key === report.bestKey;
        return (
          <li key={c.key} className={cn("space-y-3 rounded-2xl border bg-card p-4 shadow-xs", best && "border-emerald-400 ring-1 ring-emerald-400/50")}>
            <div className="flex flex-wrap items-center gap-2">
              <Link href={`/campaigns/${encodeURIComponent(c.key)}${query}`} className="min-w-0 flex-1 font-heading text-base hover:underline">
                {c.name}
              </Link>
              {best ? (
                <span className="inline-flex items-center gap-1 rounded-full bg-emerald-100 px-2 py-0.5 text-xs font-semibold text-emerald-800 dark:bg-emerald-500/15 dark:text-emerald-300">
                  <Trophy className="size-3.5" /> Best return
                </span>
              ) : null}
              <Button variant="outline" size="sm" className="h-9" render={<Link href={`/inbox?campaign=${encodeURIComponent(c.key)}`} />}>
                <MessagesSquare /> Its chats
              </Button>
            </div>
            <StatBoxes s={c} symbol={symbol} />
          </li>
        );
      })}
    </ul>
  );
}
