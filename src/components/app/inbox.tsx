"use client";

import { Fragment, useEffect, useLayoutEffect, useMemo, useOptimistic, useRef, useState, useTransition } from "react";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { toast } from "sonner";
import {
  AlertCircle,
  ArrowLeft,
  Check,
  CheckCheck,
  Bell,
  CalendarDays,
  BellOff,
  Clock3,
  Megaphone,
  MessageCircleOff,
  EllipsisVertical,
  FileText,
  ImagePlus,
  LoaderCircle,
  MessageSquareText,
  Receipt,
  RotateCcw,
  Send,
  Smartphone,
  UserRound,
  UsersRound,
  X,
  Zap,
} from "lucide-react";
import type { ChatDTO, ChatMessageDTO, ChatRowDTO } from "@/lib/services/inbox";
import type { CampaignOption } from "@/lib/services/campaigns";
import { LeadStageBar, StageChip } from "@/components/app/lead-stage";
import { beep, setAlertsEnabled, useAlertsOn } from "@/components/app/unread-badge";
import type { TemplateInfo } from "@/lib/whatsapp-api";
import { clearWaitingAction, loadTemplatesAction, sendPhotoAction, sendReplyAction, sendTemplateAction, setChatEmployeesAction, setChatStatusAction } from "@/app/actions/inbox";
import { setOffersAction } from "@/app/actions/broadcasts";
import { toDateParam } from "@/lib/dates";
import { formatDate, formatRelative } from "@/lib/format";
import { shrinkPhoto } from "@/lib/shrink-photo";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { SourceChip } from "@/components/app/customers";

/* ---------- Keeping the page fresh ---------- */

/** New messages arrive through the webhook; re-read the page every few seconds while it is in view. */
export function InboxAutoRefresh({ seconds = 8 }: { seconds?: number }) {
  const router = useRouter();
  useEffect(() => {
    const tick = () => {
      if (document.visibilityState === "visible") router.refresh();
    };
    const timer = setInterval(tick, seconds * 1000);
    document.addEventListener("visibilitychange", tick);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", tick);
    };
  }, [router, seconds]);
  return null;
}

/* ---------- Waiting, alerts, campaign filter ---------- */

/** Re-renders every 30 seconds, for "waiting 12 min" timers. */
function useNow(ms = 30_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}

function waitText(minutes: number) {
  if (minutes < 60) return `${Math.max(1, minutes)} min`;
  const h = Math.floor(minutes / 60);
  return h < 24 ? `${h} h ${minutes % 60} min` : `${Math.floor(h / 24)} d ${h % 24} h`;
}

export function WaitChip({ since, dueAt, className }: { since: string; dueAt: string | null; className?: string }) {
  const now = useNow();
  const late = !!dueAt && new Date(dueAt).getTime() <= now;
  const minutes = Math.round((now - new Date(since).getTime()) / 60_000);
  return (
    <span className={cn("inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 text-[10px] font-semibold", late ? "bg-destructive text-white" : "bg-amber-100 text-amber-800 dark:bg-amber-500/15 dark:text-amber-300", className)}>
      <Clock3 className="size-3" /> {late ? "Late · " : "Waiting "}
      {waitText(minutes)}
    </span>
  );
}

/** Turns browser notifications + beep on or off for this browser. */
export function AlertsButton({ className }: { className?: string }) {
  const on = useAlertsOn();
  const toggle = async () => {
    if (!("Notification" in window)) return void toast.error("This browser can't show notifications.");
    if (on) {
      setAlertsEnabled(false);
      return void toast("Alerts off for this browser.");
    }
    const permission = Notification.permission === "granted" ? "granted" : await Notification.requestPermission();
    if (permission !== "granted") return void toast.error("Notifications are blocked. Allow them for this site in the browser settings.");
    setAlertsEnabled(true);
    beep();
    toast.success("Alerts on: you'll get a beep and a notification for new and late chats while the app is open.");
  };
  return (
    <Button variant={on ? "outline" : "default"} size="sm" className={cn("h-8", className)} onClick={toggle} aria-pressed={on}>
      {on ? <Bell /> : <BellOff />} {on ? "Alerts on" : "Turn on alerts"}
    </Button>
  );
}

