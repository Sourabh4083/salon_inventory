"use server";

import { revalidatePath } from "next/cache";
import { requirePermission } from "@/lib/auth/guards";
import { toActionError, type ActionResult } from "@/lib/errors";
import { customerCreateSchema, customerEditSchema, fieldErrors, type CustomerCreateInput, type CustomerEditInput } from "@/lib/validation/schemas";
import { createCustomer, deleteCustomer, updateCustomer } from "@/lib/services/customers";
import { phoneKey } from "@/lib/phone";

const INVALID = "Please fix the highlighted fields.";

export async function createCustomerAction(input: CustomerCreateInput): Promise<ActionResult<{ phoneKey: string }>> {
  try {
    const user = await requirePermission("customer.manage");
    const parsed = customerCreateSchema.safeParse(input);
    if (!parsed.success) return { ok: false, error: INVALID, fieldErrors: fieldErrors(parsed.error) };
    const result = await createCustomer(parsed.data, user);
    revalidatePath("/customers");
    return { ok: true, data: result };
  } catch (err) {
    return toActionError(err);
  }
}

export async function updateCustomerAction(key: string, input: CustomerEditInput): Promise<ActionResult> {
  try {
    const user = await requirePermission("customer.manage");
    const parsed = customerEditSchema.safeParse(input);
    if (!parsed.success) return { ok: false, error: INVALID, fieldErrors: fieldErrors(parsed.error) };
    const k = phoneKey(key);
    if (!k) return { ok: false, error: "Customer not found.", code: "NOT_FOUND" };
    await updateCustomer(k, parsed.data, user);
    revalidatePath("/customers");
    revalidatePath(`/customers/${k}`);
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
    revalidatePath("/customers");
    return { ok: true, data: undefined };
  } catch (err) {
    return toActionError(err);
  }
}
