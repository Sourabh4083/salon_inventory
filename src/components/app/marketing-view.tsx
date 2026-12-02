import Link from "next/link";
import { Crown, Megaphone, PhoneOff, Sprout, UserMinus, UsersRound } from "lucide-react";
import type { MarketingReport } from "@/lib/services/marketing";
import { ENQUIRY_SOURCES, SOURCE_LABEL } from "@/lib/customer-labels";
import { formatMoney, formatNumber } from "@/lib/format";
import { SourceChip } from "@/components/app/customers";
import { cn } from "@/lib/utils";

/** Owner's Marketing report: did the ads bring customers, and which ad works best? */

function Panel({ title, icon: Icon, note, children, className }: { title: string; icon: React.ComponentType<{ className?: string }>; note?: string; children: React.ReactNode; className?: string }) {
  return (
    <section className={cn("rounded-2xl border bg-card p-5 shadow-xs", className)}>
      <h2 className="flex items-center gap-2 font-heading text-lg">
        <Icon className="size-4.5 text-primary" /> {title}
      </h2>
      {note ? <p className="mt-1 text-sm text-muted-foreground">{note}</p> : null}
      {children}
    </section>
  );
}

function Stat({ label, value, sub, tone }: { label: string; value: string; sub?: string; tone?: string }) {
  return (
    <div className="rounded-xl border p-3">
      <p className="text-xs text-muted-foreground">{label}</p>
      <p className={cn("mt-0.5 text-xl font-semibold tabular-nums", tone)}>{value}</p>
      {sub ? <p className="text-xs text-muted-foreground">{sub}</p> : null}
    </div>
  );
}

