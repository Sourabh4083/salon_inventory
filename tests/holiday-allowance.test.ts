import { beforeEach, describe, expect, it } from "vitest";
import { prisma } from "@/lib/db";
import { addSalaryPayment, createEmployee } from "@/lib/services/employees";
import {
  absenceCutForMonth,
  attendanceGrid,
  attendanceSummaries,
  employeeAttendanceMonth,
  getDayAttendance,
  holidaysInMonth,
  markAllPresent,
  markAttendance,
  removeShopClosed,
  setShopClosed,
  staffPayForRange,
  unmarkedDays,
} from "@/lib/services/attendance";
import { attendanceMarkSchema, employeeSchema, salaryPaymentSchema } from "@/lib/validation/schemas";
import { paidHolidaysFor } from "@/lib/attendance-rules";
import { monthRange, startOfDay, toDateParam, toMonthParam } from "@/lib/dates";
import { addDaysInZone, zonedDate } from "@/lib/timezone";
import { seedBasics } from "./helpers";
import type { AttendanceStatus } from "@/generated/prisma/enums";
import type { SessionUser } from "@/lib/auth/session";

let owner: SessionUser;
let manager: SessionUser;
let rekha = "";

const today = () => startOfDay(new Date());

beforeEach(async () => {
  const s = await seedBasics();
  owner = s.owner;
  manager = s.manager;
  // October 2025: 31 days, Sundays 5, 12, 19, 26 → 4 paid Holidays; 15,500 ÷ 31 = 500 a day.
  rekha = (await createEmployee(employeeSchema.parse({ name: "Rekha", monthlySalary: "15500", joinedAt: "2025-01-01" }), owner)).id;
});

function mark(employeeId: string, date: string, status: AttendanceStatus, actor = owner) {
  return markAttendance(attendanceMarkSchema.parse({ employeeId, date, status }), actor);
}

/** Fills October 2025 for Rekha: the given statuses from the 1st, the rest of the month Present. */
async function october(statuses: AttendanceStatus[], employeeId = rekha) {
  const all = [...statuses, ...Array.from({ length: 31 - statuses.length }, () => "PRESENT" as const)];
  await prisma.attendance.createMany({ data: all.map((status, i) => ({ employeeId, date: zonedDate(2025, 10, i + 1), status, markedById: owner.id })) });
}

const times = (n: number, status: AttendanceStatus) => Array.from({ length: n }, () => status);

describe("4 paid Holidays a month", () => {
  it("is 4 in every whole month, 5 Sundays or not", () => {
    expect(holidaysInMonth("2026-02")).toBe(4); // 28 days
    expect(holidaysInMonth("2026-11")).toBe(4); // 5 Sundays, still 4
    expect(holidaysInMonth("2026-12")).toBe(4); // 31 days
  });

  it("part of a month: 1 per full week with the shop", () => {
    expect([0, 6, 7, 13, 14, 16, 22, 27, 29].map((d) => paidHolidaysFor(d, 30))).toEqual([0, 0, 1, 1, 2, 2, 3, 3, 4]);
    expect(paidHolidaysFor(28, 28)).toBe(4);
    expect(paidHolidaysFor(31, 31)).toBe(4);
  });

  it("joiners: 16 days earn 2, 7 days earn 1, 6 days earn none", async () => {
    const add = async (name: string, joinedAt: string) => (await createEmployee(employeeSchema.parse({ name, monthlySalary: "9000", joinedAt }), owner)).id;
    const ids = [await add("Joined 15th", "2026-11-15"), await add("Joined 24th", "2026-11-24"), await add("Joined 25th", "2026-11-25")];
    const all = await attendanceSummaries("2026-11", owner);
    expect(ids.map((id) => all.find((x) => x.employeeId === id)!.holidaysAllowed)).toEqual([2, 1, 0]);
    await expect(mark(ids[2], "2026-11-26", "HOLIDAY")).rejects.toThrow(/used all 0 paid Holidays/i);
  });

  it("Holidays taken and then leaving early are cut", async () => {
    // Joined 15 Oct 2025 (17 days → 2 Holidays), took 16 and 17 Oct, then left on 20 Oct: 6 days → 0.
    // 9,300 ÷ 31 = 300 a day.
    const e = (await createEmployee(employeeSchema.parse({ name: "Leaver", monthlySalary: "9300", joinedAt: "2025-10-15" }), owner)).id;
    await mark(e, "2025-10-16", "HOLIDAY");
    await mark(e, "2025-10-17", "HOLIDAY");
    await prisma.employee.update({ where: { id: e }, data: { isActive: false, leftAt: zonedDate(2025, 10, 20) } });
    const s = (await attendanceSummaries("2025-10", owner)).find((x) => x.employeeId === e)!;
    expect(s).toMatchObject({ daysWithShop: 6, holidaysAllowed: 0, holidaysOverLimit: 2, cutDays: 2, salaryForMonth: "1800.00", deduction: "600.00" });
  });

  it("blocks a Holiday once the month's are used; Absent is still allowed", async () => {
    // 2–5 Nov 2026 are Monday to Thursday.
    for (let d = 2; d <= 5; d++) await mark(rekha, `2026-11-0${d}`, "HOLIDAY");
    await mark(rekha, "2026-11-05", "HOLIDAY"); // the same day again is fine
    await expect(mark(rekha, "2026-11-06", "HOLIDAY")).rejects.toThrow(/used all 4 paid Holidays in Nov 2026/i);
    await mark(rekha, "2026-11-06", "ABSENT");
    // Changing a Holiday to something else frees it.
    await mark(rekha, "2026-11-02", "PRESENT");
    await mark(rekha, "2026-11-06", "HOLIDAY");
  });

  it("the day list shows Holidays used of allowed for that month", async () => {
    await mark(rekha, "2025-10-03", "HOLIDAY");
    const { rows } = await getDayAttendance(zonedDate(2025, 10, 20), owner);
    expect(rows[0]).toMatchObject({ holidaysUsed: 1, holidaysAllowed: 4, salaryPaid: false });
  });
});

