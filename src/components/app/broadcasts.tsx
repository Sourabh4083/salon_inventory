"use client";

import { useEffect, useMemo, useRef, useState, useTransition } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { ChevronRight, LoaderCircle, Megaphone, Play, Search, Send, Square, TriangleAlert } from "lucide-react";
import { findAudienceAction, resumeBroadcastAction, sendNextBatchAction, startBroadcastAction, stopBroadcastAction } from "@/app/actions/broadcasts";
import type { Audience, AudienceInput, AudienceKind, BroadcastDTO, BulkTemplate, ProblemRow } from "@/lib/services/broadcasts";
import { LOST_AFTER_DAYS } from "@/lib/customer-labels";
import { formatDateTime } from "@/lib/format";
import { cn } from "@/lib/utils";
import { AutoRefresh } from "@/components/app/auto-refresh";
import { MessagePreview } from "@/components/app/whatsapp-templates";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";

const people = (n: number) => `${n} ${n === 1 ? "person" : "people"}`;
const withName = (text: string, name: string) => text.replace(/\{\{\s*[\w.]+\s*\}\}/g, name);
const photoUrl = (name: string) => `/api/whatsapp/template-photo/${name}`;

const KINDS: { value: AudienceKind; label: string; hint: string }[] = [
  { value: "billed", label: "All billed customers", hint: "Everyone on the Customers page" },
  { value: "tag", label: "Customers with a tag", hint: "Pick one of your tags" },
  { value: "lost", label: "Not visited lately", hint: `Last bill ${LOST_AFTER_DAYS}+ days ago` },
  { value: "whatsapp", label: "WhatsApp, no bill yet", hint: "Messaged the shop but never bought" },
  { value: "pasted", label: "Paste numbers", hint: "Your own list" },
];

/* ---------- New bulk message ---------- */

