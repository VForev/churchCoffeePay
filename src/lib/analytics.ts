/**
 * The money and order arithmetic behind /admin and /admin/orders — the single
 * definition of it.
 *
 * Two screens report on the same orders, and they have to agree: a "Sales" tile on the
 * dashboard that disagrees with the "Sales" tile on Order History by the donations is
 * how an admin stops trusting both. So every number either screen shows about money,
 * about how an order was paid, or about what was given away is computed here and
 * nowhere else — the same idea as src/lib/order-timing.ts.
 *
 * Pure on purpose: no 'use client', no Supabase client, no React. The fetch helpers
 * take the query as a function so the paging and column-dropping logic can be tested
 * without a database (`npm run test:analytics`).
 *
 * Everything is summed in integer CENTS (`toCents` from pricing.ts) and turned back
 * into dollars only for display. Adding up a thousand `4.75`s as floats is how a
 * dashboard ends up a cent away from the bank statement.
 *
 * The honesty rules this file keeps, because they're the whole point of a report:
 *
 *   - Cancelled orders are never counted. They were never made and never paid for.
 *     `countable()` is the filter; the dashboard also excludes them in its query.
 *   - Nothing is estimated silently. Stripe fees are summed only over payments Stripe
 *     has actually reported, and the coverage ("7 of 9 payments") travels with the
 *     number. There is no 2.9% + 30¢ guess anywhere in here.
 *   - A guess is labelled as a guess. Orders from before supabase-secure-payments.sql
 *     don't say why they were free; `paymentKind()` makes a best guess for those and
 *     says that it did (`guessed: true`), and the screens say so.
 *   - `null` means "can't answer", never zero. An average over no orders is null.
 */

import { toCents } from './pricing';
import { drinkTemperature } from './temperature';

// ─── What the dashboard fetches ──────────────────────────────────────────────────

/** One drink on an order, as the dashboard's query embeds it. */
export interface AnalyticsItem {
  quantity: number;
  /** What ONE of this drink was charged at, add-ins INCLUDED, after event pricing. */
  item_price?: number | null;
  /** The same drink at menu prices (supabase-secure-payments.sql). */
  list_price?: number | null;
  menu_item_id?: string | null;
  menu_item: { name: string; category?: { name: string } | null } | null;
  /**
   * The add-ins. `price_adjustment` here is already inside `item_price` — never add
   * the two together, or every add-in is counted twice.
   */
  order_item_modifiers: { price_adjustment?: number | null; modifier: { name: string } | null }[];
}

export interface AnalyticsOrder {
  id: string;
  customer_name: string;
  total: number;
  subtotal: number;
  tip_amount: number;
  discount_amount: number;
  status: string;
  payment_status: string;
  order_source: string;
  event_id: string | null;
  created_at: string;
  coupon_id?: string | null;
  stripe_payment_id?: string | null;
  /** From supabase-order-timing.sql — absent on a database that hasn't run it. */
  started_at?: string | null;
  ready_at?: string | null;
  completed_at?: string | null;
  /**
   * Which Place Order button they tapped, from supabase-giving-intent.sql. `true` = said
   * they'd give the $3, `false` = declined, `null`/absent = never asked.
   */
  giving_intent?: boolean | null;
  /** From supabase-secure-payments.sql — see the Order type for what each one means. */
  pricing_mode?: string | null;
  free_reason?: string | null;
  list_subtotal?: number | null;
  stripe_fee?: number | null;
  stripe_net?: number | null;
  payment_method?: string | null;
  card_brand?: string | null;
  refunded_amount?: number | null;
  /** The code on the order. Coupons are admin-only to read, so this is null for anyone else. */
  coupon?: { code: string } | null;
  order_items: AnalyticsItem[];
}

/**
 * The columns that arrive in a migration (or through an embed that might be refused),
 * grouped by the panel that needs them. When PostgREST says one of these isn't there,
 * the WHOLE group is dropped and the query retried — so a database a migration behind
 * still gets a working dashboard, and only the panels that needed the missing columns
 * go quiet, each naming the file that adds them.
 *
 * This replaces a hand-written list of every on/off combination, which was already
 * four entries at two groups and would have been sixty-four at six.
 */
export type ColumnGroup = 'timing' | 'giving' | 'payment' | 'listPrice' | 'coupon' | 'category';

export const COLUMN_GROUPS: Record<
  ColumnGroup,
  {
    /** Column names in the error message that mean "this group isn't here". */
    columns: string[];
    /** Embedded tables whose refusal (no relationship / no permission) means the same. */
    tables: string[];
    /** The migration that adds it, or null when it's not a migration problem. */
    migration: string | null;
  }
