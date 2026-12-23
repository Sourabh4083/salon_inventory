import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "@/lib/db";
import { isMetaOrigin, parseSignupMessage } from "@/lib/embedded-signup";
import { seal, unseal } from "@/lib/secret-box";
import { connectWhatsapp, finishSetup, getConnection, saveAccountEvents } from "@/lib/services/whatsapp-connection";
import { saveWebhookEvents } from "@/lib/services/whatsapp";
import { loadPhoneNumberId, loadSendConfig } from "@/lib/whatsapp-config";
import { parseAccountEvents, parseWebhookEvents } from "@/lib/whatsapp-webhook";
import { seedBasics } from "./helpers";
import type { SessionUser } from "@/lib/auth/session";

let owner: SessionUser;
let manager: SessionUser;

beforeEach(async () => {
  ({ owner, manager } = await seedBasics());
  vi.stubEnv("META_APP_ID", "111");
  vi.stubEnv("META_LOGIN_CONFIG_ID", "222");
  vi.stubEnv("WHATSAPP_APP_SECRET", "shh");
  vi.stubEnv("WHATSAPP_ACCESS_TOKEN", "env-token");
  vi.stubEnv("WHATSAPP_PHONE_NUMBER_ID", "ENVPHONE");
  vi.stubEnv("WHATSAPP_BUSINESS_ACCOUNT_ID", "ENVWABA");
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const WABA = "900100";
const PHONE = { id: "700100", display_phone_number: "+91 98000 11111", verified_name: "Blue Heaven", is_on_biz_app: true };

/** Pretends to be Meta. `fail` returns an error for matching calls. */
function fakeMeta(opts: { phones?: object[]; expiresIn?: number; fail?: (url: string, body: string) => boolean } = {}) {
  const calls: { path: string; body: string; auth: string | undefined }[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit = {}) => {
    const body = String(init.body ?? "");
    calls.push({ path: url.split("/v23.0/")[1], body, auth: (init.headers as Record<string, string>)?.Authorization });
    if (opts.fail?.(url, body)) return Response.json({ error: { message: "Try later" } }, { status: 400 });
    if (url.includes("oauth/access_token")) return Response.json({ access_token: "shop-token", ...(opts.expiresIn ? { expires_in: opts.expiresIn } : {}) });
    if (url.includes("/phone_numbers")) return Response.json({ data: opts.phones ?? [PHONE] });
    return Response.json({ success: true });
  }));
  return calls;
}
const connect = (at = new Date()) => connectWhatsapp({ code: "CODE", businessAccountId: WABA }, owner, at);

const metadata = { display_phone_number: "919800011111", phone_number_id: PHONE.id };
const wrap = (field: string, value: object) => ({ object: "whatsapp_business_account", entry: [{ id: WABA, changes: [{ field, value: { metadata, ...value } }] }] });
async function deliver(body: unknown) {
  const account = parseAccountEvents(body, PHONE.id);
  await saveAccountEvents(account);
  return saveWebhookEvents(parseWebhookEvents(body, PHONE.id), account.historyMedia);
}

describe("Meta's popup", () => {
  it("only trusts facebook.com", () => {
    expect(isMetaOrigin("https://www.facebook.com")).toBe(true);
    expect(isMetaOrigin("https://evilfacebook.com")).toBe(false);
    expect(isMetaOrigin("http://www.facebook.com")).toBe(false);
  });
  it("reads both shapes of the answer, cancel, error and a number not on the phone app", () => {
    const m = (event: string, data: object) => parseSignupMessage(JSON.stringify({ type: "WA_EMBEDDED_SIGNUP", event, data }));
    expect(m("FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING", { waba_id: "1" })).toEqual({ kind: "finished", businessAccountId: "1", phoneNumberId: null });
    expect(m("FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING", { messaging_account_ids: ["2"], phone_number_id: "3" })).toEqual({ kind: "finished", businessAccountId: "2", phoneNumberId: "3" });
    expect(m("CANCEL", { current_step: "X" })).toEqual({ kind: "cancelled" });
    expect(m("ERROR", { error_message: "No" })).toEqual({ kind: "error", message: "No" });
    expect(m("FINISH", { waba_id: "1" })).toEqual({ kind: "wrong-number" });
    expect(parseSignupMessage("not json")).toBeNull();
  });
});

