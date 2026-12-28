import { prisma } from "@/lib/db";
import type { Prisma } from "@/generated/prisma/client";
import type { ChatMessageStatus, ChatOrigin, ChatStatus, EnquiryStatus, LeadSource } from "@/generated/prisma/enums";
import { AppError } from "@/lib/errors";
import type { SessionUser } from "@/lib/auth/session";
import { can } from "@/lib/permissions";
import { phoneKey } from "@/lib/phone";
import { previewOf, touchChat } from "@/lib/services/whatsapp";
import { assertMessagesAllowed } from "@/lib/services/broadcast-events";
import { isNoDate, logCall, markVisited, OPEN_STATUSES } from "@/lib/services/enquiries";
import { startOfDay } from "@/lib/dates";
import { LEAD_FILTERS, type DayRange, type InboxFilter, type LeadFilter } from "@/lib/inbox-params";
import { callLogSchema, type CallLogData } from "@/lib/validation/schemas";
import { adIdsForCampaign } from "@/lib/services/campaigns";
import { fillTemplate, listTemplates, sendImage, sendTemplate, sendText, uploadMedia, type TemplateInfo } from "@/lib/whatsapp-api";

/**
 * The shared WhatsApp inbox: one chat per customer, everything they sent and everything the shop
 * replied (from this app or from the phone). Owner and manager see every chat; the employee chips
 * only say who is looking after the customer.
 */

/** Meta allows free-form replies for 24 hours after the customer's last message; after that only a template. */
export const REPLY_WINDOW_MS = 24 * 60 * 60 * 1000;

function assertInbox(actor: SessionUser) {
  if (!can(actor.role, "inbox.use")) throw new AppError("You do not have permission to use the WhatsApp inbox.", "FORBIDDEN");
}

/* ---------- List ---------- */

/** Where the customer's lead stands (the same entry the Calls page shows). */
export type LeadStage = {
  id: string;
  status: EnquiryStatus;
  nextCallOn: string | null;
  comingOn: string | null;
  /** The newest note on it, from the chat or the Calls page. */
  note: { text: string; byName: string; at: string } | null;
};

export type ChatRowDTO = {
  id: string;
  name: string | null;
  phone: string;
  phoneKey: string;
  source: LeadSource;
  adHeadline: string | null;
  status: ChatStatus;
  unread: number;
  lastMessageAt: string;
  preview: string | null;
  employeeNames: string[];
  /** The first unanswered customer message; null when nothing is waiting. */
  awaitingSince: string | null;
  /** When the wait becomes (or became) late. */
  replyDueAt: string | null;
  /** The campaign of the latest ad they messaged from (or the ad's headline if Meta can't tell). */
  campaign: string | null;
  lead: LeadStage | null;
};

export type ChatListParams = { filter?: InboxFilter; search?: string; employeeId?: string; campaign?: string; lead?: LeadFilter | null; /** Only chats with a message in these days. */ range?: DayRange | null; page?: number; pageSize?: number };
export type ChatPage = { items: ChatRowDTO[]; total: number; page: number; pageSize: number; pageCount: number };

const rowSelect = {
  id: true,
  status: true,
  unreadCount: true,
  lastMessageAt: true,
  lastMessagePreview: true,
  awaitingSince: true,
  replyDueAt: true,
  lastAdId: true,
  lastAdHeadline: true,
  customer: { select: { name: true, phone: true, phoneKey: true, source: true, adHeadline: true } },
  employees: { select: { name: true }, orderBy: { name: "asc" } },
} satisfies Prisma.ChatSelect;

type Row = Prisma.ChatGetPayload<{ select: typeof rowSelect }>;

