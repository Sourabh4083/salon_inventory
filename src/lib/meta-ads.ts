import { toDateParamInZone } from "@/lib/timezone";

/**
 * Reads the shop's Meta ads (Marketing API, read-only, free): which campaign an ad belongs to and
 * what each campaign spent. Uses the same system-user token as WhatsApp; it needs the `ads_read`
 * permission and access to the ad account (META_AD_ACCOUNT_ID).
 */

const GRAPH = "https://graph.facebook.com/v23.0";

export type AdsConfig = { token: string; adAccountId: string | null };

export function adsConfig(env: Record<string, string | undefined> = process.env): AdsConfig | null {
  const token = env.WHATSAPP_ACCESS_TOKEN?.trim();
  if (!token) return null;
  const raw = env.META_AD_ACCOUNT_ID?.trim().replace(/^act_/, "");
  return { token, adAccountId: raw ? `act_${raw}` : null };
}

export class MetaAdsError extends Error {}

async function get<T>(c: AdsConfig, path: string): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${GRAPH}/${path}`, { headers: { Authorization: `Bearer ${c.token}` }, cache: "no-store", signal: AbortSignal.timeout(15_000) });
  } catch {
    throw new MetaAdsError("Could not reach Meta.");
  }
  const body = await res.json().catch(() => null);
  if (!res.ok) {
    const e = (body as { error?: { message?: string; code?: number } })?.error;
    if (e?.code === 200 || e?.code === 10 || /permission/i.test(e?.message ?? "")) throw new MetaAdsError("The token can't read ads yet: add the ads_read permission and the ad account to the system user.");
    throw new MetaAdsError(e?.message ? `Meta: ${e.message}` : `Meta answered ${res.status}.`);
  }
  return body as T;
}

export type AdInfo = { adId: string; adName: string | null; adsetName: string | null; campaignId: string | null; campaignName: string | null };

type RawAd = { id: string; name?: string; adset?: { name?: string }; campaign?: { id?: string; name?: string } };

/** Campaign details for up to 50 ads per call. Ads Meta can't find come back with null campaign. */
export async function fetchAdInfo(adIds: string[], c = adsConfig()): Promise<AdInfo[]> {
  if (!c) throw new MetaAdsError("WHATSAPP_ACCESS_TOKEN is not set.");
  const out: AdInfo[] = [];
  for (let i = 0; i < adIds.length; i += 50) {
    const chunk = adIds.slice(i, i + 50);
    let found: Record<string, RawAd> = {};
    try {
      found = await get<Record<string, RawAd>>(c, `?ids=${chunk.map(encodeURIComponent).join(",")}&fields=name,adset{name},campaign{id,name}`);
    } catch (err) {
      // No permission / offline: nothing else will work either.
      if (!(err instanceof MetaAdsError) || /ads_read|reach Meta/.test(err.message)) throw err;
      // One deleted ad makes the whole batch fail: ask one by one so the rest still resolve.
      if (chunk.length > 1) {
        for (const id of chunk) out.push(...(await fetchAdInfo([id], c)));
        continue;
      }
      // This single ad is gone or hidden: it shows as "Unknown campaign".
    }
    for (const id of chunk) {
      const a = found[id];
      out.push({ adId: id, adName: a?.name ?? null, adsetName: a?.adset?.name ?? null, campaignId: a?.campaign?.id ?? null, campaignName: a?.campaign?.name ?? null });
    }
  }
  return out;
}

export type CampaignSpend = { campaignId: string; campaignName: string; spend: number };

type Insights = { data: { campaign_id: string; campaign_name: string; spend: string }[]; paging?: { next?: string } };

const spendCache = new Map<string, { at: number; rows: CampaignSpend[] }>();
const SPEND_CACHE_MS = 60 * 60 * 1000;

/** What each campaign spent between two days (shop dates), from Meta's insights. Cached for an hour. */
export async function fetchCampaignSpend(from: Date, to: Date, c = adsConfig()): Promise<CampaignSpend[]> {
  if (!c) throw new MetaAdsError("WHATSAPP_ACCESS_TOKEN is not set.");
  if (!c.adAccountId) throw new MetaAdsError("META_AD_ACCOUNT_ID is not set, so ad spend can't be read.");
  const range = { since: toDateParamInZone(from), until: toDateParamInZone(to) };
  const key = `${c.adAccountId}:${range.since}:${range.until}`;
  const hit = spendCache.get(key);
  if (hit && Date.now() - hit.at < SPEND_CACHE_MS) return hit.rows;
  const rows: CampaignSpend[] = [];
  let path: string | null = `${c.adAccountId}/insights?level=campaign&fields=campaign_id,campaign_name,spend&limit=500&time_range=${encodeURIComponent(JSON.stringify(range))}`;
  for (let page = 0; path && page < 20; page++) {
    const r: Insights = await get<Insights>(c, path);
    for (const d of r.data) rows.push({ campaignId: d.campaign_id, campaignName: d.campaign_name, spend: Number(d.spend) || 0 });
    path = r.paging?.next ? r.paging.next.replace(`${GRAPH}/`, "") : null;
  }
  spendCache.set(key, { at: Date.now(), rows });
  return rows;
}

/** Tests only. */
export function clearSpendCache() {
  spendCache.clear();
}