describe("connecting", () => {
  it("saves the number with an encrypted token, never registers it, asks for contacts then old chats", async () => {
    const calls = fakeMeta({ expiresIn: 60 * 86_400 });
    expect(await loadPhoneNumberId()).toBe("ENVPHONE");
    expect(await connect()).toEqual({ phone: PHONE.display_phone_number, warning: null });
    expect(calls.map((c) => c.path.split("?")[0])).toEqual(["oauth/access_token", `${WABA}/phone_numbers`, `${WABA}/subscribed_apps`, `${PHONE.id}/smb_app_data`, `${PHONE.id}/smb_app_data`]);
    expect(calls.slice(3).map((c) => JSON.parse(c.body).sync_type)).toEqual(["smb_app_state_sync", "history"]);
    expect(calls.slice(1).every((c) => c.auth === "Bearer shop-token")).toBe(true);
    const row = await prisma.whatsappConnection.findFirstOrThrow();
    expect(row.tokenSealed).not.toContain("shop-token");
    expect(await loadSendConfig()).toEqual({ token: "shop-token", phoneNumberId: PHONE.id, businessAccountId: WABA });
    expect(await loadPhoneNumberId()).toBe(PHONE.id);
    expect(await getConnection()).toMatchObject({ setupDone: true, tokenEnded: false, importMissed: false });
    expect(await getConnection(new Date(Date.now() + 61 * 86_400_000))).toMatchObject({ tokenEnded: true });
  });
  it("is owner only", async () => {
    fakeMeta();
    await expect(connectWhatsapp({ code: "C", businessAccountId: WABA }, manager)).rejects.toThrow(/owner/);
    await expect(finishSetup(manager)).rejects.toThrow(/owner/);
  });
  it("refuses a number that is not on the phone app, or that the token can't see", async () => {
    fakeMeta({ phones: [{ ...PHONE, is_on_biz_app: false }] });
    await expect(connect()).rejects.toThrow(/phone app/);
    fakeMeta();
    await expect(connectWhatsapp({ code: "C", businessAccountId: WABA, phoneNumberId: "999999" }, owner)).rejects.toThrow();
    expect(await prisma.whatsappConnection.count()).toBe(0);
  });
  it("a failed step can be finished later without repeating the done ones, but not after 24 hours", async () => {
    const at = new Date();
    fakeMeta({ fail: (_u, b) => b.includes("history") });
    expect((await connect(at)).warning).toMatch(/Try later/);
    expect(await getConnection(at)).toMatchObject({ setupDone: false, importOpen: true });
    expect(await getConnection(new Date(at.getTime() + 25 * 3_600_000))).toMatchObject({ importOpen: false, importMissed: true });
    const calls = fakeMeta();
    expect(await finishSetup(owner, at)).toBeNull();
    expect(calls).toHaveLength(1);
    expect(await getConnection(at)).toMatchObject({ setupDone: true });
  });
  it("connecting the same number again renews the token without a second import", async () => {
    fakeMeta();
    await connect();
    const calls = fakeMeta();
    await connect();
    expect(calls.some((c) => c.path.includes("smb_app_data"))).toBe(false);
  });
  it("a token sealed with another secret can't be used", async () => {
    const sealed = seal("x");
    expect(unseal(sealed)).toBe("x");
    vi.stubEnv("SESSION_SECRET", "another-secret-of-enough-length");
    expect(unseal(sealed)).toBeNull();
  });
});