/** Shows only one campaign's (or one ad's) chats. */
export function CampaignFilter({ options, value }: { options: CampaignOption[]; value: string }) {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const change = (v: string) => {
    const next = new URLSearchParams(params.toString());
    if (v) next.set("campaign", v);
    else next.delete("campaign");
    next.delete("n");
    const qs = next.toString();
    router.replace(qs ? `${pathname}?${qs}` : pathname, { scroll: false });
  };
  return (
    <label className="flex items-center gap-2 text-xs text-muted-foreground">
      <Megaphone className="size-4 shrink-0" />
      <span className="sr-only">Campaign</span>
      <select value={value} onChange={(e) => change(e.target.value)} className="h-9 min-w-0 flex-1 rounded-lg border bg-background px-2 text-sm text-foreground">
        <option value="">All chats</option>
        {options.map((c) =>
          c.key.startsWith("ad:") || c.ads.length < 2 ? (
            <option key={c.key} value={c.key}>
              {c.name}
            </option>
          ) : (
            <optgroup key={c.key} label={c.name}>
              <option value={c.key}>All of {c.name}</option>
              {c.ads.map((a) => (
                <option key={a.adId} value={`ad:${a.adId}`}>
                  Ad: {a.name}
                </option>
              ))}
            </optgroup>
          ),
        )}
      </select>
    </label>
  );
}

/** Shows only chats with a message on one day; the tabs then count that day's chats. */
export function DateFilter({ value, today }: { value: string; today: string }) {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const change = (v: string) => {
    const next = new URLSearchParams(params.toString());
    if (v) next.set("date", v);
    else next.delete("date");
    // A new day starts on All, and clearing it goes back to the usual list.
    next.delete("filter");
    next.delete("n");
    const qs = next.toString();
    router.replace(qs ? `${pathname}?${qs}` : pathname, { scroll: false });
  };
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // A short pause, so typing "12" does not jump to day 1 on the way. A year still being typed is ignored.
  const onType = (v: string) => {
    if (timer.current) clearTimeout(timer.current);
    if (v === value || (v && (v < "2000-01-01" || v > today))) return;
    timer.current = setTimeout(() => change(v), 600);
  };
  return (
    <div className="flex items-center gap-2">
      <CalendarDays className="size-4 shrink-0 text-muted-foreground" />
      {/* Keyed by the day so clearing also empties a half-typed date. */}
      <Input key={value} type="date" defaultValue={value} max={today} onChange={(e) => onType(e.target.value)} className="h-9 min-w-0 flex-1" aria-label="Show chats from this date" />
      {value ? (
        <Button variant="ghost" size="sm" className="h-9" onClick={() => change("")}>
          <X /> All dates
        </Button>
      ) : null}
    </div>
  );
}

/* ---------- Chat list ---------- */

const timeOf = (iso: string) => new Date(iso).toLocaleTimeString("en-IN", { hour: "numeric", minute: "2-digit", timeZone: "Asia/Kolkata" });

