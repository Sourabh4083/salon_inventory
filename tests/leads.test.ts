import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "@/lib/db";
import { replyDue, shopMinutesBetween, type ShopHours } from "@/lib/shop-hours";
import { addDaysInZone, addMonthsInZone, startOfDayInZone, zonedDate } from "@/lib/timezone";
import { toDateParam } from "@/lib/dates";
import { phoneKey } from "@/lib/phone";
import { readRange, type LeadFilter } from "@/lib/inbox-params";
import { callsTabCounts, listEnquiries } from "@/lib/services/enquiries";
import { parseWebhookEvents } from "@/lib/whatsapp-webhook";
import { saveWebhookEvents } from "@/lib/services/whatsapp";
import { clearWaiting, getChat, inboxAlerts, inboxCounts, leadFilterCounts, listChats, markChatVisited, sendReply, setChatStatus, setLeadStage, type StageChoice } from "@/lib/services/inbox";
import { getCampaignDetail, getCampaignReport } from "@/lib/services/campaigns";
import { buildLeadSummary, sendLeadSummary } from "@/lib/services/lead-summary";
import { setLeadSettings } from "@/lib/services/settings";
import { clearSpendCache } from "@/lib/meta-ads";
import { createBill } from "@/lib/services/billing";
import { billCreateSchema } from "@/lib/validation/schemas";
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
  vi.stubEnv("META_AD_ACCOUNT_ID", "123");
  clearSpendCache();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

/* ---------- helpers ---------- */

const ts = (d: Date) => String(Math.floor(d.getTime() / 1000));

function body(field: string, value: Record<string, unknown>) {
  return { object: "whatsapp_business_account", entry: [{ id: "WABA", changes: [{ field, value: { messaging_product: "whatsapp", metadata: { display_phone_number: "15551850768", phone_number_id: "PNID" }, ...value } }] }] };
}

function message(id: string, from: string, text: string, opts: { at?: Date; ad?: string; headline?: string; name?: string } = {}) {
  const at = opts.at ?? new Date();
  return body("messages", {
    contacts: [{ wa_id: from, profile: { name: opts.name ?? "Customer" } }],
    messages: [{ id, from, timestamp: ts(at), type: "text", text: { body: text }, ...(opts.ad ? { referral: { source_type: "ad", source_id: opts.ad, headline: opts.headline ?? `Ad ${opts.ad}` } } : {}) }],
  });
}

const deliver = (b: unknown) => saveWebhookEvents(parseWebhookEvents(b, "PNID"));
const chatFor = (key: string) => prisma.chat.findFirstOrThrow({ where: { customer: { phoneKey: key } } });

type Route = (url: string, init: RequestInit) => Response | undefined;

/** Fake Meta: sends, templates, ad lookups and campaign spend. */
function fakeMeta(extra?: Route) {
  let n = 0;
  const calls: { url: string; body: unknown }[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit = {}) => {
      calls.push({ url, body: typeof init.body === "string" ? JSON.parse(init.body) : init.body });
      const custom = extra?.(url, init);
      if (custom) return custom;
      if (url.includes("/messages")) return Response.json({ messages: [{ id: `wamid.out${++n}` }] });
      return Response.json({ data: [] });
    }),
  );
  return calls;
}

const ADS: Route = (url) => {
  if (url.includes("?ids=")) {
    const all: Record<string, unknown> = {
      A1: { id: "A1", name: "Wig sale - video", adset: { name: "Delhi" }, campaign: { id: "C1", name: "December wig sale" } },
      A2: { id: "A2", name: "Wig sale - photo", adset: { name: "Delhi" }, campaign: { id: "C1", name: "December wig sale" } },
    };
    const ids = decodeURIComponent(url.split("?ids=")[1].split("&")[0]).split(",");
    // Meta refuses a batch with an unknown id; the app then asks one by one.
    if (ids.some((id) => !all[id])) return Response.json({ error: { message: "Unsupported get request", code: 100 } }, { status: 400 });
    return Response.json(Object.fromEntries(ids.map((id) => [id, all[id]])));
  }
  if (url.includes("/insights")) {
    return Response.json({ data: [{ campaign_id: "C1", campaign_name: "December wig sale", spend: "500.00" }, { campaign_id: "C2", campaign_name: "Hair patch", spend: "200.00" }] });
  }
  return undefined;
};

