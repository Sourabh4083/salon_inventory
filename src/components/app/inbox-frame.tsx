import Link from "next/link";
import { Suspense } from "react";
import { Megaphone, MessageCircle } from "lucide-react";
import type { SessionUser } from "@/lib/auth/session";
import { INBOX_FILTERS, inboxCounts, listChats, type InboxFilter } from "@/lib/services/inbox";
import { campaignOptions } from "@/lib/services/campaigns";
import { AlertsButton, CampaignFilter, ChatList, DateFilter, InboxAutoRefresh } from "@/components/app/inbox";
import { Button } from "@/components/ui/button";
import { can } from "@/lib/permissions";
import { OrderSearch } from "@/components/app/order-search";
import { parseDateParam, toDateParam } from "@/lib/dates";
import { formatDate } from "@/lib/format";
import { cn } from "@/lib/utils";

const FILTER_LABEL: Record<InboxFilter, string> = { waiting: "Waiting", open: "Open", done: "Done", all: "All" };
const EMPTY: Record<InboxFilter, string> = {
  waiting: "Nobody is waiting for a reply.",
  open: "No open chats. New WhatsApp messages appear here.",
  done: "No chats marked done.",
  all: "No WhatsApp chats yet.",
};
const PAGE = 30;

export type InboxParams = { filter?: string; q?: string; n?: string; campaign?: string; date?: string };

const defaultFilter = (campaign: string | undefined, day: Date | null): InboxFilter => (campaign || day ? "all" : "waiting");

export function readInboxParams(p: InboxParams) {
  const day = parseDateParam(p.date);
  // A campaign or a day shows all its chats, not only the waiting ones.
  const fallback = defaultFilter(p.campaign?.trim(), day);
  const filter: InboxFilter = INBOX_FILTERS.includes(p.filter as InboxFilter) ? (p.filter as InboxFilter) : fallback;
  const shown = Math.min(20, Math.max(1, Math.floor(Number(p.n)) || 1));
  return { filter, q: p.q?.trim() ?? "", shown, campaign: p.campaign?.trim().slice(0, 100) || "", day };
}

function queryString(filter: InboxFilter, q: string, shown: number, campaign: string, day: Date | null) {
  const s = new URLSearchParams();
  if (filter !== defaultFilter(campaign, day)) s.set("filter", filter);
  if (campaign) s.set("campaign", campaign);
  if (day) s.set("date", toDateParam(day));
  if (q) s.set("q", q);
  if (shown > 1) s.set("n", String(shown));
  const str = s.toString();
  return str ? `?${str}` : "";
}

/**
 * The inbox screen: chat list on the left, the open chat on the right. On a phone only one shows
 * at a time: the list on /inbox, the chat on /inbox/<id>.
 */
export async function InboxFrame({ user, params, activeId, children }: { user: SessionUser; params: InboxParams; activeId?: string; children: React.ReactNode }) {
  const { filter, q, shown, campaign, day } = readInboxParams(params);
  const [counts, chats, campaigns] = await Promise.all([inboxCounts(user, new Date(), day), listChats({ filter, search: q, campaign, day, pageSize: PAGE * shown }, user), campaignOptions()]);
  const base = activeId ? `/inbox/${activeId}` : "/inbox";
  return (
    <div className="-mx-4 -my-5 flex h-[calc(100dvh-3.5rem)] overflow-hidden border-y bg-background sm:-mx-6 md:mx-0 md:my-0 md:h-[calc(100dvh-2.5rem)] md:rounded-2xl md:border lg:h-[calc(100dvh-4rem)]">
      <InboxAutoRefresh />
      <section aria-label="Chats" className={cn("flex min-h-0 w-full flex-col border-r md:w-80 md:shrink-0 lg:w-96", activeId && "hidden md:flex")}>
        <div className="space-y-2.5 border-b p-3">
          <div className="flex items-center gap-2">
            <h1 className="flex items-center gap-2 font-heading text-lg">
              <MessageCircle className="size-5 text-emerald-600" /> WhatsApp
            </h1>
            {can(user.role, "settings.manage") ? (
              <Button variant="outline" size="sm" className="ml-auto h-8" render={<Link href="/settings/whatsapp/bulk" />}>
                <Megaphone /> Bulk
              </Button>
            ) : null}
            <AlertsButton className={can(user.role, "settings.manage") ? undefined : "ml-auto"} />
          </div>
          <Suspense>
            <OrderSearch placeholder="Search name, number or message..." />
          </Suspense>
          <DateFilter value={day ? toDateParam(day) : ""} today={toDateParam(new Date())} />
          <nav aria-label="Chat filters" className="grid grid-cols-4 gap-1 rounded-xl bg-muted p-1">
            {INBOX_FILTERS.map((f) => (
              <Link
                key={f}
                href={`${base}${queryString(f, q, 1, campaign, day)}`}
                aria-current={f === filter ? "page" : undefined}
                className={cn(
                  "flex min-h-9 flex-col items-center justify-center rounded-lg px-1 text-xs font-medium transition-colors",
                  f === filter ? "bg-background text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground",
                )}
              >
                {FILTER_LABEL[f]}
                <span className="text-[10px] tabular-nums opacity-70">
                  {counts[f]}
                  {f === "waiting" && counts.late ? <span className="ml-1 font-semibold text-destructive opacity-100">· {counts.late} late</span> : null}
                </span>
              </Link>
            ))}
          </nav>
          {campaigns.length ? <CampaignFilter options={campaigns} value={campaign} /> : null}
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto">
          {chats.items.length ? (
            <ChatList chats={chats.items} activeId={activeId} query={queryString(filter, q, shown, campaign, day)} />
          ) : (
            <p className="px-4 py-10 text-center text-sm text-muted-foreground">{q ? "No chat matches this search." : day ? `No ${filter === "all" ? "" : `${FILTER_LABEL[filter].toLowerCase()} `}chats with messages on ${formatDate(day)}.` : EMPTY[filter]}</p>
          )}
          {chats.total > chats.items.length ? (
            <Link href={`${base}${queryString(filter, q, shown + 1, campaign, day)}`} scroll={false} className="block py-3 text-center text-sm font-medium text-primary hover:underline">
              Show more ({chats.total - chats.items.length})
            </Link>
          ) : null}
        </div>
      </section>
      <div className={cn("min-h-0 min-w-0 flex-1", !activeId && "hidden md:block")}>{children}</div>
    </div>
  );
}
