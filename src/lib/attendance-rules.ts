/**
 * The shop's attendance pay settings, shared by the server and the screens.
 * Change them here to fit another shop.
 */

/** Paid Holidays every month for someone with the shop the whole month. */
export const PAID_HOLIDAYS_PER_MONTH = 4;

/** Someone who joined or left mid-month earns 1 Holiday for each full this-many days with the shop. */
export const DAYS_PER_HOLIDAY = 7;

/**
 * A Sunday off counts this many days: a Holiday on a Sunday uses this many Holidays, an
 * Absent Sunday uses this many Holidays left (or cuts this many days' pay), and a Half day
 * on a Sunday cuts this many half days. Set to 1 to treat Sundays like any other day.
 */
export const SUNDAY_WEIGHT = 2;

/** True for a "2026-12-06" day that is a Sunday. */
export function isSundayParam(day: string): boolean {
  const [y, m, d] = day.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay() === 0;
}

/** How many days a day off on this "2026-12-06" day counts for. */
export function dayWeight(day: string): number {
  return isSundayParam(day) ? SUNDAY_WEIGHT : 1;
}

/**
 * Paid Holidays for someone with the shop `daysWithShop` of the month's `daysInMonth` days:
 * 4 for the whole month; for part of a month (joined or left), 1 per full week with the
 * shop, at most 4. So 6 days earn none.
 */
export function paidHolidaysFor(daysWithShop: number, daysInMonth: number): number {
  if (daysWithShop <= 0) return 0;
  if (daysWithShop >= daysInMonth) return PAID_HOLIDAYS_PER_MONTH;
  return Math.min(PAID_HOLIDAYS_PER_MONTH, Math.floor(daysWithShop / DAYS_PER_HOLIDAY));
}
