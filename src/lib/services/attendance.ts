import { prisma } from "@/lib/db";
import type { Prisma } from "@/generated/prisma/client";
import type { AttendanceStatus } from "@/generated/prisma/enums";
import { AppError } from "@/lib/errors";
import { can } from "@/lib/permissions";
import { recordAudit } from "@/lib/services/audit";
import { fromPaise, toPaise } from "@/lib/money";
import { formatMonth, monthRange, startOfDay, toDateParam, toMonthParam } from "@/lib/dates";
import { addDaysInZone, zonedParts } from "@/lib/timezone";
import { formatDate } from "@/lib/format";
import { SUNDAY_WEIGHT, paidHolidaysFor } from "@/lib/attendance-rules";
import type { SessionUser } from "@/lib/auth/session";
import type { AttendanceMarkData } from "@/lib/validation/schemas";

/**
 * Daily attendance. The manager marks each employee Present, Holiday, Absent or Half day.
 * Pay rules (the owner's, 2026-12-04, Holidays and Sundays 2026-12-05):
 *  - one day's pay is the monthly salary ÷ the number of days in that month;
 *  - 4 paid Holidays every month (PAID_HOLIDAYS_PER_MONTH), taken on any day. Someone who
 *    joined or left mid-month gets 1 per full week with the shop (6 days earn none). No more
 *    can be marked; Holidays taken beyond that (e.g. by someone who then left early) are cut;
 *  - Sunday is the shop's important day, so a Sunday off counts double (SUNDAY_WEIGHT): a
 *    Holiday on a Sunday uses 2 Holidays, an Absent Sunday uses 2 Holidays left or cuts
 *    2 days' pay, and a Half day on a Sunday cuts a whole day;
 *  - Absent days use up the Holidays still left first; only the rest are cut;
 *  - Holidays still left when the month is over are paid extra, one day's pay each;
 *  - a Half day cuts half a day and never uses a Holiday;
 *  - a day the whole shop is closed (Sunday too) is paid for everyone and uses nobody's Holiday;
 *  - someone who joined or left mid-month is paid only for the days with the shop.
 * A month's salary can be paid only once the month is over and every day is marked.
 * After that, only the owner can change that month's attendance.
 */

/** How far back the manager may mark or change; older days are the owner's. */
export const MANAGER_BACKDATE_DAYS = 6;
/** How far ahead a Holiday (or a shop closed day) may be added. */
export const PLAN_AHEAD_DAYS = 60;
/** Only a Holiday can be added for a future day. */
export const PLANNABLE: ReadonlySet<AttendanceStatus> = new Set(["HOLIDAY"]);

type Db = Prisma.TransactionClient | typeof prisma;

export type AttendanceDayRow = {
  employeeId: string;
  name: string;
  designation: string | null;
  attendanceId: string | null;
  status: AttendanceStatus | null;
  markedByName: string | null;
  /** Holidays used in this day's month (a Sunday uses 2), and how many are paid. */
  holidaysUsed: number;
  holidaysAllowed: number;
  /** The salary for this day's month is already paid: only the owner can change it. */
  salaryPaid: boolean;
};

export type ShopClosedDTO = { date: string; note: string | null; markedByName: string };

export type AttendanceDay = { closed: ShopClosedDTO | null; rows: AttendanceDayRow[] };

export type AttendanceRecordDTO = {
  id: string;
  /** "2026-09-29" */
  date: string;
  status: AttendanceStatus;
  markedByName: string;
};

export type AttendanceSummary = {
  employeeId: string;
  name: string;
  designation: string | null;
  monthlySalary: string | null;
  /** Days of the month that count so far (with the shop, up to today). */
  days: number;
  /** Days in the calendar month: one day's pay is salary ÷ this. */
  daysInMonth: number;
  /** Days of the month the person is with the shop (joining day to leaving day), future days included. */
  daysWithShop: number;
  /** Salary for those days, before any cut: the full salary for a whole month, less for someone who joined or left mid-month. */
  salaryForMonth: string | null;
  present: number;
  halfDay: number;
  holiday: number;
  absent: number;
  /** Days the whole shop was closed (paid, not a Holiday). */
  closedDays: number;
  /** Past days (and today) with the shop that nobody marked, oldest first ("2026-12-04"). */
  notMarkedDays: string[];
  notMarked: number;
  /** Paid Holidays this month: 4, or 1 per full week with the shop for someone who joined or left mid-month. */
  holidaysAllowed: number;
  /** Holidays used: one per Holiday marked, two for a Holiday on a Sunday. */
  holidaysUsed: number;
  /** Allowed − used; negative only for old months marked before the limit existed. */
  holidaysLeft: number;
  /** Days of Absent paid from the Holidays left, not cut (an Absent Sunday counts 2). */
  absentCovered: number;
  /** Days of Absent cut (an Absent Sunday counts 2). */
  absentCut: number;
  /** Sundays off (Holiday, Absent or Half day): each counts double. */
  sundaysOff: number;
  /** Holidays over the limit (old data only), cut like Absent. */
  holidaysOverLimit: number;
  /** Days of pay cut (half days count 0.5). */
  cutDays: number;
  perDay: string | null;
  deduction: string;
  /** The month is over for this person (it ended, or they left): Holidays worked are paid only then. */
  monthOver: boolean;
  /** Holidays not taken and not used by Absent days: paid extra once the month is over. */
  extraDays: number;
  extraPay: string;
  /** Salary for the days with the shop − cut + extra pay (before advances). null = no salary set. */
  toPay: string | null;
};

