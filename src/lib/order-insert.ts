/**
 * Spotting "that column doesn't exist here" in a Supabase error.
 *
 * This file used to hold `insertOrderRow()`, which inserted the order row from the
 * browser and dropped optional columns a database hadn't migrated yet. Browsers no
 * longer insert orders at all — the server does, in one transaction, after Stripe has
 * confirmed the payment (supabase-secure-payments.sql adds every column it writes, so
 * there is nothing to drop). What remains is the error parsing, which is pure and still
 * worth having right: a real write failure mistaken for a missing column would be
 * silently "worked around". `npm run test:order-insert` covers it.
 *
 * No imports and no 'use client', so it runs on the server unchanged.
 */

/**
 * The column name in a "that column doesn't exist here" error, or null for any other
 * failure. Covers both spellings: PostgREST's schema-cache miss (PGRST204,
 * "Could not find the 'x' column of 'orders' in the schema cache") and Postgres'
 * own undefined_column (42703, `column "x" of relation "orders" does not exist`).
 */
export function missingColumnName(
  error: { code?: string; message?: string } | null | undefined,
): string | null {
  if (!error) return null;
  const message = error.message ?? '';
  const known = error.code === 'PGRST204' || error.code === '42703';
  if (!known && !/column .* (does not exist|in the schema cache)/i.test(message)) return null;

  const quoted = message.match(/'([^']+)'|"([^"]+)"/);
  return quoted ? (quoted[1] ?? quoted[2] ?? null) : null;
}
