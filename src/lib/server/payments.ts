import 'server-only';

/**
 * What Stripe tells us about a payment after the order exists: the fee, what reached the
 * bank, how they paid, and refunds. Written onto `orders` for /admin.
 *
 * Every function here is BEST-EFFORT and never throws. The order is already made and the
 * drink already on the board. A missing fee is a gap in a report, and Stripe sends
 * `charge.updated` later with the same facts, which fills it in.
 *
 * "Fill where still empty" is deliberate. finalizeCheckout() and the webhook can both
 * learn the fee, in either order. Writing only into a NULL means neither one can
 * overwrite the other with an older answer.
 */

import type Stripe from 'stripe';
import type { SupabaseClient } from '@supabase/supabase-js';
import { fromCents } from '@/lib/pricing';
import { logServerError } from './http';

export interface PaymentDetails {
  stripe_fee?: number;
  stripe_net?: number;
  payment_method?: string;
  card_brand?: string | null;
}

/**
 * The reportable facts on a charge. `balance_transaction` has to be expanded (an object,
 * not an id) for the fee. It also may not exist yet in the first seconds after a card
 * payment.
 */
export function paymentDetailsFromCharge(charge: Stripe.Charge | null | undefined): PaymentDetails {
  if (!charge) return {};
  const out: PaymentDetails = {};
  const bt = charge.balance_transaction;
  if (bt && typeof bt === 'object') {
    out.stripe_fee = fromCents(bt.fee);
    out.stripe_net = fromCents(bt.net);
  }
  const pmd = charge.payment_method_details;
  if (pmd) {
    // Apple Pay and Google Pay arrive as type 'card' with a wallet. The wallet is the
    // answer to "how do people pay?", so it wins.
    const wallet = pmd.card?.wallet?.type;
    out.payment_method = wallet ?? pmd.type;
    out.card_brand = pmd.card?.brand ?? null;
  }
  return out;
}

/** Writes the fee/net and method/brand onto the order for this payment, where still empty. */
export async function recordPaymentDetails(
  db: SupabaseClient,
  paymentIntentId: string,
  details: PaymentDetails,
): Promise<void> {
  try {
    if (details.stripe_fee !== undefined) {
      const { error } = await db
        .from('orders')
        .update({ stripe_fee: details.stripe_fee, stripe_net: details.stripe_net })
        .eq('stripe_payment_id', paymentIntentId)
        .is('stripe_fee', null);
      if (error) logServerError('payments.fee', error);
    }
    if (details.payment_method) {
      const { error } = await db
        .from('orders')
        .update({ payment_method: details.payment_method, card_brand: details.card_brand ?? null })
        .eq('stripe_payment_id', paymentIntentId)
        .is('payment_method', null);
      if (error) logServerError('payments.method', error);
    }
  } catch (err) {
    logServerError('payments.details', err);
  }
}

/**
 * A charge's facts, fetching the balance transaction if the event only carried its id.
 * Used by the webhook. A charge event's balance_transaction is a string unless
 * something expanded it.
 */
export async function chargeWithBalance(stripe: Stripe, charge: Stripe.Charge): Promise<Stripe.Charge> {
  if (!charge.balance_transaction || typeof charge.balance_transaction === 'object') return charge;
  try {
    return await stripe.charges.retrieve(charge.id, { expand: ['balance_transaction'] });
  } catch (err) {
    logServerError('payments.charge', err);
    return charge;
  }
}

/** The PaymentIntent id on a charge, whichever form Stripe sent it in. */
export function paymentIntentIdOf(charge: Stripe.Charge): string | null {
  const pi = charge.payment_intent;
  if (!pi) return null;
  return typeof pi === 'string' ? pi : pi.id;
}

/**
 * A refund done in the Stripe dashboard, mirrored onto the order. `amount_refunded` is
 * the running total, so a second partial refund replaces the first figure rather than
 * adding to it. That is what makes a retried webhook harmless.
 */
export async function recordRefund(db: SupabaseClient, charge: Stripe.Charge): Promise<void> {
  const piId = paymentIntentIdOf(charge);
  if (!piId) return;
  try {
    const { error } = await db
      .from('orders')
      .update({ refunded_amount: fromCents(charge.amount_refunded ?? 0), refunded_at: new Date().toISOString() })
      .eq('stripe_payment_id', piId);
    if (error) logServerError('payments.refund', error);
  } catch (err) {
    logServerError('payments.refund', err);
  }
}

/** A declined card: noted on the checkout for whoever is investigating. Status is unchanged. */
export async function noteCheckoutFailure(db: SupabaseClient, pi: Stripe.PaymentIntent): Promise<void> {
  const reason = pi.last_payment_error
    ? `${pi.last_payment_error.code ?? pi.last_payment_error.type ?? 'payment_failed'}: ${pi.last_payment_error.message ?? ''}`
    : 'payment_failed';
  try {
    const { error } = await db
      .from('pending_checkouts')
      .update({ last_error: reason.slice(0, 500) })
      .eq('stripe_payment_intent_id', pi.id)
      .eq('status', 'awaiting_payment');
    if (error) logServerError('payments.failed', error);
  } catch (err) {
    logServerError('payments.failed', err);
  }
}

/** A payment Stripe cancelled. The checkout can never become an order now. */
export async function markCheckoutCancelled(db: SupabaseClient, paymentIntentId: string): Promise<void> {
  try {
    const { error } = await db
      .from('pending_checkouts')
      .update({ status: 'cancelled' })
      .eq('stripe_payment_intent_id', paymentIntentId)
      .in('status', ['awaiting_payment', 'failed']);
    if (error) logServerError('payments.cancelled', error);
  } catch (err) {
    logServerError('payments.cancelled', err);
  }
}
