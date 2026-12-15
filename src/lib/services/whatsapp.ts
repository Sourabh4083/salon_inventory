import { prisma } from "@/lib/db";
import type { Prisma } from "@/generated/prisma/client";
import type { ChatMessageStatus } from "@/generated/prisma/enums";
import { recordAudit } from "@/lib/services/audit";
import { recordCustomer } from "@/lib/services/customers";
import { phoneKey } from "@/lib/phone";
import { replyDue, type ShopHours } from "@/lib/shop-hours";
import { loadShopHours } from "@/lib/services/settings";
import type { IncomingMessage, OtherMessage, StatusUpdate, WebhookEvents } from "@/lib/whatsapp-webhook";

/**
 * Saves what Meta's webhook delivers:
 *  - customer messages: the sender becomes a customer (source "WhatsApp ad" when they came from
 *    an ad, else "WhatsApp"), the message goes into their chat (once, however often Meta sends it),
 *    and someone new (never billed, not already on the call list) is added to Calls;
 *  - receipts for our replies (sent / delivered / read / failed);
 *  - replies typed in the WhatsApp Business app on the shop's phone (Coexistence echoes);
 *  - the one-time import of older chats (history).
 * Chats and their text are kept forever.
 */

type Tx = Prisma.TransactionClient;

export type SaveResult = { saved: number; duplicates: number; leadsAdded: number };

/** "919876543210" → "+91 98765 43210", so the number reads like one staff would type. */
export function displayPhone(from: string) {
  return from.length === 12 && from.startsWith("91") ? `+91 ${from.slice(2, 7)} ${from.slice(7)}` : `+${from}`;
}

const MEDIA_WORD: Record<string, string> = {
  image: "Photo",
  video: "Video",
  audio: "Voice note",
  document: "Document",
  sticker: "Sticker",
  location: "Location",
  contacts: "Contact card",
  reaction: "Reaction",
  template: "Template",
};

/** The one line shown under the customer's name in the chat list. */
export function previewOf(type: string, text: string | null): string {
  const t = text?.replace(/\s+/g, " ").trim();
  return (t || `[${MEDIA_WORD[type] ?? "Message"}]`).slice(0, 120);
}

type ChatTouch = {
  at: Date;
  preview: string;
  /** The customer wrote: counts as unread, opens a closed chat, starts the 24-hour window. */
  incoming?: boolean;
  /** Someone at the shop answered (app or phone): the chat is no longer unread. */
  answered?: boolean;
  /** Status for a chat that doesn't exist yet. */
  createAs?: "OPEN" | "DONE";
  /** A live customer message: when it becomes late if nobody answers (shop hours applied). */
  dueAt?: Date;
  /** The ad the customer messaged from. */
  ad?: { id: string; headline: string | null } | null;
};

/** Creates or updates the customer's chat; returns its id. Older messages (history) never move the "last message" back. */
export async function touchChat(tx: Tx, customerId: string, t: ChatTouch): Promise<string> {
  const select = { id: true, lastMessageAt: true, lastIncomingAt: true, awaitingSince: true } as const;
  let chat = await tx.chat.findUnique({ where: { customerId }, select });
  if (!chat) {
    // createMany + skipDuplicates: two deliveries at once can't both create it.
    const { count } = await tx.chat.createMany({
      data: [
        {
          customerId,
          status: t.createAs ?? "OPEN",
          unreadCount: t.incoming && t.createAs !== "DONE" ? 1 : 0,
          lastMessageAt: t.at,
          lastMessagePreview: t.preview,
          lastIncomingAt: t.incoming ? t.at : null,
          awaitingSince: t.dueAt ? t.at : null,
          replyDueAt: t.dueAt ?? null,
          lastAdId: t.ad?.id ?? null,
          lastAdHeadline: t.ad?.headline ?? null,
        },
      ],
      skipDuplicates: true,
    });
    chat = await tx.chat.findUniqueOrThrow({ where: { customerId }, select });
    if (count) return chat.id;
  }
  const data: Prisma.ChatUpdateInput = {};
  if (t.at > chat.lastMessageAt) {
    data.lastMessageAt = t.at;
    data.lastMessagePreview = t.preview;
  }
  if (t.incoming && (!chat.lastIncomingAt || t.at > chat.lastIncomingAt)) data.lastIncomingAt = t.at;
  if (t.incoming && t.createAs !== "DONE") {
    data.unreadCount = { increment: 1 };
    data.status = "OPEN";
  }
  if (t.answered && t.at >= chat.lastMessageAt) data.unreadCount = 0;
  // Waiting starts at the first unanswered message and ends with any reply after it.
  if (t.dueAt && !chat.awaitingSince) {
    data.awaitingSince = t.at;
    data.replyDueAt = t.dueAt;
  }
  if (t.answered && chat.awaitingSince && t.at >= chat.awaitingSince) {
    data.awaitingSince = null;
    data.replyDueAt = null;
  }
  if (t.ad && t.at >= chat.lastMessageAt) {
    data.lastAdId = t.ad.id;
    data.lastAdHeadline = t.ad.headline;
  }
  if (Object.keys(data).length) await tx.chat.update({ where: { id: chat.id }, data });
  return chat.id;
}

