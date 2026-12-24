'use client';

/**
 * The customer's cart, held in memory (no localStorage — see "Order first, then
 * Pushpay" in CLAUDE.md for why leaving /checkout throws it away).
 *
 * PRICES ARE NOT STORED HERE, THEY ARE WORKED OUT HERE. Every line keeps the drink and
 * the add-ins it was built with, and `recalculate()` prices every line from scratch with
 * src/lib/pricing.ts each time anything changes — including the running event. So when
 * an admin switches "Youth Night — 50% off" on or off, `setPricing()` re-prices a cart
 * that is already full, and the total on screen is the total the server will ask for.
 *
 * The old cart froze `item_total` at add time and rescaled it on a quantity change with
 * `item_total / quantity * newQuantity` — float arithmetic on a float, and a cart built
 * during a free event stayed $0 after the event ended. Everything here is integer cents;
 * dollars are derived at the end for display.
 *
 * This is only ever a preview. The server prices the order again from the database and
 * refuses to charge (`price_changed`) if its number differs from `total_cents`.
 */

import { CartItem, CartState, Coupon, MenuItem, Modifier } from '@/types';
import { discountCents, fromCents, unitPrice, type EventPricing } from './pricing';
import { generateId } from './utils';

type CartListener = () => void;

function emptyState(): CartState {
  return {
    items: [],
    subtotal: 0,
    discount_amount: 0,
    donation_amount: 0,
    total: 0,
    subtotal_cents: 0,
    discount_cents: 0,
    donation_cents: 0,
    total_cents: 0,
    coupon: null,
    customer_name: '',
  };
}

let state: CartState = emptyState();

/** The running event's prices. `null` = no event = menu prices. */
let pricing: EventPricing | null = null;

const listeners = new Set<CartListener>();

function notify() {
  listeners.forEach((fn) => fn());
}

/** One line, re-priced under the current event. Quantity multiplies whole cents. */
function priceLine(item: CartItem): CartItem {
  const unit = unitPrice(item.menu_item, item.selected_modifiers, pricing).unitCents;
  return { ...item, unit_cents: unit, item_total: fromCents(unit * item.quantity) };
}

/**
 * Re-prices every line and the totals, and replaces `state` with a NEW object —
 * useSyncExternalStore (src/lib/hooks.ts) only re-renders when the reference changes.
 */
function recalculate(next: CartState) {
  const items = next.items.map(priceLine);
  const subtotalCents = items.reduce((sum, i) => sum + (i.unit_cents ?? 0) * i.quantity, 0);
  // Rounded once, at order level, and never more than the subtotal — the same rule the
  // server applies (discountCents in pricing.ts), which is why the two totals agree.
  const discount = discountCents(subtotalCents, next.coupon);
  const donationCents = Math.max(0, Math.round(next.donation_cents));
  const totalCents = subtotalCents - discount + donationCents;

  state = {
    ...next,
    items,
    subtotal_cents: subtotalCents,
    discount_cents: discount,
    donation_cents: donationCents,
    total_cents: totalCents,
    subtotal: fromCents(subtotalCents),
    discount_amount: fromCents(discount),
    donation_amount: fromCents(donationCents),
    total: fromCents(totalCents),
  };
}

function update(next: CartState) {
  recalculate(next);
  notify();
}

export const cartStore = {
  getState: (): CartState => state,

  subscribe: (listener: CartListener): (() => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },

  /** The event the cart is currently priced under. */
  getPricing: (): EventPricing | null => pricing,

  /**
   * The running event changed (or was loaded). Every line in the cart is re-priced —
   * a drink added at 50% off goes back to full price the moment the sale ends, on the
   * screen, before anybody is asked to pay for it.
   */
  setPricing: (event: EventPricing | null) => {
    pricing = event;
    update(state);
  },

  /**
   * Fresh rows for the drinks and add-ins already in the cart — e.g. after an admin
   * changed a price, or the server said `price_changed`. Lines keep what they are (same
   * drink, same add-ins, same quantity); only the price columns they're priced from are
   * swapped for the new ones. Rows not in the lists given are left as they were.
   */
  refreshCatalog: (menuItems: MenuItem[], modifiers: Modifier[]) => {
    if (state.items.length === 0) return;
    const items = new Map(menuItems.map((m) => [m.id, m]));
    const mods = new Map(modifiers.map((m) => [m.id, m]));
    update({
      ...state,
      items: state.items.map((line) => {
        const freshItem = items.get(line.menu_item.id);
        return {
          ...line,
          menu_item: freshItem ? { ...line.menu_item, ...freshItem } : line.menu_item,
          // Keep each add-in's per-drink `is_locked` flag: it comes from the sheet, not the row.
          selected_modifiers: line.selected_modifiers.map((m) => {
            const fresh = mods.get(m.id);
            return fresh ? { ...m, ...fresh, is_locked: m.is_locked } : m;
          }),
        };
      }),
    });
  },

  /** Adds one of a drink, priced under whatever event is running right now. */
  addItem: (menuItem: MenuItem, selectedModifiers: Modifier[], specialInstructions: string) => {
    const cartItem: CartItem = {
      id: generateId(),
      menu_item: menuItem,
      quantity: 1,
      selected_modifiers: selectedModifiers,
      special_instructions: specialInstructions,
      item_total: 0, // priced by recalculate()
    };
    update({ ...state, items: [...state.items, cartItem] });
  },

  removeItem: (cartItemId: string) => {
    update({ ...state, items: state.items.filter((i) => i.id !== cartItemId) });
  },

  updateQuantity: (cartItemId: string, quantity: number) => {
    if (quantity <= 0) {
      cartStore.removeItem(cartItemId);
      return;
    }
    const whole = Math.floor(quantity);
    update({
      ...state,
      items: state.items.map((item) => (item.id === cartItemId ? { ...item, quantity: whole } : item)),
    });
  },

  setCustomerName: (name: string) => {
    state = { ...state, customer_name: name };
    notify();
  },

  /** Dollars in, for the existing callers. Stored as whole cents. */
  setDonation: (amount: number) => {
    const cents = Number.isFinite(amount) ? Math.max(0, Math.round(amount * 100)) : 0;
    if (cents === state.donation_cents) return;
    update({ ...state, donation_cents: cents });
  },

  applyCoupon: (coupon: Coupon) => {
    update({ ...state, coupon });
  },

  removeCoupon: () => {
    update({ ...state, coupon: null });
  },

  /** Empties the cart. The event pricing stays — it's the shop's, not the order's. */
  clear: () => {
    state = emptyState();
    notify();
  },

  itemCount: (): number => {
    return state.items.reduce((sum, item) => sum + item.quantity, 0);
  },
};
