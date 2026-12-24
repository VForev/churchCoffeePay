'use client';

import { supabase } from './supabase';
import { DEFAULT_SETTINGS } from './shop-status';
import type { ShopSettings, OrderingHours } from '@/types';

/**
 * Everything pure about opening hours now lives in src/lib/shop-status.ts. The server
 * asks the same questions before it makes an order, and it can't import a 'use client'
 * module. It is all re-exported here so existing imports from '@/lib/shop' keep working.
 * Only the browser's database read stays in this file.
 */
export {
  DAY_NAMES,
  DEFAULT_SETTINGS,
  formatTime,
  getShopStatus,
  canOrderNow,
  parseDonationPresets,
  isValidTimeZone,
  clockAt,
} from './shop-status';
export type { ShopStatus } from './shop-status';

export async function fetchShopConfig(): Promise<{
  settings: ShopSettings;
  hours: OrderingHours[];
}> {
  const [settingsRes, hoursRes] = await Promise.all([
    supabase.from('shop_settings').select('*').eq('id', 1).maybeSingle(),
    supabase.from('ordering_hours').select('*').order('day_of_week'),
  ]);

  return {
    // Merged over the defaults, not cast onto them: the spam-limit columns arrive in a
    // migration, so a database that's behind returns a row with those keys missing and
    // the settings page would render blank number boxes.
    settings: { ...DEFAULT_SETTINGS, ...((settingsRes.data as Partial<ShopSettings>) ?? {}) },
    hours: (hoursRes.data as OrderingHours[]) ?? [],
  };
}
