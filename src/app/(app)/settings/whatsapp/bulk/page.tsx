import type { Metadata } from "next";
import Link from "next/link";
import { ArrowLeft } from "lucide-react";
import { requirePermissionPage } from "@/lib/auth/guards";
import { AppError } from "@/lib/errors";
import { bulkTemplates, listBroadcasts, sendLimit, type BulkTemplate } from "@/lib/services/broadcasts";
import { listCustomerTags } from "@/lib/services/customers";
import { BroadcastList, BulkComposer } from "@/components/app/broadcasts";
import { Button } from "@/components/ui/button";

export const metadata: Metadata = { title: "Bulk messages" };

export default async function BulkPage() {
  const user = await requirePermissionPage("settings.manage");
  const [templates, tags, limit, broadcasts] = await Promise.all([
    // The history must still open when Meta cannot be reached.
    bulkTemplates(user).then(
      (list): { list: BulkTemplate[]; error: string | null } => ({ list, error: null }),
      (err: unknown) => ({ list: [], error: err instanceof AppError ? err.message : "Could not load the templates." }),
    ),
    listCustomerTags(),
    sendLimit(),
    listBroadcasts(user),
  ]);
  return (
    <div className="space-y-6">
      <Button variant="ghost" size="sm" className="-ml-2 text-muted-foreground" render={<Link href="/settings/whatsapp" />}>
        <ArrowLeft /> WhatsApp settings
      </Button>
      <BulkComposer templates={templates.list} error={templates.error} tags={tags} limit={limit} />
      <BroadcastList broadcasts={broadcasts} />
    </div>
  );
}
