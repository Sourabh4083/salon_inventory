import { prisma } from "@/lib/db";
import { Prisma } from "@/generated/prisma/client";
import type { OrderStatus, PaymentMethod, Role } from "@/generated/prisma/enums";
import { AppError } from "@/lib/errors";
import type { SessionUser } from "@/lib/auth/session";
import { recordAudit } from "@/lib/services/audit";
import { applyChange, lockProduct } from "@/lib/services/inventory";
import { fromPaise, toPaise } from "@/lib/money";
import { lineHasCost, linePaise, priceLine } from "@/lib/order-math";
import { PAGE_SIZE } from "@/lib/constants";
import type { OrderCostsData, OrderCreateData, OrderReceiveData } from "@/lib/validation/schemas";

/* ---------- DTOs ---------- */

export type OrderItemDTO = {
  id: string;
  /** null once the product has been deleted; the line then can't be received. */
  productId: string | null;
  name: string;
  quantityOrdered: number;
  quantityReceived: number;
  pending: number;
  /** Owner-only; null for managers. */
  unitCost: string | null;
  /** Owner-only: what the line cost in all (the typed total, or unit cost × quantity). */
  lineTotal: string | null;
  /** Current shelf quantity, for context while ordering and receiving. */
  inStock: number | null;
};

export type OrderReceiptDTO = {
  id: string;
  productName: string;
  quantity: number;
  performedByName: string;
  createdAt: string;
};

export type OrderDTO = {
  id: string;
  orderNumber: string;
  status: OrderStatus;
  notes: string | null;
  createdAt: string;
  createdByName: string;
  closedAt: string | null;
  closedByName: string | null;
  closeReason: string | null;
  items: OrderItemDTO[];
  totalOrdered: number;
  totalReceived: number;
  /** Units still expected. On a CLOSED order these are the units that never came. */
  totalPending: number;
  /** Owner-only; null for managers. */
  cgst: string | null;
  sgst: string | null;
  /** Owner-only: delivery charge, paid with the order and never refunded. */
  deliveryCharge: string | null;
  /** True once the GST has been charged to cash/bank (with the order, or the first delivery on older orders). */
  gstPaid: boolean;
  /** When the order was paid for, at the time it was placed; null on older orders paid on each delivery. */
  paidAt: string | null;
  paymentMethod: PaymentMethod | null;
  /** Owner-only: items plus GST plus delivery; null for managers or when nothing has a cost. */
  totalCost: string | null;
  /**
   * Owner-only: on a paid order, what comes back for the units that never arrived (their cost plus
   * their share of the GST). On an active order it is what closing would give back; on a closed
   * one it went back to the account it was paid from on the day it was closed. Null when nothing.
   */
  refund: string | null;
  /** Lines that can still be booked in (pending and product still exists). */
  receivableLines: number;
};

export type OrderDetailDTO = OrderDTO & { receipts: OrderReceiptDTO[] };

const orderInclude = {
  items: { orderBy: { sortOrder: "asc" as const }, include: { product: { select: { quantity: true } } } },
  createdBy: { select: { name: true } },
  closedBy: { select: { name: true } },
} satisfies Prisma.PurchaseOrderInclude;

type OrderRow = Prisma.PurchaseOrderGetPayload<{ include: typeof orderInclude }>;

function toOrderDTO(o: OrderRow): OrderDTO {
  let totalOrdered = 0;
  let totalReceived = 0;
  let cost = 0;
  let hasCost = false;
  let receivableLines = 0;
  const items = o.items.map((i) => {
    const pending = Math.max(0, i.quantityOrdered - i.quantityReceived);
    totalOrdered += i.quantityOrdered;
    totalReceived += i.quantityReceived;
    if (lineHasCost(i)) {
      hasCost = true;
      cost += linePaise(i);
    }
    if (pending > 0 && i.productId) receivableLines++;
    return {
      id: i.id,
      productId: i.productId,
      name: i.name,
      quantityOrdered: i.quantityOrdered,
      quantityReceived: i.quantityReceived,
      pending,
      unitCost: i.unitCost ? i.unitCost.toFixed(2) : null,
      lineTotal: lineHasCost(i) ? fromPaise(linePaise(i)) : null,
      inStock: i.product?.quantity ?? null,
    };
  });
  const extra = orderGstPaise(o) + toPaise(o.deliveryCharge?.toString() ?? "0");
  if (extra > 0) {
    hasCost = true;
    cost += extra;
  }
  return {
    id: o.id,
    orderNumber: o.orderNumber,
    status: o.status,
    notes: o.notes,
    createdAt: o.createdAt.toISOString(),
    createdByName: o.createdBy.name,
    closedAt: o.closedAt ? o.closedAt.toISOString() : null,
    closedByName: o.closedBy?.name ?? null,
    closeReason: o.closeReason,
    items,
    totalOrdered,
    totalReceived,
    totalPending: totalOrdered - totalReceived,
    cgst: o.cgst ? o.cgst.toFixed(2) : null,
    sgst: o.sgst ? o.sgst.toFixed(2) : null,
    deliveryCharge: o.deliveryCharge ? o.deliveryCharge.toFixed(2) : null,
    gstPaid: o.gstPaidAt !== null,
    paidAt: o.paidAt ? o.paidAt.toISOString() : null,
    paymentMethod: o.paymentMethod,
    totalCost: hasCost ? fromPaise(cost) : null,
    refund: o.paidAt && o.paymentMethod && o.status !== "RECEIVED" ? nullIfZero(refundPaise(o)) : null,
    receivableLines,
  };
}

