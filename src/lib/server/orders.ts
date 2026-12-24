import 'server-only';

/**
 * Placing an order: the server half of src/lib/order-contract.ts.
 *
 *   THE BROWSER NEVER DECIDES WHAT ANYTHING COSTS, AND NEVER CREATES AN ORDER.
 *
 * prepareOrder() reads the request as untrusted input and re-checks everything the
 * screen already checked: the name, the opening hours, the lock, the codes, every drink
 * and add-in. It then prices the order from the database with src/lib/pricing.ts and
 * does one of three things:
 *
 *   - $0 (a free event, a 100% code, a write-in): makes the order now, through the
 *     `place_order()` database function. Drinks, add-ins, code uses and stock all land
 *     in one transaction.
 *   - more than $0: writes the order it WILL make into `pending_checkouts`, asks Stripe
 *     for exactly that many cents, and hands the phone a client secret. No order exists
 *     yet.
 *   - not what the screen showed: charges nothing and says what the real total is.
 *
 * finalizeCheckout() turns a pending checkout into an order. It runs only once Stripe
 * itself says the payment for exactly that amount succeeded. The phone calls it
 * (/api/orders/complete) and Stripe's webhook calls it. Both usually arrive within a
 * second of each other. Three things keep that to one order:
 *   1. a claim on the checkout row (only one finisher at a time; a claim older than 60s
 *      can be re-taken, so a finisher that crashed can't strand the money),
 *   2. `place_order()` returns the existing order for a Stripe payment it has seen,
 *   3. a unique index on `orders.stripe_payment_id`.
 *
 * The ordering of checks in prepare is the money-safe one. Everything that can refuse
 * an order (name, hours, codes, drinks, price, spam, card-testing) runs BEFORE a
 * PaymentIntent exists. After Stripe takes the money, nothing is allowed to say no. A
 * refusal there would be a charged customer with no drink. That is why paid orders
 * skip the spam trigger (supabase-secure-payments.sql §5) and their codes' max uses
 * are checked here rather than inside place_order().
 */

import type { NextRequest } from 'next/server';
import type Stripe from 'stripe';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Coupon } from '@/types';
import type { AccessUnlock } from '@/lib/access-code';
import type {
  CompleteOrderResponse,
  OrderErrorCode,
  OrderQuote,
  PrepareOrderResponse,
} from '@/lib/order-contract';
import {
  STRIPE_MINIMUM_CENTS,
  formatCents,
  freeReasonFor,
  fromCents,
  priceCart,
  type CartLineInput,
  type CartTotals,
} from '@/lib/pricing';
import { buildItemGroups, validateSelection } from '@/lib/selection';
import { validateFullName } from '@/lib/profanity';
import { getShopStatus, resolveShopTimeZone } from '@/lib/shop-status';
import { SPAM_TRIGGER_MARKER, spamBlockMessage } from '@/lib/spam-limit';
import { unlockCoversCategory } from '@/lib/code-rules';
import { isUuid, parsePrepareRequest, type ParsedPrepareRequest } from '@/lib/order-request';
import { getDb, isMissingFunction, isMissingRelation, ServerNotConfiguredError } from './db';
import { getStripe, stripeSetup } from './stripe';
import { loadCatalog, type Catalog } from './catalog';
import { resolveCode, type ResolvedCode } from './codes';
import { staffAccess } from './staff';
import { hashedClientKey, logServerError } from './http';
import { paymentDetailsFromCharge, recordPaymentDetails } from './payments';
import { attachReadyText } from './sms';

/**
 * Fixed id of the hidden "Custom Order" menu item (supabase-access-codes.sql). The same
 * value as CUSTOM_ORDER_ITEM_ID in src/lib/access-code.ts, which is a 'use client' file
 * the server can't import. A write-in is one of these, with the request as its
 * special instructions.
 */
export const CUSTOM_ORDER_ITEM_ID = 'c0570000-0000-4000-8000-000000000002';

/** The migration everything here depends on, named in every "not set up" message. */
const MIGRATION = 'supabase-secure-payments.sql';

/** A claim on a checkout older than this is presumed dead and can be re-taken. */
const CLAIM_STALE_MS = 60_000;

/** Card-testing brake: unfinished checkouts from one connection in ten minutes. */
const CARD_TEST_WINDOW_MS = 10 * 60_000;
const CARD_TEST_MAX = 12;

export interface PrepareOutcome {
  httpStatus: number;
  body: PrepareOrderResponse;
}