> = {
  timing: { columns: ['started_at', 'ready_at', 'completed_at'], tables: [], migration: 'supabase-order-timing.sql' },
  giving: { columns: ['giving_intent'], tables: [], migration: 'supabase-giving-intent.sql' },
  payment: {
    columns: [
      'pricing_mode',
      'free_reason',
      'list_subtotal',
      'stripe_fee',
      'stripe_net',
      'payment_method',
      'card_brand',
      'refunded_amount',
    ],
    tables: [],
    migration: 'supabase-secure-payments.sql',
  },
  listPrice: { columns: ['list_price'], tables: [], migration: 'supabase-secure-payments.sql' },
  // Base schema, but read through an embed: coupons are admin-only since build 2.1, and
  // if the policy (or a renamed foreign key) refuses the embed we'd rather lose the code
  // names than the dashboard.
  coupon: { columns: [], tables: ['coupons'], migration: null },
  category: { columns: [], tables: ['categories'], migration: null },
};

export const ALL_COLUMN_GROUPS = Object.keys(COLUMN_GROUPS) as ColumnGroup[];

/** The dashboard's select string, with whichever optional groups are still on. */
export function analyticsSelect(groups: ReadonlySet<ColumnGroup>): string {
  const has = (g: ColumnGroup) => groups.has(g);
  const orderCols = [
    'id, customer_name, total, subtotal, tip_amount, discount_amount',
    'status, payment_status, order_source, event_id, created_at, coupon_id, stripe_payment_id',
    has('timing') ? COLUMN_GROUPS.timing.columns.join(', ') : '',
    has('giving') ? COLUMN_GROUPS.giving.columns.join(', ') : '',
    has('payment') ? COLUMN_GROUPS.payment.columns.join(', ') : '',
    // `!coupon_id` names the foreign key to follow. code_uses also links orders to
    // coupons, and if PostgREST ever reads that as a second route it refuses an
    // un-hinted embed as ambiguous (PGRST201).
    has('coupon') ? 'coupon:coupons!coupon_id (code)' : '',
  ].filter(Boolean);

  const menuItem = has('category')
    ? 'menu_item:menu_items ( name, category:categories (name) )'
    : 'menu_item:menu_items (name)';

  const itemCols = [
    'quantity, item_price, menu_item_id',
    has('listPrice') ? 'list_price' : '',
    menuItem,
    'order_item_modifiers ( price_adjustment, modifier:modifiers (name) )',
  ].filter(Boolean);

  return `${orderCols.join(', ')}, order_items ( ${itemCols.join(', ')} )`;
}

export interface QueryError {
  code?: string;
  message?: string;
}

/**
 * The column a SELECT says isn't there, or null for any other failure.
 *
 * A select spells it differently from the insert that src/lib/order-insert.ts handles:
 * Postgres reports `column orders.pricing_mode does not exist`, and for an embedded
 * table it uses PostgREST's alias — `column order_items_1.list_price does not exist`.
 * The insert-side spellings (PGRST204 with the name in single quotes, or a quoted
 * `column "x"`) are covered too. Only the bare column name is returned.
 *
 * Deliberately narrow, like missingColumnName(): a real failure mistaken for a missing
 * column would quietly drop a panel instead of showing the red "couldn't load" banner.
 */
export function missingSelectColumn(error: QueryError | null | undefined): string | null {
  if (!error) return null;
  const message = error.message ?? '';
  const unquoted = message.match(/column ([A-Za-z0-9_.]+) does not exist/i);
  if (unquoted) return unquoted[1].split('.').pop() ?? null;

  const known = error.code === 'PGRST204' || error.code === '42703';
  if (!known && !/column .* (does not exist|in the schema cache)/i.test(message)) return null;
  const quoted = message.match(/'([^']+)'|"([^"]+)"/);
  const name = quoted ? (quoted[1] ?? quoted[2] ?? null) : null;
  return name ? (name.split('.').pop() ?? null) : null;
}

/**
 * Which still-enabled group an error says to drop, or null when the error isn't one we
 * can work around (it then surfaces as the error it is).
 */
export function droppableGroup(
  error: QueryError | null | undefined,
  enabled: ReadonlySet<ColumnGroup>,
): ColumnGroup | null {
  if (!error) return null;

  const column = missingSelectColumn(error);
  if (column) {
    for (const g of ALL_COLUMN_GROUPS) {
      if (enabled.has(g) && COLUMN_GROUPS[g].columns.includes(column)) return g;
    }
    return null;
  }

  // An embed refused: no relationship in the schema cache (PGRST200/201), no permission
  // on the table (42501), or no such table (42P01). Matched on the table being NAMED in
  // the message, so a permission error on `orders` itself is never mistaken for one.
  const message = error.message ?? '';
  const embedFailure =
    ['PGRST200', 'PGRST201', '42501', '42P01'].includes(error.code ?? '') ||
    /relationship|permission denied/i.test(message);
  if (!embedFailure) return null;
  for (const g of ALL_COLUMN_GROUPS) {
    if (!enabled.has(g)) continue;
    if (COLUMN_GROUPS[g].tables.some((t) => new RegExp(`\\b${t}\\b`, 'i').test(message))) return g;
  }
  return null;
}

