import { prisma } from "@/lib/db";
import type { LeadSource } from "@/generated/prisma/enums";
import { fromPaise, toPaise } from "@/lib/money";
import { startOfDay } from "@/lib/dates";
import { addDaysInZone } from "@/lib/timezone";
import { LEAD_SOURCES, LOST_AFTER_DAYS } from "@/lib/customer-labels";

/**
 * Owner's Marketing report: where the customers who came to the shop found us (ad vs organic),
 * what they spent, and whether the ads pay for themselves.
 *
 * Owner's rule (2026-12-02): a customer is counted on the day they are BILLED. If the app knows
 * they first came through a WhatsApp ad, they count as an ad customer; everyone else (WhatsApp
 * without an ad, walk-in, JustDial, unknown, no phone number) is organic. The first contact
 * decides the source.
 * "Got in touch" = people whose first contact (message, call-list entry or first bill) was in
 * the period, a separate count of new enquiries.
 */

export type SourceRow = {
  source: LeadSource;
  /** First contact in the period. */
  leads: number;
  /** Different customers billed in the period. */
  came: number;
  /** Their completed bills in the period. */
  sales: string;
};
export type AdRow = { adId: string | null; headline: string; leads: number; came: number; sales: string };
export type TopCustomer = { phoneKey: string; name: string | null; phone: string; bills: number; spent: string };

export type MarketingReport = {
  sources: SourceRow[];
  ads: AdRow[];
  /** came / sales include bills without a phone number (each counted as one organic visit). */
  totals: { leads: number; came: number; sales: string };
  /** People billed in the period who first came through a WhatsApp ad, and what they spent. */
  adCustomers: number;
  adSales: string;
  /** Everyone else billed in the period (including bills without a phone number). */
  organicCustomers: number;
  organicSales: string;
  /** Bills in the period without a phone number: counted as organic, one visit each. */
  billsWithoutPhone: number;
  salesWithoutPhone: string;
  /** Expenses marked "ad spend" in the period. */
  adSpend: string;
  /** Ad spend ÷ ad customers; null when nobody from an ad came yet. */
  costPerAdCustomer: string | null;
  /** Ad sales ÷ ad spend ("7.5×"); null without ad spend. */
  returnOnAds: number | null;
  newCustomers: number;
  returningCustomers: number;
  top: TopCustomer[];
  /** Customers whose last visit was 60+ days ago (as of today). */
  lost: number;
  /** Leads on the Calls page nobody has called yet. */
  notCalled: number;
};

type Group = { source: LeadSource; adId: string | null; adHeadline: string | null };
type LeadRow = Group & { leads: number };
type CameRow = Group & { came: number; spent: string };

