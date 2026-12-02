import { prisma } from "@/lib/db";
import { recordAudit } from "@/lib/services/audit";
import { recordCustomer } from "@/lib/services/customers";
import { phoneKey } from "@/lib/phone";
import { addDaysInZone } from "@/lib/timezone";
import { MESSAGE_TEXT_KEEP_DAYS } from "@/lib/customer-labels";
import type { IncomingMessage } from "@/lib/whatsapp-webhook";

/**
 * Saves WhatsApp messages that arrived through the webhook:
 *  - the sender becomes a customer (source "WhatsApp ad" when they came from an ad, else "WhatsApp");
 *  - the message is kept (once, however often Meta delivers it);
 *  - someone new (never billed, not already on the call list) is added to Calls so staff follow up.
 * Replying stays in the WhatsApp app on the phone; the app never sends anything.
 */

export type SaveResult = { saved: number; duplicates: number; leadsAdded: number };

/** "919876543210" → "+91 98765 43210", so the number reads like one staff would type. */
function displayPhone(from: string) {
  return from.length === 12 && from.startsWith("91") ? `+91 ${from.slice(2, 7)} ${from.slice(7)}` : `+${from}`;
}

export async function saveIncomingMessages(messages: IncomingMessage[], now = new Date()): Promise<SaveResult> {
  const result: SaveResult = { saved: 0, duplicates: 0, leadsAdded: 0 };
  for (const m of messages) {
    const key = phoneKey(m.from);
    if (!key) continue;
    await prisma.$transaction(async (tx) => {
      const source = m.fromAd ? "WHATSAPP_AD" : "WHATSAPP_ORGANIC";
      const customerId = (await recordCustomer(tx, {
        phone: displayPhone(m.from),
        name: m.name,
        source,
        at: m.at,
        adId: m.fromAd ? m.ad?.id : null,
        adHeadline: m.fromAd ? m.ad?.headline : null,
        nameMode: "fill",
      }))!;
      const { count } = await tx.customerContact.createMany({
        data: [{ customerId, channel: source, receivedAt: m.at, waMessageId: m.id, text: m.text, adId: m.ad?.id, adHeadline: m.ad?.headline, adUrl: m.ad?.url, ctwaClid: m.ad?.ctwaClid }],
        skipDuplicates: true,
      });
      if (!count) {
        result.duplicates++;
        return;
      }
      result.saved++;
      await tx.customer.updateMany({ where: { id: customerId, OR: [{ lastMessageAt: null }, { lastMessageAt: { lt: m.at } }] }, data: { lastMessageAt: m.at } });

      // A new enquiry: on the call list, unless they are a known customer or already listed.
      const [billed, listed] = await Promise.all([
        tx.bill.count({ where: { customerPhoneKey: key, status: "COMPLETED" } }),
        tx.enquiry.count({ where: { phoneKey: key, kind: "LEAD", status: { in: ["NEW", "NO_ANSWER", "CALL_BACK", "COMING"] } } }),
      ]);
      if (billed || listed) return;
      const customer = await tx.customer.findUniqueOrThrow({ where: { id: customerId }, select: { name: true, phone: true } });
      // What they asked; the ad itself shows as the source label on Calls.
      const interest = m.text ?? (m.fromAd && m.ad?.headline ? `Ad: ${m.ad.headline}` : null);
      const lead = await tx.enquiry.create({
        data: { name: customer.name, phone: customer.phone, phoneKey: key, interest: interest?.slice(0, 200) ?? null, createdById: null, createdAt: m.at },
      });
      result.leadsAdded++;
      await recordAudit(tx, {
        action: "WHATSAPP_MESSAGE_RECEIVED",
        entityType: "Enquiry",
        entityId: lead.id,
        summary: `WhatsApp message from ${customer.name ? `${customer.name} (${customer.phone})` : customer.phone}${m.fromAd ? " via an ad" : ""}: added to Calls`,
      });
    });
  }
  await forgetOldMessageText(now);
  return result;
}

/** Keeps only 90 days of message text (the count and ad stay for reports). Runs as messages arrive, so no scheduled job is needed. */
export async function forgetOldMessageText(now = new Date()): Promise<number> {
  const { count } = await prisma.customerContact.updateMany({
    where: { receivedAt: { lt: addDaysInZone(now, -MESSAGE_TEXT_KEEP_DAYS) }, text: { not: null } },
    data: { text: null },
  });
  return count;
}
