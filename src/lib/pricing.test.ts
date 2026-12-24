/**
 * Run with:  npx tsx src/lib/pricing.test.ts
 *
 * pricing.ts is what the card is charged. The server and the browser both run it, so
 * every rule here is a rule about money: get one wrong and either the church gives
 * drinks away or a customer pays for a free event.
 */

import {
  discountCents,
  eventPricingFromRows,
  formatCents,
  freeReasonFor,
  isEverythingFree,
  priceCart,
  toCents,
  unitPrice,
  type EventPricing,
} from './pricing';
import { buildItemGroups, validateSelection } from './selection';
import type { Modifier, ModifierGroup } from '@/types';

let failures = 0;
function eq(name: string, actual: unknown, expected: unknown) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a === e) console.log(`  ok  ${name}`);
  else {
    failures++;
    console.log(`  FAIL ${name}\n       expected ${e}\n       got      ${a}`);
  }
}

const latte = { id: 'latte', base_price: 4.75, is_free: false };
const drip = { id: 'drip', base_price: 2.5, is_free: false };
const water = { id: 'water', base_price: 1, is_free: true };
const oat = { id: 'oat', price_adjustment: 0.75 };
const vanilla = { id: 'vanilla', price_adjustment: 0.5 };

const ev = (over: Partial<EventPricing>): EventPricing => ({
  id: 'e', name: 'E', mode: 'normal', salePercent: 0, itemPrices: {}, modifierPrices: {}, ...over,
});

console.log('cents');
eq('toCents rounds float noise', toCents(4.75 * 3), 1425);
eq('toCents of a string column', toCents('2.50'), 250);
eq('toCents of NaN is 0, not NaN', toCents(Number('')), 0);
eq('formatCents', formatCents(1425), '$14.25');
eq('formatCents free word', formatCents(0, 'Free'), 'Free');

console.log('no event');
eq('latte + oat', unitPrice(latte, [oat], null).unitCents, 550);
eq('menu-free item still charges add-ins (as it always has)', unitPrice(water, [vanilla], null).unitCents, 50);

console.log('free event');
const free = ev({ mode: 'free' });
eq('everything is zero', unitPrice(latte, [oat, vanilla], free).unitCents, 0);
eq('list price is still remembered', unitPrice(latte, [oat, vanilla], free).listUnitCents, 600);
eq('isEverythingFree', isEverythingFree(free), true);

console.log('sale event');
const half = ev({ mode: 'sale', salePercent: 50 });
eq('50% off latte + oat rounds per part', unitPrice(latte, [oat], half).unitCents, 238 + 38);
eq('100% sale counts as everything free', isEverythingFree(ev({ mode: 'sale', salePercent: 100 })), true);
eq('sale % above 100 is clamped', unitPrice(latte, [], ev({ mode: 'sale', salePercent: 250 })).unitCents, 0);

console.log('custom event');
const custom = ev({
  mode: 'custom',
  itemPrices: { drip: { priceCents: 0, free: true }, latte: { priceCents: 200, free: false } },
  modifierPrices: { oat: 0 },
});
eq('drip free', unitPrice(drip, [], custom).unitCents, 0);
eq('latte $2 with free oat, vanilla at menu price', unitPrice(latte, [oat, vanilla], custom).unitCents, 250);
eq('unlisted drink keeps menu price', unitPrice(water, [], custom).unitCents, 0);
eq('custom rules ignored outside custom mode', unitPrice(drip, [], ev({ mode: 'normal', itemPrices: custom.itemPrices })).unitCents, 250);

console.log('events from database rows');
eq('old row with is_all_free and no mode → free',
  eventPricingFromRows({ id: 'x', name: 'x', is_all_free: true })?.mode, 'free');
eq('is_all_free wins over a stale mode',
  eventPricingFromRows({ id: 'x', name: 'x', is_all_free: true, pricing_mode: 'normal' })?.mode, 'free');
eq('unknown mode → normal',
  eventPricingFromRows({ id: 'x', name: 'x', pricing_mode: 'bogus' })?.mode, 'normal');
eq('override rows to cents',
  eventPricingFromRows({ id: 'x', name: 'x', pricing_mode: 'custom' }, [{ menu_item_id: 'a', override_price: '1.25', is_free: false }], [{ modifier_id: 'm', override_price: 0.3 }]),
  { id: 'x', name: 'x', mode: 'custom', salePercent: 0, itemPrices: { a: { priceCents: 125, free: false } }, modifierPrices: { m: 30 } });

console.log('codes');
eq('15% of $4.75 rounds once, at order level', discountCents(475, { discount_type: 'percentage', discount_value: 15 }), 71);
eq('150% is capped at the subtotal', discountCents(475, { discount_type: 'percentage', discount_value: 150 }), 475);
eq('$10 off a $4.75 order is $4.75', discountCents(475, { discount_type: 'fixed_amount', discount_value: 10 }), 475);
eq('free_item frees the whole order', discountCents(1234, { discount_type: 'free_item', discount_value: 0 }), 1234);
eq('nothing off nothing', discountCents(0, { discount_type: 'fixed_amount', discount_value: 5 }), 0);

