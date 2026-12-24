'use client';

import { useState, useEffect } from 'react';
import { useRouter } from 'next/navigation';
import { Elements, CardElement, useStripe, useElements } from '@stripe/react-stripe-js';
import type { StripeCardElementOptions } from '@stripe/stripe-js';
import { stripePromise } from '@/lib/stripe';
import { supabase } from '@/lib/supabase';
import { describeCode, isUnlockOnly, lookupCode } from '@/lib/codes';
import { useSubmitLock, type SubmitOutcome } from '@/lib/submit-lock';
import { getDeviceId } from '@/lib/device';
import { rememberMyOrder } from '@/lib/my-order';
import { browserTimeZone, completeOrder, prepareOrder } from '@/lib/order-api';
import { fetchEventPricing, subscribeEventPricing } from '@/lib/event-pricing';
import { formatCents } from '@/lib/pricing';
import { cartStore } from '@/lib/cart-store';
import { useCart } from '@/lib/hooks';
import {
  fetchShopConfig,
  getShopStatus,
  canOrderNow,
  DEFAULT_SETTINGS,
} from '@/lib/shop';
import {
  getActiveUnlock,
  setActiveUnlock,
  verifyAccessCode,
  clearActiveUnlock,
  unlockAllowsCategory,
  type AccessUnlock,
} from '@/lib/access-code';
import { fetchSmsEnabled, phoneError, wantsReadyText } from '@/lib/sms';
import ReadyTextOptIn, { READY_TEXT_PHONE_ID } from '@/components/ReadyTextOptIn';
import Button from '@/components/ui/Button';
import Input from '@/components/ui/Input';
import Card from '@/components/ui/Card';
import { ClosedNotice, ORDER_CODE_BOX_ID } from '@/components/ShopBanner';
import { COFFEE_GIFT_AMOUNT } from '@/lib/giving';
import { validateFullName, MAX_NAME_LENGTH } from '@/lib/profanity';
import type { CartState, MenuItem, Modifier, ShopSettings, OrderingHours } from '@/types';

/** Stable handle for the name box, so a validation failure can scroll it back into view. */
const NAME_INPUT_ID = 'customer-name';
/** Same, for the card box. */
const CARD_BOX_ID = 'card-details';

/**
 * The card was charged and the order still didn't save.
 *
 * Thrown rather than returned so it can't be mistaken for an ordinary failure: an
 * ordinary failure puts the buttons back, and putting the buttons back here invites
 * someone whose money has already gone to pay a second time for the same coffee. The
 * only fix is a person at the counter, so the buttons stay down and the screen says so.
 *
 * Much rarer than it used to be — the server now makes the order from Stripe's own
 * webhook too, so a phone that dropped off the wifi mid-payment still gets its order —
 * but when the server can't confirm it, this is still the only honest screen.
 */
class ChargedWithoutOrderError extends Error {}

/**
 * The card box's colours. Stripe draws it in its own iframe, which can't see our CSS
 * variables, so the theme's current text colours are read off the page and handed to
 * Stripe as plain values — that's what keeps the card number readable on a dark scheme.
 * Read when the box is ready (not at first render) so the saved theme has been painted
 * by then. Nothing here is a hard-coded colour: a variable that can't be read leaves
 * Stripe's own default in place.
 */
const CARD_BASE_STYLE: StripeCardElementOptions['style'] = {
  base: { fontSize: '16px', fontFamily: 'Nunito, sans-serif' },
};

function themedCardStyle(): StripeCardElementOptions['style'] {
  const css = getComputedStyle(document.documentElement);
  const read = (name: string) => css.getPropertyValue(name).trim() || undefined;
  const text = read('--color-text');
  const light = read('--color-text-light');
  const danger = read('--color-danger');
  return {
    base: {
      ...CARD_BASE_STYLE?.base,
      ...(text && { color: text, iconColor: text }),
      ...(light && { '::placeholder': { color: light } }),
    },
    ...(danger && { invalid: { color: danger, iconColor: danger } }),
  };
}

