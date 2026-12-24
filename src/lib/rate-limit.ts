/**
 * The browser-side half of the spam-order limit — what's left of it.
 *
 * The limit is enforced by a Postgres trigger (supabase-order-rate-limit.sql), and since
 * build 2.1 the browser never inserts an order at all: /api/orders/prepare checks the
 * limit before charging (src/lib/server/orders.ts) and place_order() runs the trigger.
 * The pre-charge check that used to live here (`checkSpamLimit`) was a second copy of
 * that rule in the browser, so it's gone. The pure helpers live in
 * src/lib/spam-limit.ts and are re-exported below for older imports.
 *
 * Never "fix" a failure by removing the trigger.
 */

import { supabase } from './supabase';
import {
  DEFAULT_SPAM_SETTINGS,
  isSpamLimitError,
  spamBlockMessage,
  type SpamLimitSettings,
} from './spam-limit';

// The pure helpers moved to src/lib/spam-limit.ts so the server can use them. They are
// re-exported here so every existing import from '@/lib/rate-limit' keeps working.
export {
  DEFAULT_SPAM_SETTINGS,
  SPAM_TRIGGER_MARKER,
  isSpamLimitError,
  spamBlockMessage,
} from './spam-limit';
export type { SpamLimitSettings } from './spam-limit';

/** Reads the admin's limits. Falls back to "no limit" on any error — see above. */
export async function fetchSpamSettings(): Promise<SpamLimitSettings> {
  const { data, error } = await supabase
    .from('shop_settings')
    .select('spam_limit_enabled, spam_max_orders, spam_window_minutes')
    .eq('id', 1)
    .maybeSingle();

  if (error || !data) return DEFAULT_SPAM_SETTINGS;

  return {
    spam_limit_enabled: data.spam_limit_enabled !== false,
    spam_max_orders: Number(data.spam_max_orders) || DEFAULT_SPAM_SETTINGS.spam_max_orders,
    spam_window_minutes:
      Number(data.spam_window_minutes) || DEFAULT_SPAM_SETTINGS.spam_window_minutes,
  };
}

/**
 * The message for a failed order insert — the trigger's rejection said plainly, or
 * the original error for anything else. Callers show this and don't inspect further.
 */
export function orderInsertError(
  error: { message?: string } | null | undefined,
  settings: SpamLimitSettings = DEFAULT_SPAM_SETTINGS,
): string {
  if (isSpamLimitError(error)) {
    return settings.spam_limit_enabled
      ? spamBlockMessage(settings)
      : "That's a lot of orders in a short time — give us a few minutes to catch up, then try again.";
  }
  return error?.message ? `Failed to create order: ${error.message}` : 'Failed to create order';
}