export function ChatList({ chats, activeId, query }: { chats: ChatRowDTO[]; activeId?: string; query: string }) {
  if (!chats.length) return null;
  return (
    <ul className="divide-y">
      {chats.map((c) => {
        const active = c.id === activeId;
        return (
          <li key={c.id}>
            <Link
              href={`/inbox/${c.id}${query}`}
              aria-current={active ? "page" : undefined}
              className={cn("flex gap-3 px-3 py-3 transition-colors", active ? "bg-primary/10" : "hover:bg-muted/60")}
            >
              <span className="flex size-10 shrink-0 items-center justify-center rounded-full bg-emerald-100 text-sm font-semibold text-emerald-800 dark:bg-emerald-500/15 dark:text-emerald-300">
                {c.name ? c.name.charAt(0).toUpperCase() : <UserRound className="size-4" />}
              </span>
              <span className="min-w-0 flex-1">
                <span className="flex items-baseline gap-2">
                  <span className={cn("truncate text-sm", c.unread ? "font-semibold" : "font-medium")}>{c.name ?? c.phone}</span>
                  <span className={cn("ml-auto shrink-0 text-xs tabular-nums", c.unread ? "font-semibold text-emerald-700 dark:text-emerald-400" : "text-muted-foreground")}>
                    {formatRelative(c.lastMessageAt)}
                  </span>
                </span>
                <span className="mt-0.5 flex items-center gap-2">
                  <span className={cn("truncate text-[13px]", c.unread ? "text-foreground" : "text-muted-foreground")}>{c.preview ?? ""}</span>
                  {c.unread ? (
                    <span className="ml-auto inline-flex min-w-5 shrink-0 items-center justify-center rounded-full bg-emerald-600 px-1.5 text-[11px] font-semibold text-white tabular-nums">{c.unread}</span>
                  ) : null}
                </span>
                {c.employeeNames.length || c.status === "DONE" || c.awaitingSince || c.lead || c.campaign ? (
                  <span className="mt-1 flex flex-wrap gap-1">
                    {c.awaitingSince ? <WaitChip since={c.awaitingSince} dueAt={c.replyDueAt} /> : null}
                    {c.lead ? <StageChip lead={c.lead} /> : null}
                    {c.campaign ? (
                      <span className="inline-flex max-w-40 items-center gap-0.5 truncate rounded-full bg-fuchsia-50 px-1.5 py-0.5 text-[10px] font-medium text-fuchsia-800 dark:bg-fuchsia-500/10 dark:text-fuchsia-300">
                        <Megaphone className="size-3 shrink-0" /> <span className="truncate">{c.campaign}</span>
                      </span>
                    ) : null}
                    {c.status === "DONE" ? <span className="rounded-full bg-muted px-1.5 py-0.5 text-[10px] font-semibold text-muted-foreground uppercase">Done</span> : null}
                    {c.employeeNames.map((n) => (
                      <span key={n} className="rounded-full border px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                        {n}
                      </span>
                    ))}
                  </span>
                ) : null}
              </span>
            </Link>
          </li>
        );
      })}
    </ul>
  );
}

/* ---------- Messages ---------- */

function Ticks({ m }: { m: ChatMessageDTO }) {
  if (m.direction === "IN") return null;
  if (m.status === "PENDING") return <Clock3 className="size-3.5" aria-label="Sending" />;
  if (m.status === "FAILED") return <AlertCircle className="size-3.5 text-destructive" aria-label="Not delivered" />;
  if (m.status === "SENT") return <Check className="size-3.5" aria-label="Sent" />;
  return <CheckCheck className={cn("size-3.5", m.status === "READ" && "text-sky-500")} aria-label={m.status === "READ" ? "Read" : "Delivered"} />;
}

function Media({ m }: { m: ChatMessageDTO }) {
  if (!m.hasMedia) return null;
  const src = `/api/inbox/media/${m.id}`;
  if (m.type === "image" || m.type === "sticker" || (m.type === "template" && m.mediaMime?.startsWith("image/"))) {
    return (
      <a href={src} target="_blank" rel="noreferrer" className="mb-1 block">
        {/* eslint-disable-next-line @next/next/no-img-element -- served by our own media route, size unknown */}
        <img src={src} alt={m.type === "sticker" ? "Sticker" : "Photo"} loading="lazy" className={cn("max-h-72 rounded-lg object-contain", m.type === "sticker" ? "w-28" : "w-full")} />
      </a>
    );
  }
  if (m.type === "audio") return <audio controls preload="none" src={src} className="mb-1 h-10 w-60 max-w-full" />;
  return (
    <a href={src} target="_blank" rel="noreferrer" className="mb-1 flex items-center gap-2 rounded-lg bg-background/60 px-2 py-1.5 text-sm underline-offset-2 hover:underline">
      <FileText className="size-4" /> Open {m.type === "video" ? "video" : "file"}
    </a>
  );
}

const MEDIA_ONLY_LABEL = /^\[(Photo|Video|Voice note|Document|Sticker)\]\s*/;

