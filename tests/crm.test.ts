import { beforeEach, describe, expect, it } from "vitest";
import { prisma } from "@/lib/db";
import { createBill } from "@/lib/services/billing";
import { createProduct, setCategoryNeedsService } from "@/lib/services/products";
import { addNumbers, listDueReminders, listEnquiries, logWhatsappSent } from "@/lib/services/enquiries";
import { phoneKey as phoneKeyOf } from "@/lib/phone";
import { createCustomer, deleteCustomer, getCustomerHistory, getCustomerProfile, listCustomers, updateCustomer, customerViewCounts } from "@/lib/services/customers";
import { saveIncomingMessages } from "@/lib/services/whatsapp";
import { getMarketingReport } from "@/lib/services/marketing";
import { createExpense } from "@/lib/services/expenses";
import { getMessageTemplates, setMessageTemplates } from "@/lib/services/settings";
import { parseWebhook, signBody, verifySignature, whatsappConfig } from "@/lib/whatsapp-webhook";
import { DEFAULT_MESSAGES, fillMessage, whatsappMessageLink } from "@/lib/customer-messages";
import { addNumbersSchema, billCreateSchema, customerCreateSchema, customerEditSchema, expenseSchema, productCreateSchema } from "@/lib/validation/schemas";
import { addDaysInZone, startOfDayInZone } from "@/lib/timezone";
import { can } from "@/lib/permissions";
import { createCategoryRow, seedBasics } from "./helpers";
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

/* ---------- permissions ---------- */

describe("permissions", () => {
  it("staff see and edit customers; only the owner deletes", () => {
    expect(can("MANAGER", "customer.view")).toBe(true);
    expect(can("MANAGER", "customer.manage")).toBe(true);
    expect(can("MANAGER", "customer.delete")).toBe(false);
    expect(can("OWNER", "customer.delete")).toBe(true);
  });
});

