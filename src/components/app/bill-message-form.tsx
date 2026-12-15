"use client";

import { useId, useState, useTransition } from "react";
import { toast } from "sonner";
import { LoaderCircle, ReceiptText, RotateCcw } from "lucide-react";
import { setBillMessageAction } from "@/app/actions/settings";
import { BILL_LINK_KEY, BILL_PLACEHOLDERS, DEFAULT_BILL_MESSAGE, buildBillWhatsappMessage } from "@/lib/bill-message";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Field } from "@/components/app/field";

/** A made-up bill for the preview: one paid in full and one with money still due. */
const SAMPLE = {
  customerName: "Priya",
  billNumber: "BILL-000123",
  createdAt: "2026-12-16T06:30:00.000Z",
  items: [
    { name: "Lace Wig", quantity: 1, lineTotal: "9000.00" },
    { name: "Adhesive Tape", quantity: 2, lineTotal: "600.00" },
  ],
  discount: "0.00",
  total: "9600.00",
  amountPaid: "9600.00",
  balanceDue: "0.00",
  payments: [{ method: "UPI", amount: "9600.00" }],
} as unknown as Parameters<typeof buildBillWhatsappMessage>[0];
const SAMPLE_DUE = { ...SAMPLE, amountPaid: "5000.00", balanceDue: "4600.00", payments: [{ method: "CASH", amount: "5000.00" }] } as unknown as Parameters<typeof buildBillWhatsappMessage>[0];
const SAMPLE_LINK = "https://your-app/b/abc123";

/** Settings: the WhatsApp text sent with a bill, with a live preview. */
export function BillMessageForm({ text, shop, currencySymbol }: { text: string; shop: string; currencySymbol: string }) {
  const id = useId();
  const [value, setValue] = useState(text);
  const [showDue, setShowDue] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const missingLink = value.trim() !== "" && !value.includes(BILL_LINK_KEY);

  const save = (ev: React.FormEvent) => {
    ev.preventDefault();
    setError(null);
    start(async () => {
      const res = await setBillMessageAction({ text: value });
      if (!res.ok) {
        setError(res.error);
        toast.error(res.error);
        return;
      }
      if (!value.trim()) setValue(DEFAULT_BILL_MESSAGE);
      toast.success("Bill message saved");
    });
  };

  const preview = buildBillWhatsappMessage(showDue ? SAMPLE_DUE : SAMPLE, SAMPLE_LINK, shop, currencySymbol, value.trim() ? value : DEFAULT_BILL_MESSAGE);

  return (
    <form onSubmit={save} className="space-y-5 rounded-2xl border bg-card p-5 shadow-xs sm:p-6">
      <div>
        <h2 className="flex items-center gap-2 font-heading text-lg">
          <ReceiptText className="size-4.5 text-emerald-600" /> Bill sent on WhatsApp
        </h2>
        <p className="mt-1 text-sm text-muted-foreground">
          The text typed for staff when they tap “Send on WhatsApp” on a bill. Words in curly brackets are filled in for each bill. Put *stars* around words to make them bold in WhatsApp.
        </p>
      </div>
      <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
        <div className="space-y-3">
          <Field label="Message" htmlFor={`${id}-text`} error={error ?? (missingLink ? "Keep {link} in the text, so the customer gets their bill." : undefined)}>
            <Textarea id={`${id}-text`} rows={16} value={value} onChange={(e) => setValue(e.target.value)} maxLength={2000} className="font-mono text-sm" />
          </Field>
          <ul className="grid grid-cols-1 gap-x-4 gap-y-1 text-xs text-muted-foreground sm:grid-cols-2">
            {BILL_PLACEHOLDERS.map((p) => (
              <li key={p.key}>
                <button type="button" className="font-mono font-semibold text-foreground hover:text-primary" onClick={() => setValue((v) => `${v}${v.endsWith("\n") || !v ? "" : " "}${p.key}`)} title="Add to the end of the message">
                  {p.key}
                </button>{" "}
                {p.meaning}
              </li>
            ))}
          </ul>
        </div>
        <div className="space-y-2">
          <div className="flex items-center justify-between gap-2">
            <span className="text-sm font-medium">Preview</span>
            <div className="flex rounded-lg border p-0.5 text-xs" role="group" aria-label="Preview for">
              <button type="button" onClick={() => setShowDue(false)} className={`rounded-md px-2.5 py-1 ${showDue ? "text-muted-foreground" : "bg-muted font-medium"}`} aria-pressed={!showDue}>
                Paid bill
              </button>
              <button type="button" onClick={() => setShowDue(true)} className={`rounded-md px-2.5 py-1 ${showDue ? "bg-muted font-medium" : "text-muted-foreground"}`} aria-pressed={showDue}>
                Pay later bill
              </button>
            </div>
          </div>
          <p className="rounded-xl bg-emerald-50 px-4 py-3 text-sm whitespace-pre-line text-emerald-950 dark:bg-emerald-500/10 dark:text-emerald-100">{preview}</p>
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Button type="submit" size="lg" className="h-11" disabled={pending || missingLink}>
          {pending ? <LoaderCircle className="animate-spin" /> : null} Save bill message
        </Button>
        {value !== DEFAULT_BILL_MESSAGE ? (
          <Button type="button" variant="ghost" size="lg" className="h-11 text-muted-foreground" onClick={() => setValue(DEFAULT_BILL_MESSAGE)}>
            <RotateCcw /> Back to the original text
          </Button>
        ) : null}
      </div>
    </form>
  );
}
