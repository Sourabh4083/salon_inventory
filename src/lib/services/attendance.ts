import { prisma } from "@/lib/db";
import type { Prisma } from "@/generated/prisma/client";
import type { AttendanceStatus, HolidayWeekChoice } from "@/generated/prisma/enums";
import { AppError } from "@/lib/errors";
import { can } from "@/lib/permissions";
import { recordAudit } from "@/lib/services/audit";
import { fromPaise, toPaise } from "@/lib/money";
import { monthRange, startOfDay, toDateParam, toMonthParam } from "@/lib/dates";
import { addDaysInZone, addMonthsInZone, zonedParts } from "@/lib/timezone";
import { formatDate } from "@/lib/format";
import type { SessionUser } from "@/lib/auth/session";
import type { AttendanceMarkData } from "@/lib/validation/schemas";

/**
 * Daily attendance. The manager marks each employee Present, Absent, Half day,
 * Holiday or Leave. Pay rules (the owner's):
 *  - one day's pay is the monthly salary ÷ the number of days in that month;
 *  - Absent is cut, a Half day cuts half a day;
 *  - one Holiday per week (Monday–Sunday), on any day the employee picks, is free;
 *  - Leave is cut unless the owner marks it paid.
 * Holiday and Leave may be added ahead of time. A day nobody marked is shown as
 * "not marked" and is not cut.
 *
 * A week worked without a Holiday (all 7 days Present or Half day) is the owner's to
 * decide: Pay extra (one more day's pay, in the month the week's Sunday falls in) or
 * Save Holiday (one more Holiday to take in a later week, within 3 months).
 */

/** How long a saved Holiday can be used, counted from the Sunday of the week it was saved in. */
export const SAVED_HOLIDAY_MONTHS = 3;

/** Statuses that count as working that day, for "worked the whole week without a Holiday". */
const WORKED: ReadonlySet<AttendanceStatus> = new Set(["PRESENT", "HALF_DAY"]);

/** How far back the manager may mark or change; older days are the owner's. */
export const MANAGER_BACKDATE_DAYS = 6;
/** How far ahead a Holiday or Leave may be added. */
export const PLAN_AHEAD_DAYS = 60;

export type AttendanceDayRow = {
  employeeId: string;
  name: string;
  designation: string | null;
  attendanceId: string | null;
  status: AttendanceStatus | null;
  leavePaid: boolean | null;
  markedByName: string | null;
  /** Another day this week already marked Holiday ("2026-09-29"), if any. */
  holidayOn: string | null;
  /** Saved Holidays this person could use on this day for a second Holiday in the week. */
  savedHolidays: number;
};

/** A Monday–Sunday week worked without a Holiday. */
export type WorkedWeek = {
  /** Monday, "2026-11-02". */
  weekStart: string;
  /** Sunday, "2026-11-08". */
  weekEnd: string;
  /** The owner's choice; null = not decided yet (neither paid nor saved). */
  choice: HolidayWeekChoice | null;
  /** SAVE only: the day the saved Holiday was taken. */
  usedOn: string | null;
  /** SAVE only: the last day it can be taken. */
  expiresOn: string | null;
};

/** A saved Holiday not used yet. */
export type SavedHolidayDTO = { weekStart: string; weekEnd: string; expiresOn: string };

export type AttendanceRecordDTO = {
  id: string;
  /** "2026-09-29" */
  date: string;
  status: AttendanceStatus;
  leavePaid: boolean | null;
  markedByName: string;
};

export type AttendanceSummary = {
  employeeId: string;
  name: string;
  designation: string | null;
  monthlySalary: string | null;
  /** Days of the month that count so far (after joining, up to today). */
  days: number;
  /** Days in the calendar month: one day's pay is salary ÷ this. */
  daysInMonth: number;
  present: number;
  halfDay: number;
  holiday: number;
  leavePaid: number;
  leaveUnpaid: number;
  /** Leave the owner has not decided on yet; cut until they do. */
  leavePending: number;
  absent: number;
  notMarked: number;
  /** Days of pay cut (half days count 0.5). */
  cutDays: number;
  perDay: string | null;
  deduction: string;
  /** Weeks worked without a Holiday whose Sunday is in this month. */
  workedWeeks: WorkedWeek[];
  /** Of those, the weeks the owner chose to pay. */
  extraPayWeeks: number;
  /** One day's pay for each of them. */
  extraPay: string;
};

