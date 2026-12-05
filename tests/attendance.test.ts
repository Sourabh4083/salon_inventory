import { beforeEach, describe, expect, it } from "vitest";
import { prisma } from "@/lib/db";
import { addSalaryPayment, createEmployee, setEmployeeActive } from "@/lib/services/employees";
import {
  absenceCutForMonth,
  attendanceSummaries,
  daysInMonth,
  employeeAttendanceMonth,
  getDayAttendance,
  markAllPresent,
  markAttendance,
  staffPayForRange,
} from "@/lib/services/attendance";
import { attendanceMarkSchema, employeeSchema, salaryPaymentSchema } from "@/lib/validation/schemas";
import { startOfDay, toDateParam, toMonthParam } from "@/lib/dates";
import { addDaysInZone, zonedDate } from "@/lib/timezone";
import { can } from "@/lib/permissions";
import { dayWeight } from "@/lib/attendance-rules";
import { seedBasics } from "./helpers";
import type { AttendanceStatus } from "@/generated/prisma/enums";
import type { SessionUser } from "@/lib/auth/session";

let owner: SessionUser;
let manager: SessionUser;
let sunita = "";

const today = () => startOfDay(new Date());
const day = (offset: number) => toDateParam(addDaysInZone(today(), offset));

beforeEach(async () => {
  const s = await seedBasics();
  owner = s.owner;
  manager = s.manager;
  sunita = (await createEmployee(employeeSchema.parse({ name: "Sunita", monthlySalary: "15500", joinedAt: "2025-01-01" }), owner)).id;
});

function mark(employeeId: string, date: string, status: AttendanceStatus, actor = manager) {
  return markAttendance(attendanceMarkSchema.parse({ employeeId, date, status }), actor);
}

/** Fills a past month directly: statuses in order from the 1st. */
async function fillMonth(employeeId: string, year: number, month: number, statuses: AttendanceStatus[]) {
  await prisma.attendance.createMany({
    data: statuses.map((status, i) => ({ employeeId, date: zonedDate(year, month, i + 1), status, markedById: owner.id })),
  });
}

const repeat = (n: number, status: AttendanceStatus) => Array.from({ length: n }, () => status);

describe("permissions", () => {
  it("manager and owner mark attendance", () => {
    expect(can("MANAGER", "attendance.mark")).toBe(true);
    expect(can("OWNER", "attendance.mark")).toBe(true);
  });
});

describe("marking", () => {
  it("saves one status per day and changes it on a second tap", async () => {
    await mark(sunita, day(0), "ABSENT");
    await mark(sunita, day(0), "PRESENT");
    const rows = await prisma.attendance.findMany();
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe("PRESENT");
    expect(await prisma.auditLog.count({ where: { action: "ATTENDANCE_MARKED", entityId: sunita } })).toBe(2);
  });

  it("only a Holiday can be added ahead, up to 60 days", async () => {
    await expect(mark(sunita, day(1), "PRESENT")).rejects.toThrow(/only a holiday/i);
    await expect(mark(sunita, day(1), "ABSENT")).rejects.toThrow(/only a holiday/i);
    await expect(mark(sunita, day(1), "HALF_DAY")).rejects.toThrow(/only a holiday/i);
    await mark(sunita, day(14), "HOLIDAY");
    await expect(mark(sunita, day(61), "HOLIDAY")).rejects.toThrow(/60 days/i);
  });

  it("Leave is no longer a choice", () => {
    expect(attendanceMarkSchema.safeParse({ employeeId: sunita, date: day(0), status: "LEAVE" }).success).toBe(false);
  });

  it("the manager fixes only the last 7 days; the owner any day", async () => {
    await mark(sunita, day(-6), "PRESENT");
    await expect(mark(sunita, day(-7), "PRESENT")).rejects.toThrow(/owner/i);
    await mark(sunita, day(-40), "ABSENT", owner);
  });

  it("refuses days before joining and people who left", async () => {
    const newJoiner = await createEmployee(employeeSchema.parse({ name: "New", joinedAt: day(0) }), owner);
    await expect(mark(newJoiner.id, day(-1), "PRESENT")).rejects.toThrow(/not joined/i);
    await mark(newJoiner.id, day(0), "PRESENT");
    await setEmployeeActive(newJoiner.id, false, owner);
    await expect(mark(newJoiner.id, day(0), "ABSENT")).rejects.toThrow(/not found/i);
  });

  it("All present marks only people not yet marked", async () => {
    const asha = (await createEmployee(employeeSchema.parse({ name: "Asha" }), owner)).id;
    const left = (await createEmployee(employeeSchema.parse({ name: "Left" }), owner)).id;
    await setEmployeeActive(left, false, owner);
    await mark(sunita, day(0), "ABSENT");
    expect(await markAllPresent(today(), manager)).toBe(1);
    const { rows } = await getDayAttendance(today(), manager);
    expect(rows.map((r) => [r.name, r.status])).toEqual([
      ["Asha", "PRESENT"],
      ["Sunita", "ABSENT"],
    ]);
    expect(rows.find((r) => r.employeeId === asha)?.markedByName).toBe("Test Manager");
    await expect(markAllPresent(addDaysInZone(today(), 1), manager)).rejects.toThrow(/future/i);
  });
});