/* ---------- Customer messages ---------- */

async function saveIncoming(m: IncomingMessage, result: SaveResult, hours: ShopHours & { replyTargetMinutes: number }) {
  const key = phoneKey(m.from);
  if (!key) return;
  await prisma.$transaction(async (tx) => {
    const source = m.fromAd ? "WHATSAPP_AD" : "WHATSAPP_ORGANIC";
    const customerId = (await recordCustomer(tx, {
      phone: displayPhone(m.from),
      name: m.name,
      source,
      at: m.at,
      adId: m.fromAd ? m.ad?.id : null,
      adHeadline: m.fromAd ? m.ad?.headline : null,
      nameMode: "fill",
    }))!;
    const { count } = await tx.customerContact.createMany({
      data: [{ customerId, channel: source, receivedAt: m.at, waMessageId: m.id, text: m.text, adId: m.ad?.id, adHeadline: m.ad?.headline, adUrl: m.ad?.url, ctwaClid: m.ad?.ctwaClid }],
      skipDuplicates: true,
    });
    if (!count) {
      result.duplicates++;
      return;
    }
    result.saved++;
    await tx.customer.updateMany({ where: { id: customerId, OR: [{ lastMessageAt: null }, { lastMessageAt: { lt: m.at } }] }, data: { lastMessageAt: m.at } });

    const chatId = await touchChat(tx, customerId, {
      at: m.at,
      preview: previewOf(m.type, m.text),
      incoming: true,
      dueAt: replyDue(m.at, hours, hours.replyTargetMinutes),
      ad: m.fromAd && m.ad?.id ? { id: m.ad.id, headline: m.ad.headline } : null,
    });
    await tx.chatMessage.createMany({
      data: [{ chatId, direction: "IN", origin: "CUSTOMER", waMessageId: m.id, type: m.type, text: m.text, mediaId: m.media?.id, mediaMime: m.media?.mime, status: "RECEIVED", at: m.at }],
      skipDuplicates: true,
    });

    // A new enquiry: on the call list, unless they are a known customer or already listed.
    const [billed, listed] = await Promise.all([
      tx.bill.count({ where: { customerPhoneKey: key, status: "COMPLETED" } }),
      tx.enquiry.count({ where: { phoneKey: key, kind: "LEAD", status: { in: ["NEW", "NO_ANSWER", "CALL_BACK", "COMING"] } } }),
    ]);
    if (billed || listed) return;
    const customer = await tx.customer.findUniqueOrThrow({ where: { id: customerId }, select: { name: true, phone: true } });
    // What they asked; the ad itself shows as the source label on Calls.
    const interest = m.text ?? (m.fromAd && m.ad?.headline ? `Ad: ${m.ad.headline}` : null);
    const lead = await tx.enquiry.create({
      data: { name: customer.name, phone: customer.phone, phoneKey: key, interest: interest?.slice(0, 200) ?? null, createdById: null, createdAt: m.at },
    });
    result.leadsAdded++;
    await recordAudit(tx, {
      action: "WHATSAPP_MESSAGE_RECEIVED",
      entityType: "Enquiry",
      entityId: lead.id,
      summary: `WhatsApp message from ${customer.name ? `${customer.name} (${customer.phone})` : customer.phone}${m.fromAd ? " via an ad" : ""}: added to Calls`,
    });
  });
}

