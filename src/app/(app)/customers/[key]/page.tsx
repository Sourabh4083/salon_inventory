import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { ArrowLeft, CalendarCheck, HandCoins, MessagesSquare, PhoneCall, Receipt, Send } from "lucide-react";
import { requirePermissionPage } from "@/lib/auth/guards";
import { can } from "@/lib/permissions";
import { phoneKey } from "@/lib/phone";
import { getCustomerProfile, listCustomerTags, type TimelineEvent } from "@/lib/services/customers";
import { rollOverDueReplacements } from "@/lib/services/enquiries";
import { getMessageTemplates, getSettings } from "@/lib/services/settings";
import { RESULT_TEXT } from "@/lib/enquiry-labels";
import { formatDate, formatDateTime, formatMoney } from "@/lib/format";
import { PageHeader } from "@/components/app/page-header";
import { chatIdForPhone } from "@/lib/services/inbox";
import { offersAreOff } from "@/lib/services/broadcasts";
import { BirthdayNote, CustomerActions, CustomerMessages, NewBillButton, OffersSwitch, SourceChip } from "@/components/app/customers";
import { Button } from "@/components/ui/button";

export const metadata: Metadata = { title: "Customer" };

const KIND_WORD = { LEAD: "enquiry", SERVICE: "servicing", REPLACE: "replacement" } as const;

function Event({ e, sym }: { e: TimelineEvent; sym: string }) {
  switch (e.type) {
    case "bill":
      return (
        <>
          <p className="font-medium">
            Visited ·{" "}
            <Link href={`/billing/${e.billId}`} className="text-primary hover:underline">
              {e.billNumber}
            </Link>
            {e.total !== null ? <span className="font-normal"> · {formatMoney(e.total, sym)}</span> : null}
            {Number(e.balanceDue) > 0 ? <span className="font-normal text-destructive"> · owes {formatMoney(e.balanceDue, sym)}</span> : null}
          </p>
          {e.items.length ? <p className="text-muted-foreground">{e.items.join(", ")}</p> : null}
        </>
      );
    case "payment":
      return (
        <p className="font-medium">
          Paid {e.amount !== null ? formatMoney(e.amount, sym) : "the balance"} on{" "}
          <Link href={`/billing/${e.billId}`} className="text-primary hover:underline">
            {e.billNumber}
          </Link>
        </p>
      );
    case "call":
      if (e.result === "WHATSAPP_SENT") {
        return (
          <p className="font-medium">
            {e.note ?? "Reminder"} sent on WhatsApp
            {e.followUpOn ? <span className="font-normal text-muted-foreground"> · next reminder {formatDate(e.followUpOn)}</span> : null}
            <span className="font-normal text-muted-foreground"> · by {e.byName}</span>
          </p>
        );
      }
      return (
        <>
          <p className="font-medium">
            Called ({KIND_WORD[e.kind]}): {RESULT_TEXT[e.result]}
            <span className="font-normal text-muted-foreground"> · by {e.byName}</span>
          </p>
          {e.note ? <p className="text-muted-foreground italic">“{e.note}”</p> : null}
        </>
      );
  }
}

function EventIcon({ e }: { e: TimelineEvent }) {
  const Icon = e.type === "bill" ? Receipt : e.type === "payment" ? HandCoins : e.result === "WHATSAPP_SENT" ? Send : PhoneCall;
  return <Icon className="size-3.5 text-muted-foreground" />;
}

