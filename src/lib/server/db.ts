import 'server-only';

/**
 * The server's database client, using the SERVICE ROLE key.
 *
 * This key bypasses row-level security. That's why it exists: after
 * supabase-secure-payments.sql, nobody else may create an order, read a coupon or touch
 * `pending_checkouts`. It must never reach a browser. `server-only` above turns any
 * import of this file from a client component into a build error.
 *
 * It's built on first use, not at module load. A missing env var then fails the one
 * request that needed it, with a message saying which variable, instead of failing the
 * build or every route that happens to import this.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import { createSupabaseAdmin } from '@/lib/access';

let client: SupabaseClient | null = null;

export class ServerNotConfiguredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ServerNotConfiguredError';
  }
}

/** Throws ServerNotConfiguredError if SUPABASE_SERVICE_ROLE_KEY or the URL is missing. */
export function getDb(): SupabaseClient {
  if (client) return client;
  if (!process.env.NEXT_PUBLIC_SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) {
    throw new ServerNotConfiguredError(
      'Ordering isn’t set up on the server yet: SUPABASE_SERVICE_ROLE_KEY (or NEXT_PUBLIC_SUPABASE_URL) is missing in Netlify.',
    );
  }
  client = createSupabaseAdmin();
  return client;
}

/** A PostgREST / Postgres error that means "this table or column isn't there". */
export function isMissingRelation(error: { code?: string; message?: string } | null | undefined): boolean {
  if (!error) return false;
  return (
    error.code === '42P01' || // undefined_table
    error.code === 'PGRST205' || // table not in the schema cache
    error.code === '42703' || // undefined_column
    error.code === 'PGRST204' || // column not in the schema cache
    /does not exist|could not find the table|schema cache/i.test(error.message ?? '')
  );
}

/** A PostgREST error that means "that database function isn't there" (migration not run). */
export function isMissingFunction(error: { code?: string; message?: string } | null | undefined): boolean {
  if (!error) return false;
  return (
    error.code === 'PGRST202' ||
    error.code === '42883' ||
    /could not find the function/i.test(error.message ?? '')
  );
}
