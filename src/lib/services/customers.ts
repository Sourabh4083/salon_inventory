import { prisma } from "@/lib/db";
import { Prisma } from "@/generated/prisma/client";
import type { CallResult, EnquiryKind, EnquiryStatus, LeadSource } from "@/generated/prisma/enums";
import { AppError } from "@/lib/errors";
import { can } from "@/lib/permissions";
import { recordAudit } from "@/lib/services/audit";
import { assertMessagesAllowed } from "@/lib/services/broadcast-events";
import { applyServicingElsewhere, replaceDueOn, SENT_NOTE } from "@/lib/services/service-reminders";
import { fromPaise, toPaise } from "@/lib/money";
import { endOfDay } from "@/lib/dates";
import { zonedDate, zonedParts } from "@/lib/timezone";
import { phoneKey as toPhoneKey } from "@/lib/phone";
import { PAGE_SIZE } from "@/lib/constants";
import type { CustomerView } from "@/lib/customer-labels";
import type { SessionUser } from "@/lib/auth/session";
import type { CustomerEditData } from "@/lib/validation/schemas";

/*
 * Customers are remembered from their past bills, matched by phone number (last 10
 * digits). Bills without a phone can't be told apart by name alone, so they are left out.
 * A Customer row (one per number) is made when a bill is saved; it holds only what staff
 * add (tags, notes, birthday, "servicing elsewhere"). Visits, spending and what they owe
 * are always read from their bills. The Customers page lists only numbers with a bill.
 */

type Tx = Prisma.TransactionClient;

export type CustomerSuggestionDTO = {
  phoneKey: string;
  name: string | null;
  phone: string;
  visits: number;
  lastVisit: string;
};

export type CustomerBillDTO = {
  id: string;
  billNumber: string;
  createdAt: string;
  total: string;
  balanceDue: string;
  items: string[];
};

export type CustomerHistoryDTO = {
  phoneKey: string;
  visits: number;
  lastVisit: string | null;
  owes: string;
  bills: CustomerBillDTO[];
};

const VISITED: Prisma.BillWhereInput = { status: "COMPLETED", customerPhoneKey: { not: null } };

/** Past customers whose name or phone matches what was typed, most recent first. */
export async function searchCustomers(query: string, limit = 6): Promise<CustomerSuggestionDTO[]> {
  const q = query.trim();
  if (q.length < 2) return [];
  const digits = q.replace(/\D/g, "");
  const or: Prisma.BillWhereInput[] = [{ customerName: { contains: q, mode: "insensitive" } }];
  if (digits.length >= 3) or.push({ customerPhoneKey: { contains: digits.slice(-10) } });

  const customerOr: Prisma.CustomerWhereInput[] = [{ name: { contains: q, mode: "insensitive" } }];
  if (digits.length >= 3) customerOr.push({ phoneKey: { contains: digits.slice(-10) } });

  const [rows, saved] = await Promise.all([
    prisma.bill.findMany({
      where: { ...VISITED, OR: or },
      orderBy: { createdAt: "desc" },
      select: { customerName: true, customerPhone: true, customerPhoneKey: true },
      take: 200,
    }),
    // A name changed on the Customers page is found by its new name too.
    prisma.customer.findMany({ where: { OR: customerOr }, select: { phoneKey: true }, take: 50 }),
  ]);
  // The newest bill gives the name and number as last written.
  const latest = new Map<string, { name: string | null; phone: string }>();
  for (const r of rows) {
    if (!latest.has(r.customerPhoneKey!)) latest.set(r.customerPhoneKey!, { name: r.customerName, phone: r.customerPhone ?? r.customerPhoneKey! });
  }
  const keys = [...new Set([...latest.keys(), ...saved.map((c) => c.phoneKey)])];
  if (!keys.length) return [];

  const [stats, customers] = await Promise.all([
    prisma.bill.groupBy({
      by: ["customerPhoneKey"],
      where: { ...VISITED, customerPhoneKey: { in: keys } },
      _count: { _all: true },
      _max: { createdAt: true },
    }),
    prisma.customer.findMany({ where: { phoneKey: { in: keys } }, select: { phoneKey: true, name: true, phone: true } }),
  ]);
  const byCustomer = new Map(customers.map((c) => [c.phoneKey, c]));
  // Only people who have been billed, most recent visit first. The saved customer's name and
  // number win over old bills, so a rename on the Customers page shows up here.
  return stats
    .filter((s) => s._count._all > 0)
    .sort((a, b) => (b._max.createdAt?.getTime() ?? 0) - (a._max.createdAt?.getTime() ?? 0))
    .slice(0, limit)
    .map((s) => {
      const key = s.customerPhoneKey!;
      const c = byCustomer.get(key);
      const fromBill = latest.get(key);
      return {
        phoneKey: key,
        name: c?.name ?? fromBill?.name ?? null,
        phone: c?.phone ?? fromBill?.phone ?? key,
        visits: s._count._all,
        lastVisit: (s._max.createdAt ?? new Date()).toISOString(),
      };
    });
}

