import { prisma } from "@/lib/db";
import { AppError } from "@/lib/errors";
import type { SessionUser } from "@/lib/auth/session";
import { can } from "@/lib/permissions";
import { fromPaise, toPaise } from "@/lib/money";
import { adsConfig, fetchAdInfo, fetchCampaignSpend, MetaAdsError } from "@/lib/meta-ads";
import { shopMinutesBetween } from "@/lib/shop-hours";
import { loadShopHours } from "@/lib/services/settings";

/**
 * Meta ad campaigns and what they brought in. WhatsApp only says which AD a customer tapped;
 * the campaign behind it is looked up in Meta once (table MetaAd) and refreshed daily.
 * Every message from an ad counts as a lead for its campaign, even for a customer who first came
 * from somewhere else (their source chip stays first-touch).
 */

const REFRESH_MS = 24 * 60 * 60 * 1000;
const RESOLVE_LIMIT = 200;

/** Looks up ads seen in messages that Meta hasn't been asked about (or not today). Returns a problem to show, if any. */
export async function resolveAds(now = new Date()): Promise<string | null> {
  if (!adsConfig()) return null;
  const seen = await prisma.customerContact.findMany({ where: { adId: { not: null } }, distinct: ["adId"], select: { adId: true } });
  const known = new Map((await prisma.metaAd.findMany({ select: { adId: true, fetchedAt: true } })).map((a) => [a.adId, a.fetchedAt]));
  const stale = seen
    .map((s) => s.adId!)
    .filter((id) => {
      const at = known.get(id);
      return !at || now.getTime() - at.getTime() > REFRESH_MS;
    })
    .slice(0, RESOLVE_LIMIT);
  if (!stale.length) return null;
  try {
    const info = await fetchAdInfo(stale);
    for (const a of info) {
      const data = { adName: a.adName, adsetName: a.adsetName, campaignId: a.campaignId, campaignName: a.campaignName, fetchedAt: now };
      // A refresh that can't find the ad any more keeps the campaign we already knew.
      await prisma.metaAd.upsert({ where: { adId: a.adId }, create: { adId: a.adId, ...data }, update: a.campaignId ? data : { fetchedAt: now } });
    }
    return null;
  } catch (err) {
    return err instanceof MetaAdsError ? err.message : "Could not read campaigns from Meta.";
  }
}

/* ---------- Campaign keys ---------- */

type AdMeta = { campaignId: string | null; campaignName: string | null; adName: string | null };

/** A campaign's id, or "ad:<adId>" for an ad whose campaign Meta can't tell us. */
function campaignKey(adId: string, meta: AdMeta | undefined) {
  return meta?.campaignId ?? `ad:${adId}`;
}

function campaignName(adId: string, headline: string | null, meta: AdMeta | undefined) {
  return meta?.campaignName ?? `Unknown campaign (${headline ?? meta?.adName ?? adId})`;
}

async function adMetaMap(): Promise<Map<string, AdMeta>> {
  const rows = await prisma.metaAd.findMany({ select: { adId: true, campaignId: true, campaignName: true, adName: true } });
  return new Map(rows.map((r) => [r.adId, r]));
}

/** The ad ids behind a campaign key (for the inbox filter). */
export async function adIdsForCampaign(key: string): Promise<string[]> {
  if (key.startsWith("ad:")) return [key.slice(3)];
  return (await prisma.metaAd.findMany({ where: { campaignId: key }, select: { adId: true } })).map((a) => a.adId);
}

export type CampaignOption = { key: string; name: string; ads: { adId: string; name: string }[] };

/** Campaigns that have brought at least one WhatsApp message, newest activity first. */
export async function campaignOptions(): Promise<CampaignOption[]> {
  const [meta, ads] = await Promise.all([
    adMetaMap(),
    prisma.$queryRaw<{ adId: string; headline: string | null; last: Date }[]>`
      SELECT "adId", MAX("adHeadline") AS headline, MAX("receivedAt") AS last
      FROM "CustomerContact" WHERE "adId" IS NOT NULL GROUP BY "adId" ORDER BY last DESC`,
  ]);
  const out = new Map<string, CampaignOption>();
  for (const a of ads) {
    const m = meta.get(a.adId);
    const key = campaignKey(a.adId, m);
    const c = out.get(key) ?? { key, name: campaignName(a.adId, a.headline, m), ads: [] };
    c.ads.push({ adId: a.adId, name: m?.adName ?? a.headline ?? a.adId });
    out.set(key, c);
  }
  return [...out.values()];
}

