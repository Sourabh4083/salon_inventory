import { NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/auth/session";
import { can } from "@/lib/permissions";
import { AppError } from "@/lib/errors";
import { messageMedia } from "@/lib/services/inbox";
import { downloadMedia } from "@/lib/whatsapp-api";

/**
 * A photo / voice note / file from a WhatsApp chat, fetched from Meta on demand (Meta keeps
 * media for about 30 days). Login required: the proxy guards /api and this re-checks the role.
 */
export async function GET(_request: Request, context: { params: Promise<{ messageId: string }> }) {
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: "Sign in required." }, { status: 401 });
  if (!can(user.role, "inbox.use")) return NextResponse.json({ error: "Not allowed." }, { status: 403 });

  const { messageId } = await context.params;
  const media = await messageMedia(messageId, user);
  if (!media) return NextResponse.json({ error: "Not found." }, { status: 404 });
  try {
    const file = await downloadMedia(media.mediaId);
    // Only show types a browser can safely display inline; anything else downloads.
    const inline = /^(image\/(jpeg|png|webp)|audio\/|video\/mp4)/.test(file.mime);
    return new NextResponse(new Uint8Array(file.bytes), {
      status: 200,
      headers: {
        "Content-Type": inline ? file.mime : "application/octet-stream",
        "Content-Disposition": inline ? "inline" : "attachment",
        "Cache-Control": "private, max-age=86400",
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch (err) {
    const gone = err instanceof AppError;
    return NextResponse.json({ error: gone ? err.message : "Could not load the file." }, { status: gone ? 410 : 502 });
  }
}
