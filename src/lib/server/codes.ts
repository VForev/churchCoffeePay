import 'server-only';

/**
 * Looking up ONE code, on the server.
 *
 * After supabase-secure-payments.sql a browser can't read `coupons` at all. Before it,
 * anyone could list every free and priority code with the public key. Now the only way
 * to learn anything about a code is to already know it and ask about it, here. This is
 * used by `/api/codes/lookup` (the "Have a code?" box) and again by `prepareOrder()`
 * right before an order is placed. A code switched off mid-service therefore stops
 * working on the next tap, whatever the phone remembers.
 *
 * Needs supabase-codes.sql (which supabase-secure-payments.sql requires), so there is no
 * fallback to the old `access_codes` table here. That table is left in place holding
 * stale codes, and reading it is exactly what codesMigrated() exists to avoid.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import type { Coupon } from '@/types';
import type { AccessUnlock } from '@/lib/access-code';
import {
  CODE_INVALID_MESSAGE,
  codeProblemAt,
  isUnlockOnlyCoupon,
  normalizeCode,
  unlockFromCouponRow,
} from '@/lib/code-rules';

export type ResolvedCode =
  | {
      ok: true;
      code: string;
      coupon: Coupon;
      /** What it opens while the shop is closed, or null if it isn't an opens-ordering code. */
      unlock: AccessUnlock | null;
      /** No discount and no priority: its only job is opening the shop. */
      unlockOnly: boolean;
    }
  | {
      ok: false;
      code: string;
      reason: 'empty' | 'invalid' | 'expired' | 'used_up' | 'unavailable';
      error: string;
    };

/** Everything one typed code does, or why it can't be used right now. Never throws. */
export async function resolveCode(db: SupabaseClient, raw: unknown, now: Date = new Date()): Promise<ResolvedCode> {
  const code = normalizeCode(raw);
  if (!code) return { ok: false, code, reason: 'empty', error: 'Type your code first.' };
  if (code.length > 64) return { ok: false, code, reason: 'invalid', error: CODE_INVALID_MESSAGE };

  try {
    const { data, error } = await db
      .from('coupons')
      .select('*')
      .eq('code', code)
      .eq('is_active', true)
      .maybeSingle();

    if (error) {
      console.error(`[codes] lookup failed: ${error.code ?? ''} ${error.message}`);
      return {
        ok: false,
        code,
        reason: 'unavailable',
        error: 'We couldn’t check that code just now. Please try again in a moment.',
      };
    }
    if (!data) return { ok: false, code, reason: 'invalid', error: CODE_INVALID_MESSAGE };

    const coupon = data as Coupon;
    const problem = codeProblemAt(coupon, now);
    if (problem) {
      return { ok: false, code, reason: problem.includes('expired') ? 'expired' : 'used_up', error: problem };
    }

    let categoryName: string | null = null;
    if (coupon.unlocks_ordering && coupon.allowed_category_id) {
      const { data: cat } = await db
        .from('categories')
        .select('name')
        .eq('id', coupon.allowed_category_id)
        .maybeSingle();
      categoryName = (cat as { name?: string } | null)?.name ?? null;
    }

    return {
      ok: true,
      code,
      coupon,
      unlock: unlockFromCouponRow(coupon, categoryName),
      unlockOnly: isUnlockOnlyCoupon(coupon),
    };
  } catch (err) {
    console.error(`[codes] lookup threw: ${(err as Error)?.message ?? String(err)}`);
    return {
      ok: false,
      code,
      reason: 'unavailable',
      error: 'We couldn’t check that code just now. Please try again in a moment.',
    };
  }
}