export function orderGstPaise(o: { cgst: { toString(): string } | null; sgst: { toString(): string } | null }) {
  return toPaise(o.cgst?.toString() ?? "0") + toPaise(o.sgst?.toString() ?? "0");
}

const nullIfZero = (paise: number) => (paise > 0 ? fromPaise(paise) : null);

type RefundSource = {
  cgst: { toString(): string } | null;
  sgst: { toString(): string } | null;
  gstPaidAt: Date | null;
  items: { quantityOrdered: number; quantityReceived: number; unitCost: { toString(): string } | null; lineTotal: { toString(): string } | null }[];
};

/**
 * Money a paid order gets back for the units that never came: their share of the line's cost,
 * plus the same share of the GST that was paid with the order. Lines without a cost give
 * nothing back; the delivery charge is never refunded.
 */
export function refundPaise(o: RefundSource): number {
  let ordered = 0;
  let missing = 0;
  for (const i of o.items) {
    if (!lineHasCost(i)) continue;
    const line = linePaise(i);
    ordered += line;
    missing += Math.round((line * Math.max(0, i.quantityOrdered - i.quantityReceived)) / i.quantityOrdered);
  }
  if (missing === 0) return 0;
  const gst = o.gstPaidAt ? orderGstPaise(o) : 0;
  return missing + Math.round((gst * missing) / ordered);
}

/** On a prepaid order the GST is paid with the order; no GST, nothing paid. */
function gstPaid(gst: Parameters<typeof orderGstPaise>[0], paidAt: Date, method: PaymentMethod) {
  return orderGstPaise(gst) > 0 ? { gstPaidAt: paidAt, gstPaymentMethod: method } : { gstPaidAt: null, gstPaymentMethod: null };
}

/** Costs are owner-only, same rule as productForViewer. */
export function orderForViewer<T extends OrderDTO>(dto: T, role: Role): T {
  if (role === "OWNER") return dto;
  return { ...dto, totalCost: null, refund: null, cgst: null, sgst: null, deliveryCharge: null, items: dto.items.map((i) => ({ ...i, unitCost: null, lineTotal: null })) };
}

async function nextOrderNumber(tx: Prisma.TransactionClient) {
  const rows = await tx.$queryRaw<{ n: bigint }[]>`SELECT nextval('order_number_seq') AS n`;
  return `ORD-${String(rows[0].n).padStart(6, "0")}`;
}

/** Serialises every write to one order (double-clicked "Received", two people receiving at once). */
async function lockOrder(tx: Prisma.TransactionClient, orderId: string) {
  const rows = await tx.$queryRaw<{ id: string; status: OrderStatus; orderNumber: string }[]>`
    SELECT id, status, "orderNumber" FROM "PurchaseOrder" WHERE id = ${orderId} FOR UPDATE`;
  const row = rows[0];
  if (!row) throw new AppError("Order not found.", "NOT_FOUND");
  return row;
}

function requireOwner(actor: SessionUser, what: string) {
  if (actor.role !== "OWNER") throw new AppError(`Only the owner can ${what}.`, "FORBIDDEN");
}

/**
 * Merges duplicate products, checks each one exists and is active, and builds the
 * line snapshots. A line without a typed cost falls back to the product's cost price.
 */
