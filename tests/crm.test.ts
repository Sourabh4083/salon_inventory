import { beforeEach, describe, expect, it } from "vitest";
import { prisma } from "@/lib/db";
import { createBill } from "@/lib/services/billing";
import { addNumbers, listEnquiries } from "@/lib/services/enquiries";
import { phoneKey as phoneKeyOf } from "@/lib/phone";
import { getCustomerProfile, listCustomers } from "@/lib/services/customers";
import { saveIncomingMessages } from "@/lib/services/whatsapp";
import { setLeadStage } from "@/lib/services/inbox";
import { getMarketingReport } from "@/lib/services/marketing";
import { createExpense } from "@/lib/services/expenses";
import { parseWebhook, signBody, verifySignature, whatsappConfig } from "@/lib/whatsapp-webhook";
import { addNumbersSchema, billCreateSchema, expenseSchema } from "@/lib/validation/schemas";
import { addDaysInZone, startOfDayInZone, toDateParamInZone } from "@/lib/timezone";
import { seedBasics } from "./helpers";
import type { SessionUser } from "@/lib/auth/session";

let owner: SessionUser;
let manager: SessionUser;

beforeEach(async () => {
  const s = await seedBasics();
  owner = s.owner;
  manager = s.manager;
});

/* ---------- helpers ---------- */

type Msg = { id: string; from: string; text?: string; name?: string; ad?: { id: string; headline: string; type?: string }; at?: Date };

/** A webhook body shaped like Meta's. */
function payload(messages: Msg[], extra: { statuses?: boolean; phoneNumberId?: string } = {}) {
  return {
    object: "whatsapp_business_account",
    entry: [
      {
        id: "WABA",
        changes: [
          {
            field: "messages",
            value: {
              messaging_product: "whatsapp",
              metadata: { display_phone_number: "917224952390", phone_number_id: extra.phoneNumberId ?? "PNID" },
              contacts: messages.filter((m) => m.name).map((m) => ({ wa_id: m.from, profile: { name: m.name } })),
              messages: messages.map((m) => ({
                id: m.id,
                from: m.from,
                timestamp: String(Math.floor((m.at ?? new Date()).getTime() / 1000)),
                type: "text",
                text: { body: m.text ?? "Hi" },
                ...(m.ad ? { referral: { source_type: m.ad.type ?? "ad", source_id: m.ad.id, headline: m.ad.headline, source_url: "https://fb.me/x", ctwa_clid: "clid" } } : {}),
              })),
              ...(extra.statuses ? { statuses: [{ id: "wamid.s", status: "read", recipient_id: "919999999999" }] } : {}),
            },
          },
        ],
      },
    ],
  };
}

const receive = (messages: Msg[]) => saveIncomingMessages(parseWebhook(payload(messages)));

function bill(phone: string | undefined, name?: string, extra: Record<string, unknown> = {}, actor = manager) {
  return createBill(
    billCreateSchema.parse({ items: [{ kind: "SERVICE", name: "Haircut", quantity: 1, unitPrice: "1000" }], customerName: name, customerPhone: phone, ...extra }),
    actor,
  );
}

const customer = (key: string) => prisma.customer.findUnique({ where: { phoneKey: key } });

/* ---------- webhook ---------- */

describe("WhatsApp webhook parsing", () => {
  it("tells ad messages from organic ones and ignores read receipts", () => {
    const parsed = parseWebhook(
      payload(
        [
          { id: "wamid.1", from: "919876543210", name: "Priya", text: "Price of wig?", ad: { id: "AD1", headline: "Wig sale" } },
          { id: "wamid.2", from: "919123456789", text: "Hello" },
          { id: "wamid.3", from: "919000000001", ad: { id: "POST1", headline: "Our post", type: "post" } },
        ],
        { statuses: true },
      ),
    );
    expect(parsed).toHaveLength(3);
    const [ad, organic, post] = [parsed.find((m) => m.id === "wamid.1")!, parsed.find((m) => m.id === "wamid.2")!, parsed.find((m) => m.id === "wamid.3")!];
    expect(ad).toMatchObject({ from: "919876543210", name: "Priya", text: "Price of wig?", fromAd: true, ad: { id: "AD1", headline: "Wig sale", ctwaClid: "clid" } });
    expect(organic).toMatchObject({ fromAd: false, ad: null, name: null });
    // Tapped from an ordinary post: not counted as an ad.
    expect(post.fromAd).toBe(false);
  });

  it("labels photos and voice notes without downloading them, and ignores junk", () => {
    const body = payload([{ id: "x", from: "919876543210" }]);
    const msg = body.entry[0].changes[0].value.messages[0] as Record<string, unknown>;
    msg.type = "image";
    delete msg.text;
    msg.image = { caption: "this one" };
    expect(parseWebhook(body)[0].text).toBe("[Photo] this one");
    expect(parseWebhook({ hello: "world" })).toEqual([]);
    expect(parseWebhook(null)).toEqual([]);
  });

  it("can be limited to the shop's own number", () => {
    const body = payload([{ id: "x", from: "919876543210" }], { phoneNumberId: "OTHER" });
    expect(parseWebhook(body, "PNID")).toEqual([]);
    expect(parseWebhook(body, null)).toHaveLength(1);
  });

  it("accepts only bodies signed with the app secret", () => {
    const raw = JSON.stringify(payload([{ id: "x", from: "919876543210" }]));
    expect(verifySignature(raw, signBody(raw, "secret"), "secret")).toBe(true);
    expect(verifySignature(raw, signBody(raw, "other"), "secret")).toBe(false);
    expect(verifySignature(raw + " ", signBody(raw, "secret"), "secret")).toBe(false);
    expect(verifySignature(raw, null, "secret")).toBe(false);
    expect(verifySignature(raw, "sha256=zz", "secret")).toBe(false);
  });

  it("is off until both secrets are set", () => {
    expect(whatsappConfig({})).toBeNull();
    expect(whatsappConfig({ WHATSAPP_VERIFY_TOKEN: "t" })).toBeNull();
    expect(whatsappConfig({ WHATSAPP_VERIFY_TOKEN: "t", WHATSAPP_APP_SECRET: "s" })).toEqual({ verifyToken: "t", appSecret: "s", phoneNumberId: null });
  });
});

