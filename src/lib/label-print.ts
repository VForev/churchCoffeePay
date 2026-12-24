/**
 * The website's half of cup-label printing.
 *
 * The website never talks to the printer — it writes columns on `orders` and the
 * print agent on the shop PC reacts. One of those columns comes from a migration a
 * shop may not have run yet (supabase-label-cups.sql), so everything here degrades
 * instead of failing.
 *
 * `orders.item_count` — "every drink on this order is in", which the agent waits for
 * before printing — used to be stamped from here by the browser after it had inserted
 * the drinks one at a time. The server now writes the order and all its drinks in one
 * transaction (`place_order()` in supabase-secure-payments.sql) and sets item_count in
 * that same transaction; the database refuses it from a browser.
 */

import { supabase } from './supabase';

/** Postgres/PostgREST for "that column doesn't exist here". */
function isMissingColumn(error: { code?: string; message?: string } | null): boolean {
  if (!error) return false;
  return (
    error.code === '42703' || // undefined_column
    error.code === 'PGRST204' || // column not in the schema cache
    /column .* does not exist|item_count|label_print_cups/i.test(error.message ?? '')
  );
}

export const CUP_PRINT_MIGRATION =
  'Per-cup printing needs one more database column. Run supabase-label-cups.sql in the ' +
  'Supabase SQL editor, then try again.';

/**
 * Ask the shop PC to print an order's labels.
 *
 * `cups` is null for the whole order, or a list of cup numbers (as numbered by
 * orderCups() in src/lib/cups.ts) for a single remade drink. Stamping
 * label_print_requested_at is the explicit "print now" signal the agent waits for;
 * clearing label_printed_at is what lets it print and re-stamp.
 *
 * Returns an error message to show the barista, or null on success.
 */
export async function requestLabelPrint(
  orderId: string,
  cups: number[] | null,
): Promise<string | null> {
  const base = {
    label_print_requested_at: new Date().toISOString(),
    label_printed_at: null,
  };

  const { error } = await supabase
    .from('orders')
    .update({ ...base, label_print_cups: cups })
    .eq('id', orderId);

  if (!error) return null;

  if (isMissingColumn(error)) {
    // A single cup genuinely can't be asked for without the column — say which
    // migration adds it rather than quietly printing the whole order instead.
    if (cups && cups.length > 0) return CUP_PRINT_MIGRATION;

    // Whole-order printing worked before that migration and must keep working.
    const { error: fallbackError } = await supabase.from('orders').update(base).eq('id', orderId);
    return fallbackError ? `Could not send to the printer: ${fallbackError.message}` : null;
  }

  return `Could not send to the printer: ${error.message}`;
}
