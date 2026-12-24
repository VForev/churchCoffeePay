/**
 * The pure parts of the spam-order limit: the settings shape, the wording, and how to
 * recognise the trigger's error. They were lifted out of src/lib/rate-limit.ts, which
 * reads the database with the browser's client, so the server can use them too.
 * rate-limit.ts re-exports all of it, so nothing that imported from there changes.
 *
 * The limit itself is still the Postgres trigger (supabase-order-rate-limit.sql, revised
 * in supabase-secure-payments.sql). This file only puts it into words.
 */

/** The marker the trigger puts in its message, so the app can recognise it. */
export const SPAM_TRIGGER_MARKER = 'ORDER_RATE_LIMIT';

export interface SpamLimitSettings {
  spam_limit_enabled: boolean;
  spam_max_orders: number;
  spam_window_minutes: number;
}

/**
 * Off, until the settings say otherwise.
 *
 * A shop that hasn't run the migration has no columns to read. Defaulting to ON there
 * would invent a limit the database isn't enforcing, and refuse real orders on a Sunday
 * morning over a rule nobody set. The trigger is the thing that says no; this only
 * echoes it.
 */
export const DEFAULT_SPAM_SETTINGS: SpamLimitSettings = {
  spam_limit_enabled: false,
  spam_max_orders: 3,
  spam_window_minutes: 10,
};

/** What the customer is told when they're over the limit. */
export function spamBlockMessage(settings: SpamLimitSettings): string {
  const { spam_max_orders: max, spam_window_minutes: mins } = settings;
  return (
    `You've already placed ${max} order${max === 1 ? '' : 's'} in the last ${mins} minutes. ` +
    `Give us a few minutes to catch up, then order again — or come and see the barista at the counter.`
  );
}

/** True when this error is the spam trigger firing rather than a real fault. */
export function isSpamLimitError(error: { message?: string } | null | undefined): boolean {
  return Boolean(error?.message?.includes(SPAM_TRIGGER_MARKER));
}
