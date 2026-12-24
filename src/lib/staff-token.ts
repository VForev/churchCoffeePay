/**
 * The staff cookie: proof that this browser was unlocked with the staff PIN.
 *
 * A counter order skips the opening hours, the spam limit and the phone checks, and it
 * can carry a donation. That's right for a barista serving the line. It is wrong for
 * anyone who has typed `source: 'counter'` into a request by hand. So when the shop
 * sets STAFF_PIN, the server only honours 'counter' from a browser holding this cookie
 * (see src/lib/server/staff.ts).
 *
 * The value is `<expiry in ms>.<HMAC-SHA256(SESSION_SIGNING_KEY, expiry)>`. There is no
 * session table and nothing to look up. The server re-computes the signature, and the
 * cookie is good until the expiry it carries. A changed expiry breaks the signature.
 * Changing SESSION_SIGNING_KEY signs every tablet out at once, which is the way to
 * revoke a lost tablet.
 *
 * Pure apart from node:crypto, with no 'server-only', so the tests can run it under tsx.
 * It is still server code: it needs the signing key, which never reaches a browser.
 */

import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

export const STAFF_COOKIE_NAME = 'lotg_staff';

/** 30 days. A tablet that lives at the counter shouldn't ask for the PIN every Sunday. */
export const STAFF_COOKIE_MAX_AGE_SECONDS = 30 * 24 * 60 * 60;

function sign(key: string, expiry: string): string {
  return createHmac('sha256', key).update(`lotg-staff:${expiry}`).digest('hex');
}

/** Compares two strings in time that doesn't depend on where they first differ. */
export function safeEqual(a: string, b: string): boolean {
  // Hashing first makes both buffers 32 bytes long. timingSafeEqual throws on unequal
  // lengths, and a length check of its own would leak how long the secret is.
  const ha = createHash('sha256').update(a, 'utf8').digest();
  const hb = createHash('sha256').update(b, 'utf8').digest();
  return timingSafeEqual(ha, hb);
}

/** A fresh cookie value, good for `maxAgeSeconds` from `now`. */
export function signStaffToken(
  key: string,
  now: number = Date.now(),
  maxAgeSeconds: number = STAFF_COOKIE_MAX_AGE_SECONDS,
): string {
  const expiry = String(Math.floor(now + maxAgeSeconds * 1000));
  return `${expiry}.${sign(key, expiry)}`;
}

/** True only for a value this key signed, whose expiry hasn't passed. */
export function verifyStaffToken(
  key: string,
  token: string | null | undefined,
  now: number = Date.now(),
): boolean {
  if (!key || !token || token.length > 200) return false;
  const dot = token.indexOf('.');
  if (dot <= 0) return false;
  const expiry = token.slice(0, dot);
  const signature = token.slice(dot + 1);
  if (!/^\d{1,16}$/.test(expiry) || !/^[0-9a-f]{64}$/.test(signature)) return false;
  if (!safeEqual(signature, sign(key, expiry))) return false;
  return Number(expiry) > now;
}
