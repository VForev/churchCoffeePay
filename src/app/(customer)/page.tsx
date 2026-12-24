'use client';

import { useState, useEffect, useCallback } from 'react';
import { supabase } from '@/lib/supabase';
import { cartStore } from '@/lib/cart-store';
import { useCart } from '@/lib/hooks';
import { fetchShopConfig, getShopStatus, canOrderNow, DEFAULT_SETTINGS } from '@/lib/shop';
import {
  clearActiveUnlock,
  getActiveUnlock,
  unlockAllowsCategory,
  type AccessUnlock,
} from '@/lib/access-code';
import { fetchItemModifierGroups } from '@/lib/menu';
import { fetchEventPricing, subscribeEventPricing } from '@/lib/event-pricing';
import { formatCents, isEverythingFree, type EventPricing } from '@/lib/pricing';
import CategoryTabs from '@/components/menu/CategoryTabs';
import MenuCard from '@/components/menu/MenuCard';
import ModifierSelector from '@/components/menu/ModifierSelector';
import ShopBanner, { ClosedNotice } from '@/components/ShopBanner';
import CustomOrderBox from '@/components/CustomOrderBox';
import SpecialtyDrink from '@/components/menu/SpecialtyDrink';
import {
  DEFAULT_SPECIALTY,
  fetchSpecialty,
  resolveSpecialty,
  type SpecialtySettings,
} from '@/lib/specialty';
import type {
  Category,
  MenuItem,
  ModifierGroup,
  Modifier,
  ShopSettings,
  OrderingHours,
} from '@/types';
import { useRouter } from 'next/navigation';

/** Sentinel id for the synthetic "Custom Order" tab (not a real DB category). */
const CUSTOM_TAB_ID = 'custom-order-tab';

