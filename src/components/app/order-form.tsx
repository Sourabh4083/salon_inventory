"use client";

import { useEffect, useMemo, useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { LoaderCircle, Minus, Plus, Trash2, Truck } from "lucide-react";
import { createOrderAction, orderPickerProductsAction, updateOrderAction, updateOrderCostsAction } from "@/app/actions/orders";
import type { ProductDTO } from "@/lib/services/products";
import type { PaymentMethod } from "@/generated/prisma/enums";
import { PAYMENT_LABEL } from "@/components/app/bill-badges";
import { NativeSelect } from "@/components/app/native-select";
import { formatMoney } from "@/lib/format";
import { fromPaise, toPaise, trimMoney } from "@/lib/money";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Field } from "@/components/app/field";
import { ProductPickerDialog } from "@/components/app/product-picker-dialog";
import { ProductForm } from "@/components/app/product-form";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";

/** A new order is kept in this browser while it is typed, so a reload or a lost connection doesn't lose it. */
const DRAFT_KEY = "new-order-draft";
const LOST_CONNECTION =
  "Couldn't reach the server. Your products are still here: check the internet and press the button again. If it keeps failing, reload the page; the products come back after a reload. The order will not be placed twice.";

type OrderDraft = { requestKey: string; lines: OrderFormLine[]; notes: string; cgst: string; sgst: string; delivery?: string; method: PaymentMethod };

