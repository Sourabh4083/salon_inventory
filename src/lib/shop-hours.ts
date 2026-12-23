import { addDaysInZone, toDateParamInZone, zonedDate, zonedParts } from "@/lib/timezone";

/**
 * Shop hours for WhatsApp replies: a customer who writes at 11 PM isn't "late" until the shop
 * has been open for the reply target. Pure functions, all in the shop's time zone.
 */

export type ShopHours = {
  /** "10:00" */
  opens: string;
  /** "20:00" */
  closes: string;
  /** Whole-shop closed days ("2026-12-25"), from ShopClosedDay. */
  closedDays: ReadonlySet<string>;
};

const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;

export function isShopTime(v: string): boolean {
  return TIME.test(v);
}

function hm(v: string): [number, number] | null {
  const m = TIME.exec(v);
  return m ? [Number(m[1]), Number(m[2])] : null;
}

/** The shop's open window on the day containing `at`, or null when closed that day. */
function windowOn(at: Date, h: ShopHours): { open: Date; close: Date } | null {
  if (h.closedDays.has(toDateParamInZone(at))) return null;
  const o = hm(h.opens)!;
  const c = hm(h.closes)!;
  const p = zonedParts(at);
  return { open: zonedDate(p.year, p.month, p.day, o[0], o[1]), close: zonedDate(p.year, p.month, p.day, c[0], c[1]) };
}

/** Hours that make no sense (missing, or closing before opening) mean "count all day". */
function usable(h: ShopHours): boolean {
  const o = hm(h.opens);
  const c = hm(h.closes);
  return !!o && !!c && o[0] * 60 + o[1] < c[0] * 60 + c[1];
}

const MAX_DAYS = 60;

/** When a message received at `from` becomes late: `minutes` of shop time later. */
export function replyDue(from: Date, h: ShopHours, minutes: number): Date {
  let left = minutes * 60_000;
  if (!usable(h)) return new Date(from.getTime() + left);
  let cursor = from;
  for (let i = 0; i < MAX_DAYS; i++) {
    const w = windowOn(cursor, h);
    if (w && cursor < w.close) {
      const start = cursor < w.open ? w.open : cursor;
      const avail = w.close.getTime() - start.getTime();
      if (left <= avail) return new Date(start.getTime() + left);
      left -= avail;
    }
    const p = zonedParts(cursor);
    cursor = addDaysInZone(zonedDate(p.year, p.month, p.day), 1);
  }
  return new Date(from.getTime() + minutes * 60_000);
}

/** Minutes of shop time between two moments (how long a customer really waited). */
export function shopMinutesBetween(from: Date, to: Date, h: ShopHours): number {
  if (to <= from) return 0;
  if (!usable(h)) return Math.round((to.getTime() - from.getTime()) / 60_000);
  let total = 0;
  let cursor = from;
  for (let i = 0; i < 366 && cursor < to; i++) {
    const w = windowOn(cursor, h);
    if (w) {
      const start = Math.max(cursor.getTime(), w.open.getTime());
      const end = Math.min(to.getTime(), w.close.getTime());
      if (end > start) total += end - start;
    }
    const p = zonedParts(cursor);
    cursor = addDaysInZone(zonedDate(p.year, p.month, p.day), 1);
  }
  return Math.round(total / 60_000);
}
