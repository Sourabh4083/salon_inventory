import { beforeEach, describe, expect, it } from "vitest";
import { prisma } from "@/lib/db";
import { createProduct, setCategoryNeedsService } from "@/lib/services/products";
import { createBill } from "@/lib/services/billing";
import { countDueCustomers, deleteCustomer, getCustomerProfile, listCustomers, markCustomerMessageSent, updateCustomer } from "@/lib/services/customers";
import { logReminderSent } from "@/lib/services/service-reminders";
import { setOffers } from "@/lib/services/broadcasts";
import { addNumbers, rollOverDueReplacements } from "@/lib/services/enquiries";
import { DEFAULT_MESSAGES, fillMessage } from "@/lib/customer-messages";
import { addNumbersSchema, billCreateSchema, customerEditSchema, productCreateSchema } from "@/lib/validation/schemas";
import { addDaysInZone, addMonthsInZone, startOfDayInZone } from "@/lib/timezone";
import { createCategoryRow, seedBasics } from "./helpers";
import type { SessionUser } from "@/lib/auth/session";

let owner: SessionUser;
let manager: SessionUser;
let wigId: string;
let glueId: string;
let wigCat: string;

const PHONE = "98765 43210";
const KEY = "9876543210";

beforeEach(async () => {
  const s = await seedBasics();
  owner = s.owner;
  manager = s.manager;
  const wigs = await createCategoryRow("Wig");
  wigCat = wigs.id;
  await setCategoryNeedsService(wigs.id, true, owner);
  wigId = (await createProduct(productCreateSchema.parse({ name: "Lace Wig", categoryId: wigs.id, startingQuantity: 20, sellingPrice: "9000" }), owner)).id;
  glueId = (await createProduct(productCreateSchema.parse({ name: "Glue", categoryId: s.category.id, startingQuantity: 50, sellingPrice: "300" }), owner)).id;
});

function sell(productId: string, phone: string | undefined = PHONE, name = "Priya") {
  return createBill(
    billCreateSchema.parse({ items: [{ kind: "PRODUCT", productId, quantity: 1, unitPrice: "100" }], customerName: name, customerPhone: phone }),
    manager,
  );
}

/** Pretends `days` have passed: every bill, reminder and sent-message date moves back. */
async function passDays(days: number) {
  const i = `interval '${days} days'`;
  await prisma.$executeRawUnsafe(`UPDATE "Bill" SET "createdAt" = "createdAt" - ${i}`);
  await prisma.$executeRawUnsafe(`UPDATE "Customer" SET "firstContactAt" = "firstContactAt" - ${i}`);
  await prisma.$executeRawUnsafe(
    `UPDATE "Enquiry" SET "cycleStart" = "cycleStart" - ${i}, "nextCallOn" = "nextCallOn" - ${i}, "visitedAt" = "visitedAt" - ${i}, "createdAt" = "createdAt" - ${i}`,
  );
  await prisma.$executeRawUnsafe(`UPDATE "EnquiryCall" SET "calledAt" = "calledAt" - ${i}, "followUpOn" = "followUpOn" - ${i}`);
}

const due = async () => (await listCustomers({ view: "due" }, manager)).items;
const profile = async () => (await getCustomerProfile(KEY, manager))!;
const edit = (servicesElsewhere: boolean) => updateCustomer(KEY, customerEditSchema.parse({ name: "Priya", servicesElsewhere }), manager);

describe("who is listed", () => {
  it("only numbers with a bill; a number only on Calls is not a customer here", async () => {
    await addNumbers(addNumbersSchema.parse({ numbers: "91234 56789" }), manager);
    await sell(glueId, "", "Walk-in");
    expect((await listCustomers({}, manager)).items).toHaveLength(0);

    await sell(glueId);
    const list = (await listCustomers({}, manager)).items;
    expect(list).toMatchObject([{ phoneKey: KEY, name: "Priya", visits: 1, reminder: null }]);
    expect(await getCustomerProfile("9123456789", manager)).toBeNull();
  });

  it("New this month: first bill this month", async () => {
    await sell(glueId);
    await passDays(40);
    await sell(glueId, "91111 22222", "Asha");
    expect((await listCustomers({ view: "new" }, manager)).items.map((c) => c.name)).toEqual(["Asha"]);
  });

  it("deleting forgets the details; a later bill brings the customer back", async () => {
    await sell(glueId);
    await deleteCustomer(KEY, owner);
    expect((await listCustomers({}, owner)).items).toHaveLength(0);
    await sell(glueId);
    expect((await listCustomers({}, owner)).items).toHaveLength(1);
  });
});