/** The newest LEAD entry per phone (open ones first), for the stage chip. */
async function leadStages(keys: string[]): Promise<Map<string, LeadStage>> {
  if (!keys.length) return new Map();
  const rows = await prisma.enquiry.findMany({
    where: { kind: "LEAD", phoneKey: { in: keys } },
    select: { id: true, phoneKey: true, status: true, nextCallOn: true, comingOn: true, createdAt: true, calls: { where: { note: { not: null } }, orderBy: { calledAt: "desc" }, take: 1, select: { note: true, calledAt: true, calledBy: { select: { name: true } } } } },
    orderBy: { createdAt: "desc" },
  });
  const out = new Map<string, LeadStage>();
  for (const r of rows) {
    const have = out.get(r.phoneKey);
    // An open entry wins over a newer closed one; otherwise the newest.
    if (have && (OPEN_STATUSES.includes(have.status) || !OPEN_STATUSES.includes(r.status))) continue;
    const [last] = r.calls;
    out.set(r.phoneKey, {
      id: r.id,
      status: r.status,
      nextCallOn: r.nextCallOn?.toISOString() ?? null,
      comingOn: r.comingOn?.toISOString() ?? null,
      note: last?.note ? { text: last.note, byName: last.calledBy.name, at: last.calledAt.toISOString() } : null,
    });
  }
  return out;
}

async function toRows(rows: Row[]): Promise<ChatRowDTO[]> {
  const adIds = [...new Set(rows.map((r) => r.lastAdId).filter((x): x is string => !!x))];
  const [stages, ads] = await Promise.all([
    leadStages(rows.map((r) => r.customer.phoneKey)),
    adIds.length ? prisma.metaAd.findMany({ where: { adId: { in: adIds } }, select: { adId: true, campaignName: true } }) : Promise.resolve([]),
  ]);
  const campaignOf = new Map(ads.map((a) => [a.adId, a.campaignName]));
  return rows.map((c) => ({
    id: c.id,
    name: c.customer.name,
    phone: c.customer.phone,
    phoneKey: c.customer.phoneKey,
    source: c.customer.source,
    adHeadline: c.customer.adHeadline,
    status: c.status,
    unread: c.unreadCount,
    lastMessageAt: c.lastMessageAt.toISOString(),
    preview: c.lastMessagePreview,
    employeeNames: c.employees.map((e) => e.name),
    awaitingSince: c.awaitingSince?.toISOString() ?? null,
    replyDueAt: c.replyDueAt?.toISOString() ?? null,
    campaign: c.lastAdId ? (campaignOf.get(c.lastAdId) ?? c.lastAdHeadline ?? "Ad") : null,
    lead: stages.get(c.customer.phoneKey) ?? null,
  }));
}

/** Chats where the customer or the shop wrote something in those days (salon time). Bulk messages don't count. */
function messagedIn(range: DayRange): Prisma.ChatWhereInput {
  return { messages: { some: { broadcastId: null, at: { gte: range.from, lte: range.to } } } };
}

/** Phone keys per lead filter, by each number's newest open entry (the one its stage chip shows). */
async function leadFilterKeys(): Promise<Record<LeadFilter, string[]>> {
  const rows = await prisma.enquiry.findMany({
    where: { kind: "LEAD", status: { in: OPEN_STATUSES } },
    distinct: ["phoneKey"],
    orderBy: [{ phoneKey: "asc" }, { createdAt: "desc" }],
    select: { phoneKey: true, status: true, comingOn: true },
  });
  const out: Record<LeadFilter, string[]> = { followup: [], coming: [], nodate: [] };
  for (const r of rows) {
    if (isNoDate(r)) out.nodate.push(r.phoneKey);
    else if (r.status === "COMING") out.coming.push(r.phoneKey);
    else if (r.status === "CALL_BACK" || r.status === "NO_ANSWER") out.followup.push(r.phoneKey);
  }
  return out;
}

type ChatScope = { range?: DayRange | null; lead?: LeadFilter | null; campaign?: string };

/** The dates, lead stage and campaign picked above the list; the tabs then split what is left. */
async function scopeWhere(p: ChatScope): Promise<Prisma.ChatWhereInput[]> {
  const and: Prisma.ChatWhereInput[] = [];
  if (p.range) and.push(messagedIn(p.range));
  if (p.lead) and.push({ customer: { phoneKey: { in: (await leadFilterKeys())[p.lead] } } });
  if (p.campaign) and.push({ customer: { contacts: { some: { adId: { in: await adIdsForCampaign(p.campaign) } } } } });
  return and;
}

