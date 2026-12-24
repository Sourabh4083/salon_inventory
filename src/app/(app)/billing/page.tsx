import type { Metadata } from "next";
import { parsePaging } from "@/lib/paging";
import Link from "next/link";
import { HandCoins, Hourglass, Plus, ReceiptText } from "lucide-react";
import { requirePermissionPage } from "@/lib/auth/guards";
import { getSettings } from "@/lib/services/settings";
import { getOutstanding, listBills } from "@/lib/services/billing";
import { listOpenBills } from "@/lib/services/open-bills";
import type { BillStatus } from "@/generated/prisma/enums";
import { resolveRange } from "@/lib/dates";
import { formatMoney, formatRelative } from "@/lib/format";
import { PageHeader } from "@/components/app/page-header";
import { BillFilters } from "@/components/app/bill-filters";
import { BillPaymentStatus, BillStatusBadge, WholesaleBadge } from "@/components/app/bill-badges";
import { Pagination } from "@/components/app/pagination";
import { DownloadExcelButton } from "@/components/app/download-excel-button";
import { can } from "@/lib/permissions";
import { EmptyState } from "@/components/app/empty-state";
import { Button } from "@/components/ui/button";

export const metadata: Metadata = { title: "Bills" };

const STATUSES = new Set<BillStatus>(["COMPLETED", "CANCELLED"]);

