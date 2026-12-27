import { AppError } from "@/lib/errors";
import { loadSendConfig, type SendConfig } from "@/lib/whatsapp-config";

/**
 * Talks to Meta's WhatsApp Cloud API to send the shop's replies. Uses the number the
 * owner connected in Settings, else the WHATSAPP_* environment values (see lib/whatsapp-config).
 * Every reply Meta accepts may be charged by Meta (after its free allowance).
 */

const GRAPH = "https://graph.facebook.com/v23.0";

/** Meta said no (or never answered): `metaCode` is its error number. */
export class MetaError extends AppError {
  constructor(
    message: string,
    public readonly metaCode: number | null,
    /** False when Meta's answer was lost: a message may still have gone out. */
    public readonly certain: boolean,
  ) {
    super(message, "VALIDATION");
    this.name = "MetaError";
  }
}

/** A message we never want to wait on for longer than this. */
const SEND_TIMEOUT_MS = 20_000;

async function requireConfig(): Promise<SendConfig> {
  const c = await loadSendConfig();
  if (!c) throw new AppError("WhatsApp is not connected. The owner can connect it in Settings.", "VALIDATION");
  return c;
}

/** Meta's error text, made readable for staff. */
function metaError(body: unknown, status: number): string {
  const e = (body as { error?: { message?: string; error_data?: { details?: string }; code?: number } })?.error;
  const detail = e?.error_data?.details ?? e?.message;
  if (e?.code === 131047 || /24 hours|re-engagement/i.test(detail ?? "")) return "More than 24 hours since the customer's last message: send a template instead.";
  if (e?.code === 190) return "The WhatsApp connection has expired. The owner can connect it again in Settings.";
  if (e?.code === 131030) return "This number is not on the test number's allowed list in Meta.";
  if (e?.code === 131042) return "Meta could not charge for the message. Check the payment method in Meta's WhatsApp Manager.";
  return detail ? `WhatsApp refused it: ${detail}` : `WhatsApp refused it (error ${status}).`;
}

type GraphInit = RequestInit & { json?: unknown };

/** One call to Meta with the given token (none for the code exchange, which carries the app secret). */
export async function graphWith<T>(token: string | null, path: string, init: GraphInit = {}): Promise<T> {
  const { json, ...rest } = init;
  let res: Response;
  try {
    res = await fetch(`${GRAPH}/${path}`, {
      ...rest,
      headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(json !== undefined ? { "Content-Type": "application/json" } : {}), ...rest.headers },
      body: json !== undefined ? JSON.stringify(json) : rest.body,
      cache: "no-store",
    });
  } catch {
    throw new MetaError("Could not reach WhatsApp. Check the internet connection and try again.", null, false);
  }
  const body = await res.json().catch(() => null);
  if (!res.ok) {
    const code = (body as { error?: { code?: unknown } } | null)?.error?.code;
    const metaCode = typeof code === "number" ? code : null;
    throw new MetaError(metaError(body, res.status), metaCode, metaCode !== null || res.status < 500);
  }
  return body as T;
}

async function graph<T>(path: string, init: GraphInit = {}): Promise<T> {
  return graphWith<T>((await requireConfig()).token, path, init);
}

type Sent = { messages?: { id: string }[] };

async function sendMessage(to: string, message: Record<string, unknown>): Promise<string> {
  const c = await requireConfig();
  const r = await graph<Sent>(`${c.phoneNumberId}/messages`, { method: "POST", signal: AbortSignal.timeout(SEND_TIMEOUT_MS), json: { messaging_product: "whatsapp", recipient_type: "individual", to, ...message } });
  const id = r.messages?.[0]?.id;
  if (!id) throw new MetaError("WhatsApp did not confirm the message.", null, false);
  return id;
}

export function sendText(to: string, text: string): Promise<string> {
  return sendMessage(to, { type: "text", text: { body: text, preview_url: true } });
}

/** Uploads a photo to Meta; returns the media id to send it with. */
export async function uploadMedia(file: Blob, fileName: string): Promise<string> {
  const c = await requireConfig();
  const form = new FormData();
  form.append("messaging_product", "whatsapp");
  form.append("type", file.type);
  form.append("file", file, fileName);
  return (await graph<{ id: string }>(`${c.phoneNumberId}/media`, { method: "POST", body: form })).id;
}

