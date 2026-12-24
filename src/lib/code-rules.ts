/**
 * The rules about whether a code works, as pure functions, so the server can apply them.
 *
 * src/lib/access-code.ts and src/lib/codes.ts used to read `coupons` with the browser's
 * key and apply these rules themselves (`codeProblem`, `isUnlockOnly`,
 * `unlockFromCoupon`). After supabase-secure-payments.sql a browser can't read `coupons`
 * at all, so both now ask /api/codes/lookup, and this file is the ONLY copy of the
 * rules. Change them here and nowhere else.
 */

import type { Coupon } from '@/types';
import type { AccessUnlock } from './access-code';

/** The ONE way a typed code is normalised before it's looked up. */
export function normalizeCode(raw: unknown): string {
  return typeof raw === 'string' ? raw.trim().toUpperCase() : '';
}

/**
 * Why a code can't be used right now, or null if it can. `now` is passed in so it can
 * be tested.
 * `is_active` is checked by the query that found the row.
 */
export function codeProblemAt(
  row: Pick<Coupon, 'expires_at' | 'max_uses' | 'times_used'>,
  now: Date = new Date(),
): string | null {
  if (row.expires_at && new Date(row.expires_at) < now) return 'That code has expired.';
  if (row.max_uses && row.times_used >= row.max_uses) return 'That code has been used up.';
  return null;
}

/**
 * A code that adds nothing to the cart: no discount, no priority. Its only job is to
 * open ordering while the shop is closed. The same rule as `isUnlockOnly()` in codes.ts.
 */
export function isUnlockOnlyCoupon(
  coupon: Pick<Coupon, 'is_priority' | 'discount_type' | 'discount_value'>,
): boolean {
  return !coupon.is_priority && coupon.discount_type !== 'free_item' && !(Number(coupon.discount_value) > 0);
}

/**
 * The unlock a code grants, or null if it isn't an opens-ordering code — the
 * `AccessUnlock` shape the browser keeps. The category's name is passed in because
 * this file can't look it up.
 */
export function unlockFromCouponRow(
  row: Coupon,
  allowedCategoryName: string | null,
): AccessUnlock | null {
  if (!row.unlocks_ordering) return null;
  return {
    code: row.code,
    couponId: row.id,
    label: row.label ?? '',
    allowedCategoryId: row.allowed_category_id ?? null,
    allowedCategoryName: row.allowed_category_id ? allowedCategoryName : null,
    allowCustomOrder: row.allow_custom_order ?? false,
    customOrderNote: row.custom_order_note ?? null,
    isPriority: row.is_priority ?? false,
  };
}

/**
 * Whether this unlock permits ordering an item in the given category. The same rule as
 * `unlockAllowsCategory()` in access-code.ts.
 */
export function unlockCoversCategory(
  unlock: Pick<AccessUnlock, 'allowedCategoryId'> | null,
  categoryId: string | null | undefined,
): boolean {
  if (!unlock) return false;
  if (!unlock.allowedCategoryId) return true; // whole menu
  return categoryId === unlock.allowedCategoryId;
}

/**
 * The words a customer sees for a code that doesn't work. They are deliberately
 * generic. "Not valid" says nothing about whether a code like it exists, which is what
 * someone guessing codes would want to know.
 */
export const CODE_INVALID_MESSAGE = 'That code isn’t valid. Double-check it with whoever gave it to you.';
