import { prisma } from "@/lib/db";
import { Prisma } from "@/generated/prisma/client";
import type { CallResult, EnquiryKind, EnquiryStatus, LeadSource } from "@/generated/prisma/enums";
import { AppError } from "@/lib/errors";
import { can } from "@/lib/permissions";
import { recordAudit } from "@/lib/services/audit";
import { fromPaise, toPaise } from "@/lib/money";
import { endOfDay, startOfDay } from "@/lib/dates";
import { addDaysInZone, zonedDate, zonedParts } from "@/lib/timezone";
import { phoneKey } from "@/lib/phone";
import { PAGE_SIZE } from "@/lib/constants";
import { DUE_WITHIN_DAYS, LOST_AFTER_DAYS, SOURCE_LABEL, type CustomerView } from "@/lib/customer-labels";
import type { SessionUser } from "@/lib/auth/session";
import type { CustomerCreateData, CustomerEditData } from "@/lib/validation/schemas";

/** Same as OPEN_STATUSES in enquiries.ts (kept here so the two files don't import each other). */
const OPEN: EnquiryStatus[] = ["NEW", "NO_ANSWER", "CALL_BACK", "COMING"];

/*
 * Customers (the CRM). One Customer row per phone number (last 10 digits), made by itself
 * when a bill is saved, numbers are added on Calls, or a WhatsApp message arrives. Only who
 * they are and where they came from is stored; visits, spending and what they owe are read
 * from their bills every time, so nothing can go out of step. Bills without a phone can't be
 * told apart by name alone, so they are left out.
 */

type Tx = Prisma.TransactionClient;

/* ---------- Recording customers (called inside other transactions) ---------- */

export type CustomerTouch = {
  phone: string | null | undefined;
  name?: string | null;
  /** Used only when this number is new: the first contact decides the source. */
  source: LeadSource;
  at: Date;
  adId?: string | null;
  adHeadline?: string | null;
  /**
   * "override": a name typed by staff (bill, profile) replaces the stored one.
   * "fill": a WhatsApp profile name is only used when there is none yet.
   */
  nameMode?: "override" | "fill";
};

/**
 * Makes sure the number is a customer. Safe when two bills for a new number are saved at the same
 * moment (insert-or-skip on the unique phone key). Returns the customer id, or null without a valid phone.
 */
export async function recordCustomer(tx: Tx, t: CustomerTouch): Promise<string | null> {
  const key = phoneKey(t.phone);
  if (!key || !t.phone) return null;
  const name = t.name?.trim() || null;
  await tx.customer.createMany({
    data: [{ phoneKey: key, phone: t.phone.trim(), name, source: t.source, firstContactAt: t.at, adId: t.adId ?? null, adHeadline: t.adHeadline ?? null }],
    skipDuplicates: true,
  });
  const c = await tx.customer.findUniqueOrThrow({ where: { phoneKey: key }, select: { id: true, name: true, phone: true, firstContactAt: true } });
  const data: Prisma.CustomerUpdateInput = {};
  if (name && name !== c.name && (t.nameMode === "override" || !c.name)) data.name = name;
  // The number as staff last typed it; a WhatsApp number ("919876543210") never replaces it.
  if (t.nameMode === "override" && t.phone.trim() !== c.phone) data.phone = t.phone.trim();
  // A bill dated earlier by the owner moves the first contact back, not the source.
  if (t.at < c.firstContactAt) data.firstContactAt = t.at;
  if (Object.keys(data).length) await tx.customer.update({ where: { id: c.id }, data });
  return c.id;
}

/* ---------- Bill screen ---------- */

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
  /** Null for a number the shop has never seen (the bill screen then asks how they heard of us). */
  customer: { name: string | null; source: LeadSource; adHeadline: string | null } | null;
};

const VISITED: Prisma.BillWhereInput = { status: "COMPLETED", customerPhoneKey: { not: null } };