/** How often a customer has come, what they still owe, and their latest bills. */
export async function getCustomerHistory(phoneKey: string, recent = 5): Promise<CustomerHistoryDTO> {
  const where: Prisma.BillWhereInput = { status: "COMPLETED", customerPhoneKey: phoneKey };
  const [agg, bills] = await Promise.all([
    prisma.bill.aggregate({ where, _count: { _all: true }, _max: { createdAt: true }, _sum: { balanceDue: true } }),
    prisma.bill.findMany({
      where,
      orderBy: { createdAt: "desc" },
      take: recent,
      select: { id: true, billNumber: true, createdAt: true, total: true, balanceDue: true, items: { orderBy: { sortOrder: "asc" }, select: { name: true } } },
    }),
  ]);
  return {
    phoneKey,
    visits: agg._count._all,
    lastVisit: agg._max.createdAt?.toISOString() ?? null,
    owes: fromPaise(toPaise(agg._sum.balanceDue?.toString() ?? "0")),
    bills: bills.map((b) => ({
      id: b.id,
      billNumber: b.billNumber,
      createdAt: b.createdAt.toISOString(),
      total: b.total.toFixed(2),
      balanceDue: b.balanceDue.toFixed(2),
      items: b.items.map((i) => i.name),
    })),
  };
}

/* ---------- Recording customers (called inside the bill's transaction) ---------- */

export type CustomerTouch = {
  phone: string | null | undefined;
  name?: string | null;
  /** Used only when this number is new: the first contact decides the source. */
  source: LeadSource;
  at: Date;
  /** WHATSAPP_AD: the Meta ad they messaged from (kept only when the number is new). */
  adId?: string | null;
  adHeadline?: string | null;
  /** "override": a name typed by staff replaces the stored one; "fill": only used when there is none. */
  nameMode?: "override" | "fill";
};

/**
 * Makes sure the number is a customer. Safe when two bills for a new number are saved at the same
 * moment (insert-or-skip on the unique phone key). Returns the customer id, or null without a valid phone.
 */
export async function recordCustomer(tx: Tx, t: CustomerTouch): Promise<string | null> {
  const key = toPhoneKey(t.phone);
  if (!key || !t.phone) return null;
  const name = t.name?.trim() || null;
  await tx.customer.createMany({
    data: [{ phoneKey: key, phone: t.phone.trim(), name, source: t.source, firstContactAt: t.at, adId: t.adId ?? null, adHeadline: t.adHeadline ?? null }],
    skipDuplicates: true,
  });
  const c = await tx.customer.findUniqueOrThrow({ where: { phoneKey: key }, select: { id: true, name: true, phone: true, firstContactAt: true } });
  const data: Prisma.CustomerUpdateInput = {};
  if (name && name !== c.name && (t.nameMode === "override" || !c.name)) data.name = name;
  if (t.nameMode === "override" && t.phone.trim() !== c.phone) data.phone = t.phone.trim();
  if (t.at < c.firstContactAt) data.firstContactAt = t.at;
  if (Object.keys(data).length) await tx.customer.update({ where: { id: c.id }, data });
  return c.id;
}

