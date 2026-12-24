/**
 * What a drink costs. The ONE definition, used by:
 *
 *   - the customer menu and the customization sheet (what the price tag says),
 *   - the cart and the tablet (what the total says),
 *   - the server, which recomputes the total from the database before it asks Stripe
 *     for money (what the card is actually charged).
 *
 * The browser's number is only ever a preview. The server never charges an amount a
 * browser sent it — it charges what this file says, computed from rows it read itself.
 * Because both sides run this same code, the preview and the charge agree unless a
 * price genuinely changed in between, and then the server says so before charging.
 *
 * Everything is integer CENTS. Floats are how "15% off $4.75" ended up a cent apart
 * between the database row and the Stripe charge. Dollars appear only at the edges:
 * `toCents()` on the way in from a `decimal(10,2)` column, `fromCents()` on the way out.
 *
 * No 'use client' and no imports from the Supabase client: this file must run on the
 * server unchanged.
 */

/** How an event prices the menu. See EVENT_PRICING_MODES for the words admins see. */
export type PricingMode = 'normal' | 'free' | 'sale' | 'custom';

export const PRICING_MODES: PricingMode[] = ['normal', 'free', 'sale', 'custom'];

export const EVENT_PRICING_MODES: Record<PricingMode, { label: string; blurb: string }> = {
  normal: {
    label: 'Normal prices',
    blurb: 'Everything costs what the menu says. Use this to tag orders with an event for the reports without changing any price.',
  },
  free: {
    label: 'Everything free',
    blurb: 'Every drink and add-in is $0. Nobody is asked for a card, and orders go straight to the barista.',
  },
  sale: {
    label: 'Percent off',
    blurb: 'Takes the same percentage off every drink and add-in — e.g. 50% off for a youth night.',
  },
  custom: {
    label: 'Custom prices',
    blurb: 'Set a price for individual drinks and add-ins for this event (e.g. drip coffee free, lattes $2). Anything you leave blank keeps its menu price.',
  },
};

/** Coupon discount kinds — the same three the coupons table allows. */
export type DiscountKind = 'percentage' | 'fixed_amount' | 'free_item';

/** The price a single event row sets on one drink. `free` wins over `priceCents`. */
export interface EventItemPriceRule {
  priceCents: number;
  free: boolean;
}

/**
 * Everything about the running event that changes a price, in cents, keyed by id.
 * `null` everywhere means "no event is running" and is the same as mode 'normal'.
 */
export interface EventPricing {
  id: string;
  name: string;
  mode: PricingMode;
  /** 0–100. Only read in 'sale' mode. */
  salePercent: number;
  /** menu_item_id → rule. Only read in 'custom' mode. */
  itemPrices: Record<string, EventItemPriceRule>;
  /** modifier_id → cents. Only read in 'custom' mode. */
  modifierPrices: Record<string, number>;
}

/** Just the columns of a menu item that decide its price. */
export interface PricedItem {
  id: string;
  base_price: number;
  is_free: boolean;
}

/** Just the columns of a modifier that decide its price. */
export interface PricedModifier {
  id: string;
  price_adjustment: number;
}

export interface CouponTerms {
  discount_type: DiscountKind;
  discount_value: number;
}

/** Dollars from a `decimal(10,2)` column (or a form field) → integer cents. NaN → 0. */
export function toCents(dollars: number | string | null | undefined): number {
  const n = typeof dollars === 'string' ? Number(dollars) : (dollars ?? 0);
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 100);
}

/** Integer cents → dollars for a `decimal(10,2)` column. Exact for any whole-cent value. */
export function fromCents(cents: number): number {
  return Math.round(cents) / 100;
}

/** "$4.75", or "Free" when `freeWord` is given and the amount is zero. */
export function formatCents(cents: number, freeWord?: string): string {
  if (cents === 0 && freeWord) return freeWord;
  const sign = cents < 0 ? '-' : '';
  return `${sign}$${(Math.abs(cents) / 100).toFixed(2)}`;
}