type ErrorField = 'name' | 'code' | 'phone';

function fail(httpStatus: number, code: OrderErrorCode, message: string, field?: ErrorField): PrepareOutcome {
  return { httpStatus, body: field ? { status: 'error', code, message, field } : { status: 'error', code, message } };
}

/** The usual HTTP status for each refusal. The body always says the same thing in words. */
function statusForCode(code: OrderErrorCode): number {
  switch (code) {
    case 'closed':
    case 'locked':
    case 'staff_required':
      return 403;
    case 'item':
      return 409;
    case 'spam':
    case 'too_many':
      return 429;
    case 'not_configured':
      return 503;
    case 'server':
      return 500;
    default:
      return 400;
  }
}

const SERVER_TROUBLE =
  'Something went wrong on our side and your order wasn’t placed. You have not been charged — please try again, or order at the counter.';

/* ──────────────────────────────────────────────────────────────────────────────────
 * PREPARE
 * ────────────────────────────────────────────────────────────────────────────────── */

/**
 * Prices and checks an order, then places it ($0) or starts its card payment. Never
 * throws: anything unexpected comes back as a 'server' error with nothing charged.
 */
export async function prepareOrder(
  body: unknown,
  ctx: { ip: string; cookies: NextRequest['cookies'] },
): Promise<PrepareOutcome> {
  const parsed = parsePrepareRequest(body);
  if (!parsed.ok) {
    // A malformed request is a 400, even though its code is 'server'. It's the
    // request that's wrong, not the server.
    return fail(parsed.code === 'server' ? 400 : statusForCode(parsed.code), parsed.code, parsed.message, parsed.field);
  }
  try {
    return await prepareParsed(parsed.value, ctx);
  } catch (err) {
    if (err instanceof ServerNotConfiguredError) return fail(503, 'not_configured', err.message);
    logServerError('orders.prepare', err);
    return fail(500, 'server', SERVER_TROUBLE);
  }
}

