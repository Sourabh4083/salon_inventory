import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "@/lib/db";
import type { SessionUser } from "@/lib/auth/session";
import { broadcastProblems, bulkTemplates, findAudience, listBroadcasts, offersAreOff, resumeBroadcast, sendLimit, sendNextBatch, setOffers, startBroadcast, stopBroadcast, type AudienceInput } from "@/lib/services/broadcasts";
import { addTemplate, listTemplateRows, removeTemplate } from "@/lib/services/whatsapp-templates";
import { readRange } from "@/lib/inbox-params";
import { toDateParam } from "@/lib/dates";
import { getChat, inboxCounts, inboxTemplates, listChats, sendTemplateReply, waNumber } from "@/lib/services/inbox";
import { saveWebhookEvents } from "@/lib/services/whatsapp";
import { parseWebhookEvents } from "@/lib/whatsapp-webhook";
import { checkTemplateText, toMetaBody } from "@/lib/template-text";
import { seedBasics } from "./helpers";

let owner: SessionUser;
let manager: SessionUser;

type MetaTemplate = { name: string; language: string; status: string; category: string; rejected_reason?: string; components: { type: string; text?: string; format?: string; buttons?: { type: string; text: string }[] }[] };
type Call = { url: string; method: string; body: Record<string, unknown> | null };
let atMeta: MetaTemplate[];
let calls: Call[];
/** Answers one send; undefined = accepted. */
let onSend: (to: string) => Response | Error | undefined;

/** Pretends to be Meta: keeps templates (created ones wait for approval) and accepts messages. */
function fakeMeta() {
  let n = 0;
  calls = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit = {}) => {
      const method = init.method ?? "GET";
      const body = typeof init.body === "string" ? JSON.parse(init.body) : null;
      calls.push({ url, method, body });
      if (url.includes("/message_templates")) {
        if (method === "POST") {
          atMeta.push({ name: body.name, language: body.language, status: "PENDING", category: body.category, components: body.components });
          return Response.json({ id: "1", status: "PENDING" });
        }
        if (method === "DELETE") {
          atMeta = atMeta.filter((t) => t.name !== new URL(url).searchParams.get("name"));
          return Response.json({ success: true });
        }
        return Response.json({ data: atMeta });
      }
      if (url.includes("/uploads?")) return Response.json({ id: "upload:1" });
      if (url.endsWith("upload:1")) return Response.json({ h: "HANDLE" });
      if (url.endsWith("/media")) return Response.json({ id: `media${++n}` });
      if (url.includes("messaging_limit")) return Response.json({ whatsapp_business_manager_messaging_limit: "TIER_2K" });
      const answer = onSend(body.to);
      if (answer instanceof Error) throw answer;
      return answer ?? Response.json({ messages: [{ id: `wamid.${++n}` }] });
    }),
  );
}
const sends = () => calls.filter((c) => c.url.endsWith("/messages"));
const refuse = (code: number, message = "No") => Response.json({ error: { code, message } }, { status: 400 });

