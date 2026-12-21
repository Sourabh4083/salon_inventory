import { cache } from "react";
import { prisma } from "@/lib/db";
import { DEFAULT_LOW_STOCK_THRESHOLD } from "@/lib/stock-status";
import { DEFAULT_MESSAGES, MESSAGE_KINDS, type MessageKind, type MessageTemplates } from "@/lib/customer-messages";
import { DEFAULT_BILL_MESSAGE } from "@/lib/bill-message";
import { addDaysInZone, toDateParamInZone } from "@/lib/timezone";
import type { ShopHours } from "@/lib/shop-hours";

export type BusinessSettingsData = {
  businessName: string;
  currencyCode: string;
  currencySymbol: string;
  lowStockThreshold: number;
};

const DEFAULTS: BusinessSettingsData = {
  businessName: "Salon & Hair Studio",
  currencyCode: "INR",
  currencySymbol: "₹",
  lowStockThreshold: DEFAULT_LOW_STOCK_THRESHOLD,
};

/**
 * Returns the single settings row, creating it with defaults on first use.
 * Deduplicated per request: the layout, page and services all read it.
 */
export const getSettings = cache(async (): Promise<BusinessSettingsData> => {
  const row =
    (await prisma.businessSettings.findUnique({ where: { id: "default" } })) ??
    (await prisma.businessSettings.upsert({
      where: { id: "default" },
      update: {},
      create: { id: "default", ...DEFAULTS },
    }));
  return {
    businessName: row.businessName,
    currencyCode: row.currencyCode,
    currencySymbol: row.currencySymbol,
    lowStockThreshold: row.lowStockThreshold,
  };
});

export async function updateSettings(data: BusinessSettingsData, actorId: string) {
  const before = await getSettings();
  const row = await prisma.businessSettings.update({ where: { id: "default" }, data });
  await prisma.auditLog.create({
    data: {
      action: "SETTINGS_UPDATED",
      entityType: "BusinessSettings",
      entityId: "default",
      summary: `Business settings updated (low stock threshold ${before.lowStockThreshold} → ${row.lowStockThreshold})`,
      metadata: { before, after: data },
      actorId,
    },
  });
  return row;
}

/** The shop's owners (partners), or an empty list until they are typed in Settings. */
export async function getOwnerNames(): Promise<string[]> {
  await getSettings(); // makes sure the settings row exists
  const row = await prisma.businessSettings.findUnique({ where: { id: "default" }, select: { ownerNames: true } });
  return row?.ownerNames ?? [];
}

/** WhatsApp texts behind the customer buttons: the owner's wording, or the built-in one. */
export async function getMessageTemplates(): Promise<{ templates: MessageTemplates; custom: Record<MessageKind, boolean> }> {
  await getSettings();
  const row = await prisma.businessSettings.findUnique({
    where: { id: "default" },
    select: { serviceMessage: true, replaceMessage: true, missYouMessage: true, paymentMessage: true, replaceAgainMessage: true },
  });
  const stored: Record<MessageKind, string | null> = {
    service: row?.serviceMessage ?? null,
    replace: row?.replaceMessage ?? null,
    replaceAgain: row?.replaceAgainMessage ?? null,
    missYou: row?.missYouMessage ?? null,
    payment: row?.paymentMessage ?? null,
  };
  return {
    templates: Object.fromEntries(MESSAGE_KINDS.map((k) => [k, stored[k] ?? DEFAULT_MESSAGES[k]])) as MessageTemplates,
    custom: Object.fromEntries(MESSAGE_KINDS.map((k) => [k, stored[k] !== null])) as Record<MessageKind, boolean>,
  };
}

/** The text sent with a bill on WhatsApp (Settings), or the built-in one. */
export async function getBillMessage(): Promise<string> {
  await getSettings();
  const row = await prisma.businessSettings.findUnique({ where: { id: "default" }, select: { billMessage: true } });
  return row?.billMessage ?? DEFAULT_BILL_MESSAGE;
}

/** An empty box (null), or the built-in text itself, goes back to the built-in text. */
export async function setBillMessage(text: string | null, actorId: string) {
  await getSettings();
  const keep = text && text.replace(/\r\n/g, "\n") !== DEFAULT_BILL_MESSAGE ? text.replace(/\r\n/g, "\n") : null;
  await prisma.businessSettings.update({ where: { id: "default" }, data: { billMessage: keep } });
  await prisma.auditLog.create({
    data: { action: "MESSAGES_UPDATED", entityType: "BusinessSettings", entityId: "default", summary: "WhatsApp bill message updated", actorId },
  });
}

