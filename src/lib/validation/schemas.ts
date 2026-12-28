import { z } from "zod";
import { zonedDate } from "@/lib/timezone";

const UNIT_VALUES = ["PIECE", "PACK", "BOX", "BOTTLE", "ROLL", "SET", "PAIR", "METER"] as const;

/** Same values as the LeadSource enum (how a customer first found the shop). */
export const LEAD_SOURCE_VALUES = ["WHATSAPP_AD", "WHATSAPP_ORGANIC", "WALK_IN", "PHONE_CALL", "JUSTDIAL", "INSTAGRAM", "FACEBOOK", "GOOGLE", "REFERRAL", "OTHER"] as const;

const trimmed = (max: number) => z.string().trim().max(max);

/** Optional text: empty string -> undefined/null */
const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .optional()
    .transform((v) => (v ? v : null));

/** Money input typed by humans: "600", "1,200.50", "" */
export const moneyInput = z
  .union([z.string(), z.number()])
  .optional()
  .transform((v, ctx) => {
    if (v === undefined || v === null) return null;
    const raw = typeof v === "number" ? String(v) : v.replace(/[,\s₹]/g, "").trim();
    if (raw === "") return null;
    if (!/^\d+(\.\d{1,2})?$/.test(raw)) {
      ctx.addIssue({ code: "custom", message: "Enter a valid amount (up to 2 decimals)." });
      return z.NEVER;
    }
    if (Number(raw) > 9_999_999_999) {
      ctx.addIssue({ code: "custom", message: "Amount is too large." });
      return z.NEVER;
    }
    return raw;
  });

export const quantityInput = z.coerce
  .number({ message: "Enter a whole number." })
  .int("Enter a whole number.")
  .min(0, "Quantity cannot be negative.")
  .max(1_000_000, "Quantity is too large.");

export const positiveQuantityInput = z.coerce
  .number({ message: "Enter a whole number." })
  .int("Enter a whole number.")
  .min(1, "Quantity must be at least 1.")
  .max(1_000_000, "Quantity is too large.");

export const loginSchema = z.object({
  email: z.string().trim().toLowerCase().email("Enter a valid email address."),
  password: z.string().min(1, "Enter your password."),
});

export const productCreateSchema = z.object({
  name: trimmed(120).min(1, "Product name is required."),
  categoryId: z.string().min(1, "Select a category."),
  sellingPrice: moneyInput,
  wholesalePrice: moneyInput,
  costPrice: moneyInput,
  /** Only used in the shop, never sold on a bill. */
  shopUseOnly: z.boolean().default(false),
  sku: optionalText(60).transform((v) => (v ? v.toUpperCase() : v)),
  barcode: optionalText(80),
  startingQuantity: quantityInput,
  unit: z.enum(UNIT_VALUES).default("PIECE"),
  location: optionalText(120),
  description: optionalText(2000),
  notes: optionalText(2000),
  lowStockThreshold: z
    .union([z.literal(""), z.coerce.number().int().min(0).max(100000)])
    .optional()
    .transform((v) => (v === "" || v === undefined ? null : v)),
});
export type ProductCreateInput = z.input<typeof productCreateSchema>;

export const productUpdateSchema = productCreateSchema.omit({ startingQuantity: true });
export type ProductUpdateInput = z.input<typeof productUpdateSchema>;

/** Owner-only price edit from the Prices & Margins page. */
export const productPricesSchema = z.object({
  costPrice: moneyInput,
  sellingPrice: moneyInput,
  wholesalePrice: moneyInput,
});
export type ProductPricesInput = z.input<typeof productPricesSchema>;

export const stockInSchema = z.object({
  productId: z.string().min(1),
  quantity: positiveQuantityInput,
  unitCost: moneyInput,
  note: optionalText(500),
});

export const saleSchema = z.object({
  productId: z.string().min(1),
  quantity: positiveQuantityInput,
  /** SHOP_USE counts the cost in Money spent; OTHER (damage, expiry) only changes stock. */
  reason: z.enum(["SHOP_USE", "OTHER"]).default("OTHER"),
  note: optionalText(500),
});

