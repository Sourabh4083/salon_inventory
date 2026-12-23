import { NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/auth/session";
import { can } from "@/lib/permissions";
import { inboxAlerts } from "@/lib/services/inbox";

export const dynamic = "force-dynamic";

/** For the menu badges and browser notifications: unread chats, chats waiting too long, and the newest of each. */
export async function GET() {
  const user = await getCurrentUser();
  if (!user || !can(user.role, "inbox.use")) return NextResponse.json({ unread: 0, late: 0 }, { status: user ? 403 : 401 });
  return NextResponse.json(await inboxAlerts(), { headers: { "Cache-Control": "no-store" } });
}
