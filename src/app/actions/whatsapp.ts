"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { requirePermission } from "@/lib/auth/guards";
import { toActionError, type ActionResult } from "@/lib/errors";
import { connectWhatsapp, finishSetup, type ConnectInput, type ConnectResult } from "@/lib/services/whatsapp-connection";

const metaId = z.string().regex(/^\d{5,30}$/);
const connectSchema = z.object({ code: z.string().min(1).max(4000), businessAccountId: metaId, phoneNumberId: metaId.nullish() });

/** Owner: Meta's popup finished; turns its one-time code into the shop's connection. */
export async function connectWhatsappAction(input: ConnectInput): Promise<ActionResult<ConnectResult>> {
  try {
    const user = await requirePermission("settings.manage");
    const parsed = connectSchema.safeParse(input);
    if (!parsed.success) return { ok: false, error: "Meta's answer was incomplete. Please press Connect again." };
    return { ok: true, data: await connectWhatsapp(parsed.data, user) };
  } catch (err) {
    return toActionError(err);
  } finally {
    revalidatePath("/", "layout");
  }
}

/** Owner: does the setup steps that failed the first time. */
export async function finishWhatsappSetupAction(): Promise<ActionResult<{ warning: string | null }>> {
  try {
    const user = await requirePermission("settings.manage");
    return { ok: true, data: { warning: await finishSetup(user) } };
  } catch (err) {
    return toActionError(err);
  } finally {
    revalidatePath("/", "layout");
  }
}
