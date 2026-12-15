/**
 * Removes the demo data made by scripts/demo-data.ts: everything done by the "Demo Owner" user,
 * the Demo products/services/employees, and customers with 90000xxxxx numbers. Real data is not touched.
 * Run: npx tsx scripts/demo-remove.ts
 */
import "dotenv/config";
import { prisma } from "@/lib/db";

const DEMO_EMAIL = "demo-owner@salon.local";
const DEMO_OWNERS = ["Demo Owner A", "Demo Owner B"];
const DEMO_PHONES = "^90000[0-9]{5}$";

async function main() {
  const user = await prisma.user.findUnique({ where: { email: DEMO_EMAIL } });
  if (!user) {
    console.log("No demo data found.");
    return;
  }
  const uid = user.id;
  console.log(`Database: ${(process.env.DATABASE_URL ?? "").replace(/\/\/[^@]*@/, "//***@")}`);

  await prisma.$transaction(
    async (tx) => {
      const run = async (label: string, q: Promise<number>) => console.log(`${label}: ${await q}`);
      const bills = `SELECT id FROM "Bill" WHERE "createdById" = $1`;
      const products = `SELECT id FROM "Product" WHERE "createdById" = $1 AND name LIKE 'Demo %'`;
      const orders = `SELECT id FROM "PurchaseOrder" WHERE "createdById" = $1`;
      const employees = `SELECT id FROM "Employee" WHERE "createdById" = $1 AND name LIKE 'Demo %'`;
      const enquiries = `SELECT id FROM "Enquiry" WHERE "phoneKey" ~ '${DEMO_PHONES}' OR "createdById" = $1 OR "sourceBillId" IN (${bills}) OR "visitedBillId" IN (${bills})`;

      await run("calls logged", tx.$executeRawUnsafe(`DELETE FROM "EnquiryCall" WHERE "enquiryId" IN (${enquiries})`, uid));
      await run("calls/reminders", tx.$executeRawUnsafe(`DELETE FROM "Enquiry" WHERE id IN (${enquiries})`, uid));
      await run("open bills", tx.$executeRawUnsafe(`DELETE FROM "OpenBill" WHERE "createdById" = $1`, uid));
      await run(
        "stock movements",
        tx.$executeRawUnsafe(`DELETE FROM "StockMovement" WHERE "billId" IN (${bills}) OR "productId" IN (${products}) OR "purchaseOrderId" IN (${orders}) OR "performedById" = $1`, uid),
      );
      await run("bill payments", tx.$executeRawUnsafe(`DELETE FROM "BillPayment" WHERE "billId" IN (${bills})`, uid));
      await run("bill lines", tx.$executeRawUnsafe(`DELETE FROM "BillItem" WHERE "billId" IN (${bills})`, uid));
      await run("bills", tx.$executeRawUnsafe(`DELETE FROM "Bill" WHERE "createdById" = $1`, uid));
      await run("order lines", tx.$executeRawUnsafe(`DELETE FROM "PurchaseOrderItem" WHERE "purchaseOrderId" IN (${orders})`, uid));
      await run("orders", tx.$executeRawUnsafe(`DELETE FROM "PurchaseOrder" WHERE "createdById" = $1`, uid));
      await run("products", tx.$executeRawUnsafe(`DELETE FROM "Product" WHERE id IN (${products})`, uid));
      await run("services", tx.$executeRawUnsafe(`DELETE FROM "Service" WHERE name LIKE 'Demo – %' AND NOT EXISTS (SELECT 1 FROM "BillItem" bi WHERE bi."serviceId" = "Service".id)`));
      await run("attendance", tx.$executeRawUnsafe(`DELETE FROM "Attendance" WHERE "employeeId" IN (${employees})`, uid));
      await run("salary payments", tx.$executeRawUnsafe(`DELETE FROM "SalaryPayment" WHERE "employeeId" IN (${employees})`, uid));
      await run("advances", tx.$executeRawUnsafe(`DELETE FROM "EmployeeAdvance" WHERE "employeeId" IN (${employees})`, uid));
      await run("employee documents", tx.$executeRawUnsafe(`DELETE FROM "EmployeeDocument" WHERE "employeeId" IN (${employees})`, uid));
      await run("employees", tx.$executeRawUnsafe(`DELETE FROM "Employee" WHERE id IN (${employees})`, uid));
      await run("expenses", tx.$executeRawUnsafe(`DELETE FROM "Expense" WHERE "createdById" = $1`, uid));
      await run("cash to bank", tx.$executeRawUnsafe(`DELETE FROM "CashDeposit" WHERE "createdById" = $1`, uid));
      await run("owner withdrawals", tx.$executeRawUnsafe(`DELETE FROM "OwnerWithdrawal" WHERE "createdById" = $1`, uid));
      await run("customers (with chats)", tx.$executeRawUnsafe(`DELETE FROM "Customer" WHERE "phoneKey" ~ '${DEMO_PHONES}'`));
      await run("ads", tx.$executeRawUnsafe(`DELETE FROM "MetaAd" WHERE "adId" LIKE 'DEMO\\_%'`));
      await run("activity log", tx.$executeRawUnsafe(`DELETE FROM "AuditLog" WHERE "actorId" = $1`, uid));

      // Settings the demo filled in only because they were empty.
      const s = await tx.businessSettings.findUnique({ where: { id: "default" } });
      if (s) {
        const data: Record<string, unknown> = {};
        if (s.ownerNames.length && s.ownerNames.every((n) => DEMO_OWNERS.includes(n))) data.ownerNames = [];
        if (s.quickReplies.some((r) => r.startsWith("Hello! Thank you for contacting us."))) data.quickReplies = [];
        if (s.openingAt && s.openingCash?.toString() === "25000" && s.openingBank?.toString() === "200000") Object.assign(data, { openingCash: null, openingBank: null, openingAt: null });
        if (Object.keys(data).length) {
          await tx.businessSettings.update({ where: { id: "default" }, data });
          console.log(`settings reset: ${Object.keys(data).join(", ")}`);
        }
      }
      await tx.user.delete({ where: { id: uid } });
      console.log("demo user removed");
    },
    { timeout: 120_000, maxWait: 20_000 },
  );
  console.log("\nDemo data removed.");
}

main()
  .catch((err) => {
    console.error("\nFAILED (nothing was removed):", err);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
