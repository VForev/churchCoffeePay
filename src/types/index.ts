import type { FreeReason, PricingMode } from '@/lib/pricing';

export interface Category {
  id: string;
  name: string;
  display_order: number;
  is_active: boolean;
}

export interface MenuItem {
  id: string;
  category_id: string;
  name: string;
  description: string | null;
  base_price: number;
  image_url: string | null;
  /** Admin took it off the menu entirely — customers never see it. */
  is_available: boolean;
  /** Barista ran out today — customers see it greyed out as "Sold Out". */
  is_sold_out: boolean;
  is_free: boolean;
  display_order: number;
  category?: Category;
  modifier_groups?: ModifierGroup[];
}

export interface ModifierGroup {
  id: string;
  name: string;
  is_required: boolean;
  allow_multiple: boolean;
  display_order: number;
  modifiers?: Modifier[];
}

export interface Modifier {
  id: string;
  group_id: string;
  name: string;
  price_adjustment: number;
  is_default: boolean;
  /** Admin removed the option entirely. */
  is_available: boolean;
  /** Barista ran out today (e.g. out of oat milk). */
  is_sold_out: boolean;
  display_order: number;
  /** Set per-drink from item_modifier_overrides — always applied, customer cannot remove it. */
  is_locked?: boolean;
}

export interface ItemModifierGroup {
  id: string;
  menu_item_id: string;
  modifier_group_id: string;
  display_order: number;
}

/**
 * Per-drink control over a single modifier option. Lets an Americano hide every
 * Milk option while a Latte still offers them, or lock "Whole Milk" as included.
 */
export interface ItemModifierOverride {
  id: string;
  menu_item_id: string;
  modifier_id: string;
  is_hidden: boolean;
  is_locked: boolean;
}

export interface ShopSettings {
  id: number;
  service_title: string;
  service_subtitle: string;
  donations_enabled: boolean;
  donation_label: string;
  /** Comma-separated dollar amounts, e.g. "1,2,5". */
  donation_presets: string;
  /** When false, the coupon box is hidden from checkout and the tablet. */
  coupons_enabled: boolean;
  ordering_override: OrderingOverride;
  closed_message: string;
  /**
   * Spam-order limit. Enforced by a database trigger, not by the app — see
   * src/lib/rate-limit.ts and supabase-order-rate-limit.sql. More than
   * `spam_max_orders` orders from one phone (or one name) inside
   * `spam_window_minutes` is refused. Counter orders are always exempt.
   */
  spam_limit_enabled: boolean;
  spam_max_orders: number;
  spam_window_minutes: number;
  /**
   * "Text me when it's ready" (Telnyx). Off by default, and the box only appears when
   * the server is ALSO switched on (SMS_ENABLED=true plus the Telnyx keys) — so a
   * shop can't start texting by ticking a box before carrier registration is done.
   * Added by supabase-sms-notifications.sql.
   */
  sms_enabled: boolean;
}

/**
 * 'locked' is 'closed' with no way round it: access codes stop working too, so nobody
 * can order at all. Everything else lets an approved group through with a code.
 */
export type OrderingOverride = 'auto' | 'open' | 'closed' | 'locked';

/**
 * A code that lets a specific group order while the shop is otherwise closed
 * (e.g. a brothers' meeting during youth service). Managed at /admin/access-codes.
 */
export interface AccessCode {
  id: string;
  code: string;
  /** Who it's for, e.g. "Brothers Meeting" — admin-facing only. */
  label: string;
  is_active: boolean;
  /** When set, the code only unlocks this one category (e.g. Tea). NULL = whole menu. */
  allowed_category_id: string | null;
  /** When true, the code also shows a free-text "write your own order" box. */
  allow_custom_order: boolean;
  /** Fine print shown beside the write-in box, e.g. "if we can't make it, we won't, sorry." */
  custom_order_note: string | null;
  created_at: string;
}

export interface OrderingHours {
  /** 0 = Sunday ... 6 = Saturday, matching JavaScript's Date.getDay(). */
  day_of_week: number;
  is_open: boolean;
  /** "HH:MM:SS" from Postgres. */
  open_time: string;
  close_time: string;
}