describe("what Meta sends afterwards", () => {
  const CUSTOMER = "919876543210";
  const contact = (action: string, full_name?: string) => wrap("smb_app_state_sync", { state_sync: [{ type: "contact", action, contact: { phone_number: CUSTOMER, full_name } }] });

  it("phone contacts name old chats but do not become customers", async () => {
    fakeMeta();
    await connect();
    await deliver(contact("add", "Priya Wig"));
    expect(await prisma.customer.count()).toBe(0);
    const history = wrap("history", {
      history: [{ metadata: { phase: 0, chunk_order: 1, progress: 40 }, threads: [{ context: { wa_id: CUSTOMER }, messages: [
        { id: "h2", from: "919800011111", timestamp: "1766000100", type: "text", text: { body: "2500" }, history_context: { status: "READ" } },
        { id: "h1", from: CUSTOMER, timestamp: "1766000000", type: "media_placeholder", history_context: { status: "READ" } },
      ] }] }],
    });
    expect((await deliver(history)).history).toBe(2);
    expect((await deliver(history)).history).toBe(0);
    const chat = await prisma.chat.findFirstOrThrow({ include: { customer: true, messages: { orderBy: { at: "asc" } } } });
    expect(chat).toMatchObject({ status: "DONE", unreadCount: 0, lastMessagePreview: "2500", customer: { name: "Priya Wig" } });
    expect(chat.lastIncomingAt?.getTime()).toBe(1766000000_000);
    expect(chat.customer.firstContactAt.getTime()).toBe(1766000000_000);
    expect(chat.messages.map((m) => [m.direction, m.text])).toEqual([["IN", "[Photo or file]"], ["OUT", "2500"]]);

    await deliver(wrap("history", { messages: [{ id: "h1", from: CUSTOMER, timestamp: "1766000000", type: "image", image: { id: "MEDIA", mime_type: "image/jpeg" } }] }));
    expect(await prisma.chatMessage.findUnique({ where: { waMessageId: "h1" } })).toMatchObject({ type: "image", mediaId: "MEDIA", text: "[Photo]" });
    expect(await getConnection()).toMatchObject({ historyProgress: 40 });
  });
  it("saves a big piece of old chats quickly", async () => {
    fakeMeta();
    await connect();
    const threads = Array.from({ length: 100 }, (_, c) => {
      const id = `9190000${String(c).padStart(5, "0")}`;
      return { id, messages: Array.from({ length: 50 }, (_, i) => ({ id: `m${c}-${i}`, from: id, timestamp: String(1766000000 + i), type: "text", text: { body: "Hi" } })) };
    });
    expect((await deliver(wrap("history", { history: [{ metadata: { progress: 100 }, threads }] }))).history).toBe(5000);
    expect(await prisma.chat.count()).toBe(100);
  });
  it("names a customer without a name, never one who has one; removed contacts are forgotten", async () => {
    await prisma.customer.create({ data: { phoneKey: "9876543210", phone: "9876543210", firstContactAt: new Date() } });
    await deliver(contact("add", "Priya"));
    await deliver(contact("add", "Priya New"));
    expect((await prisma.customer.findFirstOrThrow()).name).toBe("Priya");
    await deliver(contact("remove"));
    expect(await prisma.whatsappContact.count()).toBe(0);
  });
  it("notes that old chats were not shared, with or without Meta's wrapper", () => {
    const value = { metadata, history: [{ errors: [{ code: 2593109 }] }] };
    expect(parseAccountEvents(value, PHONE.id).historyDeclined).toBe(true);
    expect(parseAccountEvents(wrap("history", value), PHONE.id).historyDeclined).toBe(true);
    expect(parseAccountEvents(value, "OTHER").historyDeclined).toBe(false);
  });
  it("a disconnect stops sending; news about others or from before connecting is ignored", async () => {
    fakeMeta();
    await connect();
    const removed = (waba: string, time: number) => ({ object: "whatsapp_business_account", entry: [{ id: "PARTNER", time, changes: [{ field: "account_update", value: { event: "PARTNER_REMOVED", waba_info: { waba_id: waba }, disconnection_info: { reason: "PRIMARY_INACTIVITY" } } }] }] });
    const soon = Math.floor(Date.now() / 1000) + 60;
    await deliver(removed("OTHER", soon));
    await deliver(removed(WABA, soon - 86_400));
    expect(await loadSendConfig()).not.toBeNull();
    await deliver(removed(WABA, soon));
    expect(await loadSendConfig()).toBeNull();
    expect((await getConnection())?.disconnectReason).toMatch(/not opened/);
    await deliver({ object: "whatsapp_business_account", entry: [{ id: WABA, time: soon + 60, changes: [{ field: "account_update", value: { event: "ACCOUNT_RECONNECTED" } }] }] });
    expect(await loadSendConfig()).not.toBeNull();
  });
});
