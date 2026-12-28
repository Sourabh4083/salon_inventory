import type { Prisma } from "@/generated/prisma/client";
import { prisma } from "@/lib/db";
import { recordAudit } from "@/lib/services/audit";
import { assertMessagesAllowed } from "@/lib/services/broadcast-events";
import { LINKABLE_STATUSES, OPEN_STATUSES } from "@/lib/services/enquiries";
import { addDaysInZone, addMonthsInZone, startOfDayInZone } from "@/lib/timezone";
import { phoneKey } from "@/lib/phone";
import { REPLACE_AFTER_MONTHS, REPLACE_AGAIN_DAYS, SERVICE_EVERY_DAYS, SERVICE_MIN_GAP_DAYS } from "@/lib/constants";
import { endOfDay } from "@/lib/dates";
import { AppError } from "@/lib/errors";
import { can } from "@/lib/permissions";
import type { SessionUser } from "@/lib/auth/session";

/**
 * Servicing reminders, sent as WhatsApp texts from the Customers page. Selling a product whose
 * category "needs servicing" (wigs, hair systems, ...) to a customer with a phone number adds ONE
 * reminder: SERVICE, due 25 days later. A later bill from the same number (15+ days on) counts as
 * the servicing visit and the next one is due 25 days after it. Once the replacement date (9 months
 * after buying) comes, it turns into REPLACE (see rollOverDueReplacements in enquiries.ts).
 * Buying a new one starts over. Everything runs inside the bill's transaction.
 * Wholesale bills are left out: that buyer sells the products on.
 * The rows are Enquiry rows (kind SERVICE / REPLACE); the Calls page shows only leads.
 */

type Tx = Prisma.TransactionClient;
export type ReminderBill = { id: string; billNumber: string; customerName: string | null; customerPhone: string | null; createdAt: Date; wholesale: boolean };
type Line = { productId?: string | null; name: string };

const DAY_MS = 24 * 60 * 60 * 1000;
const REMINDER_KINDS = ["SERVICE", "REPLACE"] as const;

export const serviceDueOn = (from: Date) => addDaysInZone(from, SERVICE_EVERY_DAYS);
export const replaceDueOn = (bought: Date) => addMonthsInZone(bought, REPLACE_AFTER_MONTHS);

/** Names of the bill's products that need servicing, each once, in bill order. */
export async function productsNeedingService(tx: Tx, lines: Line[]): Promise<string[]> {
  const ids = [...new Set(lines.map((l) => l.productId).filter((id): id is string => Boolean(id)))];
  if (!ids.length) return [];
  const flagged = await tx.product.findMany({ where: { id: { in: ids }, category: { needsService: true } }, select: { id: true } });
  const ok = new Set(flagged.map((p) => p.id));
  return [...new Set(lines.filter((l) => l.productId && ok.has(l.productId)).map((l) => l.name))];
}

/** Closes the number's open reminder (a new product was bought) and adds a fresh servicing card. */
async function startReminders(tx: Tx, bill: ReminderBill, key: string, products: string[], actorId: string) {
  await tx.enquiry.updateMany({
    where: { phoneKey: key, kind: { in: [...REMINDER_KINDS] }, status: { in: OPEN_STATUSES }, sourceBillId: { not: bill.id } },
    data: { status: "VISITED", visitedBillId: bill.id, visitedAt: bill.createdAt, nextCallOn: null, comingOn: null },
  });
  const common = { name: bill.customerName, phone: bill.customerPhone!, phoneKey: key, interest: products.join(", "), status: "CALL_BACK" as const, sourceBillId: bill.id, createdById: actorId };
  // Someone who gets servicing done elsewhere only hears from us at replacement time.
  const elsewhere = (await tx.customer.findUnique({ where: { phoneKey: key }, select: { servicesElsewhere: true } }))?.servicesElsewhere ?? false;
  await tx.enquiry.create({
    data: elsewhere
      ? { ...common, kind: "REPLACE", nextCallOn: replaceDueOn(bill.createdAt), cycleStart: bill.createdAt }
      : { ...common, kind: "SERVICE", nextCallOn: serviceDueOn(bill.createdAt), cycleStart: bill.createdAt },
  });
  await recordAudit(tx, {
    action: "SERVICE_REMINDERS_STARTED",
    entityType: "Bill",
    entityId: bill.id,
    summary: `${bill.billNumber}: servicing call added for ${bill.customerName ? `${bill.customerName} (${bill.customerPhone})` : bill.customerPhone} (${products.join(", ")})`,
    actorId,
  });
}

