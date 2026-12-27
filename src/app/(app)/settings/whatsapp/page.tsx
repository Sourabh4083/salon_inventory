import type { Metadata } from "next";
import Link from "next/link";
import { ChevronRight, Megaphone } from "lucide-react";
import { requirePermissionPage } from "@/lib/auth/guards";
import { getBillMessage, getLeadSettings, getMessageTemplates, getQuickReplies, getSettings } from "@/lib/services/settings";
import { connectSetup, getConnection } from "@/lib/services/whatsapp-connection";
import { listTemplateRows } from "@/lib/services/whatsapp-templates";
import { BillMessageForm } from "@/components/app/bill-message-form";
import { ConnectWhatsapp } from "@/components/app/connect-whatsapp";
import { LeadSettingsForm } from "@/components/app/lead-settings-form";
import { MessageTemplatesForm } from "@/components/app/message-templates-form";
import { QuickRepliesForm } from "@/components/app/quick-replies-form";
import { WhatsappTemplates } from "@/components/app/whatsapp-templates";

export const metadata: Metadata = { title: "WhatsApp settings" };

/** Everything about WhatsApp in one place. */
export default async function WhatsappSettingsPage() {
  await requirePermissionPage("settings.manage");
  const [settings, connection, templates, billMessage, messages, leadSettings, quickReplies] = await Promise.all([
    getSettings(),
    getConnection(),
    listTemplateRows(),
    getBillMessage(),
    getMessageTemplates(),
    getLeadSettings(),
    getQuickReplies(),
  ]);
  return (
    <div className="space-y-6">
      <ConnectWhatsapp setup={connectSetup()} connection={connection} />
      <WhatsappTemplates {...templates} shop={settings.businessName} />
      <Link href="/settings/whatsapp/bulk" className="flex items-center gap-4 rounded-2xl border bg-card p-5 shadow-xs transition-colors hover:bg-accent sm:p-6">
        <Megaphone className="size-6 shrink-0 text-emerald-600" />
        <span className="min-w-0 flex-1">
          <span className="block font-heading text-lg">Bulk messages</span>
          <span className="mt-0.5 block text-sm text-muted-foreground">Send an approved offer or event message to many customers at once, and see who got it.</span>
        </span>
        <ChevronRight className="size-5 shrink-0 text-muted-foreground" />
      </Link>
      <BillMessageForm text={billMessage} shop={settings.businessName} currencySymbol={settings.currencySymbol} />
      <MessageTemplatesForm templates={messages.templates} shop={settings.businessName} currencySymbol={settings.currencySymbol} />
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <LeadSettingsForm settings={leadSettings} />
        <QuickRepliesForm replies={quickReplies} />
      </div>
    </div>
  );
}