async function buildLines(tx: Prisma.TransactionClient, items: OrderCreateData["items"]) {
  const merged = new Map<string, { quantity: number; unitCost: string | null; lineTotal: string | null }>();
  for (const item of items) {
    const cur = merged.get(item.productId);
    // The same product twice: quantities add up, and so do typed totals.
    const lineTotal = item.lineTotal !== null && (cur === undefined || cur.lineTotal !== null) ? fromPaise(toPaise(item.lineTotal) + toPaise(cur?.lineTotal ?? "0")) : null;
    merged.set(item.productId, {
      quantity: (cur?.quantity ?? 0) + item.quantity,
      unitCost: item.unitCost ?? cur?.unitCost ?? null,
      lineTotal,
    });
  }
  const products = await tx.product.findMany({
    where: { id: { in: [...merged.keys()] } },
    select: { id: true, name: true, status: true, costPrice: true },
  });
  const byId = new Map(products.map((p) => [p.id, p]));
  let index = 0;
  const lines: Prisma.PurchaseOrderItemCreateManyPurchaseOrderInput[] = [];
  for (const [productId, line] of merged) {
    const p = byId.get(productId);
    if (!p) throw new AppError("One of the products no longer exists. Remove it and try again.", "NOT_FOUND");
    if (p.status !== "ACTIVE") throw new AppError(`"${p.name}" is archived. Restore it before ordering.`);
    const priced = priceOrThrow(p.name, line.quantity, line.unitCost, line.lineTotal);
    // Nothing typed: the product's saved cost price.
    const money = priced.unitCost !== null ? priced : priceLine(line.quantity, p.costPrice?.toFixed(2) ?? null, null);
    lines.push({
      productId,
      name: p.name,
      quantityOrdered: line.quantity,
      unitCost: money.unitCost,
      lineTotal: money.lineTotal,
      sortOrder: index++,
    });
  }
  return lines;
}

function priceOrThrow(name: string, quantity: number, unitCost: string | null, lineTotal: string | null) {
  try {
    return priceLine(quantity, unitCost, lineTotal);
  } catch {
    throw new AppError(`The cost per unit and total of "${name}" don't match. Clear one of them and try again.`);
  }
}

/* ---------- Create / edit ---------- */

/**
 * Places the order and pays for it: the whole ordered amount (and the GST) leaves
 * cash/bank now. Stock does not change until products are received. Costs are
 * owner-only: a manager's order takes each product's saved cost price instead.
 */
export async function createOrder(data: OrderCreateData, actor: SessionUser, now = new Date()): Promise<OrderDetailDTO> {
  const isOwner = actor.role === "OWNER";
  const items = isOwner ? data.items : data.items.map((i) => ({ ...i, unitCost: null, lineTotal: null }));
  const gst = isOwner ? { cgst: data.cgst, sgst: data.sgst } : { cgst: null, sgst: null };
  const deliveryCharge = isOwner ? data.deliveryCharge : null;
  const requestKey = data.requestKey ?? null;
  // Pressed again after a lost connection: the first try may already have placed it.
  const placedBefore = async () =>
    requestKey ? (await prisma.purchaseOrder.findUnique({ where: { requestKey }, select: { id: true } }))?.id : undefined;
  const existing = await placedBefore();
  if (existing) return (await getOrder(existing))!;
  let orderId: string;
  try {
    orderId = await placeOrder();
  } catch (err) {
    // Both tries arrived at the same moment: the other one placed it.
    const raced = err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002" ? await placedBefore() : undefined;
    if (!raced) throw err;
    orderId = raced;
  }
  return (await getOrder(orderId))!;

  function placeOrder() {
    return prisma.$transaction(async (tx) => {
      const lines = await buildLines(tx, items);
      const order = await tx.purchaseOrder.create({
        data: {
          requestKey,
          orderNumber: await nextOrderNumber(tx),
          notes: data.notes,
          ...gst,
          ...gstPaid(gst, now, data.paymentMethod),
          deliveryCharge,
          paidAt: now,
          paymentMethod: data.paymentMethod,
          createdById: actor.id,
          items: { createMany: { data: lines } },
        },
      });
      const units = lines.reduce((n, l) => n + l.quantityOrdered, 0);
      await recordAudit(tx, {
        action: "ORDER_CREATED",
        entityType: "PurchaseOrder",
        entityId: order.id,
        summary: `Placed ${order.orderNumber}: ${lines.length} product${lines.length === 1 ? "" : "s"}, ${units} unit${units === 1 ? "" : "s"}${deliveryCharge ? `, delivery ${deliveryCharge}` : ""}, paid by ${data.paymentMethod}`,
        actorId: actor.id,
      });
      return order.id;
    });
  }
}