function Bubble({ m }: { m: ChatMessageDTO }) {
  const out = m.direction === "OUT";
  // The webhook stores "[Photo] caption"; with the photo shown, only the caption is needed.
  const text = m.hasMedia && m.text ? m.text.replace(MEDIA_ONLY_LABEL, "") : m.text;
  return (
    <div className={cn("flex", out ? "justify-end" : "justify-start")}>
      <div
        className={cn(
          "max-w-[85%] rounded-2xl px-3 py-2 text-sm shadow-xs sm:max-w-[70%]",
          out ? "rounded-br-md bg-emerald-100 text-emerald-950 dark:bg-emerald-900/50 dark:text-emerald-50" : "rounded-bl-md border bg-background",
          m.status === "FAILED" && "ring-1 ring-destructive/50",
        )}
      >
        {m.templateName ? <p className="mb-1 text-[11px] font-semibold tracking-wide text-emerald-800/70 uppercase dark:text-emerald-200/70">Template: {m.templateName.replace(/_/g, " ")}</p> : null}
        <Media m={m} />
        {text ? <p className="break-words whitespace-pre-wrap">{text}</p> : null}
        <p className={cn("mt-1 flex items-center justify-end gap-1 text-[11px]", out ? "text-emerald-900/60 dark:text-emerald-100/60" : "text-muted-foreground")}>
          {out ? (
            m.origin === "PHONE" ? (
              <span className="inline-flex items-center gap-0.5">
                <Smartphone className="size-3" /> from phone ·
              </span>
            ) : m.sentByName ? (
              <span>{m.sentByName} ·</span>
            ) : null
          ) : null}
          <span className="tabular-nums">{timeOf(m.at)}</span>
          <Ticks m={m} />
        </p>
        {m.status === "FAILED" && m.error ? <p className="mt-1 text-xs text-destructive">{m.error}</p> : null}
      </div>
    </div>
  );
}

function dayKey(iso: string) {
  return formatDate(iso);
}

function Messages({ messages, more, day }: { messages: ChatMessageDTO[]; more: boolean; day: string | null }) {
  const dayStart = useRef<HTMLParagraphElement>(null);
  // The first message of the day picked in the list (none if they did not write that day).
  const dayFirstId = day ? messages.find((m) => toDateParam(new Date(m.at)) === day)?.id : undefined;
  const end = useRef<HTMLDivElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const lastId = messages.at(-1)?.id;
  const first = useRef(true);
  // Jump to the newest message (or the picked day) on open, and follow new ones if the reader is near the bottom.
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const near = el.scrollHeight - el.scrollTop - el.clientHeight < 200;
    if (first.current && dayStart.current) dayStart.current.scrollIntoView({ block: "start" });
    else if (first.current || near) end.current?.scrollIntoView({ block: "end" });
    first.current = false;
  }, [lastId]);
  return (
    <div ref={box} className="flex-1 space-y-2 overflow-y-auto bg-muted/40 px-3 py-4 sm:px-5">
      {more ? <p className="text-center text-xs text-muted-foreground">Older messages are not shown.</p> : null}
      {!messages.length ? <p className="py-10 text-center text-sm text-muted-foreground">No messages yet.</p> : null}
      {messages.map((m, i) => (
        <Fragment key={m.id}>
          {i === 0 || dayKey(messages[i - 1].at) !== dayKey(m.at) ? (
            <p ref={m.id === dayFirstId ? dayStart : undefined} className="sticky top-0 z-10 mx-auto w-fit rounded-full bg-background/90 px-3 py-0.5 text-[11px] font-medium text-muted-foreground shadow-xs">{formatRelative(m.at) === timeOf(m.at) ? "Today" : formatRelative(m.at)}</p>
          ) : null}
          <Bubble m={m} />
        </Fragment>
      ))}
      <div ref={end} />
    </div>
  );
}

/* ---------- Header: done / reopen, who looks after the customer ---------- */

/** customer: null until they have a bill (the Customers page lists billed customers only). */
type ChatLinks = { bill: string | null; customer: string | null };