describe("a Sunday off counts double", () => {
  it("a Holiday on a Sunday uses 2; with only 1 left it is refused, Absent is allowed", async () => {
    // 8 Nov 2026 is a Sunday.
    await mark(rekha, "2026-11-08", "HOLIDAY");
    expect((await getDayAttendance(zonedDate(2026, 11, 10), owner)).rows[0]).toMatchObject({ holidaysUsed: 2, holidaysAllowed: 4 });
    await mark(rekha, "2026-11-02", "HOLIDAY");
    await expect(mark(rekha, "2026-11-15", "HOLIDAY")).rejects.toThrow(/Sunday needs 2 Holidays and Rekha has only 1 left in Nov 2026/i);
    await mark(rekha, "2026-11-15", "ABSENT");
    await mark(rekha, "2026-11-03", "HOLIDAY"); // a weekday still fits
    await expect(mark(rekha, "2026-11-04", "HOLIDAY")).rejects.toThrow(/used all 4/i);
  });

  // October 2025: 5 Oct is a Sunday; 500 a day.
  it("a Sunday Holiday uses 2 of the 4: 2 left are paid extra", async () => {
    await october(["PRESENT", "PRESENT", "PRESENT", "PRESENT", "HOLIDAY"]);
    const s = (await attendanceSummaries("2025-10", owner))[0];
    expect(s).toMatchObject({ holiday: 1, holidaysUsed: 2, holidaysLeft: 2, sundaysOff: 1, extraDays: 2, cutDays: 0, toPay: "16500.00" });
  });

  it("an Absent Sunday with no Holidays left cuts 2 days", async () => {
    await october([...times(4, "HOLIDAY"), "ABSENT"]);
    const s = (await attendanceSummaries("2025-10", owner))[0];
    expect(s).toMatchObject({ absent: 1, absentCovered: 0, absentCut: 2, sundaysOff: 1, cutDays: 2, deduction: "1000.00", toPay: "14500.00" });
  });

  it("an Absent Sunday uses 2 of the Holidays left first", async () => {
    await october([...times(4, "PRESENT"), "ABSENT"]);
    const s = (await attendanceSummaries("2025-10", owner))[0];
    expect(s).toMatchObject({ absentCovered: 2, absentCut: 0, cutDays: 0, extraDays: 2, toPay: "16500.00" });
  });

  it("an Absent Sunday with only 1 Holiday left: 1 covered, 1 cut", async () => {
    await october([...times(3, "HOLIDAY"), "PRESENT", "ABSENT"]);
    const s = (await attendanceSummaries("2025-10", owner))[0];
    expect(s).toMatchObject({ absentCovered: 1, absentCut: 1, cutDays: 1, deduction: "500.00", extraDays: 0, toPay: "15000.00" });
  });

  it("a Half day on a Sunday cuts a full day", async () => {
    await october([...times(4, "PRESENT"), "HALF_DAY"]);
    const s = (await attendanceSummaries("2025-10", owner))[0];
    expect(s).toMatchObject({ halfDay: 1, cutDays: 1, deduction: "500.00", extraDays: 4, toPay: "17000.00" });
  });

  it("a shop closed Sunday is paid and counts as nobody's Sunday off", async () => {
    await october([...times(4, "PRESENT"), "ABSENT"]);
    await setShopClosed(zonedDate(2025, 10, 5), null, owner);
    const s = (await attendanceSummaries("2025-10", owner))[0];
    expect(s).toMatchObject({ sundaysOff: 0, absent: 0, cutDays: 0, extraDays: 4, toPay: "17500.00" });
  });
});