/** Owner only. Replaces the lines and notes while nothing has been received yet. */
export async function updateOrder(orderId: string, data: OrderCreateData, actor: SessionUser): Promise<OrderDetailDTO> {
  requireOwner(actor, "edit orders");
  await prisma.$transaction(async (tx) => {
    const order = await lockOrder(tx, orderId);
    if (order.status !== "ACTIVE") throw new AppError("Only active orders can be edited.");
    const received = await tx.purchaseOrderItem.count({ where: { purchaseOrderId: orderId, quantityReceived: { gt: 0 } } });
    if (received > 0) throw new AppError("Products on this order have already been received, so it can no longer be edited.");
    const lines = await buildLines(tx, data.items);
    const { paidAt } = await tx.purchaseOrder.findUniqueOrThrow({ where: { id: orderId }, select: { paidAt: true } });
    // The amount paid follows the edited lines; an older order is still paid on delivery.
    // Delivery is paid with the order, so an older order paid on delivery has none.
    const paid = paidAt ? { paymentMethod: data.paymentMethod, ...gstPaid(data, paidAt, data.paymentMethod), deliveryCharge: data.deliveryCharge } : {};
    await tx.purchaseOrderItem.deleteMany({ where: { purchaseOrderId: orderId } });
    await tx.purchaseOrder.update({
      where: { id: orderId },
      data: { notes: data.notes, cgst: data.cgst, sgst: data.sgst, ...paid, items: { createMany: { data: lines } } },
    });
    await recordAudit(tx, {
      action: "ORDER_UPDATED",
      entityType: "PurchaseOrder",
      entityId: orderId,
      summary: `Edited ${order.orderNumber}: now ${lines.length} product${lines.length === 1 ? "" : "s"}`,
      actorId: actor.id,
    });
  });
  return (await getOrder(orderId))!;
}

/**
 * Owner only. Fixes the money on an order that has had deliveries (cost per unit, GST,
 * note). Quantities and stock are not touched. Deliveries already booked take the new
 * cost, so Cash vs Bank and the reports follow; a product whose cost price came from
 * this order takes it too. GST added afterwards counts as paid with the first delivery.
 */
export async function updateOrderCosts(orderId: string, data: OrderCostsData, actor: SessionUser): Promise<OrderDetailDTO> {
  requireOwner(actor, "edit orders");
  await prisma.$transaction(async (tx) => {
    const order = await lockOrder(tx, orderId);
    const items = await tx.purchaseOrderItem.findMany({ where: { purchaseOrderId: orderId } });
    const byId = new Map(items.map((i) => [i.id, i]));
    const changes: string[] = [];

    for (const line of data.items) {
      const item = byId.get(line.itemId);
      if (!item) throw new AppError("That product is not on this order.", "NOT_FOUND");
      // Blank keeps the cost as it is.
      if (line.unitCost === null && line.lineTotal === null) continue;
      const priced = priceOrThrow(item.name, item.quantityOrdered, line.unitCost, line.lineTotal);
      const before = item.unitCost?.toFixed(2) ?? null;
      const after = priced.unitCost!;
      const totalBefore = lineHasCost(item) ? fromPaise(linePaise(item)) : null;
      if (before === after && totalBefore === priced.lineTotal) continue;
      await tx.purchaseOrderItem.update({ where: { id: item.id }, data: { unitCost: after, lineTotal: priced.lineTotal } });
      if (before === after) {
        changes.push(`${item.name} total ${totalBefore ?? "none"} → ${priced.lineTotal}`);
        continue;
      }
      if (item.productId) {
        // A line without a cost was booked at the product's cost price at the time.
        const booked = before ?? (await tx.stockMovement.findFirst({ where: { purchaseOrderId: orderId, productId: item.productId, type: "STOCK_IN" }, select: { unitCost: true } }))?.unitCost?.toFixed(2) ?? null;
        await tx.stockMovement.updateMany({ where: { purchaseOrderId: orderId, productId: item.productId, type: "STOCK_IN" }, data: { unitCost: after } });
        const product = await tx.product.findUnique({ where: { id: item.productId }, select: { costPrice: true } });
        if (product && item.quantityReceived > 0 && (product.costPrice === null || product.costPrice.toFixed(2) === booked)) {
          await tx.product.update({ where: { id: item.productId }, data: { costPrice: after } });
        }
      }
      changes.push(`${item.name} ${before ?? "no cost"} → ${after}`);
    }

    const current = await tx.purchaseOrder.findUniqueOrThrow({
      where: { id: orderId },
      select: { cgst: true, sgst: true, notes: true, gstPaidAt: true, paidAt: true, paymentMethod: true, deliveryCharge: true },
    });
    const orderData: Prisma.PurchaseOrderUpdateInput = { cgst: data.cgst, sgst: data.sgst, notes: data.notes };
    if (current.paidAt) {
      orderData.deliveryCharge = data.deliveryCharge;
      const was = current.deliveryCharge?.toFixed(2) ?? null;
      if (was !== data.deliveryCharge) changes.push(`delivery ${was ?? "none"} → ${data.deliveryCharge ?? "none"}`);
    }
    const gst = orderGstPaise(data);
    if (gst !== orderGstPaise(current)) changes.push(`GST ${fromPaise(orderGstPaise(current))} → ${fromPaise(gst)}`);
    if (current.paidAt && current.paymentMethod) {
      // Prepaid: GST belongs to the payment made with the order.
      Object.assign(orderData, gstPaid(data, current.paidAt, current.paymentMethod));
    } else if (gst === 0) {
      orderData.gstPaidAt = null;
      orderData.gstPaymentMethod = null;
    } else if (!current.gstPaidAt) {
      // Paid with the bill, i.e. the first delivery; with no delivery yet it is charged on receipt.
      const first = await tx.stockMovement.findFirst({
        where: { purchaseOrderId: orderId, type: "STOCK_IN", paymentMethod: { not: null } },
        orderBy: { createdAt: "asc" },
        select: { createdAt: true, paymentMethod: true },
      });
      if (first) {
        orderData.gstPaidAt = first.createdAt;
        orderData.gstPaymentMethod = first.paymentMethod;
      }
    }
    if ((current.notes ?? null) !== data.notes) changes.push("note");
    await tx.purchaseOrder.update({ where: { id: orderId }, data: orderData });

    await recordAudit(tx, {
      action: "ORDER_UPDATED",
      entityType: "PurchaseOrder",
      entityId: orderId,
      summary: `Fixed amounts on ${order.orderNumber}${changes.length ? `: ${changes.join(", ")}` : ""}`,
      actorId: actor.id,
    });
  });
  return (await getOrder(orderId))!;
}

