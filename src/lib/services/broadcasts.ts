import { prisma } from "@/lib/db";
import { Prisma } from "@/generated/prisma/client";
import type { BroadcastState, BroadcastStatus } from "@/generated/prisma/enums";
import { AppError } from "@/lib/errors";
import type { SessionUser } from "@/lib/auth/session";
import { can } from "@/lib/permissions";
import { phoneKey } from "@/lib/phone";
import { LOST_AFTER_DAYS } from "@/lib/customer-labels";
import { addDaysInZone, startOfDayInZone } from "@/lib/timezone";
import { splitPhoneNumbers } from "@/lib/validation/schemas";
import { recordAudit } from "@/lib/services/audit";
import { waNumber } from "@/lib/services/inbox";
import { bulkChatRow, bulkValues, isAccountError, OPTED_OUT_CODE, turnOffersOff } from "@/lib/services/broadcast-events";
import { dailyLimit, listTemplates, MetaError, sendTemplate, uploadMedia, type TemplateInfo } from "@/lib/whatsapp-api";

/**
 * Bulk messages (owner only): one approved offer template to many people. The open page asks for
 * the next few people again and again; closing it pauses the sending, and it can be continued.
 * A person is claimed before Meta is asked and never claimed twice, so nobody gets it twice.
 */

export const AUDIENCE_KINDS = ["billed", "tag", "lost", "whatsapp", "pasted"] as const;
export type AudienceKind = (typeof AUDIENCE_KINDS)[number];
export type AudienceInput = { kind: AudienceKind; tag?: string; numbers?: string };
export type Person = { phoneKey: string; phone: string; name: string | null };
export type Audience = { people: Person[]; skipped: { offersOff: number; invalid: number; duplicate: number } };

const MAX_PEOPLE = 5000;
const BATCH = 20;
const AT_ONCE = 5;

function assertOwner(actor: SessionUser) {
  if (!can(actor.role, "settings.manage")) throw new AppError("Only the owner can send bulk messages.", "FORBIDDEN");
}

/* ---------- Who gets it ---------- */

const BILLED = Prisma.sql`SELECT "customerPhoneKey" FROM "Bill" WHERE status = 'COMPLETED' AND "customerPhoneKey" IS NOT NULL`;

async function candidates(input: AudienceInput, now: Date): Promise<{ people: { phone: string; name: string | null }[]; invalid: number }> {
  if (input.kind === "pasted") {
    const { numbers, invalid } = splitPhoneNumbers(input.numbers ?? "");
    const keys = numbers.map((n) => phoneKey(n)!);
    const known = new Map((await prisma.customer.findMany({ where: { phoneKey: { in: keys } }, select: { phoneKey: true, name: true } })).map((c) => [c.phoneKey, c.name]));
    return { people: numbers.map((phone, i) => ({ phone, name: known.get(keys[i]) ?? null })), invalid: invalid.length };
  }
  if (input.kind === "tag" && !input.tag) throw new AppError("Pick a tag.", "VALIDATION");
  const where = {
    billed: Prisma.sql`c."phoneKey" IN (${BILLED})`,
    tag: Prisma.sql`c."phoneKey" IN (${BILLED}) AND ${input.tag ?? ""} = ANY(c.tags)`,
    lost: Prisma.sql`c."phoneKey" IN (${BILLED} GROUP BY "customerPhoneKey" HAVING MAX("createdAt") < ${startOfDayInZone(addDaysInZone(now, -LOST_AFTER_DAYS))})`,
    whatsapp: Prisma.sql`c."phoneKey" NOT IN (${BILLED}) AND EXISTS (SELECT 1 FROM "Chat" ch WHERE ch."customerId" = c.id AND ch."lastIncomingAt" IS NOT NULL)`,
  }[input.kind];
  const people = await prisma.$queryRaw<{ phone: string; name: string | null }[]>`SELECT c.phone, c.name FROM "Customer" c WHERE ${where} ORDER BY c.name NULLS LAST, c.id`;
  return { people, invalid: 0 };
}

export async function findAudience(input: AudienceInput, actor: SessionUser, now = new Date()): Promise<Audience> {
  assertOwner(actor);
  const [found, off] = await Promise.all([candidates(input, now), prisma.offersOff.findMany({ select: { phoneKey: true } })]);
  const stopped = new Set(off.map((o) => o.phoneKey));
  const skipped = { offersOff: 0, invalid: found.invalid, duplicate: 0 };
  const seen = new Map<string, Person>();
  for (const p of found.people) {
    const key = phoneKey(p.phone);
    if (!key) skipped.invalid++;
    else if (seen.has(key)) skipped.duplicate++;
    else if (stopped.has(key)) skipped.offersOff++;
    else seen.set(key, { phoneKey: key, phone: p.phone, name: p.name });
  }
  return { people: [...seen.values()], skipped };
}