/** An empty box (null) goes back to the built-in wording. */
export async function setMessageTemplates(data: Record<MessageKind, string | null>, actorId: string) {
  await getSettings();
  const keep = (k: MessageKind) => (data[k] && data[k] !== DEFAULT_MESSAGES[k] ? data[k] : null);
  await prisma.businessSettings.update({
    where: { id: "default" },
    data: { serviceMessage: keep("service"), replaceMessage: keep("replace"), missYouMessage: keep("missYou"), paymentMessage: keep("payment"), replaceAgainMessage: keep("replaceAgain") },
  });
  await prisma.auditLog.create({
    data: { action: "MESSAGES_UPDATED", entityType: "BusinessSettings", entityId: "default", summary: "WhatsApp message texts updated", actorId },
  });
}

export async function setOwnerNames(names: string[], actorId: string) {
  const before = await getOwnerNames();
  await prisma.businessSettings.update({ where: { id: "default" }, data: { ownerNames: names } });
  await prisma.auditLog.create({
    data: {
      action: "SETTINGS_UPDATED",
      entityType: "BusinessSettings",
      entityId: "default",
      summary: `Owners set to ${names.length ? names.join(" and ") : "none"}`,
      metadata: { before, after: names },
      actorId,
    },
  });
}

/* ---------- WhatsApp inbox quick replies ---------- */

export const QUICK_REPLY_MAX = 30;

export async function getQuickReplies(): Promise<string[]> {
  await getSettings();
  const row = await prisma.businessSettings.findUnique({ where: { id: "default" }, select: { quickReplies: true } });
  return row?.quickReplies ?? [];
}

export async function setQuickReplies(replies: string[], actorId: string) {
  await getSettings();
  const clean = [...new Set(replies.map((r) => r.trim()).filter(Boolean))].slice(0, QUICK_REPLY_MAX);
  await prisma.businessSettings.update({ where: { id: "default" }, data: { quickReplies: clean } });
  await prisma.auditLog.create({
    data: { action: "SETTINGS_UPDATED", entityType: "BusinessSettings", entityId: "default", summary: `WhatsApp quick replies updated (${clean.length})`, actorId },
  });
}

/* ---------- WhatsApp leads: shop hours, reply target, owner summary ---------- */

export type LeadSettings = { opens: string; closes: string; replyTargetMinutes: number; summaryPhones: string[] };

export async function getLeadSettings(): Promise<LeadSettings> {
  await getSettings();
  const row = await prisma.businessSettings.findUniqueOrThrow({
    where: { id: "default" },
    select: { shopOpensAt: true, shopClosesAt: true, replyTargetMinutes: true, summaryPhones: true },
  });
  return { opens: row.shopOpensAt, closes: row.shopClosesAt, replyTargetMinutes: row.replyTargetMinutes, summaryPhones: row.summaryPhones ?? [] };
}

export async function setLeadSettings(data: LeadSettings, actorId: string) {
  await getSettings();
  await prisma.businessSettings.update({
    where: { id: "default" },
    data: { shopOpensAt: data.opens, shopClosesAt: data.closes, replyTargetMinutes: data.replyTargetMinutes, summaryPhones: data.summaryPhones },
  });
  await prisma.auditLog.create({
    data: {
      action: "SETTINGS_UPDATED",
      entityType: "BusinessSettings",
      entityId: "default",
      summary: `WhatsApp leads: shop ${data.opens}–${data.closes}, reply within ${data.replyTargetMinutes} min, summary to ${data.summaryPhones.length} number(s)`,
      actorId,
    },
  });
}

/** Shop hours plus whole-shop closed days around `from` (a year back for reply times, two months ahead for due times). */
export async function loadShopHours(from = new Date()): Promise<ShopHours & { replyTargetMinutes: number }> {
  const [s, closed] = await Promise.all([
    getLeadSettings(),
    prisma.shopClosedDay.findMany({ where: { date: { gte: addDaysInZone(from, -400), lte: addDaysInZone(from, 70) } }, select: { date: true } }),
  ]);
  return { opens: s.opens, closes: s.closes, replyTargetMinutes: s.replyTargetMinutes, closedDays: new Set(closed.map((d) => toDateParamInZone(d.date))) };
}
