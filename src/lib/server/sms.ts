import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';
import { createSupabaseAdmin } from '@/lib/access';
import {
  maskPhone,
  normalizeUsPhone,
  readyMessage,
  redactPhones,
  smsPhoneHash,
  type ReadyTextResult,
} from '@/lib/sms';
import { sendTelnyxSms, telnyxConfigured } from '@/lib/telnyx';

/**
 * The server half of "text me when it's ready": who may be texted, and the one send.
 *
 * Two entry points, and between them they are the only code that touches `order_sms`:
 *
 *   attachReadyText(orderId, phone) — called by the order-creating server (owner A's
 *     /api/orders routes) right after `place_order` has made the order, when the request
 *     carried `sms_phone`. The browser never names an order id here: the id comes from
 *     the order the server itself just created, which is what closes the old hole where
 *     anyone could attach any number to any public order id.
 *
 *   sendReadyText(orderId) — behind POST /api/sms/order-ready, which /barista calls on
 *     Making → Ready.
 *
 * Both are no-ops unless `smsLive()`, and neither ever throws: by the time either runs, the
 * order exists and (on the phone path) the card has been charged. A text is a convenience;
 * losing one is a barista calling a name, losing an order is a customer with no coffee.
 */

/**
 * Is texting live on this server? All three of:
 *
 *   SMS_ENABLED=true     — the deliberate switch. Off until carrier registration is
 *                          approved, so Telnyx keys can sit in Netlify doing nothing.
 *   TELNYX_API_KEY       — the account
 *   TELNYX_FROM_NUMBER   — the registered number
 *
 * Exactly "true": a typo like "ture" or "1" leaves it off, which is the safe direction.
 * The shop's own toggle (shop_settings.sms_enabled) is checked by the pages — this answers
 * only the half the browser can't see for itself.
 */
