"use client";

import { useId, useState, useTransition } from "react";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { toast } from "sonner";
import { BellRing, Cake, LoaderCircle, Megaphone, MessageCircle, Pencil, Phone, Plus, Receipt, Repeat, Send, Trash2, UserRound } from "lucide-react";
import type { LeadSource } from "@/generated/prisma/enums";
import { createCustomerAction, deleteCustomerAction, updateCustomerAction } from "@/app/actions/customers";
import { whatsappSentAction } from "@/app/actions/enquiries";
import type { CustomerProfileDTO, CustomerRowDTO } from "@/lib/services/customers";
import { LEAD_SOURCES, LOST_AFTER_DAYS, SOURCE_CHIP, SOURCE_LABEL } from "@/lib/customer-labels";
import { MESSAGE_LABEL, fillMessage, whatsappMessageLink, type MessageKind, type MessageTemplates } from "@/lib/customer-messages";
import { formatDate, formatMoney } from "@/lib/format";
import { toDateParam } from "@/lib/dates";
import { addDaysInZone, startOfDayInZone } from "@/lib/timezone";
import { telLink, whatsappLink } from "@/lib/phone";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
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
import { Field } from "@/components/app/field";
import { NativeSelect } from "@/components/app/native-select";

/** The owner's WhatsApp texts, the shop name and currency: everything a message button needs. */
export type MessageContext = { templates: MessageTemplates; shop: string; currencySymbol: string };

/* ---------- Small pieces ---------- */

export function SourceChip({ source, adHeadline, className }: { source: LeadSource; adHeadline?: string | null; className?: string }) {
  return (
    <span className={cn("inline-flex max-w-full items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-semibold tracking-wide uppercase", SOURCE_CHIP[source], className)}>
      {source === "WHATSAPP_AD" ? <Megaphone className="size-3 shrink-0" /> : null}
      <span className="truncate">
        {SOURCE_LABEL[source]}
        {source === "WHATSAPP_AD" && adHeadline ? `: ${adHeadline}` : ""}
      </span>
    </span>
  );
}

function TagChips({ tags }: { tags: string[] }) {
  if (!tags.length) return null;
  return (
    <>
      {tags.map((t) => (
        <Link key={t} href={`/customers?tag=${encodeURIComponent(t)}`} className="rounded-full border px-2 py-0.5 text-[11px] font-medium text-muted-foreground hover:bg-muted">
          {t}
        </Link>
      ))}
    </>
  );
}

function ErrorBox({ error }: { error: string | null }) {
  if (!error) return null;
  return (
    <p role="alert" className="rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-sm text-destructive">
      {error}
    </p>
  );
}

const isLost = (lastVisit: string | null) => lastVisit !== null && new Date(lastVisit) < addDaysInZone(startOfDayInZone(new Date()), -LOST_AFTER_DAYS);

/**
 * "WhatsApp" with the right text already typed (staff press Send in WhatsApp; nothing is sent by the app).
 * With `enquiryId` (a servicing/replacement reminder) the send is also noted on the Calls entry.
 */
export function WhatsappButton({
  phone,
  text,
  enquiryId,
  label = "WhatsApp",
  variant = "outline",
  className,
}: {
  phone: string;
  text: string | null;
  enquiryId?: string | null;
  label?: string;
  variant?: "outline" | "default";
  className?: string;
}) {
  const [pending, start] = useTransition();
  const href = text ? whatsappMessageLink(phone, text) : whatsappLink(phone);
  const onClick = enquiryId
    ? () =>
        start(async () => {
          const res = await whatsappSentAction(enquiryId);
          if (!res.ok) toast.error(res.error);
          else toast.success("Noted: reminder sent", { description: "If they don't come, they're back on Calls in 2 days." });
        })
    : undefined;
  return (
    <Button
      size="lg"
      variant={variant}
      className={cn("h-11", variant === "default" ? "bg-emerald-600 text-white hover:bg-emerald-700" : "text-emerald-700 dark:text-emerald-400", className)}
      render={<a href={href} target="_blank" rel="noreferrer" onClick={onClick} />}
    >
      {pending ? <LoaderCircle className="animate-spin" /> : enquiryId ? <Send /> : <MessageCircle />} {label}
    </Button>
  );
}