// ─── Paging ──────────────────────────────────────────────────────────────────────

/**
 * PostgREST hands back at most `max-rows` rows (1000 on Supabase) and says nothing
 * when it stops — which is how "All time" used to report the first thousand orders as
 * if they were everything. So every report fetches in pages until the database runs
 * out.
 *
 * It stops on an EMPTY page, not a short one. A project whose max-rows was set lower
 * than our page size would return a "short" page on every request, and stopping there
 * would be the same silent truncation one level down. One extra empty request is the
 * price of never having to know what the server's limit is.
 */
export const PAGE_SIZE = 1000;
/** A runaway guard, not a real limit: 500 pages is half a million orders. */
export const MAX_PAGES = 500;

export interface PagedResult<T> {
  rows: T[];
  error: QueryError | null;
  /** True only if MAX_PAGES was hit — the screens say so rather than pretending. */
  truncated: boolean;
}

export async function fetchAllRows<T>(
  page: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: QueryError | null }>,
  opts: { pageSize?: number; maxPages?: number; onProgress?: (loaded: number) => void } = {},
): Promise<PagedResult<T>> {
  const pageSize = opts.pageSize ?? PAGE_SIZE;
  const maxPages = opts.maxPages ?? MAX_PAGES;
  const rows: T[] = [];

  for (let n = 0; n < maxPages; n++) {
    const from = rows.length;
    const { data, error } = await page(from, from + pageSize - 1);
    if (error) return { rows, error, truncated: false };
    const got = data ?? [];
    if (got.length === 0) return { rows, error: null, truncated: false };
    rows.push(...got);
    opts.onProgress?.(rows.length);
  }
  return { rows, error: null, truncated: true };
}

export interface LoadResult {
  orders: AnalyticsOrder[];
  /** Groups this database turned out not to have — each quiet panel names its file. */
  dropped: ColumnGroup[];
  error: QueryError | null;
  truncated: boolean;
}

/**
 * Loads every order in the window, dropping column groups the database doesn't have.
 *
 * `run(select, from, to)` is one page of the real query — the caller owns the filters
 * (window, cancelled excluded, ordering), this owns the paging and the retrying. On a
 * droppable error the whole load restarts from row 0 with that group off: the rows
 * already fetched had the dropped columns in them, and mixing two shapes in one list is
 * how one panel ends up counting half a window.
 */
export async function loadAnalyticsOrders(
  run: (select: string, from: number, to: number) => PromiseLike<{ data: unknown[] | null; error: QueryError | null }>,
  opts: { pageSize?: number; maxPages?: number; onProgress?: (loaded: number) => void } = {},
): Promise<LoadResult> {
  const enabled = new Set<ColumnGroup>(ALL_COLUMN_GROUPS);
  const dropped: ColumnGroup[] = [];

  // At most one restart per group, plus the first try.
  for (let i = 0; i <= ALL_COLUMN_GROUPS.length; i++) {
    const select = analyticsSelect(enabled);
    const result = await fetchAllRows<unknown>((from, to) => run(select, from, to), opts);
    if (!result.error) {
      return {
        orders: result.rows as AnalyticsOrder[],
        dropped,
        error: null,
        truncated: result.truncated,
      };
    }
    const group = droppableGroup(result.error, enabled);
    if (!group) return { orders: [], dropped, error: result.error, truncated: false };
    enabled.delete(group);
    dropped.push(group);
  }
  return { orders: [], dropped, error: { message: 'Could not load orders' }, truncated: false };
}

// ─── How an order was paid ───────────────────────────────────────────────────────

/**
 * The menu item every write-in order is filed under. MUST equal CUSTOM_ORDER_ITEM_ID in
 * src/lib/access-code.ts — copied rather than imported because that module is a client
 * module that opens a Supabase connection, and this one has to run in a plain test.
 * analytics.test.ts reads access-code.ts and fails if the two ever drift.
 */
export const WRITE_IN_MENU_ITEM_ID = 'c0570000-0000-4000-8000-000000000002';

export type PaymentKind = 'paid' | 'free_event' | 'free_code' | 'write_in' | 'free_menu' | 'unpaid';

export const PAYMENT_KINDS: PaymentKind[] = ['paid', 'free_event', 'free_code', 'write_in', 'free_menu', 'unpaid'];

export const PAYMENT_KIND_LABELS: Record<PaymentKind, string> = {
  paid: 'Paid by card',
  free_event: 'Free — event',
  free_code: 'Free — code',
  write_in: 'Write-in',
  free_menu: 'Free — $0 on the menu',
  unpaid: 'Unpaid',
};

