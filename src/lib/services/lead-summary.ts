import { prisma } from "@/lib/db";
import { getLeadSettings, getSettings } from "@/lib/services/settings";
import { waNumber } from "@/lib/services/inbox";
import { listTemplates, sendTemplate } from "@/lib/whatsapp-api";
import { loadSendConfig } from "@/lib/whatsapp-config";
import { addDaysInZone, startOfDayInZone, zonedDate, zonedParts } from "@/lib/timezone";
import { recordAudit } from "@/lib/services/audit";

/**
 * The owner's twice-a-day WhatsApp summary of leads, sent with the approved utility template
 * `lead_summary`. Its body (create it in WhatsApp Manager, category Utility, English):
 *
 *   {{1}} lead summary ({{2}}): {{3}}. Please open the app to reply to anyone waiting.
 *
 * 11 AM covers everything since 8 PM yesterday (overnight); 8 PM covers today.
 */

export const SUMMARY_TEMPLATE = "lead_summary";

export type SummarySlot = "morning" | "evening";

export type LeadSummary = { slot: SummarySlot; since: Date; leads: number; replied: number; waiting: number; late: number; comingNext: number; followUpsNext: number; line: string };

export async function buildLeadSummary(slot: SummarySlot, now = new Date()): Promise<LeadSummary> {
  const today = startOfDayInZone(now);
  const p = zonedParts(today);
  const since = slot === "morning" ? zonedDate(p.year, p.month, p.day - 1, 20, 0) : today;
  // Morning: who is due today. Evening: who is due tomorrow.
  const day = slot === "morning" ? today : addDaysInZone(today, 1);
  const dayEnd = addDaysInZone(day, 1);

  const firstIn = await prisma.chatMessage.groupBy({
    by: ["chatId"],
    where: { direction: "IN", fromHistory: false, at: { gte: since, lte: now } },
    _min: { at: true },
  });
  let replied = 0;
  for (const f of firstIn) {
    if (await prisma.chatMessage.count({ where: { chatId: f.chatId, direction: "OUT", broadcastId: null, at: { gte: f._min.at!, lte: now } } })) replied++;
  }
  // "Coming" has a nextCallOn only when no date was given: to be asked again that day.
  const [waiting, late, comingNext, followUpsNext] = await Promise.all([
    prisma.chat.count({ where: { awaitingSince: { not: null } } }),
    prisma.chat.count({ where: { replyDueAt: { lte: now } } }),
    prisma.enquiry.count({ where: { kind: "LEAD", status: "COMING", comingOn: { gte: day, lt: dayEnd } } }),
    prisma.enquiry.count({ where: { kind: "LEAD", status: { in: ["CALL_BACK", "NO_ANSWER", "WILL_CALL", "COMING"] }, nextCallOn: { gte: day, lt: dayEnd } } }),
  ]);
  const when = slot === "morning" ? "today" : "tomorrow";
  const leads = firstIn.length;
  const line = [
    `${leads} ${leads === 1 ? "chat" : "chats"} ${slot === "morning" ? "since 8 PM" : "today"}`,
    `${replied} replied`,
    `${waiting} waiting now${late ? ` (${late} late)` : ""}`,
    `${comingNext} coming ${when}`,
    `${followUpsNext} to follow up ${when}`,
  ].join(" · ");
  return { slot, since, leads, replied, waiting, late, comingNext, followUpsNext, line };
}

export type SummaryResult = { sent: number; skipped: string | null; summary: LeadSummary };

/** Builds the summary and sends it to every summary number. Skips (and says why) when it can't send. */
export async function sendLeadSummary(slot: SummarySlot, now = new Date()): Promise<SummaryResult> {
  const summary = await buildLeadSummary(slot, now);
  const [lead, settings] = await Promise.all([getLeadSettings(), getSettings()]);
  const skip = (reason: string): SummaryResult => {
    console.warn(`Lead summary skipped: ${reason}`);
    return { sent: 0, skipped: reason, summary };
  };
  if (!lead.summaryPhones.length) return skip("no summary numbers in Settings");
  if (!(await loadSendConfig())) return skip("WhatsApp sending is not set up");
  const template = (await listTemplates()).find((t) => t.name === SUMMARY_TEMPLATE);
  if (!template) return skip(`the ${SUMMARY_TEMPLATE} template is not approved yet`);
  if (template.params.length !== 3) return skip(`the ${SUMMARY_TEMPLATE} template must have exactly 3 blanks`);
  const values = [settings.businessName, slot === "morning" ? "11 AM" : "8 PM", summary.line];
  let sent = 0;
  const failed: string[] = [];
  for (const phone of lead.summaryPhones) {
    try {
      await sendTemplate(waNumber(phone), template, values);
      sent++;
    } catch (err) {
      failed.push(`${phone}: ${err instanceof Error ? err.message : "failed"}`);
    }
  }
  await recordAudit(prisma, {
    action: "WHATSAPP_SUMMARY_SENT",
    entityType: "BusinessSettings",
    entityId: "default",
    summary: `Lead summary (${values[1]}) sent to ${sent} of ${lead.summaryPhones.length}: ${summary.line}`,
    metadata: failed.length ? { failed } : undefined,
  });
  return { sent, skipped: failed.length && !sent ? failed.join("; ") : null, summary };
}
