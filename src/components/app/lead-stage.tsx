"use client";

import { useState, useTransition } from "react";
import { toast } from "sonner";
import { CalendarClock, CheckCheck, LoaderCircle, Phone, PhoneIncoming, PhoneMissed, StickyNote, Store, ThumbsDown } from "lucide-react";
import type { EnquiryStatus } from "@/generated/prisma/enums";
import type { LeadStage, StageChoice } from "@/lib/services/inbox";
import { markChatVisitedAction, setLeadStageAction } from "@/app/actions/inbox";
import { telLink } from "@/lib/phone";
import { formatDate } from "@/lib/format";
import { toDateParamInZone, addDaysInZone } from "@/lib/timezone";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

const OPEN: EnquiryStatus[] = ["NEW", "NO_ANSWER", "CALL_BACK", "COMING", "WILL_CALL"];

/** "Coming 14 Dec", "Follow up 12 Dec", ... — the same words as the Calls page. */
export function stageText(lead: LeadStage): string {
  switch (lead.status) {
    case "NEW":
      return "New lead";
    case "NO_ANSWER":
      return lead.nextCallOn ? `No answer · call ${formatDate(lead.nextCallOn)}` : "No answer";
    case "CALL_BACK":
      return lead.nextCallOn ? `Follow up ${formatDate(lead.nextCallOn)}` : "Follow up";
    case "COMING":
      return lead.comingOn ? `Coming ${formatDate(lead.comingOn)}` : "Coming, no date";
    case "WILL_CALL":
      return "Will call us";
    case "NOT_INTERESTED":
      return "Not interested";
    case "VISITED":
      return "Visited";
    default:
      // FINISHED / STOPPED belong to servicing reminders, never to a lead.
      return "Closed";
  }
}

export function stageTone(status: EnquiryStatus): string {
  if (status === "COMING") return "bg-sky-100 text-sky-800 dark:bg-sky-500/15 dark:text-sky-300";
  if (status === "WILL_CALL") return "bg-teal-100 text-teal-800 dark:bg-teal-500/15 dark:text-teal-300";
  if (status === "VISITED") return "bg-emerald-100 text-emerald-800 dark:bg-emerald-500/15 dark:text-emerald-300";
  if (status === "NOT_INTERESTED") return "bg-muted text-muted-foreground";
  if (status === "CALL_BACK" || status === "NO_ANSWER") return "bg-amber-100 text-amber-800 dark:bg-amber-500/15 dark:text-amber-300";
  return "bg-fuchsia-100 text-fuchsia-800 dark:bg-fuchsia-500/15 dark:text-fuchsia-300";
}

export function StageChip({ lead, className }: { lead: LeadStage; className?: string }) {
  return <span className={cn("rounded-full px-1.5 py-0.5 text-[10px] font-semibold", stageTone(lead.status), className)}>{stageText(lead)}</span>;
}

const BUTTONS: { result: StageChoice; label: string; icon: typeof Store; muted?: boolean }[] = [
  { result: "NO_ANSWER", label: "No answer", icon: PhoneMissed },
  { result: "CALL_BACK", label: "Follow up", icon: CalendarClock },
  { result: "COMING", label: "Coming", icon: Store },
  { result: "WILL_CALL", label: "Will call us", icon: PhoneIncoming },
  { result: "NOT_INTERESTED", label: "Not interested", icon: ThumbsDown, muted: true },
];

/** What happens next, shown in the box before saving. */
const HINT: Partial<Record<StageChoice, string>> = {
  NO_ANSWER: "No answer: on Calls again tomorrow.",
  WILL_CALL: "No date needed. On Calls again if nothing happens for a month.",
  NOT_INTERESTED: "Closes this lead.",
};

function savedText(result: StageChoice, day: string | null): string {
  switch (result) {
    case "NO_ANSWER":
      return "No answer: on Calls tomorrow.";
    case "CALL_BACK":
      return `Follow up on ${formatDate(day!)}: it will be on Calls that day.`;
    case "COMING":
      return day ? `Coming ${formatDate(day)}: on Calls that day.` : "Coming, no date: in the No date list.";
    case "WILL_CALL":
      return "They will call us: in the No date list.";
    case "NOT_INTERESTED":
      return "Marked not interested.";
  }
}

/**
 * Chat and call from one place: tap Call to phone them, then note what they said, the same as
 * "Log call" on Calls (it is the same entry). A new WhatsApp number reaches Calls only this way.
 * A bill on their number marks them Visited by itself; the Visited button is for a bill under another number.
 * Keyed by chat id by the caller, so a half-picked date or note never carries over to another chat.
 */