/* ---------- saving messages ---------- */

describe("incoming WhatsApp messages", () => {
  it("adds the sender as a customer from the ad and keeps the message once, without putting them on Calls", async () => {
    const r1 = await receive([{ id: "wamid.1", from: "919876543210", name: "Priya", text: "Price?", ad: { id: "AD1", headline: "Wig sale" } }]);
    expect(r1).toEqual({ saved: 1, duplicates: 0 });

    const c = (await customer("9876543210"))!;
    expect(c).toMatchObject({ name: "Priya", phone: "+91 98765 43210", source: "WHATSAPP_AD", adId: "AD1", adHeadline: "Wig sale" });
    expect(c.lastMessageAt).not.toBeNull();
    expect(await prisma.enquiry.count()).toBe(0);

    // Meta delivers the same message again, and they send another one.
    const r2 = await receive([
      { id: "wamid.1", from: "919876543210", text: "Price?" },
      { id: "wamid.2", from: "919876543210", text: "Hello?" },
    ]);
    expect(r2).toEqual({ saved: 1, duplicates: 1 });
    expect(await prisma.customerContact.count()).toBe(2);
    expect(await prisma.chatMessage.count()).toBe(2);
  });

  it("first contact decides the source: a walk-in who later messages from an ad stays a walk-in", async () => {
    await bill("9876543210", "Priya");
    await receive([{ id: "wamid.1", from: "919876543210", name: "Priya WA", ad: { id: "AD1", headline: "Wig sale" } }]);
    const c = (await customer("9876543210"))!;
    expect(c.source).toBe("WALK_IN");
    // Staff typed the name on the bill; the WhatsApp profile name doesn't replace it.
    expect(c.name).toBe("Priya");
  });

  it("keeps message text for good (chats are kept forever)", async () => {
    await receive([{ id: "old", from: "919876543210", text: "old text", at: addDaysInZone(new Date(), -100) }]);
    await receive([{ id: "new", from: "919876543210", text: "new text" }]);
    const rows = await prisma.customerContact.findMany({ orderBy: { receivedAt: "asc" } });
    expect(rows.map((r) => r.text)).toEqual(["old text", "new text"]);
    const chat = await prisma.chatMessage.findMany({ orderBy: { at: "asc" } });
    expect(chat.map((m) => m.text)).toEqual(["old text", "new text"]);
  });
});

describe("Customers page with WhatsApp", () => {
  it("lists only billed customers; an ad customer shows the ad once billed", async () => {
    await receive([{ id: "w1", from: "919000000031", name: "Asha", ad: { id: "AD1", headline: "Wig sale" } }]);
    await receive([{ id: "w2", from: "919000000032", name: "Only chats" }]);
    expect((await listCustomers({}, manager)).items).toHaveLength(0);
    expect(await getCustomerProfile("9000000032", manager)).toBeNull();

    await bill("9000000031", "Asha");
    const { items } = await listCustomers({}, manager);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ phoneKey: "9000000031", source: "WHATSAPP_AD", adHeadline: "Wig sale" });
    expect(await getCustomerProfile("9000000031", manager)).toMatchObject({ source: "WHATSAPP_AD", adHeadline: "Wig sale" });
  });
});

/* ---------- reports ---------- */

