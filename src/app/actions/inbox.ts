"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { requirePermission } from "@/lib/auth/guards";
import { toActionError, type ActionResult } from "@/lib/errors";
import { clearWaiting, inboxTemplates, REPLY_MAX, sendPhoto, sendReply, sendTemplateReply, markChatVisited, setChatEmployees, setChatStatus, setLeadStage, type ChatMessageDTO, type StageChoice } from "@/lib/services/inbox";
import { setOffers } from "@/lib/services/broadcasts";
import { setLeadSettings, setQuickReplies } from "@/lib/services/settings";
import { isShopTime } from "@/lib/shop-hours";
import { phoneKey } from "@/lib/phone";
import { CALL_RESULTS } from "@/lib/validation/schemas";
import type { TemplateInfo } from "@/lib/whatsapp-api";

const id = z.string().min(1).max(100);

// No revalidatePath in the chat actions: the WhatsApp screen re-reads itself through /api/inbox, and
// revalidating would make Next send the whole page again. Every other page is read fresh when opened.

export async function sendReplyAction(chatId: string, text: string): Promise<ActionResult<ChatMessageDTO>> {
  try {
    const user = await requirePermission("inbox.use");
    const parsed = z.object({ chatId: id, text: z.string().max(REPLY_MAX) }).safeParse({ chatId, text });
    if (!parsed.success) return { ok: false, error: "That message can't be sent." };
    const m = await sendReply(parsed.data.chatId, parsed.data.text, user);
    return { ok: true, data: m };
  } catch (err) {
    return toActionError(err);
  }
}

export async function sendPhotoAction(form: FormData): Promise<ActionResult<ChatMessageDTO>> {
  const chatId = String(form.get("chatId") ?? "");
  try {
    const user = await requirePermission("inbox.use");
    const file = form.get("photo");
    if (!id.safeParse(chatId).success || !(file instanceof File)) return { ok: false, error: "Pick a photo first." };
    const caption = form.get("caption");
    const m = await sendPhoto(chatId, file, typeof caption === "string" ? caption : null, user);
    return { ok: true, data: m };
  } catch (err) {
    return toActionError(err);
  }
}

export async function loadTemplatesAction(): Promise<ActionResult<TemplateInfo[]>> {
  try {
    const user = await requirePermission("inbox.use");
    return { ok: true, data: await inboxTemplates(user) };
  } catch (err) {
    return toActionError(err);
  }
}

export async function sendTemplateAction(chatId: string, name: string, language: string, values: string[]): Promise<ActionResult<ChatMessageDTO>> {
  try {
    const user = await requirePermission("inbox.use");
    const parsed = z.object({ chatId: id, name: z.string().min(1).max(512), language: z.string().min(2).max(20), values: z.array(z.string().max(1024)).max(30) }).safeParse({ chatId, name, language, values });
    if (!parsed.success) return { ok: false, error: "That template can't be sent." };
    const m = await sendTemplateReply(parsed.data.chatId, parsed.data.name, parsed.data.language, parsed.data.values, user);
    return { ok: true, data: m };
  } catch (err) {
    return toActionError(err);
  }
}

export async function setChatStatusAction(chatId: string, status: "OPEN" | "DONE"): Promise<ActionResult> {
  try {
    const user = await requirePermission("inbox.use");
    const parsed = z.object({ chatId: id, status: z.enum(["OPEN", "DONE"]) }).safeParse({ chatId, status });
    if (!parsed.success) return { ok: false, error: "Chat not found." };
    await setChatStatus(parsed.data.chatId, parsed.data.status, user);
    return { ok: true, data: undefined };
  } catch (err) {
    return toActionError(err);
  }
}

export async function setChatEmployeesAction(chatId: string, employeeIds: string[]): Promise<ActionResult> {
  try {
    const user = await requirePermission("inbox.use");
    const parsed = z.object({ chatId: id, employeeIds: z.array(id).max(20) }).safeParse({ chatId, employeeIds });
    if (!parsed.success) return { ok: false, error: "Pick employees from the list." };
    await setChatEmployees(parsed.data.chatId, parsed.data.employeeIds, user);
    return { ok: true, data: undefined };
  } catch (err) {
    return toActionError(err);
  }
}

