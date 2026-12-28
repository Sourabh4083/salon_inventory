import type { Metadata } from "next";
import { requirePermissionPage } from "@/lib/auth/guards";
import { markChatRead } from "@/lib/services/inbox";
import type { InboxParams } from "@/lib/inbox-params";
import { InboxScreen } from "@/components/app/inbox-screen";

export const metadata: Metadata = { title: "WhatsApp" };

export default async function ChatPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<InboxParams> }) {
  const user = await requirePermissionPage("inbox.use");
  const [{ id }, query] = await Promise.all([params, searchParams]);
  // Opening the chat here reads it (before loading, so the list shows it as read).
  await markChatRead(id, user);
  return <InboxScreen user={user} params={query} chatId={id} />;
}
