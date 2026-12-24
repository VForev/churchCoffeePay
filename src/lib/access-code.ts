'use client';

import { supabase } from './supabase';
import { CODE_LOOKUP_PATH, type CodeLookupResponse } from './order-contract';

/**
 * Access-code unlock: when the shop is closed, a valid code lets one group order
 * anyway. A code can be limited to a single menu category — e.g. a brothers' meeting
 * that may order teas but nothing else.
 *
 * An "access code" is just a code in `coupons` with `unlocks_ordering` ticked
 * (supabase-codes.sql) — the same code can also be priority and carry a discount.
 *
 * THE BROWSER CAN'T READ `coupons` ANY MORE. supabase-secure-payments.sql made that
 * table admin-only, because a public SELECT on it handed every free and priority code
 * to anyone who opened the developer console. A customer now asks the server about ONE
 * code, the one they typed, through `/api/codes/lookup` — and the server answers about
 * that code and nothing else. (The old `access_codes` table, from before the merge, is
 * never read: secure-payments requires supabase-codes.sql, and reading the old table
 * would let a code an admin has since switched off keep opening the shop.)
 *
 * The unlock is held in module memory, not sessionStorage, on purpose:
 *  - It survives client-side navigation (menu → checkout) so nobody is re-prompted
 *    in the middle of an order.
 *  - It is wiped by a full page reload / reopen, so restarting the ordering page
 *    always asks for the code again. It never lingers for the next person.
 *
 * None of this is the gate. The server re-checks the code itself when the order is
 * placed (`unlock_code` on the prepare request), so a code disabled mid-service can't
 * ride a stale unlock through — the checks in the browser are for fast, friendly
 * feedback only.
 */

/**
 * Fixed id of the hidden "Custom Order" menu item (see supabase-access-codes.sql).
 * A write-in order attaches to it, with the typed request as its special instructions.
 */
export const CUSTOM_ORDER_ITEM_ID = 'c0570000-0000-4000-8000-000000000002';

export interface AccessUnlock {
  code: string;
  /** The code's row in `coupons`, for recording the use. NULL for a pre-merge access code. */
  couponId: string | null;
  /** e.g. "Brothers Meeting" — shown back to the customer so they know it worked. */
  label: string;
  /** When set, only this category can be ordered. NULL = the whole menu. */
  allowedCategoryId: string | null;
  /** e.g. "Tea" — for telling the customer what they're limited to. */
  allowedCategoryName: string | null;
  /** When true, a free-text "write your own order" box is offered. */
  allowCustomOrder: boolean;
  /** Fine print shown beside the write-in box. */
  customOrderNote: string | null;
  /** The same code is also a priority code — a write-in placed with it jumps the line. */
  isPriority: boolean;
}

let activeUnlock: AccessUnlock | null = null;

/**
 * Whether supabase-codes.sql has run — i.e. whether `coupons` has the access-code
 * columns. Only the admin pages ask this now (they're signed in, so they can read
 * `coupons`); customer screens never fall back to the old `access_codes` table.
 */
let migrated: boolean | null = null;
export async function codesMigrated(): Promise<boolean> {
  if (migrated !== null) return migrated;
  const { error } = await supabase.from('coupons').select('unlocks_ordering').limit(1);
  // Only a genuinely missing column means "not migrated". Anything else — church wifi
  // dropping for a second — answers "migrated" without remembering it.
  if (!error) migrated = true;
  // A select names it unquoted ("column coupons.unlocks_ordering does not exist").
  else if (error.code === '42703' || /unlocks_ordering/.test(error.message ?? '')) migrated = false;
  else return true;
  return migrated;
}

const LOOKUP_NETWORK_ERROR =
  'We couldn’t check that code — check your connection and try again.';

/**
 * Asks the server about ONE typed code. Never throws: a network failure comes back as
 * `{ ok: false, error }` with words a customer can act on.
 *
 * Shared by `lookupCode()` (src/lib/codes.ts, the code box) and `verifyAccessCode()`
 * below, so there is exactly one place that talks to /api/codes/lookup.
 */
export async function askServerAboutCode(raw: string): Promise<CodeLookupResponse> {
  const code = raw.trim().toUpperCase();
  if (!code) return { ok: false, error: 'Type your code first.' };
  try {
    const res = await fetch(CODE_LOOKUP_PATH, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify({ code }),
    });
    const body = (await res.json().catch(() => null)) as CodeLookupResponse | null;
    if (body && typeof body === 'object' && typeof body.ok === 'boolean') return body;
    return { ok: false, error: LOOKUP_NETWORK_ERROR };
  } catch {
    return { ok: false, error: LOOKUP_NETWORK_ERROR };
  }
}

/**
 * Looks up a code; returns the unlock only if it exists, is active, and opens ordering.
 * The server refuses a code that has expired or been used up since it was typed in, so
 * this is also the "is it still good?" re-check run right before an order is sent.
 */
export async function verifyAccessCode(raw: string): Promise<AccessUnlock | null> {
  const result = await askServerAboutCode(raw);
  return result.ok ? (result.unlock ?? null) : null;
}

/** Whether this unlock permits ordering an item in the given category. */
export function unlockAllowsCategory(
  unlock: AccessUnlock | null,
  categoryId: string | null | undefined,
): boolean {
  if (!unlock) return false;
  if (!unlock.allowedCategoryId) return true; // whole menu
  return categoryId === unlock.allowedCategoryId;
}

export function getActiveUnlock(): AccessUnlock | null {
  return activeUnlock;
}

export function setActiveUnlock(unlock: AccessUnlock): void {
  activeUnlock = unlock;
}

export function clearActiveUnlock(): void {
  activeUnlock = null;
}
