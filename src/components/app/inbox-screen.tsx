import { notFound } from "next/navigation";
import type { SessionUser } from "@/lib/auth/session";
import { can } from "@/lib/permissions";
import { rangeQuery, readInboxParams, type InboxParams } from "@/lib/inbox-params";
import { loadInboxChat, loadInboxList } from "@/lib/services/inbox-screen";
import { getQuickReplies, getSettings } from "@/lib/services/settings";
import { loadSendConfig } from "@/lib/whatsapp-config";
import { InboxApp } from "@/components/app/inbox-app";

/** First load of /inbox and /inbox/<id>; from there InboxApp works without page loads. */
export async function InboxScreen({ user, params, chatId, noChat = false }: { user: SessionUser; params: InboxParams; chatId?: string; noChat?: boolean }) {
  const query = readInboxParams(params);
  const [list, chat, quickReplies, settings, sending] = await Promise.all([
    loadInboxList(query, user),
    chatId ? loadInboxChat(chatId, user, query.range) : null,
    getQuickReplies(),
    getSettings(),
    loadSendConfig(),
  ]);
  if (chatId && !chat) notFound();
  return (
    <InboxApp
      list={list}
      chat={chat ? { ...chat, range: rangeQuery(query.range) } : null}
      quickReplies={quickReplies}
      canSend={sending !== null}
      noChat={noChat}
      currencySymbol={settings.currencySymbol}
      can={{ bill: can(user.role, "bill.create"), track: can(user.role, "enquiry.manage"), bulk: can(user.role, "settings.manage") }}
    />
  );
}
