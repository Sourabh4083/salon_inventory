"use client";

import { useEffect, useMemo, useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Banknote, BellRing, Boxes, Check, Clock, CreditCard, Hourglass, LoaderCircle, Minus, Plus, Receipt, Scissors, Search, Smartphone, Split, Trash2, User, X } from "lucide-react";
import { lookupProductByCodeAction, quickSearchProductsAction } from "@/app/actions/products";
import { createBillAction, discardOpenBillAction, saveOpenBillAction, updateBillAction } from "@/app/actions/billing";
import type { ProductDTO } from "@/lib/services/products";
import type { ServiceDTO } from "@/lib/services/billing";
import type { PaymentMethod } from "@/generated/prisma/enums";
import { formatMoney } from "@/lib/format";
import { fromPaise, toPaise, trimMoney } from "@/lib/money";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Field } from "@/components/app/field";
import { StockBadge } from "@/components/app/stock-badge";
import { CustomerFields } from "@/components/app/customer-fields";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";

type Line = {
  key: string;
  kind: "PRODUCT" | "SERVICE";
  productId?: string;
  serviceId?: string | null;
  name: string;
  quantity: number;
  unitPrice: string; // human-typed, e.g. "600"
  available?: number; // products only
  /** Products only: the saved prices, so the Normal / Wholesale switch can fill them in. */
  sellingPrice?: string | null;
  wholesalePrice?: string | null;
};

/** The saved price for a product in this mode; blank when none is saved. */
const listPrice = (p: { sellingPrice?: string | null; wholesalePrice?: string | null }, wholesale: boolean) => trimMoney((wholesale ? p.wholesalePrice : p.sellingPrice) ?? "");

const samePrice = (a: string, b: string) => (a.trim() === "" || b === "" ? a.trim() === b : toPaise(a) === toPaise(b));

const PAYMENTS: { value: PaymentMethod; label: string; icon: React.ComponentType<{ className?: string }> }[] = [
  { value: "CASH", label: "Cash", icon: Banknote },
  { value: "UPI", label: "UPI", icon: Smartphone },
  { value: "CARD", label: "Card", icon: CreditCard },
];

let keySeq = 0;
const nextKey = () => `l${++keySeq}`;

/** A new bill is kept in this browser while it is made, so a reload or a lost connection doesn't lose it. */
const DRAFT_KEY = "new-bill-draft";
const LOST_CONNECTION =
  "Couldn't reach the server. The bill is still here: check the internet and press Complete bill again. If it keeps failing, reload the page; the bill comes back after a reload. It will not be saved twice.";
const LOST_CONNECTION_OPEN = "Couldn't reach the server. The bill is still here: check the internet and press Keep open again.";

type BillDraft = {
  requestKey: string;
  wholesale?: boolean;
  lines: Omit<Line, "key">[];
  serviceIds: string[];
  employeeIds: string[];
  customerName: string;
  customerPhone: string;
  discount: string;
  payment: PaymentMethod;
  payLater: boolean;
  paidNow: string;
  split: boolean;
  parts: Record<PaymentMethod, string>;
  notes: string;
};