function newRequestKey() {
  try {
    return crypto.randomUUID();
  } catch {
    // randomUUID needs https; the shop may open the app over plain http on the local network.
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`;
  }
}

function readDraft(): OrderDraft | null {
  try {
    const raw = localStorage.getItem(DRAFT_KEY);
    const draft = raw ? (JSON.parse(raw) as OrderDraft) : null;
    return draft && Array.isArray(draft.lines) && typeof draft.requestKey === "string" ? draft : null;
  } catch {
    return null;
  }
}

function writeDraft(draft: OrderDraft | null) {
  try {
    if (draft) localStorage.setItem(DRAFT_KEY, JSON.stringify(draft));
    else localStorage.removeItem(DRAFT_KEY);
  } catch {
    // Storage blocked or full: the order still works, it just isn't kept across a reload.
  }
}

export type OrderFormLine = {
  itemId?: string;
  productId: string;
  name: string;
  inStock: number;
  quantity: number;
  unitCost: string; // human-typed, e.g. "400"
  /** What the whole line costs, e.g. "1000". */
  lineTotal?: string;
  /** Which of the two the owner typed; the other one is worked out from it. */
  priceBy?: "unit" | "total";
};

const isAmount = (v: string | undefined) => Boolean(v && /^\d+(\.\d{1,2})?$/.test(v.replace(/[,\s₹]/g, "").trim()));
const shown = (paise: number) => trimMoney(fromPaise(paise));

/** The line with its other amount worked out: the total from the cost per unit, or the other way round. */
function priced(l: OrderFormLine): OrderFormLine {
  if (l.priceBy === "total") return { ...l, unitCost: isAmount(l.lineTotal) ? shown(Math.round(toPaise(l.lineTotal) / l.quantity)) : "" };
  return { ...l, priceBy: "unit", lineTotal: isAmount(l.unitCost) ? shown(toPaise(l.unitCost) * l.quantity) : "" };
}

/** What the line costs in paise; the typed total wins. */
export const formLinePaise = (l: OrderFormLine) => (l.priceBy === "total" ? toPaise(l.lineTotal) : toPaise(l.unitCost) * l.quantity);

export function OrderForm({
  currencySymbol,
  categories,
  globalThreshold,
  isOwner,
  showCost,
  initial,
  costsOnly = false,
}: {
  /** The order has had deliveries: only the cost per unit, GST and note can change. */
  costsOnly?: boolean;
  currencySymbol: string;
  /** For adding a product that isn't in the inventory yet, right from the order. */
  categories: { id: string; name: string }[];
  globalThreshold: number;
  isOwner: boolean;
  /** Costs are owner-only; the manager orders by product and quantity alone. */
  showCost: boolean;
  /** Present when editing an existing order. paymentMethod is null on an older order paid on delivery. */
  initial?: { orderId: string; orderNumber: string; notes: string; cgst: string; sgst: string; deliveryCharge: string; paymentMethod: PaymentMethod | null; lines: OrderFormLine[] };
}) {
  const router = useRouter();
  // An older order is paid when it arrives, so it has nothing to choose here.
  const paidOnOrder = !initial || initial.paymentMethod !== null;
  const [method, setMethod] = useState<PaymentMethod>(initial?.paymentMethod ?? "CASH");
  const [lines, setLines] = useState<OrderFormLine[]>(initial?.lines ?? []);
  const [notes, setNotes] = useState(initial?.notes ?? "");
  const [cgst, setCgst] = useState(initial?.cgst ?? "");
  const [sgst, setSgst] = useState(initial?.sgst ?? "");
  const [delivery, setDelivery] = useState(initial?.deliveryCharge ?? "");
  const [pickerOpen, setPickerOpen] = useState(false);
  // null = closed; otherwise the name typed in the picker's search box.
  const [newProductName, setNewProductName] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  // Sent with a new order; the same key on a retry returns the order already placed.
  const [requestKey, setRequestKey] = useState(newRequestKey);
  const draftLoaded = useRef(false);

  // A new order typed earlier and not placed (page reloaded, tab closed, connection lost) comes back.
  // Read after mount: browser storage doesn't exist while the page is rendered on the server.
  /* eslint-disable react-hooks/set-state-in-effect */
  useEffect(() => {
    if (initial || draftLoaded.current) return;
    draftLoaded.current = true;
    const draft = readDraft();
    if (!draft || draft.lines.length === 0) return;
    setLines(draft.lines.map(priced));
    setNotes(draft.notes ?? "");
    setCgst(draft.cgst ?? "");
    setSgst(draft.sgst ?? "");
    setDelivery(draft.delivery ?? "");
    if (draft.method) setMethod(draft.method);
    setRequestKey(draft.requestKey);
    toast.info(`Your unfinished order is back (${draft.lines.length} ${draft.lines.length === 1 ? "product" : "products"})`, {
      action: {
        label: "Start over",
        onClick: () => {
          writeDraft(null);
          setLines([]);
          setNotes("");
          setCgst("");
          setSgst("");
          setDelivery("");
          setMethod("CASH");
          setRequestKey(newRequestKey());
        },
      },
    });
  }, [initial]);
  /* eslint-enable react-hooks/set-state-in-effect */

  useEffect(() => {
    if (initial || !draftLoaded.current) return;
    writeDraft(lines.length || notes.trim() ? { requestKey, lines, notes, cgst, sgst, delivery, method } : null);
  }, [initial, requestKey, lines, notes, cgst, sgst, delivery, method]);

  const totals = useMemo(() => {
    const products = lines.reduce((n, l) => n + formLinePaise(l), 0);
    return { units: lines.reduce((n, l) => n + l.quantity, 0), products, cost: products + toPaise(cgst) + toPaise(sgst) + (paidOnOrder ? toPaise(delivery) : 0) };
  }, [lines, cgst, sgst, delivery, paidOnOrder]);

  const addProduct = (p: ProductDTO, quantity = 1) =>
    setLines((prev) => {
      const existing = prev.find((l) => l.productId === p.id);
      if (existing) return prev.map((l) => (l === existing ? { ...l, quantity: l.quantity + quantity } : l));
      return [...prev, priced({ productId: p.id, name: p.name, inStock: p.quantity, quantity, unitCost: p.costPrice ? trimMoney(Number(p.costPrice).toFixed(2)) : "", priceBy: "unit" })];
    });

  // Every change keeps the other amount in step (quantity × cost per unit = total).
  const update = (productId: string, patch: Partial<OrderFormLine>) => setLines((prev) => prev.map((l) => (l.productId === productId ? priced({ ...l, ...patch }) : l)));
  const amounts = (l: OrderFormLine) => (l.priceBy === "total" ? { unitCost: "", lineTotal: l.lineTotal ?? "" } : { unitCost: l.unitCost, lineTotal: "" });
  const remove = (productId: string) => setLines((prev) => prev.filter((l) => l.productId !== productId));

  const submit = () => {
    setError(null);
    if (!lines.length) return setError("Add at least one product.");
    start(async () => {
      try {
        await send();
      } catch {
        // No answer from the server (internet dropped, app just updated): keep everything on screen.
        setError(LOST_CONNECTION);
        toast.error(LOST_CONNECTION);
      }
    });
  };

  const send = async () => {
    if (costsOnly && initial) {
      const res = await updateOrderCostsAction(initial.orderId, { items: lines.map((l) => ({ itemId: l.itemId!, ...amounts(l) })), notes, cgst, sgst, deliveryCharge: paidOnOrder ? delivery : "" });
      if (!res.ok) {
        setError(res.error);
        toast.error(res.error);
        return;
      }
      toast.success(`${res.data.orderNumber} updated`, { description: "Cash vs Bank and the reports now use these amounts." });
      router.push(`/orders/${initial.orderId}`);
      return;
    }
    const payload = { items: lines.map((l) => ({ productId: l.productId, quantity: l.quantity, ...(showCost ? amounts(l) : { unitCost: "", lineTotal: "" }) })),
      notes,
      cgst: showCost ? cgst : "",
      sgst: showCost ? sgst : "",
      deliveryCharge: showCost && paidOnOrder ? delivery : "",
      paymentMethod: method,
      ...(initial ? {} : { requestKey }),
    };
    const res = initial ? await updateOrderAction(initial.orderId, payload) : await createOrderAction(payload);
    if (!res.ok) {
      setError(res.error);
      toast.error(res.error);
      return;
    }
    toast.success(initial ? `${res.data.orderNumber} updated` : `${res.data.orderNumber} placed`, {
      description: `${paidOnOrder ? `Paid by ${PAYMENT_LABEL[method]}. ` : ""}Click Received on the Orders page when the products arrive.`,
    });
    if (!initial) writeDraft(null);
    router.push("/orders");
  };

  return (
    <div className="space-y-5">
      <section className="rounded-2xl border bg-card shadow-xs">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b px-4 py-3 sm:px-5">
          <h2 className="font-heading text-lg">{costsOnly ? "Cost per unit" : "Products to order"}</h2>
          {costsOnly ? null : (
            <Button type="button" size="lg" className="h-11" onClick={() => setPickerOpen(true)}>
              <Plus /> Add product
            </Button>
          )}
        </div>

        {lines.length === 0 ? (
          <p className="px-5 py-10 text-center text-sm text-muted-foreground">
            No products yet. Click “Add product” — out-of-stock and low-stock products are listed first, and you can add a new product from there too.
          </p>
        ) : (
          <ul className="divide-y">
            {lines.map((l) => (
              <li key={l.productId} className="flex flex-col gap-3 px-4 py-3 sm:flex-row sm:items-center sm:px-5">
                <div className="min-w-0 flex-1">
                  <p className="truncate font-medium">{l.name}</p>
                  <p className="text-xs text-muted-foreground">{l.inStock} in stock now</p>
                </div>
                <div className="flex flex-wrap items-end gap-2">
                  {costsOnly ? (
                    <span className="text-sm text-muted-foreground tabular-nums">× {l.quantity}</span>
                  ) : (
                    <div className="flex items-center rounded-xl border">
                      <button type="button" className="flex size-10 items-center justify-center rounded-l-xl hover:bg-muted disabled:opacity-40" onClick={() => update(l.productId, { quantity: Math.max(1, l.quantity - 1) })} disabled={l.quantity <= 1} aria-label={`Decrease ${l.name}`}>
                        <Minus className="size-4" />
                      </button>
                      <input
                        type="number"
                        inputMode="numeric"
                        min={1}
                        value={l.quantity}
                        onFocus={(e) => e.currentTarget.select()}
                        onChange={(e) => update(l.productId, { quantity: Math.max(1, Number.parseInt(e.target.value || "1", 10) || 1) })}
                        className="h-10 w-14 border-x bg-background text-center text-base font-semibold tabular-nums outline-none"
                        aria-label={`Quantity of ${l.name}`}
                      />
                      <button type="button" className="flex size-10 items-center justify-center rounded-r-xl hover:bg-muted" onClick={() => update(l.productId, { quantity: l.quantity + 1 })} aria-label={`Increase ${l.name}`}>
                        <Plus className="size-4" />
                      </button>
                    </div>
                  )}
                  {showCost ? (
                    <>
                      <MoneyBox label="Per unit" value={l.unitCost} onChange={(v) => update(l.productId, { unitCost: v, priceBy: "unit" })} currencySymbol={currencySymbol} aria={`Cost per unit of ${l.name}`} />
                      <MoneyBox label="Total" value={l.lineTotal ?? ""} onChange={(v) => update(l.productId, { lineTotal: v, priceBy: "total" })} currencySymbol={currencySymbol} aria={`Total cost of ${l.name}`} />
                    </>
                  ) : null}
                  {costsOnly ? null : (
                    <button type="button" onClick={() => remove(l.productId)} className="flex size-10 shrink-0 items-center justify-center rounded-lg text-muted-foreground hover:bg-muted hover:text-destructive" aria-label={`Remove ${l.name}`}>
                      <Trash2 className="size-4" />
                    </button>
                  )}
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>

      {showCost ? (
        <section className="rounded-2xl border bg-card p-4 shadow-xs sm:p-5">
          <h2 className="font-heading text-lg">{paidOnOrder ? "GST and delivery on the bill" : "GST on the bill"}</h2>
          <p className="mb-3 text-sm text-muted-foreground">
            {paidOnOrder
              ? "Leave blank if the bill has none. They are paid with the order. The delivery charge is not added to the products' cost prices and is not given back if something never arrives."
              : costsOnly
                ? "Leave blank if the bill has no GST. It counts as paid with the first delivery."
                : "Leave blank if the bill has no GST. You can also fill this in when the products arrive."}
          </p>
          <div className={paidOnOrder ? "grid gap-3 sm:grid-cols-3" : "grid gap-3 sm:grid-cols-2"}>
            <GstInput id="order-cgst" label="CGST" value={cgst} onChange={setCgst} currencySymbol={currencySymbol} />
            <GstInput id="order-sgst" label="SGST" value={sgst} onChange={setSgst} currencySymbol={currencySymbol} />
            {paidOnOrder ? <GstInput id="order-delivery" label="Delivery charge" value={delivery} onChange={setDelivery} currencySymbol={currencySymbol} /> : null}
          </div>
        </section>
      ) : null}

      {paidOnOrder && !costsOnly ? (
        <section className="rounded-2xl border bg-card p-4 shadow-xs sm:p-5">
          <PaidBy id="order-paid-by" value={method} onChange={setMethod} />
          <p className="mt-2 text-sm text-muted-foreground">The order is paid for now, so the amount comes off {method === "CASH" ? "Cash" : "Bank"} today.</p>
        </section>
      ) : null}

      <section className="rounded-2xl border bg-card p-4 shadow-xs sm:p-5">
        <Field label="Note (optional)" htmlFor="order-notes" hint="e.g. where you ordered from, or when it should arrive.">
          <Textarea id="order-notes" value={notes} onChange={(e) => setNotes(e.target.value)} maxLength={500} rows={2} placeholder="e.g. Ordered from Ravi Traders, delivery Friday" />
        </Field>
      </section>

      <div className="flex flex-col gap-4 border-4 rounded-2xl p-4 shadow-xs sm:p-5">
        {showCost ? (
          <div className="space-y-2">
            <div className="flex items-center justify-between gap-3 text-base">
              <span className="text-muted-foreground">Products cost</span>
              <span className="tabular-nums">{formatMoney(fromPaise(totals.products), currencySymbol)}</span>
            </div>
            {toPaise(cgst) > 0 ? (
              <div className="flex items-center justify-between gap-3 text-base">
                <span className="text-muted-foreground">CGST</span>
                <span className="tabular-nums">{formatMoney(fromPaise(toPaise(cgst)), currencySymbol)}</span>
              </div>
            ) : null}
            {toPaise(sgst) > 0 ? (
              <div className="flex items-center justify-between gap-3 text-base">
                <span className="text-muted-foreground">SGST</span>
                <span className="tabular-nums">{formatMoney(fromPaise(toPaise(sgst)), currencySymbol)}</span>
              </div>
            ) : null}
            {paidOnOrder && toPaise(delivery) > 0 ? (
              <div className="flex items-center justify-between gap-3 text-base">
                <span className="text-muted-foreground">Delivery charge</span>
                <span className="tabular-nums">{formatMoney(fromPaise(toPaise(delivery)), currencySymbol)}</span>
              </div>
            ) : null}
            <div className="flex items-center justify-between gap-3 border-t pt-2">
              <span className="text-lg font-semibold">Total to pay</span>
              <span className="text-2xl font-bold tabular-nums">{formatMoney(fromPaise(totals.cost), currencySymbol)}</span>
            </div>
          </div>
        ) : null}
        {error ? <p className="text-sm text-destructive">{error}</p> : null}
        <Button size="lg" className="h-12 w-full text-base" onClick={submit} disabled={pending || lines.length === 0}>
          {pending ? <LoaderCircle className="animate-spin" /> : <Truck />}
          {initial ? "Save changes" : "Place order"}
        </Button>
      </div>

      <ProductPickerDialog
        open={pickerOpen}
        onOpenChange={setPickerOpen}
        title="Add a product"
        description="Out-of-stock products first, then low stock, then the rest. Or search by name, SKU or barcode."
        currencySymbol={currencySymbol}
        search={orderPickerProductsAction}
        onPick={(p) => {
          addProduct(p);
          setPickerOpen(false);
        }}
        onCreateNew={(name) => {
          setPickerOpen(false);
          setNewProductName(name);
        }}
      />

      <Dialog open={newProductName !== null} onOpenChange={(open) => (open ? null : setNewProductName(null))}>
        <DialogContent className="flex max-h-[85dvh] flex-col sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle className="font-heading text-xl">Add new product</DialogTitle>
            <DialogDescription>It is saved in the inventory with 0 stock and added to this order. Stock goes up when the order is received.</DialogDescription>
          </DialogHeader>
          {newProductName !== null ? (
            <div className="-mx-1 min-h-0 flex-1 overflow-y-auto px-1">
              <ProductForm
                categories={categories}
                currencySymbol={currencySymbol}
                isOwner={isOwner}
                globalThreshold={globalThreshold}
                defaultName={newProductName}
                hideStartingStock
                onCancel={() => setNewProductName(null)}
                onSaved={(p) => {
                  addProduct(p);
                  setNewProductName(null);
                }}
              />
            </div>
          ) : null}
        </DialogContent>
      </Dialog>
    </div>
  );
}

/** How the shop paid for an order, so its cost comes off the right balance. */
export function PaidBy({ id, value, onChange }: { id: string; value: PaymentMethod; onChange: (m: PaymentMethod) => void }) {
  return (
    <Field label="Paid by" htmlFor={id}>
      <NativeSelect id={id} className="h-11" value={value} onChange={(e) => onChange(e.target.value as PaymentMethod)}>
        <option value="CASH">Cash</option>
        <option value="UPI">UPI</option>
        <option value="CARD">Card / bank</option>
      </NativeSelect>
    </Field>
  );
}

/** A small money box on an order line, with its label above it. */
function MoneyBox({ label, value, onChange, currencySymbol, aria }: { label: string; value: string; onChange: (v: string) => void; currencySymbol: string; aria: string }) {
  return (
    <label className="block w-28">
      <span className="mb-0.5 block text-[11px] font-medium text-muted-foreground">{label}</span>
      <span className="relative block">
        <span className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-sm text-muted-foreground">{currencySymbol}</span>
        <Input inputMode="decimal" value={value} onChange={(e) => onChange(e.target.value)} placeholder="0" className="h-10 pl-7 tabular-nums" aria-label={aria} />
      </span>
    </label>
  );
}

export function GstInput({ id, label, value, onChange, currencySymbol }: { id: string; label: string; value: string; onChange: (v: string) => void; currencySymbol: string }) {
  return (
    <Field label={label} htmlFor={id}>
      <div className="relative">
        <span className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-sm text-muted-foreground">{currencySymbol}</span>
        <Input id={id} inputMode="decimal" value={value} onChange={(e) => onChange(e.target.value)} placeholder="0" className="h-11 pl-7 tabular-nums" />
      </div>
    </Field>
  );
}