describe("pay", () => {
  it("Holidays not taken are paid extra once the month is over", async () => {
    await october(times(2, "HOLIDAY"));
    const s = (await attendanceSummaries("2025-10", owner))[0];
    expect(s).toMatchObject({ holidaysUsed: 2, holidaysLeft: 2, monthOver: true, extraDays: 2, extraPay: "1000.00", cutDays: 0, toPay: "16500.00" });
  });

  it("not before the month is over", async () => {
    const s = (await attendanceSummaries(toMonthParam(), owner)).find((x) => x.employeeId === rekha)!;
    expect(s.monthOver).toBe(false);
    expect(s.extraDays).toBe(0);
  });

  it("Absent days use the Holidays left first (4 allowed, 0 taken, 2 absent → no cut, 2 extra)", async () => {
    await october(times(2, "ABSENT"));
    const s = (await attendanceSummaries("2025-10", owner))[0];
    expect(s).toMatchObject({ absent: 2, absentCovered: 2, absentCut: 0, cutDays: 0, extraDays: 2, extraPay: "1000.00", toPay: "16500.00" });
  });

  it("3 Holidays + 3 Absent (one a Sunday, counting 2): 1 day covered, 3 cut", async () => {
    await october([...times(3, "HOLIDAY"), ...times(3, "ABSENT")]);
    const s = (await attendanceSummaries("2025-10", owner))[0];
    expect(s).toMatchObject({ absent: 3, sundaysOff: 1, absentCovered: 1, absentCut: 3, cutDays: 3, deduction: "1500.00", extraDays: 0, toPay: "14000.00" });
  });

  it("a Half day is cut and never uses a Holiday", async () => {
    await october(times(2, "HALF_DAY"));
    const s = (await attendanceSummaries("2025-10", owner))[0];
    expect(s).toMatchObject({ halfDay: 2, cutDays: 1, deduction: "500.00", extraDays: 4, extraPay: "2000.00", toPay: "17000.00" });
  });

  it("old months with more Holidays than allowed cut the extra ones (the Sunday one counts 2)", async () => {
    await october(times(6, "HOLIDAY"));
    const s = (await attendanceSummaries("2025-10", owner))[0];
    expect(s).toMatchObject({ holidaysUsed: 7, holidaysOverLimit: 3, cutDays: 3, deduction: "1500.00", toPay: "14000.00" });
  });

  it("the staff pay report gives the same total for a whole month", async () => {
    const cases: AttendanceStatus[][] = [
      times(2, "HOLIDAY"),
      times(2, "ABSENT"),
      [...times(3, "HOLIDAY"), ...times(3, "ABSENT")],
      times(2, "HALF_DAY"),
      times(6, "HOLIDAY"),
      // Sundays (5 Oct) off.
      [...times(4, "PRESENT"), "HOLIDAY"],
      [...times(4, "HOLIDAY"), "ABSENT"],
      [...times(4, "PRESENT"), "ABSENT"],
      [...times(3, "HOLIDAY"), "PRESENT", "ABSENT"],
      [...times(4, "PRESENT"), "HALF_DAY"],
    ];
    for (const c of cases) {
      await prisma.attendance.deleteMany();
      await october(c);
      const s = (await attendanceSummaries("2025-10", owner))[0];
      const pay = await staffPayForRange(monthRange("2025-10"));
      expect(pay.staff[0].amount).toBe(s.toPay);
      expect(pay.staff[0].holidaysWorked).toBe(s.extraDays);
      expect(pay.staff[0].cutDays).toBe(s.cutDays);
    }
  });
});

describe("shop closed days", () => {
  it("are paid for everyone, use nobody's Holiday, remove marks and can't be marked", async () => {
    await october(times(4, "HOLIDAY"));
    await expect(setShopClosed(zonedDate(2025, 10, 20), "Diwali", manager)).rejects.toThrow(/owner/i);
    expect(await setShopClosed(zonedDate(2025, 10, 20), "Diwali", owner)).toBe(1);
    await expect(mark(rekha, "2025-10-20", "PRESENT")).rejects.toThrow(/shop is closed/i);
    const s = (await attendanceSummaries("2025-10", owner))[0];
    expect(s).toMatchObject({ closedDays: 1, notMarked: 0, holidaysUsed: 4, cutDays: 0, toPay: "15500.00" });
    expect((await getDayAttendance(zonedDate(2025, 10, 20), owner)).closed).toMatchObject({ note: "Diwali" });
    expect((await attendanceGrid("2025-10", owner)).closed).toEqual({ "2025-10-20": "Diwali" });

    await removeShopClosed(zonedDate(2025, 10, 20), owner);
    expect((await attendanceSummaries("2025-10", owner))[0].notMarked).toBe(1);
  });

  it("All present does nothing on a closed day", async () => {
    await setShopClosed(today(), null, owner);
    await expect(markAllPresent(today(), owner)).rejects.toThrow(/closed/i);
  });
});

