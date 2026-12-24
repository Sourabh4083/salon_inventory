import { prisma } from "@/lib/db";
import type { Prisma } from "@/generated/prisma/client";
import type { MovementType, PaymentMethod } from "@/generated/prisma/enums";
import { AppError, InsufficientStockError } from "@/lib/errors";
import type { SessionUser } from "@/lib/auth/session";
import { getSettings } from "@/lib/services/settings";
import {
  movementInclude,
  productInclude,
  toMovementDTO,
  toProductDTO,
  type MovementDTO,
  type ProductDTO,
} from "@/lib/services/products";
import { PAGE_SIZE } from "@/lib/constants";
import { fromPaise, toPaise } from "@/lib/money";

export type StockChangeResult = { product: ProductDTO; movement: MovementDTO };

async function loadResult(productId: string, movementId: string): Promise<StockChangeResult> {
  const [settings, product, movement] = await Promise.all([
    getSettings(),
    prisma.product.findUniqueOrThrow({ where: { id: productId }, include: productInclude }),
    prisma.stockMovement.findUniqueOrThrow({ where: { id: movementId }, include: movementInclude }),
  ]);
  return { product: toProductDTO(product, settings.lowStockThreshold), movement: toMovementDTO(movement) };
}

/**
 * Locks the product row for the duration of the transaction so concurrent
 * changes are serialised and every movement records accurate before/after values.
 */
export async function lockProduct(tx: Prisma.TransactionClient, productId: string) {
  const rows = await tx.$queryRaw<{ id: string; quantity: number; status: string; name: string; costPrice: string | null; shopUseOnly: boolean }[]>`
    SELECT id, quantity, status, name, "costPrice"::text AS "costPrice", "shopUseOnly" FROM "Product" WHERE id = ${productId} FOR UPDATE`;
  const row = rows[0];
  if (!row) throw new AppError("Product not found.", "NOT_FOUND");
  return row;
}

/** RULE: every stock change goes through this and produces exactly one StockMovement. */
export async function applyChange(
  tx: Prisma.TransactionClient,
  args: {
    productId: string;
    type: MovementType;
    newQuantity: number;
    previousQuantity: number;
    unitCost?: string | null;
    paymentMethod?: PaymentMethod | null;
    note?: string | null;
    actorId: string;
    billId?: string | null;
    purchaseOrderId?: string | null;
  },
) {
  if (args.newQuantity < 0) throw new AppError("Stock cannot become negative.");
  await tx.product.update({
    where: { id: args.productId },
    data: { quantity: args.newQuantity, updatedById: args.actorId },
  });
  return tx.stockMovement.create({
    data: {
      productId: args.productId,
      type: args.type,
      quantityChange: args.newQuantity - args.previousQuantity,
      previousQuantity: args.previousQuantity,
      newQuantity: args.newQuantity,
      unitCost: args.unitCost ?? null,
      paymentMethod: args.paymentMethod ?? null,
      note: args.note ?? null,
      performedById: args.actorId,
      billId: args.billId ?? null,
      purchaseOrderId: args.purchaseOrderId ?? null,
    },
  });
}

/** + ADD STOCK: new material arrived. */
export async function recordStockIn(
  input: { productId: string; quantity: number; unitCost?: string | null; note?: string | null },
  actor: SessionUser,
): Promise<StockChangeResult> {
  if (!Number.isInteger(input.quantity) || input.quantity < 1) throw new AppError("Quantity must be at least 1.");
  const movement = await prisma.$transaction(async (tx) => {
    const current = await lockProduct(tx, input.productId);
    return applyChange(tx, {
      productId: current.id,
      type: "STOCK_IN",
      previousQuantity: current.quantity,
      newQuantity: current.quantity + input.quantity,
      unitCost: input.unitCost,
      note: input.note ?? "New stock received",
      actorId: actor.id,
    });
  });
  return loadResult(input.productId, movement.id);
}

