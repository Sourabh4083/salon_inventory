import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Incoming WhatsApp messages from Meta's WhatsApp Cloud API (receive-only, free). Meta POSTs
 * a JSON body to /api/whatsapp/webhook for every message the shop's number receives.
 * A message sent from a Click-to-WhatsApp ad carries a `referral` with the ad's id and headline:
 * that is how the app tells "came from an ad" from "messaged by themselves".
 * Pure functions only, so they are easy to test with sample payloads.
 */

export type IncomingMessage = {
  /** WhatsApp's message id ("wamid..."); the same message may be delivered twice. */
  id: string;
  /** Sender's number as WhatsApp gives it: country code, no +, e.g. "919876543210". */
  from: string;
  /** Their WhatsApp profile name, if shared. */
  name: string | null;
  at: Date;
  /** The text (or a short label for photos, voice notes, ...), cut to 500 characters. */
  text: string | null;
  fromAd: boolean;
  ad: { id: string | null; headline: string | null; url: string | null; ctwaClid: string | null } | null;
};

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : null);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);

const TEXT_MAX = 500;

/** Media is never downloaded; the timeline just says what kind of message it was. */
const MEDIA_LABEL: Record<string, string> = {
  image: "[Photo]",
  video: "[Video]",
  audio: "[Voice note]",
  document: "[Document]",
  sticker: "[Sticker]",
  location: "[Location]",
  contacts: "[Contact card]",
  reaction: "[Reaction]",
};

function messageText(m: Obj): string | null {
  const type = str(m.type) ?? "";
  const text =
    str(obj(m.text)?.body) ??
    str(obj(m.button)?.text) ??
    str(obj(obj(m.interactive)?.button_reply)?.title) ??
    str(obj(obj(m.interactive)?.list_reply)?.title) ??
    str(obj(m[type])?.caption);
  const label = MEDIA_LABEL[type];
  const out = text ? (label ? `${label} ${text}` : text) : (label ?? null);
  return out ? out.slice(0, TEXT_MAX) : null;
}

/**
 * Pulls customer messages out of a webhook body. Delivery/read receipts ("statuses") and anything
 * that isn't a message are ignored. `onlyPhoneNumberId` limits it to the shop's own number when set.
 */
export function parseWebhook(body: unknown, onlyPhoneNumberId?: string | null): IncomingMessage[] {
  const out: IncomingMessage[] = [];
  const root = obj(body);
  if (!root || root.object !== "whatsapp_business_account") return out;
  for (const entry of arr(root.entry)) {
    for (const change of arr(obj(entry)?.changes)) {
      const c = obj(change);
      const value = obj(c?.value);
      if (!value || c?.field !== "messages") continue;
      if (onlyPhoneNumberId && str(obj(value.metadata)?.phone_number_id) !== onlyPhoneNumberId) continue;
      const names = new Map<string, string>();
      for (const contact of arr(value.contacts)) {
        const waId = str(obj(contact)?.wa_id);
        const name = str(obj(obj(contact)?.profile)?.name);
        if (waId && name) names.set(waId, name);
      }
      for (const message of arr(value.messages)) {
        const m = obj(message);
        const id = str(m?.id);
        const from = str(m?.from)?.replace(/\D/g, "");
        if (!m || !id || !from || from.length < 10) continue;
        const seconds = Number(m.timestamp);
        const referral = obj(m.referral);
        out.push({
          id,
          from,
          name: names.get(from) ?? null,
          at: Number.isFinite(seconds) && seconds > 0 ? new Date(seconds * 1000) : new Date(),
          text: messageText(m),
          // "post" = tapped from an ordinary (not paid) post; only "ad" counts as an ad.
          fromAd: str(referral?.source_type) === "ad",
          ad: referral
            ? { id: str(referral.source_id), headline: str(referral.headline)?.slice(0, 200) ?? null, url: str(referral.source_url), ctwaClid: str(referral.ctwa_clid) }
            : null,
        });
      }
    }
  }
  return out.sort((a, b) => a.at.getTime() - b.at.getTime());
}

/**
 * Meta signs every POST with the app secret (header "X-Hub-Signature-256: sha256=<hex>").
 * Anything not signed with our secret is rejected, so nobody else can add fake customers.
 */
export function verifySignature(rawBody: string, header: string | null, appSecret: string): boolean {
  if (!header?.startsWith("sha256=")) return false;
  const given = Buffer.from(header.slice(7), "hex");
  const expected = createHmac("sha256", appSecret).update(rawBody, "utf8").digest();
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/** For tests and local trials: the header Meta would send for this body. */
export function signBody(rawBody: string, appSecret: string): string {
  return `sha256=${createHmac("sha256", appSecret).update(rawBody, "utf8").digest("hex")}`;
}

export type WhatsappConfig = { verifyToken: string; appSecret: string; phoneNumberId: string | null };

/** Null (feature off, route answers 404) until both secrets are set on the server. */
export function whatsappConfig(env: Record<string, string | undefined> = process.env): WhatsappConfig | null {
  const verifyToken = env.WHATSAPP_VERIFY_TOKEN?.trim();
  const appSecret = env.WHATSAPP_APP_SECRET?.trim();
  if (!verifyToken || !appSecret) return null;
  return { verifyToken, appSecret, phoneNumberId: env.WHATSAPP_PHONE_NUMBER_ID?.trim() || null };
}
