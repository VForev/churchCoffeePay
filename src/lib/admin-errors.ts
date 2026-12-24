/**
 * Turning a refused admin write into a sentence a volunteer can act on.
 *
 * Since supabase-secure-payments.sql, the menu, prices, events and settings can only be
 * CHANGED by a login that is on the `staff_users` admin list (`is_admin()` in the
 * database). That is the point of the migration — before it, anyone holding the public
 * key could switch on an "Everything free" event. The cost is a new way for a save to
 * fail, and Postgres describes it as "new row violates row-level security policy for
 * table menu_items", which means nothing to the person holding the laptop.
 *
 * The admin pages hand every write error to `explainAdminWriteError()` and show what
 * it returns. It is pure on purpose (no 'use client', no Supabase import) so it can be
 * tested on its own and used anywhere.
 *
 * ONE TRAP WORTH KNOWING: an UPDATE or DELETE that row-level security refuses does not
 * error at all. Postgres filters the rows the policy hides and reports success on zero
 * of them — so "saved" and "silently refused" look identical. An INSERT does raise
 * 42501. Pages that need to know an update landed must ask for the changed rows back
 * (`.update(…).eq('id', id).select('id')`) and treat an empty answer as refused —
 * `NOTHING_SAVED` below is the sentence for that case.
 */

/** The shape of a PostgrestError, loosely — anything with a code and/or a message. */
export interface DbErrorLike {
  code?: string | null;
  message?: string | null;
  details?: string | null;
  hint?: string | null;
}

export const ADMIN_REFUSED =
  "Your login isn't on the admin list, so the database refused the change. See STRIPE-SETUP.md → 'I'm logged in but nothing saves'.";

export const ONE_ACTIVE_EVENT = 'Another event is already running — switch it off first.';

export const NEEDS_SECURE_PAYMENTS_MIGRATION =
  'This needs supabase-secure-payments.sql to be run in Supabase first.';

/**
 * For an update that came back with no error and no rows. Almost always the
 * row-level-security case described at the top of this file; the other possibility
 * (somebody else deleted the row a moment ago) is rare enough to mention second.
 */
export const NOTHING_SAVED =
  "The database didn't save that change. Usually this means your login isn't on the admin list — see STRIPE-SETUP.md → 'I'm logged in but nothing saves'. (Or someone else deleted it a moment ago — reload the page.)";

function parts(error: unknown): { code: string; text: string; message: string } {
  if (!error) return { code: '', text: '', message: '' };
  if (typeof error === 'string') return { code: '', text: error.toLowerCase(), message: error };
  const e = error as DbErrorLike;
  const message = String(e.message ?? '');
  const text = [e.message, e.details, e.hint].filter(Boolean).join(' ').toLowerCase();
  return { code: String(e.code ?? ''), text, message };
}

/** Row-level security or a missing grant: the login isn't allowed to change this. */
export function isAdminRefusal(error: unknown): boolean {
  const { code, text } = parts(error);
  return code === '42501' || text.includes('row-level security') || text.includes('permission denied');
}

/**
 * A column the page writes doesn't exist yet — PostgREST says PGRST204 ("Could not find
 * the 'pricing_mode' column of 'events' in the schema cache"), Postgres says 42703.
 * Pass `column` to ask about one column in particular.
 */
export function isMissingColumnError(error: unknown, column?: string): boolean {
  const { code, text } = parts(error);
  const missing =
    code === 'PGRST204' ||
    code === '42703' ||
    (text.includes('column') && (text.includes('does not exist') || text.includes('schema cache')));
  if (!missing) return false;
  return column ? text.includes(column.toLowerCase()) : true;
}

/** The second active event bumping into `uq_events_one_active`. */
export function isOneActiveEventError(error: unknown): boolean {
  const { code, text } = parts(error);
  return code === '23505' && text.includes('uq_events_one_active');
}

/** A refused admin write → one plain sentence. Falls back to the database's own words. */
export function explainAdminWriteError(error: unknown): string {
  if (!error) return '';
  if (isAdminRefusal(error)) return ADMIN_REFUSED;
  if (isOneActiveEventError(error)) return ONE_ACTIVE_EVENT;
  if (isMissingColumnError(error)) return NEEDS_SECURE_PAYMENTS_MIGRATION;
  const { message } = parts(error);
  return message || 'Something went wrong saving that. Try again, or reload the page.';
}

/**
 * A price typed into an admin form → dollars rounded to the cent, or `null` when it
 * isn't a price at all (blank, "abc", "-1", "4,75").
 *
 * The old forms did `parseFloat(e.target.value)` straight into the row, so clearing the
 * box sent NaN — JSON turns that into null, so the save either failed with nothing on
 * screen or wiped the price. The forms now keep the last good value when this says
 * null, and say so beside the box. A leading "$" is forgiven because people type it.
 */
export function parseAdminPrice(text: string): number | null {
  const cleaned = text.trim().replace(/^\$/, '').trim();
  if (cleaned === '' || !/^\d*\.?\d*$/.test(cleaned) || cleaned === '.') return null;
  const n = Number(cleaned);
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.round(n * 100) / 100;
}
