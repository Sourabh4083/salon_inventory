import { AppError } from "@/lib/errors";

/**
 * Talks to Meta's WhatsApp Cloud API to send the shop's replies. Uses the permanent system-user
 * token (WHATSAPP_ACCESS_TOKEN) and the shop number's ids from the environment.
 * Every reply Meta accepts may be charged by Meta (after its free allowance).
 */

const GRAPH = "https://graph.facebook.com/v23.0";

export type SendConfig = { token: string; phoneNumberId: string; businessAccountId: string | null };

/** Null until the token and phone number id are set; the inbox then reads but cannot send. */
export function sendConfig(env: Record<string, string | undefined> = process.env): SendConfig | null {
  const token = env.WHATSAPP_ACCESS_TOKEN?.trim();
  const phoneNumberId = env.WHATSAPP_PHONE_NUMBER_ID?.trim();
  if (!token || !phoneNumberId) return null;
  return { token, phoneNumberId, businessAccountId: env.WHATSAPP_BUSINESS_ACCOUNT_ID?.trim() || null };
}

function requireConfig(): SendConfig {
  const c = sendConfig();
  if (!c) throw new AppError("WhatsApp sending is not set up yet (access token and phone number id).", "VALIDATION");
  return c;
}

/** Meta's error text, made readable for staff. */
function metaError(body: unknown, status: number): string {
  const e = (body as { error?: { message?: string; error_data?: { details?: string }; code?: number } })?.error;
  const detail = e?.error_data?.details ?? e?.message;
  if (e?.code === 131047 || /24 hours|re-engagement/i.test(detail ?? "")) return "More than 24 hours since the customer's last message: send a template instead.";
  if (e?.code === 131030) return "This number is not on the test number's allowed list in Meta.";
  return detail ? `WhatsApp refused it: ${detail}` : `WhatsApp refused it (error ${status}).`;
}

async function graph<T>(path: string, init: RequestInit & { json?: unknown } = {}): Promise<T> {
  const c = requireConfig();
  const { json, ...rest } = init;
  let res: Response;
  try {
    res = await fetch(`${GRAPH}/${path}`, {
      ...rest,
      headers: { Authorization: `Bearer ${c.token}`, ...(json !== undefined ? { "Content-Type": "application/json" } : {}), ...rest.headers },
      body: json !== undefined ? JSON.stringify(json) : rest.body,
      cache: "no-store",
    });
  } catch {
    throw new AppError("Could not reach WhatsApp. Check the internet connection and try again.", "VALIDATION");
  }
  const body = await res.json().catch(() => null);
  if (!res.ok) throw new AppError(metaError(body, res.status), "VALIDATION");
  return body as T;
}

type Sent = { messages?: { id: string }[] };

async function sendMessage(to: string, message: Record<string, unknown>): Promise<string> {
  const c = requireConfig();
  const r = await graph<Sent>(`${c.phoneNumberId}/messages`, { method: "POST", json: { messaging_product: "whatsapp", recipient_type: "individual", to, ...message } });
  const id = r.messages?.[0]?.id;
  if (!id) throw new AppError("WhatsApp did not confirm the message.", "VALIDATION");
  return id;
}

export function sendText(to: string, text: string): Promise<string> {
  return sendMessage(to, { type: "text", text: { body: text, preview_url: true } });
}

/** Uploads a photo to Meta; returns the media id to send it with. */
export async function uploadMedia(file: Blob, fileName: string): Promise<string> {
  const c = requireConfig();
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
};

type RawComponent = { type: string; format?: string; text?: string; buttons?: { type: string; url?: string }[] };
type RawTemplate = { name: string; language: string; status: string; category: string; parameter_format?: string; components?: RawComponent[] };

const placeholders = (text: string) => [...new Set([...text.matchAll(/\{\{\s*([\w.]+)\s*\}\}/g)].map((m) => m[1]))];

/** Turns Meta's template into what the reply box needs; null for kinds the app can't fill in (photo headers, link buttons with blanks). */
export function toTemplateInfo(t: RawTemplate): TemplateInfo | null {
  if (t.status !== "APPROVED") return null;
  const parts = t.components ?? [];
  const header = parts.find((p) => p.type === "HEADER");
  if (header && header.format && header.format !== "TEXT") return null;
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
  };
}

export async function listTemplates(): Promise<TemplateInfo[]> {
  const c = requireConfig();
  if (!c.businessAccountId) throw new AppError("WHATSAPP_BUSINESS_ACCOUNT_ID is not set, so templates can't be loaded.", "VALIDATION");
  const r = await graph<{ data: RawTemplate[] }>(`${c.businessAccountId}/message_templates?fields=name,language,status,category,parameter_format,components&limit=200`);
  return r.data.map(toTemplateInfo).filter((t): t is TemplateInfo => t !== null).sort((a, b) => a.name.localeCompare(b.name));
}

/** The template's text with the blanks filled in, as stored in the chat. */
export function fillTemplate(t: TemplateInfo, values: string[]): string {
  return t.text.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (whole, key: string) => {
    const i = t.params.indexOf(key);
    return i >= 0 && values[i] ? values[i] : whole;
  });
}

export function sendTemplate(to: string, t: TemplateInfo, values: string[]): Promise<string> {
  const parameters = t.params.map((p, i) => ({ type: "text", text: values[i] ?? "", ...(t.named ? { parameter_name: p } : {}) }));
  return sendMessage(to, {
    type: "template",
    template: { name: t.name, language: { code: t.language }, ...(parameters.length ? { components: [{ type: "body", parameters }] } : {}) },
  });
}

/* ---------- Media ---------- */

/** Downloads a photo / voice note Meta holds (it keeps them about 30 days). */
export async function downloadMedia(mediaId: string): Promise<{ bytes: ArrayBuffer; mime: string }> {
  const c = requireConfig();
  const info = await graph<{ url: string; mime_type: string }>(encodeURIComponent(mediaId));
  const res = await fetch(info.url, { headers: { Authorization: `Bearer ${c.token}` }, cache: "no-store" });
  if (!res.ok) throw new AppError("WhatsApp no longer has this file.", "NOT_FOUND");
  return { bytes: await res.arrayBuffer(), mime: info.mime_type || res.headers.get("content-type") || "application/octet-stream" };
}