/* ---------- Receive ---------- */

/**
 * Books a delivery into stock. "ALL" takes every pending unit; otherwise only the
 * quantities given (0 = didn't arrive). Each received product gets one STOCK_IN
 * movement linked to the order, and its cost price is updated to the order's cost.
 * The order stays ACTIVE until nothing is pending, then becomes RECEIVED.
 *
 * Lock order is always order row first, then products by id, so this cannot
 * deadlock with billing or another receipt.
 */
export async function receiveOrder(input: OrderReceiveData, actor: SessionUser): Promise<OrderDetailDTO> {
  await prisma.$transaction(async (tx) => {
    const order = await lockOrder(tx, input.orderId);
    if (order.status === "RECEIVED") throw new AppError(`${order.orderNumber} has already been fully received.`, "CONFLICT");
    if (order.status === "CLOSED") throw new AppError(`${order.orderNumber} is closed.`, "CONFLICT");

    const items = await tx.purchaseOrderItem.findMany({ where: { purchaseOrderId: order.id } });
    const byId = new Map(items.map((i) => [i.id, i]));

    const take = new Map<string, number>(); // itemId -> quantity arriving now
    if (input.lines === "ALL") {
      for (const i of items) {
        const pending = i.quantityOrdered - i.quantityReceived;
        if (pending > 0 && i.productId) take.set(i.id, pending);
      }
    } else {
      for (const line of input.lines) {
        const item = byId.get(line.itemId);
        if (!item) throw new AppError("That product is not on this order.", "NOT_FOUND");
        if (take.has(item.id)) throw new AppError(`"${item.name}" is listed twice.`);
        if (line.quantity === 0) continue;
        const pending = item.quantityOrdered - item.quantityReceived;
        if (!item.productId) throw new AppError(`"${item.name}" was deleted from inventory and can't be received.`);
        if (line.quantity > pending) {
          throw new AppError(
            pending === 0
              ? `"${item.name}" has already been fully received.`
              : `Only ${pending} of "${item.name}" ${pending === 1 ? "is" : "are"} still pending. Use Add Stock for any extra.`,
          );
        }
        take.set(item.id, line.quantity);
      }
    }
    if (take.size === 0) throw new AppError("Nothing to receive. Enter the quantity that arrived.");

    // A prepaid order was paid for when placed, so receiving it only books the stock.
    const current = await tx.purchaseOrder.findUniqueOrThrow({ where: { id: order.id }, select: { cgst: true, sgst: true, gstPaidAt: true, paidAt: true } });
    const prepaid = current.paidAt !== null;

    const lines = [...take.entries()]
      .map(([itemId, quantity]) => ({ item: byId.get(itemId)!, quantity }))
      .sort((a, b) => (a.item.productId! < b.item.productId! ? -1 : 1));

    for (const { item, quantity } of lines) {
      const product = await lockProduct(tx, item.productId!);
      await applyChange(tx, {
        productId: product.id,
        type: "STOCK_IN",
        previousQuantity: product.quantity,
        newQuantity: product.quantity + quantity,
        // A line ordered before the product had a cost uses the cost price set since.
        unitCost: item.unitCost?.toFixed(2) ?? product.costPrice,
        paymentMethod: prepaid ? null : input.paymentMethod,
        note: `Received on ${order.orderNumber}`,
        actorId: actor.id,
        purchaseOrderId: order.id,
      });
      // Keep Prices & Margins current with what was actually paid.
      if (item.unitCost && item.unitCost.toFixed(2) !== product.costPrice) {
        await tx.product.update({ where: { id: product.id }, data: { costPrice: item.unitCost } });
      }
      await tx.purchaseOrderItem.update({
        where: { id: item.id },
        data: { quantityReceived: { increment: quantity } },
      });
    }

    // Lines whose product was deleted can never arrive, so they don't hold the order open.
    const stillPending = items.some((i) => i.productId && i.quantityOrdered - i.quantityReceived - (take.get(i.id) ?? 0) > 0);
    const orderData: Prisma.PurchaseOrderUpdateInput = {};
    if (!prepaid && !current.gstPaidAt) {
      // The bill comes with the delivery, so the owner may type or correct its GST here.
      const gst = actor.role === "OWNER" && input.gst ? input.gst : current;
      if (gst !== current) Object.assign(orderData, { cgst: gst.cgst, sgst: gst.sgst });
      if (orderGstPaise(gst) > 0) Object.assign(orderData, { gstPaidAt: new Date(), gstPaymentMethod: input.paymentMethod });
    }
    if (!stillPending) orderData.status = "RECEIVED";
    if (Object.keys(orderData).length) await tx.purchaseOrder.update({ where: { id: order.id }, data: orderData });

    const units = lines.reduce((n, l) => n + l.quantity, 0);
    await recordAudit(tx, {
      action: "ORDER_RECEIVED",
      entityType: "PurchaseOrder",
      entityId: order.id,
      summary: `Received ${units} unit${units === 1 ? "" : "s"} on ${order.orderNumber}${stillPending ? " (more pending)" : " (complete)"}: ${lines
        .map((l) => `${l.quantity}× ${l.item.name}`)
        .join(", ")}`,
      actorId: actor.id,
      metadata: { lines: lines.map((l) => ({ itemId: l.item.id, productId: l.item.productId, quantity: l.quantity })) },
    });
  });
  return (await getOrder(input.orderId))!;
}

