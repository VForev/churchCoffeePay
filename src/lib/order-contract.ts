/**
 * The contract between a screen that places an order (/checkout, /tablet, the write-in
 * box) and the server that actually makes it.
 *
 * The rule this whole file exists to serve:
 *
 *   THE BROWSER NEVER DECIDES WHAT ANYTHING COSTS, AND NEVER CREATES AN ORDER.
 *
 * It says what drinks it wants (ids, add-in ids, quantities) and which code was typed.
 * The server reads every price from the database itself, works the total out with
 * src/lib/pricing.ts, and then either
 *
 *   - makes the order straight away, if it comes to $0 (a free event, a 100% code), or
 *   - asks Stripe for exactly that amount and makes the order only once Stripe says the
 *     card was charged — from the phone's "complete" call or from Stripe's webhook,
 *     whichever arrives first. Both can arrive; there is still only one order.
 *
 * `expected_total_cents` is what the screen showed. If the server's total differs
 * (an admin switched an event off a minute ago) nothing is charged: the reply is
 * `price_changed` with the real total, and the customer taps again having seen it.
 *
 * Pure types and constants — safe to import from a client component or a route.
 */

import type { PricingMode } from './pricing';

export const ORDER_PREPARE_PATH = '/api/orders/prepare';
export const ORDER_COMPLETE_PATH = '/api/orders/complete';
export const CODE_LOOKUP_PATH = '/api/codes/lookup';
export const STAFF_UNLOCK_PATH = '/api/staff/unlock';
export const STAFF_STATUS_PATH = '/api/staff/status';

export interface OrderLineRequest {
  menu_item_id: string;
  /** Every add-in on the drink, locked "Included" ones too (the server adds them if not). */
  modifier_ids: string[];
  quantity: number;
  special_instructions?: string | null;
}

export interface PrepareOrderRequest {
  /** 'cart' = drinks from the menu; 'write_in' = the free-text box an unlock code opens. */
  kind: 'cart' | 'write_in';
  /**
   * 'counter' is only honoured from a device unlocked with the staff PIN (when one is
   * set). Anything else is treated as a phone order — see src/lib/server/staff.ts.
   */
  source: 'mobile' | 'counter';
  customer_name: string;
  lines?: OrderLineRequest[];
  /** kind 'write_in' only: what they asked for, in their words. */
  write_in_text?: string;
  /** The code in the "Have a code?" box, if any. */
  coupon_code?: string | null;
  /** The code that opened ordering while the shop is closed, if any (may equal coupon_code). */
  unlock_code?: string | null;
  /** Counter only — a phone's donation goes to Pushpay, never through Stripe. */
  donation_cents?: number;
  /** Mobile only: which Place Order button was tapped (the $3 gift metric). */
  giving_intent?: boolean | null;
  /** src/lib/device.ts — only used by the spam limit. */
  device_id?: string | null;
  /** The browser's IANA timezone, used for opening hours only if SHOP_TIMEZONE isn't set. */
  time_zone?: string | null;
  /** What the screen showed. A mismatch charges nothing and returns `price_changed`. */
  expected_total_cents: number;
  /** "Text me when it's ready" — only used when texting is switched on. */
  sms_phone?: string | null;
}

/** What the server worked out. Cents throughout. */
export interface OrderQuote {
  subtotal_cents: number;
  discount_cents: number;
  donation_cents: number;
  total_cents: number;
  /** The same drinks at menu prices, before event pricing and codes. */
  list_subtotal_cents: number;
  lines: { menu_item_id: string; quantity: number; unit_cents: number }[];
  event: { id: string; name: string; mode: PricingMode } | null;
  /** The code that took money off, as the customer typed it (upper-cased). */
  coupon_code: string | null;
  is_priority: boolean;
}

/** Why the server said no. Each one is a correctable stop: nothing was charged. */
export type OrderErrorCode =
  | 'name'            // validateFullName said no
  | 'closed'          // shop closed and no working unlock code
  | 'locked'          // Lock Everything is on
  | 'spam'            // the spam-order limit
  | 'code'            // the code is wrong / expired / used up / not for these drinks
  | 'item'            // a drink or add-in is sold out, hidden, or not a real choice
  | 'empty'           // no drinks
  | 'minimum'         // 1–49¢: too small for a card, not free either
  | 'staff_required'  // 'counter' asked for from a device without the staff PIN
  | 'too_many'        // card-testing / hammering limit on preparing payments
  | 'not_configured'  // a server env var or the migration is missing
  | 'server';         // anything else

export type PrepareOrderResponse =
  | { status: 'placed'; order_id: string; quote: OrderQuote }
  | { status: 'payment_required'; checkout_id: string; client_secret: string; quote: OrderQuote }
  | { status: 'price_changed'; quote: OrderQuote; message: string }
  | { status: 'error'; code: OrderErrorCode; message: string; field?: 'name' | 'code' | 'phone' };

export interface CompleteOrderRequest {
  checkout_id: string;
}

export type CompleteOrderResponse =
  | { status: 'placed'; order_id: string }
  /** Stripe hasn't confirmed yet, or the webhook is mid-way through making it. Ask again. */
  | { status: 'pending' }
  /** The card was not charged (declined, cancelled). Safe to try again. */
  | { status: 'not_paid'; message: string }
  /**
   * The card WAS charged and the order could not be made. Show the barista; do not let
   * them pay again. Stripe's webhook keeps retrying in the background.
   */
  | { status: 'charged_without_order'; message: string };

/** The answer about ONE code. The server never lists codes. */
export interface CodeLookupResponse {
  ok: boolean;
  error?: string;
  /** The code row, if it does a discount and/or priority (shape of `Coupon`). */
  coupon?: import('@/types').Coupon | null;
  /** If the code opens ordering while closed (shape of `AccessUnlock`). */
  unlock?: import('./access-code').AccessUnlock | null;
}

export interface StaffStatusResponse {
  /** A STAFF_PIN is set on the server, so counter orders need this device unlocked. */
  required: boolean;
  unlocked: boolean;
}
