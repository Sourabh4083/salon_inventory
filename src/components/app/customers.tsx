"use client";

import { useId, useState, useTransition } from "react";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { toast } from "sonner";
import { BellOff, BellRing, Cake, CheckCircle2, LoaderCircle, Megaphone, MessageCircle, Pencil, Receipt, Repeat, Send, Trash2, UserRound } from "lucide-react";
import { customerMessageSentAction, deleteCustomerAction, reminderSentAction, updateCustomerAction } from "@/app/actions/customers";
import { setOffersAction } from "@/app/actions/broadcasts";
import type { CustomerProfileDTO, CustomerReminderDTO, CustomerRowDTO } from "@/lib/services/customers";
import { LOST_AFTER_DAYS, SOURCE_CHIP, SOURCE_LABEL } from "@/lib/customer-labels";
import type { LeadSource } from "@/generated/prisma/enums";
import { MESSAGE_LABEL, STOPPED_TEXT, fillMessage, whatsappMessageLink, type MessageTemplates } from "@/lib/customer-messages";
import { formatDate, formatMoney } from "@/lib/format";
import { toDateParam } from "@/lib/dates";
import { addDaysInZone, startOfDayInZone } from "@/lib/timezone";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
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

/** Where a customer first came from, e.g. "WhatsApp ad: Lace wig sale". */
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

/** The reminder's text, filled in for this customer (the product is never named). */
function reminderText(c: { name: string | null }, r: CustomerReminderDTO, ctx: MessageContext) {
  return fillMessage(ctx.templates[r.text], { name: c.name, date: r.dueOn, shop: ctx.shop });
}

/** One line about the reminder, for the list and the customer page. */
function ReminderLine({ c, className }: { c: { reminder: CustomerReminderDTO | null; servicesElsewhere: boolean }; className?: string }) {
  const r = c.reminder;
  if (!r) return null;
  if (r.finished) {
    return (
      <p className={cn("flex items-center gap-1.5 text-xs text-muted-foreground", className)}>
        <CheckCircle2 className="size-3.5" /> Replacement reminders sent. Nothing more until they buy a new one.
      </p>
    );
  }
  const what = r.text === "service" ? "Servicing reminder" : r.text === "replace" ? "Replacement reminder" : "Second replacement reminder";
  return (
    <p className={cn("flex items-center gap-1.5 text-xs font-medium", r.isDue ? "text-primary" : "text-muted-foreground", className)}>
      {r.kind === "REPLACE" ? <Repeat className="size-3.5" /> : <BellRing className="size-3.5" />}
      {what} {r.isDue ? "due" : "on"} {r.dueOn ? formatDate(r.dueOn) : ""}
      {c.servicesElsewhere ? <span className="font-normal text-muted-foreground">· gets servicing done elsewhere</span> : null}
    </p>
  );
}

/** Takes the place of the send buttons once a customer has written STOP. */
function StoppedNote({ className }: { className?: string }) {
  return (
    <p className={cn("flex items-center gap-1.5 text-xs font-medium text-muted-foreground", className)}>
      <BellOff className="size-3.5 shrink-0" /> {STOPPED_TEXT}
    </p>
  );
}

/**
 * Opens WhatsApp only once the server has agreed (the customer may have written STOP since the
 * page was loaded). The window is opened first: one opened after an await is blocked as a popup.
 */
async function openWhatsappAfter<T extends { ok: boolean }>(url: string, check: () => Promise<T>): Promise<T> {
  const win = window.open("", "_blank");
  try {
    const res = await check();
    if (!res.ok) win?.close();
    else if (win) win.location.href = url;
    else window.location.href = url;
    return res;
  } catch (err) {
    win?.close();
    throw err;
  }
}

/**
 * Opens WhatsApp with the reminder text typed (staff press Send there; the app sends nothing)
 * and notes it as sent, which moves the reminder on to its next date.
 */