async function prepareParsed(
  r: ParsedPrepareRequest,
  ctx: { ip: string; cookies: NextRequest['cookies'] },
): Promise<PrepareOutcome> {
  const isMobile = r.source === 'mobile';

  // ── Who may say 'counter' ─────────────────────────────────────────────────────────
  if (!isMobile) {
    const access = staffAccess({ cookies: ctx.cookies });
    if (access === 'not_configured') {
      return fail(
        503,
        'not_configured',
        'Counter orders are switched off: STAFF_PIN is set but SESSION_SIGNING_KEY is missing on the server.',
      );
    }
    if (access === 'locked') {
      return fail(403, 'staff_required', 'This device needs the staff PIN before it can take counter orders.');
    }
  }

  // ── The name ──────────────────────────────────────────────────────────────────────
  // validateFullName() is the same check the name box runs. It's run again because the
  // name goes up on the lobby TV, and a request typed by hand never saw the box.
  const nameCheck = validateFullName(r.customer_name);
  if (!nameCheck.ok) return fail(400, 'name', nameCheck.error ?? 'Please enter your name.', 'name');

  const db = getDb();
  const now = new Date();
  const catalog = await loadCatalog(
    db,
    r.kind === 'cart' ? r.lines.map((l) => l.menu_item_id) : [CUSTOM_ORDER_ITEM_ID],
  );

  // ── Open, closed, locked ──────────────────────────────────────────────────────────
  // The tablet never looked at ordering hours and still doesn't: a lock is about the
  // public, not about stopping staff serving someone standing at the counter.
  const timeZone = resolveShopTimeZone(process.env.SHOP_TIMEZONE, r.time_zone);
  const shop = getShopStatus(catalog.settings, catalog.hours, now, timeZone);
  const shopClosed = isMobile && !shop.isOpen;

  if (isMobile && shop.isLocked) {
    return fail(
      403,
      'locked',
      'Ordering is switched off right now, and codes can’t open it. Please see the barista at the counter.',
    );
  }

  // ── Codes ─────────────────────────────────────────────────────────────────────────
  // Each typed code is looked up once, fresh, right now. A code switched off or used up
  // a minute ago stops working on this tap, whatever the phone remembers.
  const lookups = new Map<string, Promise<ResolvedCode>>();
  const lookup = (code: string) => {
    if (!lookups.has(code)) lookups.set(code, resolveCode(db, code, now));
    return lookups.get(code)!;
  };

  // The unlock: what lets this phone order while the shop is closed. It comes from the
  // code that opened the shop, or from the code box if that code opens ordering
  // itself. Counter orders don't need one and never record one (as before).
  let unlock: AccessUnlock | null = null;
  let unlockCoupon: Coupon | null = null;
  let codeFailure: string | null = null;
  if (isMobile) {
    if (r.unlock_code) {
      const res = await lookup(r.unlock_code);
      if (res.ok && res.unlock) {
        unlock = res.unlock;
        unlockCoupon = res.coupon;
      } else if (!res.ok) codeFailure = res.error;
    }
    if (!unlock && r.coupon_code && (shopClosed || r.kind === 'write_in')) {
      const res = await lookup(r.coupon_code);
      if (res.ok && res.unlock) {
        unlock = res.unlock;
        unlockCoupon = res.coupon;
      } else if (!res.ok) codeFailure = codeFailure ?? res.error;
    }
  }

  if (shopClosed && !unlock) {
    const closed = catalog.settings.closed_message || 'Ordering is closed right now.';
    return codeFailure
      ? fail(403, 'closed', `${closed} The code you used isn’t working any more: ${codeFailure}`, 'code')
      : fail(403, 'closed', closed);
  }

  if (r.kind === 'write_in') {
    if (!unlock || !unlock.allowCustomOrder) {
      if (codeFailure) return fail(403, 'code', codeFailure, 'code');
      return fail(403, 'code', 'Writing in your own order needs a code that allows it. Check the code with whoever gave it to you.', 'code');
    }
    if (!catalog.items.has(CUSTOM_ORDER_ITEM_ID)) {
      return fail(
        503,
        'not_configured',
        'Write-in orders aren’t set up: the hidden "Custom Order" item is missing. Run supabase-access-codes.sql in Supabase.',
      );
    }
  }

  // The discount / priority code in the code box. Honoured whenever the code itself is
  // valid — including while coupons are switched off at /admin/settings. That switch only
  // HIDES the empty box (CLAUDE.md, "Coupons On/Off"): a code already in a cart may be the
  // one that opened the shop and made the order priority, and the way to stop a code is
  // to switch the code off at /admin/coupons, which resolveCode() below does honour.
  let applied: Coupon | null = null;
  if (r.kind === 'cart' && r.coupon_code) {
    const res = await lookup(r.coupon_code);
    if (!res.ok) return fail(res.reason === 'unavailable' ? 503 : 400, 'code', res.error, 'code');
    // An unlock-only code adds nothing to the cart (it has no discount and no priority),
    // so it never takes the coupon slot. That's the same rule as the checkout page.
    if (!res.unlockOnly) applied = res.coupon;
  }

  const isPriority = !!applied?.is_priority || !!unlock?.isPriority;

  // ── The drinks ────────────────────────────────────────────────────────────────────
  const inputs: CartLineInput[] = [];
  if (r.kind === 'cart') {
    for (const line of r.lines) {
      const item = catalog.items.get(line.menu_item_id);
      const category = item ? catalog.categories.get(item.category_id) : undefined;
      if (!item || item.id === CUSTOM_ORDER_ITEM_ID || item.is_available === false || !category || category.is_active === false) {
        return fail(409, 'item', 'One of the drinks in your order isn’t on the menu any more. Please remove it and try again.');
      }
      if (item.is_sold_out) {
        return fail(409, 'item', `Sorry — ${item.name} just sold out. Please remove it and try again.`);
      }
      if (shopClosed && !unlockCoversCategory(unlock, item.category_id)) {
        const what = unlock?.allowedCategoryName ? `only ${unlock.allowedCategoryName}` : 'only part of the menu';
        return fail(403, 'closed', `Your code opens ${what} right now. Please remove ${item.name} and try again.`, 'code');
      }
      const groups = buildItemGroups(
        item.id,
        catalog.linkedGroups.get(item.id) ?? [],
        catalog.groups,
        catalog.modifiers,
        catalog.overrides,
      );
      const selection = validateSelection(item.name, groups, line.modifier_ids);
      if (!selection.ok) return fail(409, 'item', selection.error);
      inputs.push({ item, modifiers: selection.modifiers, quantity: line.quantity });
    }
  }

  // ── The money ─────────────────────────────────────────────────────────────────────
  // A donation goes through Stripe only at the counter. A phone's gift goes to Pushpay
  // and never through us, so a phone that sends one is ignored rather than charged.
  const donation = !isMobile && catalog.settings.donations_enabled ? r.donation_cents : 0;
  const totals = priceCart(inputs, catalog.event, r.kind === 'cart' ? applied : null, donation);
  const quote = buildQuote(totals, inputs, catalog, applied, isPriority);

  if (totals.totalCents !== r.expected_total_cents) {
    const what = totals.totalCents === 0 ? 'your order is now free' : `your total is now ${formatCents(totals.totalCents)}`;
    return {
      httpStatus: 409,
      body: {
        status: 'price_changed',
        quote,
        message: `Prices changed since this page loaded — ${what}. Nothing was charged; tap again to place it.`,
      },
    };
  }

  const { order, items } = buildPlaceOrderPayload(r, totals, inputs, catalog, {
    applied,
    unlock,
    shopClosed,
    isPriority,
  });

  // ── $0: place it now ──────────────────────────────────────────────────────────────
  if (totals.totalCents === 0) {
    // A free order's codes have their max uses checked inside place_order(), under a
    // row lock, so two phones can't both take the last use. No money has moved, so
    // refusing there is safe.
    const enforce = [applied, unlockCoupon]
      .filter((c): c is Coupon => !!c && (c.max_uses ?? 0) > 0)
      .map((c) => c.id);
    const { data, error } = await db.rpc('place_order', {
      p_order: { ...order, payment_status: 'free', stripe_payment_id: null, enforce_code_ids: Array.from(new Set(enforce)) },
      p_items: items,
    });
    if (error || !data) return placeOrderRefusal(error, catalog);
    const orderId = String(data);
    await textWhenReady(orderId, r.sms_phone);
    return { httpStatus: 200, body: { status: 'placed', order_id: orderId, quote } };
  }

  // ── 1–49¢: neither free nor chargeable ────────────────────────────────────────────
  if (totals.totalCents < STRIPE_MINIMUM_CENTS) {
    return fail(
      400,
      'minimum',
      `This order comes to ${formatCents(totals.totalCents)}, which is too small to pay by card (the minimum is ${formatCents(STRIPE_MINIMUM_CENTS)}). Add something, or remove the code.`,
    );
  }

  // ── Paid: start the card payment ─────────────────────────────────────────────────
  const setup = stripeSetup();
  if (!setup.ok) return fail(503, 'not_configured', setup.message);

  // The spam limit, BEFORE any money moves. A paid order is exempt from the database
  // trigger (refusing it after the charge would strand the money), so this check is
  // what actually holds the limit for paid phone orders.
  if (isMobile && (await overSpamLimit(db, catalog, r.customer_name, r.device_id, now))) {
    return fail(429, 'spam', spamBlockMessage(catalog.settings));
  }

  // The card-testing brake. Someone with a list of stolen card numbers wants an endpoint
  // that will try each one for a dollar. This counts checkouts from this connection
  // that did NOT end in an order. A whole congregation shares the church wifi's one
  // address, and every customer who actually paid doesn't count against it.
  const clientKey = hashedClientKey(ctx.ip);
  {
    const since = new Date(now.getTime() - CARD_TEST_WINDOW_MS).toISOString();
    const { count, error } = await db
      .from('pending_checkouts')
      .select('id', { count: 'exact', head: true })
      .eq('client_key', clientKey)
      .neq('status', 'completed')
      .gte('created_at', since);
    if (error) {
      if (isMissingRelation(error)) {
        return fail(503, 'not_configured', `Card payments aren’t set up yet: run ${MIGRATION} in Supabase. You have not been charged.`);
      }
      logServerError('orders.card-test-count', error);
    } else if ((count ?? 0) >= CARD_TEST_MAX) {
      return fail(
        429,
        'too_many',
        'Too many card payments were started from this connection in the last few minutes. Please wait ten minutes, or pay at the counter. You have not been charged.',
      );
    }
  }

  // Write down the order we WILL make. The phone number travels in here, not in logs or
  // in Stripe, and it's removed once the order exists.
  const { data: pending, error: pendingError } = await db
    .from('pending_checkouts')
    .insert({
      amount_cents: totals.totalCents,
      order_source: r.source,
      payload: { order: { ...order, payment_status: 'paid' }, items, sms_phone: r.sms_phone },
      client_key: clientKey,
    })
    .select('id')
    .single();
  if (pendingError || !pending) {
    if (isMissingRelation(pendingError)) {
      return fail(503, 'not_configured', `Card payments aren’t set up yet: run ${MIGRATION} in Supabase. You have not been charged.`);
    }
    logServerError('orders.pending-insert', pendingError);
    return fail(500, 'server', SERVER_TROUBLE);
  }
  const checkoutId = (pending as { id: string }).id;

  const stripe = getStripe();
  let intent: Stripe.PaymentIntent;
  try {
    intent = await stripe.paymentIntents.create(
      {
        amount: totals.totalCents,
        currency: 'usd',
        automatic_payment_methods: { enabled: true },
        description: `LOTG Coffee — ${r.customer_name}`,
        metadata: {
          checkout_id: checkoutId,
          order_source: r.source,
          customer_name: r.customer_name.slice(0, 40),
        },
      },
      // One checkout, one payment. A network retry gets the same PaymentIntent back.
      { idempotencyKey: `checkout_${checkoutId}` },
    );
  } catch (err) {
    logServerError('orders.create-intent', err);
    await db
      .from('pending_checkouts')
      .update({ status: 'cancelled', last_error: `create failed: ${(err as Error)?.message ?? ''}`.slice(0, 500) })
      .eq('id', checkoutId);
    const type = (err as { type?: string })?.type;
    if (type === 'StripeAuthenticationError' || type === 'StripePermissionError') {
      return fail(503, 'not_configured', 'Card payments are set up wrong: Stripe refused the server’s key. You have not been charged.');
    }
    return fail(500, 'server', 'We couldn’t start the card payment just now. You have not been charged — please try again.');
  }

  const { error: linkError } = await db
    .from('pending_checkouts')
    .update({ stripe_payment_intent_id: intent.id })
    .eq('id', checkoutId);
  if (linkError || !intent.client_secret) {
    // Without the link, a successful payment couldn't be matched back to this order.
    // So the payment is cancelled before the phone ever sees it.
    logServerError('orders.link-intent', linkError ?? new Error('no client_secret'));
    try {
      await stripe.paymentIntents.cancel(intent.id);
    } catch (err) {
      logServerError('orders.cancel-intent', err);
    }
    await db.from('pending_checkouts').update({ status: 'cancelled' }).eq('id', checkoutId);
    return fail(500, 'server', 'We couldn’t start the card payment just now. You have not been charged — please try again.');
  }

  return {
    httpStatus: 200,
    body: { status: 'payment_required', checkout_id: checkoutId, client_secret: intent.client_secret, quote },
  };
}