function CheckoutForm() {
  const router = useRouter();
  const cart = useCart();
  const stripe = useStripe();
  const elements = useElements();
  const [couponCode, setCouponCode] = useState('');
  const [couponError, setCouponError] = useState('');
  const [couponLoading, setCouponLoading] = useState(false);
  const [couponNote, setCouponNote] = useState('');
  const [processing, setProcessing] = useState(false);
  /**
   * One tap, one order. `processing` only changes what the button says; this is what
   * makes a second tap a no-op, because it is set synchronously inside the tap rather
   * than a render later. See src/lib/submit-lock.ts for the incident behind it.
   */
  const submitLock = useSubmitLock();
  /** Set once and never cleared — see ChargedWithoutOrderError. */
  const [chargedWithoutOrder, setChargedWithoutOrder] = useState(false);
  const [error, setError] = useState('');
  const [nameError, setNameError] = useState('');
  const [queueWait, setQueueWait] = useState<number | null>(null);
  /** Stripe's own "is the card box filled in" — checked before the server is even asked. */
  const [cardComplete, setCardComplete] = useState(false);
  const [cardError, setCardError] = useState('');

  const [settings, setSettings] = useState<ShopSettings>(DEFAULT_SETTINGS);
  const [hours, setHours] = useState<OrderingHours[]>([]);
  const [configLoaded, setConfigLoaded] = useState(false);

  // "Text me when it's ready" — shown only when texting is live on the server AND
  // switched on at /admin/settings. Typing a number is the opt-in; blank means no text.
  const [smsEnabled, setSmsEnabled] = useState(false);
  const [textPhone, setTextPhone] = useState('');
  const [textPhoneError, setTextPhoneError] = useState('');
  const showTextBox = smsEnabled && settings.sms_enabled;

  const status = getShopStatus(settings, hours);
  // Carried over from the menu page in memory — survives the menu → checkout hop, but a
  // page restart wipes it (see access-code.ts), which is what re-asks for the code.
  const [unlock, setUnlock] = useState<AccessUnlock | null>(() => getActiveUnlock());
  const isFreeOrder = cart.total_cents === 0;
  const cartItemCount = cart.items.reduce((sum, item) => sum + item.quantity, 0);

  useEffect(() => {
    let cancelled = false;

    async function load() {
      const [config, { data: activeOrders }, pricing] = await Promise.all([
        fetchShopConfig(),
        supabase
          .from('orders')
          .select('id')
          .in('status', ['pending', 'in_progress'])
          .is('archived_at', null),
        fetchEventPricing(),
      ]);
      if (cancelled) return;

      // Re-price the cart under the event running NOW, not the one that was running
      // when the drinks went in. A cart built at a free event that has since ended
      // would otherwise read $0 here — the server would then refuse it as a price
      // change, which is correct but a worse first impression than the right number.
      cartStore.setPricing(pricing);
      setSettings(config.settings);
      setHours(config.hours);
      setConfigLoaded(true);

      if (!activeOrders || activeOrders.length === 0) {
        setQueueWait(0);
        return;
      }

      const { data: items } = await supabase
        .from('order_items')
        .select('quantity')
        .in('order_id', activeOrders.map((o) => o.id));

      if (!cancelled) setQueueWait(items?.reduce((sum, i) => sum + i.quantity, 0) ?? 0);
    }
    load();

    fetchSmsEnabled().then((on) => {
      if (!cancelled) setSmsEnabled(on);
    });

    // An event switched on or off while this page is open re-prices the total on screen.
    // A charge already in flight is unaffected: placeOrder works from its own copy.
    const stopEventPricing = subscribeEventPricing(async () => {
      const pricing = await fetchEventPricing();
      if (!cancelled) cartStore.setPricing(pricing);
    }, 'checkout-event-pricing');

    return () => {
      cancelled = true;
      stopEventPricing();
    };
  }, []);

  // Turning coupons off at /admin/settings only hides the empty code box. A code that's
  // already been typed in stays — it may be the same code that opened the shop and made
  // the order priority, and quietly stripping that is worse than one leftover discount.
  // To stop a code working, switch the code itself off at /admin/coupons.

  /**
   * The code box on the page. One typed code does every job it has: its discount and
   * priority go in the cart, and if it opens ordering that's remembered too, so it still
   * counts if the shop closes before they tap Place Order.
   */
  async function applyCoupon() {
    if (!couponCode.trim()) return;
    setCouponLoading(true);
    setCouponError('');
    setCouponNote('');

    const result = await lookupCode(couponCode);
    setCouponLoading(false);

    if (!result.ok) {
      setCouponError(result.error);
      return;
    }
    if (result.unlock) {
      setActiveUnlock(result.unlock);
      setUnlock(result.unlock);
    }
    if (result.coupon && !isUnlockOnly(result.coupon)) {
      cartStore.applyCoupon(result.coupon);
      setCouponCode('');
    } else {
      // Valid, but there's nothing for it to do while the shop is open.
      setCouponNote('Code accepted — there’s nothing to take off this order.');
    }
  }

  /**
   * One tap, one order. This is the guard; placeOrder() below is the work.
   *
   * `processing` alone was never enough. It is React state, so it disables the buttons a
   * render later — and placeOrder awaits the shop config, the access code and the server
   * before it ever reaches that point. On church wifi that is a second or more in which
   * both buttons are still live, so a customer who tapped three times because nothing
   * appeared to happen placed three separate orders, each a real charge and a real card
   * on the barista board. The ref is written inside the same tap, and is what actually
   * makes the second tap a no-op.
   *
   * On the success path the lock is deliberately NOT released: placeOrder has already
   * called router.push(), and re-enabling a live "Place Order" button behind a route
   * transition is the same hazard wearing a different hat.
   */
  async function handleSubmit(e: React.FormEvent | null, give: boolean) {
    e?.preventDefault();

    await submitLock.run(async (): Promise<SubmitOutcome> => {
      setProcessing(true);
      try {
        // True once the order exists and the browser is navigating away.
        if (await placeOrder(give)) return 'finished';
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Something went wrong');
        // Money moved, the order didn't. Handing the buttons back would let them pay
        // twice for one coffee, so they stay down and the notice below takes their place.
        if (err instanceof ChargedWithoutOrderError) {
          setChargedWithoutOrder(true);
          return 'finished';
        }
      }
      // A correctable stop — a name needing a last initial, a declined card, the shop
      // having closed, a price that changed. Nothing was charged, so the buttons come back.
      setProcessing(false);
      return 'try-again';
    });
  }

  /**
   * Places the order. Returns true once it exists and the browser is navigating away —
   * handleSubmit above reads that to decide whether the buttons come back. Returns
   * false for every correctable stop (nothing was charged). Throws
   * ChargedWithoutOrderError when money moved and no order could be confirmed. Never
   * call this directly: the guard is what keeps one tap to one order.
   *
   * THE SERVER DECIDES THE PRICE AND MAKES THE ORDER (src/lib/order-contract.ts). This
   * page says which drinks, which code, and what total it showed; the server prices it
   * from the database, and either places it at once (free) or hands back a Stripe
   * payment for exactly its own total. The order is written only after Stripe confirms
   * the money moved — by completeOrder() below, or by Stripe's webhook if this phone
   * drops off the wifi first. Everything this page used to do after the charge (drink
   * rows, item count, code uses, inventory) happens on the server in one transaction.
   *
   * `give` is which of the two Place Order buttons was tapped — it does NOT change what
   * the card is charged. The $3 goes to Pushpay, not Stripe, so Stripe only ever sees the
   * drinks and the donation is always 0.
   *
   * The order is placed FIRST and the Pushpay handoff happens after, on the confirmation
   * screen. That ordering is the whole design: Pushpay can only take money on its own
   * site, it refuses to be framed, and `rbu` (its return button) is off on this merchant,
   * so anyone sent there is gone. Once the order exists that costs nothing — sending
   * them there *before* placing it is what used to lose the coffee order.
   */
  async function placeOrder(give: boolean): Promise<boolean> {
    // Nothing is ever added to the card payment here; see above.
    cartStore.setDonation(0);
    // A copy, not the store's own object. This function is long — it awaits the server
    // and Stripe — and the cart can be re-priced underneath it (an event switching on),
    // so the request, the expected total and the wait are all read from this one moment.
    const cart: CartState = { ...cartStore.getState() };
    const needsCard = cart.total_cents > 0;

    // This name goes up on the lobby TV, so it has to pass before we take money. The
    // server checks it again; this is here so the answer is instant.
    const nameCheck = validateFullName(cart.customer_name);
    if (!nameCheck.ok) {
      showNameError(nameCheck.error ?? 'Please enter a valid name');
      return false;
    }
    setNameError('');

    // A mistyped number must be fixed before anything costs money — after the charge
    // there is no screen left to fix it on.
    const wantsText = showTextBox && wantsReadyText(textPhone);
    if (wantsText) {
      const problem = phoneError(textPhone);
      if (problem) {
        showPhoneError(problem);
        return false;
      }
    }
    setTextPhoneError('');

    // Fast, friendly feedback only — the server re-checks every one of these, and it is
    // the one that counts. Re-checked against the live schedule because the shop may
    // have closed while this page sat open.
    const freshConfig = await fetchShopConfig();
    const freshStatus = getShopStatus(freshConfig.settings, freshConfig.hours);

    // A lock beats everything, including a code entered before the lock went on.
    if (freshStatus.isLocked) {
      forgetUnlock(freshConfig);
      setError('Ordering has been closed — your order was not placed.');
      return false;
    }

    if (!freshStatus.isOpen) {
      const active = getActiveUnlock();
      const stillValid = active ? await verifyAccessCode(active.code) : null;
      if (!stillValid) {
        forgetUnlock(freshConfig);
        setError('Ordering just closed — your order was not placed.');
        return false;
      }
      // Keep the latest details (the code's category may have changed).
      setActiveUnlock(stillValid);
      setUnlock(stillValid);
      // A category-limited code (e.g. teas only) can't push anything else through.
      const blocked = cart.items.find(
        (item) => !unlockAllowsCategory(stillValid, item.menu_item.category_id),
      );
      if (blocked) {
        setError(
          stillValid.allowedCategoryName
            ? `Only ${stillValid.allowedCategoryName} can be ordered right now — remove "${blocked.menu_item.name}" to continue.`
            : 'One of your items can’t be ordered right now.',
        );
        return false;
      }
    }

    // Stripe's own check on the card box, before the server is asked to set up a
    // payment. Saves a round trip, and stops a half-typed card counting toward the
    // server's limit on payment attempts.
    if (needsCard) {
      if (!stripe || !elements?.getElement(CardElement)) {
        setError('The card form is still loading — give it a moment and try again.');
        return false;
      }
      if (!cardComplete) {
        const message = cardError || 'Please fill in your card number, expiry date, CVC and ZIP.';
        setError(message);
        document.getElementById(CARD_BOX_ID)?.scrollIntoView({ block: 'center' });
        return false;
      }
    }

    setError('');

    const result = await prepareOrder({
      kind: 'cart',
      source: 'mobile',
      customer_name: cart.customer_name.trim(),
      lines: cart.items.map((item) => ({
        menu_item_id: item.menu_item.id,
        // Locked "Included" add-ins are in selected_modifiers too — the sheet seeds them.
        modifier_ids: item.selected_modifiers.map((m) => m.id),
        quantity: item.quantity,
        special_instructions: item.special_instructions || null,
      })),
      coupon_code: cart.coupon?.code ?? null,
      unlock_code: getActiveUnlock()?.code ?? null,
      giving_intent: give,
      device_id: getDeviceId(),
      time_zone: browserTimeZone(),
      expected_total_cents: cart.total_cents,
      // The raw typed number — the server normalises it again before it's used.
      sms_phone: wantsText ? textPhone.trim() : null,
    });

    switch (result.status) {
      case 'placed':
        // $0 — a free event, a 100% code. Nothing to charge; it's on the board already.
        return finish(result.order_id, cart, give);

      case 'payment_required':
        return payThenComplete(result.client_secret, result.checkout_id, cart, give);

      case 'price_changed':
        // An admin changed something in the minute since this page loaded. Nothing was
        // charged. Re-price the cart so the screen shows the real total, and let them
        // tap again having seen it — the server's message names the new amount.
        await refreshPrices(cart);
        setError(result.message);
        return false;

      case 'error':
        await handleServerError(result, cart);
        return false;
    }
  }

  /**
   * Card → Stripe → order. The card number goes from Stripe's own box to Stripe; it
   * never touches this site or our server.
   */
  async function payThenComplete(
    clientSecret: string,
    checkoutId: string,
    cart: CartState,
    give: boolean,
  ): Promise<boolean> {
    const card = elements?.getElement(CardElement);
    if (!stripe || !card) {
      setError('The card form didn’t load — refresh the page and try again. You have not been charged.');
      return false;
    }

    try {
      const { error: stripeError, paymentIntent } = await stripe.confirmCardPayment(clientSecret, {
        payment_method: { card },
      });
      if (stripeError) {
        // Stripe can report an error about a payment that nevertheless went through
        // (e.g. confirming twice). Only a payment that did NOT go through is a retry.
        const piStatus = stripeError.payment_intent?.status;
        if (piStatus !== 'succeeded' && piStatus !== 'processing') {
          setError(stripeError.message ?? 'Your card was not charged. Please check the details and try again.');
          return false;
        }
      } else if (paymentIntent?.status !== 'succeeded' && paymentIntent?.status !== 'processing') {
        setError('The payment didn’t go through — you have not been charged. Please try again.');
        return false;
      }
    } catch {
      // Stripe.js itself failed (the wifi dropped mid-request). We don't know whether the
      // money moved, so don't guess either way: fall through and ask the server, which
      // asks Stripe. It answers not_paid (safe to retry) or makes the order.
    }

    const done = await completeOrder(checkoutId);
    if (done.status === 'placed') return finish(done.order_id, cart, give);
    if (done.status === 'not_paid') {
      setError(done.message);
      return false;
    }
    // 'charged_without_order' — or 'pending', which completeOrder() never returns (it
    // polls, and turns a payment it can't confirm into charged_without_order). Either
    // way money may have moved: the buttons stay down for good.
    throw new ChargedWithoutOrderError(
      'message' in done
        ? done.message
        : 'Your payment went through and your order is still being saved. Please show this screen to the barista — do not pay again.',
    );
  }

  /** The order exists. Remember it on this phone, empty the cart, go to the confirmation. */
  function finish(orderId: string, cart: CartState, give: boolean): true {
    // The live board pins this to the top of this phone's screen. Nothing else knows
    // which order is theirs.
    rememberMyOrder(orderId);

    const customerName = cart.customer_name.trim();
    const drinks = cart.items.reduce((sum, item) => sum + item.quantity, 0);
    cartStore.clear();
    const estimatedWait = queueWait !== null ? queueWait + drinks : null;
    const waitParam = estimatedWait !== null ? `&wait=${estimatedWait}` : '';
    const giveParam = give ? '&give=1' : '';
    router.push(
      `/checkout/confirmation?name=${encodeURIComponent(customerName)}${waitParam}${giveParam}`,
    );
    return true;
  }

  /**
   * The server said no. Every one of these is a correctable stop with nothing charged;
   * the job here is to put the message where the problem is.
   */
  async function handleServerError(
    result: { code: string; message: string; field?: 'name' | 'code' | 'phone' },
    cart: CartState,
  ) {
    if (result.field === 'name' || result.code === 'name') {
      showNameError(result.message);
      return;
    }
    if (result.field === 'phone') {
      showPhoneError(result.message);
      return;
    }
    if (result.field === 'code' || result.code === 'code') {
      await recheckCodes(cart);
    } else if (result.code === 'closed' || result.code === 'locked') {
      // The shop closed or locked since this page loaded: whatever unlock this phone
      // holds didn't get the order through, so forget it and show the closed notice.
      forgetUnlock(await fetchShopConfig());
    }
    setError(result.message);
  }

  /**
   * The server refused a code. Work out which one — the discount code in the box, or the
   * code that opened ordering — by asking about each again, and take out whichever no
   * longer works, so the next tap isn't refused for the same reason.
   */
  async function recheckCodes(cart: CartState) {
    if (cart.coupon) {
      const check = await lookupCode(cart.coupon.code);
      if (!check.ok) {
        cartStore.removeCoupon();
        setCouponError(check.error);
      }
    }
    const active = getActiveUnlock();
    if (active && active.code !== cart.coupon?.code && !(await verifyAccessCode(active.code))) {
      clearActiveUnlock();
      setUnlock(null);
    }
  }

  /** Fresh prices for the drinks in the cart and the running event — after price_changed. */
  async function refreshPrices(cart: CartState) {
    const itemIds = [...new Set(cart.items.map((i) => i.menu_item.id))];
    const modIds = [...new Set(cart.items.flatMap((i) => i.selected_modifiers.map((m) => m.id)))];
    const [pricing, items, mods] = await Promise.all([
      fetchEventPricing(),
      supabase.from('menu_items').select('*').in('id', itemIds),
      modIds.length > 0
        ? supabase.from('modifiers').select('*').in('id', modIds)
        : Promise.resolve({ data: [] as Modifier[] }),
    ]);
    cartStore.setPricing(pricing);
    cartStore.refreshCatalog((items.data ?? []) as MenuItem[], (mods.data ?? []) as Modifier[]);
  }

  /** A lock, or a code that stopped working: drop the unlock and show the closed notice. */
  function forgetUnlock(config: { settings: ShopSettings; hours: OrderingHours[] }) {
    clearActiveUnlock();
    setUnlock(null);
    setSettings(config.settings);
    setHours(config.hours);
  }

  /**
   * Shown at the button as well as at the field, and the field is scrolled back into
   * view. The name box is at the top of a long phone page and the buttons are at the
   * bottom: an error that only appears up there reads as "the button did nothing",
   * which is exactly how someone ends up tapping Place Order over and over.
   */
  function showNameError(message: string) {
    setNameError(message);
    setError(message);
    document.getElementById(NAME_INPUT_ID)?.scrollIntoView({ block: 'center' });
  }

  /** Same reasoning as showNameError, for the "text me" box. */
  function showPhoneError(message: string) {
    setTextPhoneError(message);
    setError(message);
    document.getElementById(READY_TEXT_PHONE_ID)?.scrollIntoView({ block: 'center' });
  }

  const orderingClosed = configLoaded && !canOrderNow(status, !!unlock);
  // The card box stays mounted while a payment is in flight even if the total drops to
  // $0 underneath it (an event switching on mid-tap) — unmounting it would destroy the
  // very element Stripe is confirming with.
  const showCard =
    !chargedWithoutOrder &&
    !orderingClosed &&
    cart.items.length > 0 &&
    (!isFreeOrder || (processing && cardComplete));

  return (
    <div className="min-h-screen bg-bg">
      <header className="sticky top-0 z-30 border-b border-gray-100 bg-surface">
        <div className="mx-auto flex max-w-xl items-center gap-3 px-4 py-4">
          <button
            onClick={() => router.push('/')}
            className="cursor-pointer text-text-light hover:text-text"
          >
            &larr;
          </button>
          <h1 className="font-heading text-xl font-bold">Place Your Coffee Order</h1>
        </div>
      </header>

      <main className="mx-auto max-w-xl px-4 py-6">
        {orderingClosed && (
          <div className="mb-6">
            <ClosedNotice
              settings={settings}
              status={status}
              onUnlock={setUnlock}
              onCode={cartStore.applyCoupon}
              atCheckout
            />
          </div>
        )}

        {configLoaded && !status.isOpen && !status.isLocked && unlock && (
          <div className="mb-6 rounded-2xl border-2 border-success/40 bg-success/10 px-5 py-4">
            <p className="font-heading font-bold text-success">
              Ordering unlocked{unlock.label ? ` for ${unlock.label}` : ''} 🔓
            </p>
            {unlock.allowedCategoryName && (
              <p className="mt-1 font-body text-sm text-text-light">
                {unlock.allowedCategoryName} only.
              </p>
            )}
          </div>
        )}

        <form onSubmit={(e) => e.preventDefault()} className="space-y-6">
          <Card>
            <Input
              id={NAME_INPUT_ID}
              label="First & Last Name"
              placeholder="e.g. Sarah K"
              value={cart.customer_name}
              maxLength={MAX_NAME_LENGTH}
              error={nameError}
              onChange={(e) => {
                cartStore.setCustomerName(e.target.value);
                if (nameError) setNameError('');
              }}
              onBlur={(e) => {
                const check = validateFullName(e.target.value);
                if (e.target.value.trim() && !check.ok) setNameError(check.error ?? '');
              }}
              required
            />
            <p className="mt-1.5 font-body text-xs text-text-light">
              A last initial is enough — it&apos;s how we tell two Sarahs apart when we call
              your order.
            </p>
          </Card>

          {showTextBox && (
            <Card>
              <ReadyTextOptIn
                phone={textPhone}
                onPhoneChange={(v) => {
                  setTextPhone(v);
                  if (textPhoneError) setTextPhoneError('');
                }}
                error={textPhoneError}
              />
            </Card>
          )}

          {/* The order is reviewed here and nowhere else. The menu page used to open a
              cart drawer first — a whole screen showing this same list — so this list has
              to be editable, or removing a mis-tapped drink would mean starting over. */}
          <Card>
            <div className="mb-3 flex items-center justify-between">
              <h3 className="font-heading font-bold text-text-dark">Your Drinks</h3>
              <button
                type="button"
                onClick={() => router.push('/')}
                className="cursor-pointer font-accent text-xs font-semibold text-primary hover:underline"
              >
                + Add another
              </button>
            </div>

            {cart.items.length === 0 ? (
              <p className="py-4 text-center font-body text-sm text-text-light">
                Your order is empty — go back to the menu and pick a drink.
              </p>
            ) : (
              <div className="space-y-3">
                {cart.items.map((item) => (
                  <div key={item.id} className="rounded-xl bg-bg p-3">
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <p className="font-heading text-sm font-bold text-text-dark">
                          {item.menu_item.name}
                        </p>
                        {item.selected_modifiers.length > 0 && (
                          <p className="mt-0.5 font-body text-xs text-text-light">
                            {item.selected_modifiers.map((m) => m.name).join(', ')}
                          </p>
                        )}
                        {item.special_instructions && (
                          <p className="mt-0.5 font-body text-xs italic text-warm">
                            &ldquo;{item.special_instructions}&rdquo;
                          </p>
                        )}
                      </div>
                      <span className="shrink-0 font-accent text-sm font-semibold">
                        {formatCents((item.unit_cents ?? 0) * item.quantity, 'Free')}
                      </span>
                    </div>

                    <div className="mt-2 flex items-center justify-between">
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          aria-label={`One fewer ${item.menu_item.name}`}
                          onClick={() => cartStore.updateQuantity(item.id, item.quantity - 1)}
                          className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-full border border-gray-200 bg-surface font-bold hover:bg-gray-50"
                        >
                          &minus;
                        </button>
                        <span className="w-6 text-center font-accent text-sm font-semibold">
                          {item.quantity}
                        </span>
                        <button
                          type="button"
                          aria-label={`One more ${item.menu_item.name}`}
                          onClick={() => cartStore.updateQuantity(item.id, item.quantity + 1)}
                          className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-full border border-gray-200 bg-surface font-bold hover:bg-gray-50"
                        >
                          +
                        </button>
                      </div>
                      <button
                        type="button"
                        onClick={() => cartStore.removeItem(item.id)}
                        className="cursor-pointer font-body text-xs text-danger hover:underline"
                      >
                        Remove
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </Card>

          {/* While closed, the code box lives in the notice at the top — one box, not two. */}
          {!orderingClosed && (settings.coupons_enabled || cart.coupon) && (
          <Card>
            <h3 className="mb-3 font-heading font-bold text-text-dark">Have a Code?</h3>
            {cart.coupon ? (
              <div className="flex items-center justify-between rounded-xl bg-success/5 p-3">
                <div>
                  <span className="font-accent font-semibold text-success">{cart.coupon.code}</span>
                  <span className="ml-2 text-sm text-text-light">
                    {describeCode(cart.coupon, 'customer')}
                  </span>
                  {cart.coupon.is_priority && (
                    <p className="mt-0.5 text-sm font-semibold text-text-dark">
                      ⚡ Your order goes to the front of the line
                    </p>
                  )}
                </div>
                <button
                  type="button"
                  onClick={() => cartStore.removeCoupon()}
                  className="cursor-pointer text-xs text-danger hover:underline"
                >
                  Remove
                </button>
              </div>
            ) : (
              <div className="flex gap-2">
                <Input
                  placeholder="Enter code"
                  value={couponCode}
                  onChange={(e) => {
                    setCouponCode(e.target.value.toUpperCase());
                    setCouponNote('');
                    if (couponError) setCouponError('');
                  }}
                  error={couponError}
                />
                <Button
                  type="button"
                  variant="ghost"
                  onClick={applyCoupon}
                  disabled={couponLoading}
                  className="shrink-0 border border-gray-200"
                >
                  Apply
                </Button>
              </div>
            )}
            {couponNote && <p className="mt-2 text-sm text-success">{couponNote}</p>}
          </Card>
          )}

          {/* Stripe's own box, in Stripe's own iframe — the card number goes straight to
              Stripe and never passes through this site or our server. */}
          {showCard && (
            <Card>
              <h3 className="mb-3 font-heading font-bold text-text-dark">Payment</h3>
              <div
                id={CARD_BOX_ID}
                className="rounded-xl border border-gray-200 p-3 transition-colors focus-within:border-primary"
              >
                <CardElement
                  options={{ style: CARD_BASE_STYLE }}
                  onReady={(el) => el.update({ style: themedCardStyle() })}
                  onChange={(e) => {
                    setCardComplete(e.complete);
                    setCardError(e.error?.message ?? '');
                    if (error && !e.error) setError('');
                  }}
                />
              </div>
              {cardError && <p className="mt-2 font-body text-sm text-danger">{cardError}</p>}
            </Card>
          )}

          <Card>
            <div className="space-y-2">
              <div className="flex justify-between text-sm">
                <span className="text-text-light">Subtotal</span>
                <span className="font-accent">{formatCents(cart.subtotal_cents)}</span>
              </div>
              {cart.discount_cents > 0 && (
                <div className="flex justify-between text-sm text-success">
                  <span>Discount</span>
                  <span className="font-accent">-{formatCents(cart.discount_cents)}</span>
                </div>
              )}
              {cart.donation_cents > 0 && (
                <div className="flex justify-between text-sm">
                  <span className="text-text-light">Coffee &amp; Tea</span>
                  <span className="font-accent">{formatCents(cart.donation_cents)}</span>
                </div>
              )}
              <div className="flex justify-between border-t border-gray-100 pt-2 font-heading text-lg font-bold">
                <span>Total</span>
                <span>{formatCents(cart.total_cents, 'Free')}</span>
              </div>
            </div>
          </Card>

          {queueWait !== null && !orderingClosed && (
            <div className="flex items-center gap-3 rounded-xl border border-primary/10 bg-primary/5 px-4 py-3">
              <span className="text-xl">&#8987;</span>
              <div>
                <p className="font-body text-sm text-text">
                  Estimated wait:{' '}
                  <strong className="font-accent text-primary">
                    ~{queueWait + cartItemCount} min
                  </strong>
                </p>
                <p className="text-xs text-text-light">Based on current queue + your order</p>
              </div>
            </div>
          )}

          {error && <p className="text-center text-sm text-danger">{error}</p>}

          {/* Two ways out of this page, both of which place the order. Both charge the
              card the same amount — the drinks — because the $3 is a Pushpay gift, not a
              Stripe line. The only difference is where the confirmation screen sends them
              next. See src/lib/giving.ts for why the $3 can't happen on this page. */}
          {chargedWithoutOrder ? (
            /* Deliberately a dead end. Every way forward from here charges them twice. */
            <div className="rounded-2xl border-2 border-danger/40 bg-danger/5 px-5 py-4 text-center">
              <p className="font-heading font-bold text-danger">
                Your payment went through, but the order didn&apos;t save
              </p>
              <p className="mt-2 font-body text-sm text-text">
                Please show this screen to the barista at the counter — they can make your
                drink. Don&apos;t pay again.
              </p>
            </div>
          ) : orderingClosed && !status.isLocked ? (
            /* Not a dead button: the code box is at the top of a long phone page, and a
               disabled button down here reads as "broken" to someone who has a code. */
            <Button
              type="button"
              fullWidth
              size="lg"
              variant="ghost"
              className="border-2 border-warning/50"
              onClick={() => {
                const box = document.getElementById(ORDER_CODE_BOX_ID);
                box?.scrollIntoView({ block: 'center' });
                box?.querySelector('input')?.focus();
              }}
            >
              Enter Your Code Above to Order
            </Button>
          ) : orderingClosed ? (
            <Button type="button" fullWidth size="lg" disabled>
              Ordering Is Closed
            </Button>
          ) : (
            <div className="space-y-3">
              <Button
                type="button"
                fullWidth
                size="lg"
                variant="success"
                disabled={processing || cart.items.length === 0}
                onClick={() => handleSubmit(null, true)}
              >
                {processing
                  ? 'Placing your order...'
                  : `☕ Place Order & Give $${COFFEE_GIFT_AMOUNT}`}
              </Button>

              <Button
                type="button"
                fullWidth
                size="lg"
                disabled={processing || cart.items.length === 0}
                onClick={() => handleSubmit(null, false)}
              >
                {processing ? 'Placing your order...' : 'Place Order — No Donation'}
              </Button>

              <p className="text-center font-body text-xs text-text-light">
                {isFreeOrder
                  ? `Your drinks are free either way. The $${COFFEE_GIFT_AMOUNT} goes to the Coffee & Tea Ministry through Pushpay, on the next screen.`
                  : `Your card is charged ${formatCents(cart.total_cents)} for the drinks either way. The $${COFFEE_GIFT_AMOUNT} goes to the Coffee & Tea Ministry through Pushpay, on the next screen.`}
              </p>
              {!isFreeOrder && (
                <p className="text-center font-body text-xs text-text-light">
                  🔒 Card payments are processed securely by Stripe — we never see your card
                  number.
                </p>
              )}
            </div>
          )}

        </form>
      </main>
    </div>
  );
}

export default function CheckoutPage() {
  return (
    <Elements stripe={stripePromise}>
      <CheckoutForm />
    </Elements>
  );
}