function clampPercent(p: number | null | undefined): number {
  const n = Number(p ?? 0);
  if (!Number.isFinite(n)) return 0;
  return Math.min(100, Math.max(0, n));
}

/** `cents` with `percent`% taken off, rounded to the nearest cent. */
function percentOff(cents: number, percent: number): number {
  return Math.round((cents * (100 - clampPercent(percent))) / 100);
}

/**
 * An `events` row (plus its override rows) → EventPricing.
 *
 * Older rows have no `pricing_mode` column; `is_all_free` is what they meant, so it is
 * honoured whenever the mode is missing. A row whose mode says 'normal' but whose
 * `is_all_free` is still true is treated as free — the migration keeps the two in step,
 * and of the two possible mistakes, charging people at a free event is the worse one.
 */
export function eventPricingFromRows(
  event: {
    id: string;
    name: string;
    is_all_free?: boolean | null;
    pricing_mode?: string | null;
    sale_percent?: number | string | null;
  } | null,
  itemRows: { menu_item_id: string; override_price: number | string | null; is_free?: boolean | null }[] = [],
  modifierRows: { modifier_id: string; override_price: number | string | null }[] = [],
): EventPricing | null {
  if (!event) return null;
  const raw = (event.pricing_mode ?? '') as PricingMode;
  let mode: PricingMode = PRICING_MODES.includes(raw) ? raw : event.is_all_free ? 'free' : 'normal';
  if (event.is_all_free) mode = 'free';

  const itemPrices: Record<string, EventItemPriceRule> = {};
  for (const r of itemRows) {
    itemPrices[r.menu_item_id] = { priceCents: Math.max(0, toCents(r.override_price)), free: !!r.is_free };
  }
  const modifierPrices: Record<string, number> = {};
  for (const r of modifierRows) {
    modifierPrices[r.modifier_id] = Math.max(0, toCents(r.override_price));
  }

  return {
    id: event.id,
    name: event.name,
    mode,
    salePercent: clampPercent(Number(event.sale_percent ?? 0)),
    itemPrices,
    modifierPrices,
  };
}

/** True when nothing on the menu can cost money right now — the "skip the card" case. */
export function isEverythingFree(event: EventPricing | null): boolean {
  return event?.mode === 'free' || (event?.mode === 'sale' && event.salePercent >= 100);
}

/** What the menu says a drink costs, before any event — the "value" of a free drink. */
export function listItemCents(item: PricedItem): number {
  return item.is_free ? 0 : Math.max(0, toCents(item.base_price));
}

/** What the menu says an add-in costs, before any event. */
export function listModifierCents(mod: PricedModifier): number {
  return Math.max(0, toCents(mod.price_adjustment));
}

/** A drink's own price (no add-ins) under the running event. */
export function itemCents(item: PricedItem, event: EventPricing | null): number {
  const list = listItemCents(item);
  if (!event) return list;
  switch (event.mode) {
    case 'free':
      return 0;
    case 'sale':
      return percentOff(list, event.salePercent);
    case 'custom': {
      const rule = event.itemPrices[item.id];
      if (!rule) return list;
      return rule.free ? 0 : rule.priceCents;
    }
    default:
      return list;
  }
}

/** One add-in's price under the running event. */
export function modifierCents(mod: PricedModifier, event: EventPricing | null): number {
  const list = listModifierCents(mod);
  if (!event) return list;
  switch (event.mode) {
    case 'free':
      return 0;
    case 'sale':
      return percentOff(list, event.salePercent);
    case 'custom': {
      const override = event.modifierPrices[mod.id];
      return override === undefined ? list : override;
    }
    default:
      return list;
  }
}

export interface UnitPrice {
  /** The drink itself. */
  baseCents: number;
  /** Each add-in, in the order given. */
  modifiers: { id: string; cents: number }[];
  /** baseCents + every add-in: what ONE of this drink costs. */
  unitCents: number;
  /** The same drink at menu prices, with no event — for "value given away". */
  listUnitCents: number;
}