function ChatHeader({ chat, offersOff, employees, links, canTrack }: { chat: ChatDTO; offersOff: boolean; employees: { id: string; name: string }[]; links: ChatLinks; canTrack: boolean }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  // Back to the same list: date, filter and search are kept.
  const search = useSearchParams().toString();
  const [picking, setPicking] = useState(false);
  const [ids, setIds] = useOptimistic(chat.employeeIds);

  const setStatus = (status: "OPEN" | "DONE") =>
    start(async () => {
      const res = await setChatStatusAction(chat.id, status);
      if (!res.ok) return void toast.error(res.error);
      toast.success(status === "DONE" ? "Marked done. It opens again when they write." : "Chat reopened.");
      if (status === "DONE") router.push("/inbox");
      else router.refresh();
    });

  const toggleOffers = () =>
    start(async () => {
      const res = await setOffersAction(chat.phone, offersOff);
      if (!res.ok) return void toast.error(res.error);
      toast.success(offersOff ? "Offers on: they are included in bulk messages again." : "Offers off: bulk messages skip them.");
      router.refresh();
    });

  const noReply = () =>
    start(async () => {
      const res = await clearWaitingAction(chat.id);
      if (!res.ok) return void toast.error(res.error);
      toast.success("No longer waiting.");
      router.refresh();
    });

  const toggle = (id: string) => {
    const next = ids.includes(id) ? ids.filter((x) => x !== id) : [...ids, id];
    start(async () => {
      setIds(next);
      const res = await setChatEmployeesAction(chat.id, next);
      if (!res.ok) toast.error(res.error);
      else router.refresh();
    });
  };

  return (
    <div className="border-b bg-background px-3 py-2.5 sm:px-4">
      <div className="flex items-center gap-2">
        <Button variant="ghost" size="icon-lg" className="size-10 md:hidden" aria-label="Back to chats" render={<Link href={search ? `/inbox?${search}` : "/inbox"} />}>
          <ArrowLeft className="size-5" />
        </Button>
        <div className="min-w-0 flex-1">
          <p className="truncate font-semibold">{chat.name ?? chat.phone}</p>
          <p className="flex items-center gap-2 truncate text-xs text-muted-foreground">
            {chat.name ? <span className="tabular-nums">{chat.phone}</span> : null}
            <SourceChip source={chat.source} adHeadline={chat.adHeadline} className="hidden sm:inline-flex" />
            {offersOff ? <span>No offers</span> : null}
          </p>
        </div>
        <Button variant="outline" size="sm" className="h-9" onClick={() => setPicking((v) => !v)} aria-expanded={picking}>
          <UsersRound /> <span className="hidden sm:inline">{chat.employeeNames.length ? chat.employeeNames.join(", ") : "Assign"}</span>
          {chat.employeeNames.length ? <span className="sm:hidden">{chat.employeeNames.length}</span> : null}
        </Button>
        {chat.status === "OPEN" ? (
          <Button variant="outline" size="sm" className="h-9" disabled={pending} onClick={() => setStatus("DONE")}>
            <Check /> Done
          </Button>
        ) : (
          <Button variant="outline" size="sm" className="h-9" disabled={pending} onClick={() => setStatus("OPEN")}>
            <RotateCcw /> Reopen
          </Button>
        )}
        <DropdownMenu>
            <DropdownMenuTrigger render={<Button variant="ghost" size="icon-lg" className="size-9" aria-label="More" />}>
              <EllipsisVertical className="size-5" />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-52">
              <DropdownMenuItem onClick={toggleOffers} disabled={pending}>
                <Megaphone /> {offersOff ? "Turn offers on" : "Turn offers off"}
              </DropdownMenuItem>
              {links.bill ? (
                <DropdownMenuItem render={<Link href={links.bill} />}>
                  <Receipt /> New bill
                </DropdownMenuItem>
              ) : null}
              {links.customer ? (
                <DropdownMenuItem render={<Link href={links.customer} />}>
                  <UserRound /> Customer page
                </DropdownMenuItem>
              ) : null}
            </DropdownMenuContent>
          </DropdownMenu>
      </div>
      {chat.awaitingSince ? (
        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          <WaitChip since={chat.awaitingSince} dueAt={chat.replyDueAt} />
          <Button variant="ghost" size="sm" className="h-8 text-muted-foreground" onClick={noReply} disabled={pending} title="For messages like 'ok thanks' that need no answer">
            <MessageCircleOff /> No reply needed
          </Button>
        </div>
      ) : null}
      <div className="mt-2">
        <LeadStageBar key={chat.id} chatId={chat.id} phone={chat.phone} lead={chat.lead} canTrack={canTrack} />
      </div>
      {picking ? (
        <div className="mt-2.5 space-y-1.5">
          <p className="text-xs text-muted-foreground">Who is looking after this customer? Tap to add or remove.</p>
          {employees.length ? (
            <div role="group" aria-label="Looking after" className="flex flex-wrap gap-2">
              {employees.map((e) => {
                const on = ids.includes(e.id);
                return (
                  <button
                    key={e.id}
                    type="button"
                    aria-pressed={on}
                    disabled={pending}
                    onClick={() => toggle(e.id)}
                    className={cn("flex h-9 items-center gap-1.5 rounded-xl border px-3 text-sm font-medium transition-colors", on ? "border-primary bg-primary/10 text-primary" : "bg-background hover:bg-accent")}
                  >
                    {on ? <Check className="size-4" /> : null} {e.name}
                  </button>
                );
              })}
            </div>
          ) : (
            <p className="text-sm text-muted-foreground">No employees yet. The owner can add them under Employees.</p>
          )}
        </div>
      ) : null}
    </div>
  );
}

