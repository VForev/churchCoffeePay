'use client';

/**
 * /tablet — the counter POS. The barista builds the order out loud with the customer,
 * then turns the tablet round for the card.
 *
 * ── What changed in build 2.1, and why ───────────────────────────────────────
 *
 * This page used to price the order itself, ask /api/checkout to charge whatever number
 * it sent, and then write the paid order, its drinks, its add-ins and its code use into
 * the database with the public key. All of that is gone. Now:
 *
 *   - Prices on screen come from src/lib/pricing.ts — the same file the server prices
 *     with — so the total shown is the total that will be asked for. It is a preview;
 *     the server never takes this page's word for it.
 *   - Paying is prepareOrder() → Stripe.js → completeOrder() (src/lib/order-api.ts).
 *     The server works out the total from the database, makes the order straight away
 *     if it's $0, and otherwise makes it only once Stripe confirms the money moved.
 *     This page writes nothing to `orders` at all.
 *   - A counter order needs this device unlocked with the staff PIN, when one is set
 *     (StaffPinGate). The server is what enforces that; the gate just explains it.
 *
 * ── The double charge this page used to allow ────────────────────────────────
 *
 * The old handlePayment had one catch, and it returned 'try-again' for everything —
 * including an order insert that failed AFTER Stripe had taken the money. The Pay button
 * came back live, the barista did the obvious thing, and the customer paid twice.
 *
 * The rule now: once Stripe has said the card was charged (or might have been), there
 * are exactly two endings. The order is placed, or the screen goes to a permanent
 * "charged — don't charge again" state that only a deliberate "Start a new order" gets
 * out of. Only things that happen BEFORE the card is charged — a decline, a price that
 * changed, a name that needs a last initial, the PIN — hand the button back.
 */

import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { Elements, CardElement, useStripe, useElements } from '@stripe/react-stripe-js';
import type { PaymentIntentResult } from '@stripe/stripe-js';
import { stripePromise } from '@/lib/stripe';
import { supabase } from '@/lib/supabase';
import { lookupCode, isUnlockOnly } from '@/lib/codes';
import { useSubmitLock, type SubmitOutcome } from '@/lib/submit-lock';
import ModifierSelector from '@/components/menu/ModifierSelector';
import StaffPinGate, { fetchStaffStatus, lockThisDevice } from '@/components/StaffPinGate';
import ReadyTextOptIn from '@/components/ReadyTextOptIn';
import { fetchItemModifierGroups } from '@/lib/menu';
import { fetchShopConfig, parseDonationPresets, DEFAULT_SETTINGS } from '@/lib/shop';
import { fetchEventPricing, subscribeEventPricing } from '@/lib/event-pricing';
import { prepareOrder, completeOrder, browserTimeZone } from '@/lib/order-api';
import type { OrderErrorCode, PrepareOrderRequest } from '@/lib/order-contract';
import {
  priceCart,
  itemCents,
  listItemCents,
  formatCents,
  toCents,
  STRIPE_MINIMUM_CENTS,
  type EventPricing,
} from '@/lib/pricing';
import { MAX_LINE_QUANTITY, MAX_ORDER_DRINKS, MAX_INSTRUCTIONS_LENGTH } from '@/lib/selection';
import { fetchSmsEnabled, phoneError, wantsReadyText } from '@/lib/sms';
import { validateFullName, MAX_NAME_LENGTH } from '@/lib/profanity';
import { cn, generateId } from '@/lib/utils';
import type { Category, MenuItem, ModifierGroup, Modifier, Coupon, ShopSettings } from '@/types';

// ─── Local cart ───────────────────────────────────────────────────────────────

/**
 * One line of the counter order. Deliberately holds NO price: every price on this page
 * is worked out at render time from the line's drink and add-ins under the running
 * event. That is what makes "an admin switched the event on mid-order" re-price lines
 * already in the cart — there is no stored total to go stale.
 */
interface TabletLine {
  id: string;
  menu_item: MenuItem;
  quantity: number;
  selected_modifiers: Modifier[];
  special_instructions: string;
}

/** What the "charged — don't charge again" screen needs to show, frozen at the tap. */
interface ChargedRecord {
  name: string;
  totalCents: number;
  at: Date;
  drinks: { label: string; mods: string }[];
  message: string;
}

/** What Stripe.js told us about the card. */
type CardVerdict =
  /** Stripe says the money moved (or is moving). From here: placed, or the charged screen. */
  | 'charged'
  /** Stripe says no — declined, bad number, cancelled. Nothing taken; safe to retry. */
  | 'declined'
  /** Neither — a dropped connection mid-confirm, say. Ask the server, which asks Stripe. */
  | 'unknown';

function cardVerdict(result: PaymentIntentResult): CardVerdict {
  const moved = (s: string | undefined) => s === 'succeeded' || s === 'processing';
  if (result.paymentIntent && moved(result.paymentIntent.status)) return 'charged';
  if (result.error) {
    if (moved(result.error.payment_intent?.status)) return 'charged';
    // The two error types Stripe uses for "this card, as typed, was refused". Anything
    // else (api_connection_error, api_error, rate_limit_error…) says nothing certain
    // about the money, so it is not treated as a decline.
    if (result.error.type === 'card_error' || result.error.type === 'validation_error') return 'declined';
  }
  return 'unknown';
}

/** A server message, made sure to say that nothing was charged — the barista's first question. */
function notCharged(message: string): string {
  return /charged/i.test(message) ? message : `${message} Nothing was charged.`;
}

/**
 * Stripe's card box lives in an iframe and can't see our CSS variables, so it is handed
 * the theme's current text colours by value. Read at render on the client; on the
 * server (or before the theme has painted) the Navy defaults stand in.
 */
function themeColour(name: string, fallback: string): string {
  if (typeof window === 'undefined') return fallback;
  const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return /^#[0-9a-f]{3,8}$/i.test(v) ? v : fallback;
}

// ─── Page wrapper ─────────────────────────────────────────────────────────────