function assertCanMark(actor: SessionUser) {
  if (!can(actor.role, "attendance.mark")) throw new AppError("You cannot mark attendance.", "FORBIDDEN");
}

function isOwner(actor: SessionUser) {
  return can(actor.role, "employee.manage");
}

function assertOwner(actor: SessionUser) {
  if (!isOwner(actor)) throw new AppError("Only the owner can do this.", "FORBIDDEN");
}

/* ---------- Day helpers ---------- */

/** 28–31: the last day of the month. */
export function daysInMonth(month: string): number {
  return zonedParts(monthRange(month).to).day;
}

function isSunday(day: Date): boolean {
  const p = zonedParts(day);
  return new Date(Date.UTC(p.year, p.month - 1, p.day)).getUTCDay() === 0;
}

/** Days from `from` to `to` (both midnights, inclusive). */
function eachDay(from: Date, to: Date): Date[] {
  const out: Date[] = [];
  for (let d = from; d <= to; d = addDaysInZone(d, 1)) out.push(d);
  return out;
}

/** How many days a day off on this day counts for: 2 on a Sunday, else 1. */
export function offDayWeight(day: Date): number {
  return isSunday(day) ? SUNDAY_WEIGHT : 1;
}

/** Paid Holidays in a whole month. */
export function holidaysInMonth(month: string): number {
  return paidHolidaysFor(daysInMonth(month), daysInMonth(month));
}

/** Checks the day can be marked with this status by this person. Returns the day's midnight. */
function checkDay(date: Date, status: AttendanceStatus, actor: SessionUser, now: Date): Date {
  const day = startOfDay(date);
  const today = startOfDay(now);
  if (day > today) {
    if (!PLANNABLE.has(status)) throw new AppError("Only a Holiday can be added for a future day.");
    if (day > addDaysInZone(today, PLAN_AHEAD_DAYS)) throw new AppError(`A Holiday can be added up to ${PLAN_AHEAD_DAYS} days ahead.`);
  }
  checkBackdate(day, actor, today);
  return day;
}

function checkBackdate(day: Date, actor: SessionUser, today: Date) {
  if (!isOwner(actor) && day < addDaysInZone(today, -MANAGER_BACKDATE_DAYS)) {
    throw new AppError(`You can mark only the last ${MANAGER_BACKDATE_DAYS + 1} days. Ask the owner to change older days.`, "FORBIDDEN");
  }
}

function joinedBy(day: Date) {
  return { OR: [{ joinedAt: null }, { joinedAt: { lt: addDaysInZone(day, 1) } }] };
}

/** Employees with the shop at some point between these days (working now, or left on/after `from`). */
function withShopBetween(from: Date, to: Date) {
  return { AND: [joinedBy(to), { OR: [{ isActive: true }, { leftAt: { gte: from } }] }] };
}

async function closedDaysBetween(db: Db, from: Date, to: Date): Promise<Set<string>> {
  const rows = await db.shopClosedDay.findMany({ where: { date: { gte: startOfDay(from), lte: to } }, select: { date: true } });
  return new Set(rows.map((r) => toDateParam(r.date)));
}

/** Employees (of these) whose salary for this month is already paid. */
async function paidEmployees(db: Db, employeeIds: string[], month: string): Promise<Set<string>> {
  if (!employeeIds.length) return new Set();
  const rows = await db.salaryPayment.findMany({ where: { employeeId: { in: employeeIds }, periodMonth: month }, select: { employeeId: true }, distinct: ["employeeId"] });
  return new Set(rows.map((r) => r.employeeId));
}

