import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { ArrowLeft } from "lucide-react";
import { requirePermissionPage } from "@/lib/auth/guards";
import { broadcastProblems, listBroadcasts } from "@/lib/services/broadcasts";
import { BroadcastView } from "@/components/app/broadcasts";
import { Button } from "@/components/ui/button";

export const metadata: Metadata = { title: "Bulk message" };

export default async function BroadcastPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ go?: string }> }) {
  const user = await requirePermissionPage("settings.manage");
  const [{ id }, { go }] = await Promise.all([params, searchParams]);
  const [[broadcast], problems] = await Promise.all([listBroadcasts(user, id), broadcastProblems(id, user)]);
  if (!broadcast) notFound();
  return (
    <div className="space-y-6">
      <Button variant="ghost" size="sm" className="-ml-2 text-muted-foreground" render={<Link href="/settings/whatsapp/bulk" />}>
        <ArrowLeft /> Bulk messages
      </Button>
      <BroadcastView broadcast={broadcast} problems={problems} startNow={go === "1"} />
    </div>
  );
}
