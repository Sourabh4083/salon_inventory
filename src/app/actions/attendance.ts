"use server";

import { revalidatePath } from "next/cache";
import { requirePermission } from "@/lib/auth/guards";
import { toActionError, type ActionResult } from "@/lib/errors";
import { attendanceMarkSchema, type AttendanceMarkInput } from "@/lib/validation/schemas";
import { absenceCutForMonth, markAllPresent, markAttendance, removeShopClosed, setShopClosed, type MonthPayChanges } from "@/lib/services/attendance";
import { isMonthParam, parseDateParam } from "@/lib/dates";

function revalidateAttendance() {
  revalidatePath("/attendance");
  revalidatePath("/employees", "layout");
}

export async function markAttendanceAction(input: AttendanceMarkInput): Promise<ActionResult> {
  try {
    const user = await requirePermission("attendance.mark");
    const parsed = attendanceMarkSchema.safeParse(input);
    if (!parsed.success) return { ok: false, error: "Pick a day and what to mark." };
    await markAttendance(parsed.data, user);
    revalidateAttendance();
    return { ok: true, data: undefined };
  } catch (err) {
    return toActionError(err);
  }
}

export async function markAllPresentAction(date: string): Promise<ActionResult<number>> {
  try {
    const user = await requirePermission("attendance.mark");
    const day = parseDateParam(date);
    if (!day) return { ok: false, error: "Pick a day." };
    const count = await markAllPresent(day, user);
    revalidateAttendance();
    return { ok: true, data: count };
  } catch (err) {
    return toActionError(err);
  }
}

/** Owner: the whole shop is closed on this day (paid for everyone). Returns how many marks were removed. */
export async function setShopClosedAction(date: string, note: string): Promise<ActionResult<number>> {
  try {
    const user = await requirePermission("employee.manage");
    const day = parseDateParam(date);
    if (!day) return { ok: false, error: "Pick a day." };
    const removed = await setShopClosed(day, note.slice(0, 100), user);
    revalidateAttendance();
    return { ok: true, data: removed };
  } catch (err) {
    return toActionError(err);
  }
}

/** Owner: the shop was open on this day after all. */
export async function removeShopClosedAction(date: string): Promise<ActionResult> {
  try {
    const user = await requirePermission("employee.manage");
    const day = parseDateParam(date);
    if (!day) return { ok: false, error: "Pick a day." };
    await removeShopClosed(day, user);
    revalidateAttendance();
    return { ok: true, data: undefined };
  } catch (err) {
    return toActionError(err);
  }
}

/** Owner: the month's salary, pay cut and extra pay, to pre-fill the salary payment. */
export async function absenceCutAction(employeeId: string, month: string): Promise<ActionResult<MonthPayChanges>> {
  try {
    const user = await requirePermission("employee.manage");
    if (!isMonthParam(month)) return { ok: false, error: "Choose a month." };
    return { ok: true, data: await absenceCutForMonth(employeeId, month, user) };
  } catch (err) {
    return toActionError(err);
  }
}