console.log('whole cart');
const cart = priceCart(
  [
    { item: latte, modifiers: [oat], quantity: 2 },
    { item: drip, modifiers: [], quantity: 1 },
  ],
  null,
  { discount_type: 'percentage', discount_value: 10 },
  100,
);
eq('subtotal', cart.subtotalCents, 1350);
eq('discount', cart.discountCents, 135);
eq('donation is never discounted', cart.totalCents, 1350 - 135 + 100);
eq('quantity 0 is treated as 1', priceCart([{ item: drip, modifiers: [], quantity: 0 }], null, null).totalCents, 250);

console.log('why it was free');
eq('paid → null', freeReasonFor({ totalCents: 100, subtotalCents: 100, discountCents: 0 }, { event: null }), null);
eq('write-in', freeReasonFor({ totalCents: 0, subtotalCents: 0, discountCents: 0 }, { writeIn: true, event: null }), 'write_in');
eq('code', freeReasonFor({ totalCents: 0, subtotalCents: 500, discountCents: 500 }, { event: null }), 'code');
eq('event', freeReasonFor({ totalCents: 0, subtotalCents: 0, discountCents: 0 }, { event: free }), 'event');
eq('menu', freeReasonFor({ totalCents: 0, subtotalCents: 0, discountCents: 0 }, { event: null }), 'menu');

console.log('selection rules');
const mod = (id: string, group_id: string, extra: Partial<Modifier> = {}): Modifier => ({
  id, group_id, name: id, price_adjustment: 0, is_default: false, is_available: true, is_sold_out: false, display_order: 0, ...extra,
});
const size: ModifierGroup = { id: 'size', name: 'Size', is_required: true, allow_multiple: false, display_order: 0 };
const milk: ModifierGroup = { id: 'milk', name: 'Milk', is_required: false, allow_multiple: false, display_order: 1 };
const syrup: ModifierGroup = { id: 'syrup', name: 'Syrup', is_required: false, allow_multiple: true, display_order: 2 };
const mods = [
  mod('small', 'size'), mod('large', 'size'),
  mod('whole', 'milk'), mod('oatm', 'milk', { is_sold_out: true }),
  mod('van', 'syrup'), mod('pumpkin', 'syrup'), mod('gone', 'syrup', { is_available: false }),
];
const groups = buildItemGroups('latte', ['size', 'milk', 'syrup'], [syrup, size, milk], mods, [
  { menu_item_id: 'latte', modifier_id: 'pumpkin', is_hidden: true, is_locked: false },
  { menu_item_id: 'other', modifier_id: 'van', is_hidden: true, is_locked: false },
]);
eq('groups in admin order, removed and hidden options gone',
  groups.map((g) => `${g.id}:${(g.modifiers ?? []).map((m) => m.id).join(',')}`), ['size:large,small', 'milk:oatm,whole', 'syrup:van']);
eq('a good build', validateSelection('Latte', groups, ['large', 'whole', 'van']), {
  ok: true, modifiers: groups.flatMap((g) => g.modifiers ?? []).filter((m) => ['large', 'whole', 'van'].includes(m.id)),
});
eq('required size missing', validateSelection('Latte', groups, ['whole']).ok, false);
eq('two sizes', validateSelection('Latte', groups, ['small', 'large']).ok, false);
eq('sold-out oat milk', validateSelection('Latte', groups, ['small', 'oatm']), { ok: false, error: 'Latte: oatm is sold out.' });
eq('hidden pumpkin', validateSelection('Latte', groups, ['small', 'pumpkin']).ok, false);
eq('duplicate id', validateSelection('Latte', groups, ['small', 'small']).ok, false);

const lockedGroups = buildItemGroups('mocha', ['size', 'milk'], [size, milk], mods, [
  { menu_item_id: 'mocha', modifier_id: 'whole', is_hidden: false, is_locked: true },
]);
const locked = validateSelection('Mocha', lockedGroups, ['small']);
eq('a locked option is added when left out', locked.ok && locked.modifiers.map((m) => m.id), ['small', 'whole']);
eq('a locked single-select group cannot be swapped', validateSelection('Mocha', lockedGroups, ['small', 'oatm']).ok, false);

const allOut = buildItemGroups('x', ['size'], [size], [mod('s1', 'size', { is_sold_out: true })], []);
eq('required group all sold out blocks the drink', validateSelection('X', allOut, []), {
  ok: false, error: 'X can’t be made right now — every Size option is sold out.'.replace('’', "'"),
});

if (failures > 0) {
  console.log(`\n${failures} failed`);
  process.exit(1);
}
console.log('\nall pricing tests passed');
