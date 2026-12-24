/**
 * Is the shop open? This is the pure half of src/lib/shop.ts. It was moved here so the
 * server can ask the same question the menu page asks.
 *
 * Before build 2.1 only the browser asked it, and a browser can be told anything. Now
 * the server re-asks it before it makes an order or starts a card payment. Both sides
 * run this one file, so a shop the banner shows as closed is closed to the server too.
 *
 * No 'use client' and no Supabase import. `shop.ts` re-exports everything here, so
 * every existing `import { getShopStatus } from '@/lib/shop'` keeps working unchanged.
 *
 * ── Time zones ──────────────────────────────────────────────────────────────────────
 * The browser compares the hours against its own clock, which is right for a walk-up
 * stand where everyone is in the same town. A server's clock is UTC, and Sunday 9:30 in
 * Chicago is 15:30 UTC, so without a zone the server would call the shop closed all
 * morning. Pass `timeZone` (an IANA name like 'America/Chicago') and the weekday and
 * minutes are read in that zone. Leave it out and nothing changes from before.
 */

import type { ShopSettings, OrderingHours } from '@/types';

export const DAY_NAMES = [
  'Sunday',
  'Monday',
  'Tuesday',
  'Wednesday',
  'Thursday',
  'Friday',
  'Saturday',
] as const;

export const DEFAULT_SETTINGS: ShopSettings = {
  id: 1,
  service_title: 'LOTG Coffee',
  service_subtitle: 'Sunday Service',
  donations_enabled: true,
  donation_label: 'Donation',
  donation_presets: '1,2,5',
  coupons_enabled: true,
  ordering_override: 'auto',
  closed_message: 'Ordering is closed right now. Come see us during service!',
  // These match the trigger's own defaults in supabase-order-rate-limit.sql: three
  // orders from one phone in ten minutes is fine, but the fourth isn't a coffee order.
  spam_limit_enabled: true,
  spam_max_orders: 3,
  spam_window_minutes: 10,
  // Off until carrier registration is done — see SMS-SETUP.md.
  sms_enabled: false,
};

export interface ShopStatus {
  isOpen: boolean;
  /**
   * Hard lock: ordering is off for everyone, and an access code won't get round it.
   * Every other closed state still lets an approved group unlock with a code.
   */
  isLocked: boolean;
  /** Why ordering is open or closed, for showing the right message. */
  reason: 'scheduled' | 'forced_open' | 'forced_closed' | 'locked' | 'outside_hours' | 'no_hours_set';
  /** e.g. "11:30 AM" — only set while open. */
  closesAt: string | null;
  /** e.g. "Sunday at 9:00 AM" — only set while closed, and only if a future window exists. */
  nextOpensAt: string | null;
  /** e.g. "Sundays, 9:00 AM – 11:30 AM" — the human-readable schedule for the banner. */
  scheduleSummary: string;
}

/** "09:00:00" or "09:00" -> minutes since midnight. */
function timeToMinutes(time: string): number {
  const [h, m] = time.split(':').map(Number);
  return h * 60 + (m || 0);
}

/** "09:00:00" -> "9:00 AM" */
export function formatTime(time: string): string {
  const [h, m] = time.split(':').map(Number);
  const period = h >= 12 ? 'PM' : 'AM';
  const hour12 = h % 12 === 0 ? 12 : h % 12;
  return `${hour12}:${String(m || 0).padStart(2, '0')} ${period}`;
}

/** Human-readable summary of the weekly schedule, e.g. "Sundays, 9:00 AM – 11:30 AM". */
function summarizeSchedule(hours: OrderingHours[]): string {
  const open = hours.filter((h) => h.is_open).sort((a, b) => a.day_of_week - b.day_of_week);
  if (open.length === 0) return 'No ordering hours set';

  // Days that share the same open and close times are grouped, so "Sun & Wed, 9–11"
  // stays on one line.
  const byWindow = new Map<string, number[]>();
  for (const h of open) {
    const key = `${h.open_time}|${h.close_time}`;
    byWindow.set(key, [...(byWindow.get(key) ?? []), h.day_of_week]);
  }

  return Array.from(byWindow.entries())
    .map(([window, days]) => {
      const [openTime, closeTime] = window.split('|');
      const dayLabel = days.map((d) => `${DAY_NAMES[d]}s`).join(' & ');
      return `${dayLabel}, ${formatTime(openTime)} – ${formatTime(closeTime)}`;
    })
    .join(' · ');
}

