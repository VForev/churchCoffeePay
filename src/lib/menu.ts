'use client';

import { supabase } from './supabase';
import { buildItemGroups } from './selection';
import type { ModifierGroup, Modifier, ItemModifierOverride } from '@/types';

/**
 * Loads the modifier groups for one drink, with that drink's per-item overrides applied.
 *
 * Hidden options are dropped entirely (an Americano hides every Milk option).
 * Locked options are flagged so the UI can show them as always-included and
 * refuse to let the customer remove them.
 *
 * Sold-out options are kept so the UI can grey them out and say why — the
 * customer should see that we're out of oat milk, not just wonder where it went.
 *
 * The rules themselves live in `buildItemGroups()` (src/lib/selection.ts), which the
 * server runs on the same rows before it charges a card. This function only fetches:
 * if the sheet and the server applied two copies of "which options does this drink
 * offer", a drink the sheet allowed could be refused at payment, or the other way round.
 * Groups appear in the order set at /admin/modifiers — one list, every drink (the link
 * table's own display_order is ignored; nothing sets it meaningfully).
 */
export async function fetchItemModifierGroups(menuItemId: string): Promise<ModifierGroup[]> {
  const { data: links } = await supabase
    .from('item_modifier_groups')
    .select('modifier_group_id')
    .eq('menu_item_id', menuItemId);

  if (!links || links.length === 0) return [];

  const groupIds = links.map((l) => l.modifier_group_id as string);

  const [groupsRes, modsRes, overridesRes] = await Promise.all([
    supabase.from('modifier_groups').select('*').in('id', groupIds),
    supabase
      .from('modifiers')
      .select('*')
      .in('group_id', groupIds)
      .eq('is_available', true)
      .order('display_order'),
    supabase
      .from('item_modifier_overrides')
      .select('*')
      .eq('menu_item_id', menuItemId),
  ]);

  if (!groupsRes.data) return [];

  return buildItemGroups(
    menuItemId,
    groupIds,
    groupsRes.data as ModifierGroup[],
    (modsRes.data ?? []) as Modifier[],
    (overridesRes.data ?? []) as ItemModifierOverride[],
  );
}

/** Options the customer can actually pick right now — not sold out, not locked. */
export function selectableModifiers(group: ModifierGroup): Modifier[] {
  return (group.modifiers ?? []).filter((m) => !m.is_sold_out && !m.is_locked);
}

/** Options force-applied to this drink, which the customer cannot remove. */
export function lockedModifiers(group: ModifierGroup): Modifier[] {
  return (group.modifiers ?? []).filter((m) => m.is_locked && !m.is_sold_out);
}
