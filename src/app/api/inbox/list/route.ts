import { NextResponse, type NextRequest } from "next/server";
import { getCurrentUser } from "@/lib/auth/session";
import { can } from "@/lib/permissions";
import { readInboxParams } from "@/lib/inbox-params";
import { loadInboxList } from "@/lib/services/inbox-screen";

export const dynamic = "force-dynamic";

/** The chat list with its counts; takes the same query as the /inbox page. */
export async function GET(request: NextRequest) {
  const user = await getCurrentUser();
  if (!user || !can(user.role, "inbox.use")) return NextResponse.json({ error: "Not allowed." }, { status: user ? 403 : 401 });
  const query = readInboxParams(Object.fromEntries(request.nextUrl.searchParams));
  return NextResponse.json(await loadInboxList(query, user), { headers: { "Cache-Control": "no-store" } });
}