function ReminderSendButton({ c, r, ctx, className }: { c: { name: string | null; phone: string }; r: CustomerReminderDTO; ctx: MessageContext; className?: string }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const onClick = () =>
    start(async () => {
      const res = await openWhatsappAfter(whatsappMessageLink(c.phone, reminderText(c, r, ctx)), () => reminderSentAction(r.enquiryId));
      if (!res.ok) {
        toast.error(res.error);
        router.refresh();
        return;
      }
      toast.success("Noted: reminder sent", {
        description: res.data.nextOn ? `Next reminder on ${formatDate(res.data.nextOn)}.` : "That was the last replacement reminder for this purchase.",
      });
      router.refresh();
    });
  return (
    <Button
      size="lg"
      className={cn("h-11 bg-emerald-600 text-white hover:bg-emerald-700", className)}
      onClick={onClick}
      disabled={pending}
    >
      {pending ? <LoaderCircle className="animate-spin" /> : <Send />} Send on WhatsApp
    </Button>
  );
}

/* ---------- Filters ---------- */

/** Tag picker; it updates the URL so the list is filtered on the server. */
export function CustomerFilters({ tags }: { tags: string[] }) {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const [pending, start] = useTransition();
  const set = (value: string) => {
    const next = new URLSearchParams(params.toString());
    if (value) next.set("tag", value);
    else next.delete("tag");
    next.delete("page");
    const qs = next.toString();
    start(() => router.replace(qs ? `${pathname}?${qs}` : pathname, { scroll: false }));
  };
  return (
    <NativeSelect aria-label="Tag" className={cn("h-11", pending && "opacity-70")} value={params.get("tag") ?? ""} onChange={(e) => set(e.target.value)} disabled={!tags.length && !params.get("tag")}>
      <option value="">{tags.length ? "Any tag" : "No tags yet"}</option>
      {[...new Set([...(params.get("tag") ? [params.get("tag")!] : []), ...tags])].map((t) => (
        <option key={t} value={t}>
          Tag: {t}
        </option>
      ))}
    </NativeSelect>
  );
}

/* ---------- List ---------- */

export function CustomerList({ customers, ctx, emptyText }: { customers: CustomerRowDTO[]; ctx: MessageContext; emptyText: string }) {
  if (!customers.length) return <p className="rounded-2xl border border-dashed px-4 py-6 text-center text-sm text-muted-foreground">{emptyText}</p>;
  return (
    <ul className="divide-y rounded-2xl border bg-card shadow-xs">
      {customers.map((c) => (
        <li key={c.id} className="flex flex-col gap-3 px-4 py-3 sm:flex-row sm:items-center">
          <div className="min-w-0 flex-1 space-y-1">
            <p className="flex flex-wrap items-center gap-2">
              <Link href={`/customers/${c.phoneKey}`} className="text-base font-semibold hover:underline">
                {c.name ?? c.phone}
              </Link>
              {c.source === "WHATSAPP_AD" ? <SourceChip source={c.source} adHeadline={c.adHeadline} /> : null}
              <TagChips tags={c.tags} />
            </p>
            {c.name ? <p className="text-sm text-muted-foreground tabular-nums">{c.phone}</p> : null}
            <p className="text-xs text-muted-foreground">
              {c.visits} {c.visits === 1 ? "visit" : "visits"} · last {formatDate(c.lastVisit!)}
              {c.spent !== null ? <> · spent {formatMoney(c.spent, ctx.currencySymbol)}</> : null}
            </p>
            {Number(c.owes) > 0 ? <p className="text-xs font-medium text-destructive">Owes {formatMoney(c.owes, ctx.currencySymbol)}</p> : null}
            <ReminderLine c={c} />
            {c.messagesStopped ? <StoppedNote /> : null}
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-2">
            {c.reminder?.isDue && !c.messagesStopped ? <ReminderSendButton c={c} r={c.reminder} ctx={ctx} /> : null}
            <Button size="icon-lg" variant="ghost" className="size-11 text-muted-foreground" render={<Link href={`/customers/${c.phoneKey}`} />} aria-label="Open customer page">
              <UserRound />
            </Button>
          </div>
        </li>
      ))}
    </ul>
  );
}