/* ---------- Report ---------- */

export type CampaignStats = {
  key: string;
  name: string;
  /** Distinct customers who messaged from it in the period. */
  leads: number;
  /** Of those, how many got an answer afterwards (app or phone). */
  replied: number;
  /** Average wait for that first answer, in shop-hour minutes. */
  avgReplyMinutes: number | null;
  /** Of the leads, how many were billed on or after their message. */
  came: number;
  sales: string;
  /** From Meta; null when spend couldn't be read. */
  spend: string | null;
  costPerLead: string | null;
  costPerCustomer: string | null;
  /** Sales ÷ spend (e.g. 3.2 means ₹3.2 back for every ₹1). */
  return: number | null;
};

export type CampaignDetail = CampaignStats & { problem: string | null; ads: (Omit<CampaignStats, "spend" | "costPerLead" | "costPerCustomer" | "return"> & { adId: string })[] };

export type CampaignReport = {
  campaigns: CampaignStats[];
  /** Key of the campaign with the best sales ÷ spend. */
  bestKey: string | null;
  /** Why spend or campaign names are missing, to show above the table. */
  problem: string | null;
  totals: { leads: number; came: number; sales: string; spend: string | null };
};

type Click = { customerId: string; adId: string; headline: string | null; at: Date };

type Tally = { name: string; leads: Set<string>; replied: Set<string>; waits: number[]; came: Set<string>; salesPaise: number };

const newTally = (name: string): Tally => ({ name, leads: new Set(), replied: new Set(), waits: [], came: new Set(), salesPaise: 0 });

/** Who messaged from which ad in the period, and what happened next. */
async function tallies(range: { from: Date; to: Date }, groupBy: (c: Click) => { key: string; name: string } | null) {
  const clicks = await prisma.customerContact.findMany({
    where: { adId: { not: null }, receivedAt: { gte: range.from, lte: range.to } },
    select: { customerId: true, adId: true, adHeadline: true, receivedAt: true },
    orderBy: { receivedAt: "asc" },
  });
  const byGroup = new Map<string, Tally>();
  if (!clicks.length) return byGroup;
  const customerIds = [...new Set(clicks.map((c) => c.customerId))];
  const [customers, replies, hours] = await Promise.all([
    prisma.customer.findMany({ where: { id: { in: customerIds } }, select: { id: true, phoneKey: true } }),
    prisma.chatMessage.findMany({
      where: { direction: "OUT", broadcastId: null, fromHistory: false, chat: { customerId: { in: customerIds } }, at: { gte: range.from } },
      select: { at: true, chat: { select: { customerId: true } } },
      orderBy: { at: "asc" },
    }),
    loadShopHours(range.to),
  ]);
  const keyOf = new Map(customers.map((c) => [c.id, c.phoneKey]));
  const bills = await prisma.bill.findMany({
    where: { status: "COMPLETED", customerPhoneKey: { in: [...keyOf.values()] }, createdAt: { gte: range.from, lte: range.to } },
    select: { customerPhoneKey: true, createdAt: true, total: true },
  });
  const repliesOf = new Map<string, Date[]>();
  for (const r of replies) repliesOf.set(r.chat.customerId, [...(repliesOf.get(r.chat.customerId) ?? []), r.at]);

  // Each customer counts once per group, from their first click in the period.
  const first = new Map<string, Click & { group: { key: string; name: string } }>();
  for (const c of clicks) {
    const click: Click = { customerId: c.customerId, adId: c.adId!, headline: c.adHeadline, at: c.receivedAt };
    const group = groupBy(click);
    if (!group) continue;
    const id = `${group.key}|${c.customerId}`;
    if (!first.has(id)) first.set(id, { ...click, group });
  }
  for (const f of first.values()) {
    const t = byGroup.get(f.group.key) ?? newTally(f.group.name);
    byGroup.set(f.group.key, t);
    t.leads.add(f.customerId);
    const answer = repliesOf.get(f.customerId)?.find((at) => at >= f.at);
    if (answer) {
      t.replied.add(f.customerId);
      t.waits.push(shopMinutesBetween(f.at, answer, hours));
    }
    const phone = keyOf.get(f.customerId);
    const after = bills.filter((b) => b.customerPhoneKey === phone && b.createdAt >= f.at);
    if (after.length) {
      t.came.add(f.customerId);
      t.salesPaise += after.reduce((s, b) => s + toPaise(b.total.toString()), 0);
    }
  }
  return byGroup;
}

