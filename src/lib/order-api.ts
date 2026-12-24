'use client';

/**
 * The browser's side of placing an order. /checkout, /tablet and the write-in box all
 * go through these two calls; none of them writes to `orders` any more, and none of
 * them decides a price. See src/lib/order-contract.ts for the rule and the shapes.
 *
 *   1. prepareOrder()  — the server prices the order. $0 → it's placed, done.
 *                        Otherwise → a Stripe client secret for exactly the server's total.
 *   2. (the page confirms the card with Stripe.js — the card number never touches us)
 *   3. completeOrder() — the server checks with Stripe that the money really moved, then
 *                        makes the order. Polls briefly, because Stripe's webhook may be
 *                        making the same order at the same moment.
 */

import {
  ORDER_COMPLETE_PATH,
  ORDER_PREPARE_PATH,
  type CompleteOrderResponse,
  type PrepareOrderRequest,
  type PrepareOrderResponse,
} from './order-contract';

const NETWORK_MESSAGE =
  'We couldn’t reach the server — check your connection and try again. You have not been charged.';

/** Never throws. A network failure comes back as an ordinary 'server' error. */
export async function prepareOrder(req: PrepareOrderRequest): Promise<PrepareOrderResponse> {
  try {
    const res = await fetch(ORDER_PREPARE_PATH, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify(req),
    });
    const body = (await res.json().catch(() => null)) as PrepareOrderResponse | null;
    if (body && typeof body === 'object' && 'status' in body) return body;
    return { status: 'error', code: 'server', message: `The server answered ${res.status}. You have not been charged.` };
  } catch {
    return { status: 'error', code: 'server', message: NETWORK_MESSAGE };
  }
}

const COMPLETE_ATTEMPTS = 8;
const COMPLETE_DELAY_MS = 1200;

/**
 * Turns a successful card payment into an order. Never throws.
 *
 * Only call this AFTER Stripe.js reported the payment succeeded. If every attempt fails
 * to reach the server, the answer is `charged_without_order` — because the card has been
 * charged, and the one thing the screen must not do is invite a second payment. Stripe's
 * webhook will still create the order on its own; the barista will see it arrive.
 */
export async function completeOrder(checkoutId: string): Promise<CompleteOrderResponse> {
  let lastPending = false;
  for (let attempt = 0; attempt < COMPLETE_ATTEMPTS; attempt++) {
    if (attempt > 0) await new Promise((r) => setTimeout(r, COMPLETE_DELAY_MS));
    try {
      const res = await fetch(ORDER_COMPLETE_PATH, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ checkout_id: checkoutId }),
      });
      const body = (await res.json().catch(() => null)) as CompleteOrderResponse | null;
      if (!body || !('status' in body)) continue;
      if (body.status === 'pending') {
        lastPending = true;
        continue;
      }
      return body;
    } catch {
      // Church wifi. Try again — the payment is safe either way.
    }
  }
  return {
    status: 'charged_without_order',
    message: lastPending
      ? 'Your payment went through and your order is still being saved. Please show this screen to the barista — do not pay again.'
      : 'Your payment went through but we couldn’t confirm your order. Please show this screen to the barista — do not pay again.',
  };
}

/** The browser's timezone, for opening hours when the server has no SHOP_TIMEZONE. */
export function browserTimeZone(): string | null {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone ?? null;
  } catch {
    return null;
  }
}