function assertCanMark(actor: SessionUser) {
  if (!can(actor.role, "attendance.mark")) throw new AppError("You cannot mark attendance.", "FORBIDDEN");
}

function assertOwner(actor: SessionUser) {
  if (!can(actor.role, "employee.manage")) throw new AppError("Only the owner can decide whether a leave is paid.", "FORBIDDEN");
}

/** Monday of the week this day falls in (the salon's zone). */
export function weekStart(day: Date): Date {
  const p = zonedParts(day);
  const dow = new Date(Date.UTC(p.year, p.month - 1, p.day)).getUTCDay(); // 0 = Sunday
  return addDaysInZone(day, -((dow + 6) % 7));
}

/** Holiday and Leave can be planned ahead; the rest only for today or earlier. */
export const PLANNABLE: ReadonlySet<AttendanceStatus> = new Set(["HOLIDAY", "LEAVE"]);

/** Checks the day can be marked with this status by this person. Returns the day's midnight. */
function checkDay(date: Date, status: AttendanceStatus, actor: SessionUser, now: Date): Date {
  const day = startOfDay(date);
  const today = startOfDay(now);
  if (day > today) {
    if (!PLANNABLE.has(status)) throw new AppError("Only Holiday or Leave can be added for a future day.");
    if (day > addDaysInZone(today, PLAN_AHEAD_DAYS)) throw new AppError(`Holiday or Leave can be added up to ${PLAN_AHEAD_DAYS} days ahead.`);
  }
  if (!can(actor.role, "employee.manage") && day < addDaysInZone(today, -MANAGER_BACKDATE_DAYS)) {
    throw new AppError(`You can mark only the last ${MANAGER_BACKDATE_DAYS + 1} days. Ask the owner to change older days.`, "FORBIDDEN");
  }
  return day;
}

function joinedBy(day: Date) {
  return { OR: [{ joinedAt: null }, { joinedAt: { lt: addDaysInZone(day, 1) } }] };
}

/* ---------- Queries ---------- */

/** Everyone working on this day, with what is marked for them. */
export async function getDayAttendance(date: Date, actor: SessionUser): Promise<AttendanceDayRow[]> {
  assertCanMark(actor);
  const day = startOfDay(date);
  const ws = weekStart(day);
  const [employees, records, holidays] = await Promise.all([
    prisma.employee.findMany({ where: { isActive: true, ...joinedBy(day) }, orderBy: { name: "asc" }, select: { id: true, name: true, designation: true } }),
    prisma.attendance.findMany({ where: { date: day }, include: { markedBy: { select: { name: true } } } }),
    prisma.attendance.findMany({ where: { status: "HOLIDAY", date: { gte: ws, lt: addDaysInZone(ws, 7) }, NOT: { date: day } }, select: { employeeId: true, date: true } }),
  ]);
  const byEmployee = new Map(records.map((r) => [r.employeeId, r]));
  const holidayBy = new Map(holidays.map((h) => [h.employeeId, toDateParam(h.date)]));
  const saved = await savedHolidaysAvailable(prisma, employees.map((e) => e.id), day);
  return employees.map((e) => {
    const r = byEmployee.get(e.id);
    return {
      employeeId: e.id,
      name: e.name,
      designation: e.designation,
      attendanceId: r?.id ?? null,
      status: r?.status ?? null,
      leavePaid: r?.leavePaid ?? null,
      markedByName: r?.markedBy.name ?? null,
      holidayOn: holidayBy.get(e.id) ?? null,
      savedHolidays: saved.get(e.id)?.length ?? 0,
    };
  });
}

/* ---------- Weeks worked without a Holiday ---------- */