/**
 * - REDUCE STOCK: stock that left without a bill (damage, expiry; shop use is recordShopUse).
 * Writes MovementType.SALE with no billId; billing writes the same type WITH one,
 * which is how the history tells a real sale from a manual reduction.
 * The availability check happens inside the transaction on a locked row, so two
 * simultaneous reductions of the last unit cannot both succeed.
 */
export function recordSale(input: TakeInput, actor: SessionUser): Promise<StockChangeResult> {
  return takeStock(input, actor, false);
}

/**
 * Stock used up in the shop. The cost price of that moment is kept on the movement, so
 * Money spent for that day doesn't move when the price changes later.
 */
export function recordShopUse(input: TakeInput, actor: SessionUser): Promise<StockChangeResult> {
  return takeStock(input, actor, true);
}

type TakeInput = { productId: string; quantity: number; note?: string | null };

async function takeStock(input: TakeInput, actor: SessionUser, shopUse: boolean): Promise<StockChangeResult> {
  if (!Number.isInteger(input.quantity) || input.quantity < 1) throw new AppError("Quantity must be at least 1.");
  const movement = await prisma.$transaction(async (tx) => {
    const current = await lockProduct(tx, input.productId);
    if (current.status !== "ACTIVE") throw new AppError("This product is archived. Restore it before changing its stock.");
    if (current.quantity < input.quantity) throw new InsufficientStockError(current.quantity);
    return applyChange(tx, {
      productId: current.id,
      type: shopUse ? "SHOP_USE" : "SALE",
      previousQuantity: current.quantity,
      newQuantity: current.quantity - input.quantity,
      unitCost: shopUse ? current.costPrice : null,
      note: input.note ?? (shopUse ? null : "Stock reduced"),
      actorId: actor.id,
    });
  });
  return loadResult(input.productId, movement.id);
}

/** Owner only: a "used in shop" entry made by mistake. Stock goes back and its cost no longer counts. */
export async function undoShopUse(movementId: string, actor: SessionUser): Promise<StockChangeResult> {
  if (actor.role !== "OWNER") throw new AppError("Only the owner can undo this.", "FORBIDDEN");
  const { productId, id } = await prisma.$transaction(async (tx) => {
    const used = await tx.stockMovement.findFirst({ where: { id: movementId, type: "SHOP_USE" }, select: { productId: true, quantityChange: true } });
    if (!used) throw new AppError("Entry not found.", "NOT_FOUND");
    const current = await lockProduct(tx, used.productId);
    // Only one of two taps finds it not yet undone.
    const { count } = await tx.stockMovement.updateMany({ where: { id: movementId, undoneAt: null }, data: { undoneAt: new Date() } });
    if (!count) throw new AppError("This was already undone.", "CONFLICT");
    return applyChange(tx, {
      productId: current.id,
      type: "ADJUSTMENT",
      previousQuantity: current.quantity,
      newQuantity: current.quantity - used.quantityChange,
      note: "Used in shop entry undone",
      actorId: actor.id,
    });
  });
  return loadResult(productId, id);
}

export type ShopUseReport = {
  /** Cost of what the shop used, where a cost price was known. */
  total: string;
  units: number;
  uncostedUnits: number;
  /** Newest first. */
  items: { id: string; productId: string; name: string; quantity: number; cost: string | null; usedAt: string; usedBy: string; note: string | null }[];
};

/** Owner: products used in the shop in a period, with what they cost. */
export async function getShopUse(range: { from: Date; to: Date }): Promise<ShopUseReport> {
  const rows = await prisma.stockMovement.findMany({
    where: { type: "SHOP_USE", undoneAt: null, createdAt: { gte: range.from, lte: range.to } },
    orderBy: { createdAt: "desc" },
    include: { product: { select: { name: true } }, performedBy: { select: { name: true } } },
  });
  let total = 0;
  let units = 0;
  let uncostedUnits = 0;
  const items = rows.map((m) => {
    const quantity = -m.quantityChange;
    const cost = m.unitCost ? toPaise(m.unitCost.toString()) * quantity : null;
    units += quantity;
    if (cost === null) uncostedUnits += quantity;
    else total += cost;
    return { id: m.id, productId: m.productId, name: m.product.name, quantity, cost: cost === null ? null : fromPaise(cost), usedAt: m.createdAt.toISOString(), usedBy: m.performedBy.name, note: m.note };
  });
  return { total: fromPaise(total), units, uncostedUnits, items };
}