export const adjustmentSchema = z.object({
  productId: z.string().min(1),
  newQuantity: quantityInput,
  reason: trimmed(500).min(1, "Please give a reason for the adjustment."),
});

export const createManagerSchema = z.object({
  name: trimmed(80).min(1, "Name is required."),
  email: z.string().trim().toLowerCase().email("Enter a valid email address."),
  password: z.string().min(8, "Password must be at least 8 characters."),
});

export const updateManagerSchema = z.object({
  userId: z.string().min(1),
  name: trimmed(80).min(1, "Name is required."),
  isActive: z.boolean(),
});

export const resetPasswordSchema = z.object({
  userId: z.string().min(1),
  password: z.string().min(8, "Password must be at least 8 characters."),
});

export const settingsSchema = z.object({
  businessName: trimmed(120).min(1, "Business name is required."),
  currencyCode: trimmed(3).min(3, "Use a 3-letter code such as INR.").toUpperCase(),
  currencySymbol: trimmed(4).min(1, "Currency symbol is required."),
  lowStockThreshold: z.coerce.number().int().min(0).max(100000),
});

export const categorySchema = z.object({
  name: trimmed(60).min(1, "Category name is required."),
});

/** Turns a Zod error into { field: message } for forms. */
export function fieldErrors(error: z.ZodError): Record<string, string> {
  const out: Record<string, string> = {};
  for (const issue of error.issues) {
    const key = issue.path.join(".") || "_";
    if (!out[key]) out[key] = issue.message;
  }
  return out;
}

// ---- Billing ----

const PAYMENT_METHODS = ["CASH", "UPI", "CARD"] as const;

/** Required money: "0" allowed (free item), blank not allowed. */
const requiredMoney = moneyInput.transform((v, ctx) => {
  if (v === null) {
    ctx.addIssue({ code: "custom", message: "Enter a price." });
    return z.NEVER;
  }
  return v;
});

export const billItemSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("PRODUCT"),
    productId: z.string().min(1),
    quantity: positiveQuantityInput,
    unitPrice: requiredMoney,
  }),
  z.object({
    kind: z.literal("SERVICE"),
    serviceId: z.string().min(1).optional().nullable(),
    name: trimmed(120).min(1, "Service name is required."),
    quantity: positiveQuantityInput,
    unitPrice: requiredMoney,
  }),
]);

/**
 * A customer's mobile on a bill: optional, but when given it must be 10 digits.
 * Spaces and dashes are ignored, and a leading +91 or 0 is dropped; saved as the 10 digits.
 */
const optionalPhone = optionalText(20).transform((v, ctx) => {
  if (!v) return v;
  let digits = v.replace(/\D/g, "");
  if (digits.length === 12 && digits.startsWith("91")) digits = digits.slice(2);
  else if (digits.length === 11 && digits.startsWith("0")) digits = digits.slice(1);
  if (!/^[0-9+\-\s()]+$/.test(v) || digits.length !== 10) {
    ctx.addIssue({ code: "custom", message: "Enter a 10-digit mobile number." });
    return z.NEVER;
  }
  return digits;
});

/** Employees picked under "Handled by", each counted once. */
const employeeIdsInput = z
  .array(z.string().min(1))
  .max(50)
  .transform((ids) => [...new Set(ids)]);