export interface Order {
  id: string;
  customer_name: string;
  customer_phone: string | null;
  status: OrderStatus;
  subtotal: number;
  /** Stores the customer's donation. Kept as `tip_amount` to match the existing column. */
  tip_amount: number;
  total: number;
  discount_amount: number;
  payment_status: PaymentStatus;
  stripe_payment_id: string | null;
  coupon_id: string | null;
  order_source: OrderSource;
  event_id: string | null;
  created_at: string;
  /**
   * When the barista tapped "Start Making" / "Mark Ready" / "Order Picked Up".
   * Added by supabase-order-timing.sql, so they're optional: orders taken before it
   * have none. Read them through src/lib/order-timing.ts, never by subtracting dates
   * inline — the "how long did it take" numbers have to agree across three screens.
   */
  started_at?: string | null;
  ready_at?: string | null;
  completed_at?: string | null;
  /**
   * Which browser placed the order — a random localStorage id, not a person. Only
   * used by the spam-order limit (supabase-order-rate-limit.sql).
   */
  device_id?: string | null;
  /**
   * Which Place Order button the customer tapped: `true` = "Give $3", `false` = "No
   * Donation", `null`/absent = never asked (counter orders, write-ins, and everything
   * from before supabase-giving-intent.sql).
   *
   * The choice, not the money — Pushpay never tells us whether the $3 arrived. See
   * src/lib/giving.ts before reporting it anywhere.
   */
  giving_intent?: boolean | null;
  /**
   * Placed with a priority code — goes ahead of every order not yet started. Optional:
   * added by supabase-codes.sql. Sort the queue through src/lib/priority.ts.
   */
  is_priority?: boolean;
  archived_at: string | null;
  /**
   * When the cup labels were printed. NULL means "not printed yet" — the print
   * agent on the shop PC watches this, so setting it back to NULL reprints.
   */
  label_printed_at: string | null;
  /**
   * Which cups have actually come off the roll, by the numbering in src/lib/cups.ts.
   * Accumulated by the print agent and never cleared by a reprint — it answers the
   * barista's "have I printed cup 3 yet?" on a multi-drink order. Optional: added by
   * supabase-manual-printing.sql.
   */
  label_printed_cups?: number[] | null;
  /**
   * When a barista flagged something as having gone wrong with this order. NULL = fine.
   * Set from the barista board; see src/lib/order-issues.ts.
   */
  issue_flagged_at?: string | null;
  /** What went wrong, in the barista's words. */
  issue_note?: string | null;
  /**
   * How the order was priced and paid — written by the server when it creates the
   * order (supabase-secure-payments.sql). All optional: older orders have none.
   */
  /** The running event's pricing mode when the order was placed; null = no event. */
  pricing_mode?: PricingMode | null;
  /** Why a $0 order was $0; null on a paid order. See src/lib/pricing.ts. */
  free_reason?: FreeReason | null;
  /** The same drinks at menu prices — what a free or discounted order was "worth". */
  list_subtotal?: number | null;
  /** Stripe's fee and what actually reached the bank, once Stripe reports them. */
  stripe_fee?: number | null;
  stripe_net?: number | null;
  /** 'card', 'apple_pay', 'google_pay', 'link' … — never the card number. */
  payment_method?: string | null;
  card_brand?: string | null;
  /** Dollars refunded through Stripe (kept in step by the webhook). 0 = none. */
  refunded_amount?: number | null;
  refunded_at?: string | null;
  /** How many drink rows the order has; stamped by the server. */
  item_count?: number | null;
  order_items?: OrderItem[];
}

export type OrderStatus = 'pending' | 'in_progress' | 'ready' | 'completed' | 'cancelled';
export type PaymentStatus = 'unpaid' | 'paid' | 'free';
export type OrderSource = 'counter' | 'mobile';

export interface OrderItem {
  id: string;
  order_id: string;
  menu_item_id: string;
  quantity: number;
  /** What ONE of this drink was charged at, add-ins included, after event pricing. */
  item_price: number;
  /** The same, at menu prices (supabase-secure-payments.sql). Optional on older rows. */
  list_price?: number | null;
  special_instructions: string | null;
  menu_item?: MenuItem;
  modifiers?: OrderItemModifier[];
}

export interface OrderItemModifier {
  id: string;
  order_item_id: string;
  modifier_id: string;
  price_adjustment: number;
  modifier?: Modifier;
}