export default function MenuPage() {
  const router = useRouter();
  const cart = useCart();
  const [categories, setCategories] = useState<Category[]>([]);
  const [menuItems, setMenuItems] = useState<MenuItem[]>([]);
  const [activeCategory, setActiveCategory] = useState<string | null>(null);
  const [selectedItem, setSelectedItem] = useState<MenuItem | null>(null);
  const [modifierGroups, setModifierGroups] = useState<ModifierGroup[]>([]);
  /** The drink of the day's build, when the sheet was opened from its card. */
  const [preselectIds, setPreselectIds] = useState<string[] | undefined>(undefined);
  const [specialty, setSpecialty] = useState<SpecialtySettings>(DEFAULT_SPECIALTY);
  /** Every modifier, only so the special can name its own add-ins and see them sold out. */
  const [allModifiers, setAllModifiers] = useState<Modifier[]>([]);
  /**
   * The running event's prices — or null, which is menu prices. Loaded from
   * src/lib/event-pricing.ts and kept live, and handed to the cart (setPricing) so a
   * cart filled before an event switched on or off is re-priced on the spot. The server
   * prices the order again before charging; this is what makes the two agree.
   */
  const [eventPricing, setEventPricing] = useState<EventPricing | null>(() => cartStore.getPricing());
  const [loading, setLoading] = useState(true);
  const [queueWait, setQueueWait] = useState<number | null>(null);

  const [settings, setSettings] = useState<ShopSettings>(DEFAULT_SETTINGS);
  const [hours, setHours] = useState<OrderingHours[]>([]);
  // Re-evaluated on a timer so the shop closes itself while the page sits open.
  const [now, setNow] = useState(() => new Date());

  const status = getShopStatus(settings, hours, now);

  // An approved group can unlock ordering while the shop is closed with an access code.
  // Held in memory (see access-code.ts): it survives menu → checkout within one order,
  // but a page restart/refresh wipes it so we always ask for the code again.
  const [enteredUnlock, setUnlock] = useState<AccessUnlock | null>(() => getActiveUnlock());
  // An admin locking the shop mid-service takes an already-granted unlock with it, or a
  // phone that typed a code five minutes ago would carry on ordering straight through it.
  const unlock = status.isLocked ? null : enteredUnlock;
  const canOrder = canOrderNow(status, !!unlock);
  // Closed (but not locked) with no code yet: drinks can still go in the cart, because
  // the code is asked for at checkout — nobody should have to find it before they've
  // even picked a drink. Checkout is still the gate; nothing is placed without the code.
  const codeAtCheckout = !status.isOpen && !status.isLocked && !unlock;
  // A code may be limited to one category (e.g. teas), so ordering is decided per item.
  const canOrderItem = (item: MenuItem) =>
    codeAtCheckout || canOrderNow(status, unlockAllowsCategory(unlock, item.category_id));

  const fetchQueueWait = useCallback(async () => {
    const { data: activeOrders } = await supabase
      .from('orders')
      .select('id')
      .in('status', ['pending', 'in_progress'])
      .is('archived_at', null);

    if (!activeOrders || activeOrders.length === 0) {
      setQueueWait(0);
      return;
    }

    const { data: items } = await supabase
      .from('order_items')
      .select('quantity')
      .in('order_id', activeOrders.map((o) => o.id));

    setQueueWait(items?.reduce((sum, i) => sum + i.quantity, 0) ?? 0);
  }, []);

  const fetchMenu = useCallback(async () => {
    const [catRes, itemRes, config, special, modRes] = await Promise.all([
      supabase.from('categories').select('*').eq('is_active', true).order('display_order'),
      supabase.from('menu_items').select('*').eq('is_available', true).order('display_order'),
      fetchShopConfig(),
      fetchSpecialty(),
      supabase.from('modifiers').select('*'),
    ]);

    if (catRes.data) {
      setCategories(catRes.data);
      setActiveCategory((prev) => prev ?? catRes.data[0]?.id ?? null);
    }
    if (itemRes.data) setMenuItems(itemRes.data);
    if (modRes.data) setAllModifiers(modRes.data as Modifier[]);
    // An admin changing a price reaches a cart that's already full, not just the cards.
    if (itemRes.data && modRes.data) {
      cartStore.refreshCatalog(itemRes.data as MenuItem[], modRes.data as Modifier[]);
    }
    setSpecialty(special);
    setSettings(config.settings);
    setHours(config.hours);
    // Forget the code for good, not just for this page: the unlock lives in module memory
    // and would otherwise still be sitting there when checkout loads.
    if (getShopStatus(config.settings, config.hours).isLocked) clearActiveUnlock();
    setLoading(false);
  }, []);

  const loadEventPricing = useCallback(async () => {
    const pricing = await fetchEventPricing();
    cartStore.setPricing(pricing);
    setEventPricing(pricing);
  }, []);

  useEffect(() => {
    fetchMenu();
    fetchQueueWait();
    loadEventPricing();

    // Switching an event on or off at /admin/events re-prices every open menu (and the
    // cart under it) within a second. Its own channel name: two subscriptions sharing a
    // name on one client is how one of them silently stops receiving.
    const stopEventPricing = subscribeEventPricing(loadEventPricing, 'customer-menu-event-pricing');

    // A barista marking something sold out, or an admin flipping the shop
    // open/closed, should reach every phone with the menu open.
    const channel = supabase
      .channel('customer-menu')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'menu_items' }, fetchMenu)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'modifiers' }, fetchMenu)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'shop_settings' }, fetchMenu)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'ordering_hours' }, fetchMenu)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'specialty_drink' }, fetchMenu)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'orders' }, fetchQueueWait)
      .subscribe();

    // Ticks the clock so ordering closes on schedule without a refresh.
    const ticker = setInterval(() => setNow(new Date()), 30000);

    return () => {
      supabase.removeChannel(channel);
      stopEventPricing();
      clearInterval(ticker);
    };
  }, [fetchMenu, fetchQueueWait, loadEventPricing]);

  // Load the selected drink's options, with its per-drink hide/lock rules applied.
  useEffect(() => {
    if (!selectedItem) return;
    let cancelled = false;

    // Clear first, or the modal flashes the previously-opened drink's options.
    setModifierGroups([]);

    fetchItemModifierGroups(selectedItem.id).then((groups) => {
      if (!cancelled) setModifierGroups(groups);
    });

    return () => {
      cancelled = true;
    };
  }, [selectedItem]);

  const filteredItems = menuItems.filter((item) => item.category_id === activeCategory);
  const eventLine = describeEvent(eventPricing);

  // Recomputed from the same menu everyone else on this page is reading, so a barista
  // 86-ing the syrup flips the card to "sold out" with no extra round trip.
  const specialtyState = resolveSpecialty(specialty, menuItems, allModifiers);

  // A write-in code adds a "Custom Order" tab at the very end — never the default,
  // so it's not the first thing anyone sees.
  const tabCategories = unlock?.allowCustomOrder
    ? [...categories, { id: CUSTOM_TAB_ID, name: 'Custom Order', display_order: 9999, is_active: true }]
    : categories;

  /**
   * Menu → payment, with nothing in between.
   *
   * There used to be a cart drawer here: tap Order, read the same list of drinks back,
   * tap again. On a phone that second screen was pure friction — it showed nothing the
   * payment page doesn't already show, and it was one more place to abandon an order.
   * The drinks list on /checkout is editable (quantities, remove), so the review didn't
   * go away — it moved onto the page that was always going to be read anyway.
   */
  function goToCheckout() {
    if (cart.itemCount === 0) return;
    router.push('/checkout');
  }

  /** The featured card and an ordinary drink card open the same sheet. */
  function openDrink(item: MenuItem, build?: string[]) {
    setPreselectIds(build);
    setSelectedItem(item);
  }

  function handleAddToCart(modifiers: Modifier[], instructions: string) {
    if (!selectedItem) return;
    // Priced by the cart itself, under the event it already holds — see setPricing.
    cartStore.addItem(selectedItem, modifiers, instructions);
    setSelectedItem(null);
    setPreselectIds(undefined);
  }

  if (loading) {
    return (
      <div className="flex min-h-screen items-center justify-center">
        <div className="text-center">
          <div className="mx-auto mb-4 h-12 w-12 animate-spin rounded-full border-4 border-primary/30 border-t-primary" />
          <p className="font-body text-text-light">Loading menu...</p>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-bg">
      {/* Compact sticky bar — stays out of the way once you start scrolling */}
      <header className="sticky top-0 z-30 border-b border-gray-100 bg-surface">
        <div className="mx-auto flex max-w-5xl items-center justify-between gap-3 px-4 py-3">
          <div className="min-w-0">
            <h2 className="truncate font-heading text-lg font-bold text-primary">
              {settings.service_title}
            </h2>
            {queueWait !== null && canOrder && (
              <p
                className={`font-accent text-xs ${queueWait === 0 ? 'text-success' : 'text-text-light'}`}
              >
                {queueWait === 0 ? 'No wait — order now!' : `~${queueWait} min current wait`}
              </p>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-2">
            <button
              onClick={() => router.push('/yourlive')}
              className="flex cursor-pointer items-center gap-2 rounded-full border border-primary/20 bg-primary/5 px-4 py-2.5 font-accent text-sm font-semibold text-primary transition-all hover:bg-primary/10"
            >
              <span className="h-2 w-2 animate-pulse rounded-full bg-success" />
              Track Order
            </button>
            <button
              onClick={goToCheckout}
              disabled={cart.itemCount === 0}
              className="relative rounded-full bg-primary px-5 py-2.5 font-accent text-sm font-semibold text-white transition-all enabled:cursor-pointer enabled:hover:bg-primary-light disabled:opacity-40"
            >
              Order
              {cart.itemCount > 0 && (
                <span className="absolute -right-2 -top-2 flex h-5 w-5 items-center justify-center rounded-full bg-success text-xs font-bold text-white">
                  {cart.itemCount}
                </span>
              )}
            </button>
          </div>
        </div>
      </header>

      <div className="mx-auto max-w-5xl px-4 pt-5">
        <ShopBanner settings={settings} status={status} />

        {eventLine && (
          <div className="mt-3 rounded-2xl border border-warm/20 bg-warm/5 px-4 py-3">
            <p className="font-accent text-sm font-semibold text-warm">{eventLine}</p>
          </div>
        )}

        {!status.isOpen && !unlock && (
          <div className="mt-3">
            <ClosedNotice
              settings={settings}
              status={status}
              onUnlock={setUnlock}
              onCode={cartStore.applyCoupon}
            />
          </div>
        )}

        {!status.isOpen && unlock && (
          <div className="mt-3 rounded-2xl border-2 border-success/40 bg-success/10 px-5 py-4">
            <p className="font-heading font-bold text-success">
              Ordering unlocked{unlock.label ? ` for ${unlock.label}` : ''} 🔓
            </p>
            <p className="mt-1 font-body text-sm text-text-light">
              {unlock.allowedCategoryName
                ? `You can order ${unlock.allowedCategoryName} — the rest of the menu stays closed.`
                : 'The shop is closed to everyone else — go ahead and order.'}
            </p>
          </div>
        )}
      </div>

      {specialtyState.kind !== 'off' && (
        <div className="mx-auto max-w-5xl px-4 pt-5">
          <SpecialtyDrink
            state={specialtyState}
            onOrder={() =>
              specialtyState.kind === 'ready' &&
              openDrink(
                specialtyState.item,
                specialtyState.modifiers.map((m) => m.id),
              )
            }
          />
        </div>
      )}

      <div className="mx-auto max-w-5xl px-4 pt-5">
        <CategoryTabs categories={tabCategories} activeId={activeCategory} onSelect={setActiveCategory} />
      </div>

      <main className="mx-auto max-w-5xl px-4 py-6">
        {activeCategory === CUSTOM_TAB_ID && unlock?.allowCustomOrder ? (
          <div className="mx-auto max-w-xl">
            <CustomOrderBox unlock={unlock} queueWait={queueWait} />
          </div>
        ) : filteredItems.length === 0 ? (
          <div className="py-12 text-center">
            <p className="text-text-light">No items in this category</p>
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {filteredItems.map((item) => (
              <MenuCard
                key={item.id}
                item={item}
                eventPricing={eventPricing}
                orderingClosed={!canOrderItem(item)}
                onClick={() => openDrink(item)}
              />
            ))}
          </div>
        )}
      </main>

      {/* The one way out of the menu on a phone, and it goes straight to the payment
          page — there is no cart drawer in between. See goToCheckout above. */}
      {cart.itemCount > 0 && (canOrder || codeAtCheckout) && (
        <div className="fixed bottom-0 left-0 right-0 z-30 border-t border-gray-100 bg-surface/90 p-4 backdrop-blur-sm sm:hidden">
          <button
            onClick={goToCheckout}
            className="flex w-full cursor-pointer items-center justify-center gap-2 rounded-full bg-primary py-3 font-accent font-semibold text-white"
          >
            {codeAtCheckout
              ? 'Continue — Enter Your Code'
              : cart.total_cents === 0
                ? 'Place Your Order'
                : 'Pay & Place Your Order'}{' '}
            ({cart.itemCount})
            {cart.total_cents > 0 && !codeAtCheckout && (
              <span className="text-sm opacity-75">{formatCents(cart.total_cents)}</span>
            )}
          </button>
        </div>
      )}

      {selectedItem && (
        <ModifierSelector
          isOpen={!!selectedItem}
          onClose={() => {
            setSelectedItem(null);
            setPreselectIds(undefined);
          }}
          item={selectedItem}
          modifierGroups={modifierGroups}
          eventPricing={eventPricing}
          preselectIds={preselectIds}
          onAddToCart={handleAddToCart}
        />
      )}
    </div>
  );
}

/**
 * One small line under the banner saying what the running event does to prices —
 * "Youth Night — everything is free today!", "Youth Night — 50% off every drink".
 * Kept to one line on purpose: the top of this menu is already contested (the service
 * banner, the drink of the day), and the cards themselves show the real prices.
 */
function describeEvent(event: EventPricing | null): string | null {
  if (!event) return null;
  if (isEverythingFree(event)) return `${event.name} — everything is free today!`;
  switch (event.mode) {
    case 'sale':
      return event.salePercent > 0 ? `${event.name} — ${event.salePercent}% off every drink` : event.name;
    case 'custom':
      return `${event.name} prices today`;
    default:
      return event.name;
  }
}