const billBase = z.object({
  /** Sold at wholesale prices. */
  wholesale: z.boolean().default(false),
  items: z.array(billItemSchema).min(1, "Add at least one item to the bill."),
  customerName: optionalText(120),
  customerPhone: optionalPhone,
  discount: moneyInput.transform((v) => v ?? "0"),
  /** Method of the money taken at the counter (the whole bill, or "paidNow" on a pay-later bill). */
  paymentMethod: z.enum(PAYMENT_METHODS).default("CASH"),
  /** The customer pays the rest later; the bill stays unpaid until the balance is collected. */
  payLater: z.boolean().default(false),
  /** Pay later only: what was paid at the counter now (0 = nothing). */
  paidNow: moneyInput.transform((v) => v ?? "0"),
  /**
   * Counter money taken in more than one way, e.g. half cash and half UPI. When given it
   * replaces "paymentMethod" and "paidNow": the parts must add up to the total, or to
   * what a pay-later customer paid now.
   */
  split: z
    .object({
      CASH: moneyInput.transform((v) => v ?? "0"),
      UPI: moneyInput.transform((v) => v ?? "0"),
      CARD: moneyInput.transform((v) => v ?? "0"),
    })
    .nullish()
    .transform((v) => v ?? null),
  notes: optionalText(500),
  /** Employees who worked on the customer; optional. */
  employeeIds: employeeIdsInput.default([]),
});

/** A pay-later bill must say who owes the money. */
function requireCustomerForPayLater(v: { payLater: boolean; customerName: string | null; customerPhone: string | null }, ctx: z.RefinementCtx) {
  if (!v.payLater) return;
  if (!v.customerName) ctx.addIssue({ code: "custom", path: ["customerName"], message: "Enter the customer's name for a pay-later bill." });
  if (!v.customerPhone) ctx.addIssue({ code: "custom", path: ["customerPhone"], message: "Enter the customer's phone for a pay-later bill." });
}

export const billCreateSchema = billBase
  .extend({
    /** Set when an open bill is being completed; it is removed together with making the bill. */
    openBillId: z.string().min(1).optional(),
    /** New bills only: one key per bill screen, so a retry after a lost connection doesn't make it twice. */
    requestKey: z.string().trim().min(8).max(64).optional(),
  })
  .superRefine(requireCustomerForPayLater);
export type BillCreateInput = z.input<typeof billCreateSchema>;
export type BillCreateData = z.output<typeof billCreateSchema>;

// ---- Open bills (customer still in the shop) ----

/** Lines are kept as typed: a price may still be blank until the bill is completed. */
const openBillItemSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("PRODUCT"),
    productId: z.string().min(1),
    name: trimmed(120),
    quantity: positiveQuantityInput,
    unitPrice: trimmed(20),
  }),
  z.object({
    kind: z.literal("SERVICE"),
    serviceId: z.string().min(1).optional().nullable(),
    name: trimmed(120).min(1, "Service name is required."),
    quantity: positiveQuantityInput,
    unitPrice: trimmed(20),
  }),
]);

export const openBillSchema = z.object({
  /** Given when adding to a bill that is already open. */
  id: z.string().min(1).optional(),
  wholesale: z.boolean().default(false),
  employeeIds: employeeIdsInput.refine((ids) => ids.length > 0, "Choose the employee handling this customer."),
  customerName: optionalText(120),
  customerPhone: optionalPhone,
  discount: optionalText(20),
  notes: optionalText(500),
  items: z.array(openBillItemSchema).min(1, "Add at least one product or service."),
});
export type OpenBillInput = z.input<typeof openBillSchema>;
export type OpenBillData = z.output<typeof openBillSchema>;

export const billCancelSchema = z.object({
  billId: z.string().min(1),
  reason: trimmed(300).min(3, "Give a short reason for cancelling."),
});

export const serviceSchema = z.object({
  name: trimmed(120).min(1, "Service name is required."),
  price: requiredMoney,
});
export type ServiceInput = z.input<typeof serviceSchema>;

// ---- Product orders ----

export const orderItemSchema = z.object({
  productId: z.string().min(1),
  quantity: positiveQuantityInput,
  unitCost: moneyInput,
  /** The amount paid for the whole line; when given it wins and the cost per unit follows from it. */
  lineTotal: moneyInput,
});

