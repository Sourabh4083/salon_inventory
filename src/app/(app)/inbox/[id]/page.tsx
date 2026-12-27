import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Phone, Receipt, UserRound } from "lucide-react";
import { requirePermissionPage } from "@/lib/auth/guards";
import { can } from "@/lib/permissions";
import { getChat, markChatRead } from "@/lib/services/inbox";
import { offersAreOff } from "@/lib/services/broadcasts";
import { getCustomerProfile } from "@/lib/services/customers";
import { listBillingEmployees } from "@/lib/services/open-bills";
import { getQuickReplies, getSettings } from "@/lib/services/settings";
import { loadSendConfig } from "@/lib/whatsapp-config";
import { parseDateParam, toDateParam } from "@/lib/dates";
import { formatDate, formatMoney } from "@/lib/format";
import { telLink } from "@/lib/phone";
import { InboxFrame, type InboxParams } from "@/components/app/inbox-frame";
import { ChatView } from "@/components/app/inbox";
import { SourceChip } from "@/components/app/customers";
import { Button } from "@/components/ui/button";

export const metadata: Metadata = { title: "WhatsApp" };

export default async function ChatPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<InboxParams> }) {
  const user = await requirePermissionPage("inbox.use");
  const [{ id }, query] = await Promise.all([params, searchParams]);
  // Opening the chat here reads it (before loading, so the list shows it as read).
  await markChatRead(id, user);
  const day = parseDateParam(query.date);
  const chat = await getChat(id, user, new Date(), day);
  if (!chat) notFound();
  const [profile, employees, quickReplies, settings, sending, offersOff] = await Promise.all([
    getCustomerProfile(chat.phoneKey, user),
    listBillingEmployees(chat.employeeIds),
    getQuickReplies(),
    getSettings(),
    loadSendConfig(),
    offersAreOff(chat.phoneKey),
  ]);
  const billHref = `/billing/new?phone=${encodeURIComponent(chat.phone)}${chat.name ? `&name=${encodeURIComponent(chat.name)}` : ""}`;

  return (
    <InboxFrame user={user} params={query} activeId={id}>
      <div className="flex h-full min-h-0">
        <div className="min-w-0 flex-1">
          <ChatView chat={chat} offersOff={offersOff} day={day ? toDateParam(day) : null} employees={employees} quickReplies={quickReplies} canSend={sending !== null} links={{ bill: can(user.role, "bill.create") ? billHref : null, customer: profile ? `/customers/${chat.phoneKey}` : null }} canTrack={can(user.role, "enquiry.manage")} />
        </div>
        {profile ? (
          <aside aria-label="Customer" className="hidden w-72 shrink-0 space-y-4 overflow-y-auto border-l p-4 xl:block">
            <div className="space-y-1.5">
              <p className="font-heading text-lg leading-tight">{profile.name ?? "No name yet"}</p>
              <a href={telLink(profile.phone)} className="flex items-center gap-1.5 text-sm text-primary tabular-nums hover:underline">
                <Phone className="size-3.5" /> {profile.phone}
              </a>
              <SourceChip source={profile.source} adHeadline={profile.adHeadline} />
            </div>
            <dl className="grid grid-cols-2 gap-2 text-sm">
              <div className="rounded-xl bg-muted/60 p-2.5">
                <dt className="text-xs text-muted-foreground">Visits</dt>
                <dd className="font-semibold tabular-nums">{profile.visits}</dd>
              </div>
              {profile.spent !== null ? (
                <div className="rounded-xl bg-muted/60 p-2.5">
                  <dt className="text-xs text-muted-foreground">Spent</dt>
                  <dd className="font-semibold tabular-nums">{formatMoney(profile.spent, settings.currencySymbol)}</dd>
                </div>
              ) : null}
              <div className="rounded-xl bg-muted/60 p-2.5">
                <dt className="text-xs text-muted-foreground">Owes</dt>
                <dd className={`font-semibold tabular-nums ${Number(profile.owes) > 0 ? "text-destructive" : ""}`}>{formatMoney(profile.owes, settings.currencySymbol)}</dd>
              </div>
              <div className="rounded-xl bg-muted/60 p-2.5">
                <dt className="text-xs text-muted-foreground">Last visit</dt>
                <dd className="font-semibold">{profile.lastVisit ? formatDate(profile.lastVisit) : "Never"}</dd>
              </div>
            </dl>
            {profile.tags.length ? (
              <div className="flex flex-wrap gap-1">
                {profile.tags.map((t) => (
                  <span key={t} className="rounded-full border px-2 py-0.5 text-[11px] font-medium text-muted-foreground">
                    {t}
                  </span>
                ))}
              </div>
            ) : null}
            {profile.notes ? <p className="rounded-xl border p-2.5 text-sm whitespace-pre-wrap text-muted-foreground">{profile.notes}</p> : null}
            <div className="space-y-2">
              {can(user.role, "bill.create") ? (
                <Button className="h-11 w-full" render={<Link href={billHref} />}>
                  <Receipt /> New bill
                </Button>
              ) : null}
              <Button variant="outline" className="h-11 w-full" render={<Link href={`/customers/${profile.phoneKey}`} />}>
                <UserRound /> Customer page
              </Button>
            </div>
          </aside>
        ) : null}
      </div>
    </InboxFrame>
  );
}
