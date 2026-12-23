import type { LeadSource } from "@/generated/prisma/enums";

/** How a customer first found the shop, as shown on screens and in reports. */
export const SOURCE_LABEL: Record<LeadSource, string> = {
  WHATSAPP_AD: "WhatsApp ad",
  WHATSAPP_ORGANIC: "WhatsApp",
  WALK_IN: "Walk-in",
  PHONE_CALL: "Phone call",
  JUSTDIAL: "JustDial",
  INSTAGRAM: "Instagram",
  FACEBOOK: "Facebook",
  GOOGLE: "Google",
  REFERRAL: "Friend / referral",
  OTHER: "Not known",
};

export const LEAD_SOURCES = Object.keys(SOURCE_LABEL) as LeadSource[];

/** Sources where people get in touch first and may or may not come: the "came to shop" rate means something for these. */
export const ENQUIRY_SOURCES: ReadonlySet<LeadSource> = new Set<LeadSource>(["WHATSAPP_AD", "WHATSAPP_ORGANIC", "PHONE_CALL", "JUSTDIAL", "OTHER"]);

export const SOURCE_CHIP: Record<LeadSource, string> = {
  WHATSAPP_AD: "bg-fuchsia-100 text-fuchsia-800 dark:bg-fuchsia-500/15 dark:text-fuchsia-300",
  WHATSAPP_ORGANIC: "bg-emerald-100 text-emerald-800 dark:bg-emerald-500/15 dark:text-emerald-300",
  WALK_IN: "bg-sky-100 text-sky-800 dark:bg-sky-500/15 dark:text-sky-300",
  PHONE_CALL: "bg-violet-100 text-violet-800 dark:bg-violet-500/15 dark:text-violet-300",
  JUSTDIAL: "bg-amber-100 text-amber-800 dark:bg-amber-500/15 dark:text-amber-300",
  INSTAGRAM: "bg-pink-100 text-pink-800 dark:bg-pink-500/15 dark:text-pink-300",
  FACEBOOK: "bg-blue-100 text-blue-800 dark:bg-blue-500/15 dark:text-blue-300",
  GOOGLE: "bg-teal-100 text-teal-800 dark:bg-teal-500/15 dark:text-teal-300",
  REFERRAL: "bg-orange-100 text-orange-800 dark:bg-orange-500/15 dark:text-orange-300",
  OTHER: "bg-muted text-muted-foreground",
};

/** Lists on the Customers page. */
export const CUSTOMER_VIEWS = ["all", "due", "new"] as const;
export type CustomerView = (typeof CUSTOMER_VIEWS)[number];

export const CUSTOMER_VIEW_LABEL: Record<CustomerView, string> = {
  all: "All",
  due: "Due for servicing / replacement",
  new: "New this month",
};

/** A customer who hasn't been back for this long can get the "we miss you" message. */
export const LOST_AFTER_DAYS = 60;