export function sendImage(to: string, mediaId: string, caption: string | null): Promise<string> {
  return sendMessage(to, { type: "image", image: { id: mediaId, ...(caption ? { caption } : {}) } });
}

/* ---------- Templates ---------- */

export type TemplateInfo = {
  name: string;
  language: string;
  category: string;
  /** What the customer will read, with {{1}} / {{name}} where the blanks go. */
  text: string;
  /** The blanks to fill, in order. */
  params: string[];
  named: boolean;
  /** Starts with a photo, which has to be sent along every time. */
  headerImage: boolean;
  /** Has the "Stop offers" button: only these may go out in bulk. */
  stopButton: boolean;
};

/** The button that ends offers for a customer. The webhook recognises this text. */
export const STOP_BUTTON = "Stop offers";

type RawComponent = { type: string; format?: string; text?: string; buttons?: { type: string; text?: string; url?: string }[] };
type RawTemplate = { name: string; language: string; status: string; category: string; parameter_format?: string; rejected_reason?: string; components?: RawComponent[] };

const placeholders = (text: string) => [...new Set([...text.matchAll(/\{\{\s*([\w.]+)\s*\}\}/g)].map((m) => m[1]))];

/** Turns Meta's template into what the reply box needs; null for kinds the app can't fill in (video or file headers, link buttons with blanks). */
export function toTemplateInfo(t: RawTemplate): TemplateInfo | null {
  if (t.status !== "APPROVED") return null;
  const parts = t.components ?? [];
  const header = parts.find((p) => p.type === "HEADER");
  const headerImage = header?.format === "IMAGE";
  if (header && header.format && header.format !== "TEXT" && !headerImage) return null;
  if (header?.text && placeholders(header.text).length) return null;
  if (parts.some((p) => p.type === "BUTTONS" && p.buttons?.some((b) => b.url && placeholders(b.url).length))) return null;
  const body = parts.find((p) => p.type === "BODY")?.text ?? "";
  const footer = parts.find((p) => p.type === "FOOTER")?.text;
  const params = placeholders(body);
  return {
    name: t.name,
    language: t.language,
    category: t.category,
    text: [header?.text, body, footer].filter(Boolean).join("\n\n"),
    params,
    named: t.parameter_format === "NAMED" || params.some((p) => !/^\d+$/.test(p)),
    headerImage,
    stopButton: parts.some((p) => p.type === "BUTTONS" && p.buttons?.some((b) => b.type === "QUICK_REPLY" && b.text === STOP_BUTTON)),
  };
}

async function requireAccount(): Promise<{ token: string; account: string }> {
  const c = await requireConfig();
  if (!c.businessAccountId) throw new AppError("The WhatsApp business account is not set, so templates can't be loaded.", "VALIDATION");
  return { token: c.token, account: c.businessAccountId };
}

async function rawTemplates(): Promise<RawTemplate[]> {
  const { token, account } = await requireAccount();
  return (await graphWith<{ data: RawTemplate[] }>(token, `${account}/message_templates?fields=name,language,status,category,parameter_format,rejected_reason,components&limit=200`)).data;
}

export async function listTemplates(): Promise<TemplateInfo[]> {
  return (await rawTemplates()).map(toTemplateInfo).filter((t): t is TemplateInfo => t !== null).sort((a, b) => a.name.localeCompare(b.name));
}

/** Every template in the account, approved or not, with where Meta's review stands. */
export type TemplateState = { name: string; language: string; status: string; category: string; rejectedReason: string | null; text: string; info: TemplateInfo | null };

export async function templateStates(): Promise<TemplateState[]> {
  return (await rawTemplates()).map((t) => ({
    name: t.name,
    language: t.language,
    status: t.status,
    category: t.category,
    rejectedReason: t.rejected_reason && t.rejected_reason !== "NONE" ? t.rejected_reason : null,
    text: t.components?.find((p) => p.type === "BODY")?.text ?? "",
    info: toTemplateInfo(t),
  }));
}

