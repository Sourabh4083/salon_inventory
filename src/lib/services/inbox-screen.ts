import type { SessionUser } from "@/lib/auth/session";
import type { DayRange, InboxQuery } from "@/lib/inbox-params";
import { getChat, inboxCounts, leadFilterCounts, listChats } from "@/lib/services/inbox";
import { campaignOptions } from "@/lib/services/campaigns";
import { offersAreOff } from "@/lib/services/broadcasts";
import { getCustomerProfile } from "@/lib/services/customers";
import { listBillingEmployees } from "@/lib/services/open-bills";

/** What the WhatsApp screen shows, for its first page load and for the /api/inbox routes it polls. */

const PAGE = 30;

export async function loadInboxList(query: InboxQuery, user: SessionUser) {
  const { filter, q, shown, campaign, lead, range } = query;
  const [chats, counts, leads, campaigns] = await Promise.all([
    listChats({ filter, search: q, campaign, lead, range, pageSize: PAGE * shown }, user),
    inboxCounts(user, new Date(), { range, lead, campaign }),
    leadFilterCounts(user, { range, campaign }),
    campaignOptions(),
  ]);
  return { items: chats.items, total: chats.total, counts, leads, campaigns };
}
export type InboxListData = Awaited<ReturnType<typeof loadInboxList>>;

export async function loadInboxChat(id: string, user: SessionUser, range: DayRange | null) {
  const chat = await getChat(id, user, new Date(), range);
  if (!chat) return null;
  const [p, employees, messagesStopped] = await Promise.all([getCustomerProfile(chat.phoneKey, user), listBillingEmployees(chat.employeeIds), offersAreOff(chat.phoneKey)]);
  // Null until they have a bill (the Customers page lists billed customers only).
  const customer = p
    ? { name: p.name, phone: p.phone, phoneKey: p.phoneKey, source: p.source, adHeadline: p.adHeadline, visits: p.visits, spent: p.spent, owes: p.owes, lastVisit: p.lastVisit, tags: p.tags, notes: p.notes }
    : null;
  return { chat, employees, messagesStopped, customer };
}
export type InboxChatData = NonNullable<Awaited<ReturnType<typeof loadInboxChat>>>;
