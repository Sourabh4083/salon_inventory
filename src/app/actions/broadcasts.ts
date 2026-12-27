"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { requirePermission } from "@/lib/auth/guards";
import { toActionError, type ActionResult } from "@/lib/errors";
import { phoneKey } from "@/lib/phone";
import { AUDIENCE_KINDS, findAudience, listBroadcasts, resumeBroadcast, sendNextBatch, setOffers, startBroadcast, stopBroadcast, type Audience, type AudienceInput, type BroadcastDTO, type StartInput } from "@/lib/services/broadcasts";
import { addTemplate, removeTemplate, TEMPLATE_CATEGORIES, TEMPLATE_LANGUAGES } from "@/lib/services/whatsapp-templates";

const id = z.string().min(1).max(100);
const audienceSchema = z.object({ kind: z.enum(AUDIENCE_KINDS), tag: z.string().max(100).optional(), numbers: z.string().max(100_000, "That is too much text at once.").optional() });
const startSchema = z.object({ requestKey: z.uuid(), templateName: z.string().min(1).max(512), audience: audienceSchema, excluded: z.array(z.string().max(20)).max(20_000), count: z.number().int(), agreed: z.boolean() });
const templateSchema = z.object({ title: z.string().trim().min(1, "Give the template a title.").max(60), category: z.enum(TEMPLATE_CATEGORIES), language: z.enum(TEMPLATE_LANGUAGES), text: z.string().max(5000) });

const firstIssue = (e: z.ZodError) => e.issues[0]?.message ?? "Please check the fields.";

/** Owner: sends a new template to Meta for approval. */
export async function addTemplateAction(form: FormData): Promise<ActionResult> {
  try {
    const user = await requirePermission("settings.manage");
    const parsed = templateSchema.safeParse({ title: form.get("title"), category: form.get("category"), language: form.get("language"), text: form.get("text") });
    if (!parsed.success) return { ok: false, error: firstIssue(parsed.error) };
    const file = form.get("photo");
    const photo = file instanceof File && file.size ? { bytes: new Uint8Array(await file.arrayBuffer()), mime: file.type } : null;
    await addTemplate({ ...parsed.data, photo }, user);
    return { ok: true, data: undefined };
  } catch (err) {
    return toActionError(err);
  } finally {
    revalidatePath("/settings", "layout");
  }
}

export async function removeTemplateAction(name: string): Promise<ActionResult> {
  try {
    const user = await requirePermission("settings.manage");
    await removeTemplate(String(name ?? ""), user);
    return { ok: true, data: undefined };
  } catch (err) {
    return toActionError(err);
  } finally {
    revalidatePath("/settings", "layout");
  }
}

export async function findAudienceAction(input: AudienceInput): Promise<ActionResult<Audience>> {
  try {
    const user = await requirePermission("settings.manage");
    const parsed = audienceSchema.safeParse(input);
    if (!parsed.success) return { ok: false, error: firstIssue(parsed.error) };
    return { ok: true, data: await findAudience(parsed.data, user) };
  } catch (err) {
    return toActionError(err);
  }
}

export async function startBroadcastAction(input: StartInput): Promise<ActionResult<string>> {
  try {
    const user = await requirePermission("settings.manage");
    const parsed = startSchema.safeParse(input);
    if (!parsed.success) return { ok: false, error: firstIssue(parsed.error) };
    return { ok: true, data: await startBroadcast(parsed.data, user) };
  } catch (err) {
    return toActionError(err);
  }
}

/** Sends to the next few people and says how far it is. */
export async function sendNextBatchAction(broadcastId: string): Promise<ActionResult<BroadcastDTO>> {
  try {
    const user = await requirePermission("settings.manage");
    if (!id.safeParse(broadcastId).success) return { ok: false, error: "Bulk message not found." };
    await sendNextBatch(broadcastId, user);
    return { ok: true, data: (await listBroadcasts(user, broadcastId))[0] };
  } catch (err) {
    return toActionError(err);
  }
}

export async function resumeBroadcastAction(broadcastId: string): Promise<ActionResult> {
  try {
    const user = await requirePermission("settings.manage");
    await resumeBroadcast(String(broadcastId ?? ""), user);
    return { ok: true, data: undefined };
  } catch (err) {
    return toActionError(err);
  }
}

export async function stopBroadcastAction(broadcastId: string): Promise<ActionResult> {
  try {
    const user = await requirePermission("settings.manage");
    await stopBroadcast(String(broadcastId ?? ""), user);
    revalidatePath("/settings", "layout");
    return { ok: true, data: undefined };
  } catch (err) {
    return toActionError(err);
  }
}

/** Staff: this customer wants (no) offers. */
export async function setOffersAction(phone: string, on: boolean): Promise<ActionResult> {
  try {
    const user = await requirePermission("customer.manage");
    const key = phoneKey(phone);
    if (!key) return { ok: false, error: "Customer not found.", code: "NOT_FOUND" };
    await setOffers(key, on === true, user);
    revalidatePath("/customers", "layout");
    revalidatePath("/inbox", "layout");
    return { ok: true, data: undefined };
  } catch (err) {
    return toActionError(err);
  }
}
