"use client";

import Link from "next/link";
import { useOptimistic, useState, useTransition } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { toast } from "sonner";
import { CheckCheck, ChevronDown, ChevronLeft, ChevronRight, LoaderCircle, Store } from "lucide-react";
import { markAllPresentAction, markAttendanceAction, removeShopClosedAction, setShopClosedAction } from "@/app/actions/attendance";
import type { AttendanceDay as AttendanceDayData, AttendanceDayRow, AttendanceGrid, AttendanceRecordDTO, AttendanceSummary, UnmarkedDay } from "@/lib/services/attendance";
import type { AttendanceStatus } from "@/generated/prisma/enums";
import { formatMonth } from "@/lib/dates";
import { formatDate, formatMoney } from "@/lib/format";
import { toPaise } from "@/lib/money";
import { PAID_HOLIDAYS_PER_MONTH, SUNDAY_WEIGHT, dayWeight, isSundayParam } from "@/lib/attendance-rules";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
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

/* ---------- Labels ---------- */

export const ATTENDANCE_META: Record<AttendanceStatus, { label: string; short: string; active: string; chip: string }> = {
  PRESENT: {
    label: "Present",
    short: "P",
    active: "border-emerald-600 bg-emerald-600 text-white",
    chip: "bg-emerald-100 text-emerald-800 dark:bg-emerald-500/10 dark:text-emerald-300",
  },
  HOLIDAY: {
    label: "Holiday",
    short: "H",
    active: "border-sky-600 bg-sky-600 text-white",
    chip: "bg-sky-100 text-sky-800 dark:bg-sky-500/10 dark:text-sky-300",
  },
  ABSENT: {
    label: "Absent",
    short: "A",
    active: "border-red-600 bg-red-600 text-white",
    chip: "bg-red-100 text-red-800 dark:bg-red-500/10 dark:text-red-300",
  },
  HALF_DAY: {
    label: "Half day",
    short: "½",
    active: "border-amber-500 bg-amber-500 text-white",
    chip: "bg-amber-100 text-amber-800 dark:bg-amber-500/10 dark:text-amber-300",
  },
};

const MAIN: AttendanceStatus[] = ["PRESENT", "HOLIDAY", "ABSENT"];
const ALL: AttendanceStatus[] = ["PRESENT", "HOLIDAY", "ABSENT", "HALF_DAY"];

const weekdayFormatter = new Intl.DateTimeFormat("en-IN", { timeZone: "UTC", weekday: "short" });

function weekday(day: string) {
  const [y, m, d] = day.split("-").map(Number);
  return weekdayFormatter.format(new Date(Date.UTC(y, m - 1, d)));
}

/** "Tue 29 Sep 2026" for a "2026-09-29" day. */
export function dayWithWeekday(day: string) {
  return `${weekday(day)} ${formatDate(day)}`;
}

function StatusChip({ status }: { status: AttendanceStatus }) {
  return <span className={cn("inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-semibold tracking-wide uppercase", ATTENDANCE_META[status].chip)}>{ATTENDANCE_META[status].label}</span>;
}

/** Marks one day for one person, with a toast on failure. */
async function saveMark(employeeId: string, date: string, status: AttendanceStatus): Promise<boolean> {
  const res = await markAttendanceAction({ employeeId, date, status });
  if (!res.ok) toast.error(res.error);
  return res.ok;
}

/* ---------- Days nobody marked ---------- */

