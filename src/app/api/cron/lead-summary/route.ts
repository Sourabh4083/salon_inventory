import { NextResponse, type NextRequest } from "next/server";
import { timingSafeEqual } from "node:crypto";
import { sendLeadSummary, type SummarySlot } from "@/lib/services/lead-summary";
import { zonedParts } from "@/lib/timezone";

/**
 * Called by Vercel Cron at 11 AM and 8 PM shop time (see vercel.json) with
 * "Authorization: Bearer <CRON_SECRET>". Off (404) until CRON_SECRET is set.
 * ?slot=morning|evening; without it, the shop's current hour decides.
 */
export const dynamic = "force-dynamic";

function authorised(header: string | null, secret: string) {
  const given = Buffer.from(header ?? "");
  const expected = Buffer.from(`Bearer ${secret}`);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

export async function GET(request: NextRequest) {
  const secret = process.env.CRON_SECRET?.trim();
  if (!secret) return new NextResponse("Not found", { status: 404 });
  if (!authorised(request.headers.get("authorization"), secret)) return new NextResponse("Unauthorized", { status: 401 });
  const param = request.nextUrl.searchParams.get("slot");
  const slot: SummarySlot = param === "morning" || param === "evening" ? param : zonedParts(new Date()).hour < 15 ? "morning" : "evening";
  try {
    const result = await sendLeadSummary(slot);
    return NextResponse.json({ ok: true, slot, sent: result.sent, skipped: result.skipped, line: result.summary.line });
  } catch (err) {
    console.error("Lead summary failed", err);
    return NextResponse.json({ ok: false }, { status: 500 });
  }
}
