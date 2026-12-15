"use server";

import { revalidatePath } from "next/cache";
import { requirePermission } from "@/lib/auth/guards";
import { toActionError, type ActionResult } from "@/lib/errors";
import { customerEditSchema, fieldErrors, type CustomerEditInput } from "@/lib/validation/schemas";
import { deleteCustomer, markCustomerMessageSent, updateCustomer } from "@/lib/services/customers";
import { logReminderSent } from "@/lib/services/service-reminders";
import { phoneKey } from "@/lib/phone";

const INVALID = "Please fix the highlighted fields.";

export async function updateCustomerAction(key: string, input: CustomerEditInput): Promise<ActionResult> {
  try {
    const user = await requirePermission("customer.manage");
    const parsed = customerEditSchema.safeParse(input);
    if (!parsed.success) return { ok: false, error: INVALID, fieldErrors: fieldErrors(parsed.error) };
    const k = phoneKey(key);
    if (!k) return { ok: false, error: "Customer not found.", code: "NOT_FOUND" };
    await updateCustomer(k, parsed.data, user);
    revalidatePath("/customers", "layout");
    return { ok: true, data: undefined };
  } catch (err) {
    return toActionError(err);
  }
}

export async function deleteCustomerAction(key: string): Promise<ActionResult> {
  try {
    const user = await requirePermission("customer.delete");
    const k = phoneKey(key);
    if (!k) return { ok: false, error: "Customer not found.", code: "NOT_FOUND" };
    await deleteCustomer(k, user);
    revalidatePath("/customers", "layout");
    return { ok: true, data: undefined };
  } catch (err) {
    return toActionError(err);
  }
}

/** Staff opened WhatsApp with a servicing / replacement reminder. */
export async function reminderSentAction(enquiryId: string): Promise<ActionResult<{ nextOn: string | null }>> {
  try {
    const user = await requirePermission("customer.manage");
    const result = await logReminderSent(String(enquiryId ?? ""), user);
    revalidatePath("/customers", "layout");
    return { ok: true, data: result };
  } catch (err) {
    return toActionError(err);
  }
}

/** Staff opened WhatsApp with the payment-due or we-miss-you text. */
export async function customerMessageSentAction(key: string, kind: "payment" | "missYou"): Promise<ActionResult> {
  try {
    const user = await requirePermission("customer.manage");
    const k = phoneKey(key);
    if (!k || (kind !== "payment" && kind !== "missYou")) return { ok: false, error: "Customer not found.", code: "NOT_FOUND" };
    await markCustomerMessageSent(k, kind, user);
    revalidatePath(`/customers/${k}`);
    return { ok: true, data: undefined };
  } catch (err) {
    return toActionError(err);
  }
}