describe("servicing reminders", () => {
  it("is due on the servicing date, not before; the text never names the product", async () => {
    await sell(wigId);
    await passDays(24);
    expect(await due()).toHaveLength(0);
    expect((await profile()).reminder).toMatchObject({ kind: "SERVICE", isDue: false, text: "service" });

    await passDays(1);
    const [row] = await due();
    expect(row.reminder).toMatchObject({ kind: "SERVICE", isDue: true, text: "service" });
    expect(await countDueCustomers(manager)).toBe(1);
    const text = fillMessage(DEFAULT_MESSAGES.service, { name: row.name, date: row.reminder!.dueOn, shop: "Blue Heaven" });
    expect(text).toContain("wig / hair patch");
    expect(text).not.toContain("Lace Wig");
  });

  it("sent once; if they do not come the next one is due 25 days after the date it was due", async () => {
    await sell(wigId);
    await passDays(27); // sent 2 days late
    const [row] = await due();
    const dueOn = new Date(row.reminder!.dueOn!);
    const res = await logReminderSent(row.reminder!.enquiryId, manager);
    expect(res.nextOn).toBe(addDaysInZone(dueOn, 25).toISOString());
    expect(await due()).toHaveLength(0);
    await expect(logReminderSent(row.reminder!.enquiryId, manager)).rejects.toThrow(/not due yet/);

    await passDays(23);
    expect(await due()).toHaveLength(1);
    const calls = await prisma.enquiryCall.findMany({ where: { result: "WHATSAPP_SENT" } });
    expect(calls).toMatchObject([{ note: "Servicing reminder" }]);
  });

  it("a visit for servicing still closes the round; the next one is 25 days after the visit", async () => {
    await sell(wigId);
    await passDays(25);
    const visit = await sell(glueId);
    expect(await due()).toHaveLength(0);
    expect(new Date((await profile()).reminder!.dueOn!)).toEqual(addDaysInZone(new Date(visit.createdAt), 25));
  });

  it("the last servicing text before 9 months hands over to the replacement date", async () => {
    const sale = await sell(wigId);
    await passDays(260);
    const [svc] = await prisma.enquiry.findMany({ where: { kind: "SERVICE" } });
    await prisma.enquiry.update({ where: { id: svc.id }, data: { nextCallOn: new Date() } });
    await logReminderSent(svc.id, manager);
    const after = await prisma.enquiry.findUniqueOrThrow({ where: { id: svc.id } });
    expect(after.kind).toBe("REPLACE");
    expect(after.nextCallOn).toEqual(addMonthsInZone(new Date((await prisma.bill.findUniqueOrThrow({ where: { id: sale.id } })).createdAt), 9));
  });
});

describe("gets servicing done elsewhere", () => {
  it("stops servicing reminders; the replacement still comes", async () => {
    const sale = await sell(wigId);
    await passDays(25);
    expect(await due()).toHaveLength(1);
    await edit(true);
    expect(await due()).toHaveLength(0);
    const r = (await profile()).reminder!;
    expect(r.kind).toBe("REPLACE");
    const bought = (await prisma.bill.findUniqueOrThrow({ where: { id: sale.id } })).createdAt;
    expect(r.dueOn).toBe(addMonthsInZone(bought, 9).toISOString());
  });

  it("a new wig bill for such a customer starts only the replacement reminder", async () => {
    await sell(glueId);
    await edit(true);
    const sale = await sell(wigId);
    const [e] = await prisma.enquiry.findMany({ where: { kind: { in: ["SERVICE", "REPLACE"] } } });
    expect(e.kind).toBe("REPLACE");
    expect(e.nextCallOn).toEqual(addMonthsInZone(new Date(sale.createdAt), 9));
  });

  it("switched off: the next servicing reminder is 25 days from that day", async () => {
    await sell(wigId);
    await edit(true);
    await passDays(10);
    await edit(false);
    const r = (await profile()).reminder!;
    expect(r.kind).toBe("SERVICE");
    expect(new Date(r.dueOn!).getTime()).toBeGreaterThan(addDaysInZone(startOfDayInZone(new Date()), 24).getTime());
    expect(new Date(r.dueOn!).getTime()).toBeLessThanOrEqual(addDaysInZone(new Date(), 25).getTime());
  });
});

