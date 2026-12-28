import { NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/auth/session";
import { can } from "@/lib/permissions";
import { markChatRead } from "@/lib/services/inbox";

/** The chat is open on someone's screen: its messages are read. */
export async function POST(_request: Request, context: { params: Promise<{ id: string }> }) {
  const user = await getCurrentUser();
  if (!user || !can(user.role, "inbox.use")) return NextResponse.json({ error: "Not allowed." }, { status: user ? 403 : 401 });
  await markChatRead((await context.params).id, user);
  return NextResponse.json({ ok: true });
}