/* ---------- Month spans ---------- */

type Employment = { joinedAt: Date | null; leftAt: Date | null };

/** The span of the month this person is with the shop: from the joining day to the leaving day. */
function employedSpan(e: Employment, month: string): { from: Date; to: Date; days: number } {
  const range = monthRange(month);
  let from = range.from;
  let to = startOfDay(range.to);
  if (e.joinedAt && startOfDay(e.joinedAt) > from) from = startOfDay(e.joinedAt);
  if (e.leftAt && startOfDay(e.leftAt) < to) to = startOfDay(e.leftAt);
  return { from, to, days: from <= to ? eachDay(from, to).length : 0 };
}

/** Paid Holidays this person gets in this month: 4, or 1 per full week for part of the month. */
export function holidaysAllowedFor(e: Employment, month: string): number {
  return paidHolidaysFor(employedSpan(e, month).days, daysInMonth(month));
}

/* ---------- Summary (all the pay rules) ---------- */

type EmployeeForSummary = { id: string; name: string; designation: string | null; monthlySalary: { toString(): string } | null; joinedAt: Date | null; leftAt: Date | null };
type RecordForSummary = { employeeId: string; date: Date; status: AttendanceStatus };

function summarise(e: EmployeeForSummary, allRecords: RecordForSummary[], closed: Set<string>, month: string, now: Date): AttendanceSummary {
  const today = startOfDay(now);
  // Days before joining or after leaving are not paid at all, so nothing marked on them counts.
  const employed = employedSpan(e, month);
  const records = allRecords.filter((r) => r.date >= employed.from && r.date <= employed.to && !closed.has(toDateParam(r.date)));
  const s = { present: 0, halfDay: 0, holiday: 0, absent: 0 };
  // Weighted: a Sunday off counts SUNDAY_WEIGHT days.
  let holidaysUsed = 0;
  let absentDays = 0;
  let halfDayHalves = 0;
  let sundaysOff = 0;
  for (const r of records) {
    const w = offDayWeight(r.date);
    if (r.status !== "PRESENT" && isSunday(r.date)) sundaysOff++;
    if (r.status === "PRESENT") s.present++;
    else if (r.status === "HALF_DAY") {
      s.halfDay++;
      halfDayHalves += w;
    } else if (r.status === "HOLIDAY") {
      s.holiday++;
      holidaysUsed += w;
    } else {
      s.absent++;
      absentDays += w;
    }
  }

  // Days so far: with the shop, up to today. A Holiday planned later in the month already counts as used.
  const soFar = employed.days ? eachDay(employed.from, employed.to > today ? today : employed.to) : [];
  const marked = new Set(records.map((r) => toDateParam(r.date)));
  const notMarkedDays = soFar.map(toDateParam).filter((d) => !marked.has(d) && !closed.has(d));
  const closedDays = employed.days ? eachDay(employed.from, employed.to).filter((d) => closed.has(toDateParam(d))).length : 0;

  const monthDays = daysInMonth(month);
  const holidaysAllowed = paidHolidaysFor(employed.days, monthDays);
  const holidaysLeft = holidaysAllowed - holidaysUsed;
  const absentCovered = Math.min(absentDays, Math.max(0, holidaysLeft));
  const holidaysOverLimit = Math.max(0, -holidaysLeft);
  const monthOver = employed.days > 0 && employed.to < today;
  const extraDays = monthOver ? Math.max(0, holidaysLeft - absentDays) : 0;

  // In half days, so a half day stays exact.
  const cutHalves = 2 * (absentDays - absentCovered) + halfDayHalves + 2 * holidaysOverLimit;
  const salary = e.monthlySalary ? toPaise(e.monthlySalary.toString()) : null;
  const salaryForMonth = salary === null ? null : Math.round((salary * employed.days) / monthDays);
  const deduction = salary === null || salaryForMonth === null ? 0 : Math.min(salaryForMonth, Math.round((salary * cutHalves) / (2 * monthDays)));
  const extraPay = salary === null ? 0 : Math.round((salary * extraDays) / monthDays);

  return {
    employeeId: e.id,
    name: e.name,
    designation: e.designation,
    monthlySalary: salary === null ? null : fromPaise(salary),
    days: soFar.length,
    daysInMonth: monthDays,
    daysWithShop: employed.days,
    salaryForMonth: salaryForMonth === null ? null : fromPaise(salaryForMonth),
    ...s,
    closedDays,
    notMarkedDays,
    notMarked: notMarkedDays.length,
    holidaysAllowed,
    holidaysUsed,
    holidaysLeft,
    absentCovered,
    absentCut: absentDays - absentCovered,
    sundaysOff,
    holidaysOverLimit,
    cutDays: cutHalves / 2,
    perDay: salary === null ? null : fromPaise(Math.round(salary / monthDays)),
    deduction: fromPaise(deduction),
    monthOver,
    extraDays,
    extraPay: fromPaise(extraPay),
    toPay: salaryForMonth === null ? null : fromPaise(salaryForMonth - deduction + extraPay),
  };
}

