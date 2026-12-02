"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { ExternalLink, History, LoaderCircle, Megaphone, PhoneIncoming, UserRound } from "lucide-react";
import { customerHistoryAction, searchCustomersAction } from "@/app/actions/billing";
import type { CustomerHistoryDTO, CustomerSuggestionDTO } from "@/lib/services/customers";
import type { CalledLeadDTO } from "@/lib/services/enquiries";
import { formatDate, formatMoney } from "@/lib/format";
import { phoneKey } from "@/lib/phone";
import { RESULT_TEXT } from "@/lib/enquiry-labels";
import { BILL_SOURCES, SOURCE_LABEL } from "@/lib/customer-labels";
import type { LeadSource } from "@/generated/prisma/enums";
import { cn } from "@/lib/utils";
import { Input } from "@/components/ui/input";
import { Field } from "@/components/app/field";

/**
 * Customer name and phone on a bill. Typing either suggests past customers (name + number);
 * picking one fills both. Once the phone matches a past customer, their visits and recent
 * bills are shown underneath; a number from the Calls list says the customer came after our call.
 */
export function CustomerFields({
  name,
  phone,
  onNameChange,
  onPhoneChange,
  errors,
  required,
  currencySymbol,
  source,
  onSourceChange,
}: {
  name: string;
  phone: string;
  onNameChange: (v: string) => void;
  onPhoneChange: (v: string) => void;
  errors: Record<string, string>;
  required: boolean;
  currencySymbol: string;
  /** New bills only: "How did you hear about us?" for a number the shop has never seen. */
  source?: LeadSource | null;
  onSourceChange?: (v: LeadSource | null) => void;
}) {
  const [suggestions, setSuggestions] = useState<CustomerSuggestionDTO[]>([]);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const [loading, setLoading] = useState(false);
  const seq = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [history, setHistory] = useState<{ history: CustomerHistoryDTO; calledLead: CalledLeadDTO | null } | null>(null);
  const key = phoneKey(phone);

  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current);
  }, []);

  // Load the history of whoever the phone number belongs to, picked or typed.
  useEffect(() => {
    if (!key) return;
    let stale = false;
    const t = setTimeout(async () => {
      const res = await customerHistoryAction(key);
      if (!stale) setHistory(res.ok ? res.data : null);
    }, 250);
    return () => {
      stale = true;
      clearTimeout(t);
    };
  }, [key]);

  const search = (value: string) => {
    if (timer.current) clearTimeout(timer.current);
    const id = ++seq.current;
    if (value.trim().length < 2) {
      setSuggestions([]);
      setOpen(false);
      setLoading(false);
      return;
    }
    setLoading(true);
    timer.current = setTimeout(async () => {
      const res = await searchCustomersAction(value);
      if (seq.current !== id) return;
      setSuggestions(res.ok ? res.data : []);
      setActive(0);
      setOpen(true);
      setLoading(false);
    }, 180);
  };

  const close = () => {
    ++seq.current;
    setOpen(false);
    setLoading(false);
  };

  const pick = (c: CustomerSuggestionDTO) => {
    onNameChange(c.name ?? name);
    onPhoneChange(c.phone);
    close();
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (!open || !suggestions.length) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const step = e.key === "ArrowDown" ? 1 : -1;
      setActive((i) => (i + step + suggestions.length) % suggestions.length);
    } else if (e.key === "Enter") {
      e.preventDefault();
      pick(suggestions[active]);
    } else if (e.key === "Escape") {
      close();
    }
  };

  const current = key && history?.history.phoneKey === key ? history : null;
  const shown = current && current.history.visits > 0 ? current.history : null;
  const lead = current?.calledLead ?? null;
  const known = current?.history.customer ?? null;
  // Asked once the number is complete and checked: only for someone the shop has never seen.
  const askSource = Boolean(onSourceChange && current && !known);

  return (
    <div className="space-y-3">
      <div className="relative">
        <div className="grid grid-cols-2 gap-3">
          <Field label="Customer name" htmlFor="bill-customer" error={errors.customerName}>
            <Input
              id="bill-customer"
              className="h-11"
              value={name}
              onChange={(e) => {
                onNameChange(e.target.value);
                search(e.target.value);
              }}
              onKeyDown={onKeyDown}
              onBlur={close}
              placeholder={required ? "Required" : "Optional"}
              maxLength={120}
              autoComplete="off"
              aria-invalid={Boolean(errors.customerName)}
            />
          </Field>
          <Field label="Phone" htmlFor="bill-phone" error={errors.customerPhone}>
            <div className="relative">
              <Input
                id="bill-phone"
                className="h-11"
                inputMode="tel"
                value={phone}
                onChange={(e) => {
                  onPhoneChange(e.target.value);
                  search(e.target.value.replace(/\D/g, "").length >= 3 ? e.target.value : "");
                }}
                onKeyDown={onKeyDown}
                onBlur={close}
                placeholder={required ? "Required" : "Optional"}
                maxLength={20}
                autoComplete="off"
                aria-invalid={Boolean(errors.customerPhone)}
              />
              {loading ? <LoaderCircle className="absolute top-1/2 right-3 size-4 -translate-y-1/2 animate-spin text-muted-foreground" /> : null}
            </div>
          </Field>
        </div>

        {open && suggestions.length ? (
          <ul className="absolute inset-x-0 top-full z-20 mt-1 max-h-72 divide-y overflow-y-auto rounded-xl border bg-popover shadow-lg" role="listbox">
            {suggestions.map((c, i) => (
              <li key={c.phoneKey}>
                <button
                  type="button"
                  role="option"
                  aria-selected={i === active}
                  // Keep focus in the input so blur doesn't close the list before the click lands.
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => pick(c)}
                  onMouseEnter={() => setActive(i)}
                  className={`flex w-full items-center gap-3 px-3 py-2.5 text-left transition-colors ${i === active ? "bg-accent" : ""}`}
                >
                  <UserRound className="size-4 shrink-0 text-muted-foreground" />
                  <div className="min-w-0 flex-1">
                    <p className="truncate font-medium">{c.name || "No name"}</p>
                    <p className="truncate text-xs text-muted-foreground tabular-nums">{c.phone}</p>
                  </div>
                  <p className="shrink-0 text-right text-xs text-muted-foreground">
                    {c.visits} {c.visits === 1 ? "visit" : "visits"}
                    <span className="block">last {formatDate(c.lastVisit)}</span>
                  </p>
                </button>
              </li>
            ))}
          </ul>
        ) : null}
      </div>

      {lead ? <CalledLeadNote lead={lead} nameEmpty={!name.trim()} onUseName={onNameChange} /> : null}

      {askSource && onSourceChange ? <SourcePicker value={source ?? null} onChange={onSourceChange} /> : null}

      {known && key ? (
        <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
          {known.source === "WHATSAPP_AD" ? (
            <span className="inline-flex items-center gap-1 font-medium text-fuchsia-700 dark:text-fuchsia-300">
              <Megaphone className="size-3.5" /> Came from a WhatsApp ad{known.adHeadline ? `: ${known.adHeadline}` : ""}
            </span>
          ) : (
            <span>Found us by: {SOURCE_LABEL[known.source]}</span>
          )}
          <Link href={`/customers/${key}`} target="_blank" className="inline-flex items-center gap-1 font-medium text-primary hover:underline">
            Customer page <ExternalLink className="size-3" />
          </Link>
        </p>
      ) : null}

      {shown ? (
        <div className="rounded-xl border bg-muted/40 px-3 py-2.5 text-sm">
          <p className="flex items-center gap-2 font-medium">
            <History className="size-4 text-muted-foreground" />
            Visited {shown.visits} {shown.visits === 1 ? "time" : "times"}
            {shown.lastVisit ? <span className="font-normal text-muted-foreground">· last on {formatDate(shown.lastVisit)}</span> : null}
          </p>
          {Number(shown.owes) > 0 ? <p className="mt-1 text-xs font-medium text-destructive">Still owes {formatMoney(shown.owes, currencySymbol)} from earlier bills</p> : null}
          <ul className="mt-2 space-y-1.5">
            {shown.bills.map((b) => (
              <li key={b.id} className="flex items-start justify-between gap-3">
                <Link href={`/billing/${b.id}`} target="_blank" className="min-w-0 hover:underline">
                  <span className="font-medium">{b.billNumber}</span>
                  <span className="text-muted-foreground"> · {formatDate(b.createdAt)}</span>
                  {b.items.length ? <span className="block truncate text-xs text-muted-foreground">{b.items.join(", ")}</span> : null}
                </Link>
                <span className="shrink-0 tabular-nums">{formatMoney(b.total, currencySymbol)}</span>
              </li>
            ))}
          </ul>
          {shown.visits > shown.bills.length ? (
            <Link href={`/billing?q=${encodeURIComponent(shown.phoneKey)}`} target="_blank" className="mt-2 inline-block text-xs font-medium text-primary hover:underline">
              See all {shown.visits} bills
            </Link>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/** One tap, optional: walk-in unless staff pick something else. */
function SourcePicker({ value, onChange }: { value: LeadSource | null; onChange: (v: LeadSource | null) => void }) {
  const current = value ?? "WALK_IN";
  return (
    <div className="rounded-xl border border-dashed px-3 py-2.5">
      <p className="text-sm font-medium">
        New customer · how did they hear about us? <span className="font-normal text-muted-foreground">(optional)</span>
      </p>
      <div className="mt-2 flex flex-wrap gap-1.5" role="radiogroup" aria-label="How did they hear about us">
        {BILL_SOURCES.map((s) => (
          <button
            key={s}
            type="button"
            role="radio"
            aria-checked={current === s}
            onClick={() => onChange(s === "WALK_IN" ? null : s)}
            className={cn(
              "min-h-9 rounded-full border px-3 text-sm transition-colors",
              current === s ? "border-primary bg-primary/10 font-medium text-primary" : "text-muted-foreground hover:bg-muted",
            )}
          >
            {SOURCE_LABEL[s]}
          </button>
        ))}
      </div>
    </div>
  );
}

/** "Came after our call": the lead on the Calls page this number belongs to, and what they said last. */
function CalledLeadNote({ lead, nameEmpty, onUseName }: { lead: CalledLeadDTO; nameEmpty: boolean; onUseName: (v: string) => void }) {
  const last = lead.lastCall;
  const said = last ? `${RESULT_TEXT[last.result]}${last.followUpOn && (last.result === "COMING" || last.result === "CALL_BACK") ? ` on ${formatDate(last.followUpOn)}` : ""}` : null;
  return (
    <div role="status" className="rounded-xl border border-emerald-300 bg-emerald-50 px-3 py-2.5 text-sm text-emerald-950 dark:border-emerald-500/30 dark:bg-emerald-500/10 dark:text-emerald-100">
      <p className="flex items-center gap-2 font-semibold">
        <PhoneIncoming className="size-4 shrink-0" />
        {lead.callCount > 0 ? "Came after our call" : "From the Calls list (not called yet)"}
      </p>
      <p className="mt-1 text-xs">
        Added {formatDate(lead.addedOn)}
        {last ? (
          <>
            {" "}· called {lead.callCount} {lead.callCount === 1 ? "time" : "times"}, last {formatDate(last.calledAt)} by {last.calledByName}: <span className="font-semibold">{said}</span>
          </>
        ) : null}
        {lead.interest ? <> · asked about: {lead.interest}</> : null}
      </p>
      {last?.note ? <p className="mt-1 text-xs italic">“{last.note}”</p> : null}
      {lead.name && nameEmpty ? (
        <button type="button" className="mt-1.5 text-xs font-semibold underline underline-offset-2" onClick={() => onUseName(lead.name!)}>
          Use name: {lead.name}
        </button>
      ) : null}
    </div>
  );
}