export function BulkComposer({ templates, error, tags, limit }: { templates: BulkTemplate[]; error: string | null; tags: string[]; limit: number | null }) {
  const router = useRouter();
  const [templateName, setTemplateName] = useState(templates[0]?.name ?? "");
  const [input, setInput] = useState<AudienceInput | null>(null);
  const [audience, setAudience] = useState<Audience | null>(null);
  const [off, setOff] = useState<Set<string>>(new Set());
  const [query, setQuery] = useState("");
  const [agreed, setAgreed] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [loading, startLoad] = useTransition();
  const [sending, startSend] = useTransition();
  // One per message being prepared, so a double tap or a retry can't make two.
  const [requestKey] = useState(() => crypto.randomUUID());
  const latest = useRef(0);

  const template = templates.find((t) => t.name === templateName);
  const chosen = audience ? audience.people.filter((p) => !off.has(p.phoneKey)) : [];

  const change = (next: AudienceInput, load: boolean) => {
    setInput(next);
    setAudience(null);
    setOff(new Set());
    setQuery("");
    setAgreed(false);
    const turn = ++latest.current;
    if (!load) return;
    startLoad(async () => {
      const res = await findAudienceAction(next);
      // Another group was picked meanwhile.
      if (turn !== latest.current) return;
      if (!res.ok) return void toast.error(res.error);
      setAudience(res.data);
    });
  };

  const send = () =>
    startSend(async () => {
      if (!input || !template) return;
      const res = await startBroadcastAction({ requestKey, templateName: template.name, audience: input, excluded: [...off], count: chosen.length, agreed });
      setConfirming(false);
      if (!res.ok) {
        toast.error(res.error, { duration: 8000 });
        if (res.code === "CONFLICT") change(input, true);
        return;
      }
      router.push(`/settings/whatsapp/bulk/${res.data}?go=1`);
    });

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    const digits = q.replace(/\D/g, "");
    return (audience?.people ?? []).filter((p) => !q || p.name?.toLowerCase().includes(q) || (digits.length >= 3 && p.phoneKey.includes(digits)));
  }, [audience, query]);
  const skipped = audience?.skipped;
  const notes = skipped ? [skipped.offersOff ? `${skipped.offersOff} asked to stop messages` : "", skipped.invalid ? `${skipped.invalid} not a valid number` : "", skipped.duplicate ? `${skipped.duplicate} twice in the list` : ""].filter(Boolean) : [];

  return (
    <section className="space-y-5 rounded-2xl border bg-card p-5 shadow-xs sm:p-6">
      <div>
        <h2 className="flex items-center gap-2 font-heading text-lg">
          <Megaphone className="size-4.5 text-emerald-600" /> New bulk message
        </h2>
        <p className="mt-1 text-sm text-muted-foreground">Goes to each person separately; they don&apos;t see each other. Every message has a &quot;Stop offers&quot; button.</p>
      </div>
      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : !templates.length ? (
        <p className="text-sm text-muted-foreground">
          No approved &quot;Offer or event&quot; template yet. Make one under{" "}
          <Link href="/settings/whatsapp" className="font-medium text-primary underline">
            WhatsApp settings
          </Link>{" "}
          and wait until Meta approves it.
        </p>
      ) : (
        <>
          <div className="space-y-2">
            <h3 className="text-sm font-semibold">1. Message</h3>
            <select value={templateName} onChange={(e) => setTemplateName(e.target.value)} aria-label="Message" className="h-11 w-full max-w-md rounded-lg border bg-background px-3 text-sm">
              {templates.map((t) => (
                <option key={t.name} value={t.name}>
                  {t.title}
                </option>
              ))}
            </select>
            {template ? <MessagePreview text={withName(template.text, chosen[0]?.name ?? "Priya")} photo={template.photo ? photoUrl(template.name) : null} stopButton /> : null}
          </div>

          <div className="space-y-2">
            <h3 className="text-sm font-semibold">2. Who gets it</h3>
            <div role="radiogroup" aria-label="Who gets it" className="grid gap-2 sm:grid-cols-2 xl:grid-cols-3">
              {KINDS.map((k) => (
                <button
                  key={k.value}
                  type="button"
                  role="radio"
                  aria-checked={input?.kind === k.value}
                  onClick={() => change({ kind: k.value }, k.value !== "tag" && k.value !== "pasted")}
                  className={cn("rounded-xl border p-3 text-left transition-colors", input?.kind === k.value ? "border-primary bg-primary/10" : "hover:bg-accent")}
                >
                  <span className="block text-sm font-medium">{k.label}</span>
                  <span className="block text-xs text-muted-foreground">{k.hint}</span>
                </button>
              ))}
            </div>
            {input?.kind === "tag" ? (
              tags.length ? (
                <div className="flex flex-wrap gap-2 pt-1">
                  {tags.map((t) => (
                    <Button key={t} type="button" size="sm" className="h-9" variant={input.tag === t ? "default" : "outline"} onClick={() => change({ kind: "tag", tag: t }, true)}>
                      {t}
                    </Button>
                  ))}
                </div>
              ) : (
                <p className="text-sm text-muted-foreground">No customer has a tag yet. Add tags on a customer&apos;s page.</p>
              )
            ) : null}
            {input?.kind === "pasted" ? (
              <div className="space-y-2 pt-1">
                <Textarea rows={4} value={input.numbers ?? ""} onChange={(e) => change({ kind: "pasted", numbers: e.target.value }, false)} placeholder={"98765 43210\n98765 43211"} aria-label="Numbers, one per line" />
                <Button type="button" variant="outline" className="h-11" disabled={!input.numbers?.trim() || loading} onClick={() => change(input, true)}>
                  Check the numbers
                </Button>
                <p className="text-xs text-muted-foreground">Only paste people who know the shop. If strangers report the message, WhatsApp can limit or block your number.</p>
              </div>
            ) : null}
            {loading ? (
              <p className="flex items-center gap-2 text-sm text-muted-foreground">
                <LoaderCircle className="size-4 animate-spin" /> Making the list...
              </p>
            ) : null}
          </div>

          {audience ? (
            <div className="space-y-2">
              <p className="text-sm">
                <span className="font-semibold">{people(chosen.length)}</span>
                {off.size ? <span className="text-muted-foreground"> · {off.size} unticked</span> : null}
                {notes.length ? <span className="text-muted-foreground"> · left out: {notes.join(", ")}</span> : null}
              </p>
              {audience.people.length ? (
                <div className="rounded-xl border">
                  <div className="flex items-center gap-2 border-b p-2">
                    <div className="relative min-w-0 flex-1">
                      <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" />
                      <Input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search name or number" className="h-10 pl-9" />
                    </div>
                    <Button type="button" variant="ghost" size="sm" className="h-10" onClick={() => setOff((s) => (s.size ? new Set() : new Set(audience.people.map((p) => p.phoneKey))))}>
                      {off.size ? "Tick all" : "Untick all"}
                    </Button>
                  </div>
                  <ul className="max-h-72 divide-y overflow-y-auto">
                    {shown.slice(0, 200).map((p) => (
                      <li key={p.phoneKey}>
                        <label className="flex min-h-11 cursor-pointer items-center gap-3 px-3 py-2 text-sm">
                          <input
                            type="checkbox"
                            checked={!off.has(p.phoneKey)}
                            onChange={() =>
                              setOff((s) => {
                                const next = new Set(s);
                                if (!next.delete(p.phoneKey)) next.add(p.phoneKey);
                                return next;
                              })
                            }
                            className="size-4 accent-primary"
                          />
                          <span className="min-w-0 flex-1 truncate">{p.name ?? "No name"}</span>
                          <span className="text-muted-foreground tabular-nums">{p.phone}</span>
                        </label>
                      </li>
                    ))}
                  </ul>
                  {shown.length > 200 ? <p className="border-t px-3 py-2 text-xs text-muted-foreground">Showing 200 of {shown.length}. Search to find someone; everyone ticked gets it.</p> : null}
                </div>
              ) : null}
              {limit !== null && chosen.length > limit ? (
                <p className="flex items-start gap-2 rounded-xl border border-amber-500/40 bg-amber-50 p-3 text-sm dark:bg-amber-500/10">
                  <TriangleAlert className="mt-0.5 size-4 shrink-0 text-amber-600" /> Meta lets your number write first to {limit} people in 24 hours. The app sends until Meta stops it; press Continue the next day for the rest.
                </p>
              ) : null}
              {input?.kind === "pasted" ? (
                <label className="flex cursor-pointer items-start gap-3 rounded-xl border p-3 text-sm">
                  <input type="checkbox" checked={agreed} onChange={(e) => setAgreed(e.target.checked)} className="mt-0.5 size-4 accent-primary" />
                  These people agreed to get messages from us.
                </label>
              ) : null}
            </div>
          ) : null}

          <Button type="button" size="lg" className="h-11" disabled={!template || !chosen.length || loading || (input?.kind === "pasted" && !agreed)} onClick={() => setConfirming(true)}>
            <Send /> {chosen.length ? `Send to ${people(chosen.length)}` : "Send"}
          </Button>
        </>
      )}

      <AlertDialog open={confirming} onOpenChange={setConfirming}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              Send &quot;{template?.title}&quot; to {people(chosen.length)}?
            </AlertDialogTitle>
            <AlertDialogDescription>Meta charges for each message delivered. A message that has gone out can&apos;t be taken back.</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={sending}>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={send} disabled={sending}>
              {sending ? <LoaderCircle className="animate-spin" /> : <Send />} Send now
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}