/* ---------- Edit ---------- */

type FormValues = { name: string; tags: string; notes: string; birthday: string; servicesElsewhere: boolean };

const splitTags = (v: string) =>
  v
    .split(",")
    .map((t) => t.trim())
    .filter(Boolean);

function CustomerForm({
  initial,
  tagSuggestions,
  submit,
  close,
}: {
  initial: FormValues;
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
      <Field label="Name" htmlFor={`${id}-name`} error={errors.name}>
        <Input id={`${id}-name`} className="h-11" value={values.name} onChange={(e) => set({ name: e.target.value })} maxLength={120} />
      </Field>
      <Field label="Tags" htmlFor={`${id}-tags`} hint="Separate with commas, e.g. VIP, bridal" error={errors.tags}>
        <Input id={`${id}-tags`} className="h-11" value={values.tags} onChange={(e) => set({ tags: e.target.value })} placeholder="VIP, bridal" />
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
      <label htmlFor={`${id}-elsewhere`} className="flex cursor-pointer items-start gap-3 rounded-xl border p-3">
        <Switch id={`${id}-elsewhere`} checked={values.servicesElsewhere} onCheckedChange={(v) => set({ servicesElsewhere: v })} className="mt-0.5" />
        <span className="space-y-0.5">
          <span className="block text-sm font-medium">Gets servicing done elsewhere</span>
          <span className="block text-xs text-muted-foreground">No servicing reminders. The 9-month replacement reminder still comes.</span>
        </span>
      </label>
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
              initial={{ name: c.name ?? "", tags: c.tags.join(", "), notes: c.notes ?? "", birthday: c.birthday ? toDateParam(new Date(c.birthday)) : "", servicesElsewhere: c.servicesElsewhere }}
              tagSuggestions={tagSuggestions}
              close={() => setEditing(false)}
              submit={async (v) => {
                const res = await updateCustomerAction(c.phoneKey, { ...v, tags: splitTags(v.tags) });
                if (!res.ok) return res;
                toast.success("Saved");
                router.refresh();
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
              For when a customer asks the shop to forget them. Their notes, tags and birthday are deleted. Bills keep the name and number typed on them, because they are the shop&apos;s accounts.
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

/** Off = nothing the shop starts goes to this customer (they wrote STOP, or staff switched it off). */
export function MessagesSwitch({ phoneKey, on, canEdit }: { phoneKey: string; on: boolean; canEdit: boolean }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const id = useId();
  const change = (next: boolean) =>
    start(async () => {
      const res = await setOffersAction(phoneKey, next);
      if (!res.ok) return void toast.error(res.error);
      toast.success(next ? "Messages on" : "Messages off: no offers, templates or reminders");
      router.refresh();
    });
  return (
    <label htmlFor={id} className="flex cursor-pointer items-start gap-3 rounded-2xl border bg-card p-4 shadow-xs">
      <Switch id={id} checked={on} onCheckedChange={change} disabled={!canEdit || pending} className="mt-0.5" />
      <span className="space-y-0.5">
        <span className="block text-sm font-medium">Messages on WhatsApp</span>
        <span className="block text-xs text-muted-foreground">{on ? "Gets offers, reminders and templates." : "Asked to stop messages: no offers, reminders or templates. Turn on only if they ask for it. Bills can still be sent."}</span>
      </span>
    </label>
  );
}

/** Payment-due / we-miss-you text: can be sent any time; the last time is shown. */
function OtherMessage({ c, kind, text, lastSentAt, canSend }: { c: CustomerProfileDTO; kind: "payment" | "missYou"; text: string; lastSentAt: string | null; canSend: boolean }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const onClick = () =>
    start(async () => {
      const res = await openWhatsappAfter(whatsappMessageLink(c.phone, text), () => customerMessageSentAction(c.phoneKey, kind));
      if (!res.ok) toast.error(res.error);
      router.refresh();
    });
  return (
    <div className="space-y-2 border-t pt-3">
      <p className="text-sm font-medium">{MESSAGE_LABEL[kind].title}</p>
      <p className="rounded-xl bg-muted/60 px-3 py-2.5 text-sm whitespace-pre-line">{text}</p>
      <div className="flex flex-wrap items-center gap-3">
        {canSend ? (
          <Button size="lg" variant="outline" className="h-11 text-emerald-700 dark:text-emerald-400" onClick={onClick} disabled={pending}>
            {pending ? <LoaderCircle className="animate-spin" /> : <MessageCircle />} Open WhatsApp with this text
          </Button>
        ) : null}
        <span className="text-xs text-muted-foreground">{lastSentAt ? `Last sent ${formatDate(lastSentAt)}` : "Not sent yet"}</span>
      </div>
    </div>
  );
}

/**
 * WhatsApp box on the customer page: the servicing / replacement reminder (sent once, on its
 * day), then the payment-due and we-miss-you texts when they apply. After STOP only the
 * reminder's date is left.
 */
export function CustomerMessages({ customer: c, ctx, canSend }: { customer: CustomerProfileDTO; ctx: MessageContext; canSend: boolean }) {
  const r = c.reminder;
  const owes = Number(c.owes) > 0;
  const lost = isLost(c.lastVisit);
  return (
    <section className="space-y-3 rounded-2xl border bg-card p-4 shadow-xs sm:p-5">
      <h2 className="flex items-center gap-2 font-heading text-lg">
        <MessageCircle className="size-4.5 text-emerald-600" /> WhatsApp
      </h2>
      {r ? (
        <div className="space-y-2">
          <ReminderLine c={c} className="text-sm" />
          {c.messagesStopped ? null : r.isDue ? (
            <>
              <p className="rounded-xl bg-muted/60 px-3 py-2.5 text-sm whitespace-pre-line">{reminderText(c, r, ctx)}</p>
              {canSend ? <ReminderSendButton c={c} r={r} ctx={ctx} /> : null}
            </>
          ) : !r.finished ? (
            <p className="text-xs text-muted-foreground">The send button shows here on that day.</p>
          ) : null}
        </div>
      ) : (
        <p className="text-sm text-muted-foreground">
          {c.servicesElsewhere ? "Gets servicing done elsewhere." : "No servicing reminders: they have not bought a product that needs servicing."}
        </p>
      )}
      {c.messagesStopped ? <StoppedNote className="text-sm" /> : null}
      {owes && !c.messagesStopped ? (
        <OtherMessage
          c={c}
          kind="payment"
          canSend={canSend}
          lastSentAt={c.paymentMsgAt}
          text={fillMessage(ctx.templates.payment, { name: c.name, amount: c.owes, shop: ctx.shop, currencySymbol: ctx.currencySymbol })}
        />
      ) : null}
      {lost && !c.messagesStopped ? <OtherMessage c={c} kind="missYou" canSend={canSend} lastSentAt={c.missYouMsgAt} text={fillMessage(ctx.templates.missYou, { name: c.name, shop: ctx.shop })} /> : null}
      {c.messagesStopped ? null : <p className="text-xs text-muted-foreground">WhatsApp opens with the text typed: check it and press Send. The owner can change these texts in Settings.</p>}
    </section>
  );
}

/** "New bill" with their name and number filled in. */
export function NewBillButton({ customer: c }: { customer: CustomerProfileDTO }) {
  return (
    <Button size="lg" className="h-11" render={<Link href={`/billing/new?phone=${encodeURIComponent(c.phone)}${c.name ? `&name=${encodeURIComponent(c.name)}` : ""}`} />}>
      <Receipt /> New bill
    </Button>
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