export async function listChats(params: ChatListParams, actor: SessionUser): Promise<ChatPage> {
  assertInbox(actor);
  const filter = params.filter ?? "waiting";
  const and = await scopeWhere(params);
  if (filter === "waiting") and.push({ awaitingSince: { not: null } });
  if (filter === "open") and.push({ status: "OPEN" });
  if (filter === "done") and.push({ status: "DONE" });
  if (params.employeeId) and.push({ employees: { some: { id: params.employeeId } } });
  const q = params.search?.trim();
  if (q) {
    const digits = q.replace(/\D/g, "");
    and.push({
      OR: [
        { customer: { name: { contains: q, mode: "insensitive" } } },
        ...(digits.length >= 3 ? [{ customer: { phoneKey: { contains: digits.slice(-10) } } }] : []),
        { lastMessagePreview: { contains: q, mode: "insensitive" } },
      ],
    });
  }
  const where: Prisma.ChatWhereInput = { AND: and };
  const pageSize = params.pageSize ?? 30;
  const total = await prisma.chat.count({ where });
  const pageCount = Math.max(1, Math.ceil(total / pageSize));
  const page = Math.min(Math.max(1, params.page ?? 1), pageCount);
  // Waiting: whoever has waited longest first. Everything else: newest message first.
  const orderBy: Prisma.ChatOrderByWithRelationInput[] = filter === "waiting" ? [{ awaitingSince: "asc" }, { id: "asc" }] : [{ lastMessageAt: "desc" }, { id: "asc" }];
  const rows = await prisma.chat.findMany({ where, select: rowSelect, orderBy, skip: (page - 1) * pageSize, take: pageSize });
  return { items: await toRows(rows), total, page, pageSize, pageCount };
}

export async function inboxCounts(actor: SessionUser, now = new Date(), scope: ChatScope = {}): Promise<Record<InboxFilter | "late", number>> {
  assertInbox(actor);
  const on: Prisma.ChatWhereInput = { AND: await scopeWhere(scope) };
  const [waiting, late, open, done, all] = await Promise.all([
    prisma.chat.count({ where: { ...on, awaitingSince: { not: null } } }),
    prisma.chat.count({ where: { ...on, replyDueAt: { lte: now } } }),
    prisma.chat.count({ where: { ...on, status: "OPEN" } }),
    prisma.chat.count({ where: { ...on, status: "DONE" } }),
    prisma.chat.count({ where: on }),
  ]);
  return { waiting, late, open, done, all };
}

/** Counts on the Follow up / Coming / No date buttons. */
export async function leadFilterCounts(actor: SessionUser, scope: Omit<ChatScope, "lead"> = {}): Promise<Record<LeadFilter, number>> {
  assertInbox(actor);
  const [keys, on] = await Promise.all([leadFilterKeys(), scopeWhere(scope)]);
  const counts = await Promise.all(LEAD_FILTERS.map((f) => (keys[f].length ? prisma.chat.count({ where: { AND: [...on, { customer: { phoneKey: { in: keys[f] } } }] } }) : 0)));
  return Object.fromEntries(LEAD_FILTERS.map((f, i) => [f, counts[i]])) as Record<LeadFilter, number>;
}

export type InboxAlerts = {
  unread: number;
  late: number;
  /** The newest unread chat, for a browser notification. */
  latest: { id: string; name: string; preview: string | null; at: string } | null;
  /** The chat that most recently became late. */
  latestLate: { id: string; name: string; since: string; dueAt: string } | null;
};

