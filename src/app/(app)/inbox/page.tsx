import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { MessageCircle } from "lucide-react";
import { requirePermissionPage } from "@/lib/auth/guards";
import { chatIdForPhone } from "@/lib/services/inbox";
import { InboxFrame, type InboxParams } from "@/components/app/inbox-frame";

export const metadata: Metadata = { title: "WhatsApp" };

export default async function InboxPage({ searchParams }: { searchParams: Promise<InboxParams & { phone?: string; nochat?: string }> }) {
  const user = await requirePermissionPage("inbox.use");
  const params = await searchParams;
  // "Open chat" from Calls / Customers links here with the number.
  if (params.phone) {
    const id = await chatIdForPhone(params.phone);
    redirect(id ? `/inbox/${id}` : "/inbox?nochat=1");
  }
  return (
    <InboxFrame user={user} params={params}>
      <div className="flex h-full flex-col items-center justify-center gap-2 bg-muted/40 p-6 text-center text-muted-foreground">
        <MessageCircle className="size-10 text-emerald-600/60" />
        <p className="text-sm">{params.nochat ? "This number has no WhatsApp chat yet." : "Pick a chat to read and reply."}</p>
      </div>
    </InboxFrame>
  );
}