/* ---------- Close ---------- */

/**
 * Owner only. Stops waiting for whatever is still pending. Stock is not touched. On an order
 * paid when placed, the money for what never came goes back to the account it was paid from
 * (see listOrderRefunds); nothing is stored for it, it follows from the closed order.
 */
export async function closeOrder(input: { orderId: string; reason: string }, actor: SessionUser): Promise<OrderDetailDTO> {
  requireOwner(actor, "close orders");
  await prisma.$transaction(async (tx) => {
    const order = await lockOrder(tx, input.orderId);
    if (order.status !== "ACTIVE") throw new AppError(`${order.orderNumber} is not active.`, "CONFLICT");
    const closed = await tx.purchaseOrder.update({
      where: { id: order.id },
      data: { status: "CLOSED", closedById: actor.id, closedAt: new Date(), closeReason: input.reason },
      select: { paidAt: true, paymentMethod: true, cgst: true, sgst: true, gstPaidAt: true, items: { select: { quantityOrdered: true, quantityReceived: true, unitCost: true, lineTotal: true } } },
    });
    const refund = closed.paidAt && closed.paymentMethod ? refundPaise(closed) : 0;
    await recordAudit(tx, {
      action: "ORDER_CLOSED",
      entityType: "PurchaseOrder",
      entityId: order.id,
      summary: `Closed ${order.orderNumber}: ${input.reason}${refund > 0 ? ` (${fromPaise(refund)} back to ${closed.paymentMethod})` : ""}`,
      metadata: refund > 0 ? { refund: fromPaise(refund), paymentMethod: closed.paymentMethod } : undefined,
      actorId: actor.id,
    });
  });
  return (await getOrder(input.orderId))!;
}

/* ---------- Read ---------- */

