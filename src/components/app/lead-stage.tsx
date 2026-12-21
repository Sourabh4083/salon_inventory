"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { CalendarClock, CheckCheck, LoaderCircle, Phone, PhoneMissed, Store, ThumbsDown } from "lucide-react";
import type { EnquiryStatus } from "@/generated/prisma/enums";
import type { LeadStage } from "@/lib/services/inbox";
import { markChatVisitedAction, setLeadStageAction } from "@/app/actions/inbox";
import { telLink } from "@/lib/phone";
import { formatDate } from "@/lib/format";
import { toDateParamInZone, addDaysInZone } from "@/lib/timezone";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

const OPEN: EnquiryStatus[] = ["NEW", "NO_ANSWER", "CALL_BACK", "COMING"];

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
      return lead.comingOn ? `Coming ${formatDate(lead.comingOn)}` : "Coming";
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
  if (status === "VISITED") return "bg-emerald-100 text-emerald-800 dark:bg-emerald-500/15 dark:text-emerald-300";
  if (status === "NOT_INTERESTED") return "bg-muted text-muted-foreground";
  if (status === "CALL_BACK" || status === "NO_ANSWER") return "bg-amber-100 text-amber-800 dark:bg-amber-500/15 dark:text-amber-300";
  return "bg-fuchsia-100 text-fuchsia-800 dark:bg-fuchsia-500/15 dark:text-fuchsia-300";
}

export function StageChip({ lead, className }: { lead: LeadStage; className?: string }) {
  return <span className={cn("rounded-full px-1.5 py-0.5 text-[10px] font-semibold", stageTone(lead.status), className)}>{stageText(lead)}</span>;
}

type Picking = "CALL_BACK" | "COMING" | null;
type Result = "NO_ANSWER" | "CALL_BACK" | "COMING" | "NOT_INTERESTED";

const SAVED: Record<Result, (day: string | null) => string> = {
  NO_ANSWER: () => "No answer: on Calls tomorrow.",
  CALL_BACK: (day) => `Follow up on ${formatDate(day!)}: it will be on Calls that day.`,
  COMING: (day) => `Coming ${formatDate(day!)}: on Calls that day.`,
  NOT_INTERESTED: () => "Marked not interested.",
};

/**
 * Chat and call from one place: tap Call to phone them, then note what they said, the same as
 * "Log call" on Calls (it is the same entry). A new WhatsApp number reaches Calls only this way.
 * A bill on their number marks them Visited by itself; the Visited button is for a bill under another number.
 * Keyed by chat id by the caller, so a half-picked date never carries over to another chat.
 */
export function LeadStageBar({ chatId, phone, lead, canTrack }: { chatId: string; phone: string; lead: LeadStage | null; canTrack: boolean }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [picking, setPicking] = useState<Picking>(null);
  const [date, setDate] = useState("");

  const today = toDateParamInZone(new Date());
  const open = Boolean(lead && OPEN.includes(lead.status));

  const save = (result: Result, day: string | null) =>
    start(async () => {
      const res = await setLeadStageAction(chatId, result, day);
      if (!res.ok) return void toast.error(res.error);
      setPicking(null);
      toast.success(SAVED[result](day));
      router.refresh();
    });

  const visited = () =>
    start(async () => {
      const res = await markChatVisitedAction(chatId);
      if (!res.ok) return void toast.error(res.error);
      toast.success("Marked as visited.");
      router.refresh();
    });

  const pickDate = (p: Exclude<Picking, null>) => {
    setPicking(picking === p ? null : p);
    setDate(p === "COMING" ? today : toDateParamInZone(addDaysInZone(new Date(), 1)));
  };

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-1.5">
        {lead ? <StageChip lead={lead} className="mr-1" /> : <span className="mr-1 text-xs text-muted-foreground">Not on Calls.</span>}
        <Button variant="outline" size="sm" className="h-8" render={<a href={telLink(phone)} />}>
          <Phone /> Call
        </Button>
        {canTrack ? (
          <>
            <Button variant="outline" size="sm" className="h-8" disabled={pending} onClick={() => save("NO_ANSWER", null)}>
              <PhoneMissed /> No answer
            </Button>
            <Button variant={picking === "CALL_BACK" ? "default" : "outline"} size="sm" className="h-8" disabled={pending} onClick={() => pickDate("CALL_BACK")}>
              <CalendarClock /> Follow up
            </Button>
            <Button variant={picking === "COMING" ? "default" : "outline"} size="sm" className="h-8" disabled={pending} onClick={() => pickDate("COMING")}>
              <Store /> Coming
            </Button>
            <Button variant="outline" size="sm" className="h-8 text-muted-foreground" disabled={pending} onClick={() => save("NOT_INTERESTED", null)}>
              <ThumbsDown /> Not interested
            </Button>
            {open ? (
              <Button variant="outline" size="sm" className="h-8 text-emerald-700 dark:text-emerald-400" disabled={pending} onClick={visited}>
                <CheckCheck /> Visited
              </Button>
            ) : null}
            {pending ? <LoaderCircle className="size-4 animate-spin text-muted-foreground" /> : null}
          </>
        ) : null}
      </div>
      {picking ? (
        <div className="flex flex-wrap items-center gap-2">
          <label className="text-xs text-muted-foreground" htmlFor={`stage-date-${chatId}`}>
            {picking === "COMING" ? "Coming on" : "Follow up on"}
          </label>
          <Input id={`stage-date-${chatId}`} type="date" min={today} value={date} onChange={(e) => setDate(e.target.value)} className="h-9 w-auto" />
          <Button size="sm" className="h-9" disabled={pending || !date} onClick={() => save(picking, date)}>
            {pending ? <LoaderCircle className="animate-spin" /> : <CheckCheck />} Save
          </Button>
        </div>
      ) : null}
    </div>
  );
}