/**
 * A bill without such products, 15+ days into the customer's servicing round, is their
 * servicing visit: that card closes and the next one is added, for servicing or, when the next
 * servicing would fall after the replacement date, for the replacement.
 */
async function countAsServiceVisit(tx: Tx, bill: ReminderBill, key: string, actorId: string) {
  const svc = await tx.enquiry.findFirst({
    where: { phoneKey: key, kind: "SERVICE", status: { in: LINKABLE_STATUSES } },
    orderBy: { createdAt: "desc" },
    include: { sourceBill: { select: { createdAt: true, status: true } } },
  });
  if (!svc?.cycleStart || !svc.sourceBill || svc.sourceBill.status !== "COMPLETED") return;
  if (bill.createdAt.getTime() - svc.cycleStart.getTime() < SERVICE_MIN_GAP_DAYS * DAY_MS) return;
  const replaceOn = replaceDueOn(svc.sourceBill.createdAt);
  if (bill.createdAt >= replaceOn) return;

  await tx.enquiry.update({
    where: { id: svc.id },
    data: { status: "VISITED", visitedBillId: bill.id, visitedAt: bill.createdAt, nextCallOn: null, comingOn: null, name: svc.name ?? bill.customerName },
  });
  const next = serviceDueOn(bill.createdAt);
  const serviceAgain = next <= replaceOn;
  await tx.enquiry.create({
    data: {
      kind: serviceAgain ? "SERVICE" : "REPLACE",
      name: svc.name ?? bill.customerName,
      phone: bill.customerPhone ?? svc.phone,
      phoneKey: key,
      interest: svc.interest,
      status: "CALL_BACK",
      nextCallOn: serviceAgain ? next : replaceOn,
      cycleStart: bill.createdAt,
      sourceBillId: svc.sourceBillId,
      createdById: actorId,
    },
  });
  await recordAudit(tx, {
    action: "ENQUIRY_VISITED",
    entityType: "Enquiry",
    entityId: svc.id,
    summary: `${svc.name ?? bill.customerName ?? svc.phone} came for servicing (${bill.billNumber})${serviceAgain ? "" : "; next call is for replacement"}`,
    actorId,
  });
}

/** After a new bill is saved: start reminders for a product that needs servicing, or count the visit as servicing. */
export async function updateServiceReminders(tx: Tx, bill: ReminderBill, lines: Line[], actorId: string): Promise<void> {
  const key = phoneKey(bill.customerPhone);
  if (!key || bill.wholesale) return;
  const products = await productsNeedingService(tx, lines);
  if (products.length) await startReminders(tx, bill, key, products, actorId);
  else await countAsServiceVisit(tx, bill, key, actorId);
}

/**
 * After a category stops needing servicing: every open reminder whose bill no longer has a
 * product that needs servicing ends. One that was never sent is removed; one already sent on
 * WhatsApp becomes STOPPED so the sent texts stay in the customer's history. The rest get their
 * product list refreshed.
 */