/** Past days on which someone was not marked: the day and who. */
export function UnmarkedDays({ days }: { days: UnmarkedDay[] }) {
  if (!days.length) return null;
  const people = days.reduce((n, d) => n + d.people.length, 0);
  return (
    <section className="space-y-2 rounded-2xl border border-orange-300 bg-orange-50 p-4 dark:border-orange-500/30 dark:bg-orange-500/10">
      <h2 className="text-sm font-semibold text-orange-900 dark:text-orange-200">
        Not marked: {days.length} day{days.length === 1 ? "" : "s"} ({people} mark{people === 1 ? "" : "s"} missing). Salary waits until these are marked.
      </h2>
      <ul className="divide-y divide-orange-200 dark:divide-orange-500/20">
        {days.map((d) => (
          <li key={d.date} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2 text-sm">
            <Link href={`/attendance?date=${d.date}`} className="w-32 shrink-0 font-medium tabular-nums hover:underline">
              {dayWithWeekday(d.date).replace(/ \d{4}$/, "")}
            </Link>
            <span className="min-w-0 flex-1">{d.people.map((p) => p.name).join(", ")}</span>
            <Link href={`/attendance?date=${d.date}`} className="text-xs font-medium text-primary hover:underline">
              Mark
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}

/* ---------- Day list ---------- */

export function AttendanceDay({
  day,
  today,
  prevDay,
  nextDay,
  maxDay,
  data,
  canEdit,
  isOwner,
}: {
  day: string;
  today: string;
  prevDay: string;
  nextDay: string | null;
  /** Furthest future day a Holiday may be added for. */
  maxDay: string;
  data: AttendanceDayData;
  /** False for days too old for the manager to change. */
  canEdit: boolean;
  isOwner: boolean;
}) {
  const router = useRouter();
  const [markingAll, startAll] = useTransition();
  const rows = data.rows;
  const future = day > today;
  const unmarked = rows.filter((r) => !r.status).length;
  const counts = ALL.map((s) => ({ s, n: rows.filter((r) => r.status === s).length })).filter((c) => c.n > 0);

  const markAll = () =>
    startAll(async () => {
      const res = await markAllPresentAction(day);
      if (!res.ok) toast.error(res.error);
      else toast.success(`${res.data} marked present`);
    });

  const dayHref = (d: string) => (d === today ? "/attendance" : `/attendance?date=${d}`);

  return (
    <section className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <Button size="icon-lg" variant="outline" className="size-11" render={<Link href={dayHref(prevDay)} />} aria-label="Previous day">
          <ChevronLeft />
        </Button>
        <Input type="date" className="h-11 w-44" value={day} max={maxDay} onChange={(e) => e.target.value && router.push(dayHref(e.target.value))} aria-label="Day" />
        {nextDay ? (
          <Button size="icon-lg" variant="outline" className="size-11" render={<Link href={dayHref(nextDay)} />} aria-label="Next day">
            <ChevronRight />
          </Button>
        ) : null}
        <h2 className="font-heading text-lg">
          {day === today ? "Today · " : ""}
          {dayWithWeekday(day)}
        </h2>
        {day !== today ? (
          <Link href="/attendance" className="text-sm font-medium text-primary hover:underline">
            Back to today
          </Link>
        ) : null}
      </div>

      {data.closed ? (
        <ShopClosedNote day={day} closed={data.closed} isOwner={isOwner} />
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-2 text-sm">
            {counts.map(({ s, n }) => (
              <span key={s} className={cn("rounded-full px-2.5 py-1 font-medium", ATTENDANCE_META[s].chip)}>
                {ATTENDANCE_META[s].label}: {n}
              </span>
            ))}
            {!future && unmarked ? <span className="rounded-full bg-orange-100 px-2.5 py-1 font-medium text-orange-800 dark:bg-orange-500/10 dark:text-orange-300">Not marked: {unmarked}</span> : null}
            <span className="ml-auto flex flex-wrap gap-2">
              {isOwner ? <ShopClosedButton day={day} rows={rows} /> : null}
              {canEdit && !future && unmarked ? (
                <Button size="lg" className="h-11" onClick={markAll} disabled={markingAll}>
                  {markingAll ? <LoaderCircle className="animate-spin" /> : <CheckCheck />} All present
                </Button>
              ) : null}
            </span>
          </div>

          {isSundayParam(day) && SUNDAY_WEIGHT > 1 ? (
            <p className="rounded-lg border border-sky-300 bg-sky-50 px-3 py-2 text-sm text-sky-900 dark:border-sky-500/30 dark:bg-sky-500/10 dark:text-sky-200">
              Sunday ×{SUNDAY_WEIGHT}: a Holiday today uses {SUNDAY_WEIGHT} Holidays, Absent uses {SUNDAY_WEIGHT} of the Holidays left or else cuts {SUNDAY_WEIGHT} days&apos; pay, and a Half day cuts a full day.
            </p>
          ) : null}

          {future ? (
            <p className="rounded-lg border bg-muted/40 px-3 py-2 text-sm text-muted-foreground">This day is ahead. You can add a Holiday now; mark Present or Absent on the day.</p>
          ) : !canEdit ? (
            <p className="rounded-lg border bg-muted/40 px-3 py-2 text-sm text-muted-foreground">This day is too old to change here. Ask the owner if something is wrong.</p>
          ) : null}

          {rows.length === 0 ? (
            <p className="rounded-2xl border border-dashed px-4 py-6 text-center text-sm text-muted-foreground">No working employees on this day.</p>
          ) : (
            <ul className="divide-y rounded-2xl border bg-card shadow-xs">
              {rows.map((r) => (
                <AttendanceRow key={r.employeeId} row={r} day={day} canEdit={canEdit && (isOwner || !r.salaryPaid)} future={future} />
              ))}
            </ul>
          )}
        </>
      )}
    </section>
  );
}

function AttendanceRow({ row, day, canEdit, future }: { row: AttendanceDayRow; day: string; canEdit: boolean; future: boolean }) {
  // Shows the tapped status at once; falls back to the saved one if saving fails.
  const [status, setStatus] = useOptimistic(row.status);
  const [pending, start] = useTransition();
  const [more, setMore] = useState(row.status === "HALF_DAY");

  const mark = (next: AttendanceStatus) => {
    if (next === status) return;
    start(async () => {
      setStatus(next);
      await saveMark(row.employeeId, day, next);
    });
  };

  // Holidays used this month, counting the tap not saved yet. A Sunday uses 2.
  const w = dayWeight(day);
  const used = row.holidaysUsed + (status === "HOLIDAY" && row.status !== "HOLIDAY" ? w : 0) - (row.status === "HOLIDAY" && status !== "HOLIDAY" ? w : 0);
  const noHolidayLeft = status !== "HOLIDAY" && used + w > row.holidaysAllowed;
  const holidayTitle = used < row.holidaysAllowed ? `A Sunday needs ${w} Holidays, only ${row.holidaysAllowed - used} left. Mark Absent instead.` : `All ${row.holidaysAllowed} paid Holidays this month are used. Mark Absent instead.`;
  const disabled = (s: AttendanceStatus) => !canEdit || (future && s !== "HOLIDAY") || (s === "HOLIDAY" && noHolidayLeft);
  const button = (s: AttendanceStatus, big: boolean) => (
    <button
      key={s}
      type="button"
      role="radio"
      aria-checked={status === s}
      disabled={disabled(s)}
      onClick={() => mark(s)}
      title={s === "HOLIDAY" && noHolidayLeft ? holidayTitle : undefined}
      className={cn(
        "rounded-lg border font-semibold transition-colors disabled:cursor-not-allowed disabled:opacity-40",
        big ? "min-h-12 px-2 text-sm sm:text-base" : "min-h-10 px-3 text-xs sm:text-sm",
        status === s ? ATTENDANCE_META[s].active : "bg-background hover:bg-muted",
      )}
    >
      {ATTENDANCE_META[s].label}
    </button>
  );

  return (
    <li className="flex flex-col gap-2 px-4 py-3 lg:flex-row lg:items-center lg:gap-4">
      <div className="min-w-0 flex-1">
        <p className="flex flex-wrap items-center gap-2">
          <Link href={`/employees/${row.employeeId}`} className="font-semibold hover:underline">
            {row.name}
          </Link>
          {pending ? <LoaderCircle className="size-4 animate-spin text-muted-foreground" /> : null}
          {!status && !future ? <span className="text-xs font-medium text-orange-700 dark:text-orange-400">Not marked</span> : null}
        </p>
        <p className="text-xs text-muted-foreground">
          {row.designation ?? "Staff"} ·{" "}
          <span className={cn("font-medium", used >= row.holidaysAllowed ? "text-sky-700 dark:text-sky-300" : "")}>
            Holidays this month: {used} of {row.holidaysAllowed} used
          </span>
          {w > 1 && noHolidayLeft && used < row.holidaysAllowed ? ` · only ${row.holidaysAllowed - used} left: not enough for a Sunday` : ""}
          {row.salaryPaid ? " · salary for this month paid" : ""}
        </p>
      </div>
      <div className="space-y-1.5 lg:w-[26rem]" role="radiogroup" aria-label={`Attendance for ${row.name}`}>
        <div className="grid grid-cols-3 gap-1.5">{MAIN.map((s) => button(s, true))}</div>
        {more || status === "HALF_DAY" ? (
          <div className="flex">{button("HALF_DAY", false)}</div>
        ) : (
          <button type="button" className="inline-flex min-h-8 items-center gap-1 text-xs font-medium text-muted-foreground hover:text-foreground" onClick={() => setMore(true)} disabled={!canEdit || future}>
            More <ChevronDown className="size-3.5" />
          </button>
        )}
      </div>
    </li>
  );
}

/* ---------- Shop closed (owner) ---------- */

function ShopClosedButton({ day, rows }: { day: string; rows: AttendanceDayRow[] }) {
  const [open, setOpen] = useState(false);
  const [note, setNote] = useState("");
  const [pending, start] = useTransition();
  const marked = rows.filter((r) => r.status);
  const save = () =>
    start(async () => {
      const res = await setShopClosedAction(day, note);
      if (!res.ok) {
        toast.error(res.error);
        return;
      }
      toast.success("Shop closed: paid for everyone", { description: res.data ? `${res.data} mark${res.data === 1 ? "" : "s"} removed` : undefined });
      setOpen(false);
    });
  return (
    <>
      <Button size="lg" variant="outline" className="h-11" onClick={() => setOpen(true)}>
        <Store /> Shop closed
      </Button>
      <AlertDialog open={open} onOpenChange={setOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Shop closed on {dayWithWeekday(day)}?</AlertDialogTitle>
            <AlertDialogDescription>
              The day is paid for everyone and uses nobody&apos;s Holiday.
              {marked.length ? ` What is already marked for ${marked.map((r) => r.name).join(", ")} will be removed.` : ""}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <Input className="h-11" value={note} onChange={(e) => setNote(e.target.value)} placeholder="Reason (optional), e.g. Diwali" maxLength={100} aria-label="Reason" />
          <AlertDialogFooter>
            <AlertDialogCancel disabled={pending}>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={save} disabled={pending}>
              {pending ? <LoaderCircle className="animate-spin" /> : null} Shop closed
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

function ShopClosedNote({ day, closed, isOwner }: { day: string; closed: NonNullable<AttendanceDayData["closed"]>; isOwner: boolean }) {
  const [pending, start] = useTransition();
  const reopen = () =>
    start(async () => {
      const res = await removeShopClosedAction(day);
      if (!res.ok) toast.error(res.error);
      else toast.success("Shop open again on this day: mark attendance as usual");
    });
  return (
    <div className="flex flex-wrap items-center gap-3 rounded-2xl border bg-muted/40 px-4 py-4">
      <Store className="size-5 text-muted-foreground" />
      <p className="min-w-0 flex-1 text-sm">
        <span className="font-semibold">Shop closed{closed.note ? `: ${closed.note}` : ""}.</span> Paid for everyone, uses nobody&apos;s Holiday. Nothing to mark.
        <span className="block text-xs text-muted-foreground">Marked by {closed.markedByName}</span>
      </p>
      {isOwner ? (
        <Button variant="outline" size="lg" className="h-11" onClick={reopen} disabled={pending}>
          {pending ? <LoaderCircle className="animate-spin" /> : null} Shop was open
        </Button>
      ) : null}
    </div>
  );
}

/* ---------- Month ---------- */

export function MonthPicker({ month, max }: { month: string; max: string }) {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const [pending, start] = useTransition();
  const setMonth = (value: string) => {
    const next = new URLSearchParams(params.toString());
    if (value) next.set("month", value);
    else next.delete("month");
    start(() => router.replace(`${pathname}?${next.toString()}`, { scroll: false }));
  };
  return (
    <span className="inline-flex items-center gap-2">
      <Input type="month" className="h-11 w-44" value={month} max={max} onChange={(e) => setMonth(e.target.value)} aria-label="Month" />
      {pending ? <LoaderCircle className="size-4 animate-spin text-muted-foreground" /> : null}
    </span>
  );
}

/** "Holidays 3 of 4 · 1 absent covered · 2 cut" */
function holidayLine(s: AttendanceSummary) {
  const parts = [
    `Holidays ${s.holidaysUsed} of ${s.holidaysAllowed}`,
    s.sundaysOff ? `${s.sundaysOff} Sunday${s.sundaysOff === 1 ? "" : "s"} off (×${SUNDAY_WEIGHT})` : null,
    s.absentCovered ? `${s.absentCovered} absent day${s.absentCovered === 1 ? "" : "s"} paid from Holidays left` : null,
    s.absentCut ? `${s.absentCut} absent day${s.absentCut === 1 ? "" : "s"} cut` : null,
    s.halfDay ? `${s.halfDay} half day${s.halfDay === 1 ? "" : "s"}` : null,
    s.holidaysOverLimit ? `${s.holidaysOverLimit} Holiday${s.holidaysOverLimit === 1 ? "" : "s"} over the limit cut` : null,
    s.extraDays ? `${s.extraDays} Holiday${s.extraDays === 1 ? "" : "s"} worked: paid extra` : null,
  ].filter(Boolean);
  return parts.join(" · ");
}

/**
 * The month grid: employees down the side, days across the top. Tap a box to change it.
 * The same rules as the day list apply (manager: last 7 days, not after the salary is paid).
 */
export function AttendanceMonthGrid({
  grid,
  today,
  managerFrom,
  maxDay,
  isOwner,
  currencySymbol,
}: {
  grid: AttendanceGrid;
  today: string;
  /** Earliest day the manager may change. */
  managerFrom: string;
  /** Furthest future day a Holiday may be added for. */
  maxDay: string;
  isOwner: boolean;
  currencySymbol: string;
}) {
  if (!grid.rows.length) return <p className="rounded-2xl border border-dashed px-4 py-6 text-center text-sm text-muted-foreground">No employees in {formatMonth(grid.month)}.</p>;
  const head = "px-2 py-2 text-right text-xs font-semibold whitespace-nowrap text-muted-foreground";
  const total = "px-2 py-2 text-right tabular-nums whitespace-nowrap";
  return (
    <div className="space-y-2">
      <div className="overflow-x-auto rounded-2xl border bg-card shadow-xs">
        <table className="text-sm">
          <thead className="border-b bg-muted/40">
            <tr>
              <th className="sticky left-0 z-10 min-w-36 bg-muted px-3 py-2 text-left text-xs font-semibold text-muted-foreground">Employee</th>
              {grid.days.map((d) => (
                <th key={d} className={cn("w-9 min-w-9 px-0 py-1 text-center text-[11px] font-medium", weekday(d) === "Sun" ? "text-sky-700 dark:text-sky-300" : "text-muted-foreground", d === today ? "bg-primary/10" : "")}>
                  <span className="block">{weekday(d).slice(0, 2)}</span>
                  <span className="block font-semibold tabular-nums">{Number(d.slice(8))}</span>
                </th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y">
            {grid.rows.map((row) => {
              const s = row.summary;
              return (
                <tr key={s.employeeId}>
                  <td className="sticky left-0 z-10 bg-card px-3 py-1.5">
                    <Link href={`/employees/${s.employeeId}?month=${grid.month}`} className="font-medium hover:underline">
                      {s.name}
                    </Link>
                    {row.salaryPaid ? <span className="block text-[11px] text-muted-foreground">Salary paid</span> : null}
                  </td>
                  {grid.days.map((d) => {
                    const closed = d in grid.closed;
                    const withShop = row.from !== null && d >= row.from && d <= row.to!;
                    const future = d > today;
                    const editable = withShop && !closed && d <= maxDay && (isOwner || (d >= managerFrom && !row.salaryPaid));
                    return (
                      <td key={d} className={cn("p-0.5 text-center", d === today ? "bg-primary/5" : "")}>
                        {closed ? (
                          <span className="flex h-8 items-center justify-center rounded text-[10px] font-medium text-muted-foreground" title={`Shop closed${grid.closed[d] ? `: ${grid.closed[d]}` : ""}`}>
                            Shut
                          </span>
                        ) : !withShop ? (
                          <span className="block h-8 rounded bg-muted/50" />
                        ) : (
                          <GridCell employeeId={s.employeeId} name={s.name} day={d} status={row.cells[d] ?? null} editable={editable} future={future} holidayFull={s.holidaysUsed + dayWeight(d) > s.holidaysAllowed} />
                        )}
                      </td>
                    );
                  })}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <p className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
        {ALL.map((s) => (
          <span key={s} className="inline-flex items-center gap-1">
            <span className={cn("inline-flex size-5 items-center justify-center rounded text-[11px] font-bold", ATTENDANCE_META[s].chip)}>{ATTENDANCE_META[s].short}</span> {ATTENDANCE_META[s].label}
          </span>
        ))}
        <span className="inline-flex items-center gap-1">
          <span className="inline-flex size-5 rounded border border-dashed border-orange-400 bg-orange-50 dark:bg-orange-500/10" /> Not marked
        </span>
        <span>Shut = shop closed (paid). A Sunday off counts {SUNDAY_WEIGHT} days. Tap a box to change it.</span>
      </p>

      <h3 className="pt-2 font-heading text-base">Month totals</h3>
      <div className="overflow-x-auto rounded-2xl border bg-card shadow-xs">
        <table className="w-full text-sm">
          <thead className="border-b bg-muted/40">
            <tr>
              <th className="px-3 py-2 text-left text-xs font-semibold text-muted-foreground">Employee</th>
              <th className={head}>Holidays used</th>
              <th className={head}>Absent</th>
              <th className={head}>Half days</th>
              <th className={head}>Days cut</th>
              <th className={head}>Holidays worked</th>
              <th className={head}>Not marked</th>
              {isOwner ? <th className={head}>Salary</th> : null}
              {isOwner ? <th className={head}>Cut</th> : null}
              {isOwner ? <th className={head}>Extra</th> : null}
              {isOwner ? <th className={head}>To pay</th> : null}
            </tr>
          </thead>
          <tbody className="divide-y">
            {grid.rows.map(({ summary: s }) => (
              <tr key={s.employeeId}>
                <td className="px-3 py-2">
                  <Link href={`/employees/${s.employeeId}?month=${grid.month}`} className="font-medium hover:underline">
                    {s.name}
                  </Link>
                </td>
                <td className={cn(total, s.holidaysUsed > s.holidaysAllowed ? "font-semibold text-destructive" : "")}>
                  {s.holidaysUsed} of {s.holidaysAllowed}
                </td>
                <td className={total}>
                  {s.absent || "—"}
                  {s.absentCovered ? <span className="block text-[11px] text-muted-foreground">{s.absentCovered} day{s.absentCovered === 1 ? "" : "s"} paid from Holidays left</span> : null}
                </td>
                <td className={total}>{s.halfDay || "—"}</td>
                <td className={cn(total, s.cutDays ? "font-semibold text-destructive" : "")}>{s.cutDays || "—"}</td>
                <td className={cn(total, s.extraDays ? "font-semibold text-emerald-700 dark:text-emerald-300" : "")}>
                  {s.monthOver ? s.extraDays || "—" : <span className="text-xs text-muted-foreground">after month end</span>}
                </td>
                <td className={cn(total, s.notMarked ? "font-semibold text-orange-700 dark:text-orange-400" : "")}>{s.notMarked || "—"}</td>
                {isOwner ? <td className={total}>{formatMoney(s.salaryForMonth, currencySymbol)}</td> : null}
                {isOwner ? <td className={cn(total, "text-destructive")}>{toPaise(s.deduction) > 0 ? `− ${formatMoney(s.deduction, currencySymbol)}` : "—"}</td> : null}
                {isOwner ? <td className={cn(total, "text-emerald-700 dark:text-emerald-300")}>{toPaise(s.extraPay) > 0 ? `+ ${formatMoney(s.extraPay, currencySymbol)}` : "—"}</td> : null}
                {isOwner ? <td className={cn(total, "font-semibold")}>{s.toPay ? formatMoney(s.toPay, currencySymbol) : "—"}</td> : null}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {isOwner ? <p className="text-xs text-muted-foreground">To pay is before advances. Holidays worked are paid only after the month ends.</p> : null}
    </div>
  );
}

function GridCell({ employeeId, name, day, status: saved, editable, future, holidayFull }: { employeeId: string; name: string; day: string; status: AttendanceStatus | null; editable: boolean; future: boolean; holidayFull: boolean }) {
  const [status, setStatus] = useOptimistic(saved);
  const [pending, start] = useTransition();
  const mark = (next: AttendanceStatus) =>
    start(async () => {
      setStatus(next);
      await saveMark(employeeId, day, next);
    });
  const box = cn(
    "flex h-8 w-full items-center justify-center rounded text-xs font-bold",
    status ? ATTENDANCE_META[status].chip : future ? "text-muted-foreground/40" : "border border-dashed border-orange-400 bg-orange-50 text-orange-700 dark:bg-orange-500/10 dark:text-orange-300",
    pending ? "opacity-50" : "",
  );
  const text = status ? ATTENDANCE_META[status].short : future ? "·" : "?";
  if (!editable) return <span className={box}>{text}</span>;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger render={<button type="button" className={cn(box, "hover:ring-2 hover:ring-primary/40")} aria-label={`${name}, ${dayWithWeekday(day)}: ${status ? ATTENDANCE_META[status].label : "not marked"}`} />}>{text}</DropdownMenuTrigger>
      <DropdownMenuContent align="center">
        {ALL.map((s) => (
          <DropdownMenuItem key={s} disabled={s === status || (future && s !== "HOLIDAY") || (s === "HOLIDAY" && holidayFull && status !== "HOLIDAY")} onClick={() => mark(s)}>
            <span className={cn("inline-flex size-5 items-center justify-center rounded text-[11px] font-bold", ATTENDANCE_META[s].chip)}>{ATTENDANCE_META[s].short}</span>
            {ATTENDANCE_META[s].label}
            {s === "HOLIDAY" && holidayFull && status !== "HOLIDAY" ? <span className="text-xs text-muted-foreground">({isSundayParam(day) ? `Sunday needs ${SUNDAY_WEIGHT}` : "all used"})</span> : null}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/* ---------- One employee's month (employee page) ---------- */

export function EmployeeAttendance({
  summary,
  records,
  closedDays,
  month,
  maxMonth,
  isOwner,
  currencySymbol,
}: {
  summary: AttendanceSummary;
  records: AttendanceRecordDTO[];
  closedDays: string[];
  month: string;
  maxMonth: string;
  isOwner: boolean;
  currencySymbol: string;
}) {
  const tiles = [
    { label: "Present", value: summary.present },
    { label: "Holidays used", value: `${summary.holidaysUsed} of ${summary.holidaysAllowed}` },
    { label: "Absent", value: summary.absent },
    { label: "Half day", value: summary.halfDay },
    { label: "Holidays worked", value: summary.monthOver ? summary.extraDays : "—" },
  ];
  const offDays = records.filter((r) => r.status !== "PRESENT");
  return (
    <section className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="font-heading text-lg">Attendance · {formatMonth(month)}</h2>
        <MonthPicker month={month} max={maxMonth} />
      </div>
      <div className="grid grid-cols-3 gap-2 sm:grid-cols-5">
        {tiles.map((t) => (
          <div key={t.label} className="rounded-2xl border bg-card p-3 shadow-xs">
            <p className="text-xs text-muted-foreground">{t.label}</p>
            <p className="mt-1 text-xl font-semibold tabular-nums">{t.value}</p>
          </div>
        ))}
      </div>
      <p className="rounded-lg border bg-muted/40 px-3 py-2 text-sm">
        <span className="font-medium">
          {isOwner
            ? `Pay cut: ${summary.cutDays ? `${summary.cutDays} day${summary.cutDays === 1 ? "" : "s"} × ${formatMoney(summary.perDay, currencySymbol)} = − ${formatMoney(summary.deduction, currencySymbol)}` : "none"}${
                summary.extraDays ? ` · Holidays worked: + ${formatMoney(summary.extraPay, currencySymbol)}` : ""
              }`
            : `Days cut from pay: ${summary.cutDays || "none"}`}
        </span>
        <span className="block text-xs text-muted-foreground">
          {holidayLine(summary)}. {summary.holidaysAllowed} paid Holiday{summary.holidaysAllowed === 1 ? "" : "s"} this month
          {summary.holidaysAllowed < PAID_HOLIDAYS_PER_MONTH ? ` (1 per full week: ${summary.daysWithShop} of ${summary.daysInMonth} days with the shop)` : ""}. A Sunday off counts {SUNDAY_WEIGHT} days. Absent days use the Holidays left first; Holidays still left are paid extra after the month ends.
          {isOwner ? ` One day = salary ÷ ${summary.daysInMonth} days in ${formatMonth(month)}.` : ""}
          {summary.notMarked ? ` ${summary.notMarked} day${summary.notMarked === 1 ? " is" : "s are"} not marked: the salary waits until ${summary.notMarked === 1 ? "it is" : "they are"} marked.` : ""}
        </span>
      </p>
      {offDays.length || closedDays.length ? (
        <ul className="divide-y rounded-2xl border bg-card shadow-xs">
          {[...offDays.map((r) => ({ date: r.date, node: <StatusChip status={r.status} />, by: r.markedByName })), ...closedDays.map((d) => ({ date: d, node: <span className="text-xs font-semibold text-muted-foreground uppercase">Shop closed</span>, by: null }))]
            .sort((a, b) => b.date.localeCompare(a.date))
            .map((r) => (
              <li key={r.date} className="flex flex-wrap items-center gap-2 px-4 py-2.5 text-sm">
                <span className="w-32 shrink-0 tabular-nums">{dayWithWeekday(r.date)}</span>
                {r.node}
                {r.by ? <span className="text-xs text-muted-foreground">by {r.by}</span> : null}
              </li>
            ))}
        </ul>
      ) : (
        <p className="rounded-2xl border border-dashed px-4 py-4 text-center text-sm text-muted-foreground">
          {records.length ? "Present on every marked day." : `No attendance marked in ${formatMonth(month)}.`}
        </p>
      )}
    </section>
  );
}
