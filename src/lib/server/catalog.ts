import 'server-only';

/**
 * Everything the server needs to price and check one order, read with the service role
 * in a few queries. Nothing here comes from the browser except the ids of the drinks it
 * asked about.
 *
 * It reads: the drinks asked for (and their categories), the add-in groups linked to
 * them, the add-ins in those groups and each drink's per-drink overrides, the running
 * event with its custom prices, the shop settings, and the opening hours.
 *
 * The rules about how strict to be when a read fails:
 *
 *   - A table that is MISSING because a migration hasn't run is treated the way the
 *     browser treats it (no overrides, default settings, no hours). That keeps the
 *     server and the banner on the customer's screen telling the same story.
 *   - Any OTHER failure throws, and the order is refused with nothing charged. If the
 *     menu can't be read for certain, a price can't be known for certain either. The
 *     one thing this must never do is fall back to "probably open" or "probably full
 *     price" and charge someone on a guess.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import type {
  Category,
  ItemModifierOverride,
  MenuItem,
  Modifier,
  ModifierGroup,
  OrderingHours,
  ShopSettings,
} from '@/types';
import { eventPricingFromRows, type EventPricing } from '@/lib/pricing';
import { DEFAULT_SETTINGS } from '@/lib/shop-status';
import { isMissingRelation } from './db';

export interface Catalog {
  items: Map<string, MenuItem>;
  categories: Map<string, Category>;
  /** menu_item_id → the modifier group ids linked to it. */
  linkedGroups: Map<string, string[]>;
  groups: ModifierGroup[];
  modifiers: Modifier[];
  overrides: ItemModifierOverride[];
  /** The running event, priced. null = no event. */
  event: EventPricing | null;
  settings: ShopSettings;
  /**
   * Whether a shop_settings row exists. With no row, the spam trigger applies no limit,
   * so the server's pre-check must not invent one from the defaults.
   */
  settingsRowFound: boolean;
  hours: OrderingHours[];
}

export class CatalogReadError extends Error {
  constructor(what: string, cause: { message?: string; code?: string } | null) {
    super(`Could not read ${what}: ${cause?.code ? `[${cause.code}] ` : ''}${cause?.message ?? 'unknown error'}`);
    this.name = 'CatalogReadError';
  }
}

function must<T>(what: string, res: { data: T | null; error: { message?: string; code?: string } | null }): T {
  if (res.error) throw new CatalogReadError(what, res.error);
  return (res.data ?? ([] as unknown as T)) as T;
}

/** Like `must`, but a missing table (migration not run) reads as empty. */
function optional<T>(
  what: string,
  res: { data: T | null; error: { message?: string; code?: string } | null },
  empty: T,
): T {
  if (res.error) {
    if (isMissingRelation(res.error)) return empty;
    throw new CatalogReadError(what, res.error);
  }
  return (res.data ?? empty) as T;
}

/**
 * Loads the catalog for these drink ids. Pass an empty list for a write-in, which still
 * needs the settings, the hours and the running event.
 */
export async function loadCatalog(db: SupabaseClient, itemIds: string[]): Promise<Catalog> {
  const ids = Array.from(new Set(itemIds));
  const none = ids.length === 0;

  const [itemsRes, linksRes, overridesRes, eventRes, settingsRes, hoursRes, categoriesRes] = await Promise.all([
    none ? Promise.resolve({ data: [], error: null }) : db.from('menu_items').select('*').in('id', ids),
    none
      ? Promise.resolve({ data: [], error: null })
      : db.from('item_modifier_groups').select('menu_item_id, modifier_group_id').in('menu_item_id', ids),
    none
      ? Promise.resolve({ data: [], error: null })
      : db.from('item_modifier_overrides').select('*').in('menu_item_id', ids),
    // The migration lets only one event be active. If an older database somehow has two,
    // the newest wins, the same rule that migration applied when it cleaned up.
    db.from('events').select('*').eq('is_active', true).order('created_at', { ascending: false }).limit(1),
    db.from('shop_settings').select('*').eq('id', 1).maybeSingle(),
    db.from('ordering_hours').select('*').order('day_of_week'),
    // Every category. It's a handful of rows, and it saves waiting on the drinks first.
    db.from('categories').select('*'),
  ]);

  const items = must<MenuItem[]>('the menu', itemsRes as { data: MenuItem[] | null; error: null });
  const links = must<{ menu_item_id: string; modifier_group_id: string }[]>(
    'which add-ins each drink offers',
    linksRes as { data: { menu_item_id: string; modifier_group_id: string }[] | null; error: null },
  );
  const overrides = optional<ItemModifierOverride[]>(
    'per-drink add-in settings',
    overridesRes as { data: ItemModifierOverride[] | null; error: null },
    [],
  );
  const events = must<Record<string, unknown>[]>('the running event', eventRes);
  const categories = must<Category[]>('the menu categories', categoriesRes);

  let settings: ShopSettings = DEFAULT_SETTINGS;
  let settingsRowFound = false;
  if (settingsRes.error) {
    if (!isMissingRelation(settingsRes.error)) throw new CatalogReadError('the shop settings', settingsRes.error);
  } else if (settingsRes.data) {
    // Merged over the defaults the same way fetchShopConfig() does, so a row from a
    // database a migration behind still has every key.
    settings = { ...DEFAULT_SETTINGS, ...(settingsRes.data as Partial<ShopSettings>) };
    settingsRowFound = true;
  }
  const hours = optional<OrderingHours[]>('the ordering hours', hoursRes, []);

  const linkedGroups = new Map<string, string[]>();
  for (const l of links) {
    linkedGroups.set(l.menu_item_id, [...(linkedGroups.get(l.menu_item_id) ?? []), l.modifier_group_id]);
  }
  const groupIds = Array.from(new Set(links.map((l) => l.modifier_group_id)));

  const [groupsRes, modsRes] = await Promise.all([
    groupIds.length ? db.from('modifier_groups').select('*').in('id', groupIds) : Promise.resolve({ data: [], error: null }),
    groupIds.length ? db.from('modifiers').select('*').in('group_id', groupIds) : Promise.resolve({ data: [], error: null }),
  ]);
  const groups = must<ModifierGroup[]>('the add-in groups', groupsRes as { data: ModifierGroup[] | null; error: null });
  const modifiers = must<Modifier[]>('the add-ins', modsRes as { data: Modifier[] | null; error: null });

  // The running event. Custom prices are only read for a custom event: in every other
  // mode they're ignored, so there's no reason to wait on them.
  const eventRow = (events[0] ?? null) as Parameters<typeof eventPricingFromRows>[0];
  let event = eventPricingFromRows(eventRow);
  if (event && event.mode === 'custom') {
    const [ipRes, mpRes] = await Promise.all([
      db.from('event_item_prices').select('menu_item_id, override_price, is_free').eq('event_id', event.id),
      db.from('event_modifier_prices').select('modifier_id, override_price').eq('event_id', event.id),
    ]);
    event = eventPricingFromRows(
      eventRow,
      must('the event’s drink prices', ipRes),
      must('the event’s add-in prices', mpRes),
    );
  }

  return {
    items: new Map(items.map((i) => [i.id, i])),
    categories: new Map(categories.map((c) => [c.id, c])),
    linkedGroups,
    groups,
    modifiers,
    overrides,
    event,
    settings,
    settingsRowFound,
    hours,
  };
}