/** The best message for this customer right now: their reminder, then money owed, then "we miss you". */
function suggestedMessage(c: CustomerRowDTO, ctx: MessageContext): { kind: MessageKind; text: string } | null {
  if (c.due) {
    const kind = c.due.kind === "REPLACE" ? "replace" : "service";
    return { kind, text: fillMessage(ctx.templates[kind], { name: c.name, product: c.due.product, dueOn: c.due.on, boughtOn: c.due.boughtAt, shop: ctx.shop }) };
  }
  if (Number(c.owes) > 0) return { kind: "payment", text: fillMessage(ctx.templates.payment, { name: c.name, amount: c.owes, shop: ctx.shop, currencySymbol: ctx.currencySymbol }) };
  if (isLost(c.lastVisit)) return { kind: "missYou", text: fillMessage(ctx.templates.missYou, { name: c.name, shop: ctx.shop }) };
  return null;
}

/* ---------- Filters ---------- */

/** Source and tag pickers; they update the URL so the list is filtered on the server. */
export function CustomerFilters({ tags }: { tags: string[] }) {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const [pending, start] = useTransition();
  const set = (name: string, value: string) => {
    const next = new URLSearchParams(params.toString());
    if (value) next.set(name, value);
    else next.delete(name);
    next.delete("page");
    const qs = next.toString();
    start(() => router.replace(qs ? `${pathname}?${qs}` : pathname, { scroll: false }));
  };
  return (
    <div className={cn("grid grid-cols-1 gap-2 sm:grid-cols-2", pending && "opacity-70")}>
      <NativeSelect aria-label="Where they came from" className="h-11" value={params.get("source") ?? ""} onChange={(e) => set("source", e.target.value)}>
        <option value="">Came from: anywhere</option>
        {LEAD_SOURCES.map((s) => (
          <option key={s} value={s}>
            Came from: {SOURCE_LABEL[s]}
          </option>
        ))}
      </NativeSelect>
      <NativeSelect aria-label="Tag" className="h-11" value={params.get("tag") ?? ""} onChange={(e) => set("tag", e.target.value)} disabled={!tags.length && !params.get("tag")}>
        <option value="">{tags.length ? "Any tag" : "No tags yet"}</option>
        {[...new Set([...(params.get("tag") ? [params.get("tag")!] : []), ...tags])].map((t) => (
          <option key={t} value={t}>
            Tag: {t}
          </option>
        ))}
      </NativeSelect>
    </div>
  );
}

/* ---------- List ---------- */

export function CustomerList({
  customers,
  ctx,
  reminderIds,
  emptyText,
}: {
  customers: CustomerRowDTO[];
  ctx: MessageContext;
  /** phoneKey → open servicing/replacement entry, so sending the reminder is noted on Calls. */
  reminderIds: Record<string, string>;
  emptyText: string;
}) {
  if (!customers.length) return <p className="rounded-2xl border border-dashed px-4 py-6 text-center text-sm text-muted-foreground">{emptyText}</p>;
  return (
    <ul className="divide-y rounded-2xl border bg-card shadow-xs">
      {customers.map((c) => {
        const msg = suggestedMessage(c, ctx);
        return (
          <li key={c.id} className="flex flex-col gap-3 px-4 py-3 sm:flex-row sm:items-center">
            <div className="min-w-0 flex-1 space-y-1">
              <p className="flex flex-wrap items-center gap-2">
                <Link href={`/customers/${c.phoneKey}`} className="text-base font-semibold hover:underline">
                  {c.name ?? c.phone}
                </Link>
                <SourceChip source={c.source} adHeadline={c.adHeadline} />
                <TagChips tags={c.tags} />
              </p>
              {c.name ? <p className="text-sm text-muted-foreground tabular-nums">{c.phone}</p> : null}
              <p className="text-xs text-muted-foreground">
                {c.visits ? (
                  <>
                    {c.visits} {c.visits === 1 ? "visit" : "visits"} · last {formatDate(c.lastVisit!)}
                    {c.spent !== null ? <> · spent {formatMoney(c.spent, ctx.currencySymbol)}</> : null}
                  </>
                ) : c.lastMessageAt ? (
                  <>Messaged {formatDate(c.lastMessageAt)} · has not come yet</>
                ) : (
                  <>Added {formatDate(c.firstContactAt)} · has not come yet</>
                )}
              </p>
              {Number(c.owes) > 0 ? <p className="text-xs font-medium text-destructive">Owes {formatMoney(c.owes, ctx.currencySymbol)}</p> : null}
              {c.due ? (
                <p className="flex items-center gap-1.5 text-xs font-medium text-primary">
                  {c.due.kind === "REPLACE" ? <Repeat className="size-3.5" /> : <BellRing className="size-3.5" />}
                  {c.due.kind === "REPLACE" ? "Replacement" : "Servicing"} due {c.due.on ? formatDate(c.due.on) : ""}
                  {c.due.product ? <span className="font-normal text-muted-foreground">· {c.due.product}</span> : null}
                </p>
              ) : null}
            </div>
            <div className="flex shrink-0 flex-wrap items-center gap-2">
              <Button size="lg" variant="outline" className="h-11" render={<a href={telLink(c.phone)} />}>
                <Phone /> Call
              </Button>
              <WhatsappButton
                phone={c.phone}
                text={msg?.text ?? null}
                enquiryId={msg && (msg.kind === "service" || msg.kind === "replace") ? reminderIds[c.phoneKey] : null}
                label={msg ? `WhatsApp: ${MESSAGE_LABEL[msg.kind].title.toLowerCase()}` : "WhatsApp"}
                variant={msg ? "default" : "outline"}
              />
              <Button size="icon-lg" variant="ghost" className="size-11 text-muted-foreground" render={<Link href={`/customers/${c.phoneKey}`} />} aria-label="Open customer page">
                <UserRound />
              </Button>
            </div>
          </li>
        );
      })}
    </ul>
  );
}

