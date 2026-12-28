import { formatDate, formatMoney } from "@/lib/format";

/**
 * Ready-made WhatsApp texts behind the customer buttons. They are opened with a wa.me link,
 * so staff just press Send in WhatsApp: free, no Meta template approval. The owner can
 * change each one in Settings; {name}, {date}, ... are filled in per customer.
 * The product bought is never named (owner's rule): the texts say "wig / hair patch".
 * Plain symbols only: emoji came out as boxes on the salon's tablet through wa.me links.
 */

/** Shown instead of the send buttons, and answered by the server, once a customer has written STOP. */
export const STOPPED_TEXT = "This customer asked to stop messages.";

export const MESSAGE_KINDS = ["service", "replace", "replaceAgain", "payment", "missYou"] as const;
export type MessageKind = (typeof MESSAGE_KINDS)[number];
export type MessageTemplates = Record<MessageKind, string>;

export const DEFAULT_MESSAGES: MessageTemplates = {
  service: "Hi {name}, your wig / hair patch is due for servicing on {date}. Please visit {shop} or reply here to book a time. Thank you!",
  replace: "Hi {name}, it is 9 months since you bought your wig / hair patch from {shop}. It is time for a new one. Visit us or reply here and we will keep one ready for you.",
  replaceAgain: "Hi {name}, just a reminder from {shop}: your wig / hair patch is due for replacement. Visit us or reply here and we will keep a new one ready for you.",
  payment: "Hi {name}, this is a gentle reminder from {shop}: {amount} is still due on your bill. You can pay at the shop or by UPI. Thank you!",
  missYou: "Hi {name}, we have not seen you at {shop} for a while. We would love to see you again! Reply here to book your next visit.",
};

export const MESSAGE_LABEL: Record<MessageKind, { title: string; hint: string }> = {
  service: { title: "Servicing due", hint: "Sent on the servicing date, once per servicing round." },
  replace: { title: "Replacement due", hint: "Sent 9 months after they bought their wig / hair patch." },
  replaceAgain: { title: "Replacement reminder (second)", hint: "Sent 15 days after the first replacement message. Nothing more is sent after it." },
  payment: { title: "Payment reminder", hint: "For customers who still owe money on a bill." },
  missYou: { title: "We miss you", hint: "For customers who have not come for 60+ days." },
};

export const PLACEHOLDERS: Record<MessageKind, string[]> = {
  service: ["{name}", "{date}", "{shop}"],
  replace: ["{name}", "{shop}"],
  replaceAgain: ["{name}", "{shop}"],
  payment: ["{name}", "{amount}", "{shop}"],
  missYou: ["{name}", "{shop}"],
};

export type MessageValues = {
  name?: string | null;
  date?: string | null;
  amount?: string | null;
  shop: string;
  currencySymbol?: string;
};

/** Fills {name}, {date}, ... A missing name reads naturally ("Hi there,"). */
export function fillMessage(template: string, v: MessageValues): string {
  const values: Record<string, string> = {
    name: v.name?.trim() || "there",
    date: v.date ? formatDate(v.date) : "today",
    amount: v.amount ? formatMoney(v.amount, v.currencySymbol ?? "₹") : "some amount",
    shop: v.shop,
  };
  return template.replace(/\{(name|date|amount|shop)\}/g, (_, key: string) => values[key]);
}

/** wa.me link with the text already typed. 10-digit numbers are taken as Indian (+91). */
export function whatsappMessageLink(phone: string, text: string): string {
  const digits = phone.replace(/\D/g, "");
  return `https://wa.me/${digits.length === 10 ? `91${digits}` : digits}?text=${encodeURIComponent(text)}`;
}
