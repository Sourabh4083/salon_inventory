import { beforeEach, describe, expect, it } from "vitest";
import { prisma } from "@/lib/db";
import { addSalaryPayment, createEmployee } from "@/lib/services/employees";
import {
  absenceCutForMonth,
  attendanceSummaries,
  decideHolidayWeek,
  getDayAttendance,
  markAttendance,
  pendingHolidayWeeks,
  savedHolidaysFor,
  staffPayForRange,
  weekStart,
} from "@/lib/services/attendance";
import { getProfitReport } from "@/lib/services/profit";
import { attendanceMarkSchema, employeeSchema, salaryPaymentSchema } from "@/lib/validation/schemas";
import { parseDateParam, startOfDay, toDateParam } from "@/lib/dates";
import { addDaysInZone, zonedDate } from "@/lib/timezone";
import { seedBasics } from "./helpers";
import type { AttendanceStatus } from "@/generated/prisma/enums";
import type { SessionUser } from "@/lib/auth/session";

let owner: SessionUser;
let manager: SessionUser;
let rekha = "";

const d = (s: string) => parseDateParam(s)!;

beforeEach(async () => {
  const s = await seedBasics();
  owner = s.owner;
  manager = s.manager;
  rekha = (await createEmployee(employeeSchema.parse({ name: "Rekha", monthlySalary: "15000", joinedAt: "2025-01-01" }), owner)).id;
});

function mark(employeeId: string, date: string, status: AttendanceStatus, actor = owner) {
  return markAttendance(attendanceMarkSchema.parse({ employeeId, date, status }), actor);
}

/** Marks every day from `from` for `days` days, with some days different. */
async function fill(employeeId: string, from: string, days: number, except: Record<string, AttendanceStatus> = {}) {
  const start = d(from);
  await prisma.attendance.createMany({
    data: Array.from({ length: days }, (_, i) => {
      const date = addDaysInZone(start, i);
      return { employeeId, date, status: except[toDateParam(date)] ?? "PRESENT", markedById: owner.id };
    }),
  });
}

/**
 * November 2025 has five weeks ending on a Sunday in it: 27 Oct – 2 Nov, 3–9, 10–16, 17–23, 24–30.
 * Rekha takes a Holiday on 5 Nov and a half day on 12 Nov; every other day she is Present.
 */
async function november() {
  await fill(rekha, "2025-10-27", 35, { "2025-11-05": "HOLIDAY", "2025-11-12": "HALF_DAY" });
}

describe("weeks worked without a Holiday", () => {
  it("finds full weeks (half day counts as worked), counted in the month of their Sunday", async () => {
    await november();
    const [s] = await attendanceSummaries("2025-11", owner);
    expect(s.workedWeeks.map((w) => [w.weekStart, w.weekEnd, w.choice])).toEqual([
      ["2025-10-27", "2025-11-02", null],
      ["2025-11-10", "2025-11-16", null],
      ["2025-11-17", "2025-11-23", null],
      ["2025-11-24", "2025-11-30", null],
    ]);
    // Undecided weeks are neither paid nor saved.
    expect(s.extraPay).toBe("0.00");
    // The week 27 Oct – 2 Nov belongs to November, not October.
    const [oct] = await attendanceSummaries("2025-10", owner);
    expect(oct.workedWeeks).toEqual([]);
  });

  it("an unmarked day, a day before joining or a week not over yet does not count", async () => {
    const late = (await createEmployee(employeeSchema.parse({ name: "Late", monthlySalary: "9000", joinedAt: "2025-11-12" }), owner)).id;
    await fill(rekha, "2025-11-10", 6); // Sunday 16 Nov not marked
    await fill(late, "2025-11-10", 7);
    const summaries = await attendanceSummaries("2025-11", owner);
    expect(summaries.find((s) => s.employeeId === rekha)!.workedWeeks).toEqual([]);
    expect(summaries.find((s) => s.employeeId === late)!.workedWeeks).toEqual([]);

    const thisMonday = weekStart(startOfDay(new Date()));
    await fill(rekha, toDateParam(thisMonday), 1);
    await expect(decideHolidayWeek(rekha, thisMonday, "PAY", owner)).rejects.toThrow(/did not work every day|not over/i);
  });

  it("Pay extra adds one day's pay (salary ÷ days in the month) to the salary and to staff pay", async () => {
    await november();
    await decideHolidayWeek(rekha, d("2025-11-10"), "PAY", owner);
    await decideHolidayWeek(rekha, d("2025-11-17"), "PAY", owner);
    await decideHolidayWeek(rekha, d("2025-11-24"), "SAVE", owner);

    // 15,000 ÷ 30 = 500 a day; the half day on 12 Nov cuts 250.
    expect(await absenceCutForMonth(rekha, "2025-11", owner)).toEqual({ cutDays: 0.5, deduction: "250.00", extraPayWeeks: 2, extraPay: "1000.00" });
    const [s] = await attendanceSummaries("2025-11", owner);
    expect(s.workedWeeks.map((w) => w.choice)).toEqual([null, "PAY", "PAY", "SAVE"]);
    expect(s.workedWeeks[3].expiresOn).toBe("2026-02-28"); // 30 Nov + 3 months

    const pay = await staffPayForRange({ from: d("2025-11-01"), to: zonedDate(2025, 11, 30, 23, 59) });
    expect(pay.staff[0]).toMatchObject({ holidayWeeksPaid: 2, amount: "15750.00" }); // 15,000 − 250 + 1,000
    const profit = await getProfitReport({ from: d("2025-11-01"), to: zonedDate(2025, 11, 30, 23, 59) });
    expect(profit.staffPay).toBe("15750.00");

    // Changing the choice is fine while the saved Holiday is not used.
    await decideHolidayWeek(rekha, d("2025-11-24"), "PAY", owner);
    expect((await absenceCutForMonth(rekha, "2025-11", owner)).extraPay).toBe("1500.00");
    expect(await prisma.auditLog.count({ where: { action: "HOLIDAY_WEEK_DECIDED" } })).toBe(4);
  });

  it("only the owner decides, only on a Monday of a full week", async () => {
    await november();
    await expect(decideHolidayWeek(rekha, d("2025-11-10"), "PAY", manager)).rejects.toThrow(/owner/i);
    await expect(decideHolidayWeek(rekha, d("2025-11-11"), "PAY", owner)).rejects.toThrow(/monday/i);
    await expect(decideHolidayWeek(rekha, d("2025-11-03"), "PAY", owner)).rejects.toThrow(/did not work every day/i); // had a Holiday
  });

  it("a day off later marked in a decided week removes the decision", async () => {
    await november();
    await decideHolidayWeek(rekha, d("2025-11-17"), "PAY", owner);
    await mark(rekha, "2025-11-19", "ABSENT");
    expect(await prisma.holidayWeek.count()).toBe(0);
    const s = await absenceCutForMonth(rekha, "2025-11", owner);
    expect(s).toMatchObject({ extraPayWeeks: 0, extraPay: "0.00" });
    const log = await prisma.auditLog.findFirstOrThrow({ where: { action: "ATTENDANCE_MARKED" }, orderBy: { createdAt: "desc" } });
    expect(log.summary).toMatch(/no longer a full week worked/);
  });

  it("the salary payment keeps the extra it was paid with", async () => {
    const p = await addSalaryPayment(
      salaryPaymentSchema.parse({ employeeId: rekha, amount: "15750", paidOn: "2025-12-01", periodMonth: "2025-11", absenceDeducted: "250", holidayExtraPaid: "1000" }),
      owner,
    );
    expect(p.holidayExtraPaid).toBe("1000");
  });
});

