import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "@/lib/db";
import { parseWebhookEvents } from "@/lib/whatsapp-webhook";
import { saveWebhookEvents } from "@/lib/services/whatsapp";
import {
  chatIdForPhone,
  getChat,
  inboxCounts,
  listChats,
  markChatRead,
  sendReply,
  sendTemplateReply,
  setChatEmployees,
  setChatStatus,
  unreadChatCount,
  waNumber,
} from "@/lib/services/inbox";
import { fillTemplate, toTemplateInfo } from "@/lib/whatsapp-api";
import { can } from "@/lib/permissions";
import { readRange } from "@/lib/inbox-params";
import { seedBasics } from "./helpers";
import type { SessionUser } from "@/lib/auth/session";

let owner: SessionUser;
let manager: SessionUser;

beforeEach(async () => {
  const s = await seedBasics();
  owner = s.owner;
  manager = s.manager;
  vi.stubEnv("WHATSAPP_ACCESS_TOKEN", "test-token");
  vi.stubEnv("WHATSAPP_PHONE_NUMBER_ID", "PNID");
  vi.stubEnv("WHATSAPP_BUSINESS_ACCOUNT_ID", "WABA");
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

/* ---------- webhook bodies shaped like Meta's ---------- */

const ts = (d: Date) => String(Math.floor(d.getTime() / 1000));
const CUSTOMER = "919876543210";

function body(field: string, value: Record<string, unknown>) {
  return {
    object: "whatsapp_business_account",
    entry: [{ id: "WABA", changes: [{ field, value: { messaging_product: "whatsapp", metadata: { display_phone_number: "15551850768", phone_number_id: "PNID" }, ...value } }] }],
  };
}

const incoming = (id: string, text: string, at = new Date(), extra: Record<string, unknown> = {}) =>
  body("messages", {
    contacts: [{ wa_id: CUSTOMER, profile: { name: "Priya" } }],
    messages: [{ id, from: CUSTOMER, timestamp: ts(at), type: "text", text: { body: text }, ...extra }],
  });

const status = (id: string, s: string, errors?: unknown[]) => body("messages", { statuses: [{ id, status: s, timestamp: ts(new Date()), recipient_id: CUSTOMER, ...(errors ? { errors } : {}) }] });

const echo = (id: string, text: string, at = new Date()) =>
  body("smb_message_echoes", { message_echoes: [{ id, from: "15551850768", to: CUSTOMER, timestamp: ts(at), type: "text", text: { body: text } }] });

const deliver = (b: unknown) => saveWebhookEvents(parseWebhookEvents(b, "PNID"));

const chatOf = async () => (await prisma.chat.findFirstOrThrow({ include: { messages: { orderBy: { at: "asc" } } } }));

/** Pretends to be Meta's API: answers each send with a new message id. */
function fakeMeta(handler?: (url: string, init: RequestInit) => Response | undefined) {
  let n = 0;
  const calls: { url: string; body: unknown }[] = [];
  const fn = vi.fn(async (url: string, init: RequestInit = {}) => {
    calls.push({ url, body: typeof init.body === "string" ? JSON.parse(init.body) : init.body });
    const custom = handler?.(url, init);
    if (custom) return custom;
    return Response.json({ messages: [{ id: `wamid.out${++n}` }] });
  });
  vi.stubGlobal("fetch", fn);
  return calls;
}

/* ---------- parsing ---------- */

describe("webhook parsing", () => {
  it("reads photos with their media id, receipts with Meta's reason, phone replies and history", () => {
    const photo = parseWebhookEvents(incoming("m1", "", new Date(), { type: "image", text: undefined, image: { id: "MEDIA1", mime_type: "image/jpeg", caption: "This one" } }), "PNID");
    expect(photo.messages[0]).toMatchObject({ type: "image", media: { id: "MEDIA1", mime: "image/jpeg" }, text: "[Photo] This one" });

    const failed = parseWebhookEvents(status("wamid.x", "failed", [{ code: 131047, title: "Re-engagement message", error_data: { details: "More than 24 hours" } }]), "PNID");
    expect(failed.statuses[0]).toMatchObject({ waMessageId: "wamid.x", status: "FAILED", error: "More than 24 hours" });

    const e = parseWebhookEvents(echo("wamid.e", "On my way"), "PNID");
    expect(e.echoes[0]).toMatchObject({ customer: CUSTOMER, direction: "OUT", text: "On my way" });

    const h = parseWebhookEvents(
      body("history", {
        history: [
          {
            metadata: { phase: 0, chunk_order: 1, progress: 100 },
            threads: [
              {
                id: CUSTOMER,
                messages: [
                  { id: "h1", from: CUSTOMER, timestamp: "1700000000", type: "text", text: { body: "Price?" } },
                  { id: "h2", from: "15551850768", timestamp: "1700000100", type: "text", text: { body: "2500" }, history_context: { status: "read" } },
                ],
              },
            ],
          },
        ],
      }),
      "PNID",
    );
    expect(h.history.map((m) => [m.id, m.direction, m.status])).toEqual([
      ["h1", "IN", null],
      ["h2", "OUT", "READ"],
    ]);
  });

  it("ignores everything for another phone number", () => {
    expect(parseWebhookEvents(echo("e", "x"), "OTHER")).toEqual({ messages: [], statuses: [], echoes: [], history: [] });
  });
});

/* ---------- chats from the webhook ---------- */

describe("chats", () => {
  it("a customer message opens an unread chat; Meta sending it twice keeps one", async () => {
    await deliver(incoming("m1", "Hi, price of wig?"));
    await deliver(incoming("m1", "Hi, price of wig?"));
    const chat = await chatOf();
    expect(chat).toMatchObject({ status: "OPEN", unreadCount: 1, lastMessagePreview: "Hi, price of wig?" });
    expect(chat.messages).toHaveLength(1);
    expect(chat.messages[0]).toMatchObject({ direction: "IN", origin: "CUSTOMER", status: "RECEIVED" });
    expect(await unreadChatCount()).toBe(1);
    // Not on Calls until staff note a result in the chat.
    expect(await prisma.enquiry.count()).toBe(0);
  });

  it("opening the chat reads it; marking it done hides it until they write again", async () => {
    await deliver(incoming("m1", "Hi"));
    const { id } = await chatOf();
    await markChatRead(id, manager);
    expect(await unreadChatCount()).toBe(0);

    await setChatStatus(id, "DONE", manager);
    expect((await listChats({ filter: "open" }, manager)).total).toBe(0);
    expect((await listChats({ filter: "done" }, manager)).total).toBe(1);

    await deliver(incoming("m2", "One more question"));
    expect(await chatOf()).toMatchObject({ status: "OPEN", unreadCount: 1 });
    expect(await inboxCounts(manager)).toMatchObject({ waiting: 1, open: 1, done: 0, all: 1 });
  });

  it("a reply typed on the shop's phone shows in the chat and clears unread", async () => {
    await deliver(incoming("m1", "Hi"));
    await deliver(echo("e1", "Hello! How can we help?"));
    const chat = await chatOf();
    expect(chat.unreadCount).toBe(0);
    expect(chat.messages.map((m) => [m.direction, m.origin, m.text])).toEqual([
      ["IN", "CUSTOMER", "Hi"],
      ["OUT", "PHONE", "Hello! How can we help?"],
    ]);
  });

  it("older chats from the history import are read and Done, and don't open the reply window", async () => {
    await deliver(
      body("history", {
        history: [{ threads: [{ id: CUSTOMER, messages: [{ id: "h1", from: CUSTOMER, timestamp: "1700000000", type: "text", text: { body: "Old question" } }] }] }],
      }),
    );
    const chat = await chatOf();
    expect(chat).toMatchObject({ status: "DONE", unreadCount: 0 });
    expect(chat.messages[0]).toMatchObject({ fromHistory: true, text: "Old question" });
    expect((await getChat(chat.id, manager))!.replyUntil).toBeNull();
    // An old chat is not a new enquiry.
    expect(await prisma.enquiry.count()).toBe(0);
  });

  it("finds the chat for a number typed any way, and searches by name or message", async () => {
    await deliver(incoming("m1", "Do you have curly wigs?"));
    const { id } = await chatOf();
    expect(await chatIdForPhone("98765 43210")).toBe(id);
    expect(await chatIdForPhone("9000000000")).toBeNull();
    expect((await listChats({ filter: "all", search: "priya" }, manager)).total).toBe(1);
    expect((await listChats({ filter: "all", search: "curly" }, manager)).total).toBe(1);
    expect((await listChats({ filter: "all", search: "43210" }, manager)).total).toBe(1);
    expect((await listChats({ filter: "all", search: "nobody" }, manager)).total).toBe(0);
  });

  it("the list and its counts can show one day's or several days' chats, by the salon's midnight", async () => {
    await deliver(incoming("m1", "Late night", new Date("2026-12-10T23:30:00+05:30")));
    await deliver(incoming("m2", "Later", new Date("2026-12-12T00:10:00+05:30")));
    const total = async (from: string, to = from) => (await listChats({ filter: "all", range: readRange({ from, to }) }, manager)).total;
    // Found on every day they wrote, not only the last one.
    expect([await total("2026-12-10"), await total("2026-12-11"), await total("2026-12-12")]).toEqual([1, 0, 1]);
    // A range takes in both end days.
    expect([await total("2026-12-08", "2026-12-10"), await total("2026-12-12", "2026-12-14"), await total("2026-12-11", "2026-12-11"), await total("2026-12-13", "2026-12-20")]).toEqual([1, 1, 0, 0]);
    expect((await listChats({ filter: "done", range: readRange({ from: "2026-12-10" }) }, manager)).total).toBe(0);
    expect(await inboxCounts(manager, new Date(), { range: readRange({ from: "2026-12-10" }) })).toMatchObject({ waiting: 1, open: 1, done: 0, all: 1 });
    expect(await inboxCounts(manager, new Date(), { range: readRange({ from: "2026-12-11" }) })).toEqual({ waiting: 0, late: 0, open: 0, done: 0, all: 0 });
  });

  it("opening a chat on an older day loads back to that day, even past the usual limit", async () => {
    await deliver(incoming("m1", "First", new Date("2026-12-01T12:00:00+05:30")));
    const { id } = await chatOf();
    const start = new Date("2026-12-05T10:00:00+05:30").getTime();
    await prisma.chatMessage.createMany({
      data: Array.from({ length: 320 }, (_, i) => ({ chatId: id, waMessageId: `x${i}`, direction: "IN" as const, origin: "CUSTOMER" as const, type: "text", text: `n${i}`, status: "RECEIVED" as const, at: new Date(start + i * 1000) })),
    });
    expect((await getChat(id, manager))!.messages).toHaveLength(300);
    expect((await getChat(id, manager, new Date(), readRange({ from: "2026-12-01" })))!.messages[0].text).toBe("First");
  });

  it("employee chips are labels; several allowed, and the list can show one employee's chats", async () => {
    await deliver(incoming("m1", "Hi"));
    const { id } = await chatOf();
    const [a, b] = await Promise.all([prisma.employee.create({ data: { name: "Asha" } }), prisma.employee.create({ data: { name: "Bina" } })]);
    await setChatEmployees(id, [a.id, b.id], manager);
    expect((await getChat(id, manager))!.employeeNames).toEqual(["Asha", "Bina"]);
    expect((await listChats({ filter: "all", employeeId: a.id }, manager)).total).toBe(1);
    await setChatEmployees(id, [b.id], manager);
    expect((await listChats({ filter: "all", employeeId: a.id }, manager)).total).toBe(0);
    await expect(setChatEmployees(id, ["nope"], manager)).rejects.toThrow(/no longer exists/);
  });
});

/* ---------- replying ---------- */

describe("replying", () => {
  it("sends a reply within 24 hours, records who sent it, and ticks only move forward", async () => {
    const calls = fakeMeta();
    await deliver(incoming("m1", "Hi"));
    const { id } = await chatOf();
    const sent = await sendReply(id, "  Hello Priya!  ", manager);
    expect(sent).toMatchObject({ status: "SENT", text: "Hello Priya!", sentByName: manager.name });
    expect(calls[0].url).toContain("/PNID/messages");
    expect(calls[0].body).toMatchObject({ to: CUSTOMER, type: "text", text: { body: "Hello Priya!" } });

    await deliver(status("wamid.out1", "read"));
    await deliver(status("wamid.out1", "delivered"));
    expect((await prisma.chatMessage.findUniqueOrThrow({ where: { waMessageId: "wamid.out1" } })).status).toBe("READ");
    expect((await chatOf()).lastMessagePreview).toBe("Hello Priya!");
  });

  it("after 24 hours only a template can be sent", async () => {
    fakeMeta();
    await deliver(incoming("m1", "Hi", new Date(Date.now() - 25 * 60 * 60 * 1000)));
    const { id } = await chatOf();
    expect((await getChat(id, manager))!.replyUntil).toBeNull();
    await expect(sendReply(id, "Hello", manager)).rejects.toThrow(/send a template/);
    expect(await prisma.chatMessage.count({ where: { direction: "OUT" } })).toBe(0);
  });

  it("when WhatsApp refuses, the reply stays in the chat as failed with the reason", async () => {
    fakeMeta(() => Response.json({ error: { code: 131030, message: "Recipient not in allowed list" } }, { status: 400 }));
    await deliver(incoming("m1", "Hi"));
    const { id } = await chatOf();
    await expect(sendReply(id, "Hello", manager)).rejects.toThrow(/allowed list/);
    const out = await prisma.chatMessage.findFirstOrThrow({ where: { direction: "OUT" } });
    expect(out).toMatchObject({ status: "FAILED", text: "Hello" });
    expect(out.error).toMatch(/allowed list/);
  });

  it("after STOP: no template, also when they write again; a typed answer still goes", async () => {
    const calls = fakeMeta((url) =>
      url.includes("message_templates")
        ? Response.json({ data: [{ name: "hello", language: "en", status: "APPROVED", category: "UTILITY", components: [{ type: "BODY", text: "Hello from the shop" }] }] })
        : undefined,
    );
    await deliver(incoming("m1", "STOP"));
    const { id } = await chatOf();
    await expect(sendTemplateReply(id, "hello", "en", [], manager)).rejects.toThrow(/asked to stop messages/);
    await deliver(incoming("m2", "What is the price?"));
    await expect(sendTemplateReply(id, "hello", "en", [], manager)).rejects.toThrow(/asked to stop messages/);
    expect(calls.filter((c) => c.url.endsWith("/messages"))).toHaveLength(0);
    await sendReply(id, "It is 6,500", manager);
    expect(calls.filter((c) => c.url.endsWith("/messages"))).toHaveLength(1);
  });

  it("sends an approved template with its blanks filled", async () => {
    const calls = fakeMeta((url) =>
      url.includes("message_templates")
        ? Response.json({
            data: [
              { name: "service_due", language: "en", status: "APPROVED", category: "UTILITY", components: [{ type: "BODY", text: "Hi {{1}}, your {{2}} is due for servicing." }] },
              { name: "promo_photo", language: "en", status: "APPROVED", category: "MARKETING", components: [{ type: "HEADER", format: "IMAGE" }, { type: "BODY", text: "Sale!" }] },
            ],
          })
        : undefined,
    );
    await deliver(incoming("m1", "Hi", new Date(Date.now() - 3 * 24 * 60 * 60 * 1000)));
    const { id } = await chatOf();
    await expect(sendTemplateReply(id, "service_due", "en", ["Priya", ""], manager)).rejects.toThrow(/every blank/);
    await expect(sendTemplateReply(id, "promo_photo", "en", [], manager)).rejects.toThrow(/not approved/);
    const sent = await sendTemplateReply(id, "service_due", "en", ["Priya", "lace wig"], manager);
    expect(sent).toMatchObject({ type: "template", templateName: "service_due", text: "Hi Priya, your lace wig is due for servicing." });
    const send = calls.find((c) => c.url.endsWith("/messages"))!;
    expect(send.body).toMatchObject({
      type: "template",
      template: { name: "service_due", language: { code: "en" }, components: [{ type: "body", parameters: [{ type: "text", text: "Priya" }, { type: "text", text: "lace wig" }] }] },
    });
  });
});

/* ---------- small pieces ---------- */

describe("helpers and permissions", () => {
  it("templates: named blanks, unsupported kinds skipped, text filled", () => {
    const t = toTemplateInfo({ name: "hello", language: "en_US", status: "APPROVED", category: "UTILITY", parameter_format: "NAMED", components: [{ type: "BODY", text: "Hi {{customer_name}}" }, { type: "FOOTER", text: "Blue Heaven" }] })!;
    expect(t).toMatchObject({ params: ["customer_name"], named: true, text: "Hi {{customer_name}}\n\nBlue Heaven" });
    expect(fillTemplate(t, ["Priya"])).toBe("Hi Priya\n\nBlue Heaven");
    expect(toTemplateInfo({ name: "x", language: "en", status: "PENDING", category: "UTILITY" })).toBeNull();
  });

  it("Indian 10-digit numbers get the country code", () => {
    expect(waNumber("98765 43210")).toBe("919876543210");
    expect(waNumber("+91 98765 43210")).toBe("919876543210");
    expect(waNumber("+1 555 185 0768")).toBe("15551850768");
  });

  it("owner and manager both use the inbox", () => {
    expect(can("OWNER", "inbox.use")).toBe(true);
    expect(can("MANAGER", "inbox.use")).toBe(true);
    void owner;
  });
});