/* ---------- Add / edit ---------- */

type FormValues = { phone: string; name: string; source: LeadSource; tags: string; notes: string; birthday: string };

const splitTags = (v: string) =>
  v
    .split(",")
    .map((t) => t.trim())
    .filter(Boolean);

function CustomerForm({
  initial,
  isNew,
  tagSuggestions,
  submit,
  close,
}: {
  initial: FormValues;
  isNew: boolean;
  tagSuggestions: string[];
  submit: (v: FormValues) => Promise<{ ok: true } | { ok: false; error: string; fieldErrors?: Record<string, string> }>;
  close: () => void;
}) {
  const id = useId();
  const [values, setValues] = useState(initial);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const set = (patch: Partial<FormValues>) => setValues((v) => ({ ...v, ...patch }));
  const current = splitTags(values.tags);
  const unused = tagSuggestions.filter((t) => !current.includes(t)).slice(0, 8);

  const onSubmit = (ev: React.FormEvent) => {
    ev.preventDefault();
    setErrors({});
    setError(null);
    start(async () => {
      const res = await submit(values);
      if (!res.ok) {
        setErrors(res.fieldErrors ?? {});
        setError(res.fieldErrors ? null : res.error);
        return;
      }
      close();
    });
  };

  return (
    <form onSubmit={onSubmit} className="space-y-4">
      {isNew ? (
        <Field label="Mobile number" htmlFor={`${id}-phone`} required error={errors.phone}>
          <Input id={`${id}-phone`} className="h-11 text-base" inputMode="tel" value={values.phone} onChange={(e) => set({ phone: e.target.value })} maxLength={25} autoFocus />
        </Field>
      ) : null}
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <Field label="Name" htmlFor={`${id}-name`} error={errors.name}>
          <Input id={`${id}-name`} className="h-11" value={values.name} onChange={(e) => set({ name: e.target.value })} maxLength={120} />
        </Field>
        <Field label="Found us by" htmlFor={`${id}-source`} required error={errors.source}>
          <NativeSelect id={`${id}-source`} className="h-11" value={values.source} onChange={(e) => set({ source: e.target.value as LeadSource })}>
            {LEAD_SOURCES.map((s) => (
              <option key={s} value={s}>
                {SOURCE_LABEL[s]}
              </option>
            ))}
          </NativeSelect>
        </Field>
      </div>
      <Field label="Tags" htmlFor={`${id}-tags`} hint="Separate with commas, e.g. VIP, wig customer, bridal" error={errors.tags}>
        <Input id={`${id}-tags`} className="h-11" value={values.tags} onChange={(e) => set({ tags: e.target.value })} placeholder="VIP, wig customer" />
      </Field>
      {unused.length ? (
        <div className="-mt-2 flex flex-wrap gap-1.5">
          {unused.map((t) => (
            <button key={t} type="button" onClick={() => set({ tags: [...current, t].join(", ") })} className="rounded-full border px-2.5 py-1 text-xs text-muted-foreground hover:bg-muted">
              + {t}
            </button>
          ))}
        </div>
      ) : null}
      <Field label="Birthday" htmlFor={`${id}-birthday`} error={errors.birthday}>
        <Input id={`${id}-birthday`} type="date" className="h-11" value={values.birthday} max={toDateParam(new Date())} onChange={(e) => set({ birthday: e.target.value })} />
      </Field>
      <Field label="Notes" htmlFor={`${id}-notes`} error={errors.notes}>
        <Textarea id={`${id}-notes`} rows={3} value={values.notes} onChange={(e) => set({ notes: e.target.value })} maxLength={1000} placeholder="Hair type, preferences, anything to remember" />
      </Field>
      <ErrorBox error={error} />
      <DialogFooter className="gap-2 sm:gap-2">
        <Button type="button" variant="outline" size="lg" className="h-11" onClick={close} disabled={pending}>
          Cancel
        </Button>
        <Button type="submit" size="lg" className="h-11" disabled={pending}>
          {pending ? <LoaderCircle className="animate-spin" /> : null} Save
        </Button>
      </DialogFooter>
    </form>
  );
}