/* ---------- Replying ---------- */

function untilText(iso: string) {
  const d = new Date(iso);
  const today = formatDate(new Date());
  return `${formatDate(d) === today ? "" : "tomorrow "}${timeOf(iso)}`;
}

/** Mounted afresh for each picked photo (keyed by the caller). */
function PhotoDialog({ chatId, file, onClose }: { chatId: string; file: File; onClose: () => void }) {
  const router = useRouter();
  const [caption, setCaption] = useState("");
  const [pending, start] = useTransition();
  const url = useMemo(() => URL.createObjectURL(file), [file]);
  useEffect(() => () => URL.revokeObjectURL(url), [url]);

  const send = () =>
    start(async () => {
      try {
        const photo = await shrinkPhoto(file);
        const form = new FormData();
        form.append("chatId", chatId);
        form.append("photo", photo);
        form.append("caption", caption);
        const res = await sendPhotoAction(form);
        if (!res.ok) return void toast.error(res.error);
        onClose();
        router.refresh();
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "Could not send the photo.");
      }
    });

  return (
    <Dialog open onOpenChange={(o) => (!o && !pending ? onClose() : undefined)}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Send photo</DialogTitle>
        </DialogHeader>
        {/* eslint-disable-next-line @next/next/no-img-element -- local preview of the picked file */}
        <img src={url} alt="Photo to send" className="max-h-72 w-full rounded-lg object-contain" />
        <Input value={caption} onChange={(e) => setCaption(e.target.value)} placeholder="Add a caption (optional)" maxLength={1024} className="h-11" />
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={pending}>
            Cancel
          </Button>
          <Button onClick={send} disabled={pending}>
            {pending ? <LoaderCircle className="animate-spin" /> : <Send />} Send
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function TemplateDialog({ chat, open, onClose }: { chat: ChatDTO; open: boolean; onClose: () => void }) {
  const router = useRouter();
  const [templates, setTemplates] = useState<TemplateInfo[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [picked, setPicked] = useState<TemplateInfo | null>(null);
  const [values, setValues] = useState<string[]>([]);
  const [pending, start] = useTransition();

  useEffect(() => {
    if (!open || templates) return;
    void loadTemplatesAction().then((res) => {
      if (res.ok) setTemplates(res.data);
      else setError(res.error);
    });
  }, [open, templates]);

  const pick = (t: TemplateInfo) => {
    setPicked(t);
    // The customer's name is the usual first blank.
    setValues(t.params.map((p, i) => (i === 0 && chat.name && /^(1|name|customer_name)$/i.test(p) ? chat.name : "")));
  };

  const preview = picked ? picked.text.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (w, k: string) => values[picked.params.indexOf(k)] || w) : "";

  const send = () =>
    start(async () => {
      if (!picked) return;
      const res = await sendTemplateAction(chat.id, picked.name, picked.language, values);
      if (!res.ok) return void toast.error(res.error);
      toast.success("Template sent.");
      setPicked(null);
      onClose();
      router.refresh();
    });

  return (
    <Dialog open={open} onOpenChange={(o) => (!o && !pending ? onClose() : undefined)}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{picked ? picked.name.replace(/_/g, " ") : "Choose a template"}</DialogTitle>
        </DialogHeader>
        {error ? <p className="rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-sm text-destructive">{error}</p> : null}
        {!templates && !error ? (
          <p className="flex items-center gap-2 text-sm text-muted-foreground">
            <LoaderCircle className="size-4 animate-spin" /> Loading approved templates...
          </p>
        ) : null}
        {templates && !picked ? (
          templates.length ? (
            <ul className="space-y-2">
              {templates.map((t) => (
                <li key={`${t.name}-${t.language}`}>
                  <button type="button" onClick={() => pick(t)} className="w-full rounded-xl border p-3 text-left hover:bg-accent">
                    <span className="flex items-center gap-2 text-sm font-medium">
                      {t.name.replace(/_/g, " ")}
                      <span className="rounded-full bg-muted px-1.5 text-[10px] font-semibold text-muted-foreground uppercase">{t.category.toLowerCase()}</span>
                      <span className="ml-auto text-xs text-muted-foreground">{t.language}</span>
                    </span>
                    <span className="mt-1 line-clamp-2 block text-xs text-muted-foreground">{t.text}</span>
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-sm text-muted-foreground">No approved templates yet. The owner can make them in Settings, WhatsApp settings; they appear here once Meta approves them.</p>
          )
        ) : null}
        {picked ? (
          <div className="space-y-3">
            {picked.params.map((p, i) => (
              <Input
                key={p}
                value={values[i] ?? ""}
                onChange={(e) => setValues((v) => v.map((x, j) => (j === i ? e.target.value : x)))}
                placeholder={/^\d+$/.test(p) ? `Blank ${p}` : p.replace(/_/g, " ")}
                aria-label={`Blank ${p}`}
                className="h-11"
                maxLength={1024}
              />
            ))}
            {/* eslint-disable-next-line @next/next/no-img-element -- our own photo route */}
            {picked.headerImage ? <img src={`/api/whatsapp/template-photo/${picked.name}`} alt="Photo in the message" className="max-h-56 rounded-xl object-contain" /> : null}
            <p className="rounded-xl bg-emerald-50 p-3 text-sm whitespace-pre-wrap dark:bg-emerald-900/30">{preview}</p>
          </div>
        ) : null}
        <DialogFooter>
          {picked ? (
            <Button variant="outline" onClick={() => setPicked(null)} disabled={pending}>
              Back
            </Button>
          ) : (
            <Button variant="outline" onClick={onClose}>
              Cancel
            </Button>
          )}
          {picked ? (
            <Button onClick={send} disabled={pending || values.some((v) => !v.trim())}>
              {pending ? <LoaderCircle className="animate-spin" /> : <Send />} Send template
            </Button>
          ) : null}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function ReplyBox({ chat, quickReplies, canSend }: { chat: ChatDTO; quickReplies: string[]; canSend: boolean }) {
  const router = useRouter();
  const [text, setText] = useState("");
  const [pending, start] = useTransition();
  const [photo, setPhoto] = useState<File | null>(null);
  const [templatesOpen, setTemplatesOpen] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);

  const send = () => {
    const body = text.trim();
    if (!body || pending) return;
    start(async () => {
      const res = await sendReplyAction(chat.id, body);
      if (!res.ok) {
        toast.error(res.error);
        router.refresh();
        return;
      }
      setText("");
      router.refresh();
      input.current?.focus();
    });
  };

  if (!canSend) {
    return <p className="border-t bg-background px-4 py-3 text-sm text-muted-foreground">Replying is not set up yet: the WhatsApp access token and phone number id are missing.</p>;
  }

  if (!chat.replyUntil) {
    return (
      <div className="flex flex-wrap items-center gap-3 border-t bg-background px-4 py-3">
        <p className="min-w-0 flex-1 text-sm text-muted-foreground">
          {chat.messages.some((m) => m.direction === "IN") ? "More than 24 hours since their last message." : "They haven't written to the shop yet."} WhatsApp only allows an approved template until they reply.
        </p>
        <Button className="h-11" onClick={() => setTemplatesOpen(true)}>
          <MessageSquareText /> Choose a template
        </Button>
        <TemplateDialog chat={chat} open={templatesOpen} onClose={() => setTemplatesOpen(false)} />
      </div>
    );
  }

  return (
    <div className="border-t bg-background px-2 py-2 sm:px-3">
      <div className="flex items-end gap-1.5">
        {quickReplies.length ? (
          <DropdownMenu>
            <DropdownMenuTrigger render={<Button variant="ghost" size="icon-lg" className="size-11 shrink-0" aria-label="Quick replies" />}>
              <Zap className="size-5" />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="max-h-80 w-80 max-w-[90vw] overflow-y-auto">
              {quickReplies.map((q, i) => (
                <DropdownMenuItem
                  key={i}
                  onClick={() => {
                    setText((t) => (t.trim() ? `${t.trimEnd()}\n${q}` : q));
                    input.current?.focus();
                  }}
                >
                  <span className="line-clamp-3 text-sm whitespace-pre-wrap">{q}</span>
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        ) : null}
        <Button variant="ghost" size="icon-lg" className="size-11 shrink-0" aria-label="Send a photo" onClick={() => fileInput.current?.click()}>
          <ImagePlus className="size-5" />
        </Button>
        <input
          ref={fileInput}
          type="file"
          accept="image/*"
          className="hidden"
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) setPhoto(f);
            e.target.value = "";
          }}
        />
        <Textarea
          ref={input}
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            // Enter sends on a computer; on a phone the keyboard's Enter adds a new line.
            if (e.key === "Enter" && !e.shiftKey && !window.matchMedia("(pointer: coarse)").matches) {
              e.preventDefault();
              send();
            }
          }}
          rows={1}
          maxLength={4096}
          placeholder="Type a reply"
          aria-label="Reply"
          className="max-h-40 min-h-11 flex-1 resize-none py-2.5"
        />
        <Button size="icon-lg" className="size-11 shrink-0 rounded-full" onClick={send} disabled={pending || !text.trim()} aria-label="Send">
          {pending ? <LoaderCircle className="animate-spin" /> : <Send className="size-5" />}
        </Button>
      </div>
      <p className="px-1 pt-1 text-[11px] text-muted-foreground">Free replies until {untilText(chat.replyUntil)}. After that, only a template.</p>
      {photo ? <PhotoDialog key={`${photo.name}-${photo.size}-${photo.lastModified}`} chatId={chat.id} file={photo} onClose={() => setPhoto(null)} /> : null}
    </div>
  );
}

/* ---------- The open chat ---------- */

export function ChatView({
  chat,
  offersOff,
  day,
  employees,
  quickReplies,
  canSend,
  links,
  canTrack,
}: {
  chat: ChatDTO;
  /** They want no bulk messages. */
  offersOff: boolean;
  /** The day picked in the list (YYYY-MM-DD): the chat opens there. */
  day: string | null;
  employees: { id: string; name: string }[];
  quickReplies: string[];
  canSend: boolean;
  links: ChatLinks;
  /** May add a lead (Calls permission). */
  canTrack: boolean;
}) {
  return (
    <div className="flex h-full min-h-0 flex-col">
      <ChatHeader chat={chat} offersOff={offersOff} employees={employees} links={links} canTrack={canTrack} />
      <Messages key={`${chat.id} ${day ?? ""}`} messages={chat.messages} more={chat.more} day={day} />
      <ReplyBox key={chat.id} chat={chat} quickReplies={quickReplies} canSend={canSend} />
    </div>
  );
}
