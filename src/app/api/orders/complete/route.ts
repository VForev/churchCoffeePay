/**
 * POST /api/orders/complete — "Stripe says my card went through; make my order."
 *
 * The phone calls this after Stripe.js confirms the payment, and polls it (see
 * completeOrder() in src/lib/order-api.ts). The server never takes the phone's word for
 * it: finalizeCheckout() asks Stripe directly whether this checkout's payment succeeded
 * for exactly the right amount. The webhook does the same thing in the background, so
 * the order is made even if the phone loses signal right after paying.
 *
 * The HTTP status is always 200 for an answer in the contract's shape. The phone reads
 * the body. A 'pending' or 'charged_without_order' must reach it, not get lost behind an
 * error status.
 */

import type { NextRequest } from 'next/server';
import type { CompleteOrderResponse } from '@/lib/order-contract';
import { finalizeCheckout } from '@/lib/server/orders';
import { json, logServerError, readJsonBody } from '@/lib/server/http';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(req: NextRequest) {
  let checkoutId: unknown;
  try {
    const body = (await readJsonBody(req, 4 * 1024)) as { checkout_id?: unknown } | null;
    checkoutId = body?.checkout_id;
  } catch {
    const reply: CompleteOrderResponse = { status: 'not_paid', message: 'That request didn’t come through right.' };
    return json(reply, 400);
  }
  if (typeof checkoutId !== 'string') {
    const reply: CompleteOrderResponse = { status: 'not_paid', message: 'That request didn’t come through right.' };
    return json(reply, 400);
  }

  try {
    const reply = await finalizeCheckout(checkoutId);
    return json(reply, 200);
  } catch (err) {
    // finalizeCheckout() doesn't throw. If something does, 'pending' is the honest
    // answer: the phone keeps asking, and then sends them to the barista.
    logServerError('api.complete', err);
    const reply: CompleteOrderResponse = { status: 'pending' };
    return json(reply, 200);
  }
}