function audienceText(input: AudienceInput): string {
  return { billed: "All billed customers", tag: `Tag: ${input.tag}`, lost: `Not visited for ${LOST_AFTER_DAYS}+ days`, whatsapp: "WhatsApp chats without a bill", pasted: "Pasted numbers" }[input.kind];
}

/* ---------- Templates that may go out in bulk ---------- */

export type BulkTemplate = Pick<TemplateInfo, "name" | "language" | "text" | "params"> & { title: string; photo: boolean };

/** Approved, with the "Stop offers" button and made in this app (so its photo is here). */
export async function bulkTemplates(actor: SessionUser): Promise<BulkTemplate[]> {
  assertOwner(actor);
  const [infos, own] = await Promise.all([listTemplates(), prisma.whatsappTemplate.findMany({ select: { name: true, title: true, photoMime: true }, orderBy: { createdAt: "desc" } })]);
  return own.flatMap((o) => {
    const t = infos.find((i) => i.name === o.name && i.stopButton);
    return t ? [{ name: t.name, language: t.language, text: t.text, params: t.params, title: o.title, photo: o.photoMime !== null }] : [];
  });
}

/** Meta's limit of new people per 24 hours; null when it can't be read. */
export async function sendLimit(): Promise<number | null> {
  return dailyLimit().catch(() => null);
}

/* ---------- Start ---------- */

export type StartInput = { requestKey: string; templateName: string; audience: AudienceInput; excluded: string[]; /** The count the owner confirmed. */ count: number; agreed: boolean };

export async function startBroadcast(input: StartInput, actor: SessionUser, now = new Date()): Promise<string> {
  assertOwner(actor);
  const before = await prisma.broadcast.findUnique({ where: { requestKey: input.requestKey }, select: { id: true } });
  if (before) return before.id;
  if (input.audience.kind === "pasted" && !input.agreed) throw new AppError("Tick that these people agreed to get messages from you.", "VALIDATION");
  const template = (await bulkTemplates(actor)).find((t) => t.name === input.templateName);
  if (!template) throw new AppError("This template is not approved for bulk messages.", "VALIDATION");
  const excluded = new Set(input.excluded);
  const people = (await findAudience(input.audience, actor, now)).people.filter((p) => !excluded.has(p.phoneKey));
  if (!people.length) throw new AppError("Nobody is left to send to.", "VALIDATION");
  if (people.length > MAX_PEOPLE) throw new AppError(`At most ${MAX_PEOPLE} people at once.`, "VALIDATION");
  // Someone was billed or stopped offers since the owner looked: they should see the new count first.
  if (people.length !== input.count) throw new AppError(`The list has changed: it is ${people.length} people now. Please check it and send again.`, "CONFLICT");
  try {
    return await prisma.$transaction(async (tx) => {
      const b = await tx.broadcast.create({
        data: {
          requestKey: input.requestKey,
          templateName: template.name,
          language: template.language,
          title: template.title,
          text: template.text,
          blanks: template.params.map(() => "{name}"),
          audience: audienceText(input.audience),
          createdById: actor.id,
          createdAt: now,
          recipients: { createMany: { data: people } },
        },
      });
      await recordAudit(tx, { action: "BROADCAST_STARTED", entityType: "Broadcast", entityId: b.id, summary: `Bulk WhatsApp message "${template.title}" to ${people.length} people (${b.audience})`, actorId: actor.id });
      return b.id;
    });
  } catch (err) {
    // A double tap: the other request made it.
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
      const other = await prisma.broadcast.findUnique({ where: { requestKey: input.requestKey }, select: { id: true } });
      if (other) return other.id;
    }
    throw err;
  }
}

/* ---------- Sending ---------- */

type Claimed = { id: string; phoneKey: string; phone: string; name: string | null };

/** The photo, uploaded to Meta once per bulk message. */
async function photoFor(b: { id: string; templateName: string; mediaId: string | null; mediaMime: string | null }) {
  if (b.mediaId) return { mediaId: b.mediaId, mediaMime: b.mediaMime };
  const t = await prisma.whatsappTemplate.findUnique({ where: { name: b.templateName }, select: { photo: true, photoMime: true } });
  if (!t?.photo || !t.photoMime) return { mediaId: null, mediaMime: null };
  const mediaId = await uploadMedia(new Blob([t.photo as BlobPart], { type: t.photoMime }), t.photoMime === "image/png" ? "photo.png" : "photo.jpg");
  await prisma.broadcast.update({ where: { id: b.id }, data: { mediaId, mediaMime: t.photoMime } });
  return { mediaId, mediaMime: t.photoMime };
}