describe("days not marked", () => {
  it("lists each day and who, newest first, skipping closed days and days before joining", async () => {
    const late = (await createEmployee(employeeSchema.parse({ name: "Late", joinedAt: "2025-10-03" }), owner)).id;
    await mark(rekha, "2025-10-01", "PRESENT");
    await mark(rekha, "2025-10-03", "PRESENT");
    await mark(late, "2025-10-03", "PRESENT");
    await setShopClosed(zonedDate(2025, 10, 2), null, owner);
    const days = await unmarkedDays(zonedDate(2025, 10, 1), zonedDate(2025, 10, 4), manager);
    expect(days).toEqual([{ date: "2025-10-04", people: [{ employeeId: late, name: "Late" }, { employeeId: rekha, name: "Rekha" }] }]);
  });
});

describe("salary", () => {
  const pay = (month: string, employeeId = rekha) => addSalaryPayment(salaryPaymentSchema.parse({ employeeId, amount: "15500", paidOn: "2025-11-01", periodMonth: month }), owner);

  it("waits until the month is over", async () => {
    await expect(pay(toMonthParam())).rejects.toThrow(/isn't over yet/i);
  });

  it("waits until every day is marked, then can be paid", async () => {
    await prisma.attendance.createMany({ data: [1, 2, 3].map((d) => ({ employeeId: rekha, date: zonedDate(2025, 10, d), status: "PRESENT" as const, markedById: owner.id })) });
    await expect(pay("2025-10")).rejects.toThrow(/28 days not marked for Rekha: 4, 5, 6/i);
    await prisma.attendance.deleteMany();
    await october([]);
    await pay("2025-10");
  });

  it("a joiner needs only the days from joining", async () => {
    const joiner = (await createEmployee(employeeSchema.parse({ name: "Joiner", monthlySalary: "9300", joinedAt: "2025-10-30" }), owner)).id;
    await prisma.attendance.createMany({ data: [30, 31].map((d) => ({ employeeId: joiner, date: zonedDate(2025, 10, d), status: "PRESENT" as const, markedById: owner.id })) });
    await pay("2025-10", joiner);
  });

  it("once paid, only the owner can change that month, and the difference shows", async () => {
    // Paid for this month already (written directly: the month isn't over yet).
    await prisma.salaryPayment.create({ data: { employeeId: rekha, amount: "15000", advanceDeducted: "500", paidOn: today(), periodMonth: toMonthParam(), paymentMethod: "CASH", createdById: owner.id } });
    const d = toDateParam(today());
    await expect(mark(rekha, d, "PRESENT", manager)).rejects.toThrow(/already paid/i);
    expect(await markAllPresent(today(), manager)).toBe(0);
    expect((await getDayAttendance(today(), manager)).rows[0].salaryPaid).toBe(true);
    await mark(rekha, d, "PRESENT", owner);
    expect((await employeeAttendanceMonth(rekha, toMonthParam(), owner))!.paid).toBe("15500.00");
  });

  it("the pay changes pre-fill lists the days still not marked", async () => {
    await october(times(2, "ABSENT"));
    await prisma.attendance.deleteMany({ where: { date: zonedDate(2025, 10, 31) } });
    expect(await absenceCutForMonth(rekha, "2025-10", owner)).toMatchObject({ monthOver: true, notMarkedDays: ["2025-10-31"], absentCovered: 2, holidaysAllowed: 4, holidaysUsed: 0 });
  });
});

describe("month grid", () => {
  it("has every day, each status, and greys out days before joining", async () => {
    const late = (await createEmployee(employeeSchema.parse({ name: "Late", joinedAt: "2025-10-15" }), owner)).id;
    await mark(rekha, "2025-10-01", "HOLIDAY");
    const grid = await attendanceGrid("2025-10", manager);
    expect(grid.days).toHaveLength(31);
    const r = grid.rows.find((x) => x.summary.employeeId === rekha)!;
    expect(r.cells).toEqual({ "2025-10-01": "HOLIDAY" });
    expect(r.summary.monthlySalary).toBeNull(); // no money for the manager
    expect(grid.rows.find((x) => x.summary.employeeId === late)).toMatchObject({ from: "2025-10-15", to: "2025-10-31" });
  });

  it("a Holiday can still be planned ahead in next month", async () => {
    const next = addDaysInZone(monthRange(toMonthParam()).to, 3);
    await mark(rekha, toDateParam(next), "HOLIDAY", manager);
  });
});
