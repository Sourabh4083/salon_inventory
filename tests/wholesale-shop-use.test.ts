import { beforeEach, describe, expect, it } from "vitest";
import { prisma } from "@/lib/db";
import { cancelBill, createBill, getSalesReport, listBills, updateBill } from "@/lib/services/billing";
import { getOpenBill, saveOpenBill } from "@/lib/services/open-bills";
import { createProduct, deleteProduct, findProductByCode, getPricingSummary, getProduct, listProducts, movementForViewer, updateProduct, updateProductPrices } from "@/lib/services/products";
import { getShopUse, listMovements, recordSale, recordShopUse, undoShopUse } from "@/lib/services/inventory";
import { getProfitReport } from "@/lib/services/profit";
import { addPastBuyers } from "@/lib/services/service-reminders";
import { billCreateSchema, billUpdateSchema, openBillSchema, productCreateSchema, productPricesSchema, productUpdateSchema, saleSchema } from "@/lib/validation/schemas";
import { endOfDay, startOfDay } from "@/lib/dates";
import type { SessionUser } from "@/lib/auth/session";
import { seedBasics } from "./helpers";

let owner: SessionUser;
let manager: SessionUser;
let categoryId = "";
const PHONE = "9876543210";
const today = () => ({ from: startOfDay(new Date()), to: endOfDay(new Date()) });

beforeEach(async () => {
  const s = await seedBasics();
  owner = s.owner;
  manager = s.manager;
  categoryId = s.category.id;
});

const input = (over: Record<string, unknown> = {}) => ({ name: "Wig", categoryId, costPrice: "400", sellingPrice: "600", wholesalePrice: "500", startingQuantity: 10, ...over });
const make = (over: Record<string, unknown> = {}, actor = owner) => createProduct(productCreateSchema.parse(input(over)), actor);
const bill = (productId: string, over: Record<string, unknown> = {}) =>
  billCreateSchema.parse({ items: [{ kind: "PRODUCT", productId, quantity: 1, unitPrice: "500" }], customerName: "Asha", customerPhone: PHONE, wholesale: true, ...over });
const edit = (billId: string, productId: string, over: Record<string, unknown> = {}) =>
  billUpdateSchema.parse({ ...bill(productId), billId, notes: "", billedAt: "2026-06-10T12:00", ...over });
const openReminders = () => prisma.enquiry.count({ where: { kind: { in: ["SERVICE", "REPLACE"] }, status: "CALL_BACK" } });

describe("wholesale", () => {
  it("saves the wholesale price; only the owner can set or change it", async () => {
    const p = await make();
    expect(p.wholesalePrice).toBe("500");
    expect((await make({ name: "By manager" }, manager)).wholesalePrice).toBeNull();
    await updateProduct(p.id, productUpdateSchema.parse(input({ wholesalePrice: "1", shopUseOnly: true })), manager);
    expect(await prisma.product.findUniqueOrThrow({ where: { id: p.id } }).then((x) => [x.wholesalePrice?.toString(), x.shopUseOnly])).toEqual(["500", false]);
    const priced = await updateProductPrices(p.id, productPricesSchema.parse({ costPrice: "400", sellingPrice: "600", wholesalePrice: "480" }), owner);
    expect(priced.wholesalePrice).toBe("480");
  });

  it("marks the bill, filters the list and totals it apart from normal sales", async () => {
    const p = await make();
    const w = await createBill(bill(p.id), manager);
    expect(w.wholesale).toBe(true);
    const normal = await createBill(bill(p.id, { wholesale: undefined, items: [{ kind: "PRODUCT", productId: p.id, quantity: 1, unitPrice: "600" }] }), manager);
    expect(normal.wholesale).toBe(false);
    expect((await listBills({ wholesale: true })).items.map((b) => b.id)).toEqual([w.id]);
    expect((await listBills({})).total).toBe(2);
    expect(await getSalesReport(today())).toMatchObject({ revenue: "1100.00", wholesaleRevenue: "500.00", wholesaleCount: 1 });
    await cancelBill({ billId: w.id, reason: "mistake" }, owner);
    expect(await getSalesReport(today())).toMatchObject({ wholesaleRevenue: "0.00", wholesaleCount: 0 });
  });

  it("is kept on an open bill, with today's prices on its lines", async () => {
    const p = await make();
    const e = await prisma.employee.create({ data: { name: "Ritu", joinedAt: new Date() } });
    const line = { kind: "PRODUCT" as const, productId: p.id, name: p.name, quantity: 1, unitPrice: "500" };
    const o = await saveOpenBill(openBillSchema.parse({ wholesale: true, employeeIds: [e.id], items: [line] }), manager);
    expect(await getOpenBill(o.id)).toMatchObject({ wholesale: true, lines: [{ sellingPrice: "600", wholesalePrice: "500", available: 10 }] });
    await updateProduct(p.id, productUpdateSchema.parse(input({ shopUseOnly: true })), owner);
    expect((await getOpenBill(o.id))!.lines).toEqual([]);
  });

  it("starts no reminders, and editing the bill type adds or removes them", async () => {
    await prisma.category.update({ where: { id: categoryId }, data: { needsService: true } });
    const p = await make();
    const b = await createBill(bill(p.id), manager);
    expect(await openReminders()).toBe(0);
    expect((await updateBill(edit(b.id, p.id, { wholesale: false }), owner)).wholesale).toBe(false);
    expect(await openReminders()).toBe(1);
    expect((await updateBill(edit(b.id, p.id), owner)).wholesale).toBe(true);
    expect(await openReminders()).toBe(0);
  });

  it("does not count as a servicing visit, nor as a past purchase", async () => {
    await prisma.category.update({ where: { id: categoryId }, data: { needsService: true } });
    const wig = await make();
    const other = await prisma.category.create({ data: { name: "Other" } });
    const glue = await make({ name: "Glue", categoryId: other.id });
    const own = await createBill(bill(wig.id, { wholesale: false }), manager);
    const old = new Date(Date.now() - 20 * 86_400_000);
    await prisma.bill.update({ where: { id: own.id }, data: { createdAt: old } });
    await prisma.enquiry.updateMany({ data: { cycleStart: old } });
    await createBill(bill(glue.id), manager);
    expect(await prisma.enquiry.count({ where: { status: "VISITED" } })).toBe(0);

    await createBill(bill(wig.id, { customerPhone: "9000000001" }), manager);
    expect(await prisma.$transaction((tx) => addPastBuyers(tx, owner.id))).toBe(0);
    expect(await openReminders()).toBe(1);
  });
});