export async function saveIncomingMessages(messages: IncomingMessage[]): Promise<SaveResult> {
  const result: SaveResult = { saved: 0, duplicates: 0, leadsAdded: 0 };
  if (!messages.length) return result;
  const hours = await loadShopHours();
  for (const m of messages) await saveIncoming(m, result, hours);
  return result;
}

/* ---------- Receipts for our messages ---------- */

const RANK: Record<ChatMessageStatus, number> = { PENDING: 0, SENT: 1, DELIVERED: 2, READ: 3, FAILED: 1, RECEIVED: 9 };

/** Ticks only move forward (Meta may deliver "read" before "delivered"); "failed" only replaces pending/sent. */
export async function applyStatuses(statuses: StatusUpdate[]): Promise<number> {
  let changed = 0;
  for (const s of statuses) {
    const lower = (Object.keys(RANK) as ChatMessageStatus[]).filter((k) => (s.status === "FAILED" ? k === "PENDING" || k === "SENT" : RANK[k] < RANK[s.status] && k !== "RECEIVED"));
    const { count } = await prisma.chatMessage.updateMany({
      where: { waMessageId: s.waMessageId, direction: "OUT", status: { in: lower } },
      data: { status: s.status, ...(s.status === "FAILED" ? { error: s.error ?? "Not delivered." } : {}) },
    });
    changed += count;
  }
  return changed;
}

/* ---------- Replies typed on the phone, and older chats ---------- */

const HISTORY_STATUS: Record<string, ChatMessageStatus> = { READ: "READ", PLAYED: "READ", DELIVERED: "DELIVERED", SENT: "SENT", PENDING: "SENT", ERROR: "FAILED", FAILED: "FAILED" };

async function saveOther(m: OtherMessage, kind: "echo" | "history"): Promise<boolean> {
  const key = phoneKey(m.customer);
  if (!key) return false;
  return prisma.$transaction(async (tx) => {
    if (await tx.chatMessage.count({ where: { waMessageId: m.id } })) return false;
    const customerId = (await recordCustomer(tx, {
      phone: displayPhone(m.customer),
      name: null,
      // Someone the shop wrote to first, or an old chat: they did reach us on WhatsApp.
      source: kind === "echo" ? "OTHER" : "WHATSAPP_ORGANIC",
      at: m.at,
      nameMode: "fill",
    }))!;
    const incoming = m.direction === "IN";
    const chatId = await touchChat(tx, customerId, {
      at: m.at,
      preview: previewOf(m.type, m.text),
      // Imported messages are old: never unread, and a chat that only has history starts as Done.
      incoming: incoming && kind === "echo",
      answered: !incoming && kind === "echo",
      createAs: kind === "history" ? "DONE" : "OPEN",
    });
    if (incoming && kind === "history") {
      await tx.chat.updateMany({ where: { id: chatId, OR: [{ lastIncomingAt: null }, { lastIncomingAt: { lt: m.at } }] }, data: { lastIncomingAt: m.at } });
    }
    const { count } = await tx.chatMessage.createMany({
      data: [
        {
          chatId,
          direction: m.direction,
          origin: incoming ? "CUSTOMER" : "PHONE",
          waMessageId: m.id,
          type: m.type,
          text: m.text,
          mediaId: m.media?.id,
          mediaMime: m.media?.mime,
          status: incoming ? "RECEIVED" : (HISTORY_STATUS[m.status ?? ""] ?? "SENT"),
          fromHistory: kind === "history",
          at: m.at,
        },
      ],
      skipDuplicates: true,
    });
    return count > 0;
  });
}

export type EventsResult = SaveResult & { statuses: number; echoes: number; history: number };

export async function saveWebhookEvents(events: WebhookEvents): Promise<EventsResult> {
  const result: EventsResult = { ...(await saveIncomingMessages(events.messages)), statuses: 0, echoes: 0, history: 0 };
  for (const e of events.echoes) if (await saveOther(e, "echo")) result.echoes++;
  for (const h of events.history) if (await saveOther(h, "history")) result.history++;
  // Last, so a receipt for a phone reply in the same delivery finds its message.
  result.statuses = await applyStatuses(events.statuses);
  return result;
}
