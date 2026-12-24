'use client';

/**
 * Codes — one kind of thing, three possible jobs (see supabase-codes.sql):
 *
 *  - **Opens ordering** while the shop is closed (what access codes used to be)
 *  - **⚡ Priority** — the order goes to the front of the line (src/lib/priority.ts)
 *  - **A discount** — percentage, fixed amount, or a free order
 *
 * A code can do any mix of them. The customer types it into one box, wherever that box
 * is on screen, and gets everything the code does: `lookupCode()` is that box.
 *
 * The box asks the SERVER (`/api/codes/lookup`) — the browser can't read `coupons` any
 * more, so nobody can list every free code from the developer console. And the answer
 * is only a preview: when the order is placed the server looks the code up again,
 * applies the discount itself, checks max uses inside the same transaction that writes
 * the order, and records who used it in `code_uses`. Nothing here writes anything.
 */

import { askServerAboutCode, type AccessUnlock } from './access-code';
import type { Coupon } from '@/types';

export type CodeLookup =
  | {
      ok: true;
      /** The code as a coupon — its discount and priority. */
      coupon: Coupon | null;
      /** What it opens while the shop is closed, or null if it isn't an opens-ordering code. */
      unlock: AccessUnlock | null;
    }
  | { ok: false; error: string };

const NOT_VALID = 'That code isn’t valid. Double-check it with whoever gave it to you.';

/** Everything a typed code does, or why it can't be used. Never throws. */
export async function lookupCode(raw: string): Promise<CodeLookup> {
  if (!raw.trim()) return { ok: false, error: 'Type your code first.' };
  const result = await askServerAboutCode(raw);
  if (!result.ok) return { ok: false, error: result.error || NOT_VALID };
  const coupon = result.coupon ?? null;
  const unlock = result.unlock ?? null;
  // "ok" with nothing attached would be a code that does nothing at all — say so plainly
  // rather than showing a green tick for it.
  if (!coupon && !unlock) return { ok: false, error: NOT_VALID };
  return { ok: true, coupon, unlock };
}

/**
 * What a code does, in words — "Opens ordering · Priority · 50% off".
 *
 * The customer is shown it without "Opens ordering": by the time they see this the shop
 * has either opened for them or was open anyway, and the phrase only raises questions.
 */
export function describeCode(coupon: Coupon, audience: 'admin' | 'customer' = 'admin'): string {
  const parts: string[] = [];
  if (audience === 'admin' && coupon.unlocks_ordering) parts.push('Opens ordering');
  if (coupon.is_priority) parts.push('Priority');
  if (coupon.discount_type === 'free_item') parts.push('Free order');
  else if (coupon.discount_value > 0) {
    parts.push(
      coupon.discount_type === 'percentage'
        ? `${coupon.discount_value}% off`
        : `$${Number(coupon.discount_value).toFixed(2)} off`,
    );
  }
  if (parts.length > 0) return parts.join(' · ');
  return audience === 'admin' ? 'Does nothing yet' : 'Code accepted';
}

/** A code that adds nothing to the cart — no discount, no priority. */
export function isUnlockOnly(coupon: Coupon): boolean {
  return !coupon.is_priority && coupon.discount_type !== 'free_item' && !(coupon.discount_value > 0);
}