function buildQuote(
  totals: CartTotals,
  inputs: CartLineInput[],
  catalog: Catalog,
  applied: Coupon | null,
  isPriority: boolean,
): OrderQuote {
  return {
    subtotal_cents: totals.subtotalCents,
    discount_cents: totals.discountCents,
    donation_cents: totals.donationCents,
    total_cents: totals.totalCents,
    list_subtotal_cents: totals.listSubtotalCents,
    lines: totals.lines.map((l, i) => ({
      menu_item_id: inputs[i].item.id,
      quantity: l.quantity,
      unit_cents: l.unitCents,
    })),
    event: catalog.event ? { id: catalog.event.id, name: catalog.event.name, mode: catalog.event.mode } : null,
    coupon_code: applied?.code ?? null,
    is_priority: isPriority,
  };
}

/**
 * The exact jsonb `place_order()` takes (supabase-secure-payments.sql §6). Dollars here,
 * because the columns are decimal(10,2). Each one is `fromCents()` of a number
 * priceCart() worked out, so the row says to the cent what Stripe is charged.
 */
function buildPlaceOrderPayload(
  r: ParsedPrepareRequest,
  totals: CartTotals,
  inputs: CartLineInput[],
  catalog: Catalog,
  codes: { applied: Coupon | null; unlock: AccessUnlock | null; shopClosed: boolean; isPriority: boolean },
): { order: Record<string, unknown>; items: Record<string, unknown>[] } {
  const { applied, unlock, shopClosed, isPriority } = codes;

  // Who used which code. One row for the code-box code, and one for the code that
  // opened the shop if it's a different code. These are the same rows recordCodeUses()
  // used to write from the browser.
  const codeUses: Record<string, unknown>[] = [];
  if (applied) {
    codeUses.push({
      coupon_id: applied.id,
      code: applied.code,
      unlocked: shopClosed && unlock?.code === applied.code,
      priority: !!applied.is_priority,
      discount_amount: fromCents(totals.discountCents),
    });
  }
  if (unlock && unlock.code !== applied?.code) {
    codeUses.push({
      coupon_id: unlock.couponId,
      code: unlock.code,
      unlocked: shopClosed,
      priority: unlock.isPriority,
      discount_amount: 0,
    });
  }

  const isMobile = r.source === 'mobile';
  const order: Record<string, unknown> = {
    customer_name: r.customer_name,
    subtotal: fromCents(totals.subtotalCents),
    discount_amount: fromCents(totals.discountCents),
    tip_amount: fromCents(totals.donationCents),
    total: fromCents(totals.totalCents),
    coupon_id: applied?.id ?? null,
    event_id: catalog.event?.id ?? null,
    order_source: r.source,
    device_id: isMobile ? r.device_id : null,
    // Only a phone ever sees the two Place Order buttons. null means "never asked", which
    // the dashboard keeps apart from "said no". See src/lib/giving.ts.
    giving_intent: isMobile && r.kind === 'cart' ? r.giving_intent : null,
    is_priority: isPriority,
    pricing_mode: catalog.event?.mode ?? null,
    free_reason: freeReasonFor(totals, { writeIn: r.kind === 'write_in', event: catalog.event }),
    list_subtotal: fromCents(totals.listSubtotalCents),
    code_uses: codeUses,
  };

  const items =
    r.kind === 'write_in'
      ? [
          {
            menu_item_id: CUSTOM_ORDER_ITEM_ID,
            quantity: 1,
            item_price: 0,
            list_price: 0,
            special_instructions: r.write_in_text,
            modifiers: [],
          },
        ]
      : totals.lines.map((l, i) => ({
          menu_item_id: inputs[i].item.id,
          quantity: l.quantity,
          // What ONE of this drink costs, add-ins included, under the running event.
          item_price: fromCents(l.unitCents),
          list_price: fromCents(l.listUnitCents),
          special_instructions: r.lines[i].special_instructions,
          // Each add-in at what it actually cost on this order: $0 at a free event.
          modifiers: l.modifiers.map((m) => ({ modifier_id: m.id, price_adjustment: fromCents(m.cents) })),
        }));

  return { order, items };
}