function newRequestKey() {
  try {
    return crypto.randomUUID();
  } catch {
    // randomUUID needs https; the shop may open the app over plain http on the local network.
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`;
  }
}

function readDraft(): BillDraft | null {
  try {
    const raw = localStorage.getItem(DRAFT_KEY);
    const draft = raw ? (JSON.parse(raw) as BillDraft) : null;
    return draft && Array.isArray(draft.lines) && typeof draft.requestKey === "string" ? draft : null;
  } catch {
    return null;
  }
}

function writeDraft(draft: BillDraft | null) {
  try {
    if (draft) localStorage.setItem(DRAFT_KEY, JSON.stringify(draft));
    else localStorage.removeItem(DRAFT_KEY);
  } catch {
    // Storage blocked or full: billing still works, the bill just isn't kept across a reload.
  }
}

/** An existing bill loaded into the composer for the owner to change. */
export type BillEditInit = {
  billId: string;
  billNumber: string;
  wholesale: boolean;
  /** "2026-09-27T18:30" in the salon's local time. */
  billedAt: string;
  customerName: string;
  customerPhone: string;
  discount: string;
  paymentMethod: PaymentMethod;
  payLater: boolean;
  /** Pay later: what was paid at the counter. */
  paidNow: string;
  /** Counter money taken in more than one way: what was paid by each. */
  split: Record<PaymentMethod, string> | null;
  /** Set when money was collected after billing; payments are then managed on the bill page. */
  collectedLater: string | null;
  notes: string;
  /** Employees who worked on the customer. */
  employeeIds: string[];
  lines: Omit<Line, "key">[];
  /** Units of each product already on the bill; they count as available again while editing. */
  originalQty: Record<string, number>;
};

/** A bill kept open for a customer still in the shop, loaded to add more or to complete. */
export type OpenBillInit = {
  id: string;
  wholesale: boolean;
  employeeIds: string[];
  customerName: string;
  customerPhone: string;
  discount: string;
  notes: string;
  lines: Omit<Line, "key">[];
};

export function BillComposer({
  services,
  currencySymbol,
  edit,
  open,
  employees = [],
  serviceProductIds = [],
  prefill,
}: {
  services: ServiceDTO[];
  currencySymbol: string;
  edit?: BillEditInit;
  open?: OpenBillInit;
  /** For "Handled by". */
  employees?: { id: string; name: string }[];
  /** Products already on the bill whose category needs servicing (for the mobile-number hint). */
  serviceProductIds?: string[];
  /** "New bill" from a customer's page: their name and number filled in. */
  prefill?: { name: string; phone: string };
}) {
  const router = useRouter();
  const init = edit ?? open;
  const [lines, setLines] = useState<Line[]>(() => (init ? init.lines.map((l) => ({ ...l, key: nextKey() })) : []));
  const [wholesale, setWholesale] = useState(init?.wholesale ?? false);
  /** Prices still at the saved price follow the switch; a price typed by hand stays. */
  const switchWholesale = (next: boolean) => {
    if (next === wholesale) return;
    setWholesale(next);
    setLines((prev) =>
      prev.map((l) => (l.kind === "PRODUCT" && l.sellingPrice !== undefined && samePrice(l.unitPrice, listPrice(l, wholesale)) ? { ...l, unitPrice: listPrice(l, next) } : l)),
    );
  };
  // Products that need servicing: known for loaded lines, learned from search for new ones.
  const [serviceIds, setServiceIds] = useState(() => new Set(serviceProductIds));
  const [employeeIds, setEmployeeIds] = useState<string[]>(init?.employeeIds ?? []);
  const toggleEmployee = (id: string) => {
    setEmployeeIds((prev) => (prev.includes(id) ? prev.filter((e) => e !== id) : [...prev, id]));
    setErrors((prev) => ({ ...prev, employeeIds: "" }));
  };
  const [discarding, setDiscarding] = useState(false);
  const [customerName, setCustomerName] = useState(init?.customerName ?? prefill?.name ?? "");
  const [customerPhone, setCustomerPhone] = useState(init?.customerPhone ?? prefill?.phone ?? "");
  const [discount, setDiscount] = useState(init?.discount ?? "");
  const [payment, setPayment] = useState<PaymentMethod>(edit?.paymentMethod ?? "CASH");
  const [payLater, setPayLater] = useState(edit?.payLater ?? false);
  const [paidNow, setPaidNow] = useState(edit?.paidNow ?? "");
  const [split, setSplit] = useState(Boolean(edit?.split));
  const [parts, setParts] = useState<Record<PaymentMethod, string>>(edit?.split ?? { CASH: "", UPI: "", CARD: "" });
  const paymentsLocked = Boolean(edit?.collectedLater);
  const [notes, setNotes] = useState(init?.notes ?? "");
  const [billedAt, setBilledAt] = useState(edit?.billedAt ?? "");
  const availableFor = (p: ProductDTO) => p.quantity + (edit?.originalQty[p.id] ?? 0);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const [customService, setCustomService] = useState<{ name: string; price: string } | null>(null);
  // Only a brand-new bill is kept in the browser and sent with a key; edits and open bills are already saved.
  const isNew = !edit && !open;
  // Sent with a new bill; the same key on a retry returns the bill already made.
  const [requestKey, setRequestKey] = useState(newRequestKey);
  const draftLoaded = useRef(false);

  const startOver = () => {
    writeDraft(null);
    setLines([]);
    setWholesale(false);
    setServiceIds(new Set());
    setEmployeeIds([]);
    setCustomerName("");
    setCustomerPhone("");
    setDiscount("");
    setPayment("CASH");
    setPayLater(false);
    setPaidNow("");
    setSplit(false);
    setParts({ CASH: "", UPI: "", CARD: "" });
    setNotes("");
    setRequestKey(newRequestKey());
  };

  // A new bill made earlier and not saved (page reloaded, tab closed, connection lost) comes back.
  // Read after mount: browser storage doesn't exist while the page is rendered on the server.
  /* eslint-disable react-hooks/set-state-in-effect */
  useEffect(() => {
    if (!isNew || draftLoaded.current) return;
    draftLoaded.current = true;
    const draft = readDraft();
    if (!draft || draft.lines.length === 0) return;
    setLines(draft.lines.map((l) => ({ ...l, key: nextKey() })));
    setWholesale(Boolean(draft.wholesale));
    setServiceIds(new Set(draft.serviceIds ?? []));
    // Someone who left the shop since can't be picked any more.
    setEmployeeIds((draft.employeeIds ?? []).filter((id) => employees.some((e) => e.id === id)));
    setCustomerName(prefill ? prefill.name : (draft.customerName ?? ""));
    setCustomerPhone(prefill ? prefill.phone : (draft.customerPhone ?? ""));
    setDiscount(draft.discount ?? "");
    if (draft.payment) setPayment(draft.payment);
    setPayLater(Boolean(draft.payLater));
    setPaidNow(draft.paidNow ?? "");
    setSplit(Boolean(draft.split));
    if (draft.parts) setParts(draft.parts);
    setNotes(draft.notes ?? "");
    setRequestKey(draft.requestKey);
    const n = draft.lines.length;
    toast.info(`Your unfinished bill is back (${n} ${n === 1 ? "item" : "items"})`, { action: { label: "Start over", onClick: startOver } });
  }, [isNew, employees]);
  /* eslint-enable react-hooks/set-state-in-effect */

  useEffect(() => {
    if (!isNew || !draftLoaded.current) return;
    const started = lines.length > 0 || customerName.trim() !== "" || customerPhone.trim() !== "" || notes.trim() !== "";
    writeDraft(
      started
        ? {
            requestKey,
            wholesale,
            lines: lines.map((l) => ({
              kind: l.kind,
              productId: l.productId,
              serviceId: l.serviceId,
              name: l.name,
              quantity: l.quantity,
              unitPrice: l.unitPrice,
              available: l.available,
              sellingPrice: l.sellingPrice,
              wholesalePrice: l.wholesalePrice,
            })),
            serviceIds: [...serviceIds],
            employeeIds,
            customerName,
            customerPhone,
            discount,
            payment,
            payLater,
            paidNow,
            split,
            parts,
            notes,
          }
        : null,
    );
  }, [isNew, requestKey, wholesale, lines, serviceIds, employeeIds, customerName, customerPhone, discount, payment, payLater, paidNow, split, parts, notes]);

  const totals = useMemo(() => {
    const subtotal = lines.reduce((sum, l) => sum + toPaise(l.unitPrice) * l.quantity, 0);
    const disc = Math.max(0, toPaise(discount));
    const total = Math.max(0, subtotal - disc);
    const splitSum = PAYMENTS.reduce((n, p) => n + Math.max(0, toPaise(parts[p.value])), 0);
    const paid = split ? splitSum : payLater ? Math.max(0, toPaise(paidNow)) : total;
    return {
      subtotal,
      discount: disc,
      total,
      discountTooBig: disc > subtotal,
      due: Math.max(0, total - paid),
      paidTooMuch: payLater && paid > total,
      splitSum,
      // A split on a bill paid in full has to add up to the total exactly.
      splitOff: split && !payLater && splitSum !== total,
    };
  }, [lines, discount, payLater, paidNow, split, parts]);

  const addProduct = (p: ProductDTO) => {
    if (p.shopUseOnly) {
      toast.error(`${p.name} is only for shop use and can't be sold.`);
      return;
    }
    const available = availableFor(p);
    if (available <= 0) {
      toast.error(`${p.name} is out of stock.`);
      return;
    }
    if (p.needsService && !serviceIds.has(p.id)) setServiceIds((prev) => new Set(prev).add(p.id));
    setLines((prev) => {
      const existing = prev.find((l) => l.kind === "PRODUCT" && l.productId === p.id);
      if (existing) {
        if (existing.quantity >= available) {
          toast.error(`Only ${available} of ${p.name} in stock.`);
          return prev;
        }
        return prev.map((l) => (l === existing ? { ...l, quantity: l.quantity + 1 } : l));
      }
      return [
        ...prev,
        {
          key: nextKey(),
          kind: "PRODUCT",
          productId: p.id,
          name: p.name,
          quantity: 1,
          unitPrice: listPrice(p, wholesale),
          available,
          sellingPrice: p.sellingPrice,
          wholesalePrice: p.wholesalePrice,
        },
      ];
    });
  };

  const addService = (s: ServiceDTO) => {
    setLines((prev) => {
      const existing = prev.find((l) => l.kind === "SERVICE" && l.serviceId === s.id);
      if (existing) return prev.map((l) => (l === existing ? { ...l, quantity: l.quantity + 1 } : l));
      return [...prev, { key: nextKey(), kind: "SERVICE", serviceId: s.id, name: s.name, quantity: 1, unitPrice: trimMoney(s.price) }];
    });
  };

  const addCustomService = () => {
    if (!customService) return;
    const name = customService.name.trim();
    if (!name) return;
    setLines((prev) => [...prev, { key: nextKey(), kind: "SERVICE", serviceId: null, name, quantity: 1, unitPrice: customService.price }]);
    setCustomService(null);
  };

  const update = (key: string, patch: Partial<Line>) => setLines((prev) => prev.map((l) => (l.key === key ? { ...l, ...patch } : l)));
  const remove = (key: string) => setLines((prev) => prev.filter((l) => l.key !== key));

  const submit = () => {
    setErrors({});
    setFormError(null);
    if (!lines.length) return setFormError("Add at least one product or service.");
    for (const l of lines) {
      if (l.unitPrice.trim() === "") return setFormError(`Enter a price for "${l.name}".`);
      if (l.kind === "PRODUCT" && l.available !== undefined && l.quantity > l.available) {
        return setFormError(`Only ${l.available} of "${l.name}" in stock.`);
      }
    }
    if (totals.discountTooBig) return setFormError("Discount cannot be more than the subtotal.");
    if (!paymentsLocked && totals.paidTooMuch) return setFormError("Paid now cannot be more than the bill total.");
    if (!paymentsLocked && totals.splitOff) {
      return setFormError(`The split adds up to ${formatMoney(fromPaise(totals.splitSum), currencySymbol)}, but the bill total is ${formatMoney(fromPaise(totals.total), currencySymbol)}.`);
    }
    if (edit && !billedAt) return setFormError("Enter the bill date and time.");
    const payload = {
      wholesale,
      items: lines.map((l) =>
        l.kind === "PRODUCT"
          ? { kind: "PRODUCT" as const, productId: l.productId!, quantity: l.quantity, unitPrice: l.unitPrice }
          : { kind: "SERVICE" as const, serviceId: l.serviceId ?? undefined, name: l.name, quantity: l.quantity, unitPrice: l.unitPrice },
      ),
      customerName,
      customerPhone,
      discount,
      paymentMethod: payment,
      payLater,
      paidNow: payLater && !split ? paidNow : "",
      split: split ? parts : null,
      notes,
      employeeIds,
    };
    start(async () => {
      let res: Awaited<ReturnType<typeof createBillAction>>;
      try {
        res = edit
          ? await updateBillAction({ ...payload, billId: edit.billId, billedAt })
          : await createBillAction({ ...payload, openBillId: open?.id, ...(isNew ? { requestKey } : {}) });
      } catch {
        // No answer from the server (internet dropped, app just updated): keep everything on screen.
        const message = isNew ? LOST_CONNECTION : "Couldn't reach the server. Check the internet and try again.";
        setFormError(message);
        toast.error(message);
        return;
      }
      if (!res.ok) {
        setErrors(res.fieldErrors ?? {});
        setFormError(res.error);
        toast.error(res.error);
        return;
      }
      if (edit) {
        toast.success(`${res.data.billNumber} updated`, { description: `Total ${formatMoney(res.data.total, currencySymbol)}. Stock and reports updated.` });
        router.push(`/billing/${res.data.id}`);
        return;
      }
      if (isNew) writeDraft(null);
      toast.success(`${res.data.billNumber} saved`, {
        description:
          Number(res.data.balanceDue) > 0
            ? `${formatMoney(res.data.balanceDue, currencySymbol)} to collect later. Stock updated.`
            : `Total ${formatMoney(res.data.total, currencySymbol)}. Stock updated.`,
      });
      router.push(`/billing/${res.data.id}?new=1`);
    });
  };

  /** The customer is still in the shop: save what has been used so far and bill later. */
  const keepOpen = () => {
    setErrors({});
    setFormError(null);
    if (!lines.length) return setFormError("Add at least one product or service.");
    if (!employeeIds.length) {
      const message = employees.length ? "Choose the employee handling this customer." : "No employees yet. The owner can add them under Employees.";
      setErrors({ employeeIds: message });
      return setFormError(message);
    }
    start(async () => {
      let res: Awaited<ReturnType<typeof saveOpenBillAction>>;
      try {
        res = await saveOpenBillAction({
          id: open?.id,
          wholesale,
          employeeIds,
          customerName,
          customerPhone,
          discount,
          notes,
          items: lines.map((l) =>
            l.kind === "PRODUCT"
              ? { kind: "PRODUCT" as const, productId: l.productId!, name: l.name, quantity: l.quantity, unitPrice: l.unitPrice }
              : { kind: "SERVICE" as const, serviceId: l.serviceId ?? null, name: l.name, quantity: l.quantity, unitPrice: l.unitPrice },
          ),
        });
      } catch {
        setFormError(LOST_CONNECTION_OPEN);
        toast.error(LOST_CONNECTION_OPEN);
        return;
      }
      if (!res.ok) {
        setErrors(res.fieldErrors ?? {});
        setFormError(res.error);
        toast.error(res.error);
        return;
      }
      // Kept open on the server now, so the copy in this browser is no longer needed.
      if (isNew) writeDraft(null);
      toast.success("Bill kept open", { description: `${res.data.employeeNames.join(", ")} · ${formatMoney(res.data.total, currencySymbol)} so far.` });
      router.push("/billing");
    });
  };

  const discard = () => {
    if (!open) return;
    start(async () => {
      const res = await discardOpenBillAction(open.id);
      if (!res.ok) {
        toast.error(res.error);
        return;
      }
      toast.success("Open bill discarded");
      router.push("/billing");
    });
  };

  return (
    <div className="grid grid-cols-1 gap-5 lg:grid-cols-5 lg:items-start">
      {/* Left: add items */}
      <div className="space-y-5 lg:col-span-3">
        <section className="rounded-2xl border bg-card p-4 shadow-xs sm:p-5">
          <h2 className="font-heading text-lg">Products</h2>
          <p className="mt-0.5 text-sm text-muted-foreground">Scan a barcode or search by name. Enter adds the first match.</p>
          <ProductSearch onPick={addProduct} currencySymbol={currencySymbol} availableFor={availableFor} wholesale={wholesale} />
        </section>

        <section className="rounded-2xl border bg-card p-4 shadow-xs sm:p-5">
          <h2 className="flex items-center gap-2 font-heading text-lg">
            <Scissors className="size-4.5 text-primary" /> Services
          </h2>
          {services.length ? (
            <ul className="mt-3 flex flex-wrap gap-2">
              {services.map((s) => (
                <li key={s.id}>
                  <button
                    type="button"
                    onClick={() => addService(s)}
                    className="flex min-h-11 items-center gap-2 rounded-xl border bg-background px-3 py-2 text-left text-sm transition-colors hover:bg-accent active:translate-y-px"
                  >
                    <Plus className="size-4 text-muted-foreground" />
                    <span className="font-medium">{s.name}</span>
                    <span className="text-muted-foreground">{formatMoney(s.price, currencySymbol)}</span>
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="mt-3 text-sm text-muted-foreground">No saved services yet. The owner can add them in Settings, or add a one-off service below.</p>
          )}
          {customService ? (
            <div className="mt-3 flex flex-col gap-2 rounded-xl border border-dashed p-3 sm:flex-row sm:items-end">
              <Field label="Service name" htmlFor="custom-service-name" className="flex-1">
                <Input
                  id="custom-service-name"
                  autoFocus
                  className="h-11"
                  value={customService.name}
                  onChange={(e) => setCustomService({ ...customService, name: e.target.value })}
                  onKeyDown={(e) => e.key === "Enter" && (e.preventDefault(), addCustomService())}
                  placeholder="e.g. Hair wash"
                  maxLength={120}
                />
              </Field>
              <Field label="Price" htmlFor="custom-service-price" className="sm:w-36">
                <Input
                  id="custom-service-price"
                  className="h-11"
                  inputMode="decimal"
                  value={customService.price}
                  onChange={(e) => setCustomService({ ...customService, price: e.target.value })}
                  onKeyDown={(e) => e.key === "Enter" && (e.preventDefault(), addCustomService())}
                  placeholder="0"
                />
              </Field>
              <div className="flex gap-2">
                <Button type="button" size="lg" className="h-11" onClick={addCustomService} disabled={!customService.name.trim() || customService.price.trim() === ""}>
                  Add
                </Button>
                <Button type="button" size="lg" variant="ghost" className="h-11" onClick={() => setCustomService(null)} aria-label="Cancel">
                  <X />
                </Button>
              </div>
            </div>
          ) : (
            <Button type="button" variant="outline" size="lg" className="mt-3 h-11" onClick={() => setCustomService({ name: "", price: "" })}>
              <Plus /> One-off service
            </Button>
          )}
        </section>
      </div>

      {/* Right: the bill */}
      <section className="rounded-2xl border bg-card shadow-xs lg:sticky lg:top-6 lg:col-span-2">
        <div className="flex items-center justify-between border-b px-4 py-3 sm:px-5">
          <h2 className="flex items-center gap-2 font-heading text-lg">
            <Receipt className="size-4.5 text-primary" /> Bill
          </h2>
          <span className="text-sm text-muted-foreground">
            {lines.length} {lines.length === 1 ? "line" : "lines"}
          </span>
        </div>

        <div className="border-b px-4 py-3 sm:px-5">
          <div role="radiogroup" aria-label="Bill type" className="grid grid-cols-2 gap-2">
            <PaymentOption selected={!wholesale} onClick={() => switchWholesale(false)} icon={User} label="Normal" />
            <PaymentOption selected={wholesale} onClick={() => switchWholesale(true)} icon={Boxes} label="Wholesale" />
          </div>
          {wholesale ? <p className="mt-2 text-xs text-muted-foreground">Wholesale prices are filled in; you can change them. No servicing reminders are started.</p> : null}
        </div>

        {lines.length === 0 ? (
          <p className="px-5 py-10 text-center text-sm text-muted-foreground">Nothing added yet. Scan or search a product, or tap a service.</p>
        ) : (
          <ul className="divide-y">
            {lines.map((l) => {
              const lineTotal = toPaise(l.unitPrice) * l.quantity;
              const over = l.kind === "PRODUCT" && l.available !== undefined && l.quantity > l.available;
              return (
                <li key={l.key} className="space-y-2 px-4 py-3 sm:px-5">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <p className="truncate font-medium">{l.name}</p>
                      <p className="text-xs text-muted-foreground">
                        {l.kind === "SERVICE" ? "Service" : l.available !== undefined ? `${l.available} in stock` : "Product"}
                      </p>
                    </div>
                    <button type="button" onClick={() => remove(l.key)} className="flex size-9 shrink-0 items-center justify-center rounded-lg text-muted-foreground hover:bg-muted hover:text-destructive" aria-label={`Remove ${l.name}`}>
                      <Trash2 className="size-4" />
                    </button>
                  </div>
                  <div className="flex items-center gap-2">
                    <div className="flex items-center rounded-xl border">
                      <button type="button" className="flex size-10 items-center justify-center rounded-l-xl hover:bg-muted disabled:opacity-40" onClick={() => update(l.key, { quantity: Math.max(1, l.quantity - 1) })} disabled={l.quantity <= 1} aria-label="Decrease">
                        <Minus className="size-4" />
                      </button>
                      <input
                        type="number"
                        inputMode="numeric"
                        min={1}
                        value={l.quantity}
                        onChange={(e) => update(l.key, { quantity: Math.max(1, Number.parseInt(e.target.value || "1", 10) || 1) })}
                        className={cn("h-10 w-12 border-x bg-background text-center text-base font-semibold tabular-nums outline-none", over && "text-destructive")}
                        aria-label="Quantity"
                      />
                      <button
                        type="button"
                        className="flex size-10 items-center justify-center rounded-r-xl hover:bg-muted disabled:opacity-40"
                        onClick={() => update(l.key, { quantity: l.quantity + 1 })}
                        disabled={l.kind === "PRODUCT" && l.available !== undefined && l.quantity >= l.available}
                        aria-label="Increase"
                      >
                        <Plus className="size-4" />
                      </button>
                    </div>
                    <div className="relative flex-1">
                      <span className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-sm text-muted-foreground">{currencySymbol}</span>
                      <Input
                        inputMode="decimal"
                        value={l.unitPrice}
                        onChange={(e) => update(l.key, { unitPrice: e.target.value })}
                        className="h-10 pl-7 text-right tabular-nums"
                        placeholder="Price"
                        aria-label={`Unit price for ${l.name}`}
                      />
                    </div>
                    <p className="w-24 shrink-0 text-right font-semibold tabular-nums">{formatMoney(fromPaise(lineTotal), currencySymbol)}</p>
                  </div>
                  {wholesale && l.kind === "PRODUCT" && l.wholesalePrice === null ? (
                    <p className="text-xs text-amber-700 dark:text-amber-300">
                      No wholesale price saved{l.sellingPrice ? ` (normal ${formatMoney(l.sellingPrice, currencySymbol)})` : ""}. {l.unitPrice.trim() === "" ? "Type the price." : ""}
                    </p>
                  ) : null}
                  {over ? <p className="text-xs text-destructive">Only {l.available} in stock.</p> : null}
                </li>
              );
            })}
          </ul>
        )}

        <div className="space-y-4 border-t px-4 py-4 sm:px-5">
          <Field label="Handled by" htmlFor="bill-employees" error={errors.employeeIds}>
            {employees.length ? (
              <div id="bill-employees" role="group" aria-label="Handled by" className="flex flex-wrap gap-2">
                {employees.map((e) => {
                  const selected = employeeIds.includes(e.id);
                  return (
                    <button
                      key={e.id}
                      type="button"
                      aria-pressed={selected}
                      onClick={() => toggleEmployee(e.id)}
                      className={cn(
                        "flex h-10 items-center gap-1.5 rounded-xl border px-3 text-sm font-medium transition-colors",
                        selected ? "border-primary bg-primary/10 text-primary" : "bg-background hover:bg-accent",
                      )}
                    >
                      {selected ? <Check className="size-4" /> : null} {e.name}
                    </button>
                  );
                })}
              </div>
            ) : (
              <p className="text-sm text-muted-foreground">No employees yet. The owner can add them under Employees.</p>
            )}
            <p className="mt-1.5 text-xs text-muted-foreground">Tap everyone who worked on this customer. Needed to keep the bill open.</p>
          </Field>

          <CustomerFields
            name={customerName}
            phone={customerPhone}
            onNameChange={setCustomerName}
            onPhoneChange={setCustomerPhone}
            errors={errors}
            required={payLater}
            currencySymbol={currencySymbol}
          />
          {!wholesale && !customerPhone.trim() && lines.some((l) => l.productId && serviceIds.has(l.productId)) ? (
            <p className="-mt-2 flex items-start gap-2 rounded-xl bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:bg-amber-500/10 dark:text-amber-200">
              <BellRing className="mt-0.5 size-4 shrink-0" /> Add the customer&apos;s mobile to get WhatsApp servicing reminders on the Customers page.
            </p>
          ) : null}

          {edit ? (
            <Field label="Bill date & time" htmlFor="bill-date" error={errors.billedAt}>
              <Input id="bill-date" type="datetime-local" className="h-11" value={billedAt} onChange={(e) => setBilledAt(e.target.value)} aria-invalid={Boolean(errors.billedAt)} />
            </Field>
          ) : null}

          {paymentsLocked ? (
            <p className="rounded-xl border bg-muted/40 px-3 py-2.5 text-sm text-muted-foreground">
              {formatMoney(edit!.collectedLater, currencySymbol)} was collected after billing. Add or remove payments on the bill page; the balance updates to the new total.
            </p>
          ) : (
            <Field label="Payment" htmlFor="bill-payment">
              <div className="grid grid-cols-2 gap-2" role="radiogroup" id="bill-payment">
                {PAYMENTS.map((p) => (
                  <PaymentOption
                    key={p.value}
                    selected={!payLater && !split && payment === p.value}
                    onClick={() => {
                      setPayLater(false);
                      setSplit(false);
                      setPayment(p.value);
                    }}
                    icon={p.icon}
                    label={p.label}
                  />
                ))}
                <PaymentOption
                  selected={!payLater && split}
                  onClick={() => {
                    setPayLater(false);
                    setSplit(true);
                  }}
                  icon={Split}
                  label="Split"
                />
                <PaymentOption
                  selected={payLater}
                  onClick={() => {
                    setPayLater(true);
                    setSplit(false);
                  }}
                  icon={Clock}
                  label="Pay later"
                  className="col-span-2"
                />
              </div>
              {split && !payLater ? (
                <div className="mt-3 space-y-2 rounded-xl border bg-muted/40 p-3">
                  <SplitInputs parts={parts} onChange={setParts} currencySymbol={currencySymbol} invalid={totals.splitSum > totals.total} />
                  <p className={cn("text-xs", totals.splitOff ? "font-medium text-destructive" : "text-muted-foreground")}>
                    {totals.splitSum < totals.total
                      ? `${formatMoney(fromPaise(totals.total - totals.splitSum), currencySymbol)} more to enter.`
                      : totals.splitSum > totals.total
                        ? `${formatMoney(fromPaise(totals.splitSum - totals.total), currencySymbol)} more than the bill total.`
                        : "Adds up to the bill total."}
                  </p>
                </div>
              ) : null}
              {payLater ? (
                <div className="mt-3 space-y-2 rounded-xl border border-orange-200 bg-orange-50/60 p-3 dark:border-orange-500/30 dark:bg-orange-500/5">
                  {split ? (
                    <>
                      <p className="text-sm font-medium">Paid now</p>
                      <SplitInputs parts={parts} onChange={setParts} currencySymbol={currencySymbol} invalid={totals.paidTooMuch} />
                    </>
                  ) : (
                    <div className="flex items-center justify-between gap-3">
                      <label htmlFor="bill-paid-now" className="text-sm font-medium">
                        Paid now <span className="font-normal text-muted-foreground">(optional)</span>
                      </label>
                      <div className="relative w-32">
                        <span className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-sm text-muted-foreground">{currencySymbol}</span>
                        <Input
                          id="bill-paid-now"
                          inputMode="decimal"
                          value={paidNow}
                          onChange={(e) => setPaidNow(e.target.value)}
                          className={cn("h-9 bg-background pl-7 text-right tabular-nums", totals.paidTooMuch && "border-destructive")}
                          placeholder="0"
                          aria-invalid={Boolean(errors.paidNow)}
                        />
                      </div>
                    </div>
                  )}
                  {split || toPaise(paidNow) > 0 ? (
                    <div className="grid grid-cols-4 gap-2" role="radiogroup" aria-label="Paid now by">
                      {PAYMENTS.map((p) => (
                        <PaymentOption
                          key={p.value}
                          selected={!split && payment === p.value}
                          onClick={() => {
                            setSplit(false);
                            setPayment(p.value);
                          }}
                          icon={p.icon}
                          label={p.label}
                          small
                        />
                      ))}
                      <PaymentOption selected={split} onClick={() => setSplit(true)} icon={Split} label="Split" small />
                    </div>
                  ) : null}
                  <p className="text-xs text-muted-foreground">Enter the customer&apos;s name and phone. Collect the rest from the bill page.</p>
                </div>
              ) : null}
            </Field>
          )}

          <div className="space-y-1.5 text-sm">
            <div className="flex items-center justify-between">
              <span className="text-muted-foreground">Subtotal</span>
              <span className="tabular-nums">{formatMoney(fromPaise(totals.subtotal), currencySymbol)}</span>
            </div>
            <div className="flex items-center justify-between gap-3">
              <label htmlFor="bill-discount" className="text-muted-foreground">
                Discount
              </label>
              <div className="relative w-32">
                <span className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-sm text-muted-foreground">{currencySymbol}</span>
                <Input id="bill-discount" inputMode="decimal" value={discount} onChange={(e) => setDiscount(e.target.value)} className={cn("h-9 pl-7 text-right tabular-nums", totals.discountTooBig && "border-destructive")} placeholder="0" />
              </div>
            </div>
            <div className="flex items-center justify-between border-t pt-2 text-base">
              <span className="font-semibold">Total</span>
              <span className="text-2xl font-semibold tabular-nums">{formatMoney(fromPaise(totals.total), currencySymbol)}</span>
            </div>
            {!paymentsLocked && payLater ? (
              <div className="flex items-center justify-between font-semibold text-orange-700 dark:text-orange-300">
                <span>Balance due</span>
                <span className="tabular-nums">{formatMoney(fromPaise(totals.due), currencySymbol)}</span>
              </div>
            ) : null}
          </div>

          <Field label="Notes" htmlFor="bill-notes">
            <Input id="bill-notes" className="h-11" value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="Optional" maxLength={500} />
          </Field>

          {formError ? (
            <p role="alert" className="rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-sm text-destructive">
              {formError}
            </p>
          ) : null}

          <Button type="button" size="lg" className="h-12 w-full text-base" onClick={submit} disabled={pending || lines.length === 0}>
            {pending ? <LoaderCircle className="animate-spin" /> : <Receipt />} {edit ? "Save changes" : "Complete bill"} · {formatMoney(fromPaise(totals.total), currencySymbol)}
          </Button>
          {edit ? null : (
            <>
              <Button type="button" size="lg" variant="outline" className="h-12 w-full text-base" onClick={keepOpen} disabled={pending || lines.length === 0}>
                <Hourglass /> Keep open
              </Button>
              <p className="text-center text-xs text-muted-foreground">Customer still in the shop? Keep the bill open and add products as they are used.</p>
            </>
          )}
          {open ? (
            <Button type="button" size="lg" variant="ghost" className="h-11 w-full text-destructive hover:text-destructive" onClick={() => setDiscarding(true)} disabled={pending}>
              <Trash2 /> Discard open bill
            </Button>
          ) : null}
        </div>
      </section>

      {open ? (
        <AlertDialog open={discarding} onOpenChange={setDiscarding}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Discard this open bill?</AlertDialogTitle>
              <AlertDialogDescription>Everything noted on it is removed and no bill is made. Stock is not changed. This cannot be undone.</AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel disabled={pending}>Keep it</AlertDialogCancel>
              <AlertDialogAction onClick={discard} disabled={pending} variant="destructive">
                {pending ? <LoaderCircle className="animate-spin" /> : null}
                Discard
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      ) : null}
    </div>
  );
}

function PaymentOption({
  selected,
  onClick,
  icon: Icon,
  label,
  small,
  className,
}: {
  selected: boolean;
  onClick: () => void;
  icon: React.ComponentType<{ className?: string }>;
  label: string;
  small?: boolean;
  className?: string;
}) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={selected}
      onClick={onClick}
      className={cn(
        "flex items-center justify-center gap-2 rounded-xl border text-sm font-medium transition-colors",
        small ? "h-9" : "h-11",
        selected ? "border-primary bg-primary/10 text-primary" : "bg-background hover:bg-accent",
        className,
      )}
    >
      <Icon className="size-4" /> {label}
    </button>
  );
}

