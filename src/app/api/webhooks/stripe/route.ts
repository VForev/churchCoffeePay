/**
 * POST /api/webhooks/stripe — Stripe telling us, in the background, what happened to a
 * payment.
 *
 * This is the backstop that makes "the phone lost signal right after paying" harmless.
 * The phone normally finishes its own order (/api/orders/complete). If it never gets
 * there, `payment_intent.succeeded` arrives here and finishes it instead, with the same
 * function, so there's still exactly one order. If making the order fails, this answers
 * 500, and Stripe retries for up to three days until it works.
 *
 * Register in Stripe → Developers → Webhooks: https://<your-domain>/api/webhooks/stripe
 * Events: payment_intent.succeeded, payment_intent.payment_failed,
 *         payment_intent.canceled, charge.refunded, charge.succeeded, charge.updated
 *
 * The signature is checked against the RAW body with STRIPE_WEBHOOK_SECRET. Anything
 * that fails it is refused before it's read, because otherwise anyone could post
 * "payment succeeded" here.
 */

import type { NextRequest } from 'next/server';
import type Stripe from 'stripe';
import { finalizeCheckout } from '@/lib/server/orders';
import { getStripe } from '@/lib/server/stripe';
import { getDb } from '@/lib/server/db';
import {
  chargeWithBalance,
  markCheckoutCancelled,
  noteCheckoutFailure,
  paymentDetailsFromCharge,
  paymentIntentIdOf,
  recordPaymentDetails,
  recordRefund,
} from '@/lib/server/payments';
import { json, logServerError } from '@/lib/server/http';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * When the phone is finishing the same order at the same moment, the webhook's claim
 * loses and the answer is 'pending'. Waiting a few seconds is better than bouncing the
 * event: it's usually done by then, and Stripe's next retry could be an hour away. Kept
 * short, because a Netlify function has about ten seconds to answer.
 */
const PENDING_RETRIES = 2;
const PENDING_DELAY_MS = 1500;

export async function POST(req: NextRequest) {
  const secret = process.env.STRIPE_WEBHOOK_SECRET;
  const signature = req.headers.get('stripe-signature');
  if (!secret) {
    console.error('[webhook] STRIPE_WEBHOOK_SECRET is not set — refusing every webhook.');
    return json({ error: 'Webhook not configured' }, 500);
  }
  if (!signature) return json({ error: 'Missing signature' }, 400);

  const raw = await req.text();
  let stripe: Stripe;
  let event: Stripe.Event;
  try {
    stripe = getStripe();
    event = stripe.webhooks.constructEvent(raw, signature, secret);
  } catch (err) {
    logServerError('webhook.verify', err);
    return json({ error: 'Invalid signature' }, 400);
  }

  try {
    switch (event.type) {
      case 'payment_intent.succeeded': {
        const pi = event.data.object as Stripe.PaymentIntent;
        const checkoutId = pi.metadata?.checkout_id;
        // A payment this app didn't start (an invoice, a dashboard charge) has no checkout.
        if (!checkoutId) break;
        let result = await finalizeCheckout(checkoutId);
        for (let i = 0; i < PENDING_RETRIES && result.status === 'pending'; i++) {
          await new Promise((r) => setTimeout(r, PENDING_DELAY_MS));
          result = await finalizeCheckout(checkoutId);
        }
        if (result.status === 'charged_without_order' || result.status === 'pending') {
          // Not done, and the money has moved. A 500 makes Stripe send this again later.
          console.error(`[webhook] checkout ${checkoutId} (${pi.id}) not finished: ${result.status}`);
          return json({ error: 'Order not created yet' }, 500);
        }
        if (result.status === 'not_paid') {
          console.error(`[webhook] checkout ${checkoutId} (${pi.id}) succeeded at Stripe but finalize said not_paid`);
        }
        break;
      }

      case 'payment_intent.payment_failed': {
        await noteCheckoutFailure(getDb(), event.data.object as Stripe.PaymentIntent);
        break;
      }

      case 'payment_intent.canceled': {
        await markCheckoutCancelled(getDb(), (event.data.object as Stripe.PaymentIntent).id);
        break;
      }

      case 'charge.refunded': {
        await recordRefund(getDb(), event.data.object as Stripe.Charge);
        break;
      }

      case 'charge.succeeded':
      case 'charge.updated': {
        // The fee usually isn't known in the first second, so finalize can't always
        // record it. charge.updated arrives once the balance transaction exists.
        const charge = event.data.object as Stripe.Charge;
        const piId = paymentIntentIdOf(charge);
        if (!piId) break;
        const full = await chargeWithBalance(stripe, charge);
        await recordPaymentDetails(getDb(), piId, paymentDetailsFromCharge(full));
        break;
      }

      default:
        // Anything else is acknowledged and ignored. Answering 200 stops Stripe retrying it.
        break;
    }
  } catch (err) {
    // An unexpected failure: let Stripe retry. Handlers above are idempotent.
    logServerError(`webhook.${event.type}`, err);
    return json({ error: 'Webhook handler failed' }, 500);
  }

  return json({ received: true }, 200);
}