/** Last day a Holiday saved in the week starting on this Monday can be taken. */
export function savedHolidayExpiry(weekStartDay: Date): Date {
  return addMonthsInZone(addDaysInZone(weekStartDay, 6), SAVED_HOLIDAY_MONTHS);
}

type Db = Prisma.TransactionClient | typeof prisma;

/**
 * Saved Holidays each employee could take on this day: saved in an earlier week, not
 * used yet and not run out. Oldest first, so the one closest to running out is used first.
 */
async function savedHolidaysAvailable(db: Db, employeeIds: string[], day: Date): Promise<Map<string, { id: string; weekStart: Date }[]>> {
  const out = new Map<string, { id: string; weekStart: Date }[]>();
  if (!employeeIds.length) return out;
  const rows = await db.holidayWeek.findMany({
    where: { employeeId: { in: employeeIds }, choice: "SAVE", usedBy: { is: null }, weekStart: { lt: weekStart(day) } },
    orderBy: { weekStart: "asc" },
    select: { id: true, employeeId: true, weekStart: true },
  });
  for (const r of rows) {
    if (savedHolidayExpiry(r.weekStart) < day) continue;
    const list = out.get(r.employeeId) ?? [];
    list.push({ id: r.id, weekStart: r.weekStart });
    out.set(r.employeeId, list);
  }
  return out;
}

/** Mondays of the weeks whose Sunday falls between these two days. */
function mondaysEndingBetween(from: Date, to: Date): { first: Date; last: Date } {
  const first = weekStart(from);
  let last = weekStart(to);
  if (addDaysInZone(last, 6) > startOfDay(to)) last = addDaysInZone(last, -7);
  return { first, last };
}

type EmploymentDates = { id: string; joinedAt: Date | null; leftAt: Date | null };

/**
 * Weeks (Monday `first` to Monday `last`) each employee worked all 7 days, Present or
 * Half day, with what the owner chose. A week counts once it is over, and only if the
 * person was with the shop the whole week.
 */
async function workedWeeks(employees: EmploymentDates[], first: Date, last: Date, now: Date): Promise<Map<string, WorkedWeek[]>> {
  const out = new Map<string, WorkedWeek[]>();
  if (!employees.length || last < first) return out;
  const ids = employees.map((e) => e.id);
  const today = startOfDay(now);
  const [records, decisions] = await Promise.all([
    prisma.attendance.findMany({ where: { employeeId: { in: ids }, date: { gte: first, lte: addDaysInZone(last, 6) } }, select: { employeeId: true, date: true, status: true } }),
    prisma.holidayWeek.findMany({ where: { employeeId: { in: ids }, weekStart: { gte: first, lte: last } }, include: { usedBy: { select: { date: true } } } }),
  ]);
  const worked = new Set(records.filter((r) => WORKED.has(r.status)).map((r) => `${r.employeeId}|${toDateParam(r.date)}`));
  const decided = new Map(decisions.map((d) => [`${d.employeeId}|${toDateParam(d.weekStart)}`, d]));
  for (const e of employees) {
    const weeks: WorkedWeek[] = [];
    for (let monday = first; monday <= last; monday = addDaysInZone(monday, 7)) {
      const sunday = addDaysInZone(monday, 6);
      if (sunday >= today) break;
      if (e.joinedAt && startOfDay(e.joinedAt) > monday) continue;
      if (e.leftAt && startOfDay(e.leftAt) < sunday) continue;
      let all = true;
      for (let i = 0; i < 7 && all; i++) all = worked.has(`${e.id}|${toDateParam(addDaysInZone(monday, i))}`);
      if (!all) continue;
      const d = decided.get(`${e.id}|${toDateParam(monday)}`);
      weeks.push({
        weekStart: toDateParam(monday),
        weekEnd: toDateParam(sunday),
        choice: d?.choice ?? null,
        usedOn: d?.usedBy ? toDateParam(d.usedBy.date) : null,
        expiresOn: d?.choice === "SAVE" ? toDateParam(savedHolidayExpiry(monday)) : null,
      });
    }
    if (weeks.length) out.set(e.id, weeks);
  }
  return out;
}