/** A $0 order that place_order() refused, as words. Nothing was charged on this path. */
function placeOrderRefusal(
  error: { message?: string; code?: string } | null,
  catalog: Catalog,
): PrepareOutcome {
  const message = error?.message ?? '';
  if (message.includes(SPAM_TRIGGER_MARKER)) {
    return fail(429, 'spam', spamBlockMessage(catalog.settings));
  }
  if (message.includes('CODE_UNAVAILABLE')) {
    return fail(
      409,
      'code',
      'That code was just used up or switched off. Remove it and try again — nothing was charged.',
      'code',
    );
  }
  if (isMissingFunction(error)) {
    return fail(503, 'not_configured', `Ordering isn’t finished being set up: run ${MIGRATION} in Supabase.`);
  }
  logServerError('orders.place-free', error ?? new Error('place_order returned no id'));
  return fail(500, 'server', SERVER_TROUBLE);
}

/**
 * "Is this phone, or this name, already over the limit?" This counts exactly the way the
 * trigger does: the same window, the same exclusion of counter and cancelled orders,
 * matched on this device OR this name (lower-cased and trimmed). The recent orders are
 * read and compared here instead of with `ilike`, so a name holding `%` or `_` means
 * only itself.
 *
 * No settings row, or the limit switched off, means no limit, as in the trigger. A
 * failed read lets the order through: a paid order costs the spammer real money, and a
 * database blip must never be why a paying customer can't order.
 */
