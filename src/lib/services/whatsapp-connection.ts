import { prisma } from "@/lib/db";
import { AppError } from "@/lib/errors";
import type { SessionUser } from "@/lib/auth/session";
import { can } from "@/lib/permissions";
import { seal, unseal } from "@/lib/secret-box";
import { graphWith } from "@/lib/whatsapp-api";
import { recordAudit } from "@/lib/services/audit";
import { phoneKey } from "@/lib/phone";
import type { AccountEvents } from "@/lib/whatsapp-webhook";

/**
 * Connects the shop's own number (Settings > Connect WhatsApp). Meta's popup (Embedded Signup with
 * Coexistence) hands the browser a one-time code; here it becomes the shop's token, the app is
 * subscribed to the number's messages, and the phone's contacts and old chats are asked for.
 * The number stays on the WhatsApp Business phone app, so it is never "registered" again.
 */

const ID = "default";
/** Meta allows asking for contacts and old chats only this long after connecting. */
const IMPORT_WINDOW_MS = 24 * 60 * 60 * 1000;

export type ConnectSetup = { appId: string; configId: string };

/** What the popup needs; null until the Meta app's ids and secret are set on the server. */
export function connectSetup(env: Record<string, string | undefined> = process.env): ConnectSetup | null {
  const appId = env.META_APP_ID?.trim();
  const configId = env.META_LOGIN_CONFIG_ID?.trim();
  return appId && configId && env.WHATSAPP_APP_SECRET?.trim() ? { appId, configId } : null;
}

export type ConnectionDTO = {
  phone: string;
  name: string | null;
  connectedAt: string;
  tokenExpiresAt: string | null;
  /** The token has ended or can't be read: sending stopped until the owner connects again. */
  tokenEnded: boolean;
  setupDone: boolean;
  /** Contacts / old chats can still be asked for. */
  importOpen: boolean;
  importMissed: boolean;
  historyProgress: number;
  historyDeclined: boolean;
  disconnectedAt: string | null;
  disconnectReason: string | null;
};

function assertOwner(actor: SessionUser) {
  if (!can(actor.role, "settings.manage")) throw new AppError("Only the owner can connect WhatsApp.", "FORBIDDEN");
}

export async function getConnection(now = new Date()): Promise<ConnectionDTO | null> {
  const c = await prisma.whatsappConnection.findUnique({ where: { id: ID } });
  if (!c) return null;
  const imported = Boolean(c.contactsAskedAt && c.historyAskedAt);
  const importOpen = !imported && now.getTime() - c.connectedAt.getTime() < IMPORT_WINDOW_MS;
  return {
    phone: c.displayPhone,
    name: c.verifiedName,
    connectedAt: c.connectedAt.toISOString(),
    tokenExpiresAt: c.tokenExpiresAt?.toISOString() ?? null,
    tokenEnded: unseal(c.tokenSealed) === null || (c.tokenExpiresAt !== null && c.tokenExpiresAt <= now),
    setupDone: Boolean(c.subscribedAt) && (imported || !importOpen),
    importOpen,
    importMissed: !imported && !importOpen,
    historyProgress: c.historyProgress,
    historyDeclined: c.historyDeclined,
    disconnectedAt: c.disconnectedAt?.toISOString() ?? null,
    disconnectReason: c.disconnectReason,
  };
}

type RawPhone = { id: string; display_phone_number: string; verified_name?: string; is_on_biz_app?: boolean };

export type ConnectInput = { code: string; businessAccountId: string; phoneNumberId?: string | null };
export type ConnectResult = { phone: string; warning: string | null };

export async function connectWhatsapp(input: ConnectInput, actor: SessionUser, now = new Date()): Promise<ConnectResult> {
  assertOwner(actor);
  const setup = connectSetup();
  if (!setup) throw new AppError("The Meta app is not set up on the server yet.", "VALIDATION");

  // The code works once and only for 5 minutes, so this comes first.
  const query = new URLSearchParams({ client_id: setup.appId, client_secret: process.env.WHATSAPP_APP_SECRET!.trim(), code: input.code });
  const { access_token: token, expires_in: expiresIn } = await graphWith<{ access_token?: string; expires_in?: number }>(null, `oauth/access_token?${query}`);
  if (!token) throw new AppError("Meta did not give an access key. Please press Connect again.", "VALIDATION");

  // The ids came through the browser: only numbers this token can really see are accepted.
  const { data: phones } = await graphWith<{ data: RawPhone[] }>(token, `${input.businessAccountId}/phone_numbers?fields=id,display_phone_number,verified_name,is_on_biz_app&limit=100`);
  const onPhone = phones.filter((p) => p.is_on_biz_app);
  const phone = input.phoneNumberId ? onPhone.find((p) => p.id === input.phoneNumberId) : onPhone.length === 1 ? onPhone[0] : undefined;
  if (!phone) {
    throw new AppError(
      onPhone.length > 1
        ? "This WhatsApp account has several numbers and Meta did not say which one was picked. Please press Connect again."
        : "This number is not linked with the WhatsApp Business phone app. Press Connect again and choose to connect your existing WhatsApp Business app.",
      "VALIDATION",
    );
  }

  const before = await prisma.whatsappConnection.findUnique({ where: { id: ID } });
  // Connecting again only to renew the token: Meta runs each import once, so don't ask again.
  const renewal = before !== null && !before.disconnectedAt && before.phoneNumberId === phone.id;
  const details = {
    phoneNumberId: phone.id,
    businessAccountId: input.businessAccountId,
    displayPhone: phone.display_phone_number,
    verifiedName: phone.verified_name ?? null,
    tokenSealed: seal(token),
    tokenExpiresAt: expiresIn ? new Date(now.getTime() + expiresIn * 1000) : null,
    subscribedAt: null,
  };
  const fresh = { connectedAt: now, contactsAskedAt: null, historyAskedAt: null, historyProgress: 0, historyDeclined: false, disconnectedAt: null, disconnectReason: null };
  // Saved before the next steps, so the webhook already accepts what they start.
  await prisma.whatsappConnection.upsert({ where: { id: ID }, create: { id: ID, ...details, ...fresh }, update: renewal ? details : { ...details, ...fresh } });
  await recordAudit(prisma, { action: "WHATSAPP_CONNECTED", entityType: "WhatsappConnection", entityId: ID, summary: `WhatsApp number ${phone.display_phone_number} ${renewal ? "connected again" : "connected"}`, actorId: actor.id });

  return { phone: phone.display_phone_number, warning: await finishSetup(actor, now) };
}

