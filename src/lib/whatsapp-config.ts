import { prisma } from "@/lib/db";
import { unseal } from "@/lib/secret-box";

/**
 * Which WhatsApp number the app works with: the one the owner connected in Settings, or (until
 * then) the one from the WHATSAPP_* environment values, e.g. Meta's test number.
 */

export type SendConfig = { token: string; phoneNumberId: string; businessAccountId: string | null };

function envConfig(env: Record<string, string | undefined> = process.env): SendConfig | null {
  const token = env.WHATSAPP_ACCESS_TOKEN?.trim();
  const phoneNumberId = env.WHATSAPP_PHONE_NUMBER_ID?.trim();
  if (!token || !phoneNumberId) return null;
  return { token, phoneNumberId, businessAccountId: env.WHATSAPP_BUSINESS_ACCOUNT_ID?.trim() || null };
}

/** Null when nothing is set up, or the connected number was disconnected: the inbox then reads but cannot send. */
export async function loadSendConfig(): Promise<SendConfig | null> {
  const row = await prisma.whatsappConnection.findUnique({ where: { id: "default" } });
  if (!row) return envConfig();
  if (row.disconnectedAt) return null;
  const token = unseal(row.tokenSealed);
  return token ? { token, phoneNumberId: row.phoneNumberId, businessAccountId: row.businessAccountId } : null;
}

/** The number whose messages the webhook saves; everything for other numbers is ignored. */
export async function loadPhoneNumberId(): Promise<string | null> {
  const row = await prisma.whatsappConnection.findUnique({ where: { id: "default" }, select: { phoneNumberId: true } });
  return row?.phoneNumberId ?? (process.env.WHATSAPP_PHONE_NUMBER_ID?.trim() || null);
}
