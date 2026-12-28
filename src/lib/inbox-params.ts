import { endOfDay, parseDateParam, startOfDay, toDateParam } from "@/lib/dates";

/** The inbox address (?filter=...&from=...), read the same way by the server and the browser. */

export const INBOX_FILTERS = ["waiting", "open", "done", "all"] as const;
export type InboxFilter = (typeof INBOX_FILTERS)[number];

/** Where the customer's lead stands: to follow up, coming on a day, or no date given. */
export const LEAD_FILTERS = ["followup", "coming", "nodate"] as const;
export type LeadFilter = (typeof LEAD_FILTERS)[number];

export type InboxParams = { filter?: string; q?: string; n?: string; campaign?: string; lead?: string; from?: string; to?: string; /** Older links: one day. */ date?: string };

/** Whole days in shop time, both ends included. */
export type DayRange = { from: Date; to: Date };

export type InboxQuery = { filter: InboxFilter; q: string; shown: number; campaign: string; lead: LeadFilter | null; range: DayRange | null };

type FilterBase = Pick<InboxQuery, "campaign" | "lead" | "range">;
/** A campaign, a lead stage or picked dates show all their chats, not only the waiting ones. */
const defaultFilter = (p: FilterBase): InboxFilter => (p.campaign || p.lead || p.range ? "all" : "waiting");

export function readRange(p: Pick<InboxParams, "from" | "to" | "date">): DayRange | null {
  const a = parseDateParam(p.from ?? p.date) ?? parseDateParam(p.to);
  if (!a) return null;
  const b = parseDateParam(p.to) ?? a;
  return a <= b ? { from: startOfDay(a), to: endOfDay(b) } : { from: startOfDay(b), to: endOfDay(a) };
}

export function readInboxParams(p: InboxParams): InboxQuery {
  const base = {
    campaign: p.campaign?.trim().slice(0, 100) || "",
    lead: LEAD_FILTERS.includes(p.lead as LeadFilter) ? (p.lead as LeadFilter) : null,
    range: readRange(p),
  };
  return {
    ...base,
    filter: INBOX_FILTERS.includes(p.filter as InboxFilter) ? (p.filter as InboxFilter) : defaultFilter(base),
    q: p.q?.trim() ?? "",
    shown: Math.min(20, Math.max(1, Math.floor(Number(p.n)) || 1)),
  };
}

/** "from=...&to=..." */
export function rangeQuery(range: DayRange | null): string {
  return range ? `from=${toDateParam(range.from)}&to=${toDateParam(range.to)}` : "";
}

/** The shortest address for these choices: "?filter=open&q=..." or "". */
export function inboxQueryString(q: InboxQuery): string {
  const s = new URLSearchParams(rangeQuery(q.range));
  if (q.filter !== defaultFilter(q)) s.set("filter", q.filter);
  if (q.lead) s.set("lead", q.lead);
  if (q.campaign) s.set("campaign", q.campaign);
  if (q.q) s.set("q", q.q);
  if (q.shown > 1) s.set("n", String(q.shown));
  const str = s.toString();
  return str ? `?${str}` : "";
}

/** Two taps on the calendar, in either order; `first` is null on the first tap (that one day). */
export function pickedRange(first: string | null, day: string): DayRange | null {
  return readRange({ from: first ?? day, to: day });
}
