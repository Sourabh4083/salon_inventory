"use client";

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { usePathname, useSearchParams } from "next/navigation";
import { ArrowLeft, LoaderCircle, Megaphone, MessageCircle, Phone, Receipt, RotateCcw, Search, UserRound, X } from "lucide-react";
import type { ChatMessageDTO } from "@/lib/services/inbox";
import type { InboxChatData, InboxListData } from "@/lib/services/inbox-screen";
import { INBOX_FILTERS, inboxQueryString, LEAD_FILTERS, rangeQuery, readInboxParams, type InboxFilter, type InboxQuery, type LeadFilter } from "@/lib/inbox-params";
import { sendReplyAction } from "@/app/actions/inbox";
import { AlertsButton, CampaignFilter, ChatList, ChatView } from "@/components/app/inbox";
import { DateRangeCalendar, rangeLabel } from "@/components/app/date-range-calendar";
import { SourceChip } from "@/components/app/customers";
import { refreshAlerts } from "@/components/app/unread-badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { toDateParam } from "@/lib/dates";
import { formatDate, formatMoney } from "@/lib/format";
import { telLink } from "@/lib/phone";
import { cn } from "@/lib/utils";

const FILTER_LABEL: Record<InboxFilter, string> = { waiting: "Waiting", open: "Open", done: "Done", all: "All" };
const LEAD_LABEL: Record<LeadFilter, string> = { followup: "Follow up", coming: "Coming", nodate: "No date" };
const EMPTY: Record<InboxFilter, string> = {
  waiting: "Nobody is waiting for a reply.",
  open: "No open chats. New WhatsApp messages appear here.",
  done: "No chats marked done.",
  all: "No WhatsApp chats yet.",
};

const POLL_MS = 8000;
/** Opened chats kept in memory, so going back to one shows it at once. */
const KEEP_CHATS = 30;

/** `range`: the dates it was loaded for ("from=...&to=..." or ""). */
type LoadedChat = InboxChatData & { range: string };

/** A reply shown before the server has answered. `before`: messages with the same words that were already there. */
type LocalMessage = ChatMessageDTO & { before: string[] };

const sameWords = (messages: ChatMessageDTO[], text: string | null) => messages.filter((m) => m.direction === "OUT" && m.text === text).map((m) => m.id);

export type InboxAppProps = {
  /** The list as the server read it for the first page load. */
  list: InboxListData;
  /** The chat in the address, if any. */
  chat: LoadedChat | null;
  quickReplies: string[];
  canSend: boolean;
  /** "Open chat" was tapped for a number that never wrote. */
  noChat: boolean;
  currencySymbol: string;
  can: { bill: boolean; track: boolean; bulk: boolean };
};

