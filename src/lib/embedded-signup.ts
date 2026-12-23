/** Reads what Meta's "connect WhatsApp" popup posts to our page. Pure, so it is easy to test. */

export type SignupMessage =
  | { kind: "finished"; businessAccountId: string; phoneNumberId: string | null }
  /** Finished, but with a number that is not on the WhatsApp Business phone app. */
  | { kind: "wrong-number" }
  | { kind: "cancelled" }
  | { kind: "error"; message: string };

export function isMetaOrigin(origin: string): boolean {
  try {
    const url = new URL(origin);
    return url.protocol === "https:" && (url.hostname === "facebook.com" || url.hostname.endsWith(".facebook.com"));
  } catch {
    return false;
  }
}

const id = (v: unknown): string | null => (typeof v === "string" && v ? v : typeof v === "number" ? String(v) : null);

export function parseSignupMessage(raw: unknown): SignupMessage | null {
  let body: { type?: unknown; event?: unknown; data?: Record<string, unknown> | null } | null;
  try {
    body = typeof raw === "string" ? JSON.parse(raw) : (raw as typeof body);
  } catch {
    return null;
  }
  if (!body || typeof body !== "object" || body.type !== "WA_EMBEDDED_SIGNUP") return null;
  const data = body.data ?? {};
  switch (body.event) {
    case "FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING": {
      // Newer versions of the popup send a list instead of waba_id.
      const list = Array.isArray(data.messaging_account_ids) ? data.messaging_account_ids : [];
      const businessAccountId = id(data.waba_id) ?? id(list[0]);
      return businessAccountId ? { kind: "finished", businessAccountId, phoneNumberId: id(data.phone_number_id) } : { kind: "error", message: "Meta did not say which account was connected." };
    }
    case "CANCEL":
      return typeof data.error_message === "string" ? { kind: "error", message: data.error_message } : { kind: "cancelled" };
    case "ERROR":
      return { kind: "error", message: typeof data.error_message === "string" ? data.error_message : "Meta reported an error." };
    default:
      return typeof body.event === "string" && body.event.startsWith("FINISH") ? { kind: "wrong-number" } : null;
  }
}