export async function pruneReminders(tx: Tx, actorId: string): Promise<{ removed: number; updated: number }> {
  const open = await tx.enquiry.findMany({
    where: { kind: { in: [...REMINDER_KINDS] }, status: { in: OPEN_STATUSES }, sourceBillId: { not: null } },
    include: { sourceBill: { select: { items: { select: { productId: true, name: true }, orderBy: { sortOrder: "asc" } } } }, _count: { select: { calls: true } } },
  });
  const remove: string[] = [];
  const stop: string[] = [];
  let updated = 0;
  for (const e of open) {
    const names = await productsNeedingService(tx, e.sourceBill?.items ?? []);
    if (!names.length) {
      (e._count.calls === 0 ? remove : stop).push(e.id);
    } else if (names.join(", ") !== e.interest) {
      await tx.enquiry.update({ where: { id: e.id }, data: { interest: names.join(", ") } });
      updated++;
    }
  }
  if (remove.length) await tx.enquiry.deleteMany({ where: { id: { in: remove } } });
  if (stop.length) await tx.enquiry.updateMany({ where: { id: { in: stop } }, data: { status: "STOPPED", nextCallOn: null, comingOn: null } });
  if (remove.length || stop.length || updated) {
    await recordAudit(tx, {
      action: "SERVICE_REMINDERS_REMOVED",
      entityType: "Enquiry",
      summary: `Servicing reminders stopped after a category change: ${remove.length + stop.length} stopped, ${updated} updated`,
      metadata: { removedIds: remove, stoppedIds: stop },
      actorId,
    });
  }
  return { removed: remove.length + stop.length, updated };
}

/**
 * After a category starts needing servicing: customers who bought such a product in the last
 * 9 months + 15 days get a reminder, as if it had been on when they bought. Servicing counts every
 * 25 days from the bill (or from their last visit 15+ days after it): when a date has already gone
 * by, the latest one is due now with that date; otherwise the first one ahead. Once that would
 * reach the replacement date it is the replacement instead, due today when the wig is already
 * 9 months old. Skipped: customers with a reminder going, and purchases
 * whose round is over (replacement texts finished) or that the customer said no to.
 */
export async function addPastBuyers(tx: Tx, actorId: string, now = new Date()): Promise<number> {
  const today = startOfDayInZone(now);
  const since = addDaysInZone(addMonthsInZone(now, -REPLACE_AFTER_MONTHS), -REPLACE_AGAIN_DAYS);
  const bills = await tx.bill.findMany({
    where: {
      status: "COMPLETED",
      wholesale: false,
      customerPhoneKey: { not: null },
      createdAt: { gte: since },
      items: { some: { product: { category: { needsService: true } } } },
    },
    orderBy: { createdAt: "desc" },
    select: { id: true, billNumber: true, customerName: true, customerPhone: true, customerPhoneKey: true, createdAt: true, wholesale: true, items: { select: { productId: true, name: true }, orderBy: { sortOrder: "asc" } } },
  });
  const latest = new Map<string, (typeof bills)[number]>();
  for (const b of bills) if (!latest.has(b.customerPhoneKey!)) latest.set(b.customerPhoneKey!, b);

  let added = 0;
  for (const [key, bill] of latest) {
    const cards = await tx.enquiry.findMany({
      where: { phoneKey: key, kind: { in: [...REMINDER_KINDS] }, OR: [{ status: { in: OPEN_STATUSES } }, { sourceBillId: bill.id }] },
      select: { status: true, sourceBillId: true },
    });
    if (cards.some((c) => OPEN_STATUSES.includes(c.status) || c.status === "FINISHED" || c.status === "NOT_INTERESTED")) continue;
    const products = await productsNeedingService(tx, bill.items);
    if (!products.length || !bill.customerPhone) continue;

    const replaceOn = replaceDueOn(bill.createdAt);
    const lastVisit = await tx.bill.findFirst({
      where: { status: "COMPLETED", wholesale: false, customerPhoneKey: key, createdAt: { gte: addDaysInZone(bill.createdAt, SERVICE_MIN_GAP_DAYS), lte: now } },
      orderBy: { createdAt: "desc" },
      select: { createdAt: true },
    });
    // The latest 25-day date that has come (a missed one is due now, with its own date), else the first one.
    const tomorrow = addDaysInZone(today, 1);
    let roundStart = lastVisit?.createdAt ?? bill.createdAt;
    let next = serviceDueOn(roundStart);
    while (serviceDueOn(next) < tomorrow && next < replaceOn) {
      roundStart = next;
      next = serviceDueOn(next);
    }
    const elsewhere = (await tx.customer.findUnique({ where: { phoneKey: key }, select: { servicesElsewhere: true } }))?.servicesElsewhere ?? false;
    const replace = elsewhere || next >= replaceOn;
    await tx.enquiry.create({
      data: {
        kind: replace ? "REPLACE" : "SERVICE",
        name: bill.customerName,
        phone: bill.customerPhone,
        phoneKey: key,
        interest: products.join(", "),
        status: "CALL_BACK",
        nextCallOn: replace ? (replaceOn < today ? today : replaceOn) : next,
        cycleStart: replace ? bill.createdAt : roundStart,
        sourceBillId: bill.id,
        createdById: actorId,
      },
    });
    added++;
  }
  if (added) {
    await recordAudit(tx, {
      action: "SERVICE_REMINDERS_STARTED",
      entityType: "Enquiry",
      summary: `Servicing reminders added for ${added} past ${added === 1 ? "buyer" : "buyers"} after a category change`,
      actorId,
    });
  }
  return added;
}