/**
 * The steps after connecting: receive messages, then ask for contacts, then for old chats. Done
 * steps are skipped, so it can be pressed again. Returns what went wrong, or null.
 */
export async function finishSetup(actor: SessionUser, now = new Date()): Promise<string | null> {
  assertOwner(actor);
  const c = await prisma.whatsappConnection.findUnique({ where: { id: ID } });
  if (!c || c.disconnectedAt) throw new AppError("WhatsApp is not connected.", "VALIDATION");
  const token = unseal(c.tokenSealed);
  if (!token) throw new AppError("The saved WhatsApp key can't be read any more. Please connect again.", "VALIDATION");
  const mark = (data: { subscribedAt?: Date; contactsAskedAt?: Date; historyAskedAt?: Date }) => prisma.whatsappConnection.update({ where: { id: ID }, data });
  const importOpen = now.getTime() - c.connectedAt.getTime() < IMPORT_WINDOW_MS;
  const ask = (sync_type: string) => graphWith(token, `${c.phoneNumberId}/smb_app_data`, { method: "POST", json: { messaging_product: "whatsapp", sync_type } });
  try {
    if (!c.subscribedAt) {
      await graphWith(token, `${c.businessAccountId}/subscribed_apps`, { method: "POST" });
      await mark({ subscribedAt: now });
    }
    // Contacts first: their names are used for the old chats.
    if (!c.contactsAskedAt && importOpen) {
      await ask("smb_app_state_sync");
      await mark({ contactsAskedAt: now });
    }
    if (!c.historyAskedAt && importOpen) {
      await ask("history");
      await mark({ historyAskedAt: now });
    }
    return null;
  } catch (err) {
    if (err instanceof AppError) return err.message;
    throw err;
  }
}

/* ---------- What Meta reports about the connection ---------- */

const REASONS: Record<string, string> = {
  ACCOUNT_DISCONNECTED: "it was disconnected in the WhatsApp Business app",
  BUSINESS_DOWNGRADE: "the phone moved from WhatsApp Business to normal WhatsApp",
  CHANGE_NUMBER: "the number was changed on the phone",
  COMPANION_INACTIVITY: "it was not used for too long",
  PRIMARY_INACTIVITY: "the WhatsApp Business app was not opened on the phone for too long",
  USER_RE_REGISTERED: "WhatsApp was set up again on the phone",
};

async function saveContacts(contacts: AccountEvents["contacts"]) {
  // Last change per number wins.
  const byKey = new Map<string, string | null>();
  for (const c of contacts) {
    const key = phoneKey(c.phone);
    if (key) byKey.set(key, c.name);
  }
  if (!byKey.size) return;
  const keys = [...byKey.keys()];
  const named = [...byKey].flatMap(([key, name]) => (name ? [{ phoneKey: key, name }] : []));
  await prisma.$transaction([
    prisma.whatsappContact.deleteMany({ where: { phoneKey: { in: keys } } }),
    prisma.whatsappContact.createMany({ data: named, skipDuplicates: true }),
    // Only names a customer who has none; phone contacts never become customers by themselves.
    prisma.$executeRaw`UPDATE "Customer" c SET name = w.name, "updatedAt" = now() FROM "WhatsappContact" w WHERE w."phoneKey" = c."phoneKey" AND c.name IS NULL AND c."phoneKey" = ANY(${keys})`,
  ]);
}

export async function saveAccountEvents(events: AccountEvents): Promise<void> {
  await saveContacts(events.contacts);
  if (events.historyProgress !== null) {
    // Chunks may arrive out of order: progress only moves forward.
    await prisma.whatsappConnection.updateMany({ where: { id: ID, historyProgress: { lt: events.historyProgress } }, data: { historyProgress: events.historyProgress } });
  }
  if (events.historyDeclined) await prisma.whatsappConnection.updateMany({ where: { id: ID }, data: { historyDeclined: true } });
  for (const a of events.account) {
    // Late news from before the owner connected again says nothing about this connection.
    const mine = { id: ID, businessAccountId: a.businessAccountId, connectedAt: { lte: a.at } };
    if (a.connected) {
      await prisma.whatsappConnection.updateMany({ where: mine, data: { disconnectedAt: null, disconnectReason: null } });
      continue;
    }
    const reason = a.reason ? (REASONS[a.reason] ?? a.reason) : null;
    const { count } = await prisma.whatsappConnection.updateMany({ where: { ...mine, disconnectedAt: null }, data: { disconnectedAt: a.at, disconnectReason: reason } });
    if (count) await recordAudit(prisma, { action: "WHATSAPP_DISCONNECTED", entityType: "WhatsappConnection", entityId: ID, summary: `WhatsApp number disconnected${reason ? `: ${reason}` : ""}` });
  }
}