describe("pay cut: salary ÷ days in the month", () => {
  it("knows each month's length", () => {
    expect(daysInMonth("2026-10")).toBe(31);
    expect(daysInMonth("2026-11")).toBe(30);
    expect(daysInMonth("2026-02")).toBe(28);
    expect(daysInMonth("2028-02")).toBe(29);
  });

  it("October 2025: the 4 Holidays are paid, Absent beyond them is cut, a Half day cuts half", async () => {
    // 31 days: 4 holidays (1–4 Oct, Wed–Sat), 23 present, 2 absent, 2 half days; no Sunday off.
    await fillMonth(sunita, 2025, 10, [...repeat(4, "HOLIDAY"), ...repeat(23, "PRESENT"), ...repeat(2, "ABSENT"), ...repeat(2, "HALF_DAY")]);
    const [s] = await attendanceSummaries("2025-10", owner);
    expect(s).toMatchObject({
      days: 31,
      daysInMonth: 31,
      present: 23,
      holiday: 4,
      absent: 2,
      halfDay: 2,
      notMarked: 0,
      holidaysAllowed: 4,
      holidaysUsed: 4,
      absentCovered: 0,
      cutDays: 3, // 2 absent + 2 × ½
      perDay: "500.00", // 15,500 ÷ 31
      deduction: "1500.00",
      extraDays: 0,
      toPay: "14000.00",
    });
  });

  it("February (28 days): one absent day on 14,000 is 500 once the 4 Holidays are taken", async () => {
    const e = (await createEmployee(employeeSchema.parse({ name: "Feb", monthlySalary: "14000", joinedAt: "2025-01-01" }), owner)).id;
    // 1 Feb 2026 is a Sunday: present then; absent on Monday 2 Feb, Holidays 3–6 Feb.
    await fillMonth(e, 2026, 2, ["PRESENT", "ABSENT", ...repeat(4, "HOLIDAY"), ...repeat(22, "PRESENT")]);
    expect(await absenceCutForMonth(e, "2026-02", owner)).toMatchObject({ salaryForMonth: "14000.00", daysWithShop: 28, daysInMonth: 28, cutDays: 1, deduction: "500.00", extraDays: 0, extraPay: "0.00" });
  });

  it("lists unmarked days without cutting them, only from the joining day", async () => {
    const mid = (await createEmployee(employeeSchema.parse({ name: "Mid", monthlySalary: "9300", joinedAt: "2025-10-21" }), owner)).id;
    await fillMonth(sunita, 2025, 10, ["ABSENT", "PRESENT"]);
    const summaries = await attendanceSummaries("2025-10", owner);
    expect(summaries.find((s) => s.employeeId === sunita)).toMatchObject({ days: 31, notMarked: 29, absent: 1, absentCovered: 1, deduction: "0.00" });
    const m = summaries.find((s) => s.employeeId === mid)!;
    expect(m).toMatchObject({ days: 11, notMarked: 11, deduction: "0.00" });
    expect(m.notMarkedDays[0]).toBe("2025-10-21");
  });

  it("joined or left mid-month: salary only for the days with the shop, matching the staff pay report", async () => {
    // Joined 21 Oct: 11 of 31 days, 9,300 ÷ 31 = 300 a day → 3,300. 1 full week → 1 Holiday, taken.
    const joiner = (await createEmployee(employeeSchema.parse({ name: "Joiner", monthlySalary: "9300", joinedAt: "2025-10-21" }), owner)).id;
    await prisma.attendance.createMany({
      data: [
        { employeeId: joiner, date: zonedDate(2025, 10, 22), status: "ABSENT", markedById: owner.id },
        { employeeId: joiner, date: zonedDate(2025, 10, 23), status: "HOLIDAY", markedById: owner.id },
      ],
    });
    expect(await absenceCutForMonth(joiner, "2025-10", owner)).toMatchObject({ salaryForMonth: "3300.00", daysWithShop: 11, daysInMonth: 31, holidaysAllowed: 1, deduction: "300.00" });

    // Left 10 Oct: 10 of 31 days → 3,000; 1 full week → 1 Holiday, taken on 6 Oct; a mark after leaving is ignored.
    const leaver = (await createEmployee(employeeSchema.parse({ name: "Leaver", monthlySalary: "9300", joinedAt: "2025-01-01" }), owner)).id;
    await prisma.employee.update({ where: { id: leaver }, data: { isActive: false, leftAt: zonedDate(2025, 10, 10) } });
    await prisma.attendance.createMany({
      data: [
        { employeeId: leaver, date: zonedDate(2025, 10, 6), status: "HOLIDAY", markedById: owner.id },
        { employeeId: leaver, date: zonedDate(2025, 10, 15), status: "ABSENT", markedById: owner.id },
      ],
    });
    expect(await absenceCutForMonth(leaver, "2025-10", owner)).toMatchObject({ salaryForMonth: "3000.00", daysWithShop: 10, holidaysAllowed: 1, deduction: "0.00", extraDays: 0 });

    // A whole month stays the full salary.
    expect(await absenceCutForMonth(sunita, "2025-10", owner)).toMatchObject({ salaryForMonth: "15500.00", daysWithShop: 31 });

    // The profit report counts the same amounts.
    const pay = await staffPayForRange({ from: zonedDate(2025, 10, 1), to: zonedDate(2025, 10, 31) });
    expect(pay.staff.find((s) => s.employeeId === joiner)?.amount).toBe("3000.00");
    expect(pay.staff.find((s) => s.employeeId === leaver)?.amount).toBe("3000.00");
  });

  it("this month: days count up to today, and a Holiday planned later in the month is already used", async () => {
    const data = await employeeAttendanceMonth(sunita, toMonthParam(), manager);
    const todayNum = Number(toDateParam(new Date()).slice(8));
    expect(data!.summary.days).toBe(todayNum);
    expect(data!.summary.monthOver).toBe(false);
    expect(data!.summary.extraDays).toBe(0);
    if (todayNum < daysInMonth(toMonthParam())) {
      await mark(sunita, day(1), "HOLIDAY");
      const after = await employeeAttendanceMonth(sunita, toMonthParam(), manager);
      expect(after!.summary.holidaysUsed).toBe(dayWeight(day(1))); // 2 if tomorrow is a Sunday
      expect(after!.summary.notMarked).toBe(todayNum); // the planned day is not "marked so far"
    }
  });

  it("a salary payment keeps the attendance cut it was paid with", async () => {
    await fillMonth(sunita, 2025, 10, [...repeat(4, "HOLIDAY"), ...repeat(5, "ABSENT"), ...repeat(22, "PRESENT")]);
    const p = await addSalaryPayment(
      salaryPaymentSchema.parse({ employeeId: sunita, amount: "13000", paidOn: "2025-11-01", periodMonth: "2025-10", absenceDeducted: "2500" }),
      owner,
    );
    expect(p.absenceDeducted).toBe("2500");
  });
});