function bill(phone: string, name: string, total = "1000") {
  return createBill(billCreateSchema.parse({ items: [{ kind: "SERVICE", name: "Wig", quantity: 1, unitPrice: total }], customerName: name, customerPhone: phone }), manager);
}

/* ---------- shop hours ---------- */

describe("reply due time counts shop hours only", () => {
  const hours: ShopHours = { opens: "10:00", closes: "20:00", closedDays: new Set(["2026-12-25"]) };
  const at = (d: number, h: number, m = 0) => zonedDate(2026, 12, d, h, m);

  it("inside hours, after closing, overnight and on a closed day", () => {
    expect(replyDue(at(10, 12), hours, 15)).toEqual(at(10, 12, 15));
    expect(replyDue(at(10, 19, 55), hours, 15)).toEqual(at(11, 10, 10));
    expect(replyDue(at(10, 23), hours, 15)).toEqual(at(11, 10, 15));
    expect(replyDue(at(10, 7), hours, 15)).toEqual(at(10, 10, 15));
    expect(replyDue(at(24, 21), hours, 15)).toEqual(at(26, 10, 15));
  });

  it("waiting time ignores the night", () => {
    expect(shopMinutesBetween(at(10, 19, 50), at(11, 10, 20), hours)).toBe(30);
    expect(shopMinutesBetween(at(10, 12), at(10, 12, 7), hours)).toBe(7);
  });

  it("broken hours count all day", () => {
    expect(replyDue(at(10, 23), { opens: "20:00", closes: "10:00", closedDays: new Set() }, 15)).toEqual(at(10, 23, 15));
  });
});

/* ---------- waiting ---------- */

describe("waiting and late", () => {
  it("a customer message waits until anyone answers: app reply, phone reply, or 'No reply needed'", async () => {
    fakeMeta();
    await deliver(message("m1", "919000000001", "Price?"));
    let chat = await chatFor("9000000001");
    expect(chat.awaitingSince).not.toBeNull();
    expect(chat.replyDueAt).not.toBeNull();

    // A second message doesn't restart the clock.
    await deliver(message("m2", "919000000001", "Hello?", { at: new Date(Date.now() + 60_000) }));
    expect((await chatFor("9000000001")).awaitingSince).toEqual(chat.awaitingSince);

    await sendReply(chat.id, "2500 rupees", manager);
    expect((await chatFor("9000000001")).awaitingSince).toBeNull();

    await deliver(message("m3", "919000000001", "Ok", { at: new Date(Date.now() + 120_000) }));
    chat = await chatFor("9000000001");
    expect(chat.awaitingSince).not.toBeNull();
    await clearWaiting(chat.id, manager);
    expect((await chatFor("9000000001")).replyDueAt).toBeNull();

    await deliver(message("m4", "919000000001", "One more", { at: new Date(Date.now() + 180_000) }));
    await deliver(body("smb_message_echoes", { message_echoes: [{ id: "e1", from: "15551850768", to: "919000000001", timestamp: ts(new Date(Date.now() + 240_000)), type: "text", text: { body: "Sure" } }] }));
    expect((await chatFor("9000000001")).awaitingSince).toBeNull();
  });

  it("the Waiting tab lists the longest wait first; late chats are counted and named", async () => {
    await deliver(message("a", "919000000001", "first", { at: new Date(Date.now() - 60 * 60_000), name: "Asha" }));
    await deliver(message("b", "919000000002", "second", { name: "Bina" }));
    const waiting = await listChats({ filter: "waiting" }, manager);
    expect(waiting.items.map((c) => c.name)).toEqual(["Asha", "Bina"]);

    const later = new Date(Date.now() + 3 * 24 * 60 * 60_000);
    const alerts = await inboxAlerts(later);
    expect(alerts.late).toBe(2);
    expect(alerts.unread).toBe(2);
    expect(alerts.latest?.name).toBe("Bina");

    // Done also stops the wait.
    await setChatStatus(waiting.items[0].id, "DONE", manager);
    expect((await inboxAlerts(later)).late).toBe(1);
  });
});

/* ---------- lead stage from the chat ---------- */