export default async function BillsPage({ searchParams }: { searchParams: Promise<{ q?: string; status?: string; range?: string; page?: string; size?: string }> }) {
  const user = await requirePermissionPage("bill.view");
  const params = await searchParams;
  const unpaid = params.status === "UNPAID";
  const wholesale = params.status === "WHOLESALE";
  const status = STATUSES.has(params.status as BillStatus) ? (params.status as BillStatus) : undefined;
  const range = params.range ? resolveRange({ range: params.range }) : null;
  const [settings, result, outstanding, openBills] = await Promise.all([
    getSettings(),
    listBills({ search: params.q, status, unpaid, wholesale, from: range?.from, to: range?.to, ...parsePaging(params) }),
    getOutstanding(),
    can(user.role, "bill.create") ? listOpenBills() : [],
  ]);
  const sym = settings.currencySymbol;
  const filtered = Boolean(params.q || status || unpaid || wholesale || range);

  return (
    <div className="space-y-5">
      <PageHeader
        title="Bills"
        description="Every customer bill, newest first."
        actions={
          <>
            {can(user.role, "data.export") ? <DownloadExcelButton kind="bills" /> : null}
            <Button size="lg" className="h-11" render={<Link href="/billing/new" />}>
              <Plus /> New Bill
            </Button>
          </>
        }
      />
      {openBills.length > 0 ? (
        <section className="space-y-2">
          <h2 className="flex items-center gap-2 text-sm font-medium text-muted-foreground">
            <Hourglass className="size-4" /> Open bills · customers in the shop
          </h2>
          <ul className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
            {openBills.map((o) => (
              <li key={o.id}>
                <Link href={`/billing/new?open=${o.id}`} className="flex items-start gap-3 rounded-2xl border border-primary/30 bg-primary/5 p-4 shadow-xs transition-shadow hover:shadow-md">
                  <div className="min-w-0 flex-1">
                    <p className="flex items-center gap-2 font-medium">
                      <span className="truncate">{o.employeeNames.join(", ")}</span> <WholesaleBadge wholesale={o.wholesale} />
                    </p>
                    <p className="mt-0.5 truncate text-xs text-muted-foreground">
                      {o.customerName ? `${o.customerName} · ` : ""}
                      {o.itemCount} {o.itemCount === 1 ? "item" : "items"} · opened {formatRelative(o.createdAt)}
                    </p>
                    <p className="mt-1 truncate text-sm text-muted-foreground">{o.lines.map((l) => (l.quantity > 1 ? `${l.quantity}× ${l.name}` : l.name)).join(", ")}</p>
                  </div>
                  <p className="text-lg font-semibold tabular-nums">{formatMoney(o.total, sym)}</p>
                </Link>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <BillFilters />

      {outstanding.count > 0 ? (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-2xl border border-orange-200 bg-orange-50 px-4 py-3 text-sm text-orange-900 dark:border-orange-500/30 dark:bg-orange-500/10 dark:text-orange-200">
          <HandCoins className="size-4.5 shrink-0" />
          <span className="flex-1">
            <span className="font-semibold tabular-nums">{formatMoney(outstanding.amount, sym)}</span> still to collect from {outstanding.count}{" "}
            {outstanding.count === 1 ? "unpaid bill" : "unpaid bills"}
            {unpaid ? " · oldest first" : ""}.
          </span>
          {unpaid ? null : (
            <Link href="/billing?status=UNPAID" className="font-medium underline underline-offset-2">
              View unpaid
            </Link>
          )}
        </div>
      ) : null}

      {result.items.length === 0 ? (
        <EmptyState
          icon={ReceiptText}
          title={filtered ? "No bills match these filters" : "No bills yet"}
          description={filtered ? "Try a different search or date range." : "Create the first bill when a customer pays."}
          action={
            filtered ? null : (
              <Button size="lg" render={<Link href="/billing/new" />}>
                <Plus /> New Bill
              </Button>
            )
          }
        />
      ) : (
        <>
          {/* Mobile cards */}
          <ul className="space-y-2 md:hidden">
            {result.items.map((b) => (
              <li key={b.id}>
                <Link href={`/billing/${b.id}`} className="flex items-center gap-3 rounded-2xl border bg-card p-4 shadow-xs transition-shadow hover:shadow-md">
                  <div className="min-w-0 flex-1">
                    <p className="flex items-center gap-2 font-medium">
                      {b.billNumber} <BillStatusBadge status={b.status} /> <WholesaleBadge wholesale={b.wholesale} />
                    </p>
                    <p className="mt-0.5 truncate text-xs text-muted-foreground">
                      {b.customerName ?? "Walk-in customer"} · {b.itemCount} {b.itemCount === 1 ? "item" : "items"} · {formatRelative(b.createdAt)}
                    </p>
                  </div>
                  <div className="text-right">
                    <p className="text-lg font-semibold tabular-nums">{formatMoney(b.total, sym)}</p>
                    <BillPaymentStatus bill={b} currencySymbol={sym} />
                  </div>
                </Link>
              </li>
            ))}
          </ul>

          {/* Desktop table */}
          <div className="hidden overflow-x-auto rounded-2xl border bg-card shadow-xs md:block">
            <table className="w-full text-sm">
              <thead className="bg-muted/50 text-left text-xs tracking-wide text-muted-foreground uppercase">
                <tr>
                  <th className="px-4 py-3 font-medium">Bill</th>
                  <th className="px-4 py-3 font-medium">Customer</th>
                  <th className="px-4 py-3 font-medium">Items</th>
                  <th className="px-4 py-3 font-medium">Payment</th>
                  <th className="px-4 py-3 font-medium">Handled by</th>
                  <th className="px-4 py-3 font-medium">Billed by</th>
                  <th className="px-4 py-3 font-medium">When</th>
                  <th className="px-4 py-3 text-right font-medium">Total</th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {result.items.map((b) => (
                  <tr key={b.id} className="transition-colors hover:bg-accent/40">
                    <td className="px-4 py-3">
                      <Link href={`/billing/${b.id}`} className="flex items-center gap-2 font-medium hover:underline">
                        {b.billNumber} <BillStatusBadge status={b.status} /> <WholesaleBadge wholesale={b.wholesale} />
                      </Link>
                    </td>
                    <td className="px-4 py-3">
                      {b.customerName ?? <span className="text-muted-foreground">Walk-in</span>}
                      {b.customerPhone ? <span className="block text-xs text-muted-foreground">{b.customerPhone}</span> : null}
                    </td>
                    <td className="max-w-xs px-4 py-3">
                      <span className="block truncate text-muted-foreground">{b.items.map((i) => (i.quantity > 1 ? `${i.quantity}× ${i.name}` : i.name)).join(", ")}</span>
                    </td>
                    <td className="px-4 py-3">
                      <BillPaymentStatus bill={b} currencySymbol={sym} />
                    </td>
                    <td className="px-4 py-3">{b.employeeNames.length ? b.employeeNames.join(", ") : <span className="text-muted-foreground">—</span>}</td>
                    <td className="px-4 py-3 text-muted-foreground">{b.createdByName}</td>
                    <td className="px-4 py-3 whitespace-nowrap text-muted-foreground">{formatRelative(b.createdAt)}</td>
                    <td className="px-4 py-3 text-right font-semibold tabular-nums">{formatMoney(b.total, sym)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <Pagination page={result.page} pageCount={result.pageCount} total={result.total} pageSize={result.pageSize} />
        </>
      )}
    </div>
  );
}