/* ---------- Customers page ---------- */

/** Which WhatsApp text a reminder sends next. */
export type ReminderText = "service" | "replace" | "replaceAgain";

export type CustomerReminderDTO = {
  enquiryId: string;
  kind: "SERVICE" | "REPLACE";
  /** Open, or FINISHED once the last replacement text went. */
  finished: boolean;
  /** When the next text is due (null once finished). */
  dueOn: string | null;
  /** Due today or earlier: the send button shows. */
  isDue: boolean;
  text: ReminderText;
  boughtAt: string | null;
  replaceOn: string | null;
};

export type CustomerRowDTO = {
  id: string;
  phoneKey: string;
  phone: string;
  name: string | null;
  tags: string[];
  visits: number;
  firstVisit: string | null;
  lastVisit: string | null;
  /** Null when the viewer may not see money totals. */
  spent: string | null;
  owes: string;
  servicesElsewhere: boolean;
  /** They asked to stop messages: no reminder, payment-due or we-miss-you text may go. */
  messagesStopped: boolean;
  /** How they first found the shop; only a WhatsApp ad is shown (with its headline). */
  source: LeadSource;
  adHeadline: string | null;
  reminder: CustomerReminderDTO | null;
};

export type CustomerPage = { items: CustomerRowDTO[]; total: number; page: number; pageSize: number; pageCount: number };

export type CustomerListParams = { search?: string; view?: CustomerView; tag?: string; page?: number; pageSize?: number };

type CustomerSqlRow = {
  id: string;
  phoneKey: string;
  phone: string;
  name: string | null;
  tags: string[];
  servicesElsewhere: boolean;
  messagesStopped: boolean;
  source: LeadSource;
  adHeadline: string | null;
  visits: number;
  firstVisit: Date;
  lastVisit: Date;
  spent: string | null;
  owes: string | null;
  dueId: string | null;
  dueKind: "SERVICE" | "REPLACE" | null;
  dueStatus: EnquiryStatus | null;
  dueOn: Date | null;
  dueBoughtAt: Date | null;
  replSent: number | null;
  total: bigint;
};

function assertView(actor: SessionUser) {
  if (!can(actor.role, "customer.view")) throw new AppError("You cannot see customers.", "FORBIDDEN");
}

function assertManage(actor: SessionUser) {
  if (!can(actor.role, "customer.manage")) throw new AppError("You cannot change customers.", "FORBIDDEN");
}

/** Typed number → stored key shape: no country code or trunk 0. */
function searchDigits(q: string) {
  let key = q.replace(/\D/g, "");
  if (q.trim().startsWith("+") && key.startsWith("91")) key = key.slice(2);
  return key.replace(/^0+/, "").slice(-10);
}

function startOfMonth(now: Date) {
  const p = zonedParts(now);
  return zonedDate(p.year, p.month, 1);
}

function toReminder(r: { dueId: string | null; dueKind: "SERVICE" | "REPLACE" | null; dueStatus: EnquiryStatus | null; dueOn: Date | null; dueBoughtAt: Date | null; replSent: number | null }, now: Date): CustomerReminderDTO | null {
  if (!r.dueId || !r.dueKind) return null;
  const finished = r.dueStatus === "FINISHED";
  return {
    enquiryId: r.dueId,
    kind: r.dueKind,
    finished,
    dueOn: finished ? null : (r.dueOn?.toISOString() ?? null),
    isDue: !finished && r.dueOn !== null && r.dueOn <= endOfDay(now),
    text: r.dueKind === "SERVICE" ? "service" : (r.replSent ?? 0) > 0 ? "replaceAgain" : "replace",
    boughtAt: r.dueBoughtAt?.toISOString() ?? null,
    replaceOn: r.dueBoughtAt ? replaceDueOn(r.dueBoughtAt).toISOString() : null,
  };
}