const chatIdIn = (url: string) => /^\/inbox\/([^/?#]+)/.exec(url)?.[1] ?? null;
const queryIn = (url: string) => readInboxParams(Object.fromEntries(new URLSearchParams(url.split("?")[1] ?? "")));

/** Reads one of the inbox routes. Null = the chat does not exist. */
async function read<T>(url: string): Promise<T | null> {
  const res = await fetch(url, { cache: "no-store" });
  // Signed out meanwhile: a full load goes to the login page.
  if (res.redirected || res.status === 401 || res.status === 403) {
    window.location.reload();
    throw new Error("Signed out");
  }
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return (await res.json()) as T;
}

/**
 * The WhatsApp screen: chat list on the left, the open chat on the right; on a phone one at a time.
 * It stays on screen while chats are switched. Only the address changes, and small requests bring
 * the chat and keep everything fresh every few seconds.
 */
export function InboxApp(props: InboxAppProps) {
  const pathname = usePathname();
  const params = useSearchParams();
  const routerUrl = `${pathname}${params.size ? `?${params}` : ""}`;

  // Our own copy of the address, so a tap shows at once instead of after the router's update.
  const [url, setUrl] = useState(routerUrl);
  useEffect(() => {
    const sync = () => setUrl(window.location.pathname + window.location.search);
    sync();
    window.addEventListener("popstate", sync);
    return () => window.removeEventListener("popstate", sync);
  }, [routerUrl]);

  const activeId = chatIdIn(url);
  const query = useMemo(() => queryIn(url), [url]);
  const listQs = inboxQueryString(query);
  const range = rangeQuery(query.range);

  const [list, setList] = useState({ qs: listQs, data: props.list });
  const [chats, setChats] = useState<Record<string, LoadedChat>>(() => (props.chat ? { [props.chat.chat.id]: props.chat } : {}));
  const [problem, setProblem] = useState<{ id: string; kind: "missing" | "offline" } | null>(null);
  /** Replies on their way, or that failed before the server could note them. */
  const [outbox, setOutbox] = useState<Record<string, LocalMessage[]>>({});
  const [drafts] = useState(() => new Map<string, string>());

  /* ---------- Loading ---------- */

  // Answers can arrive out of order: an older one never replaces a newer one.
  const asked = useRef(0);
  const listShown = useRef(0);
  const chatShown = useRef(new Map<string, number>());
  const wantedList = useRef(listQs);
  const localId = useRef(0);
  const chatsNow = useRef(chats);
  useLayoutEffect(() => {
    wantedList.current = listQs;
    chatsNow.current = chats;
  }, [listQs, chats]);

  const loadList = useCallback(async (qs: string) => {
    const n = ++asked.current;
    try {
      const data = await read<InboxListData>(`/api/inbox/list${qs}`);
      if (!data || n < listShown.current || qs !== wantedList.current) return;
      listShown.current = n;
      setList({ qs, data });
    } catch {
      // Offline: keep what is shown; the next check tries again.
    }
  }, []);

  const loadChat = useCallback(async (id: string, chatRange: string) => {
    const n = ++asked.current;
    try {
      const data = await read<InboxChatData>(`/api/inbox/chat/${id}${chatRange ? `?${chatRange}` : ""}`);
      if (n < (chatShown.current.get(id) ?? 0)) return;
      chatShown.current.set(id, n);
      setProblem(data ? null : { id, kind: "missing" });
      if (!data) return;
      setChats((prev) => {
        const rest = { ...prev };
        delete rest[id];
        // Newest last; the oldest opened chats are let go.
        return Object.fromEntries([...Object.entries(rest).slice(-(KEEP_CHATS - 1)), [id, { ...data, range: chatRange }]]);
      });
      // It is on screen, so it is read.
      if (data.chat.unread && document.visibilityState === "visible" && chatIdIn(window.location.pathname) === id) {
        await fetch(`/api/inbox/chat/${id}/read`, { method: "POST" });
        void refreshAlerts();
      }
    } catch {
      setProblem({ id, kind: "offline" });
    }
  }, []);

  const reload = useCallback(async () => {
    await Promise.all([loadList(listQs), activeId ? loadChat(activeId, range) : null]);
  }, [loadList, loadChat, listQs, activeId, range]);

  // On opening a chat or changing the filters, then every few seconds while the page is in view.
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- state is set when the answer arrives
    void loadList(listQs);
  }, [loadList, listQs]);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- state is set when the answer arrives
    if (activeId) void loadChat(activeId, range);
  }, [loadChat, activeId, range]);
  useEffect(() => {
    const tick = () => {
      if (document.visibilityState === "visible") void reload();
    };
    const timer = setInterval(tick, POLL_MS);
    document.addEventListener("visibilitychange", tick);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", tick);
    };
  }, [reload]);

  /* ---------- Moving around: only the address changes, no page load ---------- */

  const openedFromList = useRef(false);
  const go = useCallback((next: string, how: "push" | "replace") => {
    if (how === "push") window.history.pushState(null, "", next);
    else window.history.replaceState(null, "", next);
    setUrl(next);
  }, []);

  const openChat = useCallback(
    (id: string) => {
      if (id === activeId) return;
      openedFromList.current = !activeId;
      go(`/inbox/${id}${listQs}`, "push");
    },
    [activeId, go, listQs],
  );
  const closeChat = useCallback(() => {
    // Back to the list we came from, so the phone's Back button does not return to this chat.
    if (openedFromList.current) {
      openedFromList.current = false;
      window.history.back();
    } else go(`/inbox${listQs}`, "push");
  }, [go, listQs]);
  const change = (patch: Partial<InboxQuery>) => {
    const next = { ...query, shown: 1, ...patch };
    // A new campaign, stage or date starts on All; clearing the last one goes back to Waiting.
    if (!("filter" in patch) && !("q" in patch) && !("shown" in patch)) next.filter = next.campaign || next.lead || next.range ? "all" : "waiting";
    if (activeId) openedFromList.current = false;
    go(`${activeId ? `/inbox/${activeId}` : "/inbox"}${inboxQueryString(next)}`, "replace");
  };

  // The list keeps its place while a phone shows the chat instead of it.
  const listBox = useRef<HTMLDivElement>(null);
  const listTop = useRef(0);
  useLayoutEffect(() => {
    if (!activeId && listBox.current) listBox.current.scrollTop = listTop.current;
  }, [activeId]);

  /* ---------- Replying ---------- */

  const send = useCallback(
    async (id: string, text: string): Promise<string | null> => {
      const temp: LocalMessage = {
        id: `local-${++localId.current}`,
        direction: "OUT",
        origin: "APP",
        type: "text",
        text,
        hasMedia: false,
        mediaMime: null,
        templateName: null,
        status: "PENDING",
        error: null,
        fromHistory: false,
        sentByName: null,
        at: new Date().toISOString(),
        before: sameWords(chatsNow.current[id]?.chat.messages ?? [], text),
      };
      // Earlier failures are cleared by the next try.
      setOutbox((o) => ({ ...o, [id]: [...(o[id] ?? []).filter((m) => m.status !== "FAILED"), temp] }));
      const drop = () => setOutbox((o) => ({ ...o, [id]: (o[id] ?? []).filter((m) => m.id !== temp.id) }));
      let error: string;
      try {
        const res = await sendReplyAction(id, text);
        if (res.ok) {
          drop();
          setChats((prev) => {
            const have = prev[id];
            if (!have || have.chat.messages.some((m) => m.id === res.data.id)) return prev;
            return { ...prev, [id]: { ...have, chat: { ...have.chat, awaitingSince: null, replyDueAt: null, messages: [...have.chat.messages, res.data] } } };
          });
          void loadList(wantedList.current);
          void loadChat(id, range);
          return null;
        }
        error = res.error;
      } catch {
        error = "No answer from the app. Check the internet, and look in the chat before sending again.";
      }
      setOutbox((o) => ({ ...o, [id]: (o[id] ?? []).map((m) => (m.id === temp.id ? { ...m, status: "FAILED" as const, error } : m)) }));
      void loadChat(id, range);
      return error;
    },
    [loadChat, loadList, range],
  );

  /* ---------- Screen ---------- */

  const { items, total, counts, leads, campaigns } = list.data;
  const switching = list.qs !== listQs;
  const loaded = activeId ? chats[activeId] : undefined;
  const row = activeId ? items.find((c) => c.id === activeId) : undefined;
  const shownProblem = problem && problem.id === activeId ? problem.kind : null;
  const today = toDateParam(new Date());

  const messages = useMemo(() => {
    if (!loaded) return [];
    // The server saves a reply before Meta answers: once its copy is here, ours is not shown.
    const waiting = (outbox[loaded.chat.id] ?? []).filter((m) => sameWords(loaded.chat.messages, m.text).every((id) => m.before.includes(id)));
    return waiting.length ? [...loaded.chat.messages, ...waiting] : loaded.chat.messages;
  }, [loaded, outbox]);

  const emptyText = query.q
    ? "No chat matches this search."
    : query.lead
      ? `No ${LEAD_LABEL[query.lead].toLowerCase()} chats here.`
      : query.range
        ? `No ${query.filter === "all" ? "" : `${FILTER_LABEL[query.filter].toLowerCase()} `}chats with messages in ${rangeLabel(query.range, today)}.`
        : EMPTY[query.filter];

  return (
    <div className="-mx-4 -my-5 flex h-[calc(100dvh-3.5rem)] overflow-hidden border-y bg-background sm:-mx-6 md:mx-0 md:my-0 md:h-[calc(100dvh-2.5rem)] md:rounded-2xl md:border lg:h-[calc(100dvh-4rem)]">
      <section aria-label="Chats" className={cn("flex min-h-0 w-full flex-col border-r md:w-80 md:shrink-0 lg:w-96", activeId && "hidden md:flex")}>
        <div className="space-y-2 border-b p-3">
          <div className="flex items-center gap-2">
            <h1 className="flex items-center gap-2 font-heading text-lg">
              <MessageCircle className="size-5 text-emerald-600" /> WhatsApp
            </h1>
            {props.can.bulk ? (
              <Button variant="outline" size="sm" className="ml-auto h-8" render={<Link href="/settings/whatsapp/bulk" />}>
                <Megaphone /> Bulk
              </Button>
            ) : null}
            <AlertsButton className={props.can.bulk ? undefined : "ml-auto"} />
          </div>
          <ListSearch value={query.q} busy={switching} onSearch={(q) => change({ q })} />
          <DateRangeCalendar value={query.range} today={today} onChange={(r) => change({ range: r })} />
          <div role="group" aria-label="Chat filters" className="grid grid-cols-4 gap-1 rounded-xl bg-muted p-1">
            {INBOX_FILTERS.map((f) => (
              <button
                key={f}
                type="button"
                onClick={() => change({ filter: f })}
                aria-pressed={f === query.filter}
                className={cn(
                  "flex min-h-9 flex-col items-center justify-center rounded-lg px-1 text-xs font-medium transition-colors",
                  f === query.filter ? "bg-background text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground",
                )}
              >
                {FILTER_LABEL[f]}
                <span className="text-[10px] tabular-nums opacity-70">
                  {counts[f]}
                  {f === "waiting" && counts.late ? <span className="ml-1 font-semibold text-destructive opacity-100">· {counts.late} late</span> : null}
                </span>
              </button>
            ))}
          </div>
          <div role="group" aria-label="What the customer said" className="flex gap-1.5">
            {LEAD_FILTERS.map((f) => (
              <button
                key={f}
                type="button"
                onClick={() => change({ lead: query.lead === f ? null : f })}
                aria-pressed={query.lead === f}
                className={cn(
                  "flex h-8 min-w-0 flex-1 items-center justify-center gap-1 rounded-full border px-2 text-xs font-medium whitespace-nowrap transition-colors",
                  query.lead === f ? "border-primary bg-primary/10 text-primary" : "text-muted-foreground hover:bg-accent",
                )}
              >
                {LEAD_LABEL[f]} <span className="tabular-nums opacity-70">{leads[f]}</span>
              </button>
            ))}
          </div>
          {campaigns.length ? <CampaignFilter options={campaigns} value={query.campaign} onChange={(campaign) => change({ campaign })} /> : null}
        </div>
        <div
          ref={listBox}
          onScroll={(e) => {
            // Hiding the list on a phone also fires this, with 0.
            if (e.currentTarget.clientHeight) listTop.current = e.currentTarget.scrollTop;
          }}
          aria-busy={switching}
          className={cn("min-h-0 flex-1 overflow-y-auto transition-opacity", switching && "opacity-60")}
        >
          {items.length ? <ChatList chats={items} activeId={activeId} query={listQs} onOpen={openChat} /> : <p className="px-4 py-10 text-center text-sm text-muted-foreground">{emptyText}</p>}
          {total > items.length && query.shown < 20 ? (
            <button type="button" onClick={() => change({ shown: query.shown + 1 })} className="block w-full py-3 text-center text-sm font-medium text-primary hover:underline">
              Show more ({total - items.length})
            </button>
          ) : null}
        </div>
      </section>

      <div className={cn("min-h-0 min-w-0 flex-1", !activeId && "hidden md:block")}>
        {!activeId ? (
          <div className="flex h-full flex-col items-center justify-center gap-2 bg-muted/40 p-6 text-center text-muted-foreground">
            <MessageCircle className="size-10 text-emerald-600/60" />
            <p className="text-sm">{props.noChat && params.has("nochat") ? "This number has no WhatsApp chat yet." : "Pick a chat to read and reply."}</p>
          </div>
        ) : loaded && shownProblem !== "missing" ? (
          <div className="flex h-full min-h-0">
            <div className="min-w-0 flex-1">
              <ChatView
                chat={loaded.chat}
                messages={messages}
                messagesStopped={loaded.messagesStopped}
                range={loaded.range}
                employees={loaded.employees}
                quickReplies={props.quickReplies}
                canSend={props.canSend}
                links={{ bill: props.can.bill ? billHref(loaded) : null, customer: loaded.customer ? `/customers/${loaded.chat.phoneKey}` : null }}
                canTrack={props.can.track}
                drafts={drafts}
                onSend={send}
                onChanged={reload}
                onBack={closeChat}
              />
            </div>
            {loaded.customer ? <CustomerPanel data={loaded} canBill={props.can.bill} currencySymbol={props.currencySymbol} /> : null}
          </div>
        ) : (
          <div className="flex h-full min-h-0 flex-col">
            <div className="flex items-center gap-2 border-b px-3 py-2.5 sm:px-4">
              <Button variant="ghost" size="icon-lg" className="size-10 md:hidden" aria-label="Back to chats" onClick={closeChat}>
                <ArrowLeft className="size-5" />
              </Button>
              <div className="min-w-0">
                <p className="truncate font-semibold">{row ? (row.name ?? row.phone) : "WhatsApp chat"}</p>
                {row?.name ? <p className="text-xs text-muted-foreground tabular-nums">{row.phone}</p> : null}
              </div>
            </div>
            <div className="flex flex-1 flex-col items-center justify-center gap-3 bg-muted/40 p-6 text-center text-sm text-muted-foreground">
              {shownProblem === "missing" ? (
                <p>This chat no longer exists.</p>
              ) : shownProblem === "offline" ? (
                <>
                  <p>Could not load this chat. Check the internet.</p>
                  <Button variant="outline" className="h-10" onClick={() => void reload()}>
                    <RotateCcw /> Try again
                  </Button>
                </>
              ) : (
                <LoaderCircle className="size-6 animate-spin" aria-label="Loading messages" />
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

function billHref({ chat }: InboxChatData) {
  return `/billing/new?phone=${encodeURIComponent(chat.phone)}${chat.name ? `&name=${encodeURIComponent(chat.name)}` : ""}`;
}

/** Search box above the chats; searches a moment after typing stops. */
function ListSearch({ value, busy, onSearch }: { value: string; busy: boolean; onSearch: (q: string) => void }) {
  const [text, setText] = useState(value);
  const [seen, setSeen] = useState(value);
  const [sent, setSent] = useState(value);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // The address changed by itself (Back button): follow it, but never undo what is being typed.
  if (value !== seen) {
    setSeen(value);
    if (value !== sent) {
      setSent(value);
      setText(value);
    }
  }
  // The search that runs later must use the filters of that moment.
  const latest = useRef(onSearch);
  useEffect(() => {
    latest.current = onSearch;
  });
  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );
  const type = (v: string) => {
    setText(v);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      setSent(v.trim());
      latest.current(v.trim());
    }, 250);
  };
  return (
    <div className="relative">
      <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" />
      <Input value={text} onChange={(e) => type(e.target.value)} placeholder="Search name, number or message..." aria-label="Search chats" className="h-10 pr-9 pl-9" autoComplete="off" />
      {busy && text ? (
        <LoaderCircle className="absolute top-1/2 right-3 size-4 -translate-y-1/2 animate-spin text-muted-foreground" />
      ) : text ? (
        <button type="button" onClick={() => type("")} className="absolute top-1/2 right-2 flex size-7 -translate-y-1/2 items-center justify-center rounded-md text-muted-foreground hover:bg-muted" aria-label="Clear search">
          <X className="size-4" />
        </button>
      ) : null}
    </div>
  );
}

/** What the shop knows about this customer; shown beside the chat on wide screens once they have a bill. */
function CustomerPanel({ data, canBill, currencySymbol }: { data: InboxChatData; canBill: boolean; currencySymbol: string }) {
  const c = data.customer!;
  const box = "rounded-xl bg-muted/60 p-2.5";
  return (
    <aside aria-label="Customer" className="hidden w-72 shrink-0 space-y-4 overflow-y-auto border-l p-4 xl:block">
      <div className="space-y-1.5">
        <p className="font-heading text-lg leading-tight">{c.name ?? "No name yet"}</p>
        <a href={telLink(c.phone)} className="flex items-center gap-1.5 text-sm text-primary tabular-nums hover:underline">
          <Phone className="size-3.5" /> {c.phone}
        </a>
        <SourceChip source={c.source} adHeadline={c.adHeadline} />
      </div>
      <dl className="grid grid-cols-2 gap-2 text-sm">
        <div className={box}>
          <dt className="text-xs text-muted-foreground">Visits</dt>
          <dd className="font-semibold tabular-nums">{c.visits}</dd>
        </div>
        {c.spent !== null ? (
          <div className={box}>
            <dt className="text-xs text-muted-foreground">Spent</dt>
            <dd className="font-semibold tabular-nums">{formatMoney(c.spent, currencySymbol)}</dd>
          </div>
        ) : null}
        <div className={box}>
          <dt className="text-xs text-muted-foreground">Owes</dt>
          <dd className={cn("font-semibold tabular-nums", Number(c.owes) > 0 && "text-destructive")}>{formatMoney(c.owes, currencySymbol)}</dd>
        </div>
        <div className={box}>
          <dt className="text-xs text-muted-foreground">Last visit</dt>
          <dd className="font-semibold">{c.lastVisit ? formatDate(c.lastVisit) : "Never"}</dd>
        </div>
      </dl>
      {c.tags.length ? (
        <div className="flex flex-wrap gap-1">
          {c.tags.map((t) => (
            <span key={t} className="rounded-full border px-2 py-0.5 text-[11px] font-medium text-muted-foreground">
              {t}
            </span>
          ))}
        </div>
      ) : null}
      {c.notes ? <p className="rounded-xl border p-2.5 text-sm whitespace-pre-wrap text-muted-foreground">{c.notes}</p> : null}
      <div className="space-y-2">
        {canBill ? (
          <Button className="h-11 w-full" render={<Link href={billHref(data)} />}>
            <Receipt /> New bill
          </Button>
        ) : null}
        <Button variant="outline" className="h-11 w-full" render={<Link href={`/customers/${c.phoneKey}`} />}>
          <UserRound /> Customer page
        </Button>
      </div>
    </aside>
  );
}