export const orderCreateSchema = z.object({
  items: z.array(orderItemSchema).min(1, "Add at least one product to the order.").max(200, "An order can have at most 200 products."),
  notes: optionalText(500),
  /** GST amounts from the supplier's bill; blank when the bill has no GST. */
  cgst: moneyInput,
  sgst: moneyInput,
  /** Delivery charge on the supplier's bill; paid with the order, never refunded. */
  deliveryCharge: moneyInput,
  /** How the order was paid for; the money leaves cash/bank when it is placed. */
  paymentMethod: z.enum(PAYMENT_METHODS).default("CASH"),
  /** New orders only: one key per order screen, so a retry after a lost connection doesn't place it twice. */
  requestKey: z.string().trim().min(8).max(64).optional(),
});
export type OrderCreateInput = z.input<typeof orderCreateSchema>;
export type OrderCreateData = z.output<typeof orderCreateSchema>;

/** Owner: fixing the money on an order that already had deliveries. Quantities and stock stay as they are. */
export const orderCostsSchema = z.object({
  items: z.array(z.object({ itemId: z.string().min(1), unitCost: moneyInput, lineTotal: moneyInput })).max(200),
  notes: optionalText(500),
  cgst: moneyInput,
  sgst: moneyInput,
  deliveryCharge: moneyInput,
});
export type OrderCostsInput = z.input<typeof orderCostsSchema>;
export type OrderCostsData = z.output<typeof orderCostsSchema>;

export const orderReceiveSchema = z.object({
  orderId: z.string().min(1),
  /** "ALL" receives everything still pending; otherwise the quantity that arrived per line (0 = not arrived). */
  lines: z.union([
    z.literal("ALL"),
    z.array(z.object({ itemId: z.string().min(1), quantity: quantityInput })).min(1),
  ]),
  /** How the shop paid for what arrived; its cost is taken from that account's balance. */
  /** Only for orders placed before paying at order time; ignored on a prepaid order. */
  paymentMethod: z.enum(PAYMENT_METHODS).default("CASH"),
  /** Owner only: GST from the bill that came with the delivery. Ignored once GST has been charged. */
  gst: z.object({ cgst: moneyInput, sgst: moneyInput }).optional(),
});
export type OrderReceiveInput = z.input<typeof orderReceiveSchema>;
export type OrderReceiveData = z.output<typeof orderReceiveSchema>;

export const orderCloseSchema = z.object({
  orderId: z.string().min(1),
  reason: trimmed(300).min(3, "Give a short reason for closing."),
});

// ---- Employees (owner-only) ----

/** "2026-09-18" -> midnight that day in the salon's zone | null. Blank allowed. */
const optionalDateInput = z
  .string()
  .trim()
  .optional()
  .transform((v, ctx) => {
    if (!v) return null;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) {
      ctx.addIssue({ code: "custom", message: "Enter a date as YYYY-MM-DD." });
      return z.NEVER;
    }
    const [y, mo, day] = v.split("-").map(Number);
    const d = zonedDate(y, mo, day);
    if (Number.isNaN(d.getTime())) {
      ctx.addIssue({ code: "custom", message: "Enter a valid date." });
      return z.NEVER;
    }
    return d;
  });

const requiredDateInput = z
  .string()
  .trim()
  .min(1, "Enter a date.")
  .transform((v, ctx) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) {
      ctx.addIssue({ code: "custom", message: "Enter a date as YYYY-MM-DD." });
      return z.NEVER;
    }
    const [y, mo, day] = v.split("-").map(Number);
    const d = zonedDate(y, mo, day);
    if (Number.isNaN(d.getTime())) {
      ctx.addIssue({ code: "custom", message: "Enter a valid date." });
      return z.NEVER;
    }
    return d;
  });

const phoneInput = z
  .string()
  .trim()
  .optional()
  .transform((v, ctx) => {
    if (!v) return null;
    const digits = v.replace(/[\s\-()+]/g, "");
    if (!/^\d{10,15}$/.test(digits)) {
      ctx.addIssue({ code: "custom", message: "Enter a phone number with 10 to 15 digits." });
      return z.NEVER;
    }
    return digits;
  });

const aadhaarInput = z
  .string()
  .trim()
  .optional()
  .transform((v, ctx) => {
    if (!v) return null;
    const digits = v.replace(/\s/g, "");
    if (!/^\d{12}$/.test(digits)) {
      ctx.addIssue({ code: "custom", message: "Aadhaar number must be 12 digits." });
      return z.NEVER;
    }
    return digits;
  });