/* ---------- webhook parsing ---------- */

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
  it("adds the sender as a customer from the ad, keeps the message once, and puts them on Calls", async () => {
    const r1 = await receive([{ id: "wamid.1", from: "919876543210", name: "Priya", text: "Price?", ad: { id: "AD1", headline: "Wig sale" } }]);
    expect(r1).toEqual({ saved: 1, duplicates: 0, leadsAdded: 1 });

    const c = (await customer("9876543210"))!;
    expect(c).toMatchObject({ name: "Priya", phone: "+91 98765 43210", source: "WHATSAPP_AD", adId: "AD1", adHeadline: "Wig sale" });
    expect(c.lastMessageAt).not.toBeNull();

    const leads = await prisma.enquiry.findMany({ where: { phoneKey: "9876543210" } });
    expect(leads).toHaveLength(1);
    expect(leads[0]).toMatchObject({ kind: "LEAD", status: "NEW", createdById: null, interest: "Price?", name: "Priya" });

    // Meta delivers the same message again, and they send another one: no second lead.
    const r2 = await receive([
      { id: "wamid.1", from: "919876543210", text: "Price?" },
      { id: "wamid.2", from: "919876543210", text: "Hello?" },
    ]);
    expect(r2).toEqual({ saved: 1, duplicates: 1, leadsAdded: 0 });
    expect(await prisma.customerContact.count()).toBe(2);
    expect(await prisma.enquiry.count()).toBe(1);
  });

  it("first contact decides the source: a walk-in who later messages from an ad stays a walk-in", async () => {
    await bill("9876543210", "Priya");
    await receive([{ id: "wamid.1", from: "919876543210", name: "Priya WA", ad: { id: "AD1", headline: "Wig sale" } }]);
    const c = (await customer("9876543210"))!;
    expect(c.source).toBe("WALK_IN");
    // Staff typed the name on the bill; the WhatsApp profile name doesn't replace it.
    expect(c.name).toBe("Priya");
    // A known customer is not added to the call list.
    expect(await prisma.enquiry.count({ where: { kind: "LEAD" } })).toBe(0);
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

/* ---------- customers from bills and calls ---------- */

describe("customers are recorded by themselves", () => {
  it("a bill with a phone makes a walk-in customer; the bill screen's answer is used for a new number", async () => {
    await bill("98765 43210", "Priya");
    await bill("9123456789", "Asha", { customerSource: "INSTAGRAM" });
    await bill(undefined, "No phone");
    expect(await prisma.customer.count()).toBe(2);
    expect((await customer("9876543210"))!.source).toBe("WALK_IN");
    expect((await customer("9123456789"))!.source).toBe("INSTAGRAM");
  });

  it("an ad lead who comes keeps the ad as source; the bill's name and number win", async () => {
    await receive([{ id: "w1", from: "919876543210", name: "priya123" }]);
    const first = (await customer("9876543210"))!.firstContactAt;
    await bill("9876543210", "Priya Sharma", { customerSource: "WALK_IN" });
    const c = (await customer("9876543210"))!;
    expect(c).toMatchObject({ source: "WHATSAPP_ORGANIC", name: "Priya Sharma", phone: "9876543210" });
    expect(c.firstContactAt).toEqual(first);
    // The WhatsApp lead closed as visited.
    expect((await prisma.enquiry.findFirstOrThrow({ where: { phoneKey: "9876543210" } })).status).toBe("VISITED");
  });

  it("numbers pasted on Calls become customers with the picked source", async () => {
    await addNumbers(addNumbersSchema.parse({ numbers: "9876543210\n9123456789", source: "JUSTDIAL" }), manager);
    expect((await prisma.customer.findMany()).map((c) => c.source)).toEqual(["JUSTDIAL", "JUSTDIAL"]);
  });

  it("the bill screen learns whether the number is new", async () => {
    expect((await getCustomerHistory("9876543210")).customer).toBeNull();
    await bill("9876543210", "Priya");
    expect((await getCustomerHistory("9876543210")).customer).toMatchObject({ name: "Priya", source: "WALK_IN" });
  });
});

/* ---------- list, profile, edits ---------- */

describe("customers list and page", () => {
  it("filters: owes money, messaged but never came, search by name, phone or tag, source", async () => {
    await bill("9876543210", "Priya", { payLater: true, paidNow: "200" });
    await bill("9123456789", "Asha");
    await receive([{ id: "w1", from: "919000000001", name: "Ravi", ad: { id: "AD1", headline: "Sale" } }]);
    await updateCustomer("9123456789", customerEditSchema.parse({ name: "Asha", source: "WALK_IN", tags: ["VIP"] }), manager);

    const ids = async (p: Parameters<typeof listCustomers>[0], actor = owner) => (await listCustomers(p, actor)).items.map((c) => c.phoneKey).sort();
    expect(await ids({})).toHaveLength(3);
    expect(await ids({ view: "owes" })).toEqual(["9876543210"]);
    expect(await ids({ view: "never" })).toEqual(["9000000001"]);
    expect(await ids({ search: "pri" })).toEqual(["9876543210"]);
    expect(await ids({ search: "91234" })).toEqual(["9123456789"]);
    expect(await ids({ search: "vip" })).toEqual(["9123456789"]);
    expect(await ids({ source: "WHATSAPP_AD" })).toEqual(["9000000001"]);
    expect(await ids({ tag: "VIP" })).toEqual(["9123456789"]);

    const priya = (await listCustomers({ search: "Priya" }, owner)).items[0];
    expect(priya).toMatchObject({ visits: 1, spent: "1000.00", owes: "800.00" });
    // Spending totals are owner-only; what they owe is for everyone.
    const asManager = (await listCustomers({ search: "Priya" }, manager)).items[0];
    expect(asManager).toMatchObject({ spent: null, owes: "800.00" });
  });

  it("lists customers due for servicing and those not seen for 60+ days", async () => {
    const owner2 = owner;
    const wigs = await createCategoryRow("Wig");
    await setCategoryNeedsService(wigs.id, true, owner2);
    const wig = await createProduct(productCreateSchema.parse({ name: "Lace Wig", categoryId: wigs.id, startingQuantity: 5, sellingPrice: "9000" }), owner2);
    await createBill(billCreateSchema.parse({ items: [{ kind: "PRODUCT", productId: wig.id, quantity: 1, unitPrice: "9000" }], customerName: "Priya", customerPhone: "9876543210" }), manager);
    await bill("9123456789", "Asha");
    // 70 days pass.
    await prisma.$executeRawUnsafe(`UPDATE "Bill" SET "createdAt" = "createdAt" - interval '70 days'`);
    await prisma.$executeRawUnsafe(`UPDATE "Enquiry" SET "nextCallOn" = "nextCallOn" - interval '70 days', "cycleStart" = "cycleStart" - interval '70 days'`);

    const due = (await listCustomers({ view: "due" }, manager)).items;
    expect(due.map((c) => c.phoneKey)).toEqual(["9876543210"]);
    expect(due[0].due).toMatchObject({ kind: "SERVICE", product: "Lace Wig" });
    expect((await listCustomers({ view: "lost" }, manager)).items.map((c) => c.phoneKey).sort()).toEqual(["9123456789", "9876543210"]);
    expect(await customerViewCounts(manager)).toEqual({ due: 1, owes: 0, lost: 2 });
  });

  it("the customer page puts messages, bills, payments and calls on one timeline, newest first", async () => {
    await receive([{ id: "w1", from: "919876543210", name: "Priya", text: "Hi there", at: addDaysInZone(new Date(), -2) }]);
    await bill("9876543210", "Priya");
    const p = (await getCustomerProfile("9876543210", owner))!;
    expect(p).toMatchObject({ source: "WHATSAPP_ORGANIC", visits: 1, spent: "1000.00", averageBill: "1000.00", owes: "0.00", messages: 1 });
    expect(p.timeline.map((e) => e.type)).toEqual(["bill", "added", "message"]);
    expect(p.timeline.find((e) => e.type === "message")).toMatchObject({ text: "Hi there" });
    expect(await getCustomerProfile("0000000000", owner)).toBeNull();
    // Manager: no money on the page.
    const m = (await getCustomerProfile("9876543210", manager))!;
    expect(m.spent).toBeNull();
    expect(m.timeline.find((e) => e.type === "bill")).toMatchObject({ total: null });
  });

  it("adds a customer by hand once, edits details, and only the owner can delete", async () => {
    const input = customerCreateSchema.parse({ phone: "98765 43210", name: "Priya", source: "REFERRAL", tags: [" VIP ", "VIP", "wig"], notes: "Likes curls" });
    await createCustomer(input, manager);
    await expect(createCustomer(input, manager)).rejects.toThrow(/already a customer/);
    expect(await customer("9876543210")).toMatchObject({ tags: ["VIP", "wig"], source: "REFERRAL", notes: "Likes curls" });

    await updateCustomer("9876543210", customerEditSchema.parse({ name: "Priya S", source: "INSTAGRAM", tags: [] }), manager);
    expect(await customer("9876543210")).toMatchObject({ name: "Priya S", source: "INSTAGRAM", tags: [] });

    await receive([{ id: "w1", from: "919876543210" }]);
    await expect(deleteCustomer("9876543210", manager)).rejects.toThrow(/Only the owner/);
    await deleteCustomer("9876543210", owner);
    expect(await customer("9876543210")).toBeNull();
    expect(await prisma.customerContact.count()).toBe(0);
  });
});

/* ---------- WhatsApp reminders ---------- */

describe("servicing reminders sent on WhatsApp", () => {
  async function sellWig() {
    const wigs = await createCategoryRow("Wig");
    await setCategoryNeedsService(wigs.id, true, owner);
    const wig = await createProduct(productCreateSchema.parse({ name: "Lace Wig", categoryId: wigs.id, startingQuantity: 5, sellingPrice: "9000" }), owner);
    await createBill(billCreateSchema.parse({ items: [{ kind: "PRODUCT", productId: wig.id, quantity: 1, unitPrice: "9000" }], customerName: "Priya", customerPhone: "9876543210" }), manager);
    return prisma.enquiry.findFirstOrThrow({ where: { kind: "SERVICE" } });
  }

  it("notes the message and calls again in 2 days; a later due date is kept", async () => {
    const card = await sellWig();
    // Due in 25 days: sending early keeps the due date.
    const early = await logWhatsappSent(card.id, manager);
    expect(early.calls[0].result).toBe("WHATSAPP_SENT");
    expect(new Date(early.nextCallOn!)).toEqual(card.nextCallOn);

    // Now it is due today.
    await prisma.enquiry.update({ where: { id: card.id }, data: { nextCallOn: startOfDayInZone(new Date()) } });
    const sent = await logWhatsappSent(card.id, manager);
    expect(sent.status).toBe("CALL_BACK");
    expect(new Date(sent.nextCallOn!)).toEqual(addDaysInZone(startOfDayInZone(new Date()), 2));
    expect(sent.calls).toHaveLength(2);
  });

  it("today's round lists due reminders and drops the ones already messaged today", async () => {
    const card = await sellWig();
    await prisma.enquiry.update({ where: { id: card.id }, data: { nextCallOn: startOfDayInZone(new Date()) } });
    await addNumbers(addNumbersSchema.parse({ numbers: "9123456789" }), manager); // a lead: not part of the round
    expect((await listDueReminders(manager)).map((e) => e.id)).toEqual([card.id]);
    await logWhatsappSent(card.id, manager);
    expect(await listDueReminders(manager)).toEqual([]);
  });

  it("someone who said they are coming keeps that day", async () => {
    const card = await sellWig();
    const in5 = addDaysInZone(startOfDayInZone(new Date()), 5);
    await prisma.enquiry.update({ where: { id: card.id }, data: { status: "COMING", comingOn: in5, nextCallOn: null } });
    const sent = await logWhatsappSent(card.id, manager);
    expect(sent).toMatchObject({ status: "COMING", comingOn: in5.toISOString() });
  });
});

/* ---------- messages ---------- */

describe("message texts", () => {
  it("fills placeholders and builds a wa.me link with the text", () => {
    const text = fillMessage(DEFAULT_MESSAGES.service, { name: "Priya", product: "Lace Wig", dueOn: "2026-12-05T00:00:00.000Z", shop: "Blue Heaven" });
    expect(text).toContain("Hi Priya, your Lace Wig from Blue Heaven is due for servicing on 05 Dec 2026");
    expect(fillMessage("Hi {name}, {amount} due", { shop: "X", amount: "800.00" })).toBe("Hi there, ₹800 due");
    expect(whatsappMessageLink("98765 43210", "Hi & bye")).toBe("https://wa.me/919876543210?text=Hi%20%26%20bye");
  });

  it("the owner's wording is kept; an empty box goes back to the built-in one", async () => {
    await setMessageTemplates({ service: "Servicing {name}", replace: null, missYou: DEFAULT_MESSAGES.missYou, payment: null }, owner.id);
    const { templates, custom } = await getMessageTemplates();
    expect(templates.service).toBe("Servicing {name}");
    expect(templates.replace).toBe(DEFAULT_MESSAGES.replace);
    expect(custom).toEqual({ service: true, replace: false, missYou: false, payment: false });
  });
});

/* ---------- marketing report ---------- */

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
      notCalled: 2,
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
  it("labels an ad lead with its ad and a typed-in number with its source", async () => {
    await receive([{ id: "c1", from: "919000000021", text: "Price of wig?", ad: { id: "AD1", headline: "Wig sale" } }]);
    await addNumbers(addNumbersSchema.parse({ numbers: "9000000022", source: "JUSTDIAL" }), manager);
    const { items } = await listEnquiries({ tab: "today" }, manager);
    const byPhone = Object.fromEntries(items.map((e) => [phoneKeyOf(e.phone), e]));
    expect(byPhone["9000000021"]).toMatchObject({ source: "WHATSAPP_AD", adHeadline: "Wig sale", interest: "Price of wig?", createdByName: "WhatsApp" });
    expect(byPhone["9000000022"]).toMatchObject({ source: "JUSTDIAL", adHeadline: null });
  });
});