/* ---------- History ---------- */

const STATUS: Record<BroadcastDTO["status"], { label: string; tone: string }> = {
  SENDING: { label: "Not finished", tone: "bg-amber-100 text-amber-800 dark:bg-amber-500/15 dark:text-amber-300" },
  PAUSED: { label: "Paused", tone: "bg-destructive/10 text-destructive" },
  DONE: { label: "Sent", tone: "bg-emerald-100 text-emerald-800 dark:bg-emerald-500/15 dark:text-emerald-300" },
  STOPPED: { label: "Stopped", tone: "bg-muted text-muted-foreground" },
};

export function BroadcastList({ broadcasts }: { broadcasts: BroadcastDTO[] }) {
  return (
    <section className="space-y-3">
      <h2 className="font-heading text-lg">Sent before</h2>
      {broadcasts.length ? (
        <ul className="divide-y overflow-hidden rounded-2xl border bg-card shadow-xs">
          {broadcasts.map((b) => (
            <li key={b.id}>
              <Link href={`/settings/whatsapp/bulk/${b.id}`} className="flex items-center gap-3 px-4 py-3 hover:bg-accent">
                <span className="min-w-0 flex-1">
                  <span className="flex flex-wrap items-center gap-2 text-sm font-medium">
                    {b.title}
                    <span className={cn("rounded-full px-2 py-0.5 text-[11px] font-semibold", STATUS[b.status].tone)}>{STATUS[b.status].label}</span>
                  </span>
                  <span className="mt-0.5 block text-xs text-muted-foreground">
                    {formatDateTime(b.createdAt)} · {b.audience}
                  </span>
                  <span className="mt-0.5 block text-xs text-muted-foreground tabular-nums">
                    {b.sent} of {b.total} sent · {b.delivered} delivered · {b.read} read{b.failed ? ` · ${b.failed} not delivered` : ""}
                  </span>
                </span>
                <ChevronRight className="size-4 shrink-0 text-muted-foreground" />
              </Link>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-sm text-muted-foreground">No bulk messages yet.</p>
      )}
    </section>
  );
}

/* ---------- One bulk message: sending and results ---------- */

export function BroadcastView({ broadcast, problems, startNow }: { broadcast: BroadcastDTO; problems: ProblemRow[]; startNow: boolean }) {
  const router = useRouter();
  const [running, setRunning] = useState(false);
  const [live, setLive] = useState<BroadcastDTO | null>(null);
  const [stopping, setStopping] = useState(false);
  const [pending, start] = useTransition();
  const alive = useRef(false);
  const busy = useRef(false);
  const b = running && live ? live : broadcast;
  const open = b.status === "SENDING" || b.status === "PAUSED";

  /** Asks for the next few people until it is finished, paused, or this page is closed. */
  const run = async () => {
    if (busy.current) return;
    busy.current = true;
    setRunning(true);
    try {
      while (alive.current) {
        const res = await sendNextBatchAction(broadcast.id);
        if (!res.ok) {
          toast.error(res.error);
          break;
        }
        setLive(res.data);
        if (res.data.status !== "SENDING") break;
      }
    } catch {
      toast.error("The connection was lost. Press Continue to go on.");
    }
    busy.current = false;
    setRunning(false);
    setLive(null);
    router.refresh();
  };

  useEffect(() => {
    alive.current = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (startNow && broadcast.status === "SENDING") {
      // Only right after pressing Send; coming back later waits for Continue.
      window.history.replaceState(null, "", window.location.pathname);
      timer = setTimeout(() => void run(), 0);
    }
    return () => {
      alive.current = false;
      clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once, when the page opens
  }, []);

  useEffect(() => {
    if (!running) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [running]);

  const resume = () =>
    start(async () => {
      const res = await resumeBroadcastAction(broadcast.id);
      if (!res.ok) return void toast.error(res.error);
      void run();
    });
  const stop = () =>
    start(async () => {
      const res = await stopBroadcastAction(broadcast.id);
      setStopping(false);
      if (!res.ok) return void toast.error(res.error);
      toast.success("Stopped. Nobody else gets it.");
      router.refresh();
    });

  const done = b.total - b.waiting;
  const percent = b.total ? Math.round((done / b.total) * 100) : 0;
  const stats = [
    { label: "Sent", value: b.sent },
    { label: "Delivered", value: b.delivered },
    { label: "Read", value: b.read },
    { label: "Not delivered", value: b.failed, alert: b.failed > 0 },
    { label: "Stopped offers", value: b.stoppedOffers },
  ];

  return (
    <>
      {/* Delivered and read arrive later, from the customers' phones. */}
      {!running ? <AutoRefresh seconds={15} /> : null}
      <section className="space-y-4 rounded-2xl border bg-card p-5 shadow-xs sm:p-6">
        <div>
          <h2 className="flex flex-wrap items-center gap-2 font-heading text-lg">
            {b.title}
            <span className={cn("rounded-full px-2 py-0.5 font-sans text-[11px] font-semibold", running ? STATUS.DONE.tone : STATUS[b.status].tone)}>{running ? "Sending" : STATUS[b.status].label}</span>
          </h2>
          <p className="mt-1 text-sm text-muted-foreground">
            {formatDateTime(b.createdAt)} · {b.audience} · {people(b.total)}
          </p>
        </div>

        {open ? (
          <div className="space-y-2">
            <div role="progressbar" aria-valuenow={percent} aria-valuemin={0} aria-valuemax={100} aria-label="Sent so far" className="h-2.5 overflow-hidden rounded-full bg-muted">
              <div className="h-full rounded-full bg-emerald-600 transition-all" style={{ width: `${percent}%` }} />
            </div>
            <p className="text-sm tabular-nums">
              {done} of {b.total} done, {b.waiting} waiting.
              {running ? <span className="text-muted-foreground"> Keep this page open while it sends.</span> : null}
            </p>
            {!running && b.pauseReason ? (
              <p role="alert" className="rounded-xl border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive">
                {b.pauseReason}
              </p>
            ) : null}
            <div className="flex flex-wrap gap-2">
              {running ? (
                <Button variant="outline" className="h-11" disabled>
                  <LoaderCircle className="animate-spin" /> Sending
                </Button>
              ) : (
                <Button className="h-11" onClick={resume} disabled={pending}>
                  <Play /> Continue
                </Button>
              )}
              <Button variant="outline" className="h-11" onClick={() => setStopping(true)} disabled={pending}>
                <Square /> Stop for good
              </Button>
            </div>
          </div>
        ) : b.status === "STOPPED" && b.waiting ? (
          <p className="text-sm text-muted-foreground">Stopped before {people(b.waiting)} got it.</p>
        ) : null}

        <dl className="grid grid-cols-2 gap-3 sm:grid-cols-5">
          {stats.map((s) => (
            <div key={s.label} className="rounded-xl bg-muted/60 p-3">
              <dt className="text-xs text-muted-foreground">{s.label}</dt>
              <dd className={cn("text-lg font-semibold tabular-nums", s.alert && "text-destructive")}>{s.value}</dd>
            </div>
          ))}
        </dl>
        {b.unsure && !running ? <p className="text-sm text-muted-foreground">For {people(b.unsure)} the answer from WhatsApp was lost, so it is not sure they got it. They are not sent to again.</p> : null}
        <MessagePreview text={withName(b.text, "Priya")} photo={b.photo ? photoUrl(b.templateName) : null} stopButton />
      </section>

      {problems.length ? (
        <section className="space-y-3">
          <h2 className="font-heading text-lg">Did not get it</h2>
          <ul className="divide-y rounded-2xl border bg-card shadow-xs">
            {problems.map((p) => (
              <li key={p.id} className="flex flex-col gap-0.5 px-4 py-3 text-sm sm:flex-row sm:items-center sm:gap-4">
                <span className="font-medium sm:w-48 sm:truncate">{p.name ?? "No name"}</span>
                <span className="text-muted-foreground tabular-nums sm:w-40">{p.phone}</span>
                <span className="text-muted-foreground">
                  {p.state === "UNSURE" ? "Not sure. " : ""}
                  {p.error}
                </span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <AlertDialog open={stopping} onOpenChange={setStopping}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Stop this message for good?</AlertDialogTitle>
            <AlertDialogDescription>{people(b.waiting)} still waiting will not get it, and it can&apos;t be continued.</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={pending}>Keep it</AlertDialogCancel>
            <AlertDialogAction onClick={stop} disabled={pending}>
              Stop for good
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