async function overSpamLimit(
  db: SupabaseClient,
  catalog: Catalog,
  name: string,
  deviceId: string | null,
  now: Date,
): Promise<boolean> {
  const s = catalog.settings;
  if (!catalog.settingsRowFound || s.spam_limit_enabled !== true || !(Number(s.spam_max_orders) > 0)) return false;
  const windowMinutes = Math.max(Number(s.spam_window_minutes) || 10, 1);
  const since = new Date(now.getTime() - windowMinutes * 60_000).toISOString();
  const { data, error } = await db
    .from('orders')
    .select('customer_name, device_id')
    .gte('created_at', since)
    .neq('order_source', 'counter')
    .neq('status', 'cancelled')
    .limit(5000);
  if (error || !data) {
    if (error) logServerError('orders.spam-count', error);
    return false;
  }
  const me = name.trim().toLowerCase();
  const count = (data as { customer_name: string | null; device_id: string | null }[]).filter(
    (o) => (deviceId && o.device_id === deviceId) || (o.customer_name ?? '').trim().toLowerCase() === me,
  ).length;
  return count >= Number(s.spam_max_orders);
}

/** Best-effort "text me when it's ready". A text must never cost anyone their order. */
async function textWhenReady(orderId: string, phone: string | null | undefined): Promise<void> {
  if (!phone) return;
  try {
    await attachReadyText(orderId, phone);
  } catch (err) {
    logServerError('orders.sms', err);
  }
}