export async function setQuickRepliesAction(replies: string[]): Promise<ActionResult> {
  try {
    const user = await requirePermission("settings.manage");
    const parsed = z.array(z.string().max(1000)).max(50).safeParse(replies);
    if (!parsed.success) return { ok: false, error: "Each quick reply can be at most 1000 characters." };
    await setQuickReplies(parsed.data, user.id);
    revalidatePath("/settings", "layout");
    return { ok: true, data: undefined };
  } catch (err) {
    return toActionError(err);
  }
}

/** Offers, reminders and templates on or off for this customer (STOP). */
export async function setChatOffersAction(phone: string, on: boolean): Promise<ActionResult> {
  try {
    const user = await requirePermission("customer.manage");
    const key = phoneKey(phone);
    if (!key) return { ok: false, error: "Customer not found.", code: "NOT_FOUND" };
    await setOffers(key, on === true, user);
    return { ok: true, data: undefined };
  } catch (err) {
    return toActionError(err);
  }
}

export async function clearWaitingAction(chatId: string): Promise<ActionResult> {
  try {
    const user = await requirePermission("inbox.use");
    if (!id.safeParse(chatId).success) return { ok: false, error: "Chat not found." };
    await clearWaiting(chatId, user);
    return { ok: true, data: undefined };
  } catch (err) {
    return toActionError(err);
  }
}

export async function setLeadStageAction(chatId: string, result: StageChoice, date: string | null, more: { noDate?: boolean; note?: string } = {}): Promise<ActionResult> {
  try {
    const user = await requirePermission("inbox.use");
    const parsed = z
      .object({ chatId: id, result: z.enum(CALL_RESULTS, "Pick a result."), date: z.string().max(10).nullable(), noDate: z.boolean().optional(), note: z.string().trim().max(300, "A note can be at most 300 characters.").optional() })
      .safeParse({ chatId, result, date, ...more });
    if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? "Pick a result." };
    const { noDate, note } = parsed.data;
    await setLeadStage(parsed.data.chatId, parsed.data.result, parsed.data.date, user, { noDate, note });
    return { ok: true, data: undefined };
  } catch (err) {
    return toActionError(err);
  }
}

export async function markChatVisitedAction(chatId: string): Promise<ActionResult> {
  try {
    const user = await requirePermission("inbox.use");
    if (!id.safeParse(chatId).success) return { ok: false, error: "Chat not found." };
    await markChatVisited(chatId, user);
    return { ok: true, data: undefined };
  } catch (err) {
    return toActionError(err);
  }
}

const leadSettingsSchema = z
  .object({
    opens: z.string().refine(isShopTime, "Use a time like 10:00."),
    closes: z.string().refine(isShopTime, "Use a time like 20:00."),
    replyTargetMinutes: z.coerce.number().int().min(1, "At least 1 minute.").max(600, "At most 600 minutes."),
    summaryPhones: z.array(z.string().trim()).max(5, "At most 5 numbers."),
  })
  .refine((v) => v.opens < v.closes, { path: ["closes"], message: "Closing must be after opening." })
  .transform((v, ctx) => {
    const phones: string[] = [];
    for (const p of v.summaryPhones.filter(Boolean)) {
      if (!phoneKey(p)) ctx.addIssue({ code: "custom", path: ["summaryPhones"], message: `${p} is not a phone number.` });
      else phones.push(p);
    }
    return { ...v, summaryPhones: [...new Set(phones)] };
  });

export async function setLeadSettingsAction(input: { opens: string; closes: string; replyTargetMinutes: number | string; summaryPhones: string[] }): Promise<ActionResult> {
  try {
    const user = await requirePermission("settings.manage");
    const parsed = leadSettingsSchema.safeParse(input);
    if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? "Please check the fields." };
    await setLeadSettings(parsed.data, user.id);
    revalidatePath("/settings", "layout");
    return { ok: true, data: undefined };
  } catch (err) {
    return toActionError(err);
  }
}