export type BillReminderNote = { serviceOn: string | null; replaceOn: string | null; countedAsService: boolean };

/**
 * For the "Bill saved" note: the servicing card this bill added (a product that needs servicing
 * was sold) with its servicing and replacement dates, or that it counted as a servicing visit
 * and when the next call is (servicing, or the replacement when that comes first).
 */
export async function getBillReminderNote(billId: string): Promise<BillReminderNote | null> {
  const [started, visit] = await Promise.all([
    prisma.enquiry.findFirst({
      where: { sourceBillId: billId, kind: "SERVICE", status: { in: OPEN_STATUSES } },
      select: { nextCallOn: true, sourceBill: { select: { createdAt: true } } },
    }),
    prisma.enquiry.findFirst({ where: { visitedBillId: billId, kind: "SERVICE" }, select: { sourceBillId: true, visitedAt: true } }),
  ]);
  if (started?.sourceBill) {
    return { serviceOn: started.nextCallOn?.toISOString() ?? null, replaceOn: replaceDueOn(started.sourceBill.createdAt).toISOString(), countedAsService: false };
  }
  if (!visit?.sourceBillId) return null;
  const next = await prisma.enquiry.findFirst({
    where: { sourceBillId: visit.sourceBillId, kind: { in: [...REMINDER_KINDS] }, status: { in: OPEN_STATUSES }, cycleStart: visit.visitedAt },
    select: { kind: true, nextCallOn: true },
  });
  const on = next?.nextCallOn?.toISOString() ?? null;
  return { serviceOn: next?.kind === "SERVICE" ? on : null, replaceOn: next?.kind === "REPLACE" ? on : null, countedAsService: true };
}

/** A cancelled bill's product was never sold: its open reminders go. */
export async function removeRemindersForBill(tx: Tx, bill: { id: string; billNumber: string }, actorId: string): Promise<number> {
  const { count } = await tx.enquiry.deleteMany({ where: { sourceBillId: bill.id, status: { in: OPEN_STATUSES } } });
  if (count) {
    await recordAudit(tx, {
      action: "SERVICE_REMINDERS_REMOVED",
      entityType: "Bill",
      entityId: bill.id,
      summary: `${bill.billNumber}: ${count} servicing/replacement call${count === 1 ? "" : "s"} removed`,
      actorId,
    });
  }
  return count;
}

/**
 * After the owner edits a bill. Keeps its reminders in step with the bill:
 * - products needing service or the phone removed, or now a wholesale bill → its open reminders go;
 * - such products added to a bill that had none → reminders start from the bill's date
 *   (unless the number already bought one later, which then drives the reminders);
 * - still such a bill → open reminders follow the new phone, products and date. A date
 *   the staff picked on a call (call back / coming) is left alone.
 */
