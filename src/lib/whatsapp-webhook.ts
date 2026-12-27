import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * What Meta's WhatsApp Cloud API webhook sends to /api/whatsapp/webhook: messages the shop's
 * number receives, receipts for our replies, replies typed on the shop's phone and older chats.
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
  /** text, image, audio, video, document, sticker, location, ... */
  type: string;
  /** Meta's id for a photo / voice note / file, and its file type. */
  media: { id: string; mime: string | null } | null;
  fromAd: boolean;
  ad: { id: string | null; headline: string | null; url: string | null; ctwaClid: string | null } | null;
};

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : null);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);

const TEXT_MAX = 500;

/** The timeline's word for a message without text. */
const MEDIA_LABEL: Record<string, string> = {
  image: "[Photo]",
  video: "[Video]",
  audio: "[Voice note]",
  document: "[Document]",
  sticker: "[Sticker]",
  location: "[Location]",
  contacts: "[Contact card]",
  reaction: "[Reaction]",
  // Old chats: the photo itself follows separately (recent ones only).
  media_placeholder: "[Photo or file]",
};

const MEDIA_TYPES = new Set(["image", "video", "audio", "document", "sticker"]);

function messageMedia(m: Obj): { id: string; mime: string | null } | null {
  const type = str(m.type) ?? "";
  if (!MEDIA_TYPES.has(type)) return null;
  const media = obj(m[type]);
  const id = str(media?.id);
  return id ? { id, mime: str(media?.mime_type) } : null;
}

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
          type: str(m.type) ?? "text",
          media: messageMedia(m),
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

/** "Stop offers" (the button under a bulk message), or STOP / UNSUBSCRIBE typed on its own. */
export function wantsNoOffers(m: Pick<IncomingMessage, "type" | "text">): boolean {
  return (m.type === "text" || m.type === "button" || m.type === "interactive") && /^(stop|unsubscribe|stop offers)[\s.!]*$/i.test(m.text ?? "");
}

/** A delivery receipt for a message we sent: sent → delivered → read, or failed. */
export type StatusUpdate = { waMessageId: string; status: "SENT" | "DELIVERED" | "READ" | "FAILED"; at: Date; error: string | null; /** Meta's error number. */ code: number | null };

/**
 * A message the shop sent that this app did not send: typed in the WhatsApp Business app on the
 * phone (a Coexistence "echo"), or an older message from the one-time history import.
 */
export type OtherMessage = {
  id: string;
  /** The customer's number. */
  customer: string;
  direction: "IN" | "OUT";
  at: Date;
  text: string | null;
  type: string;
  media: { id: string; mime: string | null } | null;
  /** For history: how far our old message got (READ, DELIVERED, ...). */
  status: string | null;
};

export type WebhookEvents = { messages: IncomingMessage[]; statuses: StatusUpdate[]; echoes: OtherMessage[]; history: OtherMessage[] };

const STATUS: Record<string, StatusUpdate["status"]> = { sent: "SENT", delivered: "DELIVERED", read: "READ", failed: "FAILED" };

function when(v: unknown): Date {
  const seconds = Number(v);
  return Number.isFinite(seconds) && seconds > 0 ? new Date(seconds * 1000) : new Date();
}

function otherMessage(m: Obj, customer: string, direction: "IN" | "OUT", status: string | null): OtherMessage | null {
  const id = str(m.id);
  if (!id || customer.length < 10) return null;
  return { id, customer, direction, at: when(m.timestamp), text: messageText(m), type: str(m.type) ?? "text", media: messageMedia(m), status };
}

/**
 * Everything the inbox needs from one webhook body: customer messages, receipts for our
 * messages, replies typed on the shop's phone, and the one-time import of older chats.
 */
export function parseWebhookEvents(body: unknown, onlyPhoneNumberId?: string | null): WebhookEvents {
  const events: WebhookEvents = { messages: parseWebhook(body, onlyPhoneNumberId), statuses: [], echoes: [], history: [] };
  const root = obj(body);
  if (!root || root.object !== "whatsapp_business_account") return events;
  for (const entry of arr(root.entry)) {
    for (const change of arr(obj(entry)?.changes)) {
      const c = obj(change);
      const value = obj(c?.value);
      if (!value) continue;
      const metadata = obj(value.metadata);
      if (onlyPhoneNumberId && str(metadata?.phone_number_id) !== onlyPhoneNumberId) continue;
      const field = str(c?.field);
      if (field === "messages") {
        for (const status of arr(value.statuses)) {
          const s = obj(status);
          const id = str(s?.id);
          const st = STATUS[str(s?.status) ?? ""];
          if (!s || !id || !st) continue;
          const err = obj(arr(s.errors)[0]);
          const error = err ? (str(obj(err.error_data)?.details) ?? str(err.message) ?? str(err.title) ?? `Error ${String(err.code ?? "")}`.trim()) : null;
          events.statuses.push({ waMessageId: id, status: st, at: when(s.timestamp), error, code: typeof err?.code === "number" ? err.code : null });
        }
      } else if (field === "smb_message_echoes") {
        for (const echo of arr(value.message_echoes)) {
          const m = obj(echo);
          const to = str(m?.to)?.replace(/\D/g, "") ?? "";
          const msg = m ? otherMessage(m, to, "OUT", null) : null;
          if (msg) events.echoes.push(msg);
        }
      } else if (field === "history") {
        const business = str(metadata?.display_phone_number)?.replace(/\D/g, "") ?? "";
        for (const chunk of arr(value.history)) {
          for (const thread of arr(obj(chunk)?.threads)) {
            const t = obj(thread);
            const customer = (str(t?.id) ?? str(obj(t?.context)?.wa_id))?.replace(/\D/g, "") ?? "";
            for (const message of arr(t?.messages)) {
              const m = obj(message);
              if (!m) continue;
              const from = str(m.from)?.replace(/\D/g, "") ?? "";
              const direction = from && from !== customer && (!business || from === business) ? "OUT" : "IN";
              const msg = otherMessage(m, customer, direction, str(obj(m.history_context)?.status)?.toUpperCase() ?? null);
              if (msg) events.history.push(msg);
            }
          }
        }
      }
    }
  }
  const byTime = (a: { at: Date }, b: { at: Date }) => a.at.getTime() - b.at.getTime();
  events.statuses.sort(byTime);
  events.echoes.sort(byTime);
  events.history.sort(byTime);
  return events;
}