export default function TabletPage() {
  return (
    <Elements stripe={stripePromise}>
      <TabletInner />
    </Elements>
  );
}

// ─── Steps ────────────────────────────────────────────────────────────────────

type TabletView = 'order' | 'name' | 'payment' | 'confirmation' | 'charged';

function TabletInner() {
  const stripe = useStripe();
  const elements = useElements();

  // Menu data
  const [categories, setCategories] = useState<Category[]>([]);
  const [menuItems, setMenuItems] = useState<MenuItem[]>([]);
  const [activeCategory, setActiveCategory] = useState<string | null>(null);
  const [eventPricing, setEventPricing] = useState<EventPricing | null>(null);
  const [selectedItem, setSelectedItem] = useState<MenuItem | null>(null);
  const [modifierGroups, setModifierGroups] = useState<ModifierGroup[]>([]);
  const [menuLoading, setMenuLoading] = useState(true);

  // Cart state
  const [cartItems, setCartItems] = useState<TabletLine[]>([]);
  const [customerName, setCustomerName] = useState('');
  const [donationCents, setDonationCents] = useState(0);
  const [coupon, setCoupon] = useState<Coupon | null>(null);
  const [couponCode, setCouponCode] = useState('');
  const [couponError, setCouponError] = useState('');
  const [couponChecking, setCouponChecking] = useState(false);
  const [nameError, setNameError] = useState('');

  // Shop settings (donation label / on-off)
  const [settings, setSettings] = useState<ShopSettings>(DEFAULT_SETTINGS);

  // "Text me when it's ready" — only when the server can text AND the admin switched it on.
  const [smsEnabled, setSmsEnabled] = useState(false);
  const [textPhone, setTextPhone] = useState('');
  const [textPhoneError, setTextPhoneError] = useState('');
  const showTextBox = smsEnabled && !!settings.sms_enabled;

  // Staff PIN. `staffRequired` only decides whether the "Lock this tablet" control shows.
  const [staffRequired, setStaffRequired] = useState(false);
  const [showGate, setShowGate] = useState(false);
  const [gateNote, setGateNote] = useState('');

  // UI state
  const [view, setView] = useState<TabletView>('order');
  const [processing, setProcessing] = useState(false);
  /**
   * One tap, one charge. State only greys the button on the next render, and two taps
   * inside that gap are two payment intents — see src/lib/submit-lock.ts for the
   * incident on /checkout that this is the counter-side twin of.
   */
  const chargeLock = useSubmitLock();
  const [payError, setPayError] = useState('');
  const [confirmedOrderName, setConfirmedOrderName] = useState('');
  const [charged, setCharged] = useState<ChargedRecord | null>(null);
  const [confirmingReset, setConfirmingReset] = useState(false);

  // ── Prices: computed every render, never stored ────────────────────────────

  /**
   * Price each line from the LATEST copy of its drink, so an admin correcting a price
   * mid-shift moves the cart too. A drink that has since been hidden or deleted keeps
   * the copy from when it was added; the server will refuse it by name at Pay time,
   * and `unavailable` below already says so on the line.
   */
  const menuById = useMemo(() => new Map(menuItems.map((m) => [m.id, m])), [menuItems]);
  const currentItem = (line: TabletLine) => menuById.get(line.menu_item.id) ?? line.menu_item;

  const pricedCoupon = settings.coupons_enabled ? coupon : null;
  const effectiveDonation = settings.donations_enabled ? donationCents : 0;
  const totals = priceCart(
    cartItems.map((l) => ({ item: currentItem(l), modifiers: l.selected_modifiers, quantity: l.quantity })),
    eventPricing,
    pricedCoupon,
    effectiveDonation,
  );
  const isFreeOrder = totals.totalCents === 0;
  const belowMinimum = totals.totalCents > 0 && totals.totalCents < STRIPE_MINIMUM_CENTS;
  const totalItemCount = cartItems.reduce((s, i) => s + i.quantity, 0);
  const donationPresets = parseDonationPresets(settings.donation_presets);

  /** Sold out or gone since it went in the cart — shown on the line, refused by the server. */
  function unavailable(line: TabletLine): boolean {
    if (menuLoading) return false;
    const now = menuById.get(line.menu_item.id);
    return !now || !!now.is_sold_out;
  }

  // ── Loading ────────────────────────────────────────────────────────────────

  // Realtime can deliver two pricing refetches out of order; only the newest may land.
  const pricingSeq = useRef(0);
  const loadEventPricing = useCallback(async () => {
    const seq = ++pricingSeq.current;
    const ev = await fetchEventPricing();
    if (seq === pricingSeq.current) setEventPricing(ev);
  }, []);

  const fetchMenu = useCallback(async () => {
    const [catRes, itemRes, config] = await Promise.all([
      supabase.from('categories').select('*').eq('is_active', true).order('display_order'),
      supabase.from('menu_items').select('*').eq('is_available', true).order('display_order'),
      fetchShopConfig(),
      loadEventPricing(),
    ]);
    if (catRes.data) {
      setCategories(catRes.data);
      setActiveCategory((prev) => prev ?? catRes.data[0]?.id ?? null);
    }
    if (itemRes.data) setMenuItems(itemRes.data);
    setSettings(config.settings);
    setMenuLoading(false);
  }, [loadEventPricing]);

  useEffect(() => {
    fetchMenu();

    // Keep the counter in sync when someone marks a drink sold out.
    const channel = supabase
      .channel('tablet-menu')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'menu_items' }, fetchMenu)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'modifiers' }, fetchMenu)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'shop_settings' }, fetchMenu)
      .subscribe();

    // An event switched on or off at /admin/events re-prices this screen within a second,
    // cart included. Its own channel name: the customer menu subscribes to the same
    // tables, and two channels with one name on one socket step on each other.
    const stopPricing = subscribeEventPricing(loadEventPricing, 'tablet-event-pricing');

    return () => {
      supabase.removeChannel(channel);
      stopPricing();
    };
  }, [fetchMenu, loadEventPricing]);

  useEffect(() => {
    fetchSmsEnabled().then(setSmsEnabled);
  }, []);

  // Does this device need the staff PIN? A failed check shows the screen as normal: the
  // server is the real lock, and says `staff_required` at Pay time if it is one.
  useEffect(() => {
    let cancelled = false;
    fetchStaffStatus().then((s) => {
      if (cancelled || !s) return;
      setStaffRequired(s.required);
      if (s.required && !s.unlocked) setShowGate(true);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  // Donations and coupons may be switched off mid-shift.
  useEffect(() => {
    if (!settings.donations_enabled && donationCents > 0) setDonationCents(0);
  }, [settings.donations_enabled, donationCents]);

  useEffect(() => {
    if (!settings.coupons_enabled && coupon) setCoupon(null);
  }, [settings.coupons_enabled, coupon]);

  useEffect(() => {
    if (!selectedItem) return;
    let cancelled = false;

    // Clear first, or the modal flashes the previously-tapped drink's options.
    setModifierGroups([]);

    fetchItemModifierGroups(selectedItem.id).then((groups) => {
      if (!cancelled) setModifierGroups(groups);
    });

    return () => {
      cancelled = true;
    };
  }, [selectedItem]);

  // ── Cart ───────────────────────────────────────────────────────────────────

  function addToCart(modifiers: Modifier[], instructions: string) {
    if (!selectedItem) return;
    if (totalItemCount >= MAX_ORDER_DRINKS) {
      setSelectedItem(null);
      return;
    }
    setCartItems((prev) => [
      ...prev,
      {
        id: generateId(),
        menu_item: selectedItem,
        quantity: 1,
        selected_modifiers: modifiers,
        special_instructions: instructions,
      },
    ]);
    setSelectedItem(null);
  }

  function updateQty(id: string, qty: number) {
    if (qty <= 0) {
      setCartItems((prev) => prev.filter((i) => i.id !== id));
      return;
    }
    setCartItems((prev) =>
      prev.map((item) => {
        if (item.id !== id) return item;
        // The server refuses past these, so the + button stops there instead.
        const others = prev.reduce((s, i) => (i.id === id ? s : s + i.quantity), 0);
        const capped = Math.min(qty, MAX_LINE_QUANTITY, Math.max(1, MAX_ORDER_DRINKS - others));
        return { ...item, quantity: capped };
      }),
    );
  }

  /** The name lands on the public /live screen, so it gets checked before payment. */
  function goToPayment() {
    const check = validateFullName(customerName);
    if (!check.ok) {
      setNameError(check.error ?? 'Please enter a valid name');
      return;
    }
    setNameError('');
    if (showTextBox && wantsReadyText(textPhone)) {
      const problem = phoneError(textPhone);
      if (problem) {
        setTextPhoneError(problem);
        return;
      }
    }
    setTextPhoneError('');
    setPayError('');
    setView('payment');
  }

  /**
   * The code box. Goes through lookupCode() — the server's /api/codes/lookup — because
   * the public key can no longer read the coupons table at all (it used to hand every
   * free and priority code to anyone who asked). The server checks the code again when
   * the order is placed; this is so the barista sees the discount before charging.
   */
  async function applyCoupon() {
    if (!couponCode.trim() || couponChecking) return;
    setCouponError('');
    setCouponChecking(true);
    try {
      const found = await lookupCode(couponCode);
      if (!found.ok) {
        setCouponError(found.error);
        return;
      }
      // An opens-ordering-only code does nothing at the counter: /tablet never looked at
      // opening hours. Saying so beats a cheerful "applied" that changes nothing.
      if (!found.coupon || isUnlockOnly(found.coupon)) {
        setCouponError('That code only opens ordering when the shop is closed — the counter doesn’t need it.');
        return;
      }
      setCoupon(found.coupon);
    } finally {
      setCouponChecking(false);
    }
  }

  // ── Paying ─────────────────────────────────────────────────────────────────

  /** The guard. `placeCounterOrder` is the work — don't call it directly. */
  async function handlePayment() {
    await chargeLock.run(async (): Promise<SubmitOutcome> => {
      setProcessing(true);
      setPayError('');
      const outcome = await placeCounterOrder();
      setProcessing(false);
      return outcome;
    });
  }

  function finishPlaced(name: string): SubmitOutcome {
    setConfirmedOrderName(name);
    setView('confirmation');
    // Held, not released: the Pay button is still mounted for the frame in which the
    // view switches. resetForNextOrder() arms it again for the next customer.
    return 'finished';
  }

  /**
   * Money may have moved and we can't say the order exists. Freeze the screen there.
   * Returning 'finished' holds the lock, and the Pay button isn't on this view at all.
   */
  function enterCharged(record: Omit<ChargedRecord, 'message'>, message: string): SubmitOutcome {
    setCharged({ ...record, message });
    setConfirmingReset(false);
    setView('charged');
    return 'finished';
  }

  /** Every "the server said no" — all of them before any card is charged. */
  function showPrepareError(code: OrderErrorCode, message: string, field?: 'name' | 'code' | 'phone') {
    if (code === 'staff_required') {
      setGateNote('The staff PIN is needed again before this order can be charged. Nothing has been charged.');
      setShowGate(true);
      setPayError(notCharged(message));
      return;
    }
    if (field === 'name' || code === 'name') {
      setNameError(message);
    } else if (field === 'phone') {
      setTextPhoneError(message);
    } else if (field === 'code' || code === 'code') {
      // The code is used up / expired / not for these drinks. Take it off so the total
      // on screen is the real one, and say so — the customer is about to pay that.
      setCoupon(null);
      setCouponError(message);
      setPayError(`${notCharged(message)} The code has been taken off — check the new total with the customer, then tap Pay again.`);
      return;
    } else if (code === 'item') {
      // Something got 86'd while they were ordering. Refresh so the line shows it.
      fetchMenu();
    }
    setPayError(notCharged(message));
  }

  async function placeCounterOrder(): Promise<SubmitOutcome> {
    // Everything below reads this render's values — captured at the tap, so a realtime
    // re-price landing mid-payment can't change what we asked the server for.
    const name = customerName.trim();
    const check = validateFullName(name);
    if (!check.ok) {
      const msg = check.error ?? 'Please enter a valid name';
      setNameError(msg);
      setPayError(`${msg} Go back to fix the name — nothing was charged.`);
      return 'try-again';
    }
    const smsPhone = showTextBox && wantsReadyText(textPhone) ? textPhone.trim() : null;
    if (smsPhone) {
      const problem = phoneError(smsPhone);
      if (problem) {
        setTextPhoneError(problem);
        setPayError(`${problem} Go back to fix it — nothing was charged.`);
        return 'try-again';
      }
    }
    if (cartItems.length === 0) {
      setPayError('There are no drinks in this order.');
      return 'try-again';
    }
    if (belowMinimum) {
      setPayError(`Cards can’t be charged less than ${formatCents(STRIPE_MINIMUM_CENTS)}. Nothing was charged.`);
      return 'try-again';
    }
    // Check the card form is ready BEFORE asking the server for a payment: no point
    // opening a payment we can't take.
    if (!isFreeOrder && (!stripe || !elements || !elements.getElement(CardElement))) {
      setPayError('The card form hasn’t loaded yet — wait a moment, then tap Pay again. Nothing was charged.');
      return 'try-again';
    }

    const record: Omit<ChargedRecord, 'message'> = {
      name,
      totalCents: totals.totalCents,
      at: new Date(),
      drinks: cartItems.map((l) => ({
        label: `${l.quantity}× ${l.menu_item.name}`,
        mods: l.selected_modifiers.map((m) => m.name).join(', '),
      })),
    };

    const request: PrepareOrderRequest = {
      kind: 'cart',
      source: 'counter',
      customer_name: name,
      lines: cartItems.map((l) => ({
        menu_item_id: l.menu_item.id,
        modifier_ids: l.selected_modifiers.map((m) => m.id),
        quantity: l.quantity,
        special_instructions: l.special_instructions.trim().slice(0, MAX_INSTRUCTIONS_LENGTH) || null,
      })),
      coupon_code: pricedCoupon?.code ?? null,
      donation_cents: effectiveDonation,
      time_zone: browserTimeZone(),
      expected_total_cents: totals.totalCents,
      sms_phone: smsPhone,
    };

    /**
     * Where we are relative to the card. Decides what a surprise exception means:
     *   'before' — nothing has been sent to Stripe, so it's an ordinary retry;
     *   'sent'   — the card details went to Stripe and we never heard back properly;
     *   'taken'  — Stripe said the money moved.
     */
    let stage: 'before' | 'sent' | 'taken' = 'before';
    let checkoutId: string | null = null;

    /** After the card: the server checks with Stripe and makes the order. Never throws. */
    const settle = async (id: string, stripeSaidCharged: boolean): Promise<SubmitOutcome> => {
      const done = await completeOrder(id);
      if (done.status === 'placed') return finishPlaced(name);
      // `not_paid` is the server having asked Stripe and been told no money moved. That
      // is only believable when Stripe.js didn't tell us the opposite a moment ago.
      if (done.status === 'not_paid' && !stripeSaidCharged) {
        setPayError(notCharged(done.message));
        return 'try-again';
      }
      return enterCharged(
        record,
        'message' in done && done.message
          ? done.message
          : 'The payment went through but the order couldn’t be confirmed on this screen.',
      );
    };

    try {
      const prep = await prepareOrder(request);

      if (prep.status === 'placed') return finishPlaced(name); // $0 — no card involved.

      if (prep.status === 'price_changed') {
        // Usually an event switched on/off a moment ago. Refresh so the screen shows the
        // server's total, and let the customer see it before they're asked to pay it.
        loadEventPricing();
        fetchMenu();
        setPayError(
          `${notCharged(prep.message)} The total is now ${formatCents(prep.quote.total_cents, 'Free')} — check it with the customer, then tap again.`,
        );
        return 'try-again';
      }

      if (prep.status === 'error') {
        showPrepareError(prep.code, prep.message, prep.field);
        return 'try-again';
      }

      // payment_required
      checkoutId = prep.checkout_id;
      const card = elements?.getElement(CardElement);
      if (!stripe || !card) {
        // Only reachable when the screen thought the order was free and the server
        // didn't — which it reports as price_changed, so in practice never.
        setPayError('This order needs a card, but the card form isn’t showing. Go back and tap Pay again. Nothing was charged.');
        return 'try-again';
      }

      stage = 'sent';
      const result = await stripe.confirmCardPayment(prep.client_secret, { payment_method: { card } });
      const verdict = cardVerdict(result);

      if (verdict === 'declined') {
        setPayError(
          `${result.error?.message ?? 'The card was declined.'} The card was not charged — check the details or try another card.`,
        );
        return 'try-again';
      }

      if (verdict === 'charged') stage = 'taken';
      return await settle(prep.checkout_id, verdict === 'charged');
    } catch (err) {
      if (stage === 'before') {
        setPayError(notCharged(err instanceof Error ? err.message : 'Something went wrong.'));
        return 'try-again';
      }
      // Something threw after the card details left this screen. We can't know from here
      // whether money moved, so ask the server (which asks Stripe) rather than guess.
      if (checkoutId) return await settle(checkoutId, stage === 'taken');
      return enterCharged(record, 'Something went wrong after the card was sent to Stripe.');
    }
  }

  function resetForNextOrder() {
    // A new customer, so the Pay button is armed again. The only place that's true —
    // including after the "charged" screen, which only gets here by a deliberate tap.
    chargeLock.release();
    setCartItems([]);
    setCustomerName('');
    setDonationCents(0);
    setCoupon(null);
    setCouponCode('');
    setCouponError('');
    setNameError('');
    setPayError('');
    setTextPhone('');
    setTextPhoneError('');
    setCharged(null);
    setConfirmingReset(false);
    setView('order');
  }

  async function lockTablet() {
    await lockThisDevice();
    setGateNote('This tablet was locked.');
    setShowGate(true);
  }

  const gate = showGate ? (
    <StaffPinGate
      note={gateNote || undefined}
      onUnlocked={() => {
        setShowGate(false);
        setGateNote('');
        setStaffRequired(true);
      }}
    />
  ) : null;

  // ── Charged, but the order didn't confirm ────────────────────────────────

  if (view === 'charged' && charged) {
    return (
      <div className="min-h-screen bg-bg flex flex-col">
        <header className="bg-danger text-white px-4 py-5 shrink-0">
          <div className="max-w-lg mx-auto">
            <h1 className="text-2xl font-heading font-bold">The card was charged — don&apos;t charge it again</h1>
            <p className="text-sm opacity-90 mt-1">
              {charged.name} · {formatCents(charged.totalCents)} ·{' '}
              {charged.at.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}
            </p>
          </div>
        </header>

        <main className="flex-1 overflow-y-auto">
          <div className="max-w-lg mx-auto px-4 py-8 space-y-5">
            <div className="bg-surface rounded-2xl p-5 shadow-sm space-y-3 font-body text-text">
              <p className="text-lg text-text-dark">
                {charged.name}&apos;s payment went through, but this screen couldn&apos;t confirm the
                order was saved.
              </p>
              <p>
                <strong>It will most likely still appear on the barista board</strong> in a minute
                or two. Stripe tells our server about every payment separately, and the server
                makes the order from that on its own.
              </p>
              <ol className="list-decimal pl-5 space-y-1.5">
                <li>
                  Open the{' '}
                  <a href="/barista" target="_blank" rel="noopener" className="text-primary font-semibold underline">
                    barista board
                  </a>{' '}
                  and look for {charged.name}&apos;s order.
                </li>
                <li>If it&apos;s there, you&apos;re done — make the drinks.</li>
                <li>
                  If it still isn&apos;t there after a few minutes, make the drinks anyway and tell
                  the coffee lead, so the payment can be matched up. <strong>Do not run the card
                  a second time.</strong>
                </li>
              </ol>
              <p className="text-xs text-text-light pt-1">{charged.message}</p>
            </div>

            <div className="bg-surface rounded-2xl p-5 shadow-sm space-y-2">
              <h2 className="font-heading font-bold text-text-dark">What they ordered</h2>
              {charged.drinks.map((d, i) => (
                <div key={i} className="text-sm">
                  <p className="font-body font-semibold">{d.label}</p>
                  {d.mods && <p className="text-xs text-text-light">{d.mods}</p>}
                </div>
              ))}
            </div>

            {confirmingReset ? (
              <div className="space-y-3">
                <button
                  onClick={resetForNextOrder}
                  className="w-full py-5 rounded-2xl font-accent font-bold text-lg bg-primary text-white hover:bg-primary-light cursor-pointer touch-manipulation active:scale-95 transition-all"
                >
                  I&apos;ve checked the board — start a new order
                </button>
                <button
                  onClick={() => setConfirmingReset(false)}
                  className="w-full py-3 rounded-2xl font-accent text-base text-text-light hover:bg-muted cursor-pointer touch-manipulation"
                >
                  Not yet
                </button>
              </div>
            ) : (
              <button
                onClick={() => setConfirmingReset(true)}
                className="w-full py-4 rounded-2xl font-accent font-bold text-lg border-2 border-gray-200 bg-surface text-text-dark hover:bg-muted cursor-pointer touch-manipulation"
              >
                Start a new order
              </button>
            )}
          </div>
        </main>
        {gate}
      </div>
    );
  }

  // ── Step 4: Confirmation ──────────────────────────────────────────────────

  if (view === 'confirmation') {
    return (
      <div className="min-h-screen bg-success flex items-center justify-center p-8">
        <div className="text-center text-white max-w-md">
          <div className="text-8xl mb-6">✓</div>
          <h1 className="text-4xl font-heading font-bold mb-3">Order Placed!</h1>
          <p className="text-xl opacity-90 mb-8">
            {confirmedOrderName}&apos;s order is on its way
          </p>
          <button
            onClick={resetForNextOrder}
            className="bg-white text-success font-accent font-bold px-10 py-5 rounded-2xl text-xl shadow-lg hover:bg-gray-50 cursor-pointer touch-manipulation active:scale-95 transition-all"
          >
            Next Order
          </button>
        </div>
        {gate}
      </div>
    );
  }

  // ── Step 3: Payment (customer pays) ──────────────────────────────────────

  if (view === 'payment') {
    const payDisabled = processing || cartItems.length === 0 || belowMinimum;
    return (
      <div className="min-h-screen bg-bg flex flex-col">
        <header className="bg-primary text-white px-4 py-4 flex items-center gap-4 shrink-0">
          <button
            onClick={() => setView('name')}
            disabled={processing}
            className="w-10 h-10 flex items-center justify-center rounded-xl bg-white/10 hover:bg-white/20 cursor-pointer touch-manipulation disabled:opacity-40 text-xl"
          >
            ←
          </button>
          <div>
            <h1 className="text-xl font-heading font-bold">Payment</h1>
            <p className="text-sm opacity-75">{customerName}</p>
          </div>
        </header>

        <main className="flex-1 overflow-y-auto">
          <div className="max-w-md mx-auto px-4 py-8 space-y-5">
            {/* Order recap */}
            <div className="bg-surface rounded-2xl p-5 shadow-sm space-y-2">
              <h2 className="font-heading font-bold text-text-dark text-lg mb-3">
                Order for {customerName}
              </h2>
              {cartItems.map((item, idx) => (
                <div key={item.id} className="flex justify-between text-sm gap-3">
                  <div className="min-w-0">
                    <p className="font-body font-semibold">
                      {item.quantity}× {item.menu_item.name}
                    </p>
                    {item.selected_modifiers.length > 0 && (
                      <p className="text-xs text-text-light">
                        {item.selected_modifiers.map((m) => m.name).join(', ')}
                      </p>
                    )}
                    {unavailable(item) && (
                      <p className="text-xs font-semibold text-danger">Sold out now — go back and remove it</p>
                    )}
                  </div>
                  <span className="font-accent font-semibold shrink-0">
                    {formatCents(totals.lines[idx]?.lineCents ?? 0, 'Free')}
                  </span>
                </div>
              ))}
              {totals.discountCents > 0 && (
                <div className="flex justify-between text-sm text-success pt-1">
                  <span>Discount ({pricedCoupon?.code})</span>
                  <span className="font-accent">−{formatCents(totals.discountCents)}</span>
                </div>
              )}
              {totals.donationCents > 0 && (
                <div className="flex justify-between text-sm text-text-light pt-1">
                  <span>{settings.donation_label}</span>
                  <span className="font-accent">{formatCents(totals.donationCents)}</span>
                </div>
              )}
              <div className="pt-3 border-t border-gray-100 flex justify-between font-heading font-bold text-2xl">
                <span>Total</span>
                <span>{formatCents(totals.totalCents, 'Free')}</span>
              </div>
            </div>

            {/* Card input */}
            {!isFreeOrder && (
              <div className="bg-surface rounded-2xl p-5 shadow-sm">
                <h3 className="font-heading font-bold text-text-dark mb-4">Enter Card Details</h3>
                <div className="border-2 border-gray-200 rounded-xl p-4 focus-within:border-primary transition-colors">
                  <CardElement
                    options={{
                      style: {
                        base: {
                          fontSize: '18px',
                          fontFamily: 'Nunito, sans-serif',
                          color: themeColour('--color-text', '#54595F'),
                          '::placeholder': { color: themeColour('--color-text-light', '#7A7A7A') },
                        },
                      },
                    }}
                  />
                </div>
              </div>
            )}

            {belowMinimum && (
              <p className="text-text-dark text-sm bg-warning/10 px-4 py-3 rounded-xl">
                Cards can&apos;t be charged less than {formatCents(STRIPE_MINIMUM_CENTS)}. Take the code
                off, or add a donation to bring it up.
              </p>
            )}

            {payError && (
              <p className="text-danger text-sm bg-danger/5 px-4 py-3 rounded-xl">{payError}</p>
            )}

            <button
              onClick={handlePayment}
              disabled={payDisabled}
              className={cn(
                'w-full py-5 rounded-2xl font-accent font-bold text-xl transition-all touch-manipulation',
                payDisabled
                  ? 'bg-gray-100 text-text-light cursor-not-allowed'
                  : 'bg-success text-white hover:bg-success-light cursor-pointer active:scale-95',
              )}
            >
              {processing
                ? 'Processing...'
                : isFreeOrder
                ? 'Place Order — Free!'
                : `Pay ${formatCents(totals.totalCents)}`}
            </button>
          </div>
        </main>
        {gate}
      </div>
    );
  }

  // ── Step 2: Customer name + order review ─────────────────────────────────

  if (view === 'name') {
    return (
      <div className="min-h-screen bg-bg flex flex-col">
        <header className="bg-primary text-white px-4 py-4 flex items-center gap-4 shrink-0">
          <button
            onClick={() => setView('order')}
            className="w-10 h-10 flex items-center justify-center rounded-xl bg-white/10 hover:bg-white/20 cursor-pointer touch-manipulation text-xl"
          >
            ←
          </button>
          <div>
            <h1 className="text-xl font-heading font-bold">Customer Name</h1>
            <p className="text-sm opacity-75">
              {totalItemCount} item{totalItemCount !== 1 ? 's' : ''} ·{' '}
              {formatCents(totals.subtotalCents, 'Free')}
            </p>
          </div>
        </header>

        <main className="flex-1 overflow-y-auto">
          <div className="max-w-lg mx-auto px-4 py-8 space-y-5">
            {/* Order summary + editable quantities */}
            <div className="bg-surface rounded-2xl p-5 shadow-sm space-y-3">
              <h2 className="font-heading font-bold text-text-dark text-lg">Order Summary</h2>
              {cartItems.map((item, idx) => {
                const atLineMax = item.quantity >= MAX_LINE_QUANTITY || totalItemCount >= MAX_ORDER_DRINKS;
                return (
                  <div key={item.id} className="flex items-start justify-between gap-3">
                    <div className="min-w-0 flex-1">
                      <p className="font-body font-semibold text-sm">
                        {item.menu_item.name}
                      </p>
                      {item.selected_modifiers.length > 0 && (
                        <p className="text-xs text-text-light">
                          {item.selected_modifiers.map((m) => m.name).join(', ')}
                        </p>
                      )}
                      {unavailable(item) && (
                        <p className="text-xs font-semibold text-danger">Sold out now — remove it</p>
                      )}
                      <p className="text-sm font-accent font-semibold text-primary mt-0.5">
                        {formatCents(totals.lines[idx]?.lineCents ?? 0, 'Free')}
                      </p>
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0">
                      <button
                        onClick={() => updateQty(item.id, item.quantity - 1)}
                        className="w-8 h-8 rounded-lg border border-gray-200 bg-bg font-bold flex items-center justify-center cursor-pointer hover:bg-gray-100 touch-manipulation"
                      >
                        −
                      </button>
                      <span className="w-6 text-center text-sm font-accent font-bold">{item.quantity}</span>
                      <button
                        onClick={() => updateQty(item.id, item.quantity + 1)}
                        disabled={atLineMax}
                        className="w-8 h-8 rounded-lg border border-gray-200 bg-bg font-bold flex items-center justify-center cursor-pointer hover:bg-gray-100 touch-manipulation disabled:opacity-40 disabled:cursor-not-allowed"
                      >
                        +
                      </button>
                    </div>
                  </div>
                );
              })}

              {/* Coupon — hidden when the admin turns coupons off */}
              {settings.coupons_enabled && (
              <div className="pt-3 border-t border-gray-100">
                {coupon ? (
                  <div className="flex items-center justify-between text-sm">
                    <span className="text-success font-accent font-semibold">{coupon.code} applied{coupon.is_priority && ' · ⚡ Priority'}</span>
                    <button onClick={() => setCoupon(null)} className="text-xs text-danger cursor-pointer hover:underline">Remove</button>
                  </div>
                ) : (
                  <div className="flex gap-2">
                    <input
                      type="text"
                      placeholder="Coupon or priority code"
                      value={couponCode}
                      onChange={(e) => { setCouponCode(e.target.value.toUpperCase()); setCouponError(''); }}
                      onKeyDown={(e) => e.key === 'Enter' && applyCoupon()}
                      className="flex-1 px-3 py-2.5 rounded-xl border border-gray-200 text-sm font-body focus:outline-none focus:border-primary min-w-0"
                    />
                    <button
                      onClick={applyCoupon}
                      disabled={couponChecking}
                      className="px-4 py-2.5 rounded-xl border border-gray-200 text-sm font-accent hover:bg-gray-50 cursor-pointer shrink-0 disabled:opacity-50"
                    >
                      {couponChecking ? 'Checking…' : 'Apply'}
                    </button>
                  </div>
                )}
                {couponError && <p className="text-xs text-danger mt-1">{couponError}</p>}
              </div>
              )}

              {/* Donation — hidden when the admin turns donations off */}
              {settings.donations_enabled && (
                <div>
                  <p className="mb-2 font-body text-sm text-text-light">
                    {settings.donation_label} (optional)
                  </p>
                  <div className="flex flex-wrap items-center gap-2">
                    {donationPresets.map((amount) => {
                      const cents = toCents(amount);
                      return (
                        <button
                          key={amount}
                          type="button"
                          onClick={() => setDonationCents(donationCents === cents ? 0 : cents)}
                          className={cn(
                            'cursor-pointer touch-manipulation rounded-xl border-2 px-4 py-2.5 font-accent text-sm font-bold transition-all active:scale-95',
                            donationCents === cents
                              ? 'border-success bg-success text-white'
                              : 'border-gray-200 bg-surface text-text hover:border-success/40',
                          )}
                        >
                          {formatCents(cents)}
                        </button>
                      );
                    })}
                    <input
                      type="number"
                      min="0"
                      step="0.50"
                      placeholder="Other"
                      value={donationCents ? donationCents / 100 : ''}
                      onChange={(e) => setDonationCents(Math.max(0, toCents(parseFloat(e.target.value) || 0)))}
                      className="w-28 rounded-xl border border-gray-200 px-3 py-2.5 font-body text-sm focus:border-primary focus:outline-none"
                    />
                  </div>
                </div>
              )}

              {/* Total */}
              <div className="pt-3 border-t border-gray-100 flex justify-between font-heading font-bold text-xl">
                <span>Total</span>
                <span>{formatCents(totals.totalCents, 'Free')}</span>
              </div>
            </div>

            {/* Name input */}
            <div className="bg-surface rounded-2xl p-5 shadow-sm">
              <label className="block font-heading font-bold text-text-dark text-lg mb-1">
                Customer&apos;s first &amp; last name
              </label>
              <p className="mb-3 font-body text-sm text-text-light">
                A last initial is enough — e.g. Sarah K
              </p>
              <input
                type="text"
                placeholder="e.g. Sarah K"
                value={customerName}
                maxLength={MAX_NAME_LENGTH}
                onChange={(e) => {
                  setCustomerName(e.target.value);
                  if (nameError) setNameError('');
                }}
                onKeyDown={(e) => e.key === 'Enter' && goToPayment()}
                autoFocus
                className={cn(
                  'w-full px-4 py-4 rounded-xl border-2 bg-bg font-body text-xl text-text-dark placeholder:text-text-light focus:outline-none transition-colors',
                  nameError ? 'border-danger' : 'border-gray-200 focus:border-primary',
                )}
              />
              {nameError && <p className="mt-2 text-sm font-body text-danger">{nameError}</p>}
            </div>

            {/* Text when ready — the number goes to the server with the order, and only
                the server writes it down (there is no browser-side "subscribe" any more). */}
            {showTextBox && (
              <div className="bg-surface rounded-2xl p-5 shadow-sm">
                <ReadyTextOptIn
                  large
                  phone={textPhone}
                  onPhoneChange={(v) => {
                    setTextPhone(v);
                    if (textPhoneError) setTextPhoneError('');
                  }}
                  error={textPhoneError}
                />
              </div>
            )}

            <button
              onClick={goToPayment}
              disabled={!customerName.trim() || cartItems.length === 0}
              className={cn(
                'w-full py-5 rounded-2xl font-accent font-bold text-xl transition-all touch-manipulation',
                customerName.trim() && cartItems.length > 0
                  ? 'bg-primary text-white hover:bg-primary-light cursor-pointer active:scale-95'
                  : 'bg-gray-100 text-text-light cursor-not-allowed',
              )}
            >
              Proceed to Payment →
            </button>
          </div>
        </main>
        {gate}
      </div>
    );
  }

  // ── Step 1: Build the order ───────────────────────────────────────────────

  const filteredItems = menuItems.filter((i) => i.category_id === activeCategory);

  const eventNote =
    eventPricing?.mode === 'free' || (eventPricing?.mode === 'sale' && eventPricing.salePercent >= 100)
      ? ' — Everything Free!'
      : eventPricing?.mode === 'sale'
      ? ` — ${eventPricing.salePercent}% off`
      : eventPricing?.mode === 'custom'
      ? ' — event prices'
      : '';

  return (
    <div className="min-h-screen bg-bg flex flex-col">
      {/* Header */}
      <header className="bg-primary text-white px-4 py-3 shrink-0">
        <div className="max-w-5xl mx-auto flex items-center justify-between gap-4">
          <div>
            <h1 className="text-xl font-heading font-bold">LOTG Coffee</h1>
            {eventPricing && (
              <p className="text-xs opacity-75">
                {eventPricing.name}{eventNote}
              </p>
            )}
          </div>
          <div className="flex items-center gap-3">
            <span className="text-sm opacity-75 font-accent">Counter Order</span>
            {staffRequired && (
              <button
                onClick={lockTablet}
                className="text-xs font-accent opacity-60 hover:opacity-100 underline-offset-2 hover:underline cursor-pointer touch-manipulation"
                title="Ask for the staff PIN again before the next order"
              >
                🔒 Lock this tablet
              </button>
            )}
          </div>
        </div>
      </header>

      {/* Category tabs — sticky */}
      <div className="bg-surface border-b border-gray-100 sticky top-0 z-20 shrink-0">
        <div className="max-w-5xl mx-auto px-4">
          {menuLoading ? (
            <div className="h-14 flex items-center">
              <div className="w-5 h-5 border-2 border-primary/30 border-t-primary rounded-full animate-spin" />
            </div>
          ) : (
            <div className="flex gap-2 overflow-x-auto py-2.5 scrollbar-hide">
              {categories.map((cat) => (
                <button
                  key={cat.id}
                  onClick={() => setActiveCategory(cat.id)}
                  className={cn(
                    'px-4 py-2.5 rounded-xl text-sm font-accent font-semibold whitespace-nowrap transition-colors cursor-pointer touch-manipulation shrink-0',
                    activeCategory === cat.id
                      ? 'bg-primary text-white'
                      : 'bg-bg text-text hover:bg-gray-100',
                  )}
                >
                  {cat.name}
                </button>
              ))}
            </div>
          )}
        </div>
      </div>

      {/* Item grid — scrollable, padded to not hide behind bottom bar */}
      <main className="flex-1 overflow-y-auto pb-28">
        <div className="max-w-5xl mx-auto px-4 py-4">
          {menuLoading ? (
            <div className="flex justify-center py-20">
              <div className="w-8 h-8 border-4 border-primary/30 border-t-primary rounded-full animate-spin" />
            </div>
          ) : filteredItems.length === 0 ? (
            <p className="text-center text-text-light py-20">No items in this category</p>
          ) : (
            <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-3">
              {filteredItems.map((item) => {
                const soldOut = item.is_sold_out;
                const price = itemCents(item, eventPricing);
                const list = listItemCents(item);

                return (
                  <button
                    key={item.id}
                    onClick={() => setSelectedItem(item)}
                    disabled={soldOut}
                    className={cn(
                      'relative bg-surface rounded-2xl p-4 text-left shadow-sm border border-gray-100 transition-all touch-manipulation',
                      soldOut
                        ? 'cursor-not-allowed border-danger/30 bg-danger/5 opacity-70'
                        : 'cursor-pointer active:scale-95 hover:shadow-md hover:border-primary/20',
                    )}
                  >
                    {item.image_url && (
                      <div className="w-full h-20 rounded-xl bg-bg mb-3 overflow-hidden">
                        <img
                          src={item.image_url}
                          alt={item.name}
                          className={cn('w-full h-full object-cover', soldOut && 'grayscale')}
                        />
                      </div>
                    )}
                    <h3 className="font-heading font-bold text-text-dark text-sm leading-tight mb-1">
                      {item.name}
                    </h3>
                    {item.description && (
                      <p className="text-xs text-text-light line-clamp-2 mb-2">{item.description}</p>
                    )}
                    <div className="mt-auto flex items-center justify-between gap-2">
                      <span className="font-accent font-bold text-base">
                        {price === 0 ? (
                          <span className="text-success">Free</span>
                        ) : (
                          <span className={soldOut ? 'text-text-light line-through' : 'text-primary'}>
                            {formatCents(price)}
                          </span>
                        )}
                        {/* The menu price, struck through, when the event changed it. */}
                        {price < list && (
                          <span className="ml-1.5 text-xs font-normal text-text-light line-through">
                            {formatCents(list)}
                          </span>
                        )}
                      </span>
                      {soldOut && (
                        <span className="rounded-full bg-danger px-2 py-0.5 font-accent text-[10px] font-bold uppercase tracking-wide text-white">
                          Sold Out
                        </span>
                      )}
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      </main>

      {/* Sticky bottom bar — cart summary + continue */}
      <div className="fixed bottom-0 left-0 right-0 bg-surface border-t border-gray-200 px-4 py-3 z-20">
        <div className="max-w-5xl mx-auto">
          {cartItems.length === 0 ? (
            <p className="text-center text-text-light text-sm font-body py-1">
              Tap items above to start the order
            </p>
          ) : (
            <div className="flex items-center gap-4">
              <div className="flex-1 min-w-0">
                <p className="text-xs text-text-light font-accent mb-0.5">
                  {totalItemCount} item{totalItemCount !== 1 ? 's' : ''}
                </p>
                <p className="text-sm font-body text-text truncate">
                  {cartItems.map((i) => `${i.quantity > 1 ? `${i.quantity}× ` : ''}${i.menu_item.name}`).join(', ')}
                </p>
              </div>
              <div className="flex items-center gap-3 shrink-0">
                <span className="font-heading font-bold text-lg text-text-dark">
                  {formatCents(totals.subtotalCents, 'Free')}
                </span>
                <button
                  onClick={() => setView('name')}
                  className="bg-primary text-white font-accent font-bold px-5 py-3 rounded-xl hover:bg-primary-light cursor-pointer touch-manipulation active:scale-95 transition-all whitespace-nowrap text-base"
                >
                  Enter Name →
                </button>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Modifier modal */}
      {selectedItem && (
        <ModifierSelector
          isOpen
          onClose={() => setSelectedItem(null)}
          item={selectedItem}
          modifierGroups={modifierGroups}
          eventPricing={eventPricing}
          onAddToCart={addToCart}
        />
      )}
      {gate}
    </div>
  );
}