const summaryEmployeeSelect = { id: true, name: true, designation: true, monthlySalary: true, joinedAt: true, leftAt: true } as const;

/** Salaries are owner-only: for anyone else the summary counts the days but carries no money. */
function forViewer<E extends EmployeeForSummary>(e: E, actor: SessionUser): E {
  return isOwner(actor) ? e : { ...e, monthlySalary: null };
}

/* ---------- Queries ---------- */

/** Everyone working on this day, with what is marked for them, and whether the shop was closed. */
export async function getDayAttendance(date: Date, actor: SessionUser): Promise<AttendanceDay> {
  assertCanMark(actor);
  const day = startOfDay(date);
  const month = toMonthParam(day);
  const range = monthRange(month);
  const [employees, records, monthHolidays, closed] = await Promise.all([
    prisma.employee.findMany({ where: { isActive: true, ...joinedBy(day) }, orderBy: { name: "asc" }, select: { id: true, name: true, designation: true, joinedAt: true, leftAt: true } }),
    prisma.attendance.findMany({ where: { date: day }, include: { markedBy: { select: { name: true } } } }),
    prisma.attendance.findMany({ where: { status: "HOLIDAY", date: { gte: range.from, lte: range.to } }, select: { employeeId: true, date: true } }),
    prisma.shopClosedDay.findUnique({ where: { date: day }, include: { markedBy: { select: { name: true } } } }),
  ]);
  const byEmployee = new Map(records.map((r) => [r.employeeId, r]));
  // Holidays used per person (a Sunday uses 2).
  const holidays = new Map<string, number>();
  for (const h of monthHolidays) holidays.set(h.employeeId, (holidays.get(h.employeeId) ?? 0) + offDayWeight(h.date));
  const paid = await paidEmployees(prisma, employees.map((e) => e.id), month);
  return {
    closed: closed ? { date: toDateParam(closed.date), note: closed.note, markedByName: closed.markedBy.name } : null,
    rows: employees.map((e) => {
      const r = byEmployee.get(e.id);
      return {
        employeeId: e.id,
        name: e.name,
        designation: e.designation,
        attendanceId: r?.id ?? null,
        status: r?.status ?? null,
        markedByName: r?.markedBy.name ?? null,
        holidaysUsed: holidays.get(e.id) ?? 0,
        holidaysAllowed: holidaysAllowedFor(e, month),
        salaryPaid: paid.has(e.id),
      };
    }),
  };
}

/** Month totals for everyone working (plus anyone with attendance that month). */
export async function attendanceSummaries(month: string, actor: SessionUser, now = new Date()): Promise<AttendanceSummary[]> {
  assertCanMark(actor);
  const range = monthRange(month);
  const [records, closed] = await Promise.all([
    prisma.attendance.findMany({ where: { date: { gte: range.from, lte: range.to } }, select: { employeeId: true, date: true, status: true } }),
    closedDaysBetween(prisma, range.from, range.to),
  ]);
  const withRecords = [...new Set(records.map((r) => r.employeeId))];
  const employees = await prisma.employee.findMany({
    where: { OR: [withShopBetween(range.from, range.to), { id: { in: withRecords } }] },
    orderBy: { name: "asc" },
    select: summaryEmployeeSelect,
  });
  return employees.map((e) =>
    summarise(
      forViewer(e, actor),
      records.filter((r) => r.employeeId === e.id),
      closed,
      month,
      now,
    ),
  );
}

export type AttendanceGridRow = {
  summary: AttendanceSummary;
  /** Status by day ("2026-12-04"); unmarked days are missing. */
  cells: Record<string, AttendanceStatus>;
  /** First and last day with the shop this month; days outside are greyed out. */
  from: string | null;
  to: string | null;
  salaryPaid: boolean;
};

export type AttendanceGrid = {
  month: string;
  /** Every day of the month. */
  days: string[];
  closed: Record<string, string | null>;
  rows: AttendanceGridRow[];
};