/**
 * Uploads the photo Meta's reviewers see with a new template (Meta's Resumable Upload) and returns
 * its handle. Customers get the photo sent with each message instead.
 */
export async function uploadTemplateSample(appId: string, bytes: Uint8Array, fileName: string, mime: string): Promise<string> {
  const { token } = await requireAccount();
  const query = new URLSearchParams({ file_name: fileName, file_length: String(bytes.byteLength), file_type: mime });
  const session = await graphWith<{ id: string }>(token, `${appId}/uploads?${query}`, { method: "POST" });
  const done = await graphWith<{ h?: string }>(null, session.id, { method: "POST", headers: { Authorization: `OAuth ${token}`, file_offset: "0" }, body: new Blob([bytes as BlobPart], { type: mime }) });
  if (!done.h) throw new AppError("Meta did not accept the photo for this template.", "VALIDATION");
  return done.h;
}

export type NewTemplate = { name: string; language: string; category: "MARKETING" | "UTILITY"; body: string; examples: string[]; photoHandle: string | null; stopButton: boolean };

/** Sends a new template to Meta for review. */
export async function createTemplate(t: NewTemplate): Promise<void> {
  const { token, account } = await requireAccount();
  const components = [
    ...(t.photoHandle ? [{ type: "HEADER", format: "IMAGE", example: { header_handle: [t.photoHandle] } }] : []),
    { type: "BODY", text: t.body, ...(t.examples.length ? { example: { body_text: [t.examples] } } : {}) },
    ...(t.stopButton ? [{ type: "BUTTONS", buttons: [{ type: "QUICK_REPLY", text: STOP_BUTTON }] }] : []),
  ];
  await graphWith(token, `${account}/message_templates`, { method: "POST", json: { name: t.name, language: t.language, category: t.category, components } });
}

export async function deleteTemplate(name: string): Promise<void> {
  const { token, account } = await requireAccount();
  await graphWith(token, `${account}/message_templates?${new URLSearchParams({ name })}`, { method: "DELETE" });
}

/** How many different people Meta lets the shop message first in 24 hours; null = no limit or not known. */
export async function dailyLimit(): Promise<number | null> {
  const c = await requireConfig();
  const r = await graph<{ whatsapp_business_manager_messaging_limit?: string }>(`${c.phoneNumberId}?fields=whatsapp_business_manager_messaging_limit`);
  const m = /^TIER_(\d+)(K)?$/.exec(r.whatsapp_business_manager_messaging_limit ?? "");
  return m ? Number(m[1]) * (m[2] ? 1000 : 1) : null;
}

/** The template's text with the blanks filled in, as stored in the chat. */
export function fillTemplate(t: TemplateInfo, values: string[]): string {
  return t.text.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (whole, key: string) => {
    const i = t.params.indexOf(key);
    return i >= 0 && values[i] ? values[i] : whole;
  });
}

export function sendTemplate(to: string, t: Pick<TemplateInfo, "name" | "language" | "params" | "named">, values: string[], photoId?: string | null): Promise<string> {
  const parameters = t.params.map((p, i) => ({ type: "text", text: values[i] ?? "", ...(t.named ? { parameter_name: p } : {}) }));
  const components = [
    ...(photoId ? [{ type: "header", parameters: [{ type: "image", image: { id: photoId } }] }] : []),
    ...(parameters.length ? [{ type: "body", parameters }] : []),
  ];
  return sendMessage(to, { type: "template", template: { name: t.name, language: { code: t.language }, ...(components.length ? { components } : {}) } });
}

/* ---------- Media ---------- */

/** Downloads a photo / voice note Meta holds (it keeps them about 30 days). */
export async function downloadMedia(mediaId: string): Promise<{ bytes: ArrayBuffer; mime: string }> {
  const c = await requireConfig();
  const info = await graph<{ url: string; mime_type: string }>(encodeURIComponent(mediaId));
  const res = await fetch(info.url, { headers: { Authorization: `Bearer ${c.token}` }, cache: "no-store" });
  if (!res.ok) throw new AppError("WhatsApp no longer has this file.", "NOT_FOUND");
  return { bytes: await res.arrayBuffer(), mime: info.mime_type || res.headers.get("content-type") || "application/octet-stream" };
}