export function LeadStageBar({ chatId, phone, lead, canTrack, onChanged }: { chatId: string; phone: string; lead: LeadStage | null; canTrack: boolean; onChanged: () => Promise<void> }) {
  const [pending, start] = useTransition();
  const [picking, setPicking] = useState<StageChoice | null>(null);
  const [date, setDate] = useState("");
  const [noDate, setNoDate] = useState(false);
  const [note, setNote] = useState("");

  const today = toDateParamInZone(new Date());
  const open = Boolean(lead && OPEN.includes(lead.status));
  const asksDate = picking === "CALL_BACK" || picking === "COMING";
  const day = asksDate && !(picking === "COMING" && noDate) ? date : null;

  const pick = (result: StageChoice) => {
    setPicking(picking === result ? null : result);
    setNoDate(false);
    // Coming usually means today; a follow up usually means tomorrow.
    setDate(result === "COMING" ? today : toDateParamInZone(addDaysInZone(new Date(), 1)));
  };

  const save = (result: StageChoice) =>
    start(async () => {
      const res = await setLeadStageAction(chatId, result, day, { noDate: result === "COMING" && noDate, note });
      if (!res.ok) return void toast.error(res.error);
      setPicking(null);
      setNote("");
      toast.success(savedText(result, day));
      await onChanged();
    });

  const visited = () =>
    start(async () => {
      const res = await markChatVisitedAction(chatId);
      if (!res.ok) return void toast.error(res.error);
      toast.success("Marked as visited.");
      await onChanged();
    });

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-1.5">
        {lead ? <StageChip lead={lead} className="mr-1" /> : <span className="mr-1 text-xs text-muted-foreground">Not on Calls.</span>}
        <Button variant="outline" size="sm" className="h-8" render={<a href={telLink(phone)} />}>
          <Phone /> Call
        </Button>
        {canTrack ? (
          <>
            {BUTTONS.map((b) => (
              <Button key={b.result} variant={picking === b.result ? "default" : "outline"} size="sm" className={cn("h-8", b.muted && picking !== b.result && "text-muted-foreground")} aria-expanded={picking === b.result} disabled={pending} onClick={() => pick(b.result)}>
                <b.icon /> {b.label}
              </Button>
            ))}
            {open ? (
              <Button variant="outline" size="sm" className="h-8 text-emerald-700 dark:text-emerald-400" disabled={pending} onClick={visited}>
                <CheckCheck /> Visited
              </Button>
            ) : null}
            {pending && !picking ? <LoaderCircle className="size-4 animate-spin text-muted-foreground" /> : null}
          </>
        ) : null}
      </div>
      {lead?.note ? (
        <p className="flex items-start gap-1.5 text-xs text-muted-foreground">
          <StickyNote className="mt-px size-3.5 shrink-0" />
          <span className="min-w-0 break-words">
            <span className="text-foreground">{lead.note.text}</span> · {lead.note.byName}, {formatDate(lead.note.at)}
          </span>
        </p>
      ) : null}
      {picking ? (
        <form
          className="space-y-2 rounded-xl border p-2.5"
          onSubmit={(e) => {
            e.preventDefault();
            save(picking);
          }}
        >
          {asksDate ? (
            <div className="flex flex-wrap items-center gap-2">
              <label className="text-xs text-muted-foreground" htmlFor={`stage-date-${chatId}`}>
                {picking === "COMING" ? "Coming on" : "Follow up on"}
              </label>
              <Input id={`stage-date-${chatId}`} type="date" min={today} value={date} disabled={picking === "COMING" && noDate} onChange={(e) => setDate(e.target.value)} className="h-9 w-auto" />
              {picking === "COMING" ? (
                <Button type="button" variant={noDate ? "default" : "outline"} size="sm" className="h-9" aria-pressed={noDate} onClick={() => setNoDate((v) => !v)}>
                  No date yet
                </Button>
              ) : null}
            </div>
          ) : (
            <p className="text-xs text-muted-foreground">{HINT[picking]}</p>
          )}
          <div className="flex items-center gap-2">
            <Input value={note} onChange={(e) => setNote(e.target.value)} maxLength={300} placeholder="Note (optional)" aria-label="Note" autoComplete="off" className="h-9 min-w-0 flex-1" />
            <Button type="submit" size="sm" className="h-9" disabled={pending || (asksDate && !(picking === "COMING" && noDate) && !date)}>
              {pending ? <LoaderCircle className="animate-spin" /> : <CheckCheck />} Save
            </Button>
          </div>
        </form>
      ) : null}
    </div>
  );
}