/**
 * Per-customer numbers from their bills (only billed customers are listed), plus their latest
 * servicing / replacement reminder: open, or finished (all replacement texts sent).
 */
const CUSTOMER_STATS_SQL = Prisma.sql`
  WITH stats AS (
    SELECT "customerPhoneKey" AS key, COUNT(*)::int AS visits, MIN("createdAt") AS first_visit, MAX("createdAt") AS last_visit,
           SUM(total)::text AS spent, SUM("balanceDue")::text AS owes
    FROM "Bill" WHERE status = 'COMPLETED' AND "customerPhoneKey" IS NOT NULL
    GROUP BY "customerPhoneKey"
  ),
  due AS (
    SELECT DISTINCT ON (e."phoneKey") e."phoneKey" AS key, e.id, e.kind, e.status,
           CASE WHEN e.status = 'COMING' THEN e."comingOn" ELSE e."nextCallOn" END AS due_on,
           b."createdAt" AS bought_at,
           (SELECT COUNT(*) FROM "EnquiryCall" ec WHERE ec."enquiryId" = e.id AND ec.result = 'WHATSAPP_SENT'
              AND ec.note IN (${SENT_NOTE.replace}, ${SENT_NOTE.replaceAgain}))::int AS repl_sent
    FROM "Enquiry" e LEFT JOIN "Bill" b ON b.id = e."sourceBillId"
    WHERE e.kind IN ('SERVICE', 'REPLACE') AND e.status IN ('NEW', 'NO_ANSWER', 'CALL_BACK', 'COMING', 'FINISHED')
    ORDER BY e."phoneKey", e."createdAt" DESC
  )`;

/**
 * Reminders to send now: open ones whose day has come (a servicing one only if they get servicing
 * here). Customers who asked to stop messages are left out; their date still shows under All.
 */
function dueNowSql(now: Date) {
  return Prisma.sql`d.status <> 'FINISHED' AND d.due_on <= ${endOfDay(now)} AND NOT (d.kind = 'SERVICE' AND c."servicesElsewhere") AND NOT EXISTS (SELECT 1 FROM "OffersOff" o WHERE o."phoneKey" = c."phoneKey")`;
}