/** Short form for a badge next to an order. */
export const PAYMENT_KIND_SHORT: Record<PaymentKind, string> = {
  paid: 'Paid',
  free_event: 'Free event',
  free_code: 'Free by code',
  write_in: 'Write-in',
  free_menu: '$0 on menu',
  unpaid: 'Unpaid',
};

const FREE_REASON_KIND: Record<string, PaymentKind> = {
  event: 'free_event',
  code: 'free_code',
  write_in: 'write_in',
  menu: 'free_menu',
};

/** Just what paymentKind() reads, so both admin pages' order shapes fit. */
export interface KindInput {
  total: number;
  subtotal?: number | null;
  discount_amount?: number | null;
  payment_status: string;
  free_reason?: string | null;
  event_id?: string | null;
  coupon_id?: string | null;
  order_items?: { menu_item_id?: string | null }[] | null;
}

/**
 * Paid, free (and why), or unpaid.
 *
 * `payment_status` decides paid vs not, because that is what the server set after
 * Stripe said yes. For a free order, `free_reason` (written by the server since build
 * 2.1) says why. Older orders don't have it, so they get a best guess, in this order:
 * the write-in menu item is unmistakable; then a code that took off the whole
 * subtotal; then an event on the order (the only other way a priced drink came to $0);
 * then a code at all; and otherwise the drink must have been $0 on the menu. The guess
 * is flagged so the screens can say how many rows it covers.
 */
export function paymentKind(order: KindInput): { kind: PaymentKind; guessed: boolean } {
  if (order.payment_status === 'paid') return { kind: 'paid', guessed: false };
  if (order.payment_status === 'unpaid') return { kind: 'unpaid', guessed: false };

  const stored = order.free_reason ? FREE_REASON_KIND[order.free_reason] : undefined;
  if (stored) return { kind: stored, guessed: false };

  const items = order.order_items ?? [];
  if (items.some((i) => i.menu_item_id === WRITE_IN_MENU_ITEM_ID)) return { kind: 'write_in', guessed: true };
  const subtotal = toCents(order.subtotal);
  const discount = toCents(order.discount_amount);
  if (order.coupon_id && subtotal > 0 && discount >= subtotal) return { kind: 'free_code', guessed: true };
  if (order.event_id) return { kind: 'free_event', guessed: true };
  if (order.coupon_id) return { kind: 'free_code', guessed: true };
  return { kind: 'free_menu', guessed: true };
}

export function isFreeKind(kind: PaymentKind): boolean {
  return kind !== 'paid' && kind !== 'unpaid';
}

const METHOD_LABELS: Record<string, string> = {
  card: 'Card',
  apple_pay: 'Apple Pay',
  google_pay: 'Google Pay',
  link: 'Link',
  samsung_pay: 'Samsung Pay',
  cashapp: 'Cash App Pay',
  us_bank_account: 'Bank account',
  amazon_pay: 'Amazon Pay',
  card_present: 'Card reader',
};

const BRAND_LABELS: Record<string, string> = {
  visa: 'Visa',
  mastercard: 'Mastercard',
  amex: 'American Express',
  discover: 'Discover',
  diners: 'Diners Club',
  jcb: 'JCB',
  unionpay: 'UnionPay',
  cartes_bancaires: 'Cartes Bancaires',
  eftpos_au: 'eftpos',
  interac: 'Interac',
};

function titleCase(raw: string): string {
  return raw
    .split(/[_\s]+/)
    .filter(Boolean)
    .map((w) => w[0].toUpperCase() + w.slice(1))
    .join(' ');
}

/** "apple_pay" → "Apple Pay". Unknown methods are title-cased rather than hidden. */
export function paymentMethodLabel(raw: string | null | undefined): string | null {
  if (!raw) return null;
  return METHOD_LABELS[raw] ?? titleCase(raw);
}

export function cardBrandLabel(raw: string | null | undefined): string | null {
  if (!raw) return null;
  return BRAND_LABELS[raw] ?? titleCase(raw);
}

/**
 * The Stripe dashboard page for a PaymentIntent. Test-mode payments live under /test,
 * and a live-mode link to a test payment is a "not found" page — so the publishable
 * key decides which, since it's the one key the browser has.
 */
export function stripeDashboardUrl(paymentId: string, publishableKey: string | null | undefined): string {
  const test = (publishableKey ?? '').startsWith('pk_test');
  return `https://dashboard.stripe.com${test ? '/test' : ''}/payments/${encodeURIComponent(paymentId)}`;
}

// ─── Money ───────────────────────────────────────────────────────────────────────

/** Cancelled orders were never made and never paid for: they count nowhere. */
export function countable<T extends { status: string }>(orders: T[]): T[] {
  return orders.filter((o) => o.status !== 'cancelled');
}