export const employeeSchema = z.object({
  name: trimmed(120).min(1, "Name is required."),
  phone: phoneInput,
  email: z
    .string()
    .trim()
    .optional()
    .transform((v, ctx) => {
      if (!v) return null;
      const lower = v.toLowerCase();
      if (!z.string().email().safeParse(lower).success) {
        ctx.addIssue({ code: "custom", message: "Enter a valid email address." });
        return z.NEVER;
      }
      return lower;
    }),
  address: optionalText(500),
  designation: optionalText(80),
  joinedAt: optionalDateInput,
  leftAt: optionalDateInput,
  aadhaarNumber: aadhaarInput,
  monthlySalary: moneyInput,
  notes: optionalText(1000),
});
export type EmployeeInput = z.input<typeof employeeSchema>;

export const salaryPaymentSchema = z.object({
  employeeId: z.string().min(1),
  amount: requiredMoney.transform((v, ctx) => {
    if (Number(v) <= 0) {
      ctx.addIssue({ code: "custom", message: "Amount must be more than 0." });
      return z.NEVER;
    }
    return v;
  }),
  paidOn: requiredDateInput,
  periodMonth: z
    .string()
    .trim()
    .optional()
    .transform((v, ctx) => {
      if (!v) return null;
      if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(v)) {
        ctx.addIssue({ code: "custom", message: "Enter the month as YYYY-MM." });
        return z.NEVER;
      }
      return v;
    }),
  paymentMethod: z.enum(PAYMENT_METHODS).default("CASH"),
  note: optionalText(300),
  /** Advances taken that month and subtracted from this payment. */
  advanceDeducted: moneyInput,
  /** Pay cut for absent days / unpaid leave that month, subtracted from this payment. */
  absenceDeducted: moneyInput,
  /** Extra pay for weeks worked without a Holiday that the owner chose to pay. */
  holidayExtraPaid: moneyInput,
});
export type SalaryPaymentInput = z.input<typeof salaryPaymentSchema>;

export const EMPLOYEE_DOC_KINDS = ["AADHAAR_FRONT", "AADHAAR_BACK", "OTHER"] as const;
export const employeeDocumentKindSchema = z.enum(EMPLOYEE_DOC_KINDS).default("OTHER");

/** Required money that must be more than zero. */
const positiveMoney = requiredMoney.transform((v, ctx) => {
  if (Number(v) <= 0) {
    ctx.addIssue({ code: "custom", message: "Amount must be more than 0." });
    return z.NEVER;
  }
  return v;
});

// ---- Employee advances ----

export const advanceSchema = z.object({
  employeeId: z.string().min(1),
  amount: positiveMoney,
  /** Owner only; the manager's entries are always dated today. */
  takenOn: optionalDateInput,
  paymentMethod: z.enum(PAYMENT_METHODS).default("CASH"),
  note: optionalText(300),
});
export type AdvanceInput = z.input<typeof advanceSchema>;
export type AdvanceData = z.output<typeof advanceSchema>;

// ---- Shop expenses ----

export const expenseSchema = z.object({
  amount: positiveMoney,
  description: trimmed(200).min(1, "Write what the money was spent on."),
  /** Owner only; the manager's entries are always dated today. */
  spentOn: optionalDateInput,
  paymentMethod: z.enum(PAYMENT_METHODS).default("CASH"),
  /** Spent on Facebook/Instagram/Google ads (the Marketing report sets it against ad customers). */
  forAds: z.boolean().default(false),
});
export type ExpenseInput = z.input<typeof expenseSchema>;
export type ExpenseData = z.output<typeof expenseSchema>;

// ---- Money in hand ----

const balanceAmount = moneyInput.transform((v, ctx) => {
  if (v === null) {
    ctx.addIssue({ code: "custom", message: "Enter the amount (0 if there is none)." });
    return z.NEVER;
  }
  return v;
});