/** The month grid: every employee × every day, with the month totals. */
export async function attendanceGrid(month: string, actor: SessionUser, now = new Date()): Promise<AttendanceGrid> {
  assertCanMark(actor);
  const range = monthRange(month);
  const [records, closedRows] = await Promise.all([
    prisma.attendance.findMany({ where: { date: { gte: range.from, lte: range.to } }, select: { employeeId: true, date: true, status: true } }),
    prisma.shopClosedDay.findMany({ where: { date: { gte: range.from, lte: range.to } }, select: { date: true, note: true } }),
  ]);
  const closed = new Set(closedRows.map((c) => toDateParam(c.date)));
  const withRecords = [...new Set(records.map((r) => r.employeeId))];
  const employees = await prisma.employee.findMany({
    where: { OR: [withShopBetween(range.from, range.to), { id: { in: withRecords } }] },
    orderBy: { name: "asc" },
    select: summaryEmployeeSelect,
  });
  const paid = await paidEmployees(prisma, employees.map((e) => e.id), month);
  return {
    month,
    days: eachDay(range.from, startOfDay(range.to)).map(toDateParam),
    closed: Object.fromEntries(closedRows.map((c) => [toDateParam(c.date), c.note])),
    rows: employees.map((e) => {
      const mine = records.filter((r) => r.employeeId === e.id);
      const span = employedSpan(e, month);
      return {
        summary: summarise(forViewer(e, actor), mine, closed, month, now),
        cells: Object.fromEntries(mine.map((r) => [toDateParam(r.date), r.status])),
        from: span.days ? toDateParam(span.from) : null,
        to: span.days ? toDateParam(span.to) : null,
        salaryPaid: paid.has(e.id),
      };
    }),
  };
}

export type UnmarkedDay = { date: string; people: { employeeId: string; name: string }[] };

/** Past days (newest first) on which someone with the shop was not marked. The shop's closed days are skipped. */
export async function unmarkedDays(from: Date, to: Date, actor: SessionUser): Promise<UnmarkedDay[]> {
  assertCanMark(actor);
  const start = startOfDay(from);
  const end = startOfDay(to);
  if (start > end) return [];
  const [employees, records, closed] = await Promise.all([
    prisma.employee.findMany({ where: withShopBetween(start, end), orderBy: { name: "asc" }, select: { id: true, name: true, joinedAt: true, leftAt: true } }),
    prisma.attendance.findMany({ where: { date: { gte: start, lte: end } }, select: { employeeId: true, date: true } }),
    closedDaysBetween(prisma, start, end),
  ]);
  const marked = new Set(records.map((r) => `${r.employeeId}|${toDateParam(r.date)}`));
  const out: UnmarkedDay[] = [];
  for (const d of eachDay(start, end).reverse()) {
    const key = toDateParam(d);
    if (closed.has(key)) continue;
    const people = employees
      .filter((e) => (!e.joinedAt || startOfDay(e.joinedAt) <= d) && (!e.leftAt || startOfDay(e.leftAt) >= d) && !marked.has(`${e.id}|${key}`))
      .map((e) => ({ employeeId: e.id, name: e.name }));
    if (people.length) out.push({ date: key, people });
  }
  return out;
}

/** One employee's month: totals, each marked day (newest first), and what was paid for it. */
export async function employeeAttendanceMonth(
  employeeId: string,
  month: string,
  actor: SessionUser,
  now = new Date(),
): Promise<{ summary: AttendanceSummary; records: AttendanceRecordDTO[]; closedDays: string[]; paid: string | null } | null> {
  assertCanMark(actor);
  const range = monthRange(month);
  const [employee, records, closedRows, payments] = await Promise.all([
    prisma.employee.findUnique({ where: { id: employeeId }, select: summaryEmployeeSelect }),
    prisma.attendance.findMany({ where: { employeeId, date: { gte: range.from, lte: range.to } }, orderBy: { date: "desc" }, include: { markedBy: { select: { name: true } } } }),
    prisma.shopClosedDay.findMany({ where: { date: { gte: range.from, lte: range.to } }, orderBy: { date: "desc" }, select: { date: true } }),
    isOwner(actor) ? prisma.salaryPayment.findMany({ where: { employeeId, periodMonth: month }, select: { amount: true, advanceDeducted: true } }) : Promise.resolve([]),
  ]);
  if (!employee) return null;
  const closed = new Set(closedRows.map((c) => toDateParam(c.date)));
  // Paid for the month's work = what was handed over + the advances taken off it.
  const paid = payments.length ? payments.reduce((sum, p) => sum + toPaise(p.amount.toString()) + toPaise(p.advanceDeducted?.toString() ?? "0"), 0) : null;
  return {
    summary: summarise(forViewer(employee, actor), records, closed, month, now),
    records: records.map((r) => ({ id: r.id, date: toDateParam(r.date), status: r.status, markedByName: r.markedBy.name })),
    closedDays: [...closed],
    paid: paid === null ? null : fromPaise(paid),
  };
}

