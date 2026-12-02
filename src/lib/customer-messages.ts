import { formatDate, formatMoney } from "@/lib/format";

/**
 * Ready-made WhatsApp texts behind the customer buttons. They are opened with a wa.me link,
 * so staff just press Send in WhatsApp: free, no Meta template approval. The owner can
 * change each one in Settings; {name}, {product}, ... are filled in per customer.
 * Plain symbols only: emoji came out as boxes on the salon's tablet through wa.me links.
 */

export const MESSAGE_KINDS = ["service", "replace", "missYou", "payment"] as const;
export type MessageKind = (typeof MESSAGE_KINDS)[number];
export type MessageTemplates = Record<MessageKind, string>;

export const DEFAULT_MESSAGES: MessageTemplates = {
  service: "Hi {name}, your {product} from {shop} is due for servicing on {dueOn}. Reply here to book a time that suits you. Thank you!",
  replace: "Hi {name}, it has been 7 months since you bought your {product} from {shop} ({boughtOn}). It is time for a new one. Visit us or reply here and we will keep one ready for you.",
  missYou: "Hi {name}, we have not seen you at {shop} for a while. We would love to see you again! Reply here to book your next visit.",
  payment: "Hi {name}, this is a gentle reminder from {shop}: {amount} is still due on your bill. You can pay at the shop or by UPI. Thank you!",
};

export const MESSAGE_LABEL: Record<MessageKind, { title: string; hint: string }> = {
  service: { title: "Servicing due", hint: "Sent to customers whose product is due for servicing." },
  replace: { title: "Replacement due", hint: "Sent when it is time to buy a new one (7 months after buying)." },
  missYou: { title: "We miss you", hint: "For customers who have not come for 60+ days." },
  payment: { title: "Payment reminder", hint: "For customers who still owe money on a bill." },
};

export const PLACEHOLDERS: Record<MessageKind, string[]> = {
  service: ["{name}", "{product}", "{dueOn}", "{boughtOn}", "{shop}"],
  replace: ["{name}", "{product}", "{boughtOn}", "{dueOn}", "{shop}"],
  missYou: ["{name}", "{shop}"],
  payment: ["{name}", "{amount}", "{shop}"],
};

export type MessageValues = {
  name?: string | null;
  product?: string | null;
  boughtOn?: string | null;
  dueOn?: string | null;
  amount?: string | null;
  shop: string;
  currencySymbol?: string;
};

/** Fills {name}, {product}, ... A missing name reads naturally ("Hi there,"). */
export function fillMessage(template: string, v: MessageValues): string {
  const values: Record<string, string> = {
    name: v.name?.trim() || "there",
    product: v.product?.trim() || "product",
    boughtOn: v.boughtOn ? formatDate(v.boughtOn) : "earlier",
    dueOn: v.dueOn ? formatDate(v.dueOn) : "soon",
    amount: v.amount ? formatMoney(v.amount, v.currencySymbol ?? "₹") : "some amount",
    shop: v.shop,
  };
  return template.replace(/\{(name|product|boughtOn|dueOn|amount|shop)\}/g, (_, key: string) => values[key]);
}

/** wa.me link with the text already typed. 10-digit numbers are taken as Indian (+91). */
export function whatsappMessageLink(phone: string, text: string): string {
  const digits = phone.replace(/\D/g, "");
  return `https://wa.me/${digits.length === 10 ? `91${digits}` : digits}?text=${encodeURIComponent(text)}`;
}