describe("saved Holidays", () => {
  beforeEach(async () => {
    await november();
    await decideHolidayWeek(rekha, d("2025-11-24"), "SAVE", owner);
  });

  it("a second Holiday in a week uses a saved one; a third is refused", async () => {
    await mark(rekha, "2025-12-02", "HOLIDAY");
    const rows = await getDayAttendance(d("2025-12-04"), owner);
    expect(rows[0]).toMatchObject({ holidayOn: "2025-12-02", savedHolidays: 1 });

    await mark(rekha, "2025-12-04", "HOLIDAY");
    const used = await prisma.attendance.findFirstOrThrow({ where: { date: d("2025-12-04") } });
    expect(used.savedHolidayId).not.toBeNull();
    await expect(mark(rekha, "2025-12-05", "HOLIDAY")).rejects.toThrow(/no saved Holiday/i);

    const [s] = await attendanceSummaries("2025-11", owner);
    expect(s.workedWeeks[3]).toMatchObject({ choice: "SAVE", usedOn: "2025-12-04" });
    // December: both Holidays are free.
    expect((await absenceCutForMonth(rekha, "2025-12", owner)).deduction).toBe("0.00");
  });

  it("once used, the week cannot be switched to Pay extra or broken; un-marking the extra Holiday gives it back", async () => {
    await mark(rekha, "2025-12-02", "HOLIDAY");
    await mark(rekha, "2025-12-04", "HOLIDAY");
    await expect(decideHolidayWeek(rekha, d("2025-11-24"), "PAY", owner)).rejects.toThrow(/already took/i);
    await expect(mark(rekha, "2025-11-26", "ABSENT")).rejects.toThrow(/already took that saved Holiday/i);

    await mark(rekha, "2025-12-04", "PRESENT");
    expect((await prisma.attendance.findFirstOrThrow({ where: { date: d("2025-12-04") } })).savedHolidayId).toBeNull();
    await decideHolidayWeek(rekha, d("2025-11-24"), "PAY", owner);
  });

  it("runs out 3 months after the week's Sunday", async () => {
    // Saved for the week ending 30 Nov 2025: usable up to 28 Feb 2026.
    await mark(rekha, "2026-02-23", "HOLIDAY");
    await mark(rekha, "2026-02-28", "HOLIDAY"); // last day: still fine
    await mark(rekha, "2026-02-28", "PRESENT");
    await mark(rekha, "2026-03-02", "HOLIDAY");
    await expect(mark(rekha, "2026-03-03", "HOLIDAY")).rejects.toThrow(/no saved Holiday/i);
  });

  it("a Holiday marked later inside the saved week itself cancels the saved Holiday", async () => {
    await mark(rekha, "2025-11-26", "HOLIDAY");
    expect(await prisma.holidayWeek.count()).toBe(0);
    expect(await savedHolidaysFor(rekha, owner)).toEqual([]);
  });
});

describe("owner's to-decide list", () => {
  it("lists recent full weeks nobody decided on", async () => {
    const monday = addDaysInZone(weekStart(startOfDay(new Date())), -14);
    await fill(rekha, toDateParam(monday), 7);
    const list = await pendingHolidayWeeks(owner);
    expect(list).toEqual([{ employeeId: rekha, name: "Rekha", weekStart: toDateParam(monday), weekEnd: toDateParam(addDaysInZone(monday, 6)) }]);
    await expect(pendingHolidayWeeks(manager)).rejects.toThrow(/owner/i);

    await decideHolidayWeek(rekha, monday, "SAVE", owner);
    expect(await pendingHolidayWeeks(owner)).toEqual([]);
    expect(await savedHolidaysFor(rekha, manager)).toHaveLength(1);
  });
});