describe("calls and results from the chat", () => {
  it("a new WhatsApp number is not on Calls until staff note a result in the chat", async () => {
    await deliver(message("m1", "919000000001", "Can I come tomorrow?"));
    const chat = await chatFor("9000000001");
    expect(await prisma.enquiry.count()).toBe(0);
    expect((await getChat(chat.id, manager))!.lead).toBeNull();

    // A missing or past date is refused before anything is added.
    await expect(setLeadStage(chat.id, "COMING", null, manager)).rejects.toThrow(/day they will come/);
    await expect(setLeadStage(chat.id, "CALL_BACK", "2020-01-01", manager)).rejects.toThrow(/past/);
    expect(await prisma.enquiry.count()).toBe(0);

    await setLeadStage(chat.id, "COMING", "2099-01-15", manager);
    const lead = await prisma.enquiry.findFirstOrThrow({ include: { calls: true } });
    expect(lead).toMatchObject({ kind: "LEAD", status: "COMING", createdById: manager.id, interest: "Can I come tomorrow?" });
    expect(lead.calls[0]).toMatchObject({ result: "COMING", viaChat: true });
    expect((await listChats({ filter: "all" }, manager)).items[0].lead?.status).toBe("COMING");

    // The next result goes on the same entry.
    await setLeadStage(chat.id, "NO_ANSWER", null, manager);
    const again = await prisma.enquiry.findMany({ include: { calls: true } });
    expect(again).toHaveLength(1);
    expect(again[0].status).toBe("NO_ANSWER");
    expect(again[0].nextCallOn).not.toBeNull();
  });

  it("a bill on their number marks them visited; the Visited button covers a bill under another number", async () => {
    await deliver(message("m1", "919000000001", "Price?"));
    await deliver(message("m2", "919000000002", "Address?"));
    const one = await chatFor("9000000001");
    const two = await chatFor("9000000002");
    await expect(markChatVisited(one.id, manager)).rejects.toThrow(/not on the call list/);
    await setLeadStage(one.id, "CALL_BACK", "2099-01-15", manager);
    await setLeadStage(two.id, "CALL_BACK", "2099-01-15", manager);

    await bill("9000000001", "Priya");
    expect((await prisma.enquiry.findFirstOrThrow({ where: { phoneKey: "9000000001" } })).status).toBe("VISITED");

    await markChatVisited(two.id, manager);
    expect((await prisma.enquiry.findFirstOrThrow({ where: { phoneKey: "9000000002" } })).status).toBe("VISITED");
  });

  it("an existing customer asking again gets a fresh entry; not interested closes it", async () => {
    await bill("9000000001", "Priya");
    await deliver(message("m1", "919000000001", "Need servicing"));
    const chat = await chatFor("9000000001");
    expect(await prisma.enquiry.count({ where: { kind: "LEAD" } })).toBe(0);
    await setLeadStage(chat.id, "NOT_INTERESTED", null, manager);
    expect(await prisma.enquiry.findMany({ where: { kind: "LEAD" } })).toMatchObject([{ status: "NOT_INTERESTED", name: "Priya" }]);
    // Asking again later starts a new entry rather than reopening the closed one.
    await setLeadStage(chat.id, "CALL_BACK", "2099-01-15", manager);
    expect(await prisma.enquiry.count({ where: { kind: "LEAD" } })).toBe(2);
  });
});

/* ---------- notes, no date, filters above the chats ---------- */