export type MonthPayChanges = {
  /** Salary for the days with the shop (null = no salary set). */
  salaryForMonth: string | null;
  daysWithShop: number;
  daysInMonth: number;
  cutDays: number;
  deduction: string;
  absentCut: number;
  absentCovered: number;
  halfDay: number;
  holidaysAllowed: number;
  holidaysUsed: number;
  extraDays: number;
  extraPay: string;
  monthOver: boolean;
  notMarkedDays: string[];
};

/** Owner: the month's salary, pay cut and extra pay for one employee (pre-fills the salary payment). */
export async function absenceCutForMonth(employeeId: string, month: string, actor: SessionUser, now = new Date()): Promise<MonthPayChanges> {
  assertOwner(actor);
  const data = await employeeAttendanceMonth(employeeId, month, actor, now);
  if (!data) throw new AppError("Employee not found.", "NOT_FOUND");
  const s = data.summary;
  return {
    salaryForMonth: s.salaryForMonth,
    daysWithShop: s.daysWithShop,
    daysInMonth: s.daysInMonth,
    cutDays: s.cutDays,
    deduction: s.deduction,
    absentCut: s.absentCut,
    absentCovered: s.absentCovered,
    halfDay: s.halfDay,
    holidaysAllowed: s.holidaysAllowed,
    holidaysUsed: s.holidaysUsed,
    extraDays: s.extraDays,
    extraPay: s.extraPay,
    monthOver: s.monthOver,
    notMarkedDays: s.notMarkedDays,
  };
}

/** "4, 9, 17 Dec" */
function listDays(days: string[]): string {
  if (!days.length) return "";
  const month = formatDate(days[0]).replace(/^\d+ /, "").replace(/ \d{4}$/, "");
  const shown = days.slice(0, 8).map((d) => Number(d.slice(8)));
  return `${shown.join(", ")}${days.length > shown.length ? ` and ${days.length - shown.length} more` : ""} ${month}`;
}

/**
 * Refuses a month's salary until the month is over and every day of it is marked.
 * Called by the salary payment before it is saved.
 */
export async function assertMonthReadyForSalary(db: Db, employeeId: string, month: string, now = new Date()): Promise<void> {
  const range = monthRange(month);
  const employee = await db.employee.findUnique({ where: { id: employeeId }, select: summaryEmployeeSelect });
  if (!employee) throw new AppError("Employee not found.", "NOT_FOUND");
  const span = employedSpan(employee, month);
  if (!span.days) return;
  const today = startOfDay(now);
  if (span.to >= today) throw new AppError(`${formatMonth(month)} isn't over yet. Pay the salary after the month ends.`);
  const [records, closed] = await Promise.all([
    db.attendance.findMany({ where: { employeeId, date: { gte: range.from, lte: range.to } }, select: { employeeId: true, date: true, status: true } }),
    closedDaysBetween(db, range.from, range.to),
  ]);
  const s = summarise(employee, records, closed, month, now);
  if (s.notMarked) {
    throw new AppError(`${s.notMarked} day${s.notMarked === 1 ? "" : "s"} not marked for ${employee.name}: ${listDays(s.notMarkedDays)}. Mark ${s.notMarked === 1 ? "it" : "them"} first.`);
  }
}

export type StaffPayRow = { employeeId: string; name: string; days: number; cutDays: number; holidaysWorked: number; amount: string };
export type StaffPay = { total: string; staff: StaffPayRow[] };

/**
 * Owner's reports: what the staff cost over a period, by the same pay rules. Every day
 * an employee was with the shop counts one day's pay; Absent cuts a day and a Half day
 * half a day, on the day (double on a Sunday). On the last day of a month that is over, the Holidays left
 * (allowed − taken) are added back, so a whole month matches the salary. Days still
 * to come are left out.
 */