/** Weeks worked without a Holiday whose Sunday is in this month. */
function workedWeeksInMonth(employees: EmploymentDates[], month: string, now: Date) {
  const range = monthRange(month);
  const { first, last } = mondaysEndingBetween(range.from, range.to);
  return workedWeeks(employees, first, last, now);
}

export type PendingHolidayWeekDTO = { employeeId: string; name: string; weekStart: string; weekEnd: string };

/** Owner: weeks worked without a Holiday (Sunday in this month or last) not decided yet. */
export async function pendingHolidayWeeks(actor: SessionUser, now = new Date()): Promise<PendingHolidayWeekDTO[]> {
  assertOwner(actor);
  const today = startOfDay(now);
  const from = monthRange(toMonthParam(addMonthsInZone(monthRange(toMonthParam(now)).from, -1))).from;
  const { first, last } = mondaysEndingBetween(from, addDaysInZone(today, -1));
  const employees = await prisma.employee.findMany({
    where: { AND: [joinedBy(addDaysInZone(last, 6)), { OR: [{ isActive: true }, { leftAt: { gte: first } }] }] },
    orderBy: { name: "asc" },
    select: { id: true, name: true, joinedAt: true, leftAt: true },
  });
  const weeks = await workedWeeks(employees, first, last, now);
  return employees.flatMap((e) =>
    (weeks.get(e.id) ?? []).filter((w) => w.choice === null).map((w) => ({ employeeId: e.id, name: e.name, weekStart: w.weekStart, weekEnd: w.weekEnd })),
  );
}

/** Saved Holidays an employee can still take, oldest first. */
export async function savedHolidaysFor(employeeId: string, actor: SessionUser, now = new Date()): Promise<SavedHolidayDTO[]> {
  assertCanMark(actor);
  const list = (await savedHolidaysAvailable(prisma, [employeeId], startOfDay(now))).get(employeeId) ?? [];
  return list.map((s) => ({ weekStart: toDateParam(s.weekStart), weekEnd: toDateParam(addDaysInZone(s.weekStart, 6)), expiresOn: toDateParam(savedHolidayExpiry(s.weekStart)) }));
}

type EmployeeForSummary = { id: string; name: string; designation: string | null; monthlySalary: { toString(): string } | null; joinedAt: Date | null; leftAt: Date | null };
type RecordForSummary = { employeeId: string; date: Date; status: AttendanceStatus; leavePaid: boolean | null };

/** The span of the month that counts for this person: after joining, before leaving, not in the future. */
function countedSpan(e: EmployeeForSummary, month: string, now: Date): { from: Date; to: Date; days: number } {
  const range = monthRange(month);
  let from = range.from;
  let to = startOfDay(range.to);
  const today = startOfDay(now);
  if (to > today) to = today;
  if (e.joinedAt && startOfDay(e.joinedAt) > from) from = startOfDay(e.joinedAt);
  if (e.leftAt && startOfDay(e.leftAt) < to) to = startOfDay(e.leftAt);
  let days = 0;
  for (let d = from; d <= to; d = addDaysInZone(d, 1)) days++;
  return { from, to, days };
}

/** 28–31: the last day of the month. */
export function daysInMonth(month: string): number {
  return zonedParts(monthRange(month).to).day;
}