/** News about the connection itself: the phone's contacts, how far old chats got, disconnects. */
export type AccountEvents = {
  /** From the shop phone's contact list; name null = removed there. */
  contacts: { phone: string; name: string | null }[];
  /** 0-100, or null when this delivery says nothing about it. */
  historyProgress: number | null;
  /** The owner chose not to share old chats. */
  historyDeclined: boolean;
  /** Photos and files of old chats, sent after the messages they belong to (same message id). */
  historyMedia: { id: string; type: string; text: string | null; media: { id: string; mime: string | null } }[];
  account: { businessAccountId: string; connected: boolean; reason: string | null; at: Date }[];
};

const HISTORY_DECLINED = 2593109;

export function parseAccountEvents(body: unknown, onlyPhoneNumberId?: string | null): AccountEvents {
  const events: AccountEvents = { contacts: [], historyProgress: null, historyDeclined: false, historyMedia: [], account: [] };
  const root = obj(body);
  if (!root) return events;
  // Meta's example of "old chats not shared" comes without the usual entry/changes wrapper.
  const entries = root.object === "whatsapp_business_account" ? arr(root.entry) : root.history ? [{ changes: [{ field: "history", value: root }] }] : [];
  for (const item of entries) {
    const entry = obj(item);
    for (const change of arr(entry?.changes)) {
      const c = obj(change);
      const value = obj(c?.value);
      if (!value) continue;
      const field = str(c?.field);
      if (field === "account_update") {
        const event = str(value.event);
        const at = when(entry?.time);
        // For a removed partner the entry is our own business; the shop's account is inside.
        if (event === "PARTNER_REMOVED") {
          const id = str(obj(value.waba_info)?.waba_id);
          if (id) events.account.push({ businessAccountId: id, connected: false, reason: str(obj(value.disconnection_info)?.reason), at });
        } else if (event === "ACCOUNT_OFFBOARDED" || event === "ACCOUNT_RECONNECTED") {
          const id = str(entry?.id);
          if (id) events.account.push({ businessAccountId: id, connected: event === "ACCOUNT_RECONNECTED", reason: null, at });
        }
        continue;
      }
      if (onlyPhoneNumberId && str(obj(value.metadata)?.phone_number_id) !== onlyPhoneNumberId) continue;
      if (field === "smb_app_state_sync") {
        for (const s of arr(value.state_sync)) {
          const contact = obj(obj(s)?.contact);
          const phone = str(contact?.phone_number);
          if (phone) events.contacts.push({ phone, name: obj(s)?.action === "remove" ? null : (str(contact?.full_name) ?? str(contact?.first_name)) });
        }
      } else if (field === "history") {
        for (const chunk of arr(value.history)) {
          const progress = Number(obj(obj(chunk)?.metadata)?.progress);
          if (Number.isFinite(progress)) events.historyProgress = Math.max(events.historyProgress ?? 0, Math.min(100, Math.round(progress)));
          if (arr(obj(chunk)?.errors).some((e) => obj(e)?.code === HISTORY_DECLINED)) events.historyDeclined = true;
        }
        for (const message of arr(value.messages)) {
          const m = obj(message);
          const id = str(m?.id);
          const media = m ? messageMedia(m) : null;
          if (m && id && media) events.historyMedia.push({ id, type: str(m.type)!, text: messageText(m), media });
        }
      }
    }
  }
  return events;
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

export type WhatsappConfig = { verifyToken: string; appSecret: string };

/** Null (feature off, route answers 404) until both secrets are set on the server. */
export function whatsappConfig(env: Record<string, string | undefined> = process.env): WhatsappConfig | null {
  const verifyToken = env.WHATSAPP_VERIFY_TOKEN?.trim();
  const appSecret = env.WHATSAPP_APP_SECRET?.trim();
  if (!verifyToken || !appSecret) return null;
  return { verifyToken, appSecret };
}
