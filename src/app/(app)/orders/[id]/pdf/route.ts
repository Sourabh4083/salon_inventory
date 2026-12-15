import { NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/auth/session";
import { can } from "@/lib/permissions";
import { getSettings } from "@/lib/services/settings";
import { getOrder, orderForViewer } from "@/lib/services/orders";
import { renderOrderPdf } from "@/lib/order-pdf";

/**
 * "Download order bill (PDF)" on an order. The owner gets the full bill; anyone else who can
 * see orders (the manager) gets a copy with no prices, the same way the order page hides them.
 */
export async function GET(_request: Request, context: { params: Promise<{ id: string }> }) {
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: "Sign in required." }, { status: 401 });
  if (!can(user.role, "order.view")) return NextResponse.json({ error: "Not allowed." }, { status: 403 });

  const { id } = await context.params;
  const [settings, found] = await Promise.all([getSettings(), getOrder(id)]);
  if (!found) return NextResponse.json({ error: "Order not found." }, { status: 404 });

  const withPrices = user.role === "OWNER";
  const pdf = await renderOrderPdf(orderForViewer(found, user.role), settings.businessName, settings.currencySymbol, withPrices);
  return new NextResponse(new Uint8Array(pdf), {
    headers: {
      "Content-Type": "application/pdf",
      "Content-Disposition": `attachment; filename="${found.orderNumber}.pdf"`,
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