describe("notes and customers without a date", () => {
  const inDays = (n: number) => toDateParam(addDaysInZone(new Date(), n));

  it("a note written in the chat shows in the chat and on Calls; a result without a note keeps the last one", async () => {
    await deliver(message("m1", "919000000001", "Price?"));
    const chat = await chatFor("9000000001");
    await setLeadStage(chat.id, "CALL_BACK", "2099-01-15", manager, { note: "  Wants a 14 inch wig  " });
    expect((await getChat(chat.id, manager))!.lead?.note).toMatchObject({ text: "Wants a 14 inch wig", byName: manager.name });
    expect((await listEnquiries({ tab: "later" }, manager)).items[0].calls[0].note).toBe("Wants a 14 inch wig");
    await setLeadStage(chat.id, "NO_ANSWER", null, manager, { note: "" });
    expect((await getChat(chat.id, manager))!.lead?.note?.text).toBe("Wants a 14 inch wig");
  });

  it.each(["COMING", "WILL_CALL"] as const)("%s without a date waits in No date, comes to To call today after a month, and a bill closes it", async (result) => {
    await deliver(message("m1", "919000000001", "Price?"));
    const chat = await chatFor("9000000001");
    await setLeadStage(chat.id, result, null, manager, { noDate: true });
    const lead = await prisma.enquiry.findFirstOrThrow();
    expect(lead).toMatchObject({ status: result, comingOn: null });
    expect(lead.nextCallOn).toEqual(addMonthsInZone(startOfDayInZone(new Date()), 1));
    expect(await callsTabCounts(manager)).toEqual({ today: 0, coming: 0, later: 0, nodate: 1, closed: 0 });
    expect((await listEnquiries({ tab: "nodate" }, manager)).items.map((e) => e.id)).toEqual([lead.id]);

    // The month is up today.
    await prisma.enquiry.update({ where: { id: lead.id }, data: { nextCallOn: startOfDayInZone(new Date()) } });
    expect(await callsTabCounts(manager)).toMatchObject({ today: 1, nodate: 0 });
    expect((await listEnquiries({ tab: "today" }, manager)).items.map((e) => e.id)).toEqual([lead.id]);
    expect((await buildLeadSummary("morning")).followUpsNext).toBe(1);

    // Saying it again waits another month.
    await setLeadStage(chat.id, result, null, manager, { noDate: true });
    expect(await callsTabCounts(manager)).toMatchObject({ today: 0, nodate: 1 });

    await bill("9000000001", "Priya");
    expect((await prisma.enquiry.findFirstOrThrow()).status).toBe("VISITED");
  });

  it("a follow up still needs its date", async () => {
    await deliver(message("m1", "919000000001", "Price?"));
    const chat = await chatFor("9000000001");
    await expect(setLeadStage(chat.id, "CALL_BACK", null, manager, { noDate: true })).rejects.toThrow(/when to call again/);
    expect(await prisma.enquiry.count()).toBe(0);
  });

  it("Follow up, Coming and No date filter the chats, with matching counts", async () => {
    const stages: [string, StageChoice, string | null][] = [
      ["9000000001", "CALL_BACK", inDays(2)],
      ["9000000002", "NO_ANSWER", null],
      ["9000000003", "COMING", inDays(1)],
      ["9000000004", "COMING", null],
      ["9000000005", "WILL_CALL", null],
      ["9000000006", "NOT_INTERESTED", null],
    ];
    for (const [i, [phone, result, date]] of stages.entries()) {
      await deliver(message(`m${i}`, `91${phone}`, "Hi"));
      await setLeadStage((await chatFor(phone)).id, result, date, manager, { noDate: !date });
    }
    await deliver(message("m9", "919000000009", "Hi"));
    const phones = async (lead: LeadFilter) => (await listChats({ filter: "all", lead }, manager)).items.map((c) => phoneKey(c.phone)).sort();
    expect(await phones("followup")).toEqual(["9000000001", "9000000002"]);
    expect(await phones("coming")).toEqual(["9000000003"]);
    expect(await phones("nodate")).toEqual(["9000000004", "9000000005"]);
    expect(await leadFilterCounts(manager)).toEqual({ followup: 2, coming: 1, nodate: 2 });
    expect(await inboxCounts(manager, new Date(), { lead: "nodate" })).toMatchObject({ all: 2, waiting: 2 });
    // Together with dates and search.
    expect(await leadFilterCounts(manager, { range: readRange({ from: "2020-01-01" }) })).toEqual({ followup: 0, coming: 0, nodate: 0 });
    expect((await listChats({ filter: "all", lead: "nodate", search: "9000000005" }, manager)).total).toBe(1);
  });
});

/* ---------- campaigns ---------- */

