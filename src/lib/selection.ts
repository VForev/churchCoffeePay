/**
 * Which add-ins a drink offers, and whether a given set of them is a drink the bar can
 * make. Pure — no database, no 'use client' — so the customization sheet and the server
 * that charges the card apply the very same rules.
 *
 * The sheet (`ModifierSelector`) already refuses an illegal build. The server has to
 * refuse it too, because the server is the only side a customer can't edit: without this
 * check, a hand-written request could order a hidden option, two sizes, or a drink the
 * barista 86'd ten minutes ago.
 */

import type { ItemModifierOverride, Modifier, ModifierGroup } from '@/types';

/**
 * One drink's modifier groups with its per-drink overrides applied — exactly what
 * `fetchItemModifierGroups()` in src/lib/menu.ts hands the sheet.
 *
 *   - options an admin removed (`is_available = false`) are gone,
 *   - options hidden on this drink are gone,
 *   - options locked on this drink carry `is_locked: true`,
 *   - groups left with no options are gone (so a required group whose options are all
 *     hidden is not required on this drink),
 *   - groups and options are in admin ▲/▼ order, then by name.
 *
 * Sold-out options are KEPT — the sheet shows them greyed out, and the validator below
 * needs to know they exist to say "sold out" rather than "not offered".
 */
export function buildItemGroups(
  menuItemId: string,
  linkedGroupIds: string[],
  groups: ModifierGroup[],
  modifiers: Modifier[],
  overrides: Pick<ItemModifierOverride, 'menu_item_id' | 'modifier_id' | 'is_hidden' | 'is_locked'>[],
): ModifierGroup[] {
  const linked = new Set(linkedGroupIds);
  const mine = overrides.filter((o) => o.menu_item_id === menuItemId);
  const hidden = new Set(mine.filter((o) => o.is_hidden).map((o) => o.modifier_id));
  const locked = new Set(mine.filter((o) => o.is_locked).map((o) => o.modifier_id));

  const byOrder = <T extends { display_order?: number; name: string }>(a: T, b: T) =>
    (a.display_order ?? 0) - (b.display_order ?? 0) || a.name.localeCompare(b.name);

  const mods = modifiers
    .filter((m) => linked.has(m.group_id) && m.is_available !== false && !hidden.has(m.id))
    .map((m) => ({ ...m, is_locked: locked.has(m.id) }));

  return groups
    .filter((g) => linked.has(g.id))
    .map((g) => ({ ...g, modifiers: mods.filter((m) => m.group_id === g.id).sort(byOrder) }))
    .filter((g) => (g.modifiers?.length ?? 0) > 0)
    .sort(byOrder);
}

export type SelectionResult =
  | { ok: true; modifiers: Modifier[] }
  | { ok: false; error: string };

/**
 * Checks one drink's chosen add-ins against its groups (from `buildItemGroups`) and
 * returns the add-ins that will actually be made and charged, in group order.
 *
 * Locked options are ADDED if missing rather than refused: they are "always included",
 * the customer never chose them, and a request that left one out is still asking for
 * the drink that comes with it. A locked option that is sold out is dropped, which is
 * what the sheet has always done.
 */
export function validateSelection(
  drinkName: string,
  groups: ModifierGroup[],
  selectedIds: string[],
): SelectionResult {
  const wanted = new Set(selectedIds);
  if (wanted.size !== selectedIds.length) {
    return { ok: false, error: `${drinkName}: the same add-in was chosen twice.` };
  }

  const offered = new Map<string, { group: ModifierGroup; mod: Modifier }>();
  for (const group of groups) {
    for (const mod of group.modifiers ?? []) offered.set(mod.id, { group, mod });
  }

  for (const id of wanted) {
    const hit = offered.get(id);
    if (!hit) return { ok: false, error: `${drinkName}: one of the add-ins isn't offered on this drink any more.` };
    if (hit.mod.is_sold_out) return { ok: false, error: `${drinkName}: ${hit.mod.name} is sold out.` };
  }

  const result: Modifier[] = [];
  for (const group of groups) {
    const options = group.modifiers ?? [];
    const lockedLive = options.filter((m) => m.is_locked && !m.is_sold_out);
    const selectable = options.filter((m) => !m.is_sold_out && !m.is_locked);
    const chosen = options.filter((m) => wanted.has(m.id) && !m.is_locked);

    if (!group.allow_multiple) {
      if (lockedLive.length > 0) {
        // A locked option fixes a single-select group outright.
        if (chosen.length > 0) {
          return { ok: false, error: `${drinkName}: ${group.name} is fixed on this drink.` };
        }
        result.push(lockedLive[0]);
        continue;
      }
      if (chosen.length > 1) {
        return { ok: false, error: `${drinkName}: pick only one ${group.name}.` };
      }
    }

    const picked = [...lockedLive, ...chosen];
    if (group.is_required && picked.length === 0) {
      if (selectable.length === 0) {
        return { ok: false, error: `${drinkName} can't be made right now — every ${group.name} option is sold out.` };
      }
      return { ok: false, error: `${drinkName}: please choose a ${group.name}.` };
    }
    result.push(...picked);
  }

  return { ok: true, modifiers: result };
}

/** Upper bound on one line's quantity. Twenty of one drink is an event order; 2,000 is a typo. */
export const MAX_LINE_QUANTITY = 20;
/** Upper bound on drinks in one order, across all lines. */
export const MAX_ORDER_DRINKS = 40;
/** Upper bound on a special-instructions note. */
export const MAX_INSTRUCTIONS_LENGTH = 200;