export function MarketingView({ m, sym, rangeLabel }: { m: MarketingReport; sym: string; rangeLabel: string }) {
  const money = (v: string) => formatMoney(v, sym);
  const ad = m.sources.find((s) => s.source === "WHATSAPP_AD");
  const paysOff = m.returnOnAds !== null ? m.returnOnAds >= 1 : null;
  const empty = !m.sources.length && !m.billsWithoutPhone;

  return (
    <div className="space-y-5">
      <Panel
        title="Ads vs organic"
        icon={Megaphone}
        note={`Customers who came to the shop (were billed) ${rangeLabel}. If they first reached us through a WhatsApp ad they count as ad customers; everyone else is organic.`}
      >
        <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div className="rounded-xl border border-fuchsia-200 bg-fuchsia-50/60 p-4 dark:border-fuchsia-500/20 dark:bg-fuchsia-500/5">
            <p className="flex items-center gap-2 text-sm font-semibold text-fuchsia-800 dark:text-fuchsia-300">
              <Megaphone className="size-4" /> From WhatsApp ads
            </p>
            <p className="mt-2 text-3xl font-semibold tabular-nums">{formatNumber(m.adCustomers)}</p>
            <p className="text-sm text-muted-foreground">
              came to the shop · {money(m.adSales)}
              {ad?.leads ? ` · ${formatNumber(ad.leads)} new ${ad.leads === 1 ? "message" : "messages"} from ads` : ""}
            </p>
          </div>
          <div className="rounded-xl border border-emerald-200 bg-emerald-50/60 p-4 dark:border-emerald-500/20 dark:bg-emerald-500/5">
            <p className="flex items-center gap-2 text-sm font-semibold text-emerald-800 dark:text-emerald-300">
              <Sprout className="size-4" /> Organic (no ad)
            </p>
            <p className="mt-2 text-3xl font-semibold tabular-nums">{formatNumber(m.organicCustomers)}</p>
            <p className="text-sm text-muted-foreground">came to the shop · {money(m.organicSales)}</p>
          </div>
        </div>

        <div className="mt-4 overflow-x-auto">
          <table className="w-full min-w-[480px] text-sm">
            <thead>
              <tr className="border-b text-left text-xs text-muted-foreground">
                <th className="py-2 pr-3 font-medium">Found us by</th>
                <th className="py-2 pr-3 text-right font-medium">New enquiries</th>
                <th className="py-2 pr-3 text-right font-medium">Came to shop</th>
                <th className="py-2 text-right font-medium">Sales</th>
              </tr>
            </thead>
            <tbody className="divide-y">
              {m.sources.map((s) => {
                // Walk-ins and sources picked on the bill screen were already in the shop: no enquiry step.
                const enquiry = ENQUIRY_SOURCES.has(s.source);
                return (
                  <tr key={s.source}>
                    <td className="py-2 pr-3">
                      <Link href={`/customers?source=${s.source}`} className="hover:underline">
                        <SourceChip source={s.source} />
                      </Link>
                    </td>
                    <td className="py-2 pr-3 text-right tabular-nums">{enquiry ? formatNumber(s.leads) : "—"}</td>
                    <td className="py-2 pr-3 text-right tabular-nums">{formatNumber(s.came)}</td>
                    <td className="py-2 text-right tabular-nums">{money(s.sales)}</td>
                  </tr>
                );
              })}
              {m.billsWithoutPhone ? (
                <tr>
                  <td className="py-2 pr-3 text-muted-foreground">No phone number (organic)</td>
                  <td className="py-2 pr-3 text-right">—</td>
                  <td className="py-2 pr-3 text-right tabular-nums">{formatNumber(m.billsWithoutPhone)}</td>
                  <td className="py-2 text-right tabular-nums">{money(m.salesWithoutPhone)}</td>
                </tr>
              ) : null}
              {empty ? (
                <tr>
                  <td colSpan={4} className="py-6 text-center text-muted-foreground">
                    No customers in this period.
                  </td>
                </tr>
              ) : (
                <tr className="font-semibold">
                  <td className="py-2 pr-3">All</td>
                  <td className="py-2 pr-3 text-right tabular-nums">{formatNumber(m.totals.leads)}</td>
                  <td className="py-2 pr-3 text-right tabular-nums">{formatNumber(m.totals.came)}</td>
                  <td className="py-2 text-right tabular-nums">{money(m.totals.sales)}</td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
        <p className="mt-3 text-xs text-muted-foreground">
          New enquiries = people who first messaged or were added to Calls in this period. Came to shop = different customers billed in this period, whenever they first got in touch.
        </p>
        {m.billsWithoutPhone ? (
          <p className="mt-1 text-xs text-amber-700 dark:text-amber-300">
            {formatNumber(m.billsWithoutPhone)} {m.billsWithoutPhone === 1 ? "bill" : "bills"} had no phone number, so {m.billsWithoutPhone === 1 ? "it is" : "they are"} counted as organic. Ask for the number on every bill so ad customers aren&apos;t missed.
          </p>
        ) : null}
      </Panel>

      <Panel title="Do the ads pay?" icon={Megaphone} note='Ad spend = expenses ticked "This is ad spend" in this period.'>
        <div className="mt-4 grid grid-cols-2 gap-3 lg:grid-cols-4">
          <Stat label="Ad spend" value={money(m.adSpend)} />
          <Stat label="Customers from ads" value={formatNumber(m.adCustomers)} sub={`spent ${money(m.adSales)}`} />
          <Stat label="Cost per ad customer" value={m.costPerAdCustomer ? money(m.costPerAdCustomer) : "—"} />
          <Stat
            label="Sales per ₹1 of ads"
            value={m.returnOnAds !== null ? `${m.returnOnAds}×` : "—"}
            sub={paysOff === null ? "record ad spend to see this" : paysOff ? "ads brought back more than they cost" : "ads cost more than they brought back so far"}
            tone={paysOff === null ? undefined : paysOff ? "text-emerald-700 dark:text-emerald-300" : "text-destructive"}
          />
        </div>
        {m.ads.length ? (
          <div className="mt-4 overflow-x-auto">
            <table className="w-full min-w-[480px] text-sm">
              <thead>
                <tr className="border-b text-left text-xs text-muted-foreground">
                  <th className="py-2 pr-3 font-medium">Ad</th>
                  <th className="py-2 pr-3 text-right font-medium">New messages</th>
                  <th className="py-2 pr-3 text-right font-medium">Came to shop</th>
                  <th className="py-2 text-right font-medium">Sales</th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {m.ads.map((a) => (
                  <tr key={a.adId ?? a.headline}>
                    <td className="py-2 pr-3">{a.headline}</td>
                    <td className="py-2 pr-3 text-right tabular-nums">{formatNumber(a.leads)}</td>
                    <td className="py-2 pr-3 text-right tabular-nums">{formatNumber(a.came)}</td>
                    <td className="py-2 text-right tabular-nums">{money(a.sales)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="mt-4 text-sm text-muted-foreground">No messages from ads in this period. Ad messages appear here once WhatsApp is connected (see README) and Click-to-WhatsApp ads are running.</p>
        )}
      </Panel>

      <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
        <Panel title="Customers in this period" icon={UsersRound}>
          <div className="mt-4 grid grid-cols-2 gap-3">
            <Stat label="New (first bill)" value={formatNumber(m.newCustomers)} />
            <Stat label="Returning" value={formatNumber(m.returningCustomers)} />
            <Link href="/customers?view=lost" className="rounded-xl border p-3 hover:bg-muted/50">
              <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
                <UserMinus className="size-3.5" /> Not seen for 60+ days
              </p>
              <p className="mt-0.5 text-xl font-semibold tabular-nums">{formatNumber(m.lost)}</p>
              <p className="text-xs text-primary">Send them &quot;We miss you&quot; →</p>
            </Link>
            <Link href="/calls" className="rounded-xl border p-3 hover:bg-muted/50">
              <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
                <PhoneOff className="size-3.5" /> Leads not called yet
              </p>
              <p className={cn("mt-0.5 text-xl font-semibold tabular-nums", m.notCalled ? "text-destructive" : undefined)}>{formatNumber(m.notCalled)}</p>
              <p className="text-xs text-primary">Open Calls →</p>
            </Link>
          </div>
        </Panel>

        <Panel title="Top customers" icon={Crown} note="Most spent in this period.">
          {m.top.length ? (
            <ol className="mt-3 divide-y text-sm">
              {m.top.map((t, i) => (
                <li key={t.phoneKey} className="flex items-center justify-between gap-3 py-2">
                  <Link href={`/customers/${t.phoneKey}`} className="min-w-0 truncate hover:underline">
                    <span className="text-muted-foreground tabular-nums">{i + 1}.</span> {t.name ?? t.phone}
                    <span className="text-xs text-muted-foreground">
                      {" "}
                      · {t.bills} {t.bills === 1 ? "bill" : "bills"}
                    </span>
                  </Link>
                  <span className="shrink-0 font-medium tabular-nums">{money(t.spent)}</span>
                </li>
              ))}
            </ol>
          ) : (
            <p className="mt-4 text-sm text-muted-foreground">No bills with a phone number in this period.</p>
          )}
        </Panel>
      </div>
      <p className="text-xs text-muted-foreground">Sources are explained on the Customers page. {SOURCE_LABEL.OTHER} = numbers added before the source was asked, or when staff weren&apos;t sure.</p>
    </div>
  );
}