function summarise(e: EmployeeForSummary, records: RecordForSummary[], weeks: WorkedWeek[], month: string, now: Date): AttendanceSummary {
  const s = { present: 0, halfDay: 0, holiday: 0, leavePaid: 0, leaveUnpaid: 0, leavePending: 0, absent: 0 };
  for (const r of records) {
    if (r.status === "PRESENT") s.present++;
    else if (r.status === "HALF_DAY") s.halfDay++;
    else if (r.status === "HOLIDAY") s.holiday++;
    else if (r.status === "ABSENT") s.absent++;
    else if (r.leavePaid === true) s.leavePaid++;
    else if (r.leavePaid === false) s.leaveUnpaid++;
    else s.leavePending++;
  }
  // Holiday/Leave planned later in the month count towards the cut, not towards "marked so far".
  const span = countedSpan(e, month, now);
  const markedSoFar = records.filter((r) => r.date >= span.from && r.date <= span.to).length;
  const monthDays = daysInMonth(month);
  // In half days, so a half day stays exact.
  const cutHalves = 2 * (s.absent + s.leaveUnpaid + s.leavePending) + s.halfDay;
  const salary = e.monthlySalary ? toPaise(e.monthlySalary.toString()) : null;
  const deduction = salary === null ? 0 : Math.min(salary, Math.round((salary * cutHalves) / (2 * monthDays)));
  const extraPayWeeks = weeks.filter((w) => w.choice === "PAY").length;
  const extraPay = salary === null ? 0 : Math.round((salary * extraPayWeeks) / monthDays);
  return {
    employeeId: e.id,
    name: e.name,
    designation: e.designation,
    monthlySalary: salary === null ? null : fromPaise(salary),
    days: span.days,
    daysInMonth: monthDays,
    ...s,
    notMarked: Math.max(0, span.days - markedSoFar),
    cutDays: cutHalves / 2,
    perDay: salary === null ? null : fromPaise(Math.round(salary / monthDays)),
    deduction: fromPaise(deduction),
    workedWeeks: weeks,
    extraPayWeeks,
    extraPay: fromPaise(extraPay),
  };
}

const summaryEmployeeSelect = { id: true, name: true, designation: true, monthlySalary: true, joinedAt: true, leftAt: true } as const;

/** Salaries are owner-only: for anyone else the summary counts the days but carries no money. */
function forViewer<E extends EmployeeForSummary>(e: E, actor: SessionUser): E {
  return can(actor.role, "employee.manage") ? e : { ...e, monthlySalary: null };
}

/** Month totals for everyone working (plus anyone with attendance that month). */
export async function attendanceSummaries(month: string, actor: SessionUser, now = new Date()): Promise<AttendanceSummary[]> {
  assertCanMark(actor);
  const range = monthRange(month);
  const records = await prisma.attendance.findMany({ where: { date: { gte: range.from, lte: range.to } }, select: { employeeId: true, date: true, status: true, leavePaid: true } });
  const withRecords = [...new Set(records.map((r) => r.employeeId))];
  const employees = await prisma.employee.findMany({
    where: { OR: [{ isActive: true, ...joinedBy(range.to) }, { id: { in: withRecords } }] },
    orderBy: { name: "asc" },
    select: summaryEmployeeSelect,
  });
  const weeks = await workedWeeksInMonth(employees, month, now);
  return employees.map((e) =>
    summarise(
      forViewer(e, actor),
      records.filter((r) => r.employeeId === e.id),
      weeks.get(e.id) ?? [],
      month,
      now,
    ),
  );
}

/** One employee's month: totals and each marked day (newest first). */
export async function employeeAttendanceMonth(
  employeeId: string,
  month: string,
  actor: SessionUser,
  now = new Date(),
): Promise<{ summary: AttendanceSummary; records: AttendanceRecordDTO[] } | null> {
  assertCanMark(actor);
  const range = monthRange(month);
  const [employee, records] = await Promise.all([
    prisma.employee.findUnique({ where: { id: employeeId }, select: summaryEmployeeSelect }),
    prisma.attendance.findMany({ where: { employeeId, date: { gte: range.from, lte: range.to } }, orderBy: { date: "desc" }, include: { markedBy: { select: { name: true } } } }),
  ]);
  if (!employee) return null;
  const weeks = await workedWeeksInMonth([employee], month, now);
  return {
    summary: summarise(forViewer(employee, actor), records, weeks.get(employee.id) ?? [], month, now),
    records: records.map((r) => ({ id: r.id, date: toDateParam(r.date), status: r.status, leavePaid: r.leavePaid, markedByName: r.markedBy.name })),
  };
}