export function smsLive(): boolean {
  return process.env.SMS_ENABLED === 'true' && telnyxConfigured();
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Sends tried per order before we give up and drop the number. */
export const MAX_SEND_ATTEMPTS = 3;

/** How long any number (or its hash) is kept, whatever happened to the text. */
const KEEP_NUMBERS_MS = 24 * 60 * 60 * 1000;

/**
 * The key for `order_sms.phone_hash`. SESSION_SIGNING_KEY is already a server-only secret
 * in every environment. If it's missing the constant inside smsPhoneHash() is used: the cap
 * still works, the hash is just no longer secret — acceptable, because texting can't go
 * live on a deploy that's missing its other secrets anyway.
 */
function hashKey(): string {
  return process.env.SESSION_SIGNING_KEY ?? '';
}

/** The service-role client, or null (logged) if the server isn't configured for it. */
function adminClient(): SupabaseClient | null {
  try {
    return createSupabaseAdmin();
  } catch {
    console.error('[sms] SUPABASE_SERVICE_ROLE_KEY is not set — texting skipped');
    return null;
  }
}

function errorText(err: unknown): string {
  if (err && typeof err === 'object' && 'message' in err) return String((err as { message: unknown }).message);
  return String(err);
}

/**
 * Store a customer's number against an order they have just placed. Never throws.
 *
 * - First number wins (`on conflict do nothing`). The phone and Stripe's webhook can both
 *   finish the same order (place_order is idempotent per payment); both carry the same
 *   number, and the second call is simply ignored.
 * - The per-number daily cap is a trigger in supabase-sms-notifications.sql. When it
 *   refuses, the order still stands and nobody is texted; the log line says why.
 * - A database that hasn't run the build 2.1 version of that migration has no
 *   `phone_hash` column, so the insert fails and the number isn't stored. That's
 *   deliberate: without the column there is no cap, and no cap means texting stays off.
 */
export async function attachReadyText(orderId: string, phone: string): Promise<void> {
  try {
    if (!smsLive()) return;
    if (typeof orderId !== 'string' || !UUID.test(orderId)) return;
    const e164 = normalizeUsPhone(typeof phone === 'string' ? phone : '');
    if (!e164) return; // the page checks this before charging; a bad number here just means no text
    const phoneHash = await smsPhoneHash(e164, hashKey());
    if (!phoneHash) return;

    const db = adminClient();
    if (!db) return;

    const { error } = await db
      .from('order_sms')
      .upsert(
        { order_id: orderId, phone: e164, phone_hash: phoneHash, status: 'waiting' },
        { onConflict: 'order_id', ignoreDuplicates: true },
      );
    if (!error) return;

    const message = errorText(error);
    if (message.includes('SMS_NUMBER_CAP')) {
      console.warn(`[sms] ${maskPhone(e164)} has hit the daily text cap — order ${orderId} won't be texted`);
    } else if (/phone_hash|order_sms|schema cache|does not exist/i.test(message)) {
      console.error(`[sms] not saved for order ${orderId}: run supabase-sms-notifications.sql (${redactPhones(message)})`);
    } else {
      console.error(`[sms] not saved for order ${orderId}: ${redactPhones(message)}`);
    }
  } catch (err) {
    console.error(`[sms] attachReadyText failed for order ${orderId}: ${redactPhones(errorText(err))}`);
  }
}

/**
 * Keeps the promise on /text-messages: no number outlives its order by more than a day,
 * whether or not the text ever went (cancelled orders, orders never marked Ready, sends
 * that failed three times). Runs opportunistically on every send request instead of on a
 * schedule — the shop has no cron, and the barista board calls this route every time an
 * order goes Ready, so on any morning texting is used it runs dozens of times.
 *
 * The hash goes too: the cap only looks back 24 hours, so an older hash has no job left.
 */
async function wipeOldNumbers(db: SupabaseClient): Promise<void> {
  const cutoff = new Date(Date.now() - KEEP_NUMBERS_MS).toISOString();
  const { error } = await db
    .from('order_sms')
    .update({ phone: null, phone_hash: null })
    .lt('created_at', cutoff)
    .or('phone.not.is.null,phone_hash.not.is.null');
  if (error) console.error(`[sms] could not wipe old numbers: ${redactPhones(errorText(error))}`);
}

interface SmsRow {
  phone: string | null;
  status: 'waiting' | 'sending' | 'sent' | 'failed';
  attempts: number | null;
}

/**
 * Send the "your order is ready" text for one order, at most once. Never throws.
 *
 * Safe to call any number of times, from any number of screens:
 *   - it does nothing unless the order really is Ready in the database;
 *   - the row is CLAIMED before anything is sent, with a compare-and-swap on
 *     (status, attempts) — two barista screens tapping at once send one text, not two;
 *   - once sent, the row is 'sent' and the number is wiped, so a card sent back to Making
 *     and marked Ready again doesn't text a second time;
 *   - a failed send can be retried by marking Ready again, but only MAX_SEND_ATTEMPTS
 *     times in total. After that the number is dropped.
 *
 * The name in the text is the order's `customer_name`, which the server ran through
 * validateFullName when it created the order (build 2.1 — the browser can no longer
 * insert orders), and readyMessage() folds it to plain ASCII and cuts it to 40 characters.
 * Between them, nobody can put their own sentence into a text the church sends.
 *
 * Known gap: the barista board still sets `orders.status` with the public key, so
 * someone could flip an order to Ready early and trigger its one text. That can only ever
 * text the number the customer gave for their own order, once.
 */
export async function sendReadyText(orderId: string): Promise<ReadyTextResult> {
  try {
    if (!smsLive()) return { sent: false };
    if (typeof orderId !== 'string' || !UUID.test(orderId)) return { sent: false };

    const db = adminClient();
    if (!db) return { sent: false };

    await wipeOldNumbers(db);

    const { data: order } = await db
      .from('orders')
      .select('id, status, customer_name')
      .eq('id', orderId)
      .maybeSingle();
    if (!order || order.status !== 'ready') return { sent: false };

    const { data: row, error: rowError } = await db
      .from('order_sms')
      .select('phone, status, attempts')
      .eq('order_id', orderId)
      .maybeSingle<SmsRow>();
    // An error here is most often the migration not having run — which just means nobody
    // can have asked for a text.
    if (rowError || !row || !row.phone) return { sent: false };

    const attempts = row.attempts ?? 0;
    const claimable = row.status === 'waiting' || (row.status === 'failed' && attempts < MAX_SEND_ATTEMPTS);
    if (!claimable) return { sent: false }; // already sent, being sent, or given up on

    // Claim it. The update only matches if nobody else moved the row since we read it.
    const { data: claimed, error: claimError } = await db
      .from('order_sms')
      .update({ status: 'sending', attempts: attempts + 1, last_error: null })
      .eq('order_id', orderId)
      .eq('status', row.status)
      .eq('attempts', attempts)
      .not('phone', 'is', null)
      .select('phone');
    const phone = claimed?.[0]?.phone as string | undefined;
    if (claimError || !phone) return { sent: false };

    const tried = attempts + 1;
    const result = await sendTelnyxSms(phone, readyMessage(order.customer_name ?? ''));

    if (result.ok) {
      const { error: doneError } = await db
        .from('order_sms')
        .update({
          status: 'sent',
          sent_at: new Date().toISOString(),
          telnyx_message_id: result.id,
          phone: null, // done with it — don't keep numbers we no longer need
        })
        .eq('order_id', orderId);
      // The text went; only the bookkeeping failed. The row stays 'sending' (never
      // re-claimed, so no second text) and wipeOldNumbers() removes the number tomorrow.
      if (doneError) console.error(`[sms] order ${orderId}: sent, but could not mark it sent`);
      return { sent: true };
    }

    const givingUp = tried >= MAX_SEND_ATTEMPTS;
    const lastError = redactPhones(result.error).slice(0, 500);
    await db
      .from('order_sms')
      .update({
        status: 'failed',
        last_error: lastError,
        // Keep the number only while there's a retry left to use it for.
        ...(givingUp ? { phone: null } : {}),
      })
      .eq('order_id', orderId);
    console.error(`[sms] order ${orderId}: attempt ${tried} of ${MAX_SEND_ATTEMPTS} failed: ${lastError}`);
    return {
      sent: false,
      error: givingUp ? `${lastError} — gave up after ${MAX_SEND_ATTEMPTS} tries` : lastError,
    };
  } catch (err) {
    console.error(`[sms] sendReadyText failed for order ${orderId}: ${redactPhones(errorText(err))}`);
    return { sent: false };
  }
}