describe("marketing report", () => {
  it("counts ad vs organic leads, who came, what they spent, and what the ads cost", async () => {
    const range = { from: startOfDayInZone(addDaysInZone(new Date(), -30)), to: new Date(Date.now() + 60_000) };
    await receive([
      { id: "a1", from: "919000000001", ad: { id: "AD1", headline: "Wig sale" } },
      { id: "a2", from: "919000000002", ad: { id: "AD1", headline: "Wig sale" } },
      { id: "a3", from: "919000000003", ad: { id: "AD2", headline: "Bridal" } },
      { id: "o1", from: "919000000004" },
    ]);
    await bill("9000000001", "A"); // ad lead came (₹1000)
    await bill("9000000001", "A"); // and came again (₹1000)
    await bill("9000000004", "D"); // organic lead came
    await bill("9000000005", "E"); // walk-in
    await bill(undefined, "no phone");
    await createExpense(expenseSchema.parse({ amount: "500", description: "Meta ads", forAds: true }), owner);
    await createExpense(expenseSchema.parse({ amount: "100", description: "Tea" }), owner);

    const r = await getMarketingReport(range);
    const src = Object.fromEntries(r.sources.map((s) => [s.source, s]));
    expect(src.WHATSAPP_AD).toEqual({ source: "WHATSAPP_AD", leads: 3, came: 1, sales: "2000.00" });
    expect(src.WHATSAPP_ORGANIC).toEqual({ source: "WHATSAPP_ORGANIC", leads: 1, came: 1, sales: "1000.00" });
    expect(src.WALK_IN).toEqual({ source: "WALK_IN", leads: 1, came: 1, sales: "1000.00" });
    expect(r.ads).toEqual([
      { adId: "AD1", headline: "Wig sale", leads: 2, came: 1, sales: "2000.00" },
      { adId: "AD2", headline: "Bridal", leads: 1, came: 0, sales: "0.00" },
    ]);
    expect(r).toMatchObject({
      adSpend: "500.00",
      adCustomers: 1,
      adSales: "2000.00",
      // Organic: the organic WhatsApp lead, the walk-in and the bill without a phone number.
      organicCustomers: 3,
      organicSales: "3000.00",
      costPerAdCustomer: "500.00",
      returnOnAds: 4,
      newCustomers: 3,
      returningCustomers: 0,
      billsWithoutPhone: 1,
      salesWithoutPhone: "1000.00",
      // New WhatsApp numbers are no longer added to Calls by themselves.
      notCalled: 0,
    });
    expect(r.totals).toEqual({ leads: 5, came: 4, sales: "5000.00" });
    expect(r.top[0]).toMatchObject({ phoneKey: "9000000001", bills: 2, spent: "2000.00" });
  });

  it("counts a customer on the day they are billed, as an ad customer if they first came from an ad", async () => {
    const today = { from: startOfDayInZone(new Date()), to: new Date(Date.now() + 60_000) };
    const yesterday = addDaysInZone(startOfDayInZone(new Date()), -1);
    // Messaged from an ad yesterday, and without an ad yesterday; both billed today.
    await receive([
      { id: "y1", from: "919000000011", ad: { id: "AD1", headline: "Wig sale" }, at: yesterday },
      { id: "y2", from: "919000000012", at: yesterday },
    ]);
    await bill("9000000011", "Kavya");
    await bill("9000000012", "Neha");
    // An older walk-in customer who now messages from an ad stays organic (first contact decides).
    await prisma.customer.create({ data: { phoneKey: "9000000013", phone: "9000000013", source: "WALK_IN", firstContactAt: addDaysInZone(yesterday, -100) } });
    await receive([{ id: "y3", from: "919000000013", ad: { id: "AD1", headline: "Wig sale" } }]);
    await bill("9000000013", "Old");

    const r = await getMarketingReport(today);
    expect(r).toMatchObject({ adCustomers: 1, adSales: "1000.00", organicCustomers: 2, organicSales: "2000.00" });
    const src = Object.fromEntries(r.sources.map((s) => [s.source, s]));
    // They got in touch yesterday, so no new enquiries today, but they came today.
    expect(src.WHATSAPP_AD).toEqual({ source: "WHATSAPP_AD", leads: 0, came: 1, sales: "1000.00" });
    expect(src.WHATSAPP_ORGANIC).toEqual({ source: "WHATSAPP_ORGANIC", leads: 0, came: 1, sales: "1000.00" });
    expect(r.ads).toEqual([{ adId: "AD1", headline: "Wig sale", leads: 0, came: 1, sales: "1000.00" }]);
    expect(r.totals).toEqual({ leads: 0, came: 3, sales: "3000.00" });
  });
});

describe("calls list shows where each number came from", () => {
  it("labels a WhatsApp ad lead with its ad once it is put on Calls from the chat", async () => {
    await receive([{ id: "c1", from: "919000000021", text: "Price of wig?", ad: { id: "AD1", headline: "Wig sale" } }]);
    await addNumbers(addNumbersSchema.parse({ numbers: "9000000022" }), manager);
    const chat = await prisma.chat.findFirstOrThrow({ where: { customer: { phoneKey: "9000000021" } } });
    await setLeadStage(chat.id, "CALL_BACK", toDateParamInZone(new Date()), manager);
    const { items } = await listEnquiries({ tab: "today" }, manager);
    const byPhone = Object.fromEntries(items.map((e) => [phoneKeyOf(e.phone), e]));
    expect(byPhone["9000000021"]).toMatchObject({ source: "WHATSAPP_AD", adHeadline: "Wig sale", interest: "Price of wig?" });
    expect(byPhone["9000000021"].calls[0]).toMatchObject({ result: "CALL_BACK", viaChat: true });
    // A typed-in number the shop has never billed has no source.
    expect(byPhone["9000000022"]).toMatchObject({ source: null, adHeadline: null });
  });
});