/** One amount box per payment method, for a bill paid partly one way and partly another. */
function SplitInputs({
  parts,
  onChange,
  currencySymbol,
  invalid,
}: {
  parts: Record<PaymentMethod, string>;
  onChange: (parts: Record<PaymentMethod, string>) => void;
  currencySymbol: string;
  invalid: boolean;
}) {
  return (
    <>
      {PAYMENTS.map(({ value, label, icon: Icon }) => (
        <div key={value} className="flex items-center justify-between gap-3">
          <label htmlFor={`bill-split-${value}`} className="flex items-center gap-2 text-sm font-medium">
            <Icon className="size-4 text-muted-foreground" /> {label}
          </label>
          <div className="relative w-32">
            <span className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-sm text-muted-foreground">{currencySymbol}</span>
            <Input
              id={`bill-split-${value}`}
              inputMode="decimal"
              value={parts[value]}
              onChange={(e) => onChange({ ...parts, [value]: e.target.value })}
              className={cn("h-9 bg-background pl-7 text-right tabular-nums", invalid && "border-destructive")}
              placeholder="0"
            />
          </div>
        </div>
      ))}
    </>
  );
}

function ProductSearch({ onPick, currencySymbol, availableFor, wholesale }: { wholesale: boolean; onPick: (p: ProductDTO) => void; currencySymbol: string; availableFor: (p: ProductDTO) => number }) {
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<ProductDTO[]>([]);
  const [loading, setLoading] = useState(false);
  const seq = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  // Cancel any in-flight debounce when the component unmounts.
  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current);
  }, []);

  const onQueryChange = (value: string) => {
    setQuery(value);
    if (timer.current) clearTimeout(timer.current);
    const id = ++seq.current;
    if (!value.trim()) {
      setResults([]);
      setLoading(false);
      return;
    }
    setLoading(true);
    timer.current = setTimeout(async () => {
      const res = await quickSearchProductsAction(value, true);
      if (seq.current !== id) return;
      setResults(res.ok ? res.data : []);
      setLoading(false);
    }, 180);
  };

  const pick = (p: ProductDTO) => {
    onPick(p);
    onQueryChange("");
    inputRef.current?.focus();
  };

  const onEnter = async () => {
    const code = query.trim();
    if (!code) return;
    // USB scanners type the code then press Enter: try an exact match first.
    const exact = await lookupProductByCodeAction(code);
    if (exact.ok && exact.data) return pick(exact.data);
    if (results.length) return pick(results[0]);
    toast.error(`No product matches "${code}".`);
  };

  return (
    <div className="mt-3">
      <div className="relative">
        <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" />
        <Input
          ref={inputRef}
          autoFocus
          value={query}
          onChange={(e) => onQueryChange(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              void onEnter();
            }
          }}
          placeholder="Scan barcode or search name, SKU..."
          className="h-12 pl-9 text-base"
          autoComplete="off"
        />
        {loading ? <LoaderCircle className="absolute top-1/2 right-3 size-4 -translate-y-1/2 animate-spin text-muted-foreground" /> : null}
      </div>
      {query.trim() && !loading ? (
        <ul className="mt-2 max-h-72 divide-y overflow-y-auto rounded-xl border">
          {results.length === 0 ? (
            <li className="py-6 text-center text-sm text-muted-foreground">No products match “{query}”.</li>
          ) : (
            results.map((p) => (
              <li key={p.id}>
                <button
                  type="button"
                  disabled={availableFor(p) === 0}
                  onClick={() => pick(p)}
                  className="flex w-full items-center gap-3 px-3 py-2.5 text-left transition-colors hover:bg-accent disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <div className="min-w-0 flex-1">
                    <p className="truncate font-medium">{p.name}</p>
                    <p className="truncate text-xs text-muted-foreground">
                      {p.categoryName} · {wholesale ? (p.wholesalePrice ? `${formatMoney(p.wholesalePrice, currencySymbol)} wholesale` : "no wholesale price") : formatMoney(p.sellingPrice, currencySymbol)}
                      {p.barcode ? ` · ${p.barcode}` : ""}
                    </p>
                  </div>
                  <div className="text-right">
                    <p className="font-semibold tabular-nums">{p.quantity}</p>
                    <StockBadge status={p.stockStatus} />
                  </div>
                </button>
              </li>
            ))
          )}
        </ul>
      ) : null}
    </div>
  );
}