export default async function CustomerPage({ params }: { params: Promise<{ key: string }> }) {
  const user = await requirePermissionPage("customer.view");
  const key = phoneKey((await params).key);
  if (!key) notFound();
  await rollOverDueReplacements();
  const [customer, tags, messages, settings, chatId, offersOff] = await Promise.all([
    getCustomerProfile(key, user),
    listCustomerTags(),
    getMessageTemplates(),
    getSettings(),
    can(user.role, "inbox.use") ? chatIdForPhone(key) : Promise.resolve(null),
    offersAreOff(key),
  ]);
  if (!customer) notFound();
  const sym = settings.currencySymbol;
  const ctx = { templates: messages.templates, shop: settings.businessName, currencySymbol: sym };

  const stats = [
    { label: "Visits", value: String(customer.visits) },
    ...(customer.spent !== null
      ? [
          { label: "Spent", value: formatMoney(customer.spent, sym) },
          { label: "Average bill", value: customer.averageBill ? formatMoney(customer.averageBill, sym) : "—" },
        ]
      : []),
    { label: "Owes", value: formatMoney(customer.owes, sym), alert: Number(customer.owes) > 0 },
    { label: "First visit", value: customer.firstVisit ? formatDate(customer.firstVisit) : "—" },
    { label: "Last visit", value: customer.lastVisit ? formatDate(customer.lastVisit) : "—" },
  ];

  return (
    <div className="space-y-5">
      <Button variant="ghost" size="sm" className="-ml-2 text-muted-foreground" render={<Link href="/customers" />}>
        <ArrowLeft /> Customers
      </Button>
      <PageHeader
        title={customer.name ?? customer.phone}
        description={
          <span className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
            {customer.name ? <span className="tabular-nums">{customer.phone}</span> : null}
            {customer.source === "WHATSAPP_AD" ? <SourceChip source={customer.source} adHeadline={customer.adHeadline} /> : null}
            {customer.servicesElsewhere ? <span>Gets servicing done elsewhere</span> : null}
            <BirthdayNote birthday={customer.birthday} />
          </span>
        }
        actions={
          <>
            {can(user.role, "bill.create") ? <NewBillButton customer={customer} /> : null}
            {chatId ? (
              <Button size="lg" variant="outline" className="h-11 text-emerald-700 dark:text-emerald-400" render={<Link href={`/inbox/${chatId}`} />}>
                <MessagesSquare /> Open chat
              </Button>
            ) : null}
            <CustomerActions customer={customer} tagSuggestions={tags} canEdit={can(user.role, "customer.manage")} canDelete={can(user.role, "customer.delete")} />
          </>
        }
      />

      {customer.tags.length || customer.notes ? (
        <section className="space-y-2 rounded-2xl border bg-card p-4 shadow-xs">
          {customer.tags.length ? (
            <p className="flex flex-wrap gap-1.5">
              {customer.tags.map((t) => (
                <Link key={t} href={`/customers?tag=${encodeURIComponent(t)}`} className="rounded-full border px-2.5 py-0.5 text-xs font-medium text-muted-foreground hover:bg-muted">
                  {t}
                </Link>
              ))}
            </p>
          ) : null}
          {customer.notes ? <p className="text-sm whitespace-pre-line">{customer.notes}</p> : null}
        </section>
      ) : null}

      <dl className="grid grid-cols-2 gap-3 sm:grid-cols-3 xl:grid-cols-6">
        {stats.map((s) => (
          <div key={s.label} className="rounded-2xl border bg-card p-4 shadow-xs">
            <dt className="text-xs text-muted-foreground">{s.label}</dt>
            <dd className={`mt-1 text-lg font-semibold tabular-nums ${"alert" in s && s.alert ? "text-destructive" : ""}`}>{s.value}</dd>
          </div>
        ))}
      </dl>

      <div className="grid grid-cols-1 gap-5 lg:grid-cols-[3fr_2fr]">
        <section className="space-y-3 rounded-2xl border bg-card p-4 shadow-xs sm:p-5">
          <h2 className="flex items-center gap-2 font-heading text-lg">
            <CalendarCheck className="size-4.5 text-primary" /> History
          </h2>
          {customer.timeline.length ? (
            <ol className="space-y-3">
              {customer.timeline.map((e, i) => (
                <li key={`${e.type}-${e.at}-${i}`} className="flex gap-3 text-sm">
                  <span className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-full bg-muted">
                    <EventIcon e={e} />
                  </span>
                  <div className="min-w-0 flex-1">
                    <Event e={e} sym={sym} />
                    <p className="text-xs text-muted-foreground">{formatDateTime(e.at)}</p>
                  </div>
                </li>
              ))}
            </ol>
          ) : (
            <p className="text-sm text-muted-foreground">Nothing yet.</p>
          )}
        </section>

        <div className="space-y-5">
          <CustomerMessages customer={customer} ctx={ctx} canSend={can(user.role, "customer.manage")} />
          <OffersSwitch phoneKey={customer.phoneKey} on={!offersOff} canEdit={can(user.role, "customer.manage")} />
        </div>
      </div>
    </div>
  );
}
