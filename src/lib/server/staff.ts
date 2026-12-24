import 'server-only';

/**
 * Who may place a COUNTER order.
 *
 * A counter order (/tablet) skips the opening hours, the lock and the spam limit, and it
 * may carry a donation. That's right for a barista serving the line. Without a check, it
 * is also what anyone gets by typing `"source": "counter"` into a request by hand.
 *
 * So there's an optional staff PIN, STAFF_PIN in Netlify:
 *
 *   - NOT SET: counter orders are accepted from anyone, which is how things worked
 *     before build 2.1. The server logs a one-line warning so nobody mistakes this for
 *     protection. Nothing about prices depends on it: a counter order is priced by the
 *     server exactly like a phone order.
 *   - SET: the tablet asks for the PIN once (POST /api/staff/unlock). The server then
 *     sets an httpOnly cookie, `lotg_staff`, signed with SESSION_SIGNING_KEY and good
 *     for 30 days (src/lib/staff-token.ts). Only a request carrying that cookie may say
 *     'counter'.
 *   - SET, but SESSION_SIGNING_KEY isn't: there's nothing to sign the cookie with, so
 *     counter orders are refused as not set up. Accepting them would make the PIN
 *     decorative.
 *
 * The cookie is SameSite=Strict, so another website can't make a staff tablet's browser
 * send it.
 */

import type { NextRequest, NextResponse } from 'next/server';
import {
  STAFF_COOKIE_MAX_AGE_SECONDS,
  STAFF_COOKIE_NAME,
  safeEqual,
  signStaffToken,
  verifyStaffToken,
} from '@/lib/staff-token';
import { createLimiter } from './limiter';

export type StaffAccess =
  /** No STAFF_PIN: anyone may place a counter order. */
  | 'open'
  /** STAFF_PIN is set and this browser holds a valid cookie. */
  | 'unlocked'
  /** STAFF_PIN is set and this browser doesn't. */
  | 'locked'
  /** STAFF_PIN is set but SESSION_SIGNING_KEY isn't. */
  | 'not_configured';

let warned = false;

function pin(): string {
  return (process.env.STAFF_PIN ?? '').trim();
}

function signingKey(): string {
  return process.env.SESSION_SIGNING_KEY ?? '';
}

export function staffPinRequired(): boolean {
  return pin().length > 0;
}

/** What this request may do at the counter. */
export function staffAccess(req: Pick<NextRequest, 'cookies'>): StaffAccess {
  if (!staffPinRequired()) {
    if (!warned) {
      warned = true;
      console.warn('[staff] STAFF_PIN is not set — counter orders are accepted from any device.');
    }
    return 'open';
  }
  const key = signingKey();
  if (!key) return 'not_configured';
  return verifyStaffToken(key, req.cookies.get(STAFF_COOKIE_NAME)?.value) ? 'unlocked' : 'locked';
}

/** True when this request may place a counter order. */
export function isStaffRequest(req: Pick<NextRequest, 'cookies'>): boolean {
  const a = staffAccess(req);
  return a === 'open' || a === 'unlocked';
}

/**
 * Wrong-PIN attempts per IP: 8 in 15 minutes. A 4-digit PIN has 10,000 values, so this,
 * plus the delay below, keeps guessing slow. It's in memory (see limiter.ts), so it's a
 * brake and not a wall. A longer PIN (6+ digits) is the real defence.
 */
const pinAttempts = createLimiter(8, 15 * 60 * 1000);
const WRONG_PIN_DELAY_MS = 600;

export type UnlockResult =
  | { ok: true; token: string | null }
  | { ok: false; error: string; status: number };

/** Checks a typed PIN. On success, returns the cookie value to set (null if no PIN is required). */
export async function unlockWithPin(typed: unknown, ip: string): Promise<UnlockResult> {
  if (!staffPinRequired()) return { ok: true, token: null };
  const key = signingKey();
  if (!key) {
    return {
      ok: false,
      status: 503,
      error: 'The staff PIN can’t be used yet: SESSION_SIGNING_KEY is missing on the server.',
    };
  }
  if (pinAttempts.remaining(ip) <= 0) {
    return { ok: false, status: 429, error: 'Too many wrong tries. Wait 15 minutes, then try again.' };
  }
  const value = typeof typed === 'string' ? typed.trim() : '';
  if (value.length > 0 && value.length <= 64 && safeEqual(value, pin())) {
    pinAttempts.reset(ip);
    return { ok: true, token: signStaffToken(key) };
  }
  pinAttempts.hit(ip);
  // A short pause on every wrong PIN. It costs a barista who mistyped nothing noticeable,
  // and it costs someone trying all 10,000 a great deal.
  await new Promise((r) => setTimeout(r, WRONG_PIN_DELAY_MS));
  return { ok: false, status: 401, error: 'That PIN isn’t right.' };
}

/** Puts the staff cookie on a response. */
export function setStaffCookie(res: NextResponse, token: string): void {
  res.cookies.set(STAFF_COOKIE_NAME, token, {
    httpOnly: true,
    sameSite: 'strict',
    secure: process.env.NODE_ENV === 'production',
    path: '/',
    maxAge: STAFF_COOKIE_MAX_AGE_SECONDS,
  });
}

/** Removes it ("Lock this tablet"). */
export function clearStaffCookie(res: NextResponse): void {
  res.cookies.set(STAFF_COOKIE_NAME, '', {
    httpOnly: true,
    sameSite: 'strict',
    secure: process.env.NODE_ENV === 'production',
    path: '/',
    maxAge: 0,
  });
}