/** What one of this drink, built this way, costs under the running event. */
export function unitPrice(
  item: PricedItem,
  modifiers: PricedModifier[],
  event: EventPricing | null,
): UnitPrice {
  const baseCents = itemCents(item, event);
  const mods = modifiers.map((m) => ({ id: m.id, cents: modifierCents(m, event) }));
  const unitCents = baseCents + mods.reduce((s, m) => s + m.cents, 0);
  const listUnitCents = listItemCents(item) + modifiers.reduce((s, m) => s + listModifierCents(m), 0);
  return { baseCents, modifiers: mods, unitCents, listUnitCents };
}

/**
 * The discount a code takes off a subtotal. Rounded once, at order level, and never
 * more than the subtotal — a 150% code is a 100% code, not a payment to the customer.
 */
export function discountCents(subtotalCents: number, coupon: CouponTerms | null | undefined): number {
  if (!coupon || subtotalCents <= 0) return 0;
  const value = Number(coupon.discount_value ?? 0);
  switch (coupon.discount_type) {
    case 'percentage':
      return Math.min(subtotalCents, Math.round((subtotalCents * clampPercent(value)) / 100));
    case 'fixed_amount':
      return Math.min(subtotalCents, Math.max(0, toCents(value)));
    case 'free_item':
      // Despite the name this has always meant "the whole order is free".
      return subtotalCents;
    default:
      return 0;
  }
}

export interface CartLineInput {
  item: PricedItem;
  modifiers: PricedModifier[];
  quantity: number;
}

export interface PricedLine extends UnitPrice {
  quantity: number;
  /** unitCents × quantity. */
  lineCents: number;
}

export interface CartTotals {
  lines: PricedLine[];
  subtotalCents: number;
  discountCents: number;
  donationCents: number;
  totalCents: number;
  /** The same drinks at menu prices: subtotal before any event pricing or code. */
  listSubtotalCents: number;
}

/**
 * The whole order. `total = subtotal − discount + donation`; the donation is never
 * discounted. Quantities below 1 are treated as 1 — callers validate before this.
 */
export function priceCart(
  lines: CartLineInput[],
  event: EventPricing | null,
  coupon: CouponTerms | null | undefined,
  donationCents = 0,
): CartTotals {
  const priced: PricedLine[] = lines.map((l) => {
    const unit = unitPrice(l.item, l.modifiers, event);
    const quantity = Math.max(1, Math.floor(l.quantity));
    return { ...unit, quantity, lineCents: unit.unitCents * quantity };
  });
  const subtotalCents = priced.reduce((s, l) => s + l.lineCents, 0);
  const listSubtotalCents = priced.reduce((s, l) => s + l.listUnitCents * l.quantity, 0);
  const discount = discountCents(subtotalCents, coupon);
  const donation = Math.max(0, Math.round(donationCents));
  return {
    lines: priced,
    subtotalCents,
    discountCents: discount,
    donationCents: donation,
    totalCents: subtotalCents - discount + donation,
    listSubtotalCents,
  };
}

/**
 * Stripe will not take a card payment under 50¢ in USD. An order that comes to 1–49¢
 * (a big code on a cheap drink) can be neither charged nor called free, so the server
 * refuses it with this message before anything happens.
 */
export const STRIPE_MINIMUM_CENTS = 50;

/**
 * Why an order is $0, for the reports. Decided by the server when it writes the order;
 * the dashboard reads it back instead of guessing from `total = 0`.
 */
export type FreeReason = 'event' | 'code' | 'write_in' | 'menu';

export function freeReasonFor(
  totals: Pick<CartTotals, 'totalCents' | 'subtotalCents' | 'discountCents'>,
  opts: { writeIn?: boolean; event: EventPricing | null },
): FreeReason | null {
  if (totals.totalCents > 0) return null;
  if (opts.writeIn) return 'write_in';
  if (totals.subtotalCents > 0 && totals.discountCents >= totals.subtotalCents) return 'code';
  if (opts.event && opts.event.mode !== 'normal') return 'event';
  return 'menu';
}