export async function syncRemindersForEditedBill(tx: Tx, bill: ReminderBill, previousDate: Date, lines: Line[], actorId: string): Promise<void> {
  const key = phoneKey(bill.customerPhone);
  const products = await productsNeedingService(tx, lines);
  if (!key || !products.length || bill.wholesale) {
    await removeRemindersForBill(tx, bill, actorId);
    return;
  }

  const existing = await tx.enquiry.findMany({ where: { sourceBillId: bill.id }, include: { _count: { select: { calls: true } } } });
  if (!existing.length) {
    const newer = await tx.enquiry.findFirst({ where: { phoneKey: key, kind: { in: [...REMINDER_KINDS] }, sourceBill: { createdAt: { gt: bill.createdAt } } } });
    if (!newer) await startReminders(tx, bill, key, products, actorId);
    return;
  }

  const open = existing.filter((e) => OPEN_STATUSES.includes(e.status));
  for (const e of open) {
    const untouched = e._count.calls === 0;
    const firstRound = e.kind === "SERVICE" && e.cycleStart?.getTime() === previousDate.getTime();
    const data: Prisma.EnquiryUpdateInput = { phone: bill.customerPhone!, phoneKey: key, interest: products.join(", "), name: e.name ?? bill.customerName };
    if (e.kind === "REPLACE" && untouched) data.nextCallOn = replaceDueOn(bill.createdAt);
    if (firstRound) {
      data.cycleStart = bill.createdAt;
      if (untouched) data.nextCallOn = serviceDueOn(bill.createdAt);
    }
    await tx.enquiry.update({ where: { id: e.id }, data });
  }
  if (open.length) {
    await recordAudit(tx, {
      action: "SERVICE_REMINDERS_CHANGED",
      entityType: "Bill",
      entityId: bill.id,
      summary: `${bill.billNumber}: servicing/replacement calls updated after the bill was edited`,
      actorId,
    });
  }
}

/* ---------- Sending the reminders (Customers page) ---------- */

/** The day a reminder is due: the "coming" day a customer gave on an old call, else nextCallOn. */
export function reminderDueOn(e: { status: string; nextCallOn: Date | null; comingOn: Date | null }): Date | null {
  return e.status === "COMING" ? e.comingOn : e.nextCallOn;
}

/** Notes on the WhatsApp-sent entries, so replacement texts can be counted (and read in the history). */
export const SENT_NOTE = { service: "Servicing reminder", replace: "Replacement reminder", replaceAgain: "Second replacement reminder" } as const;

/** Replacement texts already sent for this purchase. */
async function replacementSends(tx: Pick<Tx, "enquiryCall">, enquiryId: string): Promise<number> {
  return tx.enquiryCall.count({ where: { enquiryId, result: "WHATSAPP_SENT", note: { in: [SENT_NOTE.replace, SENT_NOTE.replaceAgain] } } });
}

export type ReminderSendKind = "service" | "replace" | "replaceAgain";

/** Which text a due reminder sends: servicing, the first replacement text or the second one. */
export async function reminderSendKind(e: { id: string; kind: string }): Promise<ReminderSendKind> {
  if (e.kind === "SERVICE") return "service";
  return (await replacementSends(prisma, e.id)) ? "replaceAgain" : "replace";
}

/**
 * Staff opened WhatsApp with the reminder text. Each reminder is sent once:
 * - servicing → the next one is due 25 days after the date this one was due (or the
 *   replacement, if that comes first);
 * - replacement → one more text 15 days later; after that nothing more for this purchase.
 * Only a reminder that is due today or earlier can be sent, so a double tap does nothing.
 * Refused for a customer who asked to stop messages; the reminder keeps its date.
 */
