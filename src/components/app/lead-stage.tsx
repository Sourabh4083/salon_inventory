"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { CalendarClock, CheckCheck, LoaderCircle, Plus, Store, ThumbsDown } from "lucide-react";
import type { EnquiryStatus } from "@/generated/prisma/enums";
import type { LeadStage } from "@/lib/services/inbox";
import { setLeadStageAction, trackAsLeadAction } from "@/app/actions/inbox";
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

/**
 * Where this lead stands, set while chatting: follow up on a day, coming on a day, or not interested.
 * It is the same entry as on Calls, so follow-ups due today show up there too. Visited is set by the bill.
 * Keyed by chat id by the caller, so a half-picked date never carries over to another chat.
 */
export function LeadStageBar({ chatId, lead, canTrack }: { chatId: string; lead: LeadStage | null; canTrack: boolean }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [picking, setPicking] = useState<Picking>(null);
  const [date, setDate] = useState("");

  const today = toDateParamInZone(new Date());
  const open = lead && OPEN.includes(lead.status);

  const save = (result: "CALL_BACK" | "COMING" | "NOT_INTERESTED", day: string | null) =>
    start(async () => {
      const res = await setLeadStageAction(chatId, result, day);
      if (!res.ok) return void toast.error(res.error);
      setPicking(null);
      toast.success(result === "NOT_INTERESTED" ? "Marked not interested." : result === "COMING" ? `Coming ${formatDate(day!)}.` : `Follow up on ${formatDate(day!)}; it will be on Calls that day.`);
      router.refresh();
    });

  const track = () =>
    start(async () => {
      const res = await trackAsLeadAction(chatId);
      if (!res.ok) return void toast.error(res.error);
      toast.success("Added as a lead. It's on Calls too.");
      router.refresh();
    });

  if (!open) {
    return (
      <div className="flex flex-wrap items-center gap-2 text-xs">
        {lead ? <StageChip lead={lead} /> : <span className="text-muted-foreground">Not a lead.</span>}
        {canTrack ? (
          <Button variant="outline" size="sm" className="h-8" onClick={track} disabled={pending}>
            {pending ? <LoaderCircle className="animate-spin" /> : <Plus />} Track as lead
          </Button>
        ) : null}
      </div>
    );
  }

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-1.5">
        <StageChip lead={lead} className="mr-1" />
        <Button variant={picking === "CALL_BACK" ? "default" : "outline"} size="sm" className="h-8" disabled={pending} onClick={() => { setPicking(picking === "CALL_BACK" ? null : "CALL_BACK"); setDate(toDateParamInZone(addDaysInZone(new Date(), 1))); }}>
          <CalendarClock /> Follow up
        </Button>
        <Button variant={picking === "COMING" ? "default" : "outline"} size="sm" className="h-8" disabled={pending} onClick={() => { setPicking(picking === "COMING" ? null : "COMING"); setDate(today); }}>
          <Store /> Coming
        </Button>
        <Button variant="outline" size="sm" className="h-8 text-muted-foreground" disabled={pending} onClick={() => save("NOT_INTERESTED", null)}>
          <ThumbsDown /> Not interested
        </Button>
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