export async function staffPayForRange(range: { from: Date; to: Date }, now = new Date()): Promise<StaffPay> {
  const from = startOfDay(range.from);
  const today = startOfDay(now);
  const to = startOfDay(range.to) > today ? today : startOfDay(range.to);
  if (from > to) return { total: "0.00", staff: [] };
  // Whole months, so each month's Holidays can be counted.
  const monthsFrom = monthRange(toMonthParam(from)).from;
  const monthsTo = monthRange(toMonthParam(to)).to;
  const [employees, records, closed] = await Promise.all([
    prisma.employee.findMany({
      where: { monthlySalary: { not: null }, ...withShopBetween(from, to) },
      orderBy: { name: "asc" },
      select: summaryEmployeeSelect,
    }),
    prisma.attendance.findMany({ where: { date: { gte: monthsFrom, lte: monthsTo } }, select: { employeeId: true, date: true, status: true } }),
    closedDaysBetween(prisma, monthsFrom, monthsTo),
  ]);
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
    for (const d of start <= end ? eachDay(start, end) : []) {
      const key = toDateParam(d);
      const r = closed.has(key) ? undefined : marked.get(`${e.id}|${key}`);
      // A Sunday off cuts double.
      const cut = (!r ? 0 : r.status === "ABSENT" ? 2 : r.status === "HALF_DAY" ? 1 : 0) * offDayWeight(d);
      const month = toMonthParam(d);
      paidHalves.set(month, (paidHalves.get(month) ?? 0) + 2 - cut);
      days++;
      cutHalves += cut;
    }
    if (days === 0) continue;
    let paise = 0;
    let holidaysWorked = 0;
    for (const [month, halves] of paidHalves) {
      paise += Math.round((salary * halves) / (2 * daysInMonth(month)));
      // The month's Holidays left are settled on its last day with the shop, once that day is over.
      const span = employedSpan(e, month);
      if (span.to >= start && span.to <= end && span.to < today) {
        // Days off in the span, weighted (a Sunday counts 2).
        const weighted = (status: AttendanceStatus) =>
          records
            .filter((r) => r.employeeId === e.id && r.status === status && r.date >= span.from && r.date <= span.to && !closed.has(toDateParam(r.date)))
            .reduce((n, r) => n + offDayWeight(r.date), 0);
        const left = holidaysAllowedFor(e, month) - weighted("HOLIDAY");
        paise += Math.round((salary * left) / daysInMonth(month));
        const absent = weighted("ABSENT");
        holidaysWorked += Math.max(0, left - absent);
        cutHalves -= 2 * Math.min(absent, Math.max(0, left));
        cutHalves += 2 * Math.max(0, -left);
      }
    }
    total += paise;
    staff.push({ employeeId: e.id, name: e.name, days, cutDays: cutHalves / 2, holidaysWorked, amount: fromPaise(paise) });
  }
  return { total: fromPaise(total), staff };
}

/* ---------- Mutations ---------- */

const STATUS_TEXT: Record<AttendanceStatus, string> = { PRESENT: "present", HALF_DAY: "half day", HOLIDAY: "holiday", ABSENT: "absent" };

/** Refuses a non-owner changing a month whose salary is already paid. */
async function checkSalaryNotPaid(db: Db, employeeId: string, name: string, day: Date, actor: SessionUser) {
  if (isOwner(actor)) return;
  const month = toMonthParam(day);
  if ((await paidEmployees(db, [employeeId], month)).size) {
    throw new AppError(`${name}'s salary for ${formatMonth(month)} is already paid. Ask the owner to change it.`, "FORBIDDEN");
  }
}