export async function listCustomers(params: CustomerListParams, actor: SessionUser, now = new Date()): Promise<CustomerPage> {
  assertView(actor);
  const page = Math.max(1, params.page ?? 1);
  const pageSize = Math.min(100, Math.max(1, params.pageSize ?? PAGE_SIZE));
  const where: Prisma.Sql[] = [];

  const q = params.search?.trim();
  if (q) {
    const digits = searchDigits(q);
    const like = `%${q.replace(/[%_\\]/g, (m) => `\\${m}`)}%`;
    where.push(
      digits.length >= 3
        ? Prisma.sql`(c.name ILIKE ${like} OR c."phoneKey" LIKE ${`%${digits}%`} OR EXISTS (SELECT 1 FROM unnest(c.tags) t WHERE t ILIKE ${like}))`
        : Prisma.sql`(c.name ILIKE ${like} OR EXISTS (SELECT 1 FROM unnest(c.tags) t WHERE t ILIKE ${like}))`,
    );
  }
  if (params.tag) where.push(Prisma.sql`${params.tag} = ANY(c.tags)`);
  const view = params.view ?? "all";
  if (view === "due") where.push(dueNowSql(now));
  if (view === "new") where.push(Prisma.sql`s.first_visit >= ${startOfMonth(now)}`);
  const whereSql = where.length ? Prisma.sql`WHERE ${Prisma.join(where, " AND ")}` : Prisma.empty;
  const orderSql =
    view === "due" ? Prisma.sql`ORDER BY d.due_on ASC, c.id` : view === "new" ? Prisma.sql`ORDER BY s.first_visit DESC, c.id` : Prisma.sql`ORDER BY s.last_visit DESC, c.id`;

  const rows = await prisma.$queryRaw<CustomerSqlRow[]>`
    ${CUSTOMER_STATS_SQL}
    SELECT c.id, c."phoneKey", c.phone, c.name, c.tags, c."servicesElsewhere", c.source, c."adHeadline", EXISTS (SELECT 1 FROM "OffersOff" o WHERE o."phoneKey" = c."phoneKey") AS "messagesStopped",
           s.visits, s.first_visit AS "firstVisit", s.last_visit AS "lastVisit", s.spent, s.owes,
           d.id AS "dueId", d.kind AS "dueKind", d.status AS "dueStatus", d.due_on AS "dueOn", d.bought_at AS "dueBoughtAt", d.repl_sent AS "replSent",
           COUNT(*) OVER () AS total
    FROM "Customer" c
    JOIN stats s ON s.key = c."phoneKey"
    LEFT JOIN due d ON d.key = c."phoneKey"
    ${whereSql}
    ${orderSql}
    LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`;

  const total = rows.length ? Number(rows[0].total) : 0;
  const money = can(actor.role, "report.view");
  return {
    items: rows.map((r) => ({
      id: r.id,
      phoneKey: r.phoneKey,
      phone: r.phone,
      name: r.name,
      tags: r.tags,
      visits: r.visits,
      firstVisit: r.firstVisit.toISOString(),
      lastVisit: r.lastVisit.toISOString(),
      spent: money ? fromPaise(toPaise(r.spent ?? "0")) : null,
      owes: fromPaise(toPaise(r.owes ?? "0")),
      servicesElsewhere: r.servicesElsewhere,
      messagesStopped: r.messagesStopped,
      source: r.source,
      adHeadline: r.adHeadline,
      reminder: toReminder(r, now),
    })),
    total,
    page,
    pageSize,
    pageCount: Math.max(1, Math.ceil(total / pageSize)),
  };
}

/** How many reminders are due today (the "Due" tab's badge). */
export async function countDueCustomers(actor: SessionUser, now = new Date()): Promise<number> {
  assertView(actor);
  const [row] = await prisma.$queryRaw<{ due: number }[]>`
    ${CUSTOMER_STATS_SQL}
    SELECT COUNT(*)::int AS due
    FROM "Customer" c
    JOIN stats s ON s.key = c."phoneKey"
    JOIN due d ON d.key = c."phoneKey"
    WHERE ${dueNowSql(now)}`;
  return row?.due ?? 0;
}

/** Tags already in use, most used first, for suggestions and the filter. */
export async function listCustomerTags(): Promise<string[]> {
  const rows = await prisma.$queryRaw<{ tag: string }[]>`
    SELECT t AS tag FROM "Customer", unnest(tags) t GROUP BY t ORDER BY COUNT(*) DESC, t LIMIT 50`;
  return rows.map((r) => r.tag);
}

/* ---------- One customer ---------- */

export type TimelineEvent =
  | { type: "bill"; at: string; billId: string; billNumber: string; total: string | null; items: string[]; balanceDue: string }
  | { type: "payment"; at: string; billId: string; billNumber: string; amount: string | null }
  | { type: "call"; at: string; kind: EnquiryKind; result: CallResult; note: string | null; byName: string; followUpOn: string | null };

export type CustomerProfileDTO = CustomerRowDTO & {
  notes: string | null;
  birthday: string | null;
  averageBill: string | null;
  paymentMsgAt: string | null;
  missYouMsgAt: string | null;
  timeline: TimelineEvent[];
};

const TIMELINE_LIMIT = 100;
const TIMELINE_ORDER: Record<TimelineEvent["type"], number> = { call: 0, payment: 1, bill: 2 };

