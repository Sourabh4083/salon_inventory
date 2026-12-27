import { NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/auth/session";
import { can } from "@/lib/permissions";
import { templatePhoto } from "@/lib/services/whatsapp-templates";

/** The photo of a message template, for its preview in Settings and in the chat. */
export async function GET(_request: Request, context: { params: Promise<{ name: string }> }) {
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: "Sign in required." }, { status: 401 });
  if (!can(user.role, "inbox.use")) return NextResponse.json({ error: "Not allowed." }, { status: 403 });
  const photo = await templatePhoto((await context.params).name);
  if (!photo) return NextResponse.json({ error: "Not found." }, { status: 404 });
  return new NextResponse(new Uint8Array(photo.bytes), {
    headers: { "Content-Type": photo.mime, "Cache-Control": "private, max-age=86400", "X-Content-Type-Options": "nosniff" },
  });
}