export async function markAttendance(input: AttendanceMarkData, actor: SessionUser, now = new Date()): Promise<void> {
  assertCanMark(actor);
  const day = checkDay(input.date, input.status, actor, now);
  await prisma.$transaction(async (tx) => {
    const employee = await tx.employee.findUnique({ where: { id: input.employeeId }, select: { name: true, isActive: true, joinedAt: true, leftAt: true } });
    if (!employee || !employee.isActive) throw new AppError("Employee not found.", "NOT_FOUND");
    if (employee.joinedAt && startOfDay(employee.joinedAt) > day) throw new AppError(`${employee.name} had not joined yet on ${formatDate(day)}.`);
    if (await tx.shopClosedDay.findUnique({ where: { date: day } })) throw new AppError(`The shop is closed on ${formatDate(day)}: it is paid for everyone, nothing to mark.`);
    await checkSalaryNotPaid(tx, input.employeeId, employee.name, day, actor);

    const existing = await tx.attendance.findUnique({ where: { employeeId_date: { employeeId: input.employeeId, date: day } } });

    // 4 paid Holidays a month (1 per full week for part of the month); a Sunday uses 2. No more can be marked.
    if (input.status === "HOLIDAY" && existing?.status !== "HOLIDAY") {
      const month = toMonthParam(day);
      const range = monthRange(month);
      const allowed = holidaysAllowedFor(employee, month);
      const taken = await tx.attendance.findMany({ where: { employeeId: input.employeeId, status: "HOLIDAY", date: { gte: range.from, lte: range.to } }, select: { date: true } });
      const used = taken.reduce((n, r) => n + offDayWeight(r.date), 0);
      const need = offDayWeight(day);
      if (used + need > allowed) {
        const left = Math.max(0, allowed - used);
        throw new AppError(
          left > 0
            ? `A Sunday needs ${need} Holidays and ${employee.name} has only ${left} left in ${formatMonth(month)}. Mark Absent instead.`
            : `${employee.name} has used all ${allowed} paid Holiday${allowed === 1 ? "" : "s"} in ${formatMonth(month)}. Mark Absent instead.`,
        );
      }
    }

    await tx.attendance.upsert({
      where: { employeeId_date: { employeeId: input.employeeId, date: day } },
      create: { employeeId: input.employeeId, date: day, status: input.status, markedById: actor.id },
      update: { status: input.status, markedById: actor.id },
    });
    await recordAudit(tx, {
      action: "ATTENDANCE_MARKED",
      entityType: "Employee",
      entityId: input.employeeId,
      summary: `${employee.name}: ${STATUS_TEXT[input.status]} on ${formatDate(day)}${existing && existing.status !== input.status ? ` (was ${STATUS_TEXT[existing.status]})` : ""}`,
      actorId: actor.id,
    });
  });
}

/** "All present": everyone not yet marked on this day becomes Present. Returns how many were marked. */
export async function markAllPresent(date: Date, actor: SessionUser, now = new Date()): Promise<number> {
  assertCanMark(actor);
  const day = checkDay(date, "PRESENT", actor, now);
  return prisma.$transaction(async (tx) => {
    if (await tx.shopClosedDay.findUnique({ where: { date: day } })) throw new AppError(`The shop is closed on ${formatDate(day)}: nothing to mark.`);
    let employees = await tx.employee.findMany({ where: { isActive: true, ...joinedBy(day), attendance: { none: { date: day } } }, select: { id: true } });
    // The manager can't change a month whose salary is paid.
    if (!isOwner(actor)) {
      const paid = await paidEmployees(tx, employees.map((e) => e.id), toMonthParam(day));
      employees = employees.filter((e) => !paid.has(e.id));
    }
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

/**
 * Owner: the whole shop is closed on this day (e.g. Diwali). Paid for everyone, uses nobody's
 * Holiday. Anything already marked on that day is removed. Returns how many marks were removed.
 */
export async function setShopClosed(date: Date, note: string | null, actor: SessionUser, now = new Date()): Promise<number> {
  assertOwner(actor);
  const day = startOfDay(date);
  if (day > addDaysInZone(startOfDay(now), PLAN_AHEAD_DAYS)) throw new AppError(`A closed day can be added up to ${PLAN_AHEAD_DAYS} days ahead.`);
  return prisma.$transaction(async (tx) => {
    if (await tx.shopClosedDay.findUnique({ where: { date: day } })) throw new AppError(`${formatDate(day)} is already marked as shop closed.`);
    const { count } = await tx.attendance.deleteMany({ where: { date: day } });
    await tx.shopClosedDay.create({ data: { date: day, note: note?.trim() || null, markedById: actor.id } });
    await recordAudit(tx, {
      action: "SHOP_CLOSED_ADDED",
      entityType: "Employee",
      summary: `Shop closed on ${formatDate(day)}${note?.trim() ? ` (${note.trim()})` : ""}: paid for everyone${count ? `; removed ${count} attendance mark${count === 1 ? "" : "s"}` : ""}`,
      actorId: actor.id,
    });
    return count;
  });
}

/** Owner: the shop was open after all; the day is marked as usual again. */
export async function removeShopClosed(date: Date, actor: SessionUser): Promise<void> {
  assertOwner(actor);
  const day = startOfDay(date);
  await prisma.$transaction(async (tx) => {
    const row = await tx.shopClosedDay.findUnique({ where: { date: day } });
    if (!row) throw new AppError("That day is not marked as shop closed.", "NOT_FOUND");
    await tx.shopClosedDay.delete({ where: { id: row.id } });
    await recordAudit(tx, { action: "SHOP_CLOSED_REMOVED", entityType: "Employee", summary: `Shop open again on ${formatDate(day)}: mark attendance as usual`, actorId: actor.id });
  });
}
