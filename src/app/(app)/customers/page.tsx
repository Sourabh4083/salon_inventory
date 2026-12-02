import type { Metadata } from "next";
import Link from "next/link";
import { Suspense } from "react";
import { requirePermissionPage } from "@/lib/auth/guards";
import { can } from "@/lib/permissions";
import { parsePaging } from "@/lib/paging";
import { customerViewCounts, listCustomerTags, listCustomers, openReminderIds } from "@/lib/services/customers";
import { getMessageTemplates, getSettings } from "@/lib/services/settings";
import { CUSTOMER_VIEWS, CUSTOMER_VIEW_LABEL, LEAD_SOURCES, type CustomerView } from "@/lib/customer-labels";
import type { LeadSource } from "@/generated/prisma/enums";
import { PageHeader } from "@/components/app/page-header";
import { OrderSearch } from "@/components/app/order-search";
import { Pagination } from "@/components/app/pagination";
import { DownloadExcelButton } from "@/components/app/download-excel-button";
import { AddCustomerButton, CustomerFilters, CustomerList } from "@/components/app/customers";
import { cn } from "@/lib/utils";

export const metadata: Metadata = { title: "Customers" };

const EMPTY: Record<CustomerView, string> = {
  all: "No customers yet. They appear by themselves when a bill has a phone number, numbers are added on Calls, or someone messages the shop on WhatsApp.",
  due: "Nobody is due for servicing or a replacement this week.",
  owes: "Nobody owes money.",
  lost: "Everyone has visited in the last 60 days.",
  new: "No new customers this month yet.",
  never: "Everyone who got in touch has visited.",
};

export default async function CustomersPage({ searchParams }: { searchParams: Promise<{ q?: string; view?: string; source?: string; tag?: string; page?: string; size?: string }> }) {
  const user = await requirePermissionPage("customer.view");
  const params = await searchParams;
  const view: CustomerView = CUSTOMER_VIEWS.includes(params.view as CustomerView) ? (params.view as CustomerView) : "all";
  const source = LEAD_SOURCES.includes(params.source as LeadSource) ? (params.source as LeadSource) : undefined;
  const tag = params.tag?.trim() || undefined;

  const [result, counts, tags, messages, settings] = await Promise.all([
    listCustomers({ search: params.q, view, source, tag, ...parsePaging(params) }, user),
    customerViewCounts(user),
    listCustomerTags(),
    getMessageTemplates(),
    getSettings(),
  ]);
  const reminders = await openReminderIds(result.items.filter((c) => c.due).map((c) => c.phoneKey));
  const ctx = { templates: messages.templates, shop: settings.businessName, currencySymbol: settings.currencySymbol };

  const viewHref = (v: CustomerView) => {
    const q = new URLSearchParams();
    if (v !== "all") q.set("view", v);
    if (source) q.set("source", source);
    if (tag) q.set("tag", tag);
    const s = q.toString();
    return s ? `/customers?${s}` : "/customers";
  };
  const badge: Partial<Record<CustomerView, number>> = { due: counts.due, owes: counts.owes, lost: counts.lost };

  return (
    <div className="space-y-5">
      <PageHeader
        title="Customers"
        description="Everyone who bought, called or messaged the shop, with where they came from. Tap a name to see their whole history."
        actions={
          <>
            {can(user.role, "data.export") ? <DownloadExcelButton kind="customers" /> : null}
            {can(user.role, "customer.manage") ? <AddCustomerButton tagSuggestions={tags} /> : null}
          </>
        }
      />

      <nav aria-label="Customer lists" className="flex gap-1 overflow-x-auto rounded-xl bg-muted p-1">
        {CUSTOMER_VIEWS.map((v) => (
          <Link
            key={v}
            href={viewHref(v)}
            aria-current={v === view ? "page" : undefined}
            className={cn(
              "inline-flex min-h-10 shrink-0 items-center gap-2 rounded-lg px-3 text-sm font-medium whitespace-nowrap transition-colors",
              v === view ? "bg-background text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground",
            )}
          >
            {CUSTOMER_VIEW_LABEL[v]}
            {badge[v] ? <span className="rounded-full bg-primary/10 px-1.5 text-xs text-primary tabular-nums">{badge[v]}</span> : null}
          </Link>
        ))}
      </nav>

      <div className="grid grid-cols-1 gap-2 lg:grid-cols-[2fr_3fr]">
        <Suspense>
          <OrderSearch placeholder="Search name, number or tag..." />
        </Suspense>
        <Suspense>
          <CustomerFilters tags={tags} />
        </Suspense>
      </div>

      <p className="text-sm text-muted-foreground">
        {result.total} {result.total === 1 ? "customer" : "customers"}
      </p>
      <CustomerList customers={result.items} ctx={ctx} reminderIds={Object.fromEntries(reminders)} emptyText={params.q || source || tag ? "No one matches this search." : EMPTY[view]} />
      <Suspense>
        <Pagination page={result.page} pageCount={result.pageCount} total={result.total} pageSize={result.pageSize} />
      </Suspense>
    </div>
  );
}
