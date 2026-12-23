import type { Metadata } from "next";
import { requirePermissionPage } from "@/lib/auth/guards";
import { getBillMessage, getLeadSettings, getMessageTemplates, getOwnerNames, getQuickReplies, getSettings } from "@/lib/services/settings";
import { MessageTemplatesForm } from "@/components/app/message-templates-form";
import { BillMessageForm } from "@/components/app/bill-message-form";
import { ConnectWhatsapp } from "@/components/app/connect-whatsapp";
import { connectSetup, getConnection } from "@/lib/services/whatsapp-connection";
import { LeadSettingsForm } from "@/components/app/lead-settings-form";
import { QuickRepliesForm } from "@/components/app/quick-replies-form";
import { listCategories } from "@/lib/services/products";
import { listAuditLogs } from "@/lib/services/audit";
import { formatDateTime } from "@/lib/format";
import { PageHeader } from "@/components/app/page-header";
import { SettingsForm } from "@/components/app/settings-form";
import { OwnerNamesForm } from "@/components/app/owner-withdrawal-form";
import { CategoryManager } from "@/components/app/category-manager";
import { ServicesManager } from "@/components/app/services-manager";
import { listServices } from "@/lib/services/billing";

export const metadata: Metadata = { title: "Settings" };

export default async function SettingsPage() {
  await requirePermissionPage("settings.manage");
  const [settings, categories, services, audit, ownerNames, messages, billMessage, quickReplies, leadSettings, connection] = await Promise.all([
    getSettings(),
    listCategories(),
    listServices(),
    listAuditLogs(30),
    getOwnerNames(),
    getMessageTemplates(),
    getBillMessage(),
    getQuickReplies(),
    getLeadSettings(),
    getConnection(),
  ]);
  return (
    <div className="space-y-6">
      <PageHeader title="Settings" description="Business details and the shop-wide low-stock rule." />
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <SettingsForm settings={settings} />
        <CategoryManager categories={categories} />
        <OwnerNamesForm ownerNames={ownerNames} />
      </div>
      <ServicesManager services={services} currencySymbol={settings.currencySymbol} />
      <ConnectWhatsapp setup={connectSetup()} connection={connection} />
      <BillMessageForm text={billMessage} shop={settings.businessName} currencySymbol={settings.currencySymbol} />
      <MessageTemplatesForm templates={messages.templates} shop={settings.businessName} currencySymbol={settings.currencySymbol} />
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <LeadSettingsForm settings={leadSettings} />
        <QuickRepliesForm replies={quickReplies} />
      </div>
      <section className="rounded-2xl border bg-card p-5 shadow-xs sm:p-6">
        <h2 className="font-heading text-lg">Audit log</h2>
        <p className="mt-1 text-sm text-muted-foreground">Important account and product events (latest 30).</p>
        {audit.length ? (
          <ul className="mt-4 divide-y text-sm">
            {audit.map((a) => (
              <li key={a.id} className="flex flex-col gap-0.5 py-2.5 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
                <span className="min-w-0">
                  <span className="font-medium">{a.actor?.name ?? "System"}</span>
                  <span className="text-muted-foreground"> · {a.summary}</span>
                </span>
                <time className="shrink-0 text-xs whitespace-nowrap text-muted-foreground" dateTime={a.createdAt.toISOString()}>
                  {formatDateTime(a.createdAt)}
                </time>
              </li>
            ))}
          </ul>
        ) : (
          <p className="mt-4 text-sm text-muted-foreground">No events recorded yet.</p>
        )}
      </section>
    </div>
  );
}
