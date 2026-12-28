import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { requirePermissionPage } from "@/lib/auth/guards";
import { chatIdForPhone } from "@/lib/services/inbox";
import type { InboxParams } from "@/lib/inbox-params";
import { InboxScreen } from "@/components/app/inbox-screen";

export const metadata: Metadata = { title: "WhatsApp" };

export default async function InboxPage({ searchParams }: { searchParams: Promise<InboxParams & { phone?: string; nochat?: string }> }) {
  const user = await requirePermissionPage("inbox.use");
  const params = await searchParams;
  // "Open chat" from Calls / Customers links here with the number.
  if (params.phone) {
    const id = await chatIdForPhone(params.phone);
    redirect(id ? `/inbox/${id}` : "/inbox?nochat=1");
  }
  return <InboxScreen user={user} params={params} noChat={Boolean(params.nochat)} />;
}