/** True when `tz` is an IANA zone this runtime knows ('America/Chicago', 'UTC'). */
export function isValidTimeZone(tz: unknown): tz is string {
  if (typeof tz !== 'string' || tz.length === 0 || tz.length > 64) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

const WEEKDAYS: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

/**
 * The weekday (0 = Sunday) and minutes since midnight at `now`. With a zone, they are
 * read in that zone. Without one, or with a zone this runtime doesn't know, they come
 * from the device's own clock, exactly as before.
 */
export function clockAt(now: Date, timeZone?: string | null): { day: number; minutes: number } {
  if (timeZone && isValidTimeZone(timeZone)) {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      weekday: 'short',
      hour: '2-digit',
      minute: '2-digit',
      // Without h23, some engines write midnight as "24:00", which would make 00:10
      // look later than 23:59.
      hourCycle: 'h23',
    }).formatToParts(now);
    const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
    const day = WEEKDAYS[get('weekday')];
    const hour = Number(get('hour')) % 24;
    const minute = Number(get('minute'));
    if (day !== undefined && Number.isFinite(hour) && Number.isFinite(minute)) {
      return { day, minutes: hour * 60 + minute };
    }
  }
  return { day: now.getDay(), minutes: now.getHours() * 60 + now.getMinutes() };
}

/**
 * Which zone the SERVER reads opening hours in. In order:
 *
 *   1. SHOP_TIMEZONE, if it's set and valid. This is the one to rely on. Set it in
 *      Netlify so nothing a phone sends can move the hours.
 *   2. The zone the phone says it is in. Every customer is standing in the church, so
 *      this is normally right. It is also something a hand-written request can choose,
 *      which is why (1) exists.
 *   3. America/New_York, rather than UTC. Most US shops are within a few hours of it.
 *      UTC would push a Sunday-morning window into the afternoon.
 */
export const FALLBACK_SHOP_TIMEZONE = 'America/New_York';

export function resolveShopTimeZone(
  envTimeZone: string | null | undefined,
  requestTimeZone: string | null | undefined,
): string {
  if (isValidTimeZone(envTimeZone)) return envTimeZone;
  if (isValidTimeZone(requestTimeZone)) return requestTimeZone;
  return FALLBACK_SHOP_TIMEZONE;
}

/**
 * Decides whether customers can order right now.
 *
 * Without `timeZone`, times are compared against the device's local clock, as they
 * always were in the browser. The server always passes a zone (see above).
 */
export function getShopStatus(
  settings: ShopSettings,
  hours: OrderingHours[],
  now: Date = new Date(),
  timeZone?: string | null,
): ShopStatus {
  const scheduleSummary = summarizeSchedule(hours);
  const base = { closesAt: null, nextOpensAt: null, isLocked: false, scheduleSummary };

  // This is checked before anything else, because a lock is meant to be the one state
  // nothing overrides.
  if (settings.ordering_override === 'locked') {
    return { ...base, isOpen: false, isLocked: true, reason: 'locked' };
  }
  if (settings.ordering_override === 'open') {
    return { ...base, isOpen: true, reason: 'forced_open' };
  }
  if (settings.ordering_override === 'closed') {
    return { ...base, isOpen: false, reason: 'forced_closed' };
  }

  const openDays = hours.filter((h) => h.is_open);
  if (openDays.length === 0) {
    return { ...base, isOpen: false, reason: 'no_hours_set' };
  }

  const { day: today, minutes: nowMinutes } = clockAt(now, timeZone);
  const todayHours = openDays.find((h) => h.day_of_week === today);

  if (
    todayHours &&
    nowMinutes >= timeToMinutes(todayHours.open_time) &&
    nowMinutes < timeToMinutes(todayHours.close_time)
  ) {
    return {
      ...base,
      isOpen: true,
      reason: 'scheduled',
      closesAt: formatTime(todayHours.close_time),
    };
  }

  return {
    ...base,
    isOpen: false,
    reason: 'outside_hours',
    nextOpensAt: findNextOpening(openDays, today, nowMinutes),
  };
}

/** Walks forward from today to find the next open window, e.g. "Sunday at 9:00 AM". */
function findNextOpening(
  openDays: OrderingHours[],
  today: number,
  nowMinutes: number,
): string | null {
  for (let offset = 0; offset < 7; offset++) {
    const day = (today + offset) % 7;
    const dayHours = openDays.find((h) => h.day_of_week === day);
    if (!dayHours) continue;

    // Today only counts if its opening time hasn't passed yet.
    if (offset === 0 && nowMinutes >= timeToMinutes(dayHours.open_time)) continue;

    const when = offset === 0 ? 'today' : offset === 1 ? 'tomorrow' : DAY_NAMES[day];
    return `${when} at ${formatTime(dayHours.open_time)}`;
  }
  return null;
}

/**
 * The one rule for "may this browser place an order": the shop is open to everyone,
 * or the browser holds an access-code unlock and the shop isn't locked. Every page asks
 * this instead of writing out the condition, so a lock can't be honoured in one place
 * and missed in another. The server asks it too.
 */
export function canOrderNow(status: ShopStatus, hasUnlock: boolean): boolean {
  return status.isOpen || (!status.isLocked && hasUnlock);
}

/** Parses "1,2,5" into [1, 2, 5], dropping anything that isn't a positive number. */
export function parseDonationPresets(presets: string): number[] {
  return presets
    .split(',')
    .map((p) => parseFloat(p.trim()))
    .filter((n) => !isNaN(n) && n > 0);
}