/** A customer with at least one bill, or null. */
export async function getCustomerProfile(key: string, actor: SessionUser, now = new Date()): Promise<CustomerProfileDTO | null> {
  assertView(actor);
  const [row] = await prisma.$queryRaw<CustomerSqlRow[]>`
    ${CUSTOMER_STATS_SQL}
    SELECT c.id, c."phoneKey", c.phone, c.name, c.tags, c."servicesElsewhere", c.source, c."adHeadline", EXISTS (SELECT 1 FROM "OffersOff" o WHERE o."phoneKey" = c."phoneKey") AS "messagesStopped",
           s.visits, s.first_visit AS "firstVisit", s.last_visit AS "lastVisit", s.spent, s.owes,
           d.id AS "dueId", d.kind AS "dueKind", d.status AS "dueStatus", d.due_on AS "dueOn", d.bought_at AS "dueBoughtAt", d.repl_sent AS "replSent",
           1::bigint AS total
    FROM "Customer" c
    JOIN stats s ON s.key = c."phoneKey"
    LEFT JOIN due d ON d.key = c."phoneKey"
    WHERE c."phoneKey" = ${key}`;
  if (!row) return null;
  const customer = await prisma.customer.findUniqueOrThrow({ where: { id: row.id } });
  const money = can(actor.role, "report.view");
  const billWhere: Prisma.BillWhereInput = { status: "COMPLETED", customerPhoneKey: key };

  const [bills, payments, enquiries] = await Promise.all([
    prisma.bill.findMany({
      where: billWhere,
      orderBy: { createdAt: "desc" },
      take: TIMELINE_LIMIT,
      select: { id: true, billNumber: true, createdAt: true, total: true, balanceDue: true, items: { orderBy: { sortOrder: "asc" }, select: { name: true } } },
    }),
    prisma.billPayment.findMany({
      where: { atBilling: false, bill: billWhere },
      orderBy: { paidAt: "desc" },
      take: TIMELINE_LIMIT,
      select: { paidAt: true, amount: true, bill: { select: { id: true, billNumber: true } } },
    }),
    prisma.enquiry.findMany({
      where: { phoneKey: key },
      orderBy: { createdAt: "desc" },
      take: TIMELINE_LIMIT,
      include: { calls: { orderBy: { calledAt: "desc" }, include: { calledBy: { select: { name: true } } } } },
    }),
  ]);

  const timeline: TimelineEvent[] = [
    ...bills.map((b) => ({
      type: "bill" as const,
      at: b.createdAt.toISOString(),
      billId: b.id,
      billNumber: b.billNumber,
      total: money ? b.total.toFixed(2) : null,
      items: b.items.map((i) => i.name),
      balanceDue: b.balanceDue.toFixed(2),
    })),
    ...payments.map((p) => ({ type: "payment" as const, at: p.paidAt.toISOString(), billId: p.bill.id, billNumber: p.bill.billNumber, amount: money ? p.amount.toFixed(2) : null })),
    ...enquiries.flatMap((e) =>
      e.calls.map((c) => ({
        type: "call" as const,
        at: c.calledAt.toISOString(),
        kind: e.kind,
        result: c.result,
        note: c.note,
        byName: c.calledBy.name,
        followUpOn: c.followUpOn?.toISOString() ?? null,
      })),
    ),
  ]
    .sort((a, b) => b.at.localeCompare(a.at) || TIMELINE_ORDER[a.type] - TIMELINE_ORDER[b.type])
    .slice(0, TIMELINE_LIMIT);

  const spentPaise = toPaise(row.spent ?? "0");
  return {
    id: row.id,
    phoneKey: row.phoneKey,
    phone: row.phone,
    name: row.name,
    tags: row.tags,
    visits: row.visits,
    firstVisit: row.firstVisit.toISOString(),
    lastVisit: row.lastVisit.toISOString(),
    spent: money ? fromPaise(spentPaise) : null,
    owes: fromPaise(toPaise(row.owes ?? "0")),
    servicesElsewhere: row.servicesElsewhere,
    messagesStopped: row.messagesStopped,
    source: row.source,
    adHeadline: row.adHeadline,
    reminder: toReminder(row, now),
    notes: customer.notes,
    birthday: customer.birthday?.toISOString() ?? null,
    averageBill: money && row.visits ? fromPaise(Math.round(spentPaise / row.visits)) : null,
    paymentMsgAt: customer.paymentMsgAt?.toISOString() ?? null,
    missYouMsgAt: customer.missYouMsgAt?.toISOString() ?? null,
    timeline,
  };
}

