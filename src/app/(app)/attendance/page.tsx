import type { Metadata } from "next";
import Link from "next/link";
import { Suspense } from "react";
import { CalendarDays, Sheet } from "lucide-react";
import { requirePermissionPage } from "@/lib/auth/guards";
import { can } from "@/lib/permissions";
import { getSettings } from "@/lib/services/settings";
import { MANAGER_BACKDATE_DAYS, PLAN_AHEAD_DAYS, attendanceGrid, getDayAttendance, unmarkedDays } from "@/lib/services/attendance";
import { formatMonth, isMonthParam, monthRange, parseDateParam, startOfDay, toDateParam, toMonthParam } from "@/lib/dates";
import { addDaysInZone, addMonthsInZone } from "@/lib/timezone";
import { PageHeader } from "@/components/app/page-header";
import { AttendanceDay, AttendanceMonthGrid, MonthPicker, UnmarkedDays } from "@/components/app/attendance";
import { cn } from "@/lib/utils";

export const metadata: Metadata = { title: "Attendance" };

export default async function AttendancePage({ searchParams }: { searchParams: Promise<{ view?: string; date?: string; month?: string }> }) {
  const user = await requirePermissionPage("attendance.mark");
  const params = await searchParams;
  const isOwner = can(user.role, "employee.manage");
  const monthView = params.view === "month";
  const today = startOfDay(new Date());
  const maxDay = addDaysInZone(today, PLAN_AHEAD_DAYS);

  const tabClass = (active: boolean) =>
    cn(
      "inline-flex min-h-10 items-center gap-2 rounded-lg px-3 text-sm font-medium transition-colors",
      active ? "bg-background text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground",
    );

  const header = (
    <>
      <PageHeader
        title="Attendance"
        description="Mark Present, Holiday or Absent each day. 4 paid Holidays each month, taken on any day. A Sunday off counts double: a Sunday Holiday uses 2, an Absent Sunday cuts 2 days, a Sunday Half day cuts a full day. Absent days use the Holidays left first; Holidays still left at month end are paid extra. Half day cuts half a day."
      />
      <nav aria-label="Attendance views" className="inline-flex rounded-xl bg-muted p-1">
        <Link href="/attendance" className={tabClass(!monthView)} aria-current={!monthView ? "page" : undefined}>
          <CalendarDays className="size-4" /> Mark day
        </Link>
        <Link href="/attendance?view=month" className={tabClass(monthView)} aria-current={monthView ? "page" : undefined}>
          <Sheet className="size-4" /> Month
        </Link>
      </nav>
    </>
  );

  // Past days of this month and last month that someone was not marked on.
  const unmarkedFrom = monthRange(toMonthParam(addMonthsInZone(monthRange(toMonthParam(today)).from, -1))).from;
  const unmarkedPromise = unmarkedDays(unmarkedFrom, addDaysInZone(today, -1), user);

  if (monthView) {
    const maxMonth = toMonthParam(maxDay);
    const month = isMonthParam(params.month) && params.month <= maxMonth ? params.month : toMonthParam();
    const [settings, grid, unmarked] = await Promise.all([getSettings(), attendanceGrid(month, user), unmarkedPromise]);
    return (
      <div className="space-y-5">
        {header}
        <UnmarkedDays days={unmarked} />
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="font-heading text-lg">{formatMonth(month)}</h2>
          <Suspense>
            <MonthPicker month={month} max={maxMonth} />
          </Suspense>
        </div>
        <AttendanceMonthGrid
          grid={grid}
          today={toDateParam(today)}
          managerFrom={toDateParam(addDaysInZone(today, -MANAGER_BACKDATE_DAYS))}
          maxDay={toDateParam(maxDay)}
          isOwner={isOwner}
          currencySymbol={settings.currencySymbol}
        />
      </div>
    );
  }

  const picked = parseDateParam(params.date);
  const day = picked && picked <= maxDay ? picked : today;
  const [data, unmarked] = await Promise.all([getDayAttendance(day, user), unmarkedPromise]);
  const canEdit = isOwner || day >= addDaysInZone(today, -MANAGER_BACKDATE_DAYS);
  const next = addDaysInZone(day, 1);

  return (
    <div className="space-y-5">
      {header}
      <UnmarkedDays days={unmarked} />
      <AttendanceDay
        day={toDateParam(day)}
        today={toDateParam(today)}
        prevDay={toDateParam(addDaysInZone(day, -1))}
        nextDay={next <= maxDay ? toDateParam(next) : null}
        maxDay={toDateParam(maxDay)}
        data={data}
        canEdit={canEdit}
        isOwner={isOwner}
      />
    </div>
  );
}