/** Past customers whose name or phone matches what was typed, most recent first. */
export async function searchCustomers(query: string, limit = 6): Promise<CustomerSuggestionDTO[]> {
  const q = query.trim();
  if (q.length < 2) return [];
  const digits = q.replace(/\D/g, "");
  const or: Prisma.BillWhereInput[] = [{ customerName: { contains: q, mode: "insensitive" } }];
  if (digits.length >= 3) or.push({ customerPhoneKey: { contains: digits.slice(-10) } });

  const rows = await prisma.bill.findMany({
    where: { ...VISITED, OR: or },
    orderBy: { createdAt: "desc" },
    select: { customerName: true, customerPhone: true, customerPhoneKey: true },
    take: 200,
  });
  // The newest bill gives the name and number as last written.
  const latest = new Map<string, { name: string | null; phone: string }>();
  for (const r of rows) {
    if (!latest.has(r.customerPhoneKey!) && latest.size < limit) latest.set(r.customerPhoneKey!, { name: r.customerName, phone: r.customerPhone ?? r.customerPhoneKey! });
  }
  if (!latest.size) return [];

  const stats = await prisma.bill.groupBy({
    by: ["customerPhoneKey"],
    where: { ...VISITED, customerPhoneKey: { in: [...latest.keys()] } },
    _count: { _all: true },
    _max: { createdAt: true },
  });
  const byKey = new Map(stats.map((s) => [s.customerPhoneKey!, s]));
  return [...latest].map(([key, c]) => ({
    phoneKey: key,
    name: c.name,
    phone: c.phone,
    visits: byKey.get(key)?._count._all ?? 0,
    lastVisit: (byKey.get(key)?._max.createdAt ?? new Date()).toISOString(),
  }));
}

/** How often a customer has come, what they still owe, and their latest bills. */
export async function getCustomerHistory(key: string, recent = 5): Promise<CustomerHistoryDTO> {
  const where: Prisma.BillWhereInput = { status: "COMPLETED", customerPhoneKey: key };
  const [agg, bills, customer] = await Promise.all([
    prisma.bill.aggregate({ where, _count: { _all: true }, _max: { createdAt: true }, _sum: { balanceDue: true } }),
    prisma.bill.findMany({
      where,
      orderBy: { createdAt: "desc" },
      take: recent,
      select: { id: true, billNumber: true, createdAt: true, total: true, balanceDue: true, items: { orderBy: { sortOrder: "asc" }, select: { name: true } } },
    }),
    prisma.customer.findUnique({ where: { phoneKey: key }, select: { name: true, source: true, adHeadline: true } }),
  ]);
  return {
    phoneKey: key,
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
    customer,
  };
}

/* ---------- Customers list ---------- */

export type CustomerRowDTO = {
  id: string;
  phoneKey: string;
  phone: string;
  name: string | null;
  source: LeadSource;
  adHeadline: string | null;
  tags: string[];
  firstContactAt: string;
  lastMessageAt: string | null;
  visits: number;
  lastVisit: string | null;
  /** Null when the viewer may not see money totals. */
  spent: string | null;
  owes: string;
  /** Open servicing / replacement reminder, if any. */
  due: { kind: EnquiryKind; on: string | null; product: string | null; boughtAt: string | null } | null;
};

export type CustomerPage = { items: CustomerRowDTO[]; total: number; page: number; pageSize: number; pageCount: number };

export type CustomerListParams = {
  search?: string;
  view?: CustomerView;
  source?: LeadSource;
  tag?: string;
  page?: number;
  pageSize?: number;
};

