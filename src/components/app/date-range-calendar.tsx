"use client";

import { useState } from "react";
import { Popover } from "@base-ui/react/popover";
import { CalendarDays, ChevronLeft, ChevronRight, X } from "lucide-react";
import { toDateParam } from "@/lib/dates";
import { pickedRange, type DayRange } from "@/lib/inbox-params";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const WEEKDAYS = ["Su", "Mo", "Tu", "We", "Th", "Fr", "Sa"];

/** "2026-12-10" -> "10 Dec", with the year when it is not this year. */
function dayText(day: string, today: string) {
  const [y, m, d] = day.split("-");
  return `${Number(d)} ${MONTHS[Number(m) - 1].slice(0, 3)}${y === today.slice(0, 4) ? "" : ` ${y}`}`;
}

/** "10 Dec" or "10 Dec to 14 Dec". */
export function rangeLabel(range: DayRange, today: string) {
  const [from, to] = [toDateParam(range.from), toDateParam(range.to)];
  return from === to ? dayText(from, today) : `${dayText(from, today)} to ${dayText(to, today)}`;
}

/** Moves a "YYYY-MM" month by whole months. */
function moveMonth(month: string, by: number) {
  const [y, m] = month.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1 + by, 1)).toISOString().slice(0, 7);
}

/**
 * Tap one day to see that day; tap a second day to see everything between them. The first tap
 * already filters and the calendar stays open for the second; after that the next tap starts over.
 */
export function DateRangeCalendar({ value, today, onChange }: { value: DayRange | null; today: string; onChange: (range: DayRange | null) => void }) {
  const [open, setOpen] = useState(false);
  /** The first tapped day, while a second may follow. */
  const [first, setFirst] = useState<string | null>(null);
  const [month, setMonth] = useState(today.slice(0, 7));
  const from = value ? toDateParam(value.from) : null;
  const to = value ? toDateParam(value.to) : null;

  const [y, m] = month.split("-").map(Number);
  const blanks = new Date(Date.UTC(y, m - 1, 1)).getUTCDay();
  const days = Array.from({ length: new Date(Date.UTC(y, m, 0)).getUTCDate() }, (_, i) => `${month}-${String(i + 1).padStart(2, "0")}`);

  const toggle = (next: boolean) => {
    setOpen(next);
    setFirst(null);
    if (next) setMonth((to ?? today).slice(0, 7));
  };
  const tap = (day: string) => {
    onChange(pickedRange(first, day));
    if (first) toggle(false);
    else setFirst(day);
  };
  const clear = () => {
    onChange(null);
    toggle(false);
  };

  return (
    <div className="flex items-center gap-2">
      <Popover.Root open={open} onOpenChange={toggle}>
        <Popover.Trigger render={<Button variant="outline" className={cn("h-9 min-w-0 flex-1 justify-start font-normal", value && "border-primary bg-primary/5 font-medium text-primary")} />}>
          <CalendarDays /> {value ? rangeLabel(value, today) : "All dates"}
        </Popover.Trigger>
        <Popover.Portal>
          <Popover.Positioner align="start" sideOffset={4} className="isolate z-50 outline-none">
            <Popover.Popup aria-label="Pick dates" className="w-72 rounded-xl bg-popover p-3 text-popover-foreground shadow-md ring-1 ring-foreground/10 outline-none">
              <div className="flex items-center justify-between">
                <Button variant="ghost" size="icon-lg" className="size-9" aria-label="Previous month" onClick={() => setMonth(moveMonth(month, -1))}>
                  <ChevronLeft />
                </Button>
                <p className="text-sm font-semibold" aria-live="polite">
                  {MONTHS[m - 1]} {y}
                </p>
                <Button variant="ghost" size="icon-lg" className="size-9" aria-label="Next month" disabled={month >= today.slice(0, 7)} onClick={() => setMonth(moveMonth(month, 1))}>
                  <ChevronRight />
                </Button>
              </div>
              <div className="mt-1 grid grid-cols-7 gap-y-0.5 text-center">
                {WEEKDAYS.map((w) => (
                  <span key={w} className="py-1 text-[11px] font-medium text-muted-foreground">
                    {w}
                  </span>
                ))}
                {Array.from({ length: blanks }, (_, i) => (
                  <span key={`blank-${i}`} />
                ))}
                {days.map((d) => {
                  const edge = d === from || d === to;
                  const inside = !!from && !!to && d > from && d < to;
                  return (
                    <button
                      key={d}
                      type="button"
                      disabled={d > today}
                      aria-pressed={edge || inside}
                      aria-label={dayText(d, today)}
                      onClick={() => tap(d)}
                      className={cn(
                        "h-9 rounded-lg text-sm tabular-nums transition-colors disabled:text-muted-foreground/40",
                        edge ? "bg-primary font-semibold text-primary-foreground" : inside ? "rounded-none bg-primary/15" : "enabled:hover:bg-accent",
                        d === today && !edge && "font-semibold text-primary",
                      )}
                    >
                      {Number(d.slice(8))}
                    </button>
                  );
                })}
              </div>
              <div className="mt-2 flex items-center justify-between gap-2 border-t pt-2">
                <p className="text-xs text-muted-foreground">{first ? "Tap another day for a range." : "Tap a day, or two days for a range."}</p>
                <Button variant="ghost" size="sm" className="h-8 shrink-0" onClick={clear} disabled={!value}>
                  All dates
                </Button>
              </div>
            </Popover.Popup>
          </Popover.Positioner>
        </Popover.Portal>
      </Popover.Root>
      {value ? (
        <Button variant="ghost" size="icon-lg" className="size-9" onClick={clear} aria-label="Show all dates">
          <X />
        </Button>
      ) : null}
    </div>
  );
}