/** Just what the money totals read, so both admin pages' order shapes fit. */
export interface MoneyInput extends KindInput {
  tip_amount?: number | null;
  refunded_amount?: number | null;
  stripe_fee?: number | null;
  stripe_net?: number | null;
  stripe_payment_id?: string | null;
  list_subtotal?: number | null;
}

/** What the drinks sold for on one order: after codes, without the donation. Never below 0. */
export function orderSalesCents(o: MoneyInput): number {
  return Math.max(0, toCents(o.total) - toCents(o.tip_amount));
}

/**
 * What was given away on one order: the drinks at menu prices, minus what they were
 * sold for. Covers free events, percent-off and custom prices, and codes, all at once.
 * Null when the order didn't record its menu value (everything before
 * supabase-secure-payments.sql) — those are left out and counted as not covered,
 * never treated as "nothing given away".
 *
 * Floored at zero per order: a custom event can price a drink ABOVE the menu, and
 * reporting that as negative generosity would only confuse the total.
 */
export function orderGivenAwayCents(o: MoneyInput): number | null {
  if (o.list_subtotal === null || o.list_subtotal === undefined) return null;
  return Math.max(0, toCents(o.list_subtotal) - orderSalesCents(o));
}

export interface MoneySummary {
  orderCount: number;
  /** Σ (total − donation): the drinks, after codes, before refunds. */
  salesCents: number;
  /** Σ tip_amount. Counter (tablet) only since build 2.1. */
  donationCents: number;
  /** Σ discount_amount: what codes took off. */
  discountCents: number;
  /** Orders paid by card, and the Σ total charged on them before refunds. */
  paidCount: number;
  paidTotalCents: number;
  /** Σ refunded_amount, and how many orders had any. */
  refundCents: number;
  refundedCount: number;
  /** paidTotal − refunds: what card customers actually ended up paying. */
  collectedCents: number;
  /**
   * Stripe's fee and net, summed only over the paid orders Stripe has reported them
   * for. `feeReportedCount` of `paidCount` is the coverage, and both screens show it.
   */
  feeCents: number;
  /** Σ stripe_net − refunds on those same reported orders: what reached the bank. */
  netCents: number;
  feeReportedCount: number;
  /** Paid orders with no Stripe payment id on them — should never happen. */
  paidWithoutStripeId: number;
  /** Null with no paid orders: an average over nothing is not $0. */
  avgPaidOrderCents: number | null;
  /** How the orders were paid, by kind, and how many kinds were guessed. */
  kinds: Record<PaymentKind, number>;
  freeCount: number;
  guessedKinds: number;
  /** Σ orderGivenAwayCents over the orders that recorded a menu value. */
  givenAwayCents: number;
  givenAwayCoveredCount: number;
}

/**
 * Totals over whatever list it's given. Callers pass `countable(...)` — the dashboard's
 * query already excludes cancelled orders, and Order History filters them out here so
 * its tiles mean exactly what the dashboard's do.
 *
 * On `netCents`: Stripe's `net` on a charge is the amount minus the fee, and a refund
 * is a separate balance transaction that isn't in it. So refunds are taken off here,
 * once, and only for the orders whose net we actually have.
 */
export function summarizeMoney(orders: MoneyInput[]): MoneySummary {
  const kinds = Object.fromEntries(PAYMENT_KINDS.map((k) => [k, 0])) as Record<PaymentKind, number>;
  let salesCents = 0;
  let donationCents = 0;
  let discountCents = 0;
  let paidCount = 0;
  let paidTotalCents = 0;
  let refundCents = 0;
  let refundedCount = 0;
  let paidRefundCents = 0;
  let feeCents = 0;
  let netCents = 0;
  let feeReportedCount = 0;
  let paidWithoutStripeId = 0;
  let guessedKinds = 0;
  let givenAwayCents = 0;
  let givenAwayCoveredCount = 0;

  for (const o of orders) {
    salesCents += orderSalesCents(o);
    donationCents += Math.max(0, toCents(o.tip_amount));
    discountCents += Math.max(0, toCents(o.discount_amount));

    const refunded = Math.max(0, toCents(o.refunded_amount));
    refundCents += refunded;
    if (refunded > 0) refundedCount++;

    const { kind, guessed } = paymentKind(o);
    kinds[kind]++;
    if (guessed) guessedKinds++;

    if (kind === 'paid') {
      paidCount++;
      paidTotalCents += toCents(o.total);
      paidRefundCents += refunded;
      if (!o.stripe_payment_id) paidWithoutStripeId++;
      if (o.stripe_fee !== null && o.stripe_fee !== undefined) {
        feeReportedCount++;
        feeCents += toCents(o.stripe_fee);
        // A fee without a net is still a fee; net falls back to charge − fee.
        const net =
          o.stripe_net !== null && o.stripe_net !== undefined
            ? toCents(o.stripe_net)
            : toCents(o.total) - toCents(o.stripe_fee);
        netCents += net - refunded;
      }
    }

    const given = orderGivenAwayCents(o);
    if (given !== null) {
      givenAwayCoveredCount++;
      givenAwayCents += given;
    }
  }

  return {
    orderCount: orders.length,
    salesCents,
    donationCents,
    discountCents,
    paidCount,
    paidTotalCents,
    refundCents,
    refundedCount,
    collectedCents: paidTotalCents - paidRefundCents,
    feeCents,
    netCents,
    feeReportedCount,
    paidWithoutStripeId,
    avgPaidOrderCents: paidCount ? Math.round(paidTotalCents / paidCount) : null,
    kinds,
    freeCount: kinds.free_event + kinds.free_code + kinds.write_in + kinds.free_menu,
    guessedKinds,
    givenAwayCents,
    givenAwayCoveredCount,
  };
}