/** What the owner counted in the drawer and the bank right now. */
export const balancesSchema = z.object({ cash: balanceAmount, bank: balanceAmount });
export type BalancesInput = z.input<typeof balancesSchema>;
export type BalancesData = z.output<typeof balancesSchema>;

/** Cash the owner is carrying from the drawer to the bank. */
export const cashDepositSchema = z.object({ amount: positiveMoney });
export type CashDepositInput = z.input<typeof cashDepositSchema>;
export type CashDepositData = z.output<typeof cashDepositSchema>;

/** Money one of the owners took from the shop for themselves. */
export const ownerWithdrawalSchema = z.object({
  ownerName: trimmed(60).min(1, "Pick who took the money."),
  amount: positiveMoney,
  takenOn: optionalDateInput,
  paymentMethod: z.enum(PAYMENT_METHODS).default("CASH"),
  note: optionalText(200),
});
export type OwnerWithdrawalInput = z.input<typeof ownerWithdrawalSchema>;
export type OwnerWithdrawalData = z.output<typeof ownerWithdrawalSchema>;

/** The shop's owners, typed once in Settings. Blank boxes are dropped. */
export const ownerNamesSchema = z.object({
  names: z
    .array(trimmed(60))
    .max(2)
    .transform((names) => names.filter(Boolean))
    .refine((names) => new Set(names.map((n) => n.toLowerCase())).size === names.length, "The two names must be different."),
});
export type OwnerNamesInput = z.input<typeof ownerNamesSchema>;

// ---- Bill editing (owner) ----

export const billUpdateSchema = billBase
  .extend({
  billId: z.string().min(1),
  /** "2026-09-27T18:30" typed in the salon's local time. */
  billedAt: z
    .string()
    .trim()
    .transform((v, ctx) => {
      const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(v);
      const d = m ? zonedDate(Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5])) : null;
      if (!d || Number.isNaN(d.getTime())) {
        ctx.addIssue({ code: "custom", message: "Enter the bill date and time." });
        return z.NEVER;
      }
      return d;
    }),
  })
  .superRefine(requireCustomerForPayLater);
export type BillUpdateInput = z.input<typeof billUpdateSchema>;
export type BillUpdateData = z.output<typeof billUpdateSchema>;

// ---- Collecting a bill's balance ----

export const billPaymentSchema = z.object({
  billId: z.string().min(1),
  amount: positiveMoney,
  method: z.enum(PAYMENT_METHODS).default("CASH"),
});
export type BillPaymentInput = z.input<typeof billPaymentSchema>;
export type BillPaymentData = z.output<typeof billPaymentSchema>;

// ---- Calls (new-customer enquiries) ----

const isPhoneDigits = (digits: string) => /^\d{10,15}$/.test(digits);

/**
 * Pulls phone numbers out of pasted text: one per line, or separated by commas.
 * Within a line, space-separated chunks are joined until they make a number, so
 * "+91 98765 43210" stays one number and "9876543210 9876543211" becomes two.
 */
export function splitPhoneNumbers(text: string): { numbers: string[]; invalid: string[] } {
  const numbers: string[] = [];
  const invalid: string[] = [];
  for (const piece of text.split(/[\n,;]+/)) {
    let current: string[] = [];
    let digits = "";
    for (const token of piece.trim().split(/\s+/)) {
      const d = token.replace(/\D/g, "");
      if (!d) continue; // words such as "Name:" around a pasted number
      current.push(token);
      digits += d;
      if (digits.length >= 10) {
        (isPhoneDigits(digits) ? numbers : invalid).push(current.join(" "));
        current = [];
        digits = "";
      }
    }
    if (current.length) invalid.push(current.join(" "));
  }
  return { numbers, invalid };
}

export const addNumbersSchema = z
  .object({
    numbers: z.string().max(5000, "That is too much text at once."),
    /** Where these numbers came from; recorded for numbers the shop has never seen. */
    source: z.enum(LEAD_SOURCE_VALUES).default("OTHER"),
  })
  .transform((v, ctx) => {
    const out = splitPhoneNumbers(v.numbers);
    if (!out.numbers.length && !out.invalid.length) {
      ctx.addIssue({ code: "custom", path: ["numbers"], message: "Enter at least one mobile number." });
      return z.NEVER;
    }
    return { ...out, source: v.source };
  });