const avg = (xs: number[]) => (xs.length ? Math.round(xs.reduce((a, b) => a + b, 0) / xs.length) : null);

function stats(key: string, t: Tally, spendPaise: number | null): CampaignStats {
  return {
    key,
    name: t.name,
    leads: t.leads.size,
    replied: t.replied.size,
    avgReplyMinutes: avg(t.waits),
    came: t.came.size,
    sales: fromPaise(t.salesPaise),
    spend: spendPaise === null ? null : fromPaise(spendPaise),
    costPerLead: spendPaise === null || !t.leads.size ? null : fromPaise(Math.round(spendPaise / t.leads.size)),
    costPerCustomer: spendPaise === null || !t.came.size ? null : fromPaise(Math.round(spendPaise / t.came.size)),
    return: spendPaise ? Math.round((t.salesPaise / spendPaise) * 10) / 10 : null,
  };
}

function assertReport(actor: SessionUser) {
  if (!can(actor.role, "report.view")) throw new AppError("Only the owner can see campaign results.", "FORBIDDEN");
}

export async function getCampaignReport(range: { from: Date; to: Date }, actor: SessionUser): Promise<CampaignReport> {
  assertReport(actor);
  let problem = await resolveAds();
  const meta = await adMetaMap();
  const groups = await tallies(range, (c) => ({ key: campaignKey(c.adId, meta.get(c.adId)), name: campaignName(c.adId, c.headline, meta.get(c.adId)) }));

  let spend: Map<string, { name: string; paise: number }> | null = null;
  if (adsConfig()) {
    try {
      spend = new Map((await fetchCampaignSpend(range.from, range.to)).map((s) => [s.campaignId, { name: s.campaignName, paise: Math.round(s.spend * 100) }]));
    } catch (err) {
      problem = problem ?? (err instanceof MetaAdsError ? err.message : "Could not read ad spend from Meta.");
    }
  }
  // Campaigns that spent money but brought nobody still belong in the list.
  for (const [key, s] of spend ?? []) if (s.paise > 0 && !groups.has(key)) groups.set(key, newTally(s.name));

  const campaigns = [...groups.entries()]
    .map(([key, t]) => stats(key, t, spend ? (key.startsWith("ad:") ? null : (spend.get(key)?.paise ?? 0)) : null))
    .sort((a, b) => b.leads - a.leads || Number(b.spend ?? 0) - Number(a.spend ?? 0));
  const ranked = campaigns.filter((c) => c.return !== null && Number(c.spend) > 0).sort((a, b) => b.return! - a.return!);
  const spendTotal = spend ? [...spend.values()].reduce((s, x) => s + x.paise, 0) : null;
  return {
    campaigns,
    bestKey: ranked[0]?.key ?? null,
    problem,
    totals: {
      leads: new Set([...groups.values()].flatMap((t) => [...t.leads])).size,
      came: new Set([...groups.values()].flatMap((t) => [...t.came])).size,
      sales: fromPaise(campaigns.reduce((s, c) => s + toPaise(c.sales), 0)),
      spend: spendTotal === null ? null : fromPaise(spendTotal),
    },
  };
}

/** One campaign with its ads broken out. */
export async function getCampaignDetail(key: string, range: { from: Date; to: Date }, actor: SessionUser): Promise<CampaignDetail | null> {
  const report = await getCampaignReport(range, actor);
  const meta = await adMetaMap();
  const adIds = new Set(await adIdsForCampaign(key));
  const base = report.campaigns.find((c) => c.key === key);
  if (!base && !adIds.size) return null;
  const perAd = await tallies(range, (c) => (adIds.has(c.adId) ? { key: c.adId, name: meta.get(c.adId)?.adName ?? c.headline ?? c.adId } : null));
  const options = await campaignOptions();
  const name = base?.name ?? options.find((o) => o.key === key)?.name ?? "Campaign";
  return {
    ...(base ?? stats(key, newTally(name), null)),
    problem: report.problem,
    ads: [...perAd.entries()].map(([adId, t]) => {
      const s = stats(adId, t, null);
      return { adId, key: s.key, name: s.name, leads: s.leads, replied: s.replied, avgReplyMinutes: s.avgReplyMinutes, came: s.came, sales: s.sales };
    }),
  };
}