// ─── The dashboard summary ───────────────────────────────────────────────────────

export interface Row {
  name: string;
  count: number;
}

export interface CodeRow extends Row {
  /** `count` is cents off; this is how many orders used the code. */
  uses: number;
}

export interface Summary extends MoneySummary {
  drinkCount: number;
  /** Null with no orders. */
  drinksPerOrder: number | null;
  mobileOrders: number;
  counterOrders: number;
  /** Tapped "Place Order & Give $3". A stated intention, never a receipt. */
  gaveYes: number;
  /** Tapped "Place Order — No Donation". */
  gaveNo: number;
  hotDrinks: number;
  icedDrinks: number;
  unknownDrinks: number;
  byHour: { hour: number; count: number }[];
  /** All seven days, Sunday first, zeros included — a weekday with no orders is an answer. */
  byWeekday: Row[];
  topItems: Row[];
  topModifiers: Row[];
  /** Cents, at the price charged, before order-level codes. */
  salesByDrink: Row[];
  salesByCategory: Row[];
  /** Cents: (list_price − item_price) × qty, where the drink recorded a menu price. */
  givenAwayByDrink: Row[];
  discountsByCode: CodeRow[];
  /** Paid orders by how they paid, and card brands. "Not reported yet" included. */
  paymentMethods: Row[];
  cardBrands: Row[];
}

export const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

const NOT_REPORTED = 'Not reported yet';

/** Biggest first, ties broken alphabetically so the order is stable between refreshes. */
export function rankCounts(counts: Map<string, number>, limit: number): Row[] {
  return [...counts.entries()]
    .map(([name, count]) => ({ name, count }))
    .filter((r) => r.count > 0)
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
    .slice(0, limit);
}

function bump(map: Map<string, number>, key: string, by: number) {
  map.set(key, (map.get(key) ?? 0) + by);
}

/**
 * Everything the dashboard shows about a set of orders. Pass it the filtered list; the
 * events table runs it once per event over the same fetched set, so a row in that table
 * and the tiles above it, filtered to that event, can never disagree.
 */