/* ──────────────────────────────────────────────────────────────────────────────────
 * FINALIZE
 * ────────────────────────────────────────────────────────────────────────────────── */

interface CheckoutRow {
  id: string;
  status: 'awaiting_payment' | 'processing' | 'completed' | 'failed' | 'cancelled';
  amount_cents: number;
  order_source: string;
  payload: {
    order: Record<string, unknown>;
    items: Record<string, unknown>[];
    sms_phone?: string | null;
  };
  stripe_payment_intent_id: string | null;
  order_id: string | null;
}

const NOT_FOUND: CompleteOrderResponse = {
  status: 'not_paid',
  message: 'We couldn’t find that payment. If your card was charged, please show this screen to the barista.',
};

function chargedWithoutOrder(amountCents: number): CompleteOrderResponse {
  return {
    status: 'charged_without_order',
    message:
      `Your card was charged ${formatCents(amountCents)}, but your order didn’t save. ` +
      `Please show this screen to the barista — do not pay again.`,
  };
}

async function readCheckout(db: SupabaseClient, id: string): Promise<CheckoutRow | null | 'error'> {
  const { data, error } = await db
    .from('pending_checkouts')
    .select('id, status, amount_cents, order_source, payload, stripe_payment_intent_id, order_id')
    .eq('id', id)
    .maybeSingle();
  if (error) {
    logServerError('orders.read-checkout', error);
    return 'error';
  }
  return (data as CheckoutRow | null) ?? null;
}

/**
 * Turns a paid checkout into an order, once Stripe confirms the money moved. It's safe
 * to call any number of times, from the phone and from the webhook at once. Never
 * throws.
 *
 * When unsure, it answers 'pending', never 'not_paid'. 'not_paid' tells the phone it's
 * safe to pay again, so it's only said when Stripe itself says the card wasn't
 * charged. A database or Stripe blip is 'pending', and the phone asks again.
 */
export async function finalizeCheckout(checkoutId: string): Promise<CompleteOrderResponse> {
  if (!isUuid(checkoutId)) return NOT_FOUND;
  try {
    return await finalizeInner(checkoutId.toLowerCase());
  } catch (err) {
    logServerError('orders.finalize', err);
    return { status: 'pending' };
  }
}

