import { prisma, type Db } from "@/lib/db";
import type { Prisma } from "@/generated/prisma/client";

export type AuditAction =
  | "PRODUCT_CREATED"
  | "PRODUCT_UPDATED"
  | "PRODUCT_ARCHIVED"
  | "PRODUCT_RESTORED"
  | "PRODUCT_DELETED"
  | "USER_CREATED"
  | "USER_UPDATED"
  | "USER_DISABLED"
  | "USER_ENABLED"
  | "USER_PASSWORD_RESET"
  | "SETTINGS_UPDATED"
  | "BALANCES_SET"
  | "CASH_TO_BANK"
  | "CASH_TO_BANK_DELETED"
  | "OWNER_WITHDRAWAL"
  | "OWNER_WITHDRAWAL_DELETED"
  | "CATEGORY_CREATED"
  | "BILL_CREATED"
  | "ENQUIRIES_ADDED"
  | "ENQUIRY_UPDATED"
  | "ENQUIRY_CALL_LOGGED"
  | "ENQUIRY_VISITED"
  | "ENQUIRY_WHATSAPP_SENT"
  | "CUSTOMER_UPDATED"
  | "CUSTOMER_DELETED"
  | "CUSTOMER_MESSAGE_SENT"
  | "WHATSAPP_MESSAGE_RECEIVED"
  | "WHATSAPP_SUMMARY_SENT"
  | "WHATSAPP_TEMPLATE_CREATED"
  | "WHATSAPP_TEMPLATE_DELETED"
  | "BROADCAST_STARTED"
  | "BROADCAST_STOPPED"
  | "OFFERS_CHANGED"
  | "WHATSAPP_CONNECTED"
  | "WHATSAPP_DISCONNECTED"
  | "MESSAGES_UPDATED"
  | "SERVICE_REMINDERS_STARTED"
  | "SERVICE_REMINDERS_CHANGED"
  | "SERVICE_REMINDERS_REMOVED"
  | "CATEGORY_UPDATED"
  | "ATTENDANCE_MARKED"
  | "LEAVE_DECIDED"
  | "HOLIDAY_WEEK_DECIDED"
  | "SHOP_CLOSED_ADDED"
  | "SHOP_CLOSED_REMOVED"
  | "BILL_CANCELLED"
  | "BILL_EDITED"
  | "BILL_PAYMENT_RECEIVED"
  | "BILL_PAYMENT_DELETED"
  | "BILL_SHARED"
  | "BILL_SHARE_LINK_TURNED_OFF"
  | "OPEN_BILL_DISCARDED"
  | "SERVICE_CREATED"
  | "SERVICE_UPDATED"
  | "EMPLOYEE_CREATED"
  | "EMPLOYEE_UPDATED"
  | "EMPLOYEE_DEACTIVATED"
  | "EMPLOYEE_REACTIVATED"
  | "EMPLOYEE_DOCUMENT_UPLOADED"
  | "EMPLOYEE_DOCUMENT_DELETED"
  | "SALARY_PAYMENT_RECORDED"
  | "SALARY_PAYMENT_DELETED"
  | "ADVANCE_RECORDED"
  | "ADVANCE_DELETED"
  | "EXPENSE_CREATED"
  | "EXPENSE_UPDATED"
  | "EXPENSE_DELETED"
  | "ORDER_CREATED"
  | "ORDER_UPDATED"
  | "ORDER_RECEIVED"
  | "ORDER_CLOSED"
  | "LOGIN";

type TxClient = Prisma.TransactionClient | Db;

export async function recordAudit(
  client: TxClient,
  input: {
    action: AuditAction;
    entityType: string;
    entityId?: string | null;
    summary: string;
    metadata?: Prisma.InputJsonValue;
    actorId?: string | null;
  },
) {
  return client.auditLog.create({
    data: {
      action: input.action,
      entityType: input.entityType,
      entityId: input.entityId ?? null,
      summary: input.summary,
      metadata: input.metadata,
      actorId: input.actorId ?? null,
    },
  });
}

export async function listAuditLogs(limit = 50) {
  return prisma.auditLog.findMany({
    orderBy: { createdAt: "desc" },
    take: limit,
    include: { actor: { select: { id: true, name: true, role: true } } },
  });
}