/** For the menu badges and browser notifications. */
export async function inboxAlerts(now = new Date()): Promise<InboxAlerts> {
  const select = { id: true, lastMessageAt: true, lastMessagePreview: true, awaitingSince: true, replyDueAt: true, customer: { select: { name: true, phone: true } } } as const;
  const [unread, late, latest, latestLate] = await Promise.all([
    prisma.chat.count({ where: { unreadCount: { gt: 0 } } }),
    prisma.chat.count({ where: { replyDueAt: { lte: now } } }),
    prisma.chat.findFirst({ where: { unreadCount: { gt: 0 } }, orderBy: { lastMessageAt: "desc" }, select }),
    prisma.chat.findFirst({ where: { replyDueAt: { lte: now } }, orderBy: { replyDueAt: "desc" }, select }),
  ]);
  return {
    unread,
    late,
    latest: latest ? { id: latest.id, name: latest.customer.name ?? latest.customer.phone, preview: latest.lastMessagePreview, at: latest.lastMessageAt.toISOString() } : null,
    latestLate:
      latestLate?.awaitingSince && latestLate.replyDueAt
        ? { id: latestLate.id, name: latestLate.customer.name ?? latestLate.customer.phone, since: latestLate.awaitingSince.toISOString(), dueAt: latestLate.replyDueAt.toISOString() }
        : null,
  };
}

/** For the menu badge: chats with messages nobody has opened yet. */
export async function unreadChatCount(): Promise<number> {
  return prisma.chat.count({ where: { unreadCount: { gt: 0 } } });
}

/** The chat for a phone number (Calls page "Open chat"), or null when they never wrote. */
export async function chatIdForPhone(raw: string): Promise<string | null> {
  const key = phoneKey(raw);
  if (!key) return null;
  const chat = await prisma.chat.findFirst({ where: { customer: { phoneKey: key } }, select: { id: true } });
  return chat?.id ?? null;
}

/* ---------- One chat ---------- */

export type ChatMessageDTO = {
  id: string;
  direction: "IN" | "OUT";
  origin: ChatOrigin;
  type: string;
  text: string | null;
  hasMedia: boolean;
  mediaMime: string | null;
  templateName: string | null;
  status: ChatMessageStatus;
  error: string | null;
  fromHistory: boolean;
  sentByName: string | null;
  at: string;
};

export type ChatDTO = ChatRowDTO & {
  employeeIds: string[];
  /** When free replies stop being allowed; null if the customer never wrote or it already passed. */
  replyUntil: string | null;
  messages: ChatMessageDTO[];
  /** Older messages exist that are not loaded. */
  more: boolean;
};

const MESSAGE_LIMIT = 300;
/** Looking at older days loads everything since the first of them, up to this many. */
const DAY_MESSAGE_LIMIT = 2000;

export async function getChat(id: string, actor: SessionUser, now = new Date(), range: DayRange | null = null): Promise<ChatDTO | null> {
  assertInbox(actor);
  const chat = await prisma.chat.findUnique({
    where: { id },
    select: { ...rowSelect, lastIncomingAt: true, employees: { select: { id: true, name: true }, orderBy: { name: "asc" } } },
  });
  if (!chat) return null;
  const sinceDay = range ? await prisma.chatMessage.count({ where: { chatId: id, at: { gte: range.from } } }) : 0;
  const limit = Math.min(DAY_MESSAGE_LIMIT, Math.max(MESSAGE_LIMIT, sinceDay));
  const messages = await prisma.chatMessage.findMany({
    where: { chatId: id },
    orderBy: [{ at: "desc" }, { createdAt: "desc" }],
    take: limit + 1,
    include: { sentBy: { select: { name: true } } },
  });
  const more = messages.length > limit;
  const until = chat.lastIncomingAt ? chat.lastIncomingAt.getTime() + REPLY_WINDOW_MS : 0;
  return {
    ...(await toRows([chat]))[0],
    employeeIds: chat.employees.map((e) => e.id),
    replyUntil: until > now.getTime() ? new Date(until).toISOString() : null,
    more,
    messages: messages
      .slice(0, limit)
      .reverse()
      .map((m) => ({
        id: m.id,
        direction: m.direction,
        origin: m.origin,
        type: m.type,
        text: m.text,
        hasMedia: !!m.mediaId,
        mediaMime: m.mediaMime,
        templateName: m.templateName,
        status: m.status,
        error: m.error,
        fromHistory: m.fromHistory,
        sentByName: m.sentBy?.name ?? null,
        at: m.at.toISOString(),
      })),
  };
}