describe("campaigns", () => {
  const range = () => ({ from: new Date(Date.now() - 24 * 60 * 60_000), to: new Date(Date.now() + 24 * 60 * 60_000) });

  it("groups ads into campaigns from Meta, counts every click, and sets results against Meta's spend", async () => {
    fakeMeta(ADS);
    // Asha taps two ads of the same campaign: one lead for it.
    await deliver(message("a1", "919000000001", "Price?", { ad: "A1", name: "Asha" }));
    await deliver(message("a2", "919000000001", "Colours?", { ad: "A2", name: "Asha", at: new Date(Date.now() + 1000) }));
    // Bina came from an ad Meta can't find.
    await deliver(message("b1", "919000000002", "Hi", { ad: "A9", headline: "Old offer", name: "Bina" }));
    // A walk-in later taps the campaign's ad: every click counts as a lead for it.
    await bill("9000000003", "Chitra");
    await deliver(message("c1", "919000000003", "Saw your ad", { ad: "A1", name: "Chitra", at: new Date(Date.now() + 2000) }));

    const asha = await chatFor("9000000001");
    await sendReply(asha.id, "2500", manager);
    await bill("9000000001", "Asha", "2500");

    const report = await getCampaignReport(range(), owner);
    expect(report.problem).toBeNull();
    const c1 = report.campaigns.find((c) => c.key === "C1")!;
    expect(c1).toMatchObject({ name: "December wig sale", leads: 2, replied: 1, came: 1, sales: "2500.00", spend: "500.00", costPerLead: "250.00", costPerCustomer: "500.00", return: 5 });
    expect(c1.avgReplyMinutes).not.toBeNull();
    // Spent money but brought nobody: still listed.
    expect(report.campaigns.find((c) => c.key === "C2")).toMatchObject({ name: "Hair patch", leads: 0, spend: "200.00" });
    expect(report.campaigns.find((c) => c.key === "ad:A9")).toMatchObject({ name: "Unknown campaign (Old offer)", leads: 1, spend: null });
    expect(report.bestKey).toBe("C1");
    expect(report.totals).toMatchObject({ leads: 3, spend: "700.00" });

    // The customer's own source stays first-touch: Chitra is still a walk-in.
    expect((await prisma.customer.findUniqueOrThrow({ where: { phoneKey: "9000000003" } })).source).toBe("WALK_IN");

    const detail = await getCampaignDetail("C1", range(), owner);
    expect(detail!.ads.map((a) => [a.name, a.leads]).sort()).toEqual([
      ["Wig sale - photo", 1],
      ["Wig sale - video", 2],
    ]);

    // The inbox shows only that campaign's chats.
    expect((await listChats({ filter: "all", campaign: "C1" }, manager)).items.map((c) => c.name).sort()).toEqual(["Asha", "Chitra"]);
    expect((await listChats({ filter: "all", campaign: "ad:A9" }, manager)).items.map((c) => c.name)).toEqual(["Bina"]);
    expect((await listChats({ filter: "all" }, manager)).items.find((c) => c.name === "Asha")?.campaign).toBe("December wig sale");
  });

  it("says what is missing when the token can't read ads, and stays owner-only", async () => {
    fakeMeta(() => Response.json({ error: { message: "(#200) Requires ads_read permission", code: 200 } }, { status: 403 }));
    await deliver(message("a1", "919000000001", "Price?", { ad: "A1" }));
    const report = await getCampaignReport(range(), owner);
    expect(report.problem).toMatch(/ads_read/);
    expect(report.campaigns[0]).toMatchObject({ key: "ad:A1", leads: 1, spend: null });
    await expect(getCampaignReport(range(), manager)).rejects.toThrow(/owner/);
  });
});

/* ---------- owner summary ---------- */

describe("owner WhatsApp summary", () => {
  it("counts today's chats, replies, waiting and tomorrow's visits, and sends the approved template", async () => {
    const calls = fakeMeta((url) =>
      url.includes("message_templates")
        ? Response.json({ data: [{ name: "lead_summary", language: "en", status: "APPROVED", category: "UTILITY", components: [{ type: "BODY", text: "{{1}} lead summary ({{2}}): {{3}}. Please open the app to reply to anyone waiting." }] }] })
        : undefined,
    );
    await deliver(message("a", "919000000001", "Hi"));
    await deliver(message("b", "919000000002", "Hello"));
    await sendReply((await chatFor("9000000001")).id, "Hello!", manager);

    const s = await buildLeadSummary("evening");
    expect(s).toMatchObject({ leads: 2, replied: 1, waiting: 1 });
    expect(s.line).toContain("2 chats today · 1 replied · 1 waiting now");

    expect((await sendLeadSummary("evening")).skipped).toMatch(/no summary numbers/);
    await setLeadSettings({ opens: "10:00", closes: "20:00", replyTargetMinutes: 15, summaryPhones: ["98765 43210"] }, owner.id);
    const sent = await sendLeadSummary("evening");
    expect(sent.sent).toBe(1);
    const send = calls.find((c) => c.url.endsWith("/messages") && (c.body as { type?: string }).type === "template")!;
    expect(send.body).toMatchObject({ to: "919876543210", template: { name: "lead_summary", components: [{ parameters: [{ text: "Salon & Hair Studio" }, { text: "8 PM" }, { text: s.line }] }] } });
  });
});