export async function getMarketingReport(range: { from: Date; to: Date }, now = new Date()): Promise<MarketingReport> {
  const lostBefore = startOfDay(addDaysInZone(now, -LOST_AFTER_DAYS));
  const [leadRows, cameRows, noPhoneRows, adSpendAgg, visitRows, top, lostRows, notCalled] = await Promise.all([
    prisma.$queryRaw<LeadRow[]>`
      SELECT source, "adId", "adHeadline", COUNT(*)::int AS leads
      FROM "Customer"
      WHERE "firstContactAt" >= ${range.from} AND "firstContactAt" <= ${range.to}
      GROUP BY source, "adId", "adHeadline"`,
    // Bills in the period, grouped by where each customer first came from. A billed number with
    // no customer record (should not happen) counts as a walk-in.
    prisma.$queryRaw<CameRow[]>`
      SELECT COALESCE(c.source, 'WALK_IN'::"LeadSource") AS source, c."adId", c."adHeadline",
             COUNT(DISTINCT b."customerPhoneKey")::int AS came, COALESCE(SUM(b.total), 0)::text AS spent
      FROM "Bill" b LEFT JOIN "Customer" c ON c."phoneKey" = b."customerPhoneKey"
      WHERE b.status = 'COMPLETED' AND b."customerPhoneKey" IS NOT NULL AND b."createdAt" >= ${range.from} AND b."createdAt" <= ${range.to}
      GROUP BY 1, 2, 3`,
    prisma.$queryRaw<{ bills: number; spent: string }[]>`
      SELECT COUNT(*)::int AS bills, COALESCE(SUM(total), 0)::text AS spent FROM "Bill"
      WHERE status = 'COMPLETED' AND "customerPhoneKey" IS NULL AND "createdAt" >= ${range.from} AND "createdAt" <= ${range.to}`,
    prisma.expense.aggregate({ where: { forAds: true, spentOn: { gte: range.from, lte: range.to } }, _sum: { amount: true } }),
    prisma.$queryRaw<{ newCustomers: number; returningCustomers: number }[]>`
      WITH period AS (
        SELECT DISTINCT "customerPhoneKey" AS key FROM "Bill"
        WHERE status = 'COMPLETED' AND "customerPhoneKey" IS NOT NULL AND "createdAt" >= ${range.from} AND "createdAt" <= ${range.to}
      ),
      earlier AS (
        SELECT DISTINCT "customerPhoneKey" AS key FROM "Bill"
        WHERE status = 'COMPLETED' AND "createdAt" < ${range.from} AND "customerPhoneKey" IN (SELECT key FROM period)
      )
      SELECT
        (SELECT COUNT(*) FROM period WHERE key NOT IN (SELECT key FROM earlier))::int AS "newCustomers",
        (SELECT COUNT(*) FROM earlier)::int AS "returningCustomers"`,
    prisma.$queryRaw<{ phoneKey: string; name: string | null; phone: string; bills: number; spent: string }[]>`
      SELECT b."customerPhoneKey" AS "phoneKey", c.name, COALESCE(c.phone, MAX(b."customerPhone")) AS phone, COUNT(*)::int AS bills, SUM(b.total)::text AS spent
      FROM "Bill" b LEFT JOIN "Customer" c ON c."phoneKey" = b."customerPhoneKey"
      WHERE b.status = 'COMPLETED' AND b."customerPhoneKey" IS NOT NULL AND b."createdAt" >= ${range.from} AND b."createdAt" <= ${range.to}
      GROUP BY b."customerPhoneKey", c.name, c.phone
      ORDER BY SUM(b.total) DESC
      LIMIT 10`,
    prisma.$queryRaw<{ n: number }[]>`
      SELECT COUNT(*)::int AS n FROM (
        SELECT "customerPhoneKey" FROM "Bill" WHERE status = 'COMPLETED' AND "customerPhoneKey" IS NOT NULL
        GROUP BY "customerPhoneKey" HAVING MAX("createdAt") < ${lostBefore}
      ) x`,
    prisma.enquiry.count({ where: { kind: "LEAD", status: "NEW" } }),
  ]);

  const bySource = new Map<LeadSource, { leads: number; came: number; paise: number }>();
  const byAd = new Map<string, { adId: string | null; headline: string; leads: number; came: number; paise: number }>();
  const adEntry = (r: Group) => {
    const key = r.adId ?? r.adHeadline ?? "unknown";
    const a = byAd.get(key) ?? { adId: r.adId, headline: r.adHeadline ?? "Ad (no headline)", leads: 0, came: 0, paise: 0 };
    byAd.set(key, a);
    return a;
  };
  const sourceEntry = (source: LeadSource) => {
    const s = bySource.get(source) ?? { leads: 0, came: 0, paise: 0 };
    bySource.set(source, s);
    return s;
  };
  for (const r of leadRows) {
    sourceEntry(r.source).leads += r.leads;
    if (r.source === "WHATSAPP_AD") adEntry(r).leads += r.leads;
  }
  for (const r of cameRows) {
    const paise = toPaise(r.spent);
    const s = sourceEntry(r.source);
    s.came += r.came;
    s.paise += paise;
    if (r.source === "WHATSAPP_AD") {
      const a = adEntry(r);
      a.came += r.came;
      a.paise += paise;
    }
  }

  const sources = LEAD_SOURCES.filter((s) => bySource.has(s)).map((source) => {
    const s = bySource.get(source)!;
    return { source, leads: s.leads, came: s.came, sales: fromPaise(s.paise) };
  });
  const ads = [...byAd.values()].sort((a, b) => b.came - a.came || b.leads - a.leads).map((a) => ({ adId: a.adId, headline: a.headline, leads: a.leads, came: a.came, sales: fromPaise(a.paise) }));

  const noPhone = noPhoneRows[0] ?? { bills: 0, spent: "0" };
  const noPhonePaise = toPaise(noPhone.spent);
  const ad = bySource.get("WHATSAPP_AD") ?? { leads: 0, came: 0, paise: 0 };
  let organicCame = noPhone.bills;
  let organicPaise = noPhonePaise;
  for (const [source, s] of bySource) {
    if (source === "WHATSAPP_AD") continue;
    organicCame += s.came;
    organicPaise += s.paise;
  }
  const adSpendPaise = toPaise(adSpendAgg._sum.amount?.toString() ?? "0");
  const visits = visitRows[0] ?? { newCustomers: 0, returningCustomers: 0 };

  return {
    sources,
    ads,
    totals: {
      leads: leadRows.reduce((n, r) => n + r.leads, 0),
      came: ad.came + organicCame,
      sales: fromPaise(ad.paise + organicPaise),
    },
    adCustomers: ad.came,
    adSales: fromPaise(ad.paise),
    organicCustomers: organicCame,
    organicSales: fromPaise(organicPaise),
    billsWithoutPhone: noPhone.bills,
    salesWithoutPhone: fromPaise(noPhonePaise),
    adSpend: fromPaise(adSpendPaise),
    costPerAdCustomer: adSpendPaise > 0 && ad.came > 0 ? fromPaise(Math.round(adSpendPaise / ad.came)) : null,
    returnOnAds: adSpendPaise > 0 ? Math.round((ad.paise / adSpendPaise) * 10) / 10 : null,
    newCustomers: visits.newCustomers,
    returningCustomers: visits.returningCustomers,
    top: top.map((t) => ({ ...t, spent: fromPaise(toPaise(t.spent)) })),
    lost: lostRows[0]?.n ?? 0,
    notCalled,
  };
}
