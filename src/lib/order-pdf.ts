import { readFile } from "node:fs/promises";
import path from "node:path";
import { PDFDocument, rgb, type PDFFont, type PDFPage, type RGB } from "pdf-lib";
import fontkit from "@pdf-lib/fontkit";
import type { OrderDetailDTO } from "@/lib/services/orders";
import { SHOP_ADDRESS_LINES, SHOP_PHONE } from "@/lib/constants";
import { formatDate, formatDateTime } from "@/lib/format";
import { fromPaise, toPaise } from "@/lib/money";
import { ORDER_STATUS_LABEL } from "@/components/app/order-badges";
import { PAYMENT_LABEL } from "@/components/app/bill-badges";

// Noto Sans has the ₹ sign, which the PDF standard fonts lack (see bill-pdf.ts).
const FONT_DIR = path.join(process.cwd(), "src/assets/fonts");

// A4 in points.
const PAGE_W = 595.28;
const PAGE_H = 841.89;
const M = 40;
const INNER = PAGE_W - M * 2;
const FOOTER_H = 34;

const INK = rgb(0.11, 0.11, 0.13);
const MUTED = rgb(0.42, 0.42, 0.46);
const LINE = rgb(0.84, 0.84, 0.87);
const ZEBRA = rgb(0.965, 0.965, 0.975);
const PANEL = rgb(0.97, 0.96, 0.975);
const ACCENT = rgb(0.43, 0.13, 0.33);
const WHITE = rgb(1, 1, 1);
const GOOD = rgb(0.05, 0.45, 0.3);

// A bill always shows paise: ₹25.50, ₹1,000.00.
const INR = new Intl.NumberFormat("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const formatMoney = (value: string, symbol: string) => {
  const n = Number(value);
  return n < 0 ? `-${symbol}${INR.format(-n)}` : `${symbol}${INR.format(n)}`;
};
const WARN = rgb(0.7, 0.4, 0.02);

type Col = { title: string; width: number; align: "left" | "right" | "center"; cell: (i: OrderDetailDTO["items"][number], n: number) => string; tone?: (i: OrderDetailDTO["items"][number]) => RGB };

function wrap(text: string, font: PDFFont, size: number, maxWidth: number): string[] {
  const out: string[] = [];
  let line = "";
  for (const word of text.split(/\s+/).filter(Boolean)) {
    const next = line ? `${line} ${word}` : word;
    if (font.widthOfTextAtSize(next, size) <= maxWidth || !line) line = next;
    else {
      out.push(line);
      line = word;
    }
  }
  if (line) out.push(line);
  return out.length ? out : [""];
}

/**
 * The order as a proper purchase-order document (A4), for the shop's own records.
 * `withPrices` is false for the manager: the copy then has no money in it at all.
 */