export async function getOrder(id: string): Promise<OrderDetailDTO | null> {
  const [row, movements] = await Promise.all([
    prisma.purchaseOrder.findUnique({ where: { id }, include: orderInclude }),
    prisma.stockMovement.findMany({
      where: { purchaseOrderId: id },
      orderBy: { createdAt: "desc" },
      include: { product: { select: { name: true } }, performedBy: { select: { name: true } } },
    }),
  ]);
  if (!row) return null;
  return {
    ...toOrderDTO(row),
    receipts: movements.map((m) => ({
      id: m.id,
      productName: m.product.name,
      quantity: m.quantityChange,
      performedByName: m.performedBy.name,
      createdAt: m.createdAt.toISOString(),
    })),
  };
}

export type ListOrdersParams = {
  statuses?: OrderStatus[];
  search?: string;
  page?: number;
  pageSize?: number;
};

export async function listOrders(params: ListOrdersParams = {}) {
  const page = Math.max(1, params.page ?? 1);
  const pageSize = Math.min(100, Math.max(1, params.pageSize ?? PAGE_SIZE));
  const where: Prisma.PurchaseOrderWhereInput = {};
  if (params.statuses?.length) where.status = { in: params.statuses };
  const search = params.search?.trim();
  if (search) {
    where.OR = [
      { orderNumber: { contains: search, mode: "insensitive" } },
      { notes: { contains: search, mode: "insensitive" } },
      { items: { some: { name: { contains: search, mode: "insensitive" } } } },
    ];
  }
  const total = await prisma.purchaseOrder.count({ where });
  const pageCount = Math.max(1, Math.ceil(total / pageSize));
  // A page past the end (e.g. orders were closed meanwhile) shows the last page instead of an empty list.
  const shown = Math.min(page, pageCount);
  const rows = await prisma.purchaseOrder.findMany({ where, orderBy: { createdAt: "desc" }, include: orderInclude, skip: (shown - 1) * pageSize, take: pageSize });
  return { items: rows.map(toOrderDTO), total, page: shown, pageSize, pageCount };
}

export async function countActiveOrders(): Promise<number> {
  return prisma.purchaseOrder.count({ where: { status: "ACTIVE" } });
}

/** "On order" hint for a product page: active orders still waiting for this product. */
export async function getPendingOrdersForProduct(productId: string) {
  const rows = await prisma.purchaseOrderItem.findMany({
    where: { productId, purchaseOrder: { status: "ACTIVE" } },
    select: { quantityOrdered: true, quantityReceived: true, purchaseOrder: { select: { id: true, orderNumber: true } } },
    orderBy: { purchaseOrder: { createdAt: "asc" } },
  });
  return rows
    .map((r) => ({ orderId: r.purchaseOrder.id, orderNumber: r.purchaseOrder.orderNumber, pending: r.quantityOrdered - r.quantityReceived }))
    .filter((r) => r.pending > 0);
}

/* ---------- Money paid for orders ---------- */

export type PrepaidOrder = { id: string; orderNumber: string; paidAt: Date; paymentMethod: PaymentMethod; units: number; uncostedUnits: number; paise: number };

/**
 * Orders paid for when placed, in the window: what was paid for the products (every
 * ordered line at its cost) and the delivery charge. Their GST is charged through gstPaidAt
 * like any other order.
 */
export async function listPrepaidOrders(paidAt: Prisma.DateTimeNullableFilter<"PurchaseOrder">): Promise<PrepaidOrder[]> {
  const rows = await prisma.purchaseOrder.findMany({
    where: { paidAt, paymentMethod: { not: null } },
    select: { id: true, orderNumber: true, paidAt: true, paymentMethod: true, deliveryCharge: true, items: { select: { quantityOrdered: true, unitCost: true, lineTotal: true } } },
  });
  return rows.map((o) => {
    let units = 0;
    let uncostedUnits = 0;
    // The delivery charge is paid with the order, along with the products.
    let paise = toPaise(o.deliveryCharge?.toString() ?? "0");
    for (const i of o.items) {
      units += i.quantityOrdered;
      if (lineHasCost(i)) paise += linePaise(i);
      else uncostedUnits += i.quantityOrdered;
    }
    return { id: o.id, orderNumber: o.orderNumber, paidAt: o.paidAt!, paymentMethod: o.paymentMethod!, units, uncostedUnits, paise };
  });
}

export type OrderRefund = { id: string; orderNumber: string; closedAt: Date; paymentMethod: PaymentMethod; units: number; paise: number };