const pause = (id: string, reason: string) => prisma.broadcast.updateMany({ where: { id, status: "SENDING" }, data: { status: "PAUSED", pauseReason: reason } });

/** Sends to the next few people; the page calls it until it says it is finished or paused. */
export async function sendNextBatch(id: string, actor: SessionUser): Promise<BroadcastStatus> {
  assertOwner(actor);
  const b = await prisma.broadcast.findUnique({ where: { id } });
  if (!b) throw new AppError("Bulk message not found.", "NOT_FOUND");
  if (b.status !== "SENDING") return b.status;

  let template: TemplateInfo | undefined;
  let photo: { mediaId: string | null; mediaMime: string | null };
  try {
    template = (await listTemplates()).find((t) => t.name === b.templateName && t.language === b.language);
    photo = await photoFor(b);
  } catch (err) {
    // Nobody was claimed yet, so it is safe to try again.
    await pause(id, err instanceof AppError ? err.message : "Could not reach WhatsApp.");
    return "PAUSED";
  }
  if (!template || (template.headerImage && !photo.mediaId)) {
    await pause(id, "Meta no longer allows this template. See Message templates.");
    return "PAUSED";
  }

  const claimed = await prisma.$queryRaw<Claimed[]>`
    UPDATE "BroadcastRecipient" SET state = 'SENDING', "sentAt" = NOW()
    WHERE id IN (
      SELECT id FROM "BroadcastRecipient" WHERE "broadcastId" = ${id} AND state = 'QUEUED'
      ORDER BY id LIMIT ${BATCH} FOR UPDATE SKIP LOCKED
    )
    RETURNING id, "phoneKey", phone, name`;
  if (!claimed.length) {
    await prisma.broadcast.updateMany({ where: { id, status: "SENDING" }, data: { status: "DONE" } });
    return "DONE";
  }
  const keys = claimed.map((c) => c.phoneKey);
  const [off, chats] = await Promise.all([
    prisma.offersOff.findMany({ where: { phoneKey: { in: keys } }, select: { phoneKey: true } }),
    prisma.chat.findMany({ where: { customer: { phoneKey: { in: keys } } }, select: { id: true, customer: { select: { phoneKey: true } } } }),
  ]);
  const stopped = new Set(off.map((o) => o.phoneKey));
  const chatOf = new Map(chats.map((c) => [c.customer.phoneKey, c.id]));
  const source = { ...b, ...photo };
  const queue = [...claimed];
  let problem: string | null = null;

  const worker = async () => {
    for (let r = queue.shift(); r; r = queue.shift()) {
      const where = { id: r.id };
      if (problem) {
        await prisma.broadcastRecipient.update({ where, data: { state: "QUEUED", sentAt: null } });
        continue;
      }
      if (stopped.has(r.phoneKey)) {
        await prisma.broadcastRecipient.update({ where, data: { state: "SKIPPED", sentAt: null, error: "Wants no offers." } });
        continue;
      }
      let waMessageId: string;
      try {
        waMessageId = await sendTemplate(waNumber(r.phone), template, bulkValues(b.blanks, r.name), photo.mediaId);
      } catch (err) {
        const e = err instanceof MetaError ? err : null;
        if (e && isAccountError(e.metaCode)) {
          problem = e.message;
          await prisma.broadcastRecipient.update({ where, data: { state: "QUEUED", sentAt: null } });
          continue;
        }
        const certain = e ? e.certain : err instanceof AppError;
        await prisma.broadcastRecipient.update({ where, data: { state: certain ? "FAILED" : "UNSURE", error: err instanceof AppError ? err.message : "Could not send." } });
        if (e?.metaCode === OPTED_OUT_CODE) await prisma.$transaction((tx) => turnOffersOff(tx, r.phoneKey, new Date()));
        continue;
      }
      const sentAt = new Date();
      await prisma.broadcastRecipient.update({ where, data: { state: "SENT", waMessageId, sentAt } });
      const chatId = chatOf.get(r.phoneKey);
      // Only into a chat that exists, and without touching it: it stays where it is in the list.
      if (chatId) await prisma.chatMessage.createMany({ data: [bulkChatRow({ name: r.name, waMessageId, state: "SENT", error: null, sentAt }, source, chatId)], skipDuplicates: true });
    }
  };
  await Promise.all(Array.from({ length: AT_ONCE }, worker));
  if (problem) {
    await pause(id, problem);
    return "PAUSED";
  }
  return "SENDING";
}

export async function resumeBroadcast(id: string, actor: SessionUser): Promise<void> {
  assertOwner(actor);
  // The photo is uploaded again: Meta keeps it for about 30 days only.
  await prisma.broadcast.updateMany({ where: { id, status: { in: ["SENDING", "PAUSED"] } }, data: { status: "SENDING", pauseReason: null, mediaId: null } });
}

