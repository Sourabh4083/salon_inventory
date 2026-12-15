import type { BillDTO } from "@/lib/services/billing";
import { SHARE_LINK_DAYS, SHOP_ONLINE_URL, SHOP_REVIEW_URL } from "@/lib/constants";
import { formatDate, formatMoney } from "@/lib/format";
import { paymentMethodsLabel } from "@/components/app/bill-badges";

/**
 * The WhatsApp message sent to the customer with their bill. The owner can change the whole
 * text in Settings; the fill-ins below are worked out for each bill. One text for every bill:
 * when money is still owed, {total} carries the "Balance due" line too.
 * *text* is WhatsApp's bold. Only plain symbols (➜ ★ ₹ •): emoji, and symbols phones draw as
 * emoji such as ♥ ✔, came out as � boxes on the salon's tablet through a wa.me link.
 */
export const DEFAULT_BILL_MESSAGE = [
  "Hi {name}, thank you for visiting *{shop}*!",
  "",
  "*Bill No:* {bill_no} · {date}",
  "{items}",
  "{total}",
  "",
  "➜ View / download your bill (link works for {link_days} days):",
  "{link}",
  "",
  "★ Shop our products online:",
  "{online_shop}",
  "",
  "BLUE HEAVEN - Wig hub & Unisex Salon would love your feedback. Post a review to our profile:",
  "{review_link}",
  "",
  "See you again soon!",
].join("\n");

export const BILL_PLACEHOLDERS: { key: string; meaning: string }[] = [
  { key: "{name}", meaning: "customer's name" },
  { key: "{shop}", meaning: "shop name" },
  { key: "{bill_no}", meaning: "bill number" },
  { key: "{date}", meaning: "bill date" },
  { key: "{items}", meaning: "products and services, one per line" },
  { key: "{total}", meaning: "total, how it was paid, and any balance due" },
  { key: "{link}", meaning: "link to view / download the bill (needed)" },
  { key: "{link_days}", meaning: "how many days the link works" },
  { key: "{online_shop}", meaning: "your online shop link" },
  { key: "{review_link}", meaning: "your Google review link" },
];

/** The customer gets no bill without the link, so the text has to keep it. */
export const BILL_LINK_KEY = "{link}";

type BillForMessage = Pick<BillDTO, "customerName" | "billNumber" | "createdAt" | "items" | "discount" | "total" | "balanceDue" | "amountPaid" | "payments">;

export function buildBillWhatsappMessage(bill: BillForMessage, billUrl: string, businessName: string, currencySymbol: string, template: string = DEFAULT_BILL_MESSAGE): string {
  const sym = currencySymbol;
  const due = Number(bill.balanceDue) > 0;
  const items = [
    ...bill.items.map((i) => `• ${i.name}${i.quantity > 1 ? ` × ${i.quantity}` : ""} – ${formatMoney(i.lineTotal, sym)}`),
    ...(Number(bill.discount) > 0 ? [`Discount – ${formatMoney(bill.discount, sym)}`] : []),
  ].join("\n");
  const total = [
    `*Total: ${formatMoney(bill.total, sym)}*${!due && bill.payments.length ? ` (Paid by ${paymentMethodsLabel(bill.payments)})` : ""}`,
    ...(due ? [`Paid: ${formatMoney(bill.amountPaid, sym)} · *Balance due: ${formatMoney(bill.balanceDue, sym)}*`] : []),
  ].join("\n");
  const values: Record<string, string> = {
    name: bill.customerName?.trim() || "there",
    shop: businessName,
    bill_no: bill.billNumber,
    date: formatDate(bill.createdAt),
    items,
    total,
    link: billUrl,
    link_days: String(SHARE_LINK_DAYS),
    online_shop: SHOP_ONLINE_URL,
    review_link: SHOP_REVIEW_URL,
  };
  return template.replace(/\{(name|shop|bill_no|date|items|total|link|link_days|online_shop|review_link)\}/g, (_, key: string) => values[key]);
}