export function summarize(orders: AnalyticsOrder[]): Summary {
  const money = summarizeMoney(orders);

  const itemCounts = new Map<string, number>();
  const modCounts = new Map<string, number>();
  const hourCounts = new Map<number, number>();
  const weekdayCounts = new Array<number>(7).fill(0);
  const drinkSales = new Map<string, number>();
  const categorySales = new Map<string, number>();
  const drinkGiven = new Map<string, number>();
  const codeCents = new Map<string, number>();
  const codeUses = new Map<string, number>();
  const methods = new Map<string, number>();
  const brands = new Map<string, number>();

  let drinkCount = 0;
  let mobileOrders = 0;
  let counterOrders = 0;
  let gaveYes = 0;
  let gaveNo = 0;
  let hotDrinks = 0;
  let icedDrinks = 0;
  let unknownDrinks = 0;

  for (const order of orders) {
    if (order.order_source === 'mobile') mobileOrders++;
    else counterOrders++;

    // Strictly true/false. `null` and `undefined` are "never asked" — a counter order, a
    // write-in, or an order from before the migration — and must not be counted as a no.
    if (order.giving_intent === true) gaveYes++;
    else if (order.giving_intent === false) gaveNo++;

    const placed = new Date(order.created_at);
    hourCounts.set(placed.getHours(), (hourCounts.get(placed.getHours()) ?? 0) + 1);
    weekdayCounts[placed.getDay()]++;

    if (order.payment_status === 'paid') {
      bump(methods, paymentMethodLabel(order.payment_method) ?? NOT_REPORTED, 1);
      // Brand only means something for a card (wallets are cards underneath, and Stripe
      // reports the brand for those too); a missing brand on a reported method is just
      // not shown, rather than inflating "not reported".
      const brand = cardBrandLabel(order.card_brand);
      if (brand) bump(brands, brand, 1);
      else if (!order.payment_method) bump(brands, NOT_REPORTED, 1);
    }

    // A code is named by its text when we can read it. Coupons are admin-only, so a
    // null embed on an order that HAS a coupon_id means "not allowed to read it", not
    // "no code"; it is still counted, under a name that says so.
    const discount = Math.max(0, toCents(order.discount_amount));
    if (order.coupon_id || discount > 0) {
      const name = order.coupon?.code
        ? order.coupon.code.toUpperCase()
        : order.coupon_id
          ? 'A code we can’t read'
          : 'No code recorded';
      bump(codeCents, name, discount);
      bump(codeUses, name, 1);
    }

    for (const item of order.order_items ?? []) {
      const qty = item.quantity ?? 1;
      drinkCount += qty;

      const name = item.menu_item?.name ?? 'Unknown';
      bump(itemCounts, name, qty);

      // item_price already includes the add-ins (see AnalyticsItem).
      const line = Math.max(0, toCents(item.item_price)) * qty;
      bump(drinkSales, name, line);
      bump(categorySales, item.menu_item?.category?.name ?? 'No category', line);

      if (item.list_price !== null && item.list_price !== undefined) {
        bump(drinkGiven, name, Math.max(0, toCents(item.list_price) - toCents(item.item_price)) * qty);
      }

      const modNames = (item.order_item_modifiers ?? []).map((m) => m.modifier?.name);
      for (const modName of modNames) {
        if (modName) bump(modCounts, modName, qty);
      }

      const temp = drinkTemperature(name, modNames);
      if (temp === 'hot') hotDrinks += qty;
      else if (temp === 'iced') icedDrinks += qty;
      else unknownDrinks += qty;
    }
  }

  const discountsByCode: CodeRow[] = rankCounts(codeCents, 50).map((r) => ({
    ...r,
    uses: codeUses.get(r.name) ?? 0,
  }));
  // A code used only on $0 orders (an unlock-only or priority-only code) took nothing
  // off, but it was still used; list it after the ones that did.
  for (const [name, uses] of codeUses) {
    if (!discountsByCode.some((r) => r.name === name)) discountsByCode.push({ name, count: 0, uses });
  }

  return {
    ...money,
    drinkCount,
    drinksPerOrder: orders.length ? drinkCount / orders.length : null,
    mobileOrders,
    counterOrders,
    gaveYes,
    gaveNo,
    hotDrinks,
    icedDrinks,
    unknownDrinks,
    byHour: [...hourCounts.entries()]
      .map(([hour, count]) => ({ hour, count }))
      .sort((a, b) => a.hour - b.hour),
    byWeekday: WEEKDAYS.map((name, i) => ({ name, count: weekdayCounts[i] })),
    topItems: rankCounts(itemCounts, 8),
    topModifiers: rankCounts(modCounts, 8),
    salesByDrink: rankCounts(drinkSales, 12),
    salesByCategory: rankCounts(categorySales, 12),
    givenAwayByDrink: rankCounts(drinkGiven, 8),
    discountsByCode,
    paymentMethods: rankCounts(methods, 10),
    cardBrands: rankCounts(brands, 10),
  };
}

// ─── Events ──────────────────────────────────────────────────────────────────────

export interface EventLike {
  id: string;
  name: string;
  is_all_free?: boolean | null;
  pricing_mode?: string | null;
  sale_percent?: number | string | null;
}

/** How an event priced the menu, in the fewest words. */
export function eventPricingLabel(event: EventLike | null | undefined): string {
  if (!event) return 'Normal';
  const mode = event.pricing_mode ?? (event.is_all_free ? 'free' : 'normal');
  // is_all_free wins, exactly as in eventPricingFromRows(): the two are kept in step by a
  // trigger, and if they ever disagree "free" is the one that actually happened.
  if (event.is_all_free || mode === 'free') return 'Free';
  if (mode === 'sale') {
    const pct = Number(event.sale_percent ?? 0);
    return Number.isFinite(pct) && pct > 0 ? `${+pct.toFixed(2)}% off` : 'Normal';
  }
  if (mode === 'custom') return 'Custom';
  return 'Normal';
}

const ORDER_MODE_LABEL: Record<string, string> = { normal: 'Normal', free: 'Free', sale: '% off', custom: 'Custom' };

/**
 * The pricing column in the events table. An event can be switched from "free" to
 * "normal" after the fact, so the event's CURRENT setting can misdescribe the orders it
 * holds. When the orders recorded their own mode (build 2.1 onwards) that wins, and a
 * mix is reported as a mix; otherwise it falls back to the event's setting.
 */
