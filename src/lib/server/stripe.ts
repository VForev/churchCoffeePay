import 'server-only';

/**
 * The server's Stripe client, from STRIPE_SECRET_KEY.
 *
 * Built on first use, never at module load. The old routes did
 * `new Stripe(process.env.STRIPE_SECRET_KEY!)` at the top of the file, so a missing key
 * crashed the module, and every route that imported it, before anything could say why.
 */

import Stripe from 'stripe';
import { checkStripeKeys, type StripeKeyCheck } from '@/lib/stripe-keys';

let client: Stripe | null = null;
let clientKey: string | null = null;

/** Whether card payments can work, and in which mode. See src/lib/stripe-keys.ts. */
export function stripeSetup(): StripeKeyCheck {
  return checkStripeKeys(process.env.STRIPE_SECRET_KEY, process.env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY);
}

/**
 * The Stripe client. Throws if STRIPE_SECRET_KEY is missing. Callers that are about to
 * START a payment check `stripeSetup()` first, which also catches a test/live mismatch.
 * Callers that FINISH one (complete, the webhook) only need the secret key.
 */
export function getStripe(): Stripe {
  const key = process.env.STRIPE_SECRET_KEY?.trim();
  if (!key) throw new Error('STRIPE_SECRET_KEY is not set');
  if (client && clientKey === key) return client;
  // Network retries are safe here. Every PaymentIntent is created with an idempotency
  // key (see orders.ts), so a retried create returns the same payment, not a second one.
  client = new Stripe(key, { maxNetworkRetries: 2 });
  clientKey = key;
  return client;
}