describe("replacement reminders", () => {
  it("at 9 months, then once more 15 days later, then nothing until a new purchase", async () => {
    await sell(wigId);
    await edit(true);
    await passDays(280);
    await rollOverDueReplacements();

    const [first] = await due();
    expect(first.reminder).toMatchObject({ kind: "REPLACE", text: "replace", isDue: true });
    const sent = await logReminderSent(first.reminder!.enquiryId, manager);
    expect(new Date(sent.nextOn!).getTime()).toBeGreaterThan(addDaysInZone(new Date(), 14).getTime());
    expect(await due()).toHaveLength(0);

    await passDays(15);
    const [second] = await due();
    expect(second.reminder).toMatchObject({ kind: "REPLACE", text: "replaceAgain" });
    expect((await logReminderSent(second.reminder!.enquiryId, manager)).nextOn).toBeNull();
    expect(await due()).toHaveLength(0);
    expect((await profile()).reminder).toMatchObject({ finished: true, dueOn: null, isDue: false });

    await passDays(60);
    expect(await due()).toHaveLength(0);
    await sell(wigId);
    expect((await profile()).reminder).toMatchObject({ kind: "REPLACE", finished: false });
  });

  it("the servicing round rolls into the replacement at 9 months", async () => {
    await sell(wigId);
    await passDays(280);
    expect(await rollOverDueReplacements()).toBe(1);
    const [row] = await due();
    expect(row.reminder).toMatchObject({ kind: "REPLACE", text: "replace" });
  });
});

describe("payment and we-miss-you texts", () => {
  it("can be sent any time; the last time is remembered", async () => {
    await sell(glueId);
    expect((await profile()).paymentMsgAt).toBeNull();
    await markCustomerMessageSent(KEY, "payment", manager);
    await markCustomerMessageSent(KEY, "missYou", manager);
    await markCustomerMessageSent(KEY, "payment", manager);
    const p = await profile();
    expect(p.paymentMsgAt).not.toBeNull();
    expect(p.missYouMsgAt).not.toBeNull();
  });
});

describe("a customer who asked to stop messages", () => {
  it("gets no reminder: out of the Due list, refused by the server, date kept until messages are on again", async () => {
    await sell(wigId);
    await passDays(25);
    const { enquiryId, dueOn } = (await profile()).reminder!;
    await setOffers(KEY, false, manager);
    expect(await due()).toHaveLength(0);
    expect(await countDueCustomers(manager)).toBe(0);
    await expect(logReminderSent(enquiryId, manager)).rejects.toThrow(/asked to stop messages/);
    expect(await prisma.enquiryCall.count()).toBe(0);
    expect((await listCustomers({}, manager)).items).toMatchObject([{ messagesStopped: true, reminder: { isDue: true, dueOn } }]);

    await setOffers(KEY, true, manager);
    expect(await due()).toMatchObject([{ messagesStopped: false }]);
    await logReminderSent(enquiryId, manager);
  });

  it("gets no replacement reminder", async () => {
    await sell(wigId);
    await passDays(280);
    await rollOverDueReplacements();
    const { enquiryId, kind } = (await profile()).reminder!;
    expect(kind).toBe("REPLACE");
    await setOffers(KEY, false, manager);
    expect(await due()).toHaveLength(0);
    await expect(logReminderSent(enquiryId, manager)).rejects.toThrow(/asked to stop messages/);
  });

  it.each(["payment", "missYou"] as const)("gets no %s text", async (kind) => {
    await sell(glueId);
    await setOffers(KEY, false, manager);
    await expect(markCustomerMessageSent(KEY, kind, manager)).rejects.toThrow(/asked to stop messages/);
    expect(await profile()).toMatchObject({ messagesStopped: true, paymentMsgAt: null, missYouMsgAt: null });
  });
});