/** Opening a chat in the app reads it. */
export async function markChatRead(id: string, actor: SessionUser): Promise<void> {
  assertInbox(actor);
  await prisma.chat.updateMany({ where: { id, unreadCount: { gt: 0 } }, data: { unreadCount: 0 } });
}

export async function setChatStatus(id: string, status: ChatStatus, actor: SessionUser): Promise<void> {
  assertInbox(actor);
  const { count } = await prisma.chat.updateMany({ where: { id }, data: { status, ...(status === "DONE" ? { unreadCount: 0, awaitingSince: null, replyDueAt: null } : {}) } });
  if (!count) throw new AppError("Chat not found.", "NOT_FOUND");
}

export async function setChatEmployees(id: string, employeeIds: string[], actor: SessionUser): Promise<void> {
  assertInbox(actor);
  const ids = [...new Set(employeeIds)];
  const found = await prisma.employee.count({ where: { id: { in: ids } } });
  if (found !== ids.length) throw new AppError("One of the employees no longer exists.", "VALIDATION");
  const chat = await prisma.chat.findUnique({ where: { id }, select: { id: true } });
  if (!chat) throw new AppError("Chat not found.", "NOT_FOUND");
  await prisma.chat.update({ where: { id }, data: { employees: { set: ids.map((e) => ({ id: e })) } } });
}

/** The media id behind a message, for the photo / voice-note proxy. */
export async function messageMedia(messageId: string, actor: SessionUser): Promise<{ mediaId: string; mime: string | null } | null> {
  assertInbox(actor);
  const m = await prisma.chatMessage.findUnique({ where: { id: messageId }, select: { mediaId: true, mediaMime: true } });
  return m?.mediaId ? { mediaId: m.mediaId, mime: m.mediaMime } : null;
}

/* ---------- Replying ---------- */

/** WhatsApp's number for a customer: country code, no +. Indian 10-digit numbers get 91. */
export function waNumber(phone: string): string {
  const digits = phone.replace(/\D/g, "");
  // "098765 43210" is a 10-digit number with a trunk 0.
  const local = digits.replace(/^0+/, "");
  return local.length === 10 ? `91${local}` : local;
}

type Outgoing = { type: string; text: string | null; templateName?: string; mediaId?: string; mediaMime?: string };

/**
 * Saves the reply as pending, hands it to WhatsApp, then records Meta's id (or why it failed).
 * The pending row means a reply never silently disappears, even if Meta is slow.
 */
async function deliver(chatId: string, actor: SessionUser, out: Outgoing, send: (to: string) => Promise<string>): Promise<ChatMessageDTO> {
  const chat = await prisma.chat.findUnique({ where: { id: chatId }, select: { customerId: true, customer: { select: { phone: true } } } });
  if (!chat) throw new AppError("Chat not found.", "NOT_FOUND");
  const at = new Date();
  const pending = await prisma.$transaction(async (tx) => {
    const m = await tx.chatMessage.create({
      data: { chatId, direction: "OUT", origin: "APP", type: out.type, text: out.text, templateName: out.templateName, mediaId: out.mediaId, mediaMime: out.mediaMime, status: "PENDING", sentById: actor.id, at },
    });
    await touchChat(tx, chat.customerId, { at, preview: previewOf(out.type, out.text), answered: true });
    return m;
  });
  let saved;
  try {
    const waMessageId = await send(waNumber(chat.customer.phone));
    saved = await prisma.chatMessage.update({ where: { id: pending.id }, data: { waMessageId, status: "SENT" } });
  } catch (err) {
    const error = err instanceof AppError ? err.message : "Could not send.";
    await prisma.chatMessage.update({ where: { id: pending.id }, data: { status: "FAILED", error } });
    throw err instanceof AppError ? err : new AppError(error, "VALIDATION");
  }
  return {
    id: saved.id,
    direction: "OUT",
    origin: "APP",
    type: saved.type,
    text: saved.text,
    hasMedia: !!saved.mediaId,
    mediaMime: saved.mediaMime,
    templateName: saved.templateName,
    status: saved.status,
    error: null,
    fromHistory: false,
    sentByName: actor.name,
    at: saved.at.toISOString(),
  };
}