/** The people still waiting are not sent to. */
export async function stopBroadcast(id: string, actor: SessionUser): Promise<void> {
  assertOwner(actor);
  const { count } = await prisma.broadcast.updateMany({ where: { id, status: { in: ["SENDING", "PAUSED"] } }, data: { status: "STOPPED", pauseReason: null } });
  if (count) await recordAudit(prisma, { action: "BROADCAST_STOPPED", entityType: "Broadcast", entityId: id, summary: "Stopped a bulk WhatsApp message", actorId: actor.id });
}

/* ---------- History ---------- */

export type BroadcastDTO = {
  id: string;
  title: string;
  text: string;
  templateName: string;
  photo: boolean;
  audience: string;
  status: BroadcastStatus;
  pauseReason: string | null;
  createdAt: string;
  total: number;
  waiting: number;
  /** Accepted by Meta, including delivered and read. */
  sent: number;
  delivered: number;
  read: number;
  failed: number;
  unsure: number;
  skipped: number;
  stoppedOffers: number;
};

export async function listBroadcasts(actor: SessionUser, id?: string): Promise<BroadcastDTO[]> {
  assertOwner(actor);
  const rows = await prisma.broadcast.findMany({ where: id ? { id } : {}, orderBy: { createdAt: "desc" }, take: 50, include: { _count: { select: { optOuts: true } } } });
  if (!rows.length) return [];
  const ids = rows.map((r) => r.id);
  const [groups, photos] = await Promise.all([
    prisma.broadcastRecipient.groupBy({ by: ["broadcastId", "state"], where: { broadcastId: { in: ids } }, _count: { _all: true } }),
    prisma.whatsappTemplate.findMany({ where: { name: { in: rows.map((r) => r.templateName) }, photoMime: { not: null } }, select: { name: true } }),
  ]);
  const withPhoto = new Set(photos.map((p) => p.name));
  return rows.map((b) => {
    const n = (...states: BroadcastState[]) => groups.filter((g) => g.broadcastId === b.id && states.includes(g.state)).reduce((s, g) => s + g._count._all, 0);
    return {
      id: b.id,
      title: b.title,
      text: b.text,
      templateName: b.templateName,
      photo: withPhoto.has(b.templateName),
      audience: b.audience,
      status: b.status,
      pauseReason: b.pauseReason,
      createdAt: b.createdAt.toISOString(),
      total: groups.filter((g) => g.broadcastId === b.id).reduce((s, g) => s + g._count._all, 0),
      waiting: n("QUEUED"),
      sent: n("SENT", "DELIVERED", "READ"),
      delivered: n("DELIVERED", "READ"),
      read: n("READ"),
      failed: n("FAILED"),
      // SENDING without a page working on it = its answer was lost.
      unsure: n("UNSURE", "SENDING"),
      skipped: n("SKIPPED"),
      stoppedOffers: b._count.optOuts,
    };
  });
}

export type ProblemRow = { id: string; name: string | null; phone: string; state: BroadcastState; error: string | null };

/** The people it did not reach, for the bulk message's page. */
export async function broadcastProblems(id: string, actor: SessionUser): Promise<ProblemRow[]> {
  assertOwner(actor);
  return prisma.broadcastRecipient.findMany({ where: { broadcastId: id, state: { in: ["FAILED", "UNSURE", "SKIPPED"] } }, select: { id: true, name: true, phone: true, state: true, error: true }, orderBy: [{ state: "asc" }, { name: "asc" }], take: 500 });
}

/* ---------- Messages on / off (STOP) ---------- */

/** They asked to stop messages: nothing the shop starts may go to them (see assertMessagesAllowed). */
export async function offersAreOff(key: string): Promise<boolean> {
  return (await prisma.offersOff.count({ where: { phoneKey: key } })) > 0;
}

/** Staff switch on the customer page and in the chat. */
export async function setOffers(key: string, on: boolean, actor: SessionUser, now = new Date()): Promise<void> {
  if (!can(actor.role, "customer.manage")) throw new AppError("You cannot change this.", "FORBIDDEN");
  await prisma.$transaction(async (tx) => {
    const { count } = on ? await tx.offersOff.deleteMany({ where: { phoneKey: key } }) : await tx.offersOff.createMany({ data: [{ phoneKey: key, at: now }], skipDuplicates: true });
    if (count) await recordAudit(tx, { action: "OFFERS_CHANGED", entityType: "Customer", entityId: key, summary: `WhatsApp messages turned ${on ? "on" : "off"} for …${key.slice(-4)}`, actorId: actor.id });
  });
}