export async function logReminderSent(enquiryId: string, actor: SessionUser, now = new Date()): Promise<{ nextOn: string | null }> {
  if (!can(actor.role, "customer.manage")) throw new AppError("You cannot send customer reminders.", "FORBIDDEN");
  return prisma.$transaction(async (tx) => {
    const e = await tx.enquiry.findUnique({ where: { id: enquiryId }, include: { sourceBill: { select: { createdAt: true } } } });
    if (!e || e.kind === "LEAD") throw new AppError("Reminder not found.", "NOT_FOUND");
    if (!OPEN_STATUSES.includes(e.status)) throw new AppError("This reminder is already closed.");
    const due = reminderDueOn(e);
    if (!due || due > endOfDay(now)) throw new AppError("This reminder is not due yet.");
    await assertMessagesAllowed(tx, e.phoneKey);
    const who = e.name ? `${e.name} (${e.phone})` : e.phone;

    let data: Prisma.EnquiryUpdateInput;
    let sent: ReminderSendKind;
    if (e.kind === "SERVICE") {
      const next = serviceDueOn(due);
      const replaceOn = e.sourceBill ? replaceDueOn(e.sourceBill.createdAt) : null;
      const replaceNext = replaceOn !== null && next >= replaceOn;
      data = { status: "CALL_BACK", comingOn: null, ...(replaceNext ? { kind: "REPLACE", nextCallOn: replaceOn } : { nextCallOn: next }) };
      sent = "service";
    } else {
      const last = (await replacementSends(tx, e.id)) > 0;
      data = last ? { status: "FINISHED", nextCallOn: null, comingOn: null } : { status: "CALL_BACK", comingOn: null, nextCallOn: addDaysInZone(now, REPLACE_AGAIN_DAYS) };
      sent = last ? "replaceAgain" : "replace";
    }

    const updated = await tx.enquiry.update({ where: { id: e.id }, data });
    await tx.enquiryCall.create({ data: { enquiryId: e.id, result: "WHATSAPP_SENT", note: SENT_NOTE[sent], followUpOn: updated.nextCallOn, calledById: actor.id, calledAt: now } });
    await recordAudit(tx, { action: "ENQUIRY_WHATSAPP_SENT", entityType: "Enquiry", entityId: e.id, summary: `${SENT_NOTE[sent]} sent on WhatsApp to ${who}`, actorId: actor.id });
    return { nextOn: updated.nextCallOn?.toISOString() ?? null };
  });
}

/**
 * "Gets servicing done elsewhere" switched on or off (inside the customer's edit).
 * On: the open servicing reminder waits for the replacement date instead.
 * Off: servicing reminders start again, the next one 25 days from today (unless the
 * replacement comes first, or its texts have already started).
 */
export async function applyServicingElsewhere(tx: Tx, key: string, on: boolean, actorId: string, now = new Date()): Promise<void> {
  const e = await tx.enquiry.findFirst({
    where: { phoneKey: key, kind: { in: [...REMINDER_KINDS] }, status: { in: OPEN_STATUSES }, sourceBillId: { not: null } },
    orderBy: { createdAt: "desc" },
    include: { sourceBill: { select: { createdAt: true } } },
  });
  if (!e?.sourceBill) return;
  const replaceOn = replaceDueOn(e.sourceBill.createdAt);
  if (on && e.kind === "SERVICE") {
    await tx.enquiry.update({ where: { id: e.id }, data: { kind: "REPLACE", status: "CALL_BACK", nextCallOn: replaceOn, comingOn: null } });
  } else if (!on && e.kind === "REPLACE") {
    const next = serviceDueOn(now);
    if (next >= replaceOn || (await replacementSends(tx, e.id))) return;
    await tx.enquiry.update({ where: { id: e.id }, data: { kind: "SERVICE", status: "CALL_BACK", nextCallOn: next, comingOn: null, cycleStart: now } });
  } else {
    return;
  }
  await recordAudit(tx, {
    action: "SERVICE_REMINDERS_CHANGED",
    entityType: "Enquiry",
    entityId: e.id,
    summary: `${e.name ?? e.phone}: ${on ? "gets servicing done elsewhere, servicing reminders stopped" : "servicing reminders started again"}`,
    actorId,
  });
}