/** ADJUST STOCK: set to a physically counted quantity; never silently overwrites. */
export async function adjustStock(
  input: { productId: string; newQuantity: number; reason: string },
  actor: SessionUser,
): Promise<StockChangeResult> {
  if (!Number.isInteger(input.newQuantity) || input.newQuantity < 0) {
    throw new AppError("New quantity must be zero or more.");
  }
  const movement = await prisma.$transaction(async (tx) => {
    const current = await lockProduct(tx, input.productId);
    if (current.quantity === input.newQuantity) {
      throw new AppError(`Stock is already ${current.quantity}. Nothing to adjust.`);
    }
    return applyChange(tx, {
      productId: current.id,
      type: "ADJUSTMENT",
      previousQuantity: current.quantity,
      newQuantity: input.newQuantity,
      note: input.reason,
      actorId: actor.id,
    });
  });
  return loadResult(input.productId, movement.id);
}

/* ---------- History ---------- */

export type ListMovementsParams = {
  productId?: string;
  type?: MovementType;
  page?: number;
  pageSize?: number;
};

export async function listMovements(params: ListMovementsParams = {}) {
  const page = Math.max(1, params.page ?? 1);
  const pageSize = Math.min(100, Math.max(1, params.pageSize ?? PAGE_SIZE));
  const where: Prisma.StockMovementWhereInput = {};
  if (params.productId) where.productId = params.productId;
  if (params.type) where.type = params.type;
  const [rows, total] = await Promise.all([
    prisma.stockMovement.findMany({
      where,
      orderBy: { createdAt: "desc" },
      include: movementInclude,
      skip: (page - 1) * pageSize,
      take: pageSize,
    }),
    prisma.stockMovement.count({ where }),
  ]);
  return { items: rows.map(toMovementDTO), total, page, pageSize, pageCount: Math.max(1, Math.ceil(total / pageSize)) };
}

/* ---------- Dashboard ---------- */

export type DashboardStats = {
  totalProducts: number;
  totalUnits: number;
  lowStockCount: number;
  outOfStockCount: number;
  /** What the stock on the shelf cost (quantity x cost price), where a cost price is set. */
  stockValue: string;
};

export async function getDashboardStats(): Promise<DashboardStats> {
  const settings = await getSettings();
  const t = settings.lowStockThreshold;
  const rows = await prisma.$queryRaw<
    { total_products: bigint; total_units: bigint | null; low: bigint; out: bigint; stock_value: Prisma.Decimal | null }[]
  >`
    SELECT
      COUNT(*)                                                                  AS total_products,
      COALESCE(SUM(quantity), 0)                                                AS total_units,
      COUNT(*) FILTER (WHERE quantity >= 1 AND quantity <= COALESCE("lowStockThreshold", ${t})) AS low,
      COUNT(*) FILTER (WHERE quantity <= 0)                                     AS out,
      COALESCE(SUM(quantity * "costPrice") FILTER (WHERE quantity > 0), 0)      AS stock_value
    FROM "Product"
    WHERE status = 'ACTIVE'`;
  const r = rows[0];
  return {
    totalProducts: Number(r?.total_products ?? 0),
    totalUnits: Number(r?.total_units ?? 0),
    lowStockCount: Number(r?.low ?? 0),
    outOfStockCount: Number(r?.out ?? 0),
    stockValue: fromPaise(toPaise(r?.stock_value?.toString() ?? "0")),
  };
}
