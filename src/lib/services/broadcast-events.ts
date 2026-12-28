import { prisma } from "@/lib/db";
import type { Prisma } from "@/generated/prisma/client";
import type { BroadcastState, ChatMessageStatus } from "@/generated/prisma/enums";
import type { StatusUpdate } from "@/lib/whatsapp-webhook";
import { AppError } from "@/lib/errors";
import { STOPPED_TEXT } from "@/lib/customer-messages";

/** What Meta's webhook means for bulk messages: receipts, "Stop offers", and answers from people without a chat. */

type Tx = Prisma.TransactionClient;

/**
 * Meta error numbers that stop the whole account, not one person: request, spam and volume limits,
 * payment, a locked or unregistered number, an ended token, or a template that can't be used.
 * The bulk message pauses and can be continued once it is solved.
 */
const ACCOUNT_ERRORS = new Set([0, 3, 4, 10, 190, 200, 368, 80007, 130429, 131005, 131031, 131042, 131045, 131048, 132000, 132001, 132005, 132007, 132012, 132015, 132016, 133010]);
export const isAccountError = (code: number | null) => code !== null && ACCOUNT_ERRORS.has(code);

/** Meta: this person has stopped marketing messages from the shop. */
export const OPTED_OUT_CODE = 131050;

export async function turnOffersOff(tx: Tx, phoneKey: string, at: Date): Promise<void> {
  const last = await tx.broadcastRecipient.findFirst({ where: { phoneKey, sentAt: { not: null, lte: new Date(at.getTime() + 60_000) } }, orderBy: { sentAt: "desc" }, select: { broadcastId: true } });
  await tx.offersOff.createMany({ data: [{ phoneKey, at, broadcastId: last?.broadcastId }], skipDuplicates: true });
}

/**
 * STOP covers every message the shop starts: bulk messages, templates, reminders, payment-due and
 * we-miss-you texts. Typed answers in the chat stay possible.
 */
export async function assertMessagesAllowed(db: Pick<Tx, "offersOff">, phoneKey: string | null): Promise<void> {
  if (phoneKey && (await db.offersOff.count({ where: { phoneKey } }))) throw new AppError(STOPPED_TEXT, "VALIDATION");
}

const CHAT_STATUS: Partial<Record<BroadcastState, ChatMessageStatus>> = { SENT: "SENT", DELIVERED: "DELIVERED", READ: "READ", FAILED: "FAILED" };

/**
 * Bulk messages make no chat of their own (hundreds of empty chats would bury the real ones), so
 * when someone answers, what they are answering is put into their chat.
 */
export async function bulkIntoChat(tx: Tx, phoneKey: string, chatId: string): Promise<void> {
  const sent = await tx.broadcastRecipient.findMany({ where: { phoneKey, waMessageId: { not: null } }, orderBy: { sentAt: "desc" }, take: 5, include: { broadcast: true } });
  if (!sent.length) return;
  await tx.chatMessage.createMany({ data: sent.map((r) => bulkChatRow(r, r.broadcast, chatId)), skipDuplicates: true });
}

type Sent = { name: string | null; waMessageId: string | null; state: BroadcastState; error: string | null; sentAt: Date | null };
type Source = { id: string; text: string; blanks: string[]; templateName: string; mediaId: string | null; mediaMime: string | null; createdById: string | null };

export function bulkChatRow(r: Sent, b: Source, chatId: string): Prisma.ChatMessageCreateManyInput {
  return {
    chatId,
    direction: "OUT",
    origin: "APP",
    type: "template",
    text: fillBulk(b.text, bulkValues(b.blanks, r.name)),
    templateName: b.templateName,
    mediaId: b.mediaId,
    mediaMime: b.mediaMime,
    waMessageId: r.waMessageId,
    status: CHAT_STATUS[r.state] ?? "SENT",
    error: r.error,
    sentById: b.createdById,
    broadcastId: b.id,
    at: r.sentAt ?? new Date(),
  };
}

/** Meta refuses blanks with line breaks or long runs of spaces. */
export const bulkValues = (blanks: string[], name: string | null): string[] => blanks.map((b) => b.replaceAll("{name}", name?.trim() || "there").replace(/\s+/g, " ").trim() || "-");

/** The stored text has its blanks in order of appearance ({{1}}, {{name}}, ...). */
export function fillBulk(text: string, values: string[]): string {
  const keys: string[] = [];
  return text.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (whole, key: string) => {
    if (!keys.includes(key)) keys.push(key);
    return values[keys.indexOf(key)] ?? whole;
  });
}

const BEFORE: Record<StatusUpdate["status"], BroadcastState[]> = {
  SENT: ["SENDING"],
  DELIVERED: ["SENDING", "SENT"],
  READ: ["SENDING", "SENT", "DELIVERED"],
  FAILED: ["SENDING", "SENT"],
};

/** Receipts for bulk messages. Ticks only move forward. */
export async function bulkStatuses(statuses: StatusUpdate[]): Promise<void> {
  if (!statuses.length) return;
  const known = await prisma.broadcastRecipient.findMany({ where: { waMessageId: { in: statuses.map((s) => s.waMessageId) } }, select: { id: true, waMessageId: true, broadcastId: true, phoneKey: true } });
  const byId = new Map(known.map((r) => [r.waMessageId, r]));
  for (const s of statuses) {
    const r = byId.get(s.waMessageId);
    if (!r) continue;
    if (s.status === "FAILED" && isAccountError(s.code)) {
      // Not this person's fault: back in the queue, and stop until the owner has solved it.
      await prisma.$transaction(async (tx) => {
        const { count } = await tx.broadcastRecipient.updateMany({ where: { id: r.id, waMessageId: s.waMessageId, state: { in: BEFORE.FAILED } }, data: { state: "QUEUED", waMessageId: null, sentAt: null } });
        if (!count) return;
        await tx.chatMessage.deleteMany({ where: { waMessageId: s.waMessageId, broadcastId: r.broadcastId } });
        await tx.broadcast.updateMany({ where: { id: r.broadcastId, status: { not: "STOPPED" } }, data: { status: "PAUSED", pauseReason: s.error ?? "WhatsApp stopped the messages." } });
      });
      continue;
    }
    await prisma.broadcastRecipient.updateMany({
      where: { id: r.id, state: { in: BEFORE[s.status] } },
      data: { state: s.status, ...(s.status === "FAILED" ? { error: s.error ?? "Not delivered." } : {}) },
    });
    if (s.status === "FAILED" && s.code === OPTED_OUT_CODE) await prisma.$transaction((tx) => turnOffersOff(tx, r.phoneKey, s.at));
  }
}
