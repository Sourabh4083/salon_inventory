import type { Metadata } from "next";
import Link from "next/link";
import { Suspense } from "react";
import { requirePermissionPage } from "@/lib/auth/guards";
import { can } from "@/lib/permissions";
import { parsePaging } from "@/lib/paging";
import { countDueCustomers, listCustomerTags, listCustomers } from "@/lib/services/customers";
import { rollOverDueReplacements } from "@/lib/services/enquiries";
import { getMessageTemplates, getSettings } from "@/lib/services/settings";
import { CUSTOMER_VIEWS, CUSTOMER_VIEW_LABEL, type CustomerView } from "@/lib/customer-labels";
import { PageHeader } from "@/components/app/page-header";
import { OrderSearch } from "@/components/app/order-search";
import { Pagination } from "@/components/app/pagination";
import { DownloadExcelButton } from "@/components/app/download-excel-button";
import { CustomerFilters, CustomerList } from "@/components/app/customers";
import { cn } from "@/lib/utils";

export const metadata: Metadata = { title: "Customers" };

const EMPTY: Record<CustomerView, string> = {
  all: "No customers yet. Everyone whose bill has a mobile number shows up here by themselves.",
  due: "No servicing or replacement reminders are due today.",
  new: "No new customers this month yet.",
};

export default async function CustomersPage({ searchParams }: { searchParams: Promise<{ q?: string; view?: string; tag?: string; page?: string; size?: string }> }) {
  const user = await requirePermissionPage("customer.view");
  const params = await searchParams;
  const view: CustomerView = CUSTOMER_VIEWS.includes(params.view as CustomerView) ? (params.view as CustomerView) : "all";
  const tag = params.tag?.trim() || undefined;

  // Servicing reminders whose 9-month date has come turn into replacement reminders first.
  await rollOverDueReplacements();
  const [result, dueCount, tags, messages, settings] = await Promise.all([
    listCustomers({ search: params.q, view, tag, ...parsePaging(params) }, user),
    countDueCustomers(user),
    listCustomerTags(),
    getMessageTemplates(),
    getSettings(),
  ]);
  const ctx = { templates: messages.templates, shop: settings.businessName, currencySymbol: settings.currencySymbol };

  const viewHref = (v: CustomerView) => {
    const q = new URLSearchParams();
    if (v !== "all") q.set("view", v);
    if (tag) q.set("tag", tag);
    const s = q.toString();
    return s ? `/customers?${s}` : "/customers";
  };

  return (
    <div className="space-y-5">
      <PageHeader
        title="Customers"
        description="Everyone who has a bill with their mobile number. Servicing and replacement reminders are sent from here on WhatsApp."
        actions={can(user.role, "data.export") ? <DownloadExcelButton kind="customers" /> : null}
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
            {v === "due" && dueCount ? <span className="rounded-full bg-primary/10 px-1.5 text-xs text-primary tabular-nums">{dueCount}</span> : null}
          </Link>
        ))}
      </nav>

      <div className="grid grid-cols-1 gap-2 lg:grid-cols-[2fr_1fr]">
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
      <CustomerList customers={result.items} ctx={ctx} emptyText={params.q || tag ? "No one matches this search." : EMPTY[view]} />
      <Suspense>
        <Pagination page={result.page} pageCount={result.pageCount} total={result.total} pageSize={result.pageSize} />
      </Suspense>
    </div>
  );
}