export function eventRowPricing(event: EventLike | null | undefined, orders: { pricing_mode?: string | null }[]): string {
  const modes = new Set(orders.map((o) => o.pricing_mode).filter((m): m is string => !!m));
  if (modes.size > 1) return 'Mixed';
  const current = eventPricingLabel(event);
  if (modes.size === 1) {
    const only = [...modes][0];
    // Same mode as now → the event's own label carries the percentage.
    const nowMode = event?.is_all_free ? 'free' : (event?.pricing_mode ?? 'normal');
    if (only === nowMode) return current;
    return ORDER_MODE_LABEL[only] ?? current;
  }
  return current;
}

// ─── Formatting ──────────────────────────────────────────────────────────────────

const USD = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });

/** "$1,234.56" — thousands separated, because the dashboard's totals get there. */
export function formatMoney(cents: number): string {
  return USD.format(Math.round(cents) / 100);
}

/** The same, or "—" when there's no answer. */
export function formatMoneyOrDash(cents: number | null | undefined): string {
  return cents === null || cents === undefined ? '—' : formatMoney(cents);
}

// ─── CSV ─────────────────────────────────────────────────────────────────────────

/**
 * One CSV cell. Strings that start with = + - @ (or a tab / carriage return) are
 * prefixed with a single quote: a customer types their own name, and a "name" of
 * `=HYPERLINK(...)` would otherwise run as a formula the moment an admin opens the
 * export in Excel or Sheets. Numbers are written bare so they stay numbers — and none
 * of ours are negative, so they never need the guard.
 */
export function csvCell(value: string | number | boolean | null | undefined): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : '';
  let s = String(value);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  if (/[",\r\n]/.test(s)) s = `"${s.replace(/"/g, '""')}"`;
  return s;
}

export function csvLine(cells: (string | number | boolean | null | undefined)[]): string {
  return cells.map(csvCell).join(',');
}

function pad2(n: number) {
  return n < 10 ? `0${n}` : String(n);
}

/** Local date and 24-hour time, as a spreadsheet will sort them. */
export function localDateParts(iso: string): { date: string; time: string } {
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return { date: '', time: '' };
  return {
    date: `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`,
    time: `${pad2(d.getHours())}:${pad2(d.getMinutes())}`,
  };
}

/** Dollars for a CSV money cell ("4.75"), or blank when the value isn't known. */
function csvDollars(value: number | null | undefined): string {
  if (value === null || value === undefined) return '';
  return (toCents(value) / 100).toFixed(2);
}

export const CSV_HEADER = [
  'Date',
  'Time',
  'Name',
  'Source',
  'Status',
  'Payment status',
  'Free reason',
  'Event',
  'Pricing mode',
  'Code',
  'Drinks',
  'Subtotal',
  'Discount',
  'Donation',
  'Total',
  'Refunded',
  'Stripe fee',
  'Net',
  'Payment method',
  'Card brand',
  'Stripe payment id',
];

/**
 * The orders as a spreadsheet, one row per order, in the order given. Money is in
 * dollars. A blank fee/net means Stripe hasn't reported it — never zero. A free reason
 * marked "(best guess)" is an older order that didn't record one; see paymentKind().
 *
 * Starts with a byte-order mark so Excel opens it as UTF-8 (names with accents), and
 * uses CRLF, which every spreadsheet reads.
 */
export function ordersCsv(orders: AnalyticsOrder[], eventNames: Record<string, string>): string {
  const reasonWord: Record<PaymentKind, string> = {
    paid: '',
    unpaid: '',
    free_event: 'event',
    free_code: 'code',
    write_in: 'write_in',
    free_menu: 'menu',
  };

  const lines = [csvLine(CSV_HEADER)];
  for (const o of orders) {
    const { date, time } = localDateParts(o.created_at);
    const { kind, guessed } = paymentKind(o);
    const reason = reasonWord[kind] ? `${reasonWord[kind]}${guessed ? ' (best guess)' : ''}` : '';
    const drinks = (o.order_items ?? []).reduce((n, i) => n + (i.quantity ?? 1), 0);
    lines.push(
      csvLine([
        date,
        time,
        o.customer_name,
        o.order_source,
        o.status,
        o.payment_status,
        reason,
        o.event_id ? (eventNames[o.event_id] ?? 'Deleted event') : '',
        o.pricing_mode ?? '',
        o.coupon?.code ?? (o.coupon_id ? '(code not readable)' : ''),
        drinks,
        csvDollars(o.subtotal),
        csvDollars(o.discount_amount),
        csvDollars(o.tip_amount),
        csvDollars(o.total),
        csvDollars(o.refunded_amount),
        csvDollars(o.stripe_fee),
        csvDollars(o.stripe_net),
        o.payment_method ?? '',
        o.card_brand ?? '',
        o.stripe_payment_id ?? '',
      ]),
    );
  }
  return `﻿${lines.join('\r\n')}\r\n`;
}