async function assertWindowOpen(chatId: string, now = new Date()) {
  const chat = await prisma.chat.findUnique({ where: { id: chatId }, select: { lastIncomingAt: true } });
  if (!chat) throw new AppError("Chat not found.", "NOT_FOUND");
  if (!chat.lastIncomingAt || now.getTime() - chat.lastIncomingAt.getTime() >= REPLY_WINDOW_MS) {
    throw new AppError("More than 24 hours since the customer's last message: send a template instead.", "VALIDATION");
  }
}

export const REPLY_MAX = 4096;

export async function sendReply(chatId: string, text: string, actor: SessionUser): Promise<ChatMessageDTO> {
  assertInbox(actor);
  const body = text.trim();
  if (!body) throw new AppError("Type a message first.", "VALIDATION");
  if (body.length > REPLY_MAX) throw new AppError(`A message can be at most ${REPLY_MAX} characters.`, "VALIDATION");
  await assertWindowOpen(chatId);
  return deliver(chatId, actor, { type: "text", text: body }, (to) => sendText(to, body));
}

// Under Vercel's 4.5 MB request limit; the reply box shrinks big phone photos before sending.
export const PHOTO_MAX_BYTES = 4 * 1024 * 1024;
const PHOTO_TYPES = new Set(["image/jpeg", "image/png"]);

export async function sendPhoto(chatId: string, file: File, caption: string | null, actor: SessionUser): Promise<ChatMessageDTO> {
  assertInbox(actor);
  if (!PHOTO_TYPES.has(file.type)) throw new AppError("Only JPG or PNG photos can be sent.", "VALIDATION");
  if (file.size > PHOTO_MAX_BYTES) throw new AppError("The photo is bigger than 4 MB.", "VALIDATION");
  await assertWindowOpen(chatId);
  const text = caption?.trim().slice(0, 1024) || null;
  const mediaId = await uploadMedia(file, file.name || "photo.jpg");
  return deliver(chatId, actor, { type: "image", text, mediaId, mediaMime: file.type }, (to) => sendImage(to, mediaId, text));
}

export async function inboxTemplates(actor: SessionUser): Promise<TemplateInfo[]> {
  assertInbox(actor);
  // A template with a photo can only be sent when the photo is here (made in Settings).
  const photos = new Set((await prisma.whatsappTemplate.findMany({ where: { photoMime: { not: null } }, select: { name: true } })).map((t) => t.name));
  return (await listTemplates()).filter((t) => !t.headerImage || photos.has(t.name));
}

export async function sendTemplateReply(chatId: string, name: string, language: string, values: string[], actor: SessionUser): Promise<ChatMessageDTO> {
  assertInbox(actor);
  const chat = await prisma.chat.findUnique({ where: { id: chatId }, select: { customer: { select: { phoneKey: true } } } });
  if (!chat) throw new AppError("Chat not found.", "NOT_FOUND");
  await assertMessagesAllowed(prisma, chat.customer.phoneKey);
  const template = (await inboxTemplates(actor)).find((t) => t.name === name && t.language === language);
  if (!template) throw new AppError("That template is not approved (or no longer exists) in WhatsApp.", "VALIDATION");
  const filled = template.params.map((_, i) => values[i]?.trim() ?? "");
  if (filled.some((v) => !v)) throw new AppError("Fill in every blank in the template.", "VALIDATION");
  const photo = template.headerImage ? await prisma.whatsappTemplate.findUnique({ where: { name }, select: { photo: true, photoMime: true } }) : null;
  const mediaId = photo?.photo && photo.photoMime ? await uploadMedia(new Blob([photo.photo as BlobPart], { type: photo.photoMime }), "photo") : undefined;
  return deliver(chatId, actor, { type: "template", text: fillTemplate(template, filled), templateName: template.name, mediaId, mediaMime: photo?.photoMime ?? undefined }, (to) => sendTemplate(to, template, filled, mediaId));
}