export function AddCustomerButton({ tagSuggestions }: { tagSuggestions: string[] }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button size="lg" className="h-11" onClick={() => setOpen(true)}>
        <Plus /> Add customer
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle className="font-heading text-xl">Add customer</DialogTitle>
          </DialogHeader>
          {open ? (
            <CustomerForm
              isNew
              initial={{ phone: "", name: "", source: "WALK_IN", tags: "", notes: "", birthday: "" }}
              tagSuggestions={tagSuggestions}
              close={() => setOpen(false)}
              submit={async (v) => {
                const res = await createCustomerAction({ ...v, tags: splitTags(v.tags) });
                if (!res.ok) return res;
                toast.success("Customer added", { description: v.name || v.phone });
                router.push(`/customers/${res.data.phoneKey}`);
                return { ok: true };
              }}
            />
          ) : null}
        </DialogContent>
      </Dialog>
    </>
  );
}

/* ---------- One customer ---------- */

/** Edit and (owner) delete on the customer page. */
export function CustomerActions({ customer: c, tagSuggestions, canEdit, canDelete }: { customer: CustomerProfileDTO; tagSuggestions: string[]; canEdit: boolean; canDelete: boolean }) {
  const router = useRouter();
  const [editing, setEditing] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [pending, start] = useTransition();

  const remove = () =>
    start(async () => {
      const res = await deleteCustomerAction(c.phoneKey);
      if (!res.ok) {
        toast.error(res.error);
        return;
      }
      toast.success("Customer deleted");
      router.push("/customers");
    });

  return (
    <>
      {canEdit ? (
        <Button size="lg" variant="outline" className="h-11" onClick={() => setEditing(true)}>
          <Pencil /> Edit
        </Button>
      ) : null}
      {canDelete ? (
        <Button size="icon-lg" variant="ghost" className="size-11 text-muted-foreground hover:text-destructive" onClick={() => setDeleting(true)} aria-label="Delete customer">
          <Trash2 />
        </Button>
      ) : null}

      <Dialog open={editing} onOpenChange={setEditing}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle className="font-heading text-xl">Edit {c.name ?? c.phone}</DialogTitle>
          </DialogHeader>
          {editing ? (
            <CustomerForm
              isNew={false}
              initial={{ phone: c.phone, name: c.name ?? "", source: c.source, tags: c.tags.join(", "), notes: c.notes ?? "", birthday: c.birthday ? toDateParam(new Date(c.birthday)) : "" }}
              tagSuggestions={tagSuggestions}
              close={() => setEditing(false)}
              submit={async (v) => {
                const res = await updateCustomerAction(c.phoneKey, { name: v.name, source: v.source, tags: splitTags(v.tags), notes: v.notes, birthday: v.birthday });
                if (!res.ok) return res;
                toast.success("Saved");
                return { ok: true };
              }}
            />
          ) : null}
        </DialogContent>
      </Dialog>

      <AlertDialog open={deleting} onOpenChange={setDeleting}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete {c.name ?? c.phone}?</AlertDialogTitle>
            <AlertDialogDescription>
              For when a customer asks the shop to forget them. Their details, notes, tags and WhatsApp messages are deleted. Bills keep the name and number typed on them, because they are the shop&apos;s accounts.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={pending}>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={remove} disabled={pending} className="bg-destructive text-white hover:bg-destructive/90">
              {pending ? <LoaderCircle className="animate-spin" /> : null} Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

/**
 * "Message on WhatsApp": pick a ready text (preview shown), then open WhatsApp with it typed.
 * Servicing/replacement texts are only offered when the customer has such a reminder open.
 */
export function MessagePicker({
  customer: c,
  ctx,
  reminder,
}: {
  customer: CustomerProfileDTO;
  ctx: MessageContext;
  reminder: { id: string; kind: "SERVICE" | "REPLACE"; product: string | null; dueOn: string | null; boughtAt: string | null } | null;
}) {
  const options: { kind: MessageKind; text: string }[] = [];
  if (reminder) {
    const kind = reminder.kind === "REPLACE" ? "replace" : "service";
    options.push({ kind, text: fillMessage(ctx.templates[kind], { name: c.name, product: reminder.product, dueOn: reminder.dueOn, boughtOn: reminder.boughtAt, shop: ctx.shop }) });
  }
  if (Number(c.owes) > 0) options.push({ kind: "payment", text: fillMessage(ctx.templates.payment, { name: c.name, amount: c.owes, shop: ctx.shop, currencySymbol: ctx.currencySymbol }) });
  // "We miss you" only makes sense for someone who has been to the shop.
  if (c.visits > 0) options.push({ kind: "missYou", text: fillMessage(ctx.templates.missYou, { name: c.name, shop: ctx.shop }) });
  const [picked, setPicked] = useState<MessageKind | null>(options[0]?.kind ?? null);
  const current = options.find((o) => o.kind === picked) ?? options[0] ?? null;
  const isReminder = current?.kind === "service" || current?.kind === "replace";

  if (!current) {
    return (
      <section className="space-y-3 rounded-2xl border bg-card p-4 shadow-xs sm:p-5">
        <h2 className="flex items-center gap-2 font-heading text-lg">
          <MessageCircle className="size-4.5 text-emerald-600" /> Message on WhatsApp
        </h2>
        <p className="text-sm text-muted-foreground">They haven&apos;t visited yet. Reply to them in WhatsApp and invite them to the shop.</p>
        <WhatsappButton phone={c.phone} text={null} label="Open the chat" variant="default" />
      </section>
    );
  }

  return (
    <section className="space-y-3 rounded-2xl border bg-card p-4 shadow-xs sm:p-5">
      <h2 className="flex items-center gap-2 font-heading text-lg">
        <MessageCircle className="size-4.5 text-emerald-600" /> Message on WhatsApp
      </h2>
      <div className="flex flex-wrap gap-1.5" role="radiogroup" aria-label="Message">
        {options.map((o) => (
          <button
            key={o.kind}
            type="button"
            role="radio"
            aria-checked={picked === o.kind}
            onClick={() => setPicked(o.kind)}
            className={cn("min-h-9 rounded-full border px-3 text-sm transition-colors", picked === o.kind ? "border-primary bg-primary/10 font-medium text-primary" : "text-muted-foreground hover:bg-muted")}
          >
            {MESSAGE_LABEL[o.kind].title}
          </button>
        ))}
      </div>
      <p className="rounded-xl bg-muted/60 px-3 py-2.5 text-sm whitespace-pre-line">{current.text}</p>
      <div className="flex flex-wrap gap-2">
        <WhatsappButton phone={c.phone} text={current.text} enquiryId={isReminder ? reminder?.id : null} label="Open WhatsApp with this text" variant="default" />
        <WhatsappButton phone={c.phone} text={null} label="Just open the chat" />
      </div>
      <p className="text-xs text-muted-foreground">WhatsApp opens with the text typed: check it and press Send. The owner can change these texts in Settings.</p>
    </section>
  );
}

/** Quick links at the top of the customer page. */
export function CustomerQuickActions({ customer: c, canBill }: { customer: CustomerProfileDTO; canBill: boolean }) {
  return (
    <>
      <Button size="lg" variant="outline" className="h-11" render={<a href={telLink(c.phone)} />}>
        <Phone /> Call
      </Button>
      {canBill ? (
        <Button size="lg" className="h-11" render={<Link href={`/billing/new?phone=${encodeURIComponent(c.phone)}${c.name ? `&name=${encodeURIComponent(c.name)}` : ""}`} />}>
          <Receipt /> New bill
        </Button>
      ) : null}
    </>
  );
}

export function BirthdayNote({ birthday }: { birthday: string | null }) {
  if (!birthday) return null;
  return (
    <span className="inline-flex items-center gap-1">
      <Cake className="size-3.5" /> {formatDate(birthday).slice(0, 6)}
    </span>
  );
}