/* ---------- Changes ---------- */

function label(c: { name: string | null; phone: string }) {
  return c.name ? `${c.name} (${c.phone})` : c.phone;
}

export async function updateCustomer(key: string, input: CustomerEditData, actor: SessionUser, now = new Date()): Promise<void> {
  assertManage(actor);
  await prisma.$transaction(async (tx) => {
    const before = await tx.customer.findUnique({ where: { phoneKey: key } });
    if (!before) throw new AppError("Customer not found.", "NOT_FOUND");
    const c = await tx.customer.update({
      where: { id: before.id },
      data: { name: input.name ?? null, tags: input.tags, notes: input.notes ?? null, birthday: input.birthday ?? null, servicesElsewhere: input.servicesElsewhere },
    });
    if (before.servicesElsewhere !== c.servicesElsewhere) await applyServicingElsewhere(tx, key, c.servicesElsewhere, actor.id, now);
    await recordAudit(tx, {
      action: "CUSTOMER_UPDATED",
      entityType: "Customer",
      entityId: c.id,
      summary: `Edited customer ${label(c)}${before.servicesElsewhere !== c.servicesElsewhere ? (c.servicesElsewhere ? " (gets servicing done elsewhere)" : " (servicing here again)") : ""}`,
      metadata: { before: { name: before.name, tags: before.tags, notes: before.notes, servicesElsewhere: before.servicesElsewhere } },
      actorId: actor.id,
    });
  });
}

/**
 * The customer asked to be forgotten: their details, tags and notes go. Bills keep the name and
 * number typed on them (they are the shop's accounts), so a later bill brings them back.
 */
export async function deleteCustomer(key: string, actor: SessionUser): Promise<void> {
  if (!can(actor.role, "customer.delete")) throw new AppError("Only the owner can delete a customer.", "FORBIDDEN");
  await prisma.$transaction(async (tx) => {
    const c = await tx.customer.findUnique({ where: { phoneKey: key } });
    if (!c) throw new AppError("Customer not found.", "NOT_FOUND");
    await tx.customer.delete({ where: { id: c.id } });
    // The audit keeps the fact, not the person: only the masked number.
    await recordAudit(tx, { action: "CUSTOMER_DELETED", entityType: "Customer", entityId: c.id, summary: `Deleted a customer (…${key.slice(-3)})`, actorId: actor.id });
  });
}

/** Staff opened WhatsApp with the payment-due or we-miss-you text: remembered as "last sent". */
export async function markCustomerMessageSent(key: string, kind: "payment" | "missYou", actor: SessionUser, now = new Date()): Promise<void> {
  assertManage(actor);
  await prisma.$transaction(async (tx) => {
    const c = await tx.customer.findUnique({ where: { phoneKey: key } });
    if (!c) throw new AppError("Customer not found.", "NOT_FOUND");
    await assertMessagesAllowed(tx, key);
    await tx.customer.update({ where: { id: c.id }, data: kind === "payment" ? { paymentMsgAt: now } : { missYouMsgAt: now } });
    await recordAudit(tx, {
      action: "CUSTOMER_MESSAGE_SENT",
      entityType: "Customer",
      entityId: c.id,
      summary: `${kind === "payment" ? "Payment reminder" : "We miss you message"} sent on WhatsApp to ${label(c)}`,
      actorId: actor.id,
    });
  });
}