type CustomerSqlRow = {
  id: string;
  phoneKey: string;
  phone: string;
  name: string | null;
  source: LeadSource;
  adHeadline: string | null;
  tags: string[];
  firstContactAt: Date;
  lastMessageAt: Date | null;
  visits: number | null;
  lastVisit: Date | null;
  spent: string | null;
  owes: string | null;
  dueKind: EnquiryKind | null;
  dueOn: Date | null;
  dueProduct: string | null;
  dueBoughtAt: Date | null;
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

/** Per-customer numbers from bills, plus their open servicing/replacement card. */
const CUSTOMER_STATS_SQL = Prisma.sql`
  WITH stats AS (
    SELECT "customerPhoneKey" AS key, COUNT(*)::int AS visits, MAX("createdAt") AS last_visit,
           SUM(total)::text AS spent, SUM("balanceDue")::text AS owes
    FROM "Bill" WHERE status = 'COMPLETED' AND "customerPhoneKey" IS NOT NULL
    GROUP BY "customerPhoneKey"
  ),
  due AS (
    SELECT DISTINCT ON (e."phoneKey") e."phoneKey" AS key, e.kind, e."nextCallOn", e.status, e."comingOn", e.interest, b."createdAt" AS bought_at
    FROM "Enquiry" e LEFT JOIN "Bill" b ON b.id = e."sourceBillId"
    WHERE e.kind IN ('SERVICE', 'REPLACE') AND e.status IN ('NEW', 'NO_ANSWER', 'CALL_BACK', 'COMING')
    ORDER BY e."phoneKey", e."createdAt" DESC
  )`;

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
  if (params.source) where.push(Prisma.sql`c.source = ${params.source}::"LeadSource"`);
  if (params.tag) where.push(Prisma.sql`${params.tag} = ANY(c.tags)`);
  switch (params.view ?? "all") {
    case "due":
      // Due now or within a week; someone who said they are coming on a later day is already handled.
      where.push(Prisma.sql`d.key IS NOT NULL AND d.status <> 'COMING' AND d."nextCallOn" <= ${endOfDay(addDaysInZone(now, DUE_WITHIN_DAYS))}`);
      break;
    case "owes":
      where.push(Prisma.sql`s.owes::numeric > 0`);
      break;
    case "lost":
      where.push(Prisma.sql`s.last_visit < ${startOfDay(addDaysInZone(now, -LOST_AFTER_DAYS))}`);
      break;
    case "new":
      where.push(Prisma.sql`c."firstContactAt" >= ${startOfMonth(now)}`);
      break;
    case "never":
      where.push(Prisma.sql`s.key IS NULL`);
      break;
  }
  const whereSql = where.length ? Prisma.sql`WHERE ${Prisma.join(where, " AND ")}` : Prisma.empty;
  const orderSql =
    params.view === "due"
      ? Prisma.sql`ORDER BY d."nextCallOn" ASC NULLS LAST, c.id`
      : params.view === "owes"
        ? Prisma.sql`ORDER BY s.owes::numeric DESC, c.id`
        : params.view === "lost"
          ? Prisma.sql`ORDER BY s.last_visit DESC, c.id`
          : Prisma.sql`ORDER BY GREATEST(COALESCE(s.last_visit, c."firstContactAt"), COALESCE(c."lastMessageAt", c."firstContactAt")) DESC, c.id`;

  const rows = await prisma.$queryRaw<CustomerSqlRow[]>`
    ${CUSTOMER_STATS_SQL}
    SELECT c.id, c."phoneKey", c.phone, c.name, c.source, c."adHeadline", c.tags, c."firstContactAt", c."lastMessageAt",
           s.visits, s.last_visit AS "lastVisit", s.spent, s.owes,
           d.kind AS "dueKind", CASE WHEN d.status = 'COMING' THEN d."comingOn" ELSE d."nextCallOn" END AS "dueOn",
           d.interest AS "dueProduct", d.bought_at AS "dueBoughtAt",
           COUNT(*) OVER () AS total
    FROM "Customer" c
    LEFT JOIN stats s ON s.key = c."phoneKey"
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
      source: r.source,
      adHeadline: r.adHeadline,
      tags: r.tags,
      firstContactAt: r.firstContactAt.toISOString(),
      lastMessageAt: r.lastMessageAt?.toISOString() ?? null,
      visits: r.visits ?? 0,
      lastVisit: r.lastVisit?.toISOString() ?? null,
      spent: money ? fromPaise(toPaise(r.spent ?? "0")) : null,
      owes: fromPaise(toPaise(r.owes ?? "0")),
      due: r.dueKind ? { kind: r.dueKind, on: r.dueOn?.toISOString() ?? null, product: r.dueProduct, boughtAt: r.dueBoughtAt?.toISOString() ?? null } : null,
    })),
    total,
    page,
    pageSize,
    pageCount: Math.max(1, Math.ceil(total / pageSize)),
  };
}

/** Counts shown on the Customers page's list buttons. */
export async function customerViewCounts(actor: SessionUser, now = new Date()): Promise<Record<"due" | "owes" | "lost", number>> {
  assertView(actor);
  const [row] = await prisma.$queryRaw<{ due: number; owes: number; lost: number }[]>`
    ${CUSTOMER_STATS_SQL}
    SELECT
      COUNT(*) FILTER (WHERE d.key IS NOT NULL AND d.status <> 'COMING' AND d."nextCallOn" <= ${endOfDay(addDaysInZone(now, DUE_WITHIN_DAYS))})::int AS due,
      COUNT(*) FILTER (WHERE s.owes::numeric > 0)::int AS owes,
      COUNT(*) FILTER (WHERE s.last_visit < ${startOfDay(addDaysInZone(now, -LOST_AFTER_DAYS))})::int AS lost
    FROM "Customer" c
    LEFT JOIN stats s ON s.key = c."phoneKey"
    LEFT JOIN due d ON d.key = c."phoneKey"`;
  return row ?? { due: 0, owes: 0, lost: 0 };
}

/** Tags already in use, most used first, for suggestions and the filter. */
export async function listCustomerTags(): Promise<string[]> {
  const rows = await prisma.$queryRaw<{ tag: string }[]>`
    SELECT t AS tag FROM "Customer", unnest(tags) t GROUP BY t ORDER BY COUNT(*) DESC, t LIMIT 50`;
  return rows.map((r) => r.tag);
}

/* ---------- One customer ---------- */

export type TimelineEvent =
  | { type: "message"; at: string; text: string | null; adHeadline: string | null; fromAd: boolean }
  | { type: "bill"; at: string; billId: string; billNumber: string; total: string | null; items: string[]; balanceDue: string }
  | { type: "payment"; at: string; billId: string; billNumber: string; amount: string | null }
  | { type: "added"; at: string; kind: EnquiryKind; interest: string | null; byName: string | null }
  | { type: "call"; at: string; kind: EnquiryKind; result: CallResult; note: string | null; byName: string; followUpOn: string | null; viaChat: boolean };

export type CustomerProfileDTO = {
  id: string;
  phoneKey: string;
  phone: string;
  name: string | null;
  source: LeadSource;
  adHeadline: string | null;
  tags: string[];
  notes: string | null;
  birthday: string | null;
  firstContactAt: string;
  lastMessageAt: string | null;
  messages: number;
  visits: number;
  firstVisit: string | null;
  lastVisit: string | null;
  /** Null when the viewer may not see money totals. */
  spent: string | null;
  averageBill: string | null;
  owes: string;
  timeline: TimelineEvent[];
};

const TIMELINE_LIMIT = 100;
const TIMELINE_ORDER: Record<TimelineEvent["type"], number> = { call: 0, payment: 1, bill: 2, added: 3, message: 4 };

export async function getCustomerProfile(key: string, actor: SessionUser): Promise<CustomerProfileDTO | null> {
  assertView(actor);
  const customer = await prisma.customer.findUnique({ where: { phoneKey: key }, include: { _count: { select: { contacts: true } } } });
  if (!customer) return null;
  const money = can(actor.role, "report.view");
  const billWhere: Prisma.BillWhereInput = { status: "COMPLETED", customerPhoneKey: key };

  const [agg, firstBill, bills, payments, contacts, enquiries] = await Promise.all([
    prisma.bill.aggregate({ where: billWhere, _count: { _all: true }, _max: { createdAt: true }, _sum: { total: true, balanceDue: true } }),
    prisma.bill.findFirst({ where: billWhere, orderBy: { createdAt: "asc" }, select: { createdAt: true } }),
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
    prisma.customerContact.findMany({ where: { customerId: customer.id }, orderBy: { receivedAt: "desc" }, take: TIMELINE_LIMIT }),
    prisma.enquiry.findMany({
      where: { phoneKey: key },
      orderBy: { createdAt: "desc" },
      take: TIMELINE_LIMIT,
      include: { createdBy: { select: { name: true } }, calls: { orderBy: { calledAt: "desc" }, include: { calledBy: { select: { name: true } } } } },
    }),
  ]);

  const timeline: TimelineEvent[] = [
    ...contacts.map((m) => ({ type: "message" as const, at: m.receivedAt.toISOString(), text: m.text, adHeadline: m.adHeadline, fromAd: m.channel === "WHATSAPP_AD" })),
    ...bills.map((b) => ({
      type: "bill" as const,
      at: b.createdAt.toISOString(),
      billId: b.id,
      billNumber: b.billNumber,
      total: b.total.toFixed(2),
      items: b.items.map((i) => i.name),
      balanceDue: b.balanceDue.toFixed(2),
    })),
    ...payments.map((p) => ({ type: "payment" as const, at: p.paidAt.toISOString(), billId: p.bill.id, billNumber: p.bill.billNumber, amount: p.amount.toFixed(2) })),
    // A servicing card is added by the bill itself; the bill already shows that moment.
    ...enquiries
      .filter((e) => e.kind === "LEAD")
      .map((e) => ({ type: "added" as const, at: e.createdAt.toISOString(), kind: e.kind, interest: e.interest, byName: e.createdBy?.name ?? null })),
    ...enquiries.flatMap((e) =>
      e.calls.map((c) => ({
        type: "call" as const,
        at: c.calledAt.toISOString(),
        kind: e.kind,
        result: c.result,
        note: c.note,
        byName: c.calledBy.name,
        followUpOn: c.followUpOn?.toISOString() ?? null,
        viaChat: c.viaChat,
      })),
    ),
  ]
    // Newest first; at the same moment, what follows from an event goes above it (a message adds the lead).
    .sort((a, b) => b.at.localeCompare(a.at) || TIMELINE_ORDER[a.type] - TIMELINE_ORDER[b.type])
    .slice(0, TIMELINE_LIMIT);

  const visits = agg._count._all;
  const spentPaise = toPaise(agg._sum.total?.toString() ?? "0");
  return {
    id: customer.id,
    phoneKey: customer.phoneKey,
    phone: customer.phone,
    name: customer.name,
    source: customer.source,
    adHeadline: customer.adHeadline,
    tags: customer.tags,
    notes: customer.notes,
    birthday: customer.birthday?.toISOString() ?? null,
    firstContactAt: customer.firstContactAt.toISOString(),
    lastMessageAt: customer.lastMessageAt?.toISOString() ?? null,
    messages: customer._count.contacts,
    visits,
    firstVisit: firstBill?.createdAt.toISOString() ?? null,
    lastVisit: agg._max.createdAt?.toISOString() ?? null,
    spent: money ? fromPaise(spentPaise) : null,
    averageBill: money && visits ? fromPaise(Math.round(spentPaise / visits)) : null,
    owes: fromPaise(toPaise(agg._sum.balanceDue?.toString() ?? "0")),
    // Bill and payment amounts follow the same rule as the totals.
    timeline: money ? timeline : timeline.map((e) => (e.type === "bill" ? { ...e, total: null } : e.type === "payment" ? { ...e, amount: null } : e)),
  };
}

/* ---------- Changes ---------- */

function label(c: { name: string | null; phone: string }) {
  return c.name ? `${c.name} (${c.phone})` : c.phone;
}

export async function createCustomer(input: CustomerCreateData, actor: SessionUser): Promise<{ phoneKey: string }> {
  assertManage(actor);
  const key = phoneKey(input.phone)!;
  return prisma.$transaction(async (tx) => {
    const existing = await tx.customer.findUnique({ where: { phoneKey: key } });
    if (existing) throw new AppError(`${input.phone} is already a customer${existing.name ? ` (${existing.name})` : ""}.`, "CONFLICT");
    const c = await tx.customer.create({
      data: { phoneKey: key, phone: input.phone, name: input.name, source: input.source, firstContactAt: new Date(), tags: input.tags, notes: input.notes, birthday: input.birthday },
    });
    await recordAudit(tx, { action: "CUSTOMER_CREATED", entityType: "Customer", entityId: c.id, summary: `Added customer ${label(c)} (${SOURCE_LABEL[c.source]})`, actorId: actor.id });
    return { phoneKey: key };
  });
}

export async function updateCustomer(key: string, input: CustomerEditData, actor: SessionUser): Promise<void> {
  assertManage(actor);
  await prisma.$transaction(async (tx) => {
    const before = await tx.customer.findUnique({ where: { phoneKey: key } });
    if (!before) throw new AppError("Customer not found.", "NOT_FOUND");
    const c = await tx.customer.update({
      where: { id: before.id },
      data: { name: input.name, source: input.source, tags: input.tags, notes: input.notes, birthday: input.birthday },
    });
    await recordAudit(tx, {
      action: "CUSTOMER_UPDATED",
      entityType: "Customer",
      entityId: c.id,
      summary: `Edited customer ${label(c)}${before.source !== c.source ? ` (source ${SOURCE_LABEL[before.source]} → ${SOURCE_LABEL[c.source]})` : ""}`,
      metadata: { before: { name: before.name, source: before.source, tags: before.tags, notes: before.notes } },
      actorId: actor.id,
    });
  });
}

/**
 * The customer asked to be forgotten: their details and WhatsApp messages go. Bills keep the
 * name and number typed on them (they are the shop's accounts), and their call-list entries stay.
 */
export async function deleteCustomer(key: string, actor: SessionUser): Promise<void> {
  if (!can(actor.role, "customer.delete")) throw new AppError("Only the owner can delete a customer.", "FORBIDDEN");
  await prisma.$transaction(async (tx) => {
    const c = await tx.customer.findUnique({ where: { phoneKey: key } });
    if (!c) throw new AppError("Customer not found.", "NOT_FOUND");
    await tx.customer.delete({ where: { id: c.id } });
    // The audit keeps the fact, not the person: only the masked number.
    await recordAudit(tx, { action: "CUSTOMER_DELETED", entityType: "Customer", entityId: c.id, summary: `Deleted a customer (…${key.slice(-3)}) and their WhatsApp messages`, actorId: actor.id });
  });
}

/** Open servicing/replacement card for this number, for the "Due" list's WhatsApp button. */
export async function openReminderIds(keys: string[]): Promise<Map<string, string>> {
  if (!keys.length) return new Map();
  const rows = await prisma.enquiry.findMany({
    where: { phoneKey: { in: keys }, kind: { in: ["SERVICE", "REPLACE"] }, status: { in: OPEN } },
    orderBy: { createdAt: "desc" },
    select: { id: true, phoneKey: true },
  });
  const out = new Map<string, string>();
  for (const r of rows) if (!out.has(r.phoneKey)) out.set(r.phoneKey, r.id);
  return out;
}