export interface Event {
  id: string;
  name: string;
  /** Kept in step with `pricing_mode = 'free'` by a trigger. Read pricing_mode instead. */
  is_all_free: boolean;
  is_active: boolean;
  created_at: string;
  /** How this event prices the menu (supabase-secure-payments.sql). See src/lib/pricing.ts. */
  pricing_mode?: PricingMode;
  /** 0–100, for pricing_mode 'sale'. */
  sale_percent?: number;
}

export interface EventItemPrice {
  id: string;
  event_id: string;
  menu_item_id: string;
  override_price: number;
  is_free: boolean;
}

export interface EventModifierPrice {
  id: string;
  event_id: string;
  modifier_id: string;
  override_price: number;
}

export interface Coupon {
  id: string;
  code: string;
  discount_type: DiscountType;
  discount_value: number;
  max_uses: number | null;
  times_used: number;
  is_active: boolean;
  expires_at: string | null;
  /** A priority code: orders placed with it jump the queue (supabase-codes.sql). */
  is_priority?: boolean;
  /**
   * The access-code half, merged in by supabase-codes.sql — all optional, because a
   * database that hasn't run it has none of them. Read them through src/lib/codes.ts.
   */
  /** Who it's for, e.g. "Pastor Mike" — admin-facing only. */
  label?: string;
  /** Lets this code order while the shop is closed (never past Lock Everything). */
  unlocks_ordering?: boolean;
  /** When set, the unlock only covers this one category. NULL = whole menu. */
  allowed_category_id?: string | null;
  /** When true, unlocking also shows the free-text "write your own order" box. */
  allow_custom_order?: boolean;
  custom_order_note?: string | null;
  created_at: string;
}

/** One code on one order — the "who used which code" record (supabase-codes.sql). */
export interface CodeUse {
  id: string;
  coupon_id: string | null;
  /** A copy of the code's text, so deleting the code doesn't blank its history. */
  code: string;
  order_id: string | null;
  customer_name: string;
  order_source: OrderSource | null;
  unlocked: boolean;
  priority: boolean;
  discount_amount: number;
  used_at: string;
}

export type DiscountType = 'percentage' | 'fixed_amount' | 'free_item';

export interface InventoryItem {
  id: string;
  name: string;
  unit: string;
  current_stock: number;
  low_stock_threshold: number;
  created_at: string;
}

export interface ItemIngredient {
  id: string;
  inventory_item_id: string;
  menu_item_id: string | null;
  modifier_id: string | null;
  quantity_used: number;
  inventory_item?: InventoryItem;
}

export interface InventoryLog {
  id: string;
  inventory_item_id: string;
  change_amount: number;
  reason: 'order' | 'restock' | 'adjustment' | 'waste';
  order_id: string | null;
  created_at: string;
  inventory_item?: InventoryItem;
}

// Cart types (client-side only)
export interface CartItem {
  id: string; // client-generated unique id
  menu_item: MenuItem;
  quantity: number;
  selected_modifiers: Modifier[];
  special_instructions: string;
  /**
   * What ONE of this drink costs, in integer cents, under the running event — from
   * `unitPrice()` in src/lib/pricing.ts. Always set by src/lib/cart-store.ts, which
   * re-prices every line whenever the event changes. Optional only so a screen that
   * builds its own cart lines (the tablet) isn't forced to carry it.
   */
  unit_cents?: number;
  /**
   * unit price × quantity, in DOLLARS, for display only. Derived from cents
   * (`fromCents(unit_cents * quantity)`) so it is always a whole number of cents —
   * never `item_total / quantity` arithmetic on a float.
   */
  item_total: number;
}

/**
 * The customer's cart (src/lib/cart-store.ts). The `_cents` fields are the truth; the
 * dollar fields are the same numbers divided by 100, kept for display. /checkout sends
 * `total_cents` to the server as `expected_total_cents`, and the server refuses to
 * charge if its own total differs — so it must be exact, which a float total isn't.
 */
export interface CartState {
  items: CartItem[];
  subtotal: number;
  discount_amount: number;
  /** A phone's donation goes to Pushpay, never through Stripe — always 0 on /checkout. */
  donation_amount: number;
  total: number;
  subtotal_cents: number;
  discount_cents: number;
  donation_cents: number;
  total_cents: number;
  coupon: Coupon | null;
  customer_name: string;
}