export type AddNumbersInput = z.input<typeof addNumbersSchema>;
export type AddNumbersData = z.output<typeof addNumbersSchema>;

const singlePhone = z
  .string()
  .trim()
  .min(1, "Enter the mobile number.")
  .max(25)
  .refine((v) => /^[0-9+\-\s()]+$/.test(v) && isPhoneDigits(v.replace(/\D/g, "")), "Enter a phone number with 10 to 15 digits.");

export const enquiryEditSchema = z.object({
  name: optionalText(120),
  phone: singlePhone,
  interest: optionalText(200),
});
export type EnquiryEditInput = z.input<typeof enquiryEditSchema>;
export type EnquiryEditData = z.output<typeof enquiryEditSchema>;

export const CALL_RESULTS = ["COMING", "CALL_BACK", "WILL_CALL", "NO_ANSWER", "NOT_INTERESTED"] as const;

export const callLogSchema = z
  .object({
    enquiryId: z.string().min(1),
    result: z.enum(CALL_RESULTS, { message: "Pick what the customer said." }),
    /** The day they will come (COMING) or when to call again (CALL_BACK). */
    date: optionalDateInput,
    /** COMING: they gave no day. */
    noDate: z.boolean().default(false),
    note: optionalText(300),
    name: optionalText(120),
    interest: optionalText(200),
  })
  .superRefine((v, ctx) => {
    if (v.result === "COMING" && !v.date && !v.noDate) ctx.addIssue({ code: "custom", path: ["date"], message: "Pick the day they will come." });
    if (v.result === "CALL_BACK" && !v.date) ctx.addIssue({ code: "custom", path: ["date"], message: "Pick when to call again." });
  });
export type CallLogInput = z.input<typeof callLogSchema>;
export type CallLogData = z.output<typeof callLogSchema>;

// ---- Customers ----

const tagsInput = z
  .array(z.string())
  .max(20, "Use at most 20 tags.")
  .default([])
  .transform((tags) => [...new Set(tags.map((t) => t.trim().replace(/\s+/g, " ").slice(0, 30)).filter(Boolean))]);

export const customerEditSchema = z.object({
  name: optionalText(120),
  tags: tagsInput,
  notes: optionalText(1000),
  birthday: optionalDateInput,
  /** Gets the wig serviced somewhere else: no servicing reminders (replacement still comes). */
  servicesElsewhere: z.boolean().default(false),
});
export type CustomerEditInput = z.input<typeof customerEditSchema>;
export type CustomerEditData = z.output<typeof customerEditSchema>;

/** WhatsApp texts in Settings; an empty box goes back to the built-in wording. */
const messageText = optionalText(1000);
export const messageTemplatesSchema = z.object({
  service: messageText,
  replace: messageText,
  replaceAgain: messageText,
  payment: messageText,
  missYou: messageText,
});
export type MessageTemplatesInput = z.input<typeof messageTemplatesSchema>;

/** The text sent with a bill on WhatsApp; empty goes back to the built-in text. It must keep {link}. */
export const billMessageSchema = z.object({
  text: optionalText(2000).refine((v) => v === null || v.includes("{link}"), { message: "Keep {link} in the text, so the customer gets their bill." }),
});
export type MessageTemplatesData = z.output<typeof messageTemplatesSchema>;

// ---- Attendance ----

export const ATTENDANCE_STATUSES = ["PRESENT", "HOLIDAY", "ABSENT", "HALF_DAY"] as const;

export const attendanceMarkSchema = z.object({
  employeeId: z.string().min(1),
  date: requiredDateInput,
  status: z.enum(ATTENDANCE_STATUSES),
});
export type AttendanceMarkInput = z.input<typeof attendanceMarkSchema>;
export type AttendanceMarkData = z.output<typeof attendanceMarkSchema>;
