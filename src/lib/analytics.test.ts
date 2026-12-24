/**
 * Run with:  npx tsx src/lib/analytics.test.ts
 *
 * analytics.ts is what the admin reads to know how much money came in, how much was
 * given away, and whether anything is going unpaid. A wrong number here doesn't break
 * an order — it's worse: it's believed. So every rule is pinned down: what counts as a
 * sale, what a refund takes off, that fees are never invented, that paging never stops
 * early, that a missing migration drops only its own columns, and that a customer's
 * name can't become a spreadsheet formula.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  analyticsSelect,
  ALL_COLUMN_GROUPS,
  csvCell,
  droppableGroup,
  eventPricingLabel,
  eventRowPricing,
  fetchAllRows,
  formatMoney,
  loadAnalyticsOrders,
  localDateParts,
  missingSelectColumn,
  ordersCsv,
  paymentKind,
  stripeDashboardUrl,
  summarize,
  summarizeMoney,
  countable,
  WRITE_IN_MENU_ITEM_ID,
  type AnalyticsOrder,
  type ColumnGroup,
  type QueryError,
} from './analytics';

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

let seq = 0;
function order(over: Partial<AnalyticsOrder> = {}): AnalyticsOrder {
  seq++;
  return {
    id: `o${seq}`,
    customer_name: 'Sarah K',
    total: 0,
    subtotal: 0,
    tip_amount: 0,
    discount_amount: 0,
    status: 'completed',
    payment_status: 'paid',
    order_source: 'mobile',
    event_id: null,
    created_at: new Date(2026, 11, 20, 9, 5).toISOString(),
    order_items: [],
    ...over,
  };
}

const latte = (qty = 1, price = 4.75, list?: number) => ({
  quantity: qty,
  item_price: price,
  list_price: list,
  menu_item_id: 'latte',
  menu_item: { name: 'Latte', category: { name: 'Espresso' } },
  order_item_modifiers: [{ price_adjustment: 0.75, modifier: { name: 'Oat Milk' } }],
});

// ─── Money ───────────────────────────────────────────────────────────────────────
console.log('money');
{
  const s = summarizeMoney([
    // Counter order with a $1 donation: $5.75 charged, $4.75 of it is drinks.
    order({ subtotal: 4.75, total: 5.75, tip_amount: 1, payment_status: 'paid', stripe_payment_id: 'pi_1', order_source: 'counter' }),
    // Paid $9.50, $2 refunded, Stripe reported fee .58 / net 8.92.
    order({ subtotal: 9.5, total: 9.5, payment_status: 'paid', stripe_payment_id: 'pi_2', refunded_amount: 2, stripe_fee: 0.58, stripe_net: 8.92 }),
    // Code took $1 off.
    order({ subtotal: 4.75, discount_amount: 1, total: 3.75, payment_status: 'paid', stripe_payment_id: 'pi_3', coupon_id: 'c1' }),
    // Free event.
    order({ subtotal: 0, total: 0, payment_status: 'free', free_reason: 'event', list_subtotal: 4.75, event_id: 'e1' }),
  ]);
  eq('sales = total − donation (drinks after codes)', s.salesCents, 475 + 950 + 375);
  eq('donations', s.donationCents, 100);
  eq('discounts', s.discountCents, 100);
  eq('paid count', s.paidCount, 3);
  eq('collected = paid totals − refunds', s.collectedCents, 575 + 950 + 375 - 200);
  eq('refunds', [s.refundCents, s.refundedCount], [200, 1]);
  eq('fees only over reported payments', [s.feeCents, s.feeReportedCount], [58, 1]);
  eq('net to bank takes the refund off the reported net', s.netCents, 892 - 200);
  eq('avg paid order', s.avgPaidOrderCents, Math.round((575 + 950 + 375) / 3));
  eq('free count', s.freeCount, 1);
  eq('given away covers only orders with a menu value', [s.givenAwayCents, s.givenAwayCoveredCount], [475, 1]);
  eq('no paid orders missing a Stripe id', s.paidWithoutStripeId, 0);
}
{
  const s = summarizeMoney([]);
  eq('avg over nothing is null, not $0', s.avgPaidOrderCents, null);
  eq('no fee is ever estimated', [s.feeCents, s.feeReportedCount], [0, 0]);
}
{
  const s = summarizeMoney([order({ total: 4, payment_status: 'paid', stripe_payment_id: null })]);
  eq('paid with no Stripe id is counted as an alarm', s.paidWithoutStripeId, 1);
  eq('…and its fee is not invented', s.feeReportedCount, 0);
}
{
  const s = summarizeMoney([order({ total: 4, payment_status: 'paid', stripe_payment_id: 'p', stripe_fee: 0.42 })]);
  eq('fee without a net → net = charge − fee', s.netCents, 400 - 42);
}
{
  // Float noise: 3 × 4.75 summed as floats is 14.249999…; in cents it's exact.
  const s = summarizeMoney([4.75, 4.75, 4.75].map((t) => order({ total: t, stripe_payment_id: 'p' })));
  eq('sums in cents', s.salesCents, 1425);
}
{
  const s = summarizeMoney([order({ list_subtotal: 3, total: 5, payment_status: 'paid' })]);
  eq('a custom price above the menu is not negative generosity', s.givenAwayCents, 0);
}
eq(
  'countable drops cancelled',
  countable([order({ status: 'cancelled' }), order({ status: 'ready' })]).map((o) => o.status),
  ['ready'],
);

// ─── How an order was paid ───────────────────────────────────────────────────────
console.log('payment kind');
eq('paid', paymentKind(order({ payment_status: 'paid' })), { kind: 'paid', guessed: false });
eq('unpaid', paymentKind(order({ payment_status: 'unpaid' })), { kind: 'unpaid', guessed: false });
eq('stored reason wins', paymentKind(order({ payment_status: 'free', free_reason: 'code', event_id: 'e' })), {
  kind: 'free_code',
  guessed: false,
});
eq(
  'older write-in guessed from its menu item',
  paymentKind(order({ payment_status: 'free', order_items: [{ ...latte(), menu_item_id: WRITE_IN_MENU_ITEM_ID }] })),
  { kind: 'write_in', guessed: true },
);
eq(
  'older 100%-off code beats the event',
  paymentKind(order({ payment_status: 'free', subtotal: 4.75, discount_amount: 4.75, coupon_id: 'c', event_id: 'e' })),
  { kind: 'free_code', guessed: true },
);
eq('older free event guessed', paymentKind(order({ payment_status: 'free', event_id: 'e' })), {
  kind: 'free_event',
  guessed: true,
});
eq('older $0 on the menu', paymentKind(order({ payment_status: 'free' })), { kind: 'free_menu', guessed: true });

{
  const src = readFileSync(join(__dirname, 'access-code.ts'), 'utf8');
  eq('write-in id matches CUSTOM_ORDER_ITEM_ID in access-code.ts', src.includes(`'${WRITE_IN_MENU_ITEM_ID}'`), true);
}

eq('stripe link, live', stripeDashboardUrl('pi_123', 'pk_live_x'), 'https://dashboard.stripe.com/payments/pi_123');
eq('stripe link, test', stripeDashboardUrl('pi_123', 'pk_test_x'), 'https://dashboard.stripe.com/test/payments/pi_123');
eq('stripe link, no key = live', stripeDashboardUrl('pi_1', undefined), 'https://dashboard.stripe.com/payments/pi_1');

// ─── Dashboard summary ───────────────────────────────────────────────────────────
console.log('summary');
{
  const s = summarize([
    order({
      total: 9.5,
      subtotal: 9.5,
      stripe_payment_id: 'p',
      payment_method: 'apple_pay',
      card_brand: 'visa',
      order_items: [latte(2, 4.75, 4.75)],
    }),
    order({
      total: 0,
      subtotal: 0,
      payment_status: 'free',
      free_reason: 'event',
      order_items: [latte(1, 0, 4.75)],
    }),
    order({
      total: 3.75,
      subtotal: 4.75,
      discount_amount: 1,
      coupon_id: 'c',
      coupon: { code: 'pastor' },
      stripe_payment_id: 'p2',
      order_items: [latte(1, 4.75)],
    }),
    order({ total: 0, payment_status: 'free', coupon_id: 'c9', coupon: null }),
  ]);
  eq('drinks per order', s.drinksPerOrder, 4 / 4);
  eq('sales by drink is the price charged × qty (add-ins already inside)', s.salesByDrink, [
    { name: 'Latte', count: 950 + 475 },
  ]);
  eq('sales by category', s.salesByCategory, [{ name: 'Espresso', count: 1425 }]);
  eq('given away by drink', s.givenAwayByDrink, [{ name: 'Latte', count: 475 }]);
  eq('discounts by code (and a code we can’t read still counts as a use)', s.discountsByCode, [
    { name: 'PASTOR', count: 100, uses: 1 },
    { name: 'A code we can’t read', count: 0, uses: 1 },
  ]);
  eq('payment methods', s.paymentMethods, [
    { name: 'Apple Pay', count: 1 },
    { name: 'Not reported yet', count: 1 },
  ]);
  eq('card brands', s.cardBrands, [
    { name: 'Not reported yet', count: 1 },
    { name: 'Visa', count: 1 },
  ]);
  eq('weekday: all seven, Sunday first', s.byWeekday.length === 7 && s.byWeekday[0].name, 'Sunday');
  eq('weekday count lands on the right day', s.byWeekday[new Date(2026, 11, 20).getDay()].count, 4);
  eq('add-ins weighted by quantity', s.topModifiers, [{ name: 'Oat Milk', count: 4 }]);
}

// ─── Events ──────────────────────────────────────────────────────────────────────
console.log('events');
eq('legacy free', eventPricingLabel({ id: 'e', name: 'E', is_all_free: true }), 'Free');
eq('sale', eventPricingLabel({ id: 'e', name: 'E', pricing_mode: 'sale', sale_percent: 50 }), '50% off');
eq('custom', eventPricingLabel({ id: 'e', name: 'E', pricing_mode: 'custom' }), 'Custom');
eq('is_all_free beats a stale mode', eventPricingLabel({ id: 'e', name: 'E', pricing_mode: 'normal', is_all_free: true }), 'Free');
eq('no event', eventPricingLabel(null), 'Normal');
eq(
  'orders that recorded a different mode win over the event now',
  eventRowPricing({ id: 'e', name: 'E', pricing_mode: 'normal' }, [{ pricing_mode: 'free' }]),
  'Free',
);
eq(
  'a mix says so',
  eventRowPricing({ id: 'e', name: 'E', pricing_mode: 'normal' }, [{ pricing_mode: 'free' }, { pricing_mode: 'normal' }]),
  'Mixed',
);
eq(
  'same mode keeps the percent',
  eventRowPricing({ id: 'e', name: 'E', pricing_mode: 'sale', sale_percent: 25 }, [{ pricing_mode: 'sale' }]),
  '25% off',
);

// ─── Column dropping ─────────────────────────────────────────────────────────────
console.log('columns');
eq('select, base table', missingSelectColumn({ code: '42703', message: 'column orders.pricing_mode does not exist' }), 'pricing_mode');
eq(
  'select, embedded alias',
  missingSelectColumn({ code: '42703', message: 'column order_items_1.list_price does not exist' }),
  'list_price',
);
eq(
  'insert-style spelling',
  missingSelectColumn({ code: 'PGRST204', message: "Could not find the 'giving_intent' column of 'orders' in the schema cache" }),
  'giving_intent',
);
eq('not a column error', missingSelectColumn({ code: '57014', message: 'canceling statement due to statement timeout' }), null);

const all = new Set<ColumnGroup>(ALL_COLUMN_GROUPS);
eq('timing column → timing group', droppableGroup({ code: '42703', message: 'column orders.started_at does not exist' }, all), 'timing');
eq('payment column → payment group', droppableGroup({ code: '42703', message: 'column orders.stripe_fee does not exist' }, all), 'payment');
eq('item list_price → listPrice', droppableGroup({ code: '42703', message: 'column order_items_1.list_price does not exist' }, all), 'listPrice');
eq(
  'coupon embed refused',
  droppableGroup({ code: 'PGRST200', message: "Could not find a relationship between 'orders' and 'coupons' in the schema cache" }, all),
  'coupon',
);
eq('coupon permission denied', droppableGroup({ code: '42501', message: 'permission denied for table coupons' }, all), 'coupon');
eq('permission on orders itself is NOT dropped', droppableGroup({ code: '42501', message: 'permission denied for table orders' }, all), null);
eq('a base column missing is a real error', droppableGroup({ code: '42703', message: 'column orders.total does not exist' }, all), null);
eq(
  'an already-dropped group is not dropped twice',
  droppableGroup({ code: '42703', message: 'column orders.started_at does not exist' }, new Set<ColumnGroup>(['giving'])),
  null,
);
eq('select drops listPrice cleanly', analyticsSelect(new Set<ColumnGroup>()).includes('list_price'), false);
eq('select keeps item_price always', analyticsSelect(new Set<ColumnGroup>()).includes('item_price'), true);
eq('full select has every group', ['started_at', 'giving_intent', 'stripe_net', 'list_price', 'coupons', 'categories'].every((c) => analyticsSelect(all).includes(c)), true);

// ─── CSV ─────────────────────────────────────────────────────────────────────────
console.log('csv');
eq('plain', csvCell('Sarah K'), 'Sarah K');
eq('comma quoted', csvCell('K, Sarah'), '"K, Sarah"');
eq('quotes doubled', csvCell('Say "hi"'), '"Say ""hi"""');
eq('newline quoted', csvCell('a\nb'), '"a\nb"');
eq('formula =', csvCell('=HYPERLINK("x")'), `"'=HYPERLINK(""x"")"`);
eq('formula +', csvCell('+1'), "'+1");
eq('formula -', csvCell('-2+3'), "'-2+3");
eq('formula @', csvCell('@SUM(A1)'), "'@SUM(A1)");
eq('tab-led', csvCell('\tx'), "'\tx");
eq('numbers bare', csvCell(4), '4');
eq('null blank', csvCell(null), '');
eq('local date parts', localDateParts(new Date(2026, 11, 20, 9, 5).toISOString()), { date: '2026-12-20', time: '09:05' });
{
  const csv = ordersCsv(
    [
      order({
        customer_name: '=cmd',
        total: 5.75,
        subtotal: 4.75,
        tip_amount: 1,
        event_id: 'e1',
        stripe_payment_id: 'pi_9',
        order_items: [latte(2)],
      }),
      order({ payment_status: 'free', event_id: 'e1' }),
    ],
    { e1: 'Youth Night' },
  );
  const lines = csv.replace('﻿', '').trim().split('\r\n');
  eq('BOM for Excel', csv.startsWith('﻿'), true);
  eq('header + 2 rows', lines.length, 3);
  eq(
    'row',
    lines[1],
    "2026-12-20,09:05,'=cmd,mobile,completed,paid,,Youth Night,,,2,4.75,0.00,1.00,5.75,,,,,,pi_9",
  );
  eq('a guessed reason says so', lines[2].includes('event (best guess)'), true);
}
eq('money format', formatMoney(123456), '$1,234.56');

// ─── Paging ──────────────────────────────────────────────────────────────────────
console.log('paging');
async function paging() {
  const table = Array.from({ length: 2345 }, (_, i) => i);

  // A server whose max-rows is LOWER than our page size: every page comes back short.
  const capped = await fetchAllRows<number>(
    async (from, to) => ({ data: table.slice(from, Math.min(to + 1, from + 300)), error: null }),
    { pageSize: 1000 },
  );
  eq('a short page is not the end — only an empty one is', capped.rows.length, 2345);
  eq('…in order, no duplicates', capped.rows.every((v, i) => v === i), true);

  const exact = await fetchAllRows<number>(async (from, to) => ({ data: table.slice(0, 2000).slice(from, to + 1), error: null }));
  eq('exactly two full pages', exact.rows.length, 2000);

  const runaway = await fetchAllRows<number>(async () => ({ data: [1], error: null }), { maxPages: 3 });
  eq('runaway guard says it truncated', [runaway.rows.length, runaway.truncated], [3, true]);

  const failing = await fetchAllRows<number>(async (from) =>
    from === 0 ? { data: [1, 2], error: null } : { data: null, error: { message: 'boom' } },
  );
  eq('an error mid-way is returned, not swallowed', failing.error?.message, 'boom');

  // A database with no timing and no payment columns: each is dropped once, and the
  // rows come back from the select that worked.
  const selects: string[] = [];
  const result = await loadAnalyticsOrders(async (select, from) => {
    selects.push(select);
    let error: QueryError | null = null;
    if (select.includes('started_at')) error = { code: '42703', message: 'column orders.started_at does not exist' };
    else if (select.includes('stripe_fee')) error = { code: '42703', message: 'column orders.stripe_fee does not exist' };
    if (error) return { data: null, error };
    return { data: from === 0 ? [order()] : [], error: null };
  });
  eq('dropped groups', result.dropped, ['timing', 'payment']);
  eq('rows from the working select', result.orders.length, 1);
  eq('no error left', result.error, null);
  eq('the final select still has giving', selects[selects.length - 1].includes('giving_intent'), true);

  const broken = await loadAnalyticsOrders(async () => ({ data: null, error: { code: '42501', message: 'permission denied for table orders' } }));
  eq('a real failure surfaces', broken.error?.message, 'permission denied for table orders');
}

paging().then(() => {
  if (failures > 0) {
    console.log(`\n${failures} failed`);
    process.exit(1);
  }
  console.log('\nall analytics tests passed');
});