/** Paid orders closed in the window with units that never came: the money back for them, on the day of closing. */
export async function listOrderRefunds(closedAt: Prisma.DateTimeNullableFilter<"PurchaseOrder">): Promise<OrderRefund[]> {
  const rows = await prisma.purchaseOrder.findMany({
    where: { status: "CLOSED", closedAt, paidAt: { not: null }, paymentMethod: { not: null } },
    select: {
      id: true,
      orderNumber: true,
      closedAt: true,
      paymentMethod: true,
      cgst: true,
      sgst: true,
      gstPaidAt: true,
      items: { select: { quantityOrdered: true, quantityReceived: true, unitCost: true, lineTotal: true } },
    },
  });
  return rows
    .map((o) => ({
      id: o.id,
      orderNumber: o.orderNumber,
      closedAt: o.closedAt!,
      paymentMethod: o.paymentMethod!,
      units: o.items.reduce((n, i) => n + Math.max(0, i.quantityOrdered - i.quantityReceived), 0),
      paise: refundPaise(o),
    }))
    .filter((r) => r.paise > 0);
}

/* ---------- Purchase report ---------- */

export type PurchaseReportOrder = { orderId: string; orderNumber: string; paidOn: string; units: number; amount: string };

export type PurchaseReport = {
  /** Cost of everything received in the period (units x the order's unit cost), plus GST paid on those bills. */
  total: string;
  units: number;
  /** Units on lines with no cost typed, which the total can't include. */
  uncostedUnits: number;
  orders: PurchaseReportOrder[];
};

/**
 * Owner: money spent on products in the range. An order is counted on the day it was
 * placed and paid for; an older order paid on delivery counts what arrived, on the day
 * it was received.
 */
export async function getPurchaseReport(range: { from: Date; to: Date }): Promise<PurchaseReport> {
  const [rows, gstOrders, prepaid, refunds] = await Promise.all([
    prisma.stockMovement.findMany({
      where: { type: "STOCK_IN", purchaseOrder: { paidAt: null }, createdAt: { gte: range.from, lte: range.to } },
      select: { quantityChange: true, unitCost: true, createdAt: true, purchaseOrder: { select: { id: true, orderNumber: true } } },
    }),
    prisma.purchaseOrder.findMany({
      where: { gstPaidAt: { gte: range.from, lte: range.to } },
      select: { id: true, orderNumber: true, cgst: true, sgst: true, gstPaidAt: true },
    }),
    listPrepaidOrders({ gte: range.from, lte: range.to }),
    listOrderRefunds({ gte: range.from, lte: range.to }),
  ]);
  const byOrder = new Map<string, { orderNumber: string; last: Date; units: number; paise: number }>();
  let total = 0;
  let units = 0;
  let uncostedUnits = 0;
  for (const r of rows) {
    const o = r.purchaseOrder!;
    const paise = r.unitCost ? toPaise(r.unitCost.toString()) * r.quantityChange : 0;
    if (!r.unitCost) uncostedUnits += r.quantityChange;
    total += paise;
    units += r.quantityChange;
    const cur = byOrder.get(o.id) ?? { orderNumber: o.orderNumber, last: r.createdAt, units: 0, paise: 0 };
    cur.units += r.quantityChange;
    cur.paise += paise;
    if (r.createdAt > cur.last) cur.last = r.createdAt;
    byOrder.set(o.id, cur);
  }
  for (const o of prepaid) {
    total += o.paise;
    units += o.units;
    uncostedUnits += o.uncostedUnits;
    byOrder.set(o.id, { orderNumber: o.orderNumber, last: o.paidAt, units: o.units, paise: o.paise });
  }
  for (const o of gstOrders) {
    const paise = orderGstPaise(o);
    total += paise;
    const cur = byOrder.get(o.id) ?? { orderNumber: o.orderNumber, last: o.gstPaidAt!, units: 0, paise: 0 };
    cur.paise += paise;
    byOrder.set(o.id, cur);
  }
  // Money back for what never came lowers the spending on the day the order was closed.
  for (const r of refunds) {
    total -= r.paise;
    units -= r.units;
    const cur = byOrder.get(r.id) ?? { orderNumber: r.orderNumber, last: r.closedAt, units: 0, paise: 0 };
    cur.units -= r.units;
    cur.paise -= r.paise;
    if (r.closedAt > cur.last) cur.last = r.closedAt;
    byOrder.set(r.id, cur);
  }
  const orders = [...byOrder.entries()]
    .map(([orderId, o]) => ({ orderId, orderNumber: o.orderNumber, paidOn: o.last.toISOString(), units: o.units, amount: fromPaise(o.paise) }))
    .sort((a, b) => (a.paidOn < b.paidOn ? 1 : -1));
  return { total: fromPaise(total), units, uncostedUnits, orders };
}