export async function renderOrderPdf(order: OrderDetailDTO, businessName: string, currencySymbol: string, withPrices: boolean, now = new Date()): Promise<Uint8Array> {
  const sym = currencySymbol;
  const money = (v: string | null) => (v ? formatMoney(v, sym) : "—");
  const doc = await PDFDocument.create();
  doc.registerFontkit(fontkit);
  const [regularBytes, boldBytes] = await Promise.all([
    readFile(path.join(FONT_DIR, "NotoSans-Regular.ttf")),
    readFile(path.join(FONT_DIR, "NotoSans-Bold.ttf")),
  ]);
  const regular = await doc.embedFont(regularBytes, { subset: true });
  const bold = await doc.embedFont(boldBytes, { subset: true });
  doc.setTitle(`${businessName} – ${order.orderNumber}`);
  doc.setAuthor(businessName);
  doc.setSubject(`Purchase order ${order.orderNumber}`);

  const closed = order.status === "CLOSED";
  const pendingTitle = closed ? "Not received" : "Pending";
  const cols: Col[] = withPrices
    ? [
        { title: "#", width: 24, align: "center", cell: (_i, n) => String(n) },
        { title: "Product", width: 0, align: "left", cell: (i) => i.name },
        { title: "Qty", width: 40, align: "right", cell: (i) => String(i.quantityOrdered) },
        { title: "Unit cost", width: 72, align: "right", cell: (i) => money(i.unitCost) },
        { title: "Amount", width: 82, align: "right", cell: (i) => money(i.lineTotal) },
        { title: "Received", width: 54, align: "right", cell: (i) => String(i.quantityReceived), tone: (i) => (i.quantityReceived > 0 ? GOOD : INK) },
        { title: pendingTitle, width: 66, align: "right", cell: (i) => String(i.pending), tone: (i) => (i.pending > 0 ? (closed ? MUTED : WARN) : INK) },
      ]
    : [
        { title: "#", width: 24, align: "center", cell: (_i, n) => String(n) },
        { title: "Product", width: 0, align: "left", cell: (i) => i.name },
        { title: "Ordered", width: 70, align: "right", cell: (i) => String(i.quantityOrdered) },
        { title: "Received", width: 70, align: "right", cell: (i) => String(i.quantityReceived), tone: (i) => (i.quantityReceived > 0 ? GOOD : INK) },
        { title: pendingTitle, width: 80, align: "right", cell: (i) => String(i.pending), tone: (i) => (i.pending > 0 ? (closed ? MUTED : WARN) : INK) },
      ];
  cols[1].width = INNER - cols.reduce((n, c) => n + c.width, 0);

  const pages: PDFPage[] = [];
  let page!: PDFPage;
  let y = 0;
  const text = (s: string, x: number, yy: number, size: number, font = regular, color: RGB = INK) => page.drawText(s, { x, y: yy, size, font, color });
  const right = (s: string, xRight: number, yy: number, size: number, font = regular, color: RGB = INK) => text(s, xRight - font.widthOfTextAtSize(s, size), yy, size, font, color);
  const newPage = () => {
    page = doc.addPage([PAGE_W, PAGE_H]);
    pages.push(page);
    y = PAGE_H - M;
  };

  /* ---------- Header ---------- */
  newPage();
  page.drawRectangle({ x: 0, y: PAGE_H - 6, width: PAGE_W, height: 6, color: ACCENT });
  const leftW = INNER * 0.55;
  let ly = y - 4;
  for (const t of wrap(businessName, bold, 18, leftW)) {
    text(t, M, ly - 18, 18, bold);
    ly -= 23;
  }
  for (const a of SHOP_ADDRESS_LINES) {
    text(a, M, ly - 9, 9, regular, MUTED);
    ly -= 13;
  }
  text(`Phone: ${SHOP_PHONE}`, M, ly - 9, 9, regular, MUTED);
  ly -= 13;

  const rx = PAGE_W - M;
  let ry = y - 4;
  right("PURCHASE ORDER", rx, ry - 17, 17, bold, ACCENT);
  ry -= 26;
  const meta: [string, string][] = [
    ["Order no.", order.orderNumber],
    ["Order date", formatDateTime(order.createdAt)],
    ["Status", order.status === "ACTIVE" && order.totalReceived > 0 ? "Partly received" : ORDER_STATUS_LABEL[order.status]],
  ];
  for (const [k, v] of meta) {
    right(v, rx, ry - 10, 10, bold);
    right(`${k}  `, rx - bold.widthOfTextAtSize(v, 10), ry - 10, 9, regular, MUTED);
    ry -= 15;
  }
  y = Math.min(ly, ry) - 12;
  page.drawLine({ start: { x: M, y }, end: { x: PAGE_W - M, y }, thickness: 1, color: ACCENT });
  y -= 14;

  /* ---------- Details panel ---------- */
  const details: [string, string][] = [];
  if (withPrices && order.paymentMethod) details.push(["Paid by", PAYMENT_LABEL[order.paymentMethod]]);
  if (withPrices) details.push(["Paid on", order.paidAt ? formatDate(order.paidAt) : "On delivery"]);
  details.push(["Placed by", order.createdByName]);
  details.push(["Products", `${order.items.length} (${order.totalOrdered} units)`]);
  details.push(["Received", `${order.totalReceived} of ${order.totalOrdered} units`]);
  if (closed && order.closedAt) details.push(["Closed", `${formatDate(order.closedAt)}${order.closedByName ? ` by ${order.closedByName}` : ""}`]);
  const noteLines = order.notes ? wrap(order.notes, regular, 9.5, INNER - 24 - 90) : [];
  const reasonLines = closed && order.closeReason ? wrap(order.closeReason, regular, 9.5, INNER - 24 - 90) : [];
  const half = Math.ceil(details.length / 2);
  const panelH = 14 + half * 16 + (noteLines.length ? 6 + noteLines.length * 13 : 0) + (reasonLines.length ? 6 + reasonLines.length * 13 : 0) + 6;
  page.drawRectangle({ x: M, y: y - panelH, width: INNER, height: panelH, color: PANEL, borderColor: LINE, borderWidth: 0.6 });
  let py = y - 12;
  details.forEach(([k, v], idx) => {
    const col = idx < half ? 0 : 1;
    const row = idx < half ? idx : idx - half;
    const x = M + 12 + col * (INNER / 2);
    text(k, x, py - row * 16 - 9, 8.5, regular, MUTED);
    text(v, x + 70, py - row * 16 - 9, 9.5, bold);
  });
  py -= half * 16 + 4;
  const block = (label: string, lines: string[]) => {
    if (!lines.length) return;
    py -= 6;
    text(label, M + 12, py - 9, 8.5, regular, MUTED);
    lines.forEach((l, i) => text(l, M + 12 + 90, py - 9 - i * 13, 9.5));
    py -= lines.length * 13;
  };
  block("Note / supplier", noteLines);
  block("Why closed", reasonLines);
  y -= panelH + 18;

  /* ---------- Items table ---------- */
  const PAD = 6;
  const HEAD_H = 22;
  const drawHead = () => {
    page.drawRectangle({ x: M, y: y - HEAD_H, width: INNER, height: HEAD_H, color: ACCENT });
    let x = M;
    for (const c of cols) {
      const ty = y - HEAD_H + 7.5;
      if (c.align === "right") right(c.title, x + c.width - PAD, ty, 8.5, bold, WHITE);
      else if (c.align === "center") text(c.title, x + (c.width - bold.widthOfTextAtSize(c.title, 8.5)) / 2, ty, 8.5, bold, WHITE);
      else text(c.title, x + PAD, ty, 8.5, bold, WHITE);
      x += c.width;
    }
    y -= HEAD_H;
  };
  drawHead();
  order.items.forEach((item, idx) => {
    const nameLines = wrap(item.name, regular, 9.5, cols[1].width - PAD * 2);
    const rowH = Math.max(20, 8 + nameLines.length * 12.5);
    if (y - rowH < M + FOOTER_H) {
      newPage();
      drawHead();
    }
    if (idx % 2 === 1) page.drawRectangle({ x: M, y: y - rowH, width: INNER, height: rowH, color: ZEBRA });
    let x = M;
    for (const c of cols) {
      const color = c.tone ? c.tone(item) : INK;
      if (c === cols[1]) {
        nameLines.forEach((l, i) => text(l, x + PAD, y - 13.5 - i * 12.5, 9.5, regular, item.productId ? INK : MUTED));
      } else {
        const v = c.cell(item, idx + 1);
        const ty = y - 13.5;
        if (c.align === "right") right(v, x + c.width - PAD, ty, 9.5, regular, color);
        else text(v, x + (c.width - regular.widthOfTextAtSize(v, 9.5)) / 2, ty, 9.5, regular, MUTED);
      }
      x += c.width;
    }
    y -= rowH;
    page.drawLine({ start: { x: M, y }, end: { x: PAGE_W - M, y }, thickness: 0.4, color: LINE });
  });

  /* ---------- Totals ---------- */
  const rows: { label: string; value: string; strong?: boolean; color?: RGB }[] = [];
  if (withPrices) {
    const products = order.items.reduce((n, i) => n + toPaise(i.lineTotal), 0);
    rows.push({ label: "Products subtotal", value: formatMoney(fromPaise(products), sym) });
    if (order.cgst) rows.push({ label: "CGST", value: formatMoney(order.cgst, sym) });
    if (order.sgst) rows.push({ label: "SGST", value: formatMoney(order.sgst, sym) });
    if (order.deliveryCharge) rows.push({ label: "Delivery charge", value: formatMoney(order.deliveryCharge, sym) });
    rows.push({ label: "Grand total", value: money(order.totalCost), strong: true });
    if (closed && order.refund && order.paymentMethod) {
      rows.push({ label: `Refund for items not received (back to ${order.paymentMethod === "CASH" ? "Cash" : "Bank"})`, value: `− ${formatMoney(order.refund, sym)}`, color: GOOD });
      rows.push({ label: "Net paid", value: formatMoney(fromPaise(toPaise(order.totalCost) - toPaise(order.refund)), sym), strong: true });
    }
  } else {
    rows.push({ label: "Units ordered", value: String(order.totalOrdered) });
    rows.push({ label: "Units received", value: String(order.totalReceived) });
    rows.push({ label: closed ? "Units not received" : "Units pending", value: String(order.totalPending), strong: true });
  }
  const boxW = 260;
  const needed = 14 + rows.reduce((n, r) => n + (r.strong ? 26 : 17), 0);
  if (y - needed < M + FOOTER_H) newPage();
  y -= 14;
  const bx = PAGE_W - M - boxW;
  for (const r of rows) {
    if (r.strong) {
      page.drawRectangle({ x: bx, y: y - 22, width: boxW, height: 22, color: ACCENT });
      text(r.label, bx + 10, y - 15, 10.5, bold, WHITE);
      right(r.value, bx + boxW - 10, y - 15, 11, bold, WHITE);
      y -= 26;
    } else {
      const labelLines = wrap(r.label, regular, 9.5, boxW - 110);
      labelLines.forEach((l, i) => text(l, bx + 10, y - 12 - i * 12, 9.5, regular, MUTED));
      right(r.value, bx + boxW - 10, y - 12, 9.5, regular, r.color ?? INK);
      y -= 5 + labelLines.length * 12;
      page.drawLine({ start: { x: bx, y }, end: { x: bx + boxW, y }, thickness: 0.4, color: LINE });
    }
  }
  if (withPrices && !order.paidAt) {
    y -= 8;
    text("This order was paid on each delivery.", bx, y - 9, 8.5, regular, MUTED);
  }

  /* ---------- Footer on every page ---------- */
  const stamp = `Generated on ${formatDateTime(now)}${withPrices ? "" : " · copy without prices"}`;
  pages.forEach((p, i) => {
    p.drawLine({ start: { x: M, y: M + 14 }, end: { x: PAGE_W - M, y: M + 14 }, thickness: 0.5, color: LINE });
    p.drawText(`${businessName} · ${order.orderNumber}`, { x: M, y: M, size: 8, font: regular, color: MUTED });
    const mid = stamp;
    p.drawText(mid, { x: (PAGE_W - regular.widthOfTextAtSize(mid, 8)) / 2, y: M, size: 8, font: regular, color: MUTED });
    const pg = `Page ${i + 1} of ${pages.length}`;
    p.drawText(pg, { x: PAGE_W - M - regular.widthOfTextAtSize(pg, 8), y: M, size: 8, font: regular, color: MUTED });
  });
  return doc.save();
}
