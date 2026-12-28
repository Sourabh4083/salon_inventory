import { NextResponse, type NextRequest } from "next/server";
import { getCurrentUser } from "@/lib/auth/session";
import { can } from "@/lib/permissions";
import { readRange } from "@/lib/inbox-params";
import { loadInboxChat } from "@/lib/services/inbox-screen";

export const dynamic = "force-dynamic";

/** One chat with its messages and the customer panel. Reading it here does not mark it read. */
export async function GET(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  const user = await getCurrentUser();
  if (!user || !can(user.role, "inbox.use")) return NextResponse.json({ error: "Not allowed." }, { status: user ? 403 : 401 });
  const { id } = await context.params;
  const data = await loadInboxChat(id, user, readRange(Object.fromEntries(request.nextUrl.searchParams)));
  if (!data) return NextResponse.json({ error: "Chat not found." }, { status: 404 });
  return NextResponse.json(data, { headers: { "Cache-Control": "no-store" } });
}