describe("Needs servicing switch in Settings", () => {
  const card = () => prisma.enquiry.findFirst({ where: { phoneKey: KEY, kind: { in: ["SERVICE", "REPLACE"] } }, orderBy: { createdAt: "desc" } });
  const today = () => startOfDayInZone(new Date());

  it("turning off stops every reminder, also one already sent; turning on again brings it back", async () => {
    const bill = await sell(wigId);
    await passDays(25);
    await logReminderSent((await card())!.id, manager);
    await passDays(25);
    expect(await due()).toHaveLength(1);

    const off = await setCategoryNeedsService(wigCat, false, owner);
    expect(off.removedCalls).toBe(1);
    expect(await card()).toMatchObject({ status: "STOPPED", nextCallOn: null });
    expect(await due()).toHaveLength(0);
    expect((await profile()).reminder).toBeNull();
    expect((await profile()).timeline.some((t) => t.type === "call")).toBe(true); // the sent text stays in history

    const on = await setCategoryNeedsService(wigCat, true, owner);
    expect(on.addedReminders).toBe(1);
    // 50 days after buying: the 50-day servicing date is today
    expect(await card()).toMatchObject({ kind: "SERVICE", status: "CALL_BACK", sourceBillId: bill.id, nextCallOn: today() });
    expect(await due()).toHaveLength(1);
  });

  it("turning on adds past buyers: a missed 25-day date is due now with that date; counted from their last visit", async () => {
    await setCategoryNeedsService(wigCat, false, owner);
    await sell(wigId);
    await passDays(60);
    expect(await card()).toBeNull();

    await setCategoryNeedsService(wigCat, true, owner);
    // 60 days after buying: the 25- and 50-day dates went by -> due now, dated 10 days ago
    expect(await card()).toMatchObject({ kind: "SERVICE", nextCallOn: addDaysInZone(today(), -10) });
    const [row] = await due();
    expect(row.reminder).toMatchObject({ kind: "SERVICE", isDue: true, dueOn: addDaysInZone(today(), -10).toISOString() });
    // sent: the next one is 25 days after the missed date
    await logReminderSent((await card())!.id, manager);
    expect(await card()).toMatchObject({ nextCallOn: addDaysInZone(today(), 15) });

    await prisma.enquiry.deleteMany();
    await sell(glueId); // a visit today
    await passDays(10);
    await setCategoryNeedsService(wigCat, false, owner);
    await setCategoryNeedsService(wigCat, true, owner);
    expect(await card()).toMatchObject({ kind: "SERVICE", nextCallOn: addDaysInZone(today(), 15) });
  });

  it("a wig 9 months old gets the replacement now; older than 9 months + 15 days is skipped", async () => {
    await setCategoryNeedsService(wigCat, false, owner);
    await sell(wigId);
    await passDays(280); // about 9 months and a week
    await setCategoryNeedsService(wigCat, true, owner);
    expect(await card()).toMatchObject({ kind: "REPLACE", nextCallOn: today() });
    expect((await due())[0].reminder).toMatchObject({ kind: "REPLACE", text: "replace", isDue: true });

    await prisma.enquiry.deleteMany();
    await setCategoryNeedsService(wigCat, false, owner);
    await passDays(20);
    await setCategoryNeedsService(wigCat, true, owner);
    expect(await card()).toBeNull();
  });

  it("a buyer from less than 25 days ago is due on their first date", async () => {
    await setCategoryNeedsService(wigCat, false, owner);
    await sell(wigId);
    await passDays(10);
    await setCategoryNeedsService(wigCat, true, owner);
    expect(await card()).toMatchObject({ kind: "SERVICE", nextCallOn: addDaysInZone(today(), 15) });
    expect(await due()).toHaveLength(0);
  });

  it("does not add again when a reminder is going, the round is finished, or for other products", async () => {
    await sell(wigId);
    await sell(glueId, "91111 22222", "Asha");
    const other = await createCategoryRow("Tape");
    expect((await setCategoryNeedsService(other.id, true, owner)).addedReminders).toBe(0);
    expect(await prisma.enquiry.count()).toBe(1);

    await prisma.enquiry.updateMany({ data: { status: "FINISHED", nextCallOn: null } });
    await setCategoryNeedsService(wigCat, false, owner);
    expect((await setCategoryNeedsService(wigCat, true, owner)).addedReminders).toBe(0);
  });

  it("someone who gets servicing done elsewhere only gets the replacement", async () => {
    await sell(wigId);
    await edit(true);
    await setCategoryNeedsService(wigCat, false, owner);
    await setCategoryNeedsService(wigCat, true, owner);
    expect(await prisma.enquiry.findMany({ where: { status: "CALL_BACK" } })).toMatchObject([{ kind: "REPLACE" }]);
  });
});