export type MonthPayChanges = { cutDays: number; deduction: string; extraPayWeeks: number; extraPay: string };

/** Owner: the month's pay cut and extra pay for one employee (pre-fills the salary payment). */
export async function absenceCutForMonth(employeeId: string, month: string, actor: SessionUser): Promise<MonthPayChanges> {
  assertOwner(actor);
  const data = await employeeAttendanceMonth(employeeId, month, actor);
  return {
    cutDays: data?.summary.cutDays ?? 0,
    deduction: data?.summary.deduction ?? "0.00",
    extraPayWeeks: data?.summary.extraPayWeeks ?? 0,
    extraPay: data?.summary.extraPay ?? "0.00",
  };
}

export type StaffPayRow = { employeeId: string; name: string; days: number; cutDays: number; holidayWeeksPaid: number; amount: string };
export type StaffPay = { total: string; staff: StaffPayRow[] };

/**
 * Owner's reports: what the staff cost over a period, by the same pay rules. Every day
 * an employee was with the shop counts one day's pay, less that day's cut. Days still
 * to come are left out.
 */
export async function staffPayForRange(range: { from: Date; to: Date }, now = new Date()): Promise<StaffPay> {
  const from = startOfDay(range.from);
  const today = startOfDay(now);
  const to = startOfDay(range.to) > today ? today : startOfDay(range.to);
  if (from > to) return { total: "0.00", staff: [] };
  const [employees, records] = await Promise.all([
    prisma.employee.findMany({
      where: { monthlySalary: { not: null }, AND: [joinedBy(to), { OR: [{ isActive: true }, { leftAt: { gte: from } }] }] },
      orderBy: { name: "asc" },
      select: summaryEmployeeSelect,
    }),
    prisma.attendance.findMany({ where: { date: { gte: from, lte: to } }, select: { employeeId: true, date: true, status: true, leavePaid: true } }),
  ]);
  // Weeks worked without a Holiday that the owner chose to pay count on their Sunday.
  const span = mondaysEndingBetween(from, to);
  const weeks = await workedWeeks(employees, span.first, span.last, now);
  const marked = new Map(records.map((r) => [`${r.employeeId}|${toDateParam(r.date)}`, r]));
  let total = 0;
  const staff: StaffPayRow[] = [];
  for (const e of employees) {
    const salary = toPaise(e.monthlySalary!.toString());
    const start = e.joinedAt && startOfDay(e.joinedAt) > from ? startOfDay(e.joinedAt) : from;
    const end = e.leftAt && startOfDay(e.leftAt) < to ? startOfDay(e.leftAt) : to;
    // Paid half days per month, so each month is divided by its own length.
    const paidHalves = new Map<string, number>();
    let days = 0;
    let cutHalves = 0;
    for (let d = start; d <= end; d = addDaysInZone(d, 1)) {
      const r = marked.get(`${e.id}|${toDateParam(d)}`);
      const cut = !r ? 0 : r.status === "ABSENT" || (r.status === "LEAVE" && r.leavePaid !== true) ? 2 : r.status === "HALF_DAY" ? 1 : 0;
      const month = toMonthParam(d);
      paidHalves.set(month, (paidHalves.get(month) ?? 0) + 2 - cut);
      days++;
      cutHalves += cut;
    }
    if (days === 0) continue;
    let paise = 0;
    for (const [month, halves] of paidHalves) paise += Math.round((salary * halves) / (2 * daysInMonth(month)));
    const paidWeeks = (weeks.get(e.id) ?? []).filter((w) => w.choice === "PAY");
    for (const w of paidWeeks) paise += Math.round(salary / daysInMonth(w.weekEnd.slice(0, 7)));
    total += paise;
    staff.push({ employeeId: e.id, name: e.name, days, cutDays: cutHalves / 2, holidayWeeksPaid: paidWeeks.length, amount: fromPaise(paise) });
  }
  return { total: fromPaise(total), staff };
}

export type PendingLeaveDTO ={ id: string; employeeId: string; name: string; date: string; markedByName: string };