async function finalizeInner(checkoutId: string): Promise<CompleteOrderResponse> {
  const db = getDb();
  const row = await readCheckout(db, checkoutId);
  if (row === 'error') return { status: 'pending' };
  if (!row) return NOT_FOUND;
  // Completed means the order was made. order_id can be NULL afterwards only if an admin
  // deleted that order (the foreign key is ON DELETE SET NULL). It's still finished, and
  // must never be made a second time, or Stripe's retries would get a 500 forever.
  if (row.status === 'completed') return { status: 'placed', order_id: row.order_id ?? '' };
  // No PaymentIntent was ever attached, so the phone was never given a way to pay.
  if (!row.stripe_payment_intent_id) {
    return { status: 'not_paid', message: 'This payment was never started. You have not been charged — please try again.' };
  }

  const stripe = getStripe();
  let pi: Stripe.PaymentIntent;
  try {
    pi = await stripe.paymentIntents.retrieve(row.stripe_payment_intent_id, {
      expand: ['latest_charge.balance_transaction'],
    });
  } catch (err) {
    logServerError('orders.retrieve-intent', err);
    return { status: 'pending' };
  }

  // The payment must be the one this checkout created, for exactly this amount. These
  // can only disagree if something is badly wrong, so the details go to the log and the
  // customer goes to the barista.
  const matches =
    pi.id === row.stripe_payment_intent_id &&
    pi.metadata?.checkout_id === row.id &&
    pi.currency === 'usd' &&
    pi.amount === row.amount_cents;

  switch (pi.status) {
    case 'succeeded':
      break;
    case 'processing':
    case 'requires_capture':
      return { status: 'pending' };
    case 'canceled':
      await db
        .from('pending_checkouts')
        .update({ status: 'cancelled' })
        .eq('id', row.id)
        .in('status', ['awaiting_payment', 'failed']);
      return { status: 'not_paid', message: 'This payment was cancelled. You have not been charged — please try again.' };
    default:
      // requires_payment_method (declined), requires_confirmation, requires_action.
      return {
        status: 'not_paid',
        message: pi.last_payment_error?.message
          ? `Your card wasn’t charged: ${pi.last_payment_error.message}`
          : 'Your card wasn’t charged. Please try again.',
      };
  }

  if (!matches || pi.amount_received !== row.amount_cents) {
    console.error(
      `[orders.finalize] payment ${pi.id} does not match checkout ${row.id} ` +
        `(amount ${pi.amount}/${pi.amount_received} vs ${row.amount_cents}, currency ${pi.currency}, ` +
        `metadata ${pi.metadata?.checkout_id ?? 'none'})`,
    );
    await db
      .from('pending_checkouts')
      .update({ status: 'failed', last_error: 'payment does not match checkout' })
      .eq('id', row.id);
    return chargedWithoutOrder(pi.amount_received || row.amount_cents);
  }

  // Claim the checkout, so only one finisher makes the order. A 'cancelled' row is
  // claimable too. It shouldn't exist next to a succeeded payment, but if it does, the
  // money has moved and the order must be made. A claim older than CLAIM_STALE_MS
  // belonged to a finisher that died, and is taken over.
  const staleBefore = new Date(Date.now() - CLAIM_STALE_MS).toISOString();
  const { data: claimed, error: claimError } = await db
    .from('pending_checkouts')
    .update({ status: 'processing', processing_at: new Date().toISOString() })
    .eq('id', row.id)
    .or(
      // The timestamp is double-quoted: it contains '.' and ':', which PostgREST treats as
      // reserved inside or() unless the value is quoted.
      `status.in.(awaiting_payment,failed,cancelled),and(status.eq.processing,or(processing_at.is.null,processing_at.lt."${staleBefore}"))`,
    )
    .select('id');
  if (claimError) {
    logServerError('orders.claim', claimError);
    return { status: 'pending' };
  }
  if (!claimed || claimed.length === 0) {
    // Someone else is making it right now, or just finished.
    const again = await readCheckout(db, row.id);
    if (again !== 'error' && again?.status === 'completed') {
      return { status: 'placed', order_id: again.order_id ?? '' };
    }
    return { status: 'pending' };
  }

  const payload = row.payload;
  const { data: orderData, error: placeError } = await db.rpc('place_order', {
    p_order: { ...payload.order, payment_status: 'paid', stripe_payment_id: pi.id, enforce_code_ids: [] },
    p_items: payload.items,
  });
  if (placeError || !orderData) {
    // The worst case this file exists for: the money has moved and the order didn't
    // save. The row goes back to 'failed', so the next finisher (the webhook retries for
    // days) can try again. The phone is told plainly not to pay twice.
    if (isMissingFunction(placeError)) {
      console.error(`[orders.finalize] place_order() is missing — run ${MIGRATION}. Payment ${pi.id} is waiting.`);
    } else {
      logServerError('orders.place-paid', placeError ?? new Error('place_order returned no id'));
    }
    await db
      .from('pending_checkouts')
      .update({ status: 'failed', last_error: (placeError?.message ?? 'place_order returned no id').slice(0, 500) })
      .eq('id', row.id);
    return chargedWithoutOrder(row.amount_cents);
  }
  const orderId = String(orderData);

  // The order exists. From here on nothing may turn this into a failure.
  const { error: doneError } = await db
    .from('pending_checkouts')
    .update({
      status: 'completed',
      order_id: orderId,
      last_error: null,
      // The phone number has done its job once the order exists. It isn't kept here.
      payload: { ...payload, sms_phone: null },
    })
    .eq('id', row.id);
  if (doneError) logServerError('orders.mark-completed', doneError);

  const charge = typeof pi.latest_charge === 'object' ? pi.latest_charge : null;
  await recordPaymentDetails(db, pi.id, paymentDetailsFromCharge(charge));
  await textWhenReady(orderId, payload.sms_phone);

  return { status: 'placed', order_id: orderId };
}
