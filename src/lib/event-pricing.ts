'use client';

/**
 * The running event's prices, for the screens that SHOW prices: the customer menu,
 * /checkout and /tablet. The server loads the same rows itself before charging
 * (src/lib/server/catalog.ts) — what this returns is only ever a preview.
 *
 * Realtime keeps it live: switching an event on or off at /admin/events re-prices
 * every open menu within a second, so the price a customer sees is the price the
 * server will ask for. If one slips through in between, the server says
 * `price_changed` and charges nothing.
 */

import { supabase } from './supabase';
import { eventPricingFromRows, type EventPricing } from './pricing';

/** The one running event, or null. Never throws — a failed read means "no event". */
export async function fetchEventPricing(): Promise<EventPricing | null> {
  const { data: event, error } = await supabase
    .from('events')
    .select('*')
    .eq('is_active', true)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error || !event) return null;

  const mode = (event.pricing_mode as string | undefined) ?? (event.is_all_free ? 'free' : 'normal');
  if (mode !== 'custom') return eventPricingFromRows(event);

  const [items, mods] = await Promise.all([
    supabase.from('event_item_prices').select('menu_item_id, override_price, is_free').eq('event_id', event.id),
    supabase.from('event_modifier_prices').select('modifier_id, override_price').eq('event_id', event.id),
  ]);
  return eventPricingFromRows(event, items.data ?? [], mods.data ?? []);
}

/**
 * Calls `onChange` whenever an event or its prices change. Returns the unsubscribe.
 * Coalesced: activating an event is two writes (others off, this one on), and a
 * custom-price save is many rows — one refetch covers them all.
 */
export function subscribeEventPricing(onChange: () => void, channelName = 'event-pricing'): () => void {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const bump = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(onChange, 150);
  };
  const channel = supabase
    .channel(channelName)
    .on('postgres_changes', { event: '*', schema: 'public', table: 'events' }, bump)
    .on('postgres_changes', { event: '*', schema: 'public', table: 'event_item_prices' }, bump)
    .on('postgres_changes', { event: '*', schema: 'public', table: 'event_modifier_prices' }, bump)
    .subscribe();
  return () => {
    if (timer) clearTimeout(timer);
    supabase.removeChannel(channel);
  };
}