/** Owner: leaves nobody has decided on yet, oldest first. */
export async function pendingLeaves(actor: SessionUser): Promise<PendingLeaveDTO[]> {
  assertOwner(actor);
  const rows = await prisma.attendance.findMany({
    where: { status: "LEAVE", leavePaid: null },
    orderBy: { date: "asc" },
    include: { employee: { select: { name: true } }, markedBy: { select: { name: true } } },
    take: 100,
  });
  return rows.map((r) => ({ id: r.id, employeeId: r.employeeId, name: r.employee.name, date: toDateParam(r.date), markedByName: r.markedBy.name }));
}

/* ---------- Mutations ---------- */

const STATUS_TEXT: Record<AttendanceStatus, string> = { PRESENT: "present", HALF_DAY: "half day", HOLIDAY: "holiday", LEAVE: "leave", ABSENT: "absent" };

export async function markAttendance(input: AttendanceMarkData, actor: SessionUser, now = new Date()): Promise<void> {
  assertCanMark(actor);
  const day = checkDay(input.date, input.status, actor, now);
  await prisma.$transaction(async (tx) => {
    const employee = await tx.employee.findUnique({ where: { id: input.employeeId }, select: { name: true, isActive: true, joinedAt: true } });
    if (!employee || !employee.isActive) throw new AppError("Employee not found.", "NOT_FOUND");
    if (employee.joinedAt && startOfDay(employee.joinedAt) > day) throw new AppError(`${employee.name} had not joined yet on ${formatDate(day)}.`);

    const existing = await tx.attendance.findUnique({ where: { employeeId_date: { employeeId: input.employeeId, date: day } } });
    const ws = weekStart(day);

    // A second Holiday in a week uses up a saved Holiday from an earlier week.
    let savedHolidayId: string | null = null;
    if (input.status === "HOLIDAY") {
      const other = await tx.attendance.findFirst({
        where: { employeeId: input.employeeId, status: "HOLIDAY", date: { gte: ws, lt: addDaysInZone(ws, 7) }, NOT: { date: day } },
      });
      if (other) {
        if (existing?.status === "HOLIDAY" && existing.savedHolidayId) savedHolidayId = existing.savedHolidayId;
        else {
          const saved = (await savedHolidaysAvailable(tx, [input.employeeId], day)).get(input.employeeId)?.[0];
          if (!saved) throw new AppError(`${employee.name} already has a holiday this week (${formatDate(other.date)}) and no saved Holiday to use. Mark Leave or Absent instead.`);
          savedHolidayId = saved.id;
        }
      }
    }

    // A day off in a week the owner already decided on means it is no longer a full week worked.
    let undecided = "";
    if (!WORKED.has(input.status)) {
      const decision = await tx.holidayWeek.findUnique({ where: { employeeId_weekStart: { employeeId: input.employeeId, weekStart: ws } }, include: { usedBy: { select: { date: true } } } });
      if (decision?.usedBy) {
        throw new AppError(`${employee.name} worked the whole week of ${formatDate(ws)} and already took that saved Holiday on ${formatDate(decision.usedBy.date)}. Change that day first.`);
      }
      if (decision) {
        await tx.holidayWeek.delete({ where: { id: decision.id } });
        undecided = `; the week of ${formatDate(ws)} is no longer a full week worked (was ${decision.choice === "PAY" ? "paid extra" : "saved as a Holiday"})`;
      }
    }

    // Changing to or from Leave resets the owner's paid/unpaid decision.
    const leavePaid = input.status === "LEAVE" && existing?.status === "LEAVE" ? existing.leavePaid : null;
    await tx.attendance.upsert({
      where: { employeeId_date: { employeeId: input.employeeId, date: day } },
      create: { employeeId: input.employeeId, date: day, status: input.status, leavePaid, savedHolidayId, markedById: actor.id },
      update: { status: input.status, leavePaid, savedHolidayId, markedById: actor.id },
    });
    await recordAudit(tx, {
      action: "ATTENDANCE_MARKED",
      entityType: "Employee",
      entityId: input.employeeId,
      summary: `${employee.name}: ${STATUS_TEXT[input.status]}${savedHolidayId ? " (saved Holiday)" : ""} on ${formatDate(day)}${existing && existing.status !== input.status ? ` (was ${STATUS_TEXT[existing.status]})` : ""}${undecided}`,
      actorId: actor.id,
    });
  });
}