describe("products only for shop use", () => {
  it("cannot be billed, but stay in stock and order lists", async () => {
    const p = await make({ name: "Towel", barcode: "890", shopUseOnly: true });
    await expect(createBill(bill(p.id), manager)).rejects.toThrow(/only for shop use/);
    expect((await listProducts({ search: "Towel", sellableOnly: true })).total).toBe(0);
    expect((await listProducts({ search: "Towel" })).total).toBe(1);
    expect((await findProductByCode("890"))?.shopUseOnly).toBe(true);
    expect((await make({ name: "Gloves", shopUseOnly: true }, manager)).shopUseOnly).toBe(true);
  });

  it("an old bill keeps its line, but more can't be added", async () => {
    const p = await make();
    const b = await createBill(bill(p.id), manager);
    await updateProduct(p.id, productUpdateSchema.parse(input({ shopUseOnly: true })), owner);
    await updateBill(edit(b.id, p.id), owner);
    await expect(updateBill(edit(b.id, p.id, { items: [{ kind: "PRODUCT", productId: p.id, quantity: 2, unitPrice: "500" }] }), owner)).rejects.toThrow(/only for shop use/);
  });

  it("are not missing a selling price and don't lower the potential profit", async () => {
    await make();
    await make({ name: "Towel", shopUseOnly: true, sellingPrice: "", wholesalePrice: "", costPrice: "50" });
    expect(await getPricingSummary()).toMatchObject({ missingSelling: 0, stockAtCost: "4500.00", potentialProfit: "2000.00" });
  });
});

describe("used in shop", () => {
  it("counts the cost of that moment in money spent; other reductions don't", async () => {
    const p = await make();
    await recordShopUse({ productId: p.id, quantity: 2, note: "wash" }, manager);
    await recordSale({ productId: p.id, quantity: 1 }, manager);
    await updateProductPrices(p.id, productPricesSchema.parse({ costPrice: "900", sellingPrice: "1000" }), owner);
    const r = await getProfitReport(today());
    expect(r).toMatchObject({ spent: "800.00", profit: "-800.00", productCost: "0.00" });
    expect(r.shopUse).toMatchObject({ total: "800.00", units: 2, uncostedUnits: 0, items: [{ name: "Wig", quantity: 2, cost: "800.00", usedBy: manager.name, note: "wash" }] });
    expect((await getProduct(p.id))!.quantity).toBe(7);
  });

  it("warns about units with no cost price, and stock can't go below zero", async () => {
    const p = await make({ costPrice: "", startingQuantity: 1 });
    await recordShopUse({ productId: p.id, quantity: 1 }, manager);
    expect(await getShopUse(today())).toMatchObject({ total: "0.00", uncostedUnits: 1 });
    await expect(recordShopUse({ productId: p.id, quantity: 1 }, manager)).rejects.toThrow(/out of stock/i);
  });

  it("is undone by the owner only, and only once even when tapped twice", async () => {
    const p = await make();
    const { movement } = await recordShopUse({ productId: p.id, quantity: 3 }, manager);
    expect(movementForViewer(movement, "MANAGER").unitCost).toBeNull();
    await expect(undoShopUse(movement.id, manager)).rejects.toThrow(/owner/);
    const tries = await Promise.allSettled([undoShopUse(movement.id, owner), undoShopUse(movement.id, owner)]);
    expect(tries.filter((t) => t.status === "fulfilled")).toHaveLength(1);
    expect((await prisma.product.findUniqueOrThrow({ where: { id: p.id } })).quantity).toBe(10);
    expect((await getProfitReport(today())).spent).toBe("0.00");
    expect((await listMovements({ type: "SHOP_USE" })).items[0].undone).toBe(true);
  });

  it("can't undo an ordinary movement, and a used product can't be deleted out of past profit", async () => {
    const p = await make();
    const { movement } = await recordSale({ productId: p.id, quantity: 1 }, owner);
    await expect(undoShopUse(movement.id, owner)).rejects.toThrow(/not found/i);
    const used = await recordShopUse({ productId: p.id, quantity: 1 }, owner);
    await expect(deleteProduct(p.id, owner)).rejects.toThrow(/Archive it instead/);
    await undoShopUse(used.movement.id, owner);
    await deleteProduct(p.id, owner);
  });

  it("a reduction with no reason given stays an ordinary one", () => {
    expect(saleSchema.parse({ productId: "x", quantity: 1 }).reason).toBe("OTHER");
  });
});
