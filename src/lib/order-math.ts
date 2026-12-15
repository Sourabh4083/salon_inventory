import { fromPaise, toPaise } from "@/lib/money";

/**
 * One order line's money: quantity × cost per unit = total. The total is what was paid, so when
 * it is given it wins (₹1000 for 3 stays ₹1000, and the cost per unit shows ₹333.33).
 * Returns null amounts when neither is known. Throws a plain Error when both are given and
 * do not agree (more than a paisa apart per unit).
 */
export function priceLine(quantity: number, unitCost: string | null, lineTotal: string | null): { unitCost: string | null; lineTotal: string | null } {
  if (lineTotal !== null) {
    const total = toPaise(lineTotal);
    const unit = Math.round(total / quantity);
    if (unitCost !== null && Math.abs(toPaise(unitCost) - unit) > 1) {
      throw new Error("mismatch");
    }
    return { unitCost: fromPaise(unit), lineTotal: fromPaise(total) };
  }
  if (unitCost !== null) return { unitCost: fromPaise(toPaise(unitCost)), lineTotal: fromPaise(toPaise(unitCost) * quantity) };
  return { unitCost: null, lineTotal: null };
}

/** What a line cost, in paise: its saved total, or cost per unit × quantity on older lines. */
export function linePaise(i: { quantityOrdered: number; unitCost: { toString(): string } | null; lineTotal?: { toString(): string } | null }): number {
  if (i.lineTotal != null) return toPaise(i.lineTotal.toString());
  return i.unitCost != null ? toPaise(i.unitCost.toString()) * i.quantityOrdered : 0;
}

/** True when the line has any cost at all. */
export const lineHasCost = (i: { unitCost: unknown; lineTotal?: unknown }) => i.unitCost != null || i.lineTotal != null;