/** "All present": everyone not yet marked on this day becomes Present. Returns how many were marked. */
export async function markAllPresent(date: Date, actor: SessionUser, now = new Date()): Promise<number> {
  assertCanMark(actor);
  const day = checkDay(date, "PRESENT", actor, now);
  return prisma.$transaction(async (tx) => {
    const employees = await tx.employee.findMany({ where: { isActive: true, ...joinedBy(day), attendance: { none: { date: day } } }, select: { id: true } });
    if (!employees.length) return 0;
    const { count } = await tx.attendance.createMany({
      data: employees.map((e) => ({ employeeId: e.id, date: day, status: "PRESENT" as const, markedById: actor.id })),
      skipDuplicates: true,
    });
    await recordAudit(tx, {
      action: "ATTENDANCE_MARKED",
      entityType: "Employee",
      summary: `Marked ${count} employee${count === 1 ? "" : "s"} present on ${formatDate(day)}`,
      actorId: actor.id,
    });
    return count;
  });
}

/** Owner: for a week worked without a Holiday, pay one extra day or save the Holiday for later. */
export async function decideHolidayWeek(employeeId: string, weekStartDay: Date, choice: HolidayWeekChoice, actor: SessionUser, now = new Date()): Promise<void> {
  assertOwner(actor);
  const monday = startOfDay(weekStartDay);
  if (toDateParam(weekStart(monday)) !== toDateParam(monday)) throw new AppError("Pick the Monday the week starts on.");
  const employee = await prisma.employee.findUnique({ where: { id: employeeId }, select: { id: true, name: true, joinedAt: true, leftAt: true } });
  if (!employee) throw new AppError("Employee not found.", "NOT_FOUND");
  const week = (await workedWeeks([employee], monday, monday, now)).get(employee.id)?.[0];
  if (!week) throw new AppError(`${employee.name} did not work every day of the week of ${formatDate(monday)} (or the week is not over yet).`);
  if (week.choice === choice) return;
  if (week.usedOn) throw new AppError(`${employee.name} already took this saved Holiday on ${formatDate(week.usedOn)}. Change that day first.`);

  await prisma.$transaction(async (tx) => {
    await tx.holidayWeek.upsert({
      where: { employeeId_weekStart: { employeeId, weekStart: monday } },
      create: { employeeId, weekStart: monday, choice, decidedById: actor.id },
      update: { choice, decidedById: actor.id },
    });
    await recordAudit(tx, {
      action: "HOLIDAY_WEEK_DECIDED",
      entityType: "Employee",
      entityId: employeeId,
      summary: `${employee.name}: worked ${formatDate(monday)} – ${formatDate(addDaysInZone(monday, 6))} without a Holiday: ${choice === "PAY" ? "one extra day's pay" : "Holiday saved for later"}`,
      actorId: actor.id,
    });
  });
}

export async function decideLeave(attendanceId: string, paid: boolean, actor: SessionUser): Promise<void> {
  assertOwner(actor);
  await prisma.$transaction(async (tx) => {
    const record = await tx.attendance.findUnique({ where: { id: attendanceId }, include: { employee: { select: { name: true } } } });
    if (!record || record.status !== "LEAVE") throw new AppError("That day is not marked as leave.", "NOT_FOUND");
    await tx.attendance.update({ where: { id: attendanceId }, data: { leavePaid: paid } });
    await recordAudit(tx, {
      action: "LEAVE_DECIDED",
      entityType: "Employee",
      entityId: record.employeeId,
      summary: `${record.employee.name}: leave on ${formatDate(record.date)} is ${paid ? "paid" : "unpaid"}`,
      actorId: actor.id,
    });
  });
}