/* ---------- Waiting and lead stage ---------- */

/** "No reply needed" (e.g. they wrote "ok thanks"): the chat stops waiting without a reply. */
export async function clearWaiting(chatId: string, actor: SessionUser): Promise<void> {
  assertInbox(actor);
  const { count } = await prisma.chat.updateMany({ where: { id: chatId }, data: { awaitingSince: null, replyDueAt: null, unreadCount: 0 } });
  if (!count) throw new AppError("Chat not found.", "NOT_FOUND");
}

/** The open lead for this chat's number, or a new one. A new WhatsApp number only reaches Calls through here. */
async function openLeadFor(chatId: string, actor: SessionUser) {
  const chat = await prisma.chat.findUnique({ where: { id: chatId }, select: { lastMessagePreview: true, customer: { select: { name: true, phone: true, phoneKey: true } } } });
  if (!chat) throw new AppError("Chat not found.", "NOT_FOUND");
  const open = await prisma.enquiry.findFirst({ where: { kind: "LEAD", phoneKey: chat.customer.phoneKey, status: { in: OPEN_STATUSES } }, orderBy: { createdAt: "desc" } });
  if (open) return open;
  return prisma.enquiry.create({
    data: { name: chat.customer.name, phone: chat.customer.phone, phoneKey: chat.customer.phoneKey, interest: chat.lastMessagePreview?.slice(0, 200) ?? null, createdById: actor.id },
  });
}

export type StageChoice = CallLogData["result"];

/**
 * The result buttons in the chat (after chatting or calling from it): the same entry and rules as
 * "Log call" on Calls. With no open entry yet, one is made, so the number shows on Calls on its day.
 */
export async function setLeadStage(chatId: string, result: StageChoice, date: string | null, actor: SessionUser, more: { noDate?: boolean; note?: string } = {}): Promise<void> {
  assertInbox(actor);
  if (!can(actor.role, "enquiry.manage")) throw new AppError("You do not have permission to update the call list.", "FORBIDDEN");
  const noDate = result === "COMING" && more.noDate === true;
  const needsDate = result === "CALL_BACK" || (result === "COMING" && !noDate);
  // Check the date before making an entry, so a bad date leaves nothing behind.
  const check = callLogSchema.safeParse({ enquiryId: "x", result, date: needsDate ? (date ?? undefined) : undefined, noDate, note: more.note });
  if (!check.success) throw new AppError(check.error.issues[0]?.message ?? "Pick a date.", "VALIDATION");
  if (check.data.date && check.data.date < startOfDay(new Date())) throw new AppError("The date cannot be in the past.", "VALIDATION");
  const lead = await openLeadFor(chatId, actor);
  // logCall saves name and what they asked as given (the Calls dialog fills them in): keep the entry's own.
  await logCall({ ...check.data, enquiryId: lead.id, name: lead.name, interest: lead.interest }, actor, new Date(), { viaChat: true });
}

/** "Visited" in the chat: they came, but the bill was under another number (a bill on this number does it by itself). */
export async function markChatVisited(chatId: string, actor: SessionUser): Promise<void> {
  assertInbox(actor);
  if (!can(actor.role, "enquiry.manage")) throw new AppError("You do not have permission to update the call list.", "FORBIDDEN");
  const chat = await prisma.chat.findUnique({ where: { id: chatId }, select: { customer: { select: { phoneKey: true } } } });
  if (!chat) throw new AppError("Chat not found.", "NOT_FOUND");
  const open = await prisma.enquiry.findFirst({ where: { kind: "LEAD", phoneKey: chat.customer.phoneKey, status: { in: OPEN_STATUSES } }, orderBy: { createdAt: "desc" } });
  if (!open) throw new AppError("Nothing to mark: this number is not on the call list.", "VALIDATION");
  await markVisited(open.id, actor);
}