beforeEach(async () => {
  ({ owner, manager } = await seedBasics());
  vi.stubEnv("WHATSAPP_ACCESS_TOKEN", "t");
  vi.stubEnv("WHATSAPP_PHONE_NUMBER_ID", "PNID");
  vi.stubEnv("WHATSAPP_BUSINESS_ACCOUNT_ID", "WABA");
  vi.stubEnv("META_APP_ID", "APP");
  atMeta = [];
  onSend = () => undefined;
  fakeMeta();
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

let bills = 0;
async function billed(phone: string, name: string, opts: { tags?: string[]; daysAgo?: number } = {}) {
  const key = phone.replace(/\D/g, "").slice(-10);
  const createdAt = new Date(Date.now() - (opts.daysAgo ?? 1) * 86_400_000);
  await prisma.customer.create({ data: { phoneKey: key, phone, name, source: "WALK_IN", firstContactAt: createdAt, tags: opts.tags ?? [] } });
  await prisma.bill.create({ data: { billNumber: `T-${++bills}-${Date.now()}`, customerName: name, customerPhone: phone, customerPhoneKey: key, subtotal: 100, total: 100, createdById: owner.id, createdAt } });
}

const NOW = Math.floor(Date.now() / 1000);
const hook = (value: Record<string, unknown>) =>
  saveWebhookEvents(parseWebhookEvents({ object: "whatsapp_business_account", entry: [{ id: "WABA", changes: [{ field: "messages", value: { metadata: { phone_number_id: "PNID" }, ...value } }] }] }, "PNID"));
const writes = (phone: string, text: string, id: string = randomUUID(), at = NOW, type = "text") =>
  hook({ contacts: [{ wa_id: `91${phone}`, profile: { name: "Wa" } }], messages: [{ id, from: `91${phone}`, timestamp: String(at), type, [type]: type === "button" ? { text, payload: text } : { body: text } }] });
const receipt = (id: string, status: string, code?: number) => hook({ statuses: [{ id, status, timestamp: String(NOW), ...(code ? { errors: [{ code, title: "Problem" }] } : {}) }] });

/** An approved offer template, ready for bulk. */
async function offer(photo = false) {
  const { name } = await addTemplate({ title: "Diwali offer", category: "MARKETING", language: "en", text: "Hi {name}, 20% off at {shop} this week.", photo: photo ? { bytes: new Uint8Array([1, 2]), mime: "image/png" } : null }, owner);
  atMeta.find((t) => t.name === name)!.status = "APPROVED";
  return name;
}
async function begin(templateName: string, audience: AudienceInput = { kind: "billed" }, excluded: string[] = [], requestKey: string = randomUUID()) {
  const { people } = await findAudience(audience, owner);
  return startBroadcast({ requestKey, templateName, audience, excluded, count: people.filter((p) => !excluded.includes(p.phoneKey)).length, agreed: true }, owner);
}
async function runAll(id: string) {
  for (let i = 0; i < 20; i++) {
    const s = await sendNextBatch(id, owner);
    if (s !== "SENDING") return s;
  }
  throw new Error("never finished");
}
const one = async (id: string) => (await listBroadcasts(owner, id))[0];

describe("template text", () => {
  it("follows Meta's rules", () => {
    expect(checkTemplateText("Hi {name}, happy Diwali from us!")).toBeNull();
    expect(checkTemplateText("Sale!")).toBeNull();
    expect(checkTemplateText("  ")).toMatch(/Write/);
    expect(checkTemplateText("{name}, come and visit us today")).toMatch(/before \{name\}/);
    expect(checkTemplateText("We hope to see you soon {name}!")).toMatch(/after \{name\}/);
    expect(checkTemplateText("Hi {name} and {name} are welcome today")).toMatch(/once/);
    expect(checkTemplateText("Hi {date} we are open")).toMatch(/Only/);
    expect(checkTemplateText("Hi {name} hello")).toMatch(/little more/);
    expect(checkTemplateText("x".repeat(1025))).toMatch(/1024/);
    expect(toMetaBody("Hi {name}, sale")).toEqual({ body: "Hi {{1}}, sale", blanks: 1 });
  });
});

describe("templates", () => {
  it("sends a new one to Meta with the stop button, and shows where it stands", async () => {
    await prisma.businessSettings.update({ where: { id: "default" }, data: { businessName: "Blue Heaven" } });
    const { name } = await addTemplate({ title: "Diwali offer!", category: "MARKETING", language: "en", text: "Hi {name}, 20% off at {shop} this week.", photo: null }, owner);
    expect(name).toMatch(/^diwali_offer_[a-z0-9]+$/);
    expect(calls.find((c) => c.method === "POST")!.body).toEqual({
      name,
      language: "en",
      category: "MARKETING",
      components: [
        { type: "BODY", text: "Hi {{1}}, 20% off at Blue Heaven this week.", example: { body_text: [["Priya"]] } },
        { type: "BUTTONS", buttons: [{ type: "QUICK_REPLY", text: "Stop offers" }] },
      ],
    });
    const status = async () => (await listTemplateRows()).rows[0];
    expect(await status()).toMatchObject({ title: "Diwali offer!", status: "WAITING" });
    expect(await bulkTemplates(owner)).toEqual([]);
    Object.assign(atMeta[0], { status: "REJECTED", rejected_reason: "INVALID_FORMAT" });
    expect(await status()).toMatchObject({ status: "REJECTED", detail: expect.stringMatching(/wording/) });
    atMeta[0].status = "APPROVED";
    expect(await status()).toMatchObject({ status: "APPROVED" });
    expect((await bulkTemplates(owner)).map((t) => t.name)).toEqual([name]);
    await removeTemplate(name, owner);
    expect(atMeta).toEqual([]);
    expect(await prisma.whatsappTemplate.count()).toBe(0);
  });

  it("uploads the photo for review, and sends it along from the chat", async () => {
    const name = await offer(true);
    expect(calls.find((c) => c.body?.components)!.body!.components).toMatchObject([{ type: "HEADER", format: "IMAGE", example: { header_handle: ["HANDLE"] } }, {}, {}]);
    await writes("9876500001", "Hi");
    const chat = await prisma.chat.findFirstOrThrow();
    expect((await inboxTemplates(manager)).map((t) => t.name)).toEqual([name]);
    await sendTemplateReply(chat.id, name, "en", ["Asha"], manager);
    expect(sends()[0].body).toMatchObject({ template: { components: [{ type: "header", parameters: [{ type: "image" }] }, { type: "body" }] } });
  });

  it("a service update has no stop button and can't go out in bulk", async () => {
    await addTemplate({ title: "Ready", category: "UTILITY", language: "en", text: "Hi {name}, your wig is ready to collect.", photo: null }, owner);
    atMeta[0].status = "APPROVED";
    expect(atMeta[0].components).toHaveLength(1);
    expect(await bulkTemplates(owner)).toEqual([]);
    expect(await inboxTemplates(owner)).toHaveLength(1);
  });

  it("keeps nothing when Meta refuses it, and still lists templates when Meta is away", async () => {
    await offer();
    vi.stubGlobal("fetch", vi.fn(async () => refuse(100, "Bad wording")));
    await expect(addTemplate({ title: "X", category: "MARKETING", language: "en", text: "Hello from us", photo: null }, owner)).rejects.toThrow(/Bad wording/);
    expect(await prisma.whatsappTemplate.count()).toBe(1);
    expect(await listTemplateRows()).toMatchObject({ error: expect.stringMatching(/Bad wording/), rows: [{ status: "UNKNOWN" }] });
  });

  it("is the owner's job", async () => {
    await expect(addTemplate({ title: "X", category: "MARKETING", language: "en", text: "Hello from us", photo: null }, manager)).rejects.toThrow(/owner/);
    await expect(findAudience({ kind: "billed" }, manager)).rejects.toThrow(/owner/);
    await expect(sendNextBatch("x", manager)).rejects.toThrow(/owner/);
    await expect(listBroadcasts(manager)).rejects.toThrow(/owner/);
  });
});

describe("who gets it", () => {
  it("billed, tag, not visited, WhatsApp without a bill, and pasted numbers", async () => {
    await billed("9876500001", "Asha", { tags: ["VIP"] });
    await billed("9876500002", "Bina", { daysAgo: 90 });
    await billed("9876500003", "Chitra", { tags: ["VIP"] });
    await writes("9876500004", "Price?");
    await setOffers("9876500003", false, manager);
    const names = async (a: AudienceInput) => (await findAudience(a, owner)).people.map((p) => p.name);
    expect(await names({ kind: "billed" })).toEqual(["Asha", "Bina"]);
    expect(await names({ kind: "tag", tag: "VIP" })).toEqual(["Asha"]);
    expect(await names({ kind: "lost" })).toEqual(["Bina"]);
    expect(await names({ kind: "whatsapp" })).toEqual(["Wa"]);
    const pasted = await findAudience({ kind: "pasted", numbers: "98765 00001\n+91 9876500001, 9876500003\n9000000001\n12345" }, owner);
    expect(pasted.people).toEqual([
      { phoneKey: "9876500001", phone: "98765 00001", name: "Asha" },
      { phoneKey: "9000000001", phone: "9000000001", name: null },
    ]);
    expect(pasted.skipped).toEqual({ offersOff: 1, invalid: 1, duplicate: 1 });
  });

  it("asks again when the list changed, needs the tick for pasted numbers, and a double tap makes one", async () => {
    const name = await offer();
    await billed("9876500001", "Asha");
    const input = { requestKey: randomUUID(), templateName: name, audience: { kind: "billed" as const }, excluded: [], count: 2, agreed: false };
    await expect(startBroadcast(input, owner)).rejects.toThrow(/1 people now/);
    await expect(startBroadcast({ ...input, audience: { kind: "pasted", numbers: "9876500001" }, count: 1 }, owner)).rejects.toThrow(/agreed/);
    const [a, b] = await Promise.all([startBroadcast({ ...input, count: 1 }, owner), startBroadcast({ ...input, count: 1 }, owner)]);
    expect(a).toBe(b);
    expect(await prisma.broadcastRecipient.count()).toBe(1);
  });
});

describe("sending", () => {
  it("sends to each once, with their name, even with two pages open", async () => {
    const name = await offer(true);
    for (let i = 10; i < 65; i++) await billed(`98765000${i}`, i === 10 ? "Asha" : `C${i}`);
    const id = await begin(name, { kind: "billed" }, ["9876500011"]);
    await Promise.all([runAll(id), runAll(id)]);
    const to = sends().map((c) => c.body!.to as string);
    expect(to).toHaveLength(54);
    expect(new Set(to).size).toBe(54);
    expect(to).not.toContain("919876500011");
    const asha = sends().find((c) => c.body!.to === "919876500010")!.body!;
    expect(asha).toMatchObject({ template: { name, components: [{ type: "header" }, { type: "body", parameters: [{ type: "text", text: "Asha" }] }] } });
    expect(await one(id)).toMatchObject({ status: "DONE", total: 54, sent: 54, waiting: 0, failed: 0 });
    await runAll(id);
    expect(sends()).toHaveLength(54);
  });

  it("pauses on an account problem without losing anyone, and Continue finishes", async () => {
    const name = await offer();
    for (let i = 10; i < 40; i++) await billed(`98765000${i}`, `C${i}`);
    const id = await begin(name);
    let ok = 0;
    onSend = () => (++ok > 7 ? refuse(131048, "Limit reached") : undefined);
    expect(await runAll(id)).toBe("PAUSED");
    expect(await one(id)).toMatchObject({ status: "PAUSED", pauseReason: expect.stringMatching(/Limit reached/), sent: 7, waiting: 23, failed: 0, unsure: 0 });
    onSend = () => undefined;
    await resumeBroadcast(id, owner);
    expect(await runAll(id)).toBe("DONE");
    expect(await one(id)).toMatchObject({ sent: 30, waiting: 0 });
  });

  it("one bad number fails alone; a lost answer is never sent again; an opt-out is remembered", async () => {
    const name = await offer();
    await billed("9876500001", "Asha");
    await billed("9876500002", "Bina");
    await billed("9876500003", "Chitra");
    await billed("9876500004", "Dina");
    const id = await begin(name);
    onSend = (to) => (to.endsWith("1") ? refuse(131026, "Undeliverable") : to.endsWith("2") ? new Error("socket hang up") : to.endsWith("3") ? refuse(131050, "Stopped") : undefined);
    expect(await runAll(id)).toBe("DONE");
    await resumeBroadcast(id, owner);
    await runAll(id);
    expect(sends()).toHaveLength(4);
    expect(await one(id)).toMatchObject({ status: "DONE", sent: 1, failed: 2, unsure: 1 });
    expect((await broadcastProblems(id, owner)).map((p) => [p.name, p.state]).sort()).toEqual([["Asha", "FAILED"], ["Bina", "UNSURE"], ["Chitra", "FAILED"]]);
    expect(await offersAreOff("9876500003")).toBe(true);
  });

  it("skips someone who stopped offers after the list was made; Stop for good leaves the rest", async () => {
    const name = await offer();
    await billed("9876500001", "Asha");
    await billed("9876500002", "Bina");
    const id = await begin(name);
    await setOffers("9876500001", false, manager);
    await runAll(id);
    expect(await one(id)).toMatchObject({ sent: 1, skipped: 1 });
    const second = await begin(name);
    await expect(removeTemplate(name, owner)).rejects.toThrow(/not finished/);
    await stopBroadcast(second, owner);
    expect(await runAll(second)).toBe("STOPPED");
    expect(await one(second)).toMatchObject({ status: "STOPPED", waiting: 1, sent: 0 });
  });

  it("pauses when Meta takes the template away; reads Meta's daily limit", async () => {
    const name = await offer();
    await billed("9876500001", "Asha");
    const id = await begin(name);
    atMeta[0].status = "PAUSED";
    expect(await runAll(id)).toBe("PAUSED");
    expect(await one(id)).toMatchObject({ waiting: 1 });
    expect(await sendLimit()).toBe(2000);
  });

  it("writes numbers the way WhatsApp wants them", () => {
    expect([waNumber("98765 00001"), waNumber("098765 00001"), waNumber("+91 98765 00001"), waNumber("+971 50 123 4567")]).toEqual(["919876500001", "919876500001", "919876500001", "971501234567"]);
  });
});

describe("afterwards", () => {
  it("counts delivered and read; a late payment problem pauses and puts the person back", async () => {
    const name = await offer();
    await billed("9876500001", "Asha");
    await billed("9876500002", "Bina");
    const id = await begin(name);
    await runAll(id);
    const [a, b] = await prisma.broadcastRecipient.findMany({ orderBy: { phoneKey: "asc" } });
    await receipt(a.waMessageId!, "read");
    await receipt(a.waMessageId!, "delivered");
    expect(await one(id)).toMatchObject({ sent: 2, delivered: 1, read: 1 });
    await receipt(b.waMessageId!, "failed", 131042);
    expect(await one(id)).toMatchObject({ status: "PAUSED", sent: 1, waiting: 1, failed: 0 });
    await resumeBroadcast(id, owner);
    await runAll(id);
    expect(await one(id)).toMatchObject({ status: "DONE", sent: 2 });
    const again = await prisma.broadcastRecipient.findFirstOrThrow({ where: { phoneKey: b.phoneKey } });
    await receipt(again.waMessageId!, "failed", 131049);
    expect(await one(id)).toMatchObject({ status: "DONE", failed: 1 });
  });

  it("leaves the inbox alone: same place, still waiting, not in that day's chats", async () => {
    const name = await offer();
    await billed("9876500001", "Asha");
    await writes("9876500001", "Are you open?", "in1", NOW - 3 * 86_400);
    const before = await prisma.chat.findFirstOrThrow();
    const id = await begin(name);
    await runAll(id);
    const after = await prisma.chat.findFirstOrThrow();
    expect(after).toMatchObject({ lastMessageAt: before.lastMessageAt, lastMessagePreview: "Are you open?", awaitingSince: before.awaitingSince, unreadCount: 1 });
    expect(await inboxCounts(owner)).toMatchObject({ waiting: 1 });
    expect((await listChats({ filter: "all", range: readRange({ from: toDateParam(new Date()) }) }, owner)).total).toBe(0);
    expect((await getChat(before.id, owner))!.messages.map((m) => [m.direction, m.text])).toEqual([["IN", "Are you open?"], ["OUT", expect.stringMatching(/^Hi Asha, 20% off/)]]);
  });

  it("makes no chat or lead for pasted strangers until they answer, then shows what they answer", async () => {
    const name = await offer();
    const id = await begin(name, { kind: "pasted", numbers: "9000000001\n9000000002" });
    await runAll(id);
    expect([await prisma.chat.count(), await prisma.customer.count()]).toEqual([0, 0]);
    await writes("9000000001", "Tell me more", "in1", NOW + 60);
    await writes("9000000001", "Hello?", "in2", NOW + 61);
    const chat = await prisma.chat.findFirstOrThrow({ include: { messages: { orderBy: { at: "asc" } } } });
    expect(chat.messages.map((m) => m.direction)).toEqual(["OUT", "IN", "IN"]);
    expect(chat.awaitingSince).not.toBeNull();
    expect(await prisma.customer.count()).toBe(1);
  });

  it.each([["button", "Stop offers"], ["text", "STOP"], ["text", "unsubscribe."]])("a %s saying %s ends offers and waits for nobody", async (type, text) => {
    const name = await offer();
    await billed("9876500001", "Asha");
    const id = await begin(name);
    await runAll(id);
    await writes("9876500001", text, "s1", NOW + 60, type);
    expect(await offersAreOff("9876500001")).toBe(true);
    expect(await one(id)).toMatchObject({ stoppedOffers: 1 });
    expect(await prisma.chat.findFirstOrThrow()).toMatchObject({ awaitingSince: null, unreadCount: 0 });
    expect((await findAudience({ kind: "billed" }, owner)).people).toEqual([]);
    await setOffers("9876500001", true, manager);
    expect((await findAudience({ kind: "billed" }, owner)).people).toHaveLength(1);
  });

  it("an ordinary message with the word stop is just a message", async () => {
    await writes("9876500001", "Which bus stop is near you?");
    expect(await offersAreOff("9876500001")).toBe(false);
    expect(await inboxCounts(owner)).toMatchObject({ waiting: 1 });
  });
});
