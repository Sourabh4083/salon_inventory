import { NextResponse, type NextRequest } from "next/server";
import { parseAccountEvents, parseWebhookEvents, verifySignature, whatsappConfig } from "@/lib/whatsapp-webhook";
import { loadPhoneNumberId } from "@/lib/whatsapp-config";
import { saveAccountEvents } from "@/lib/services/whatsapp-connection";
import { saveWebhookEvents } from "@/lib/services/whatsapp";

/**
 * Meta WhatsApp Cloud API webhook: customer messages, receipts, phone replies, history. Public: Meta calls it without a login,
 * so every POST must carry Meta's signature made with our app secret.
 * Off (404) until WHATSAPP_VERIFY_TOKEN and WHATSAPP_APP_SECRET are set.
 */

export const dynamic = "force-dynamic";

/** The import of old chats comes in big pieces. */
export const maxDuration = 300;

const MAX_BODY_BYTES = 5_000_000;

/** Meta's one-time check when the webhook URL is saved in the Meta dashboard. */
export async function GET(request: NextRequest) {
  const config = whatsappConfig();
  if (!config) return new NextResponse("Not found", { status: 404 });
  const p = request.nextUrl.searchParams;
  if (p.get("hub.mode") === "subscribe" && p.get("hub.verify_token") === config.verifyToken) {
    return new NextResponse(p.get("hub.challenge") ?? "", { status: 200, headers: { "content-type": "text/plain" } });
  }
  return new NextResponse("Forbidden", { status: 403 });
}

export async function POST(request: NextRequest) {
  const config = whatsappConfig();
  if (!config) return new NextResponse("Not found", { status: 404 });

  const raw = await request.text();
  if (raw.length > MAX_BODY_BYTES) return new NextResponse("Too large", { status: 413 });
  if (!verifySignature(raw, request.headers.get("x-hub-signature-256"), config.appSecret)) {
    return new NextResponse("Bad signature", { status: 401 });
  }

  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return NextResponse.json({ ok: true, ignored: "not json" });
  }

  try {
    const phoneNumberId = await loadPhoneNumberId();
    const account = parseAccountEvents(body, phoneNumberId);
    // Contacts first (they name the chats); progress and disconnects are part of the same call.
    await saveAccountEvents(account);
    const result = await saveWebhookEvents(parseWebhookEvents(body, phoneNumberId), account.historyMedia);
    return NextResponse.json({ ok: true, ...result });
  } catch (err) {
    // A 500 makes Meta deliver it again later; duplicates are skipped by the message id.
    console.error("WhatsApp webhook failed", err);
    return NextResponse.json({ ok: false }, { status: 500 });
  }
}
