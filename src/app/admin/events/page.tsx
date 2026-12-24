'use client';

/**
 * /admin/events — "different sale options".
 *
 * An event is a pricing profile the shop switches on for a morning: Youth Night at 50%
 * off, a Sunday where drip coffee is free and lattes are $2, a special service where
 * everything is free. Each event has ONE pricing mode (EVENT_PRICING_MODES in
 * src/lib/pricing.ts — the labels and blurbs on the radio cards come straight from
 * there, so the words here and the maths the server charges by can't drift apart):
 *
 *   normal — menu prices; the event only tags orders for the reports
 *   free   — everything $0, no card asked for
 *   sale   — the same percent off every drink and add-in (`events.sale_percent`)
 *   custom — a price per drink (`event_item_prices`) and per add-in
 *            (`event_modifier_prices`); anything without a row keeps its menu price
 *
 * WHAT THIS PAGE DOES NOT DO is price anything for real. The server re-reads these rows
 * and prices every order itself with the same pricing.ts before it asks Stripe for a
 * cent. This page writes the rows and previews them with that same file, so "what
 * customers see" here is what the menu will say.
 *
 * Things that are easy to get wrong here, and how this page handles them:
 *
 *   - `is_all_free` is never written once the migration has run. A trigger in
 *     supabase-secure-payments.sql keeps it in step with `pricing_mode`, and writing both
 *     invites the two disagreeing. Before the migration there IS no `pricing_mode`, so
 *     the page falls back to the old tickbox column — which can only say "free" or
 *     "not free" — and says which file unlocks the other two modes.
 *
 *   - Only one event may be running. The database enforces it now (`uq_events_one_active`),
 *     so activating is still "switch the others off, then this one on", in that order,
 *     and if the database refuses, the reason is shown in words.
 *
 *   - A refused UPDATE doesn't error. Row-level security answers "updated 0 rows" to a
 *     login that isn't on the admin list, which looks exactly like success. Every update
 *     here asks for the changed rows back and treats none as refused (see
 *     src/lib/admin-errors.ts).
 *
 *   - Saving a running custom-price event changes prices on every open phone within a
 *     second (realtime). The price rows are written BEFORE the event row, so switching
 *     a live event into Custom prices flips over in one step with its prices already in
 *     place, instead of charging menu prices for the moment in between.
 *
 *   - Switching an event away from Custom prices keeps its price rows. They're ignored in
 *     every other mode, and keeping them means switching back doesn't mean retyping the
 *     whole menu.
 */

import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { supabase } from '@/lib/supabase';
import Button from '@/components/ui/Button';
import Input from '@/components/ui/Input';
import Card from '@/components/ui/Card';
import Modal from '@/components/ui/Modal';
import Badge from '@/components/ui/Badge';
import { cn } from '@/lib/utils';
import { CUSTOM_ORDER_ITEM_ID } from '@/lib/access-code';
import { subscribeEventPricing } from '@/lib/event-pricing';
import {
  EVENT_PRICING_MODES,
  PRICING_MODES,
  eventPricingFromRows,
  formatCents,
  itemCents,
  listItemCents,
  listModifierCents,
  modifierCents,
  toCents,
  type EventPricing,
  type PricingMode,
} from '@/lib/pricing';
import {
  explainAdminWriteError,
  isMissingColumnError,
  NEEDS_SECURE_PAYMENTS_MIGRATION,
  NOTHING_SAVED,
  parseAdminPrice,
} from '@/lib/admin-errors';
import type { Category, Event, MenuItem, Modifier, ModifierGroup } from '@/types';

const MIGRATION_FILE = 'supabase-secure-payments.sql';

/** One `event_item_prices` row, as read. */
interface ItemPriceRow {
  event_id: string;
  menu_item_id: string;
  override_price: number | string | null;
  is_free: boolean | null;
}

/** One `event_modifier_prices` row, as read. */
interface ModPriceRow {
  event_id: string;
  modifier_id: string;
  override_price: number | string | null;
}

/** A drink's event price as it sits in the editor: the typed text, and the Free box. */
interface ItemDraft {
  price: string;
  free: boolean;
}

/**
 * The editor's working copy. Prices are kept as the TEXT in each box, not numbers, so a
 * half-typed "4." or a mistaken "abc" is still on screen to be fixed — it is only turned
 * into a price (or refused) by `checkDraft()` at save time.
 */
interface Draft {
  id?: string;
  name: string;
  mode: PricingMode;
  salePercent: string;
  /** menu_item_id → box. Missing or blank-and-not-free = menu price (no row). */
  items: Record<string, ItemDraft>;
  /** modifier_id → box text. Missing or blank = menu price (no row). "0" = free. */
  mods: Record<string, string>;
}

/** What a draft would write, plus everything in it that can't be written. */
interface DraftCheck {
  itemRows: { menu_item_id: string; override_price: number; is_free: boolean }[];
  modRows: { modifier_id: string; override_price: number }[];
  badItems: Set<string>;
  badMods: Set<string>;
  /** 1–100, or null when the box isn't a usable percentage. */
  salePercent: number | null;
}

/** Cents → the text a price box shows ("4.75"). */
function centsText(cents: number): string {
  return (cents / 100).toFixed(2);
}

/** "40", "12.5" — no trailing ".00" on a percentage. */
function percentText(p: number): string {
  return String(Math.round(p * 100) / 100);
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

function parsePercent(text: string): number | null {
  const cleaned = text.trim().replace(/%$/, '').trim();
  if (cleaned === '' || !/^\d*\.?\d*$/.test(cleaned)) return null;
  const n = Number(cleaned);
  if (!Number.isFinite(n) || n < 1 || n > 100) return null;
  return Math.round(n * 100) / 100;
}

function checkDraft(d: Draft, itemIds: Set<string>, modIds: Set<string>): DraftCheck {
  const itemRows: DraftCheck['itemRows'] = [];
  const badItems = new Set<string>();
  for (const [id, box] of Object.entries(d.items)) {
    // A row for a drink that has since been deleted would only fail its foreign key.
    if (!itemIds.has(id)) continue;
    if (box.free) {
      itemRows.push({ menu_item_id: id, override_price: 0, is_free: true });
      continue;
    }
    if (box.price.trim() === '') continue;
    const price = parseAdminPrice(box.price);
    if (price === null) badItems.add(id);
    else itemRows.push({ menu_item_id: id, override_price: price, is_free: false });
  }

  const modRows: DraftCheck['modRows'] = [];
  const badMods = new Set<string>();
  for (const [id, text] of Object.entries(d.mods)) {
    if (!modIds.has(id)) continue;
    if (text.trim() === '') continue;
    const price = parseAdminPrice(text);
    if (price === null) badMods.add(id);
    else modRows.push({ modifier_id: id, override_price: price });
  }

  return { itemRows, modRows, badItems, badMods, salePercent: parsePercent(d.salePercent) };
}

/** The draft as pricing.ts sees it — the same function the menu and the server use. */
function draftPricing(d: Draft, check: DraftCheck): EventPricing | null {
  return eventPricingFromRows(
    {
      id: d.id ?? 'draft',
      name: d.name,
      pricing_mode: d.mode,
      is_all_free: d.mode === 'free',
      sale_percent: check.salePercent ?? 0,
    },
    check.itemRows,
    check.modRows,
  );
}

/** The editor, opened on an existing event (or a blank one). */
function draftFor(event: Event | null, itemRows: ItemPriceRow[], modRows: ModPriceRow[]): Draft {
  if (!event) return { name: '', mode: 'normal', salePercent: '50', items: {}, mods: {} };
  const pricing = eventPricingFromRows(event);
  const items: Record<string, ItemDraft> = {};
  for (const r of itemRows) {
    if (r.event_id !== event.id) continue;
    items[r.menu_item_id] = r.is_free
      ? { price: '', free: true }
      : { price: centsText(Math.max(0, toCents(r.override_price))), free: false };
  }
  const mods: Record<string, string> = {};
  for (const r of modRows) {
    if (r.event_id !== event.id) continue;
    mods[r.modifier_id] = centsText(Math.max(0, toCents(r.override_price)));
  }
  return {
    id: event.id,
    name: event.name,
    mode: pricing?.mode ?? 'normal',
    salePercent: pricing && pricing.salePercent > 0 ? percentText(pricing.salePercent) : '50',
    items,
    mods,
  };
}

/** The mode, in the words on the event's badge. */
function modeBadge(p: EventPricing): { text: string; variant: 'neutral' | 'secondary' | 'primary' } {
  switch (p.mode) {
    case 'free':
      return { text: 'Everything free', variant: 'secondary' };
    case 'sale':
      return { text: `${percentText(p.salePercent)}% off`, variant: 'primary' };
    case 'custom': {
      const drinks = Object.keys(p.itemPrices).length;
      const addIns = Object.keys(p.modifierPrices).length;
      let text = `Custom prices · ${plural(drinks, 'drink', 'drinks')}`;
      if (addIns > 0) text += ` · ${plural(addIns, 'add-in', 'add-ins')}`;
      return { text, variant: 'primary' };
    }
    default:
      return { text: 'Normal prices', variant: 'neutral' };
  }
}

/** One sentence for the "are you sure" before an event goes live. */
function modeSentence(p: EventPricing): string {
  switch (p.mode) {
    case 'free':
      return 'Every drink and add-in will be free, and nobody will be asked for a card.';
    case 'sale':
      return `Every drink and add-in will be ${percentText(p.salePercent)}% off.`;
    case 'custom':
      return 'The custom prices you set for this event will be used; everything else stays at its menu price.';
    default:
      return 'Prices stay as the menu says; orders are just tagged with this event for the reports.';
  }
}

/**
 * Up to three real drinks to preview an event's prices on. For custom prices, the drinks
 * that actually HAVE an event price come first — a preview that only shows untouched
 * drinks says "nothing changed" about an event that changed plenty. Otherwise one drink
 * from each category, so the preview isn't three espressos.
 */
function previewItems(menu: MenuItem[], pricing: EventPricing | null): MenuItem[] {
  const onMenu = menu.filter((i) => i.is_available);
  const picked: MenuItem[] = [];
  if (pricing?.mode === 'custom') {
    for (const item of onMenu) {
      if (picked.length >= 3) break;
      if (pricing.itemPrices[item.id]) picked.push(item);
    }
  }
  const seenCats = new Set(picked.map((i) => i.category_id));
  for (const item of onMenu) {
    if (picked.length >= 3) break;
    if (picked.includes(item) || seenCats.has(item.category_id)) continue;
    picked.push(item);
    seenCats.add(item.category_id);
  }
  for (const item of onMenu) {
    if (picked.length >= 3) break;
    if (!picked.includes(item)) picked.push(item);
  }
  return picked;
}

/** "What customers see: Latte $4.75 $2.38 · Drip Coffee Free · …", with the old price struck. */
function PricePreview({ items, pricing }: { items: MenuItem[]; pricing: EventPricing | null }) {
  if (items.length === 0) return null;
  return (
    <p className="font-body text-xs text-text-light">
      <span className="font-semibold text-text">What customers see:</span>{' '}
      {items.map((item, i) => {
        const list = listItemCents(item);
        const now = itemCents(item, pricing);
        const changed = now !== list;
        return (
          <span key={item.id}>
            {i > 0 && ' · '}
            {item.name}{' '}
            {changed && <span className="line-through">{formatCents(list, 'Free')}</span>}
            {changed && ' '}
            <span className={changed ? 'font-semibold text-success' : undefined}>{formatCents(now, 'Free')}</span>
          </span>
        );
      })}
    </p>
  );
}

const priceBoxClass =
  'w-24 shrink-0 rounded-lg border bg-surface px-2 py-1.5 text-right font-body text-sm text-text-dark ' +
  'placeholder:text-text-light focus:outline-none focus:ring-2 focus:ring-primary/30 disabled:opacity-50';

export default function AdminEventsPage() {
  const [events, setEvents] = useState<Event[]>([]);
  const [categories, setCategories] = useState<Category[]>([]);
  const [menuItems, setMenuItems] = useState<MenuItem[]>([]);
  const [groups, setGroups] = useState<ModifierGroup[]>([]);
  const [modifiers, setModifiers] = useState<Modifier[]>([]);
  const [itemRows, setItemRows] = useState<ItemPriceRow[]>([]);
  const [modRows, setModRows] = useState<ModPriceRow[]>([]);
  /** True until supabase-secure-payments.sql has added `events.pricing_mode`. */
  const [needsMigration, setNeedsMigration] = useState(false);
  const [loading, setLoading] = useState(true);
  const [pageError, setPageError] = useState('');

  const [draft, setDraft] = useState<Draft | null>(null);
  const [editorError, setEditorError] = useState('');
  const [saving, setSaving] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  // Refs, not just state: state greys a button on the NEXT render, and a second click
  // inside that frame would insert a second event (or race an activation).
  const savingRef = useRef(false);
  const busyRef = useRef(false);

  const fetchData = useCallback(async () => {
    const [ev, probe, cats, items, grps, mods, eip, emp] = await Promise.all([
      supabase.from('events').select('*').order('created_at', { ascending: false }),
      // Asking for the column by name is how we find out whether the migration ran —
      // `select('*')` on an empty table can't tell us.
      supabase.from('events').select('pricing_mode, sale_percent').limit(1),
      supabase.from('categories').select('*').order('display_order'),
      supabase.from('menu_items').select('*').order('display_order'),
      supabase.from('modifier_groups').select('*').order('display_order'),
      supabase.from('modifiers').select('*').order('display_order'),
      supabase.from('event_item_prices').select('event_id, menu_item_id, override_price, is_free'),
      supabase.from('event_modifier_prices').select('event_id, modifier_id, override_price'),
    ]);
    if (ev.error) setPageError(`Couldn't load the events: ${explainAdminWriteError(ev.error)}`);
    if (ev.data) setEvents(ev.data as Event[]);
    setNeedsMigration(isMissingColumnError(probe.error));
    if (cats.data) setCategories(cats.data as Category[]);
    if (items.data) setMenuItems((items.data as MenuItem[]).filter((i) => i.id !== CUSTOM_ORDER_ITEM_ID));
    if (grps.data) setGroups(grps.data as ModifierGroup[]);
    if (mods.data) setModifiers(mods.data as Modifier[]);
    if (eip.data) setItemRows(eip.data as ItemPriceRow[]);
    if (emp.data) setModRows(emp.data as ModPriceRow[]);
    setLoading(false);
  }, []);

  useEffect(() => {
    fetchData();
    // Another admin (or another tab) switching an event on shows up here too. The editor
    // works on its own copy, so a refresh underneath it never wipes what's being typed.
    return subscribeEventPricing(fetchData, 'admin-events');
  }, [fetchData]);

  /** Drinks in menu order: categories by display_order, then drinks by display_order, name. */
  const sortedCats = useMemo(
    () => [...categories].sort((a, b) => a.display_order - b.display_order),
    [categories],
  );
  const menuByCat = useMemo(() => {
    const byCat = new Map<string, MenuItem[]>();
    for (const item of menuItems) {
      const list = byCat.get(item.category_id) ?? [];
      list.push(item);
      byCat.set(item.category_id, list);
    }
    for (const list of byCat.values()) {
      list.sort((a, b) => a.display_order - b.display_order || a.name.localeCompare(b.name));
    }
    return byCat;
  }, [menuItems]);
  /** The whole menu in the order customers see it, hidden categories last. */
  const orderedMenu = useMemo(() => {
    const active = sortedCats.filter((c) => c.is_active);
    const inactive = sortedCats.filter((c) => !c.is_active);
    return [...active, ...inactive].flatMap((c) => menuByCat.get(c.id) ?? []);
  }, [sortedCats, menuByCat]);
  const customerMenu = useMemo(() => {
    const activeCats = new Set(sortedCats.filter((c) => c.is_active).map((c) => c.id));
    return orderedMenu.filter((i) => activeCats.has(i.category_id));
  }, [orderedMenu, sortedCats]);

  const sortedGroups = useMemo(
    () => [...groups].sort((a, b) => a.display_order - b.display_order || a.name.localeCompare(b.name)),
    [groups],
  );
  const modsByGroup = useMemo(() => {
    const byGroup = new Map<string, Modifier[]>();
    for (const m of modifiers) {
      const list = byGroup.get(m.group_id) ?? [];
      list.push(m);
      byGroup.set(m.group_id, list);
    }
    for (const list of byGroup.values()) {
      list.sort((a, b) => (a.display_order ?? 0) - (b.display_order ?? 0) || a.name.localeCompare(b.name));
    }
    return byGroup;
  }, [modifiers]);

  const itemIds = useMemo(() => new Set(menuItems.map((i) => i.id)), [menuItems]);
  const modIds = useMemo(() => new Set(modifiers.map((m) => m.id)), [modifiers]);

  /** Each saved event as pricing.ts reads it — the same answer the menu gets. */
  const pricingById = useMemo(() => {
    const out = new Map<string, EventPricing>();
    for (const e of events) {
      const p = eventPricingFromRows(
        e,
        itemRows.filter((r) => r.event_id === e.id),
        modRows.filter((r) => r.event_id === e.id),
      );
      if (p) out.set(e.id, p);
    }
    return out;
  }, [events, itemRows, modRows]);

  const check = useMemo(
    () => (draft ? checkDraft(draft, itemIds, modIds) : null),
    [draft, itemIds, modIds],
  );
  const draftPrices = useMemo(
    () => (draft && check ? draftPricing(draft, check) : null),
    [draft, check],
  );

  function openEditor(event: Event | null) {
    setEditorError('');
    setDraft(draftFor(event, itemRows, modRows));
  }

  // ------------------------------------------------------------------------------------
  // Saving
  // ------------------------------------------------------------------------------------

  /**
   * Before the migration: the table has only `name` and `is_all_free`, so an event can
   * only be "free" or "not free". Percent off and custom prices refuse, naming the file.
   */
  async function writeLegacy(d: Draft, name: string): Promise<string | null> {
    if (d.mode === 'sale' || d.mode === 'custom') return NEEDS_SECURE_PAYMENTS_MIGRATION;
    const row = { name, is_all_free: d.mode === 'free' };
    if (d.id) {
      const res = await supabase.from('events').update(row).eq('id', d.id).select('id');
      if (res.error) return explainAdminWriteError(res.error);
      return res.data && res.data.length > 0 ? null : NOTHING_SAVED;
    }
    const res = await supabase.from('events').insert({ ...row, is_active: false });
    return res.error ? explainAdminWriteError(res.error) : null;
  }

  /**
   * Makes `event_item_prices` / `event_modifier_prices` for this event exactly what the
   * editor shows: upsert every price that's set, then delete every row that isn't in
   * that set (a box that was emptied goes back to the menu price by having no row).
   *
   * The delete is "this event's rows NOT IN the ones just written", worked out by the
   * database — not a list computed from what this page loaded — so a row added by
   * another tab since then is still cleaned up rather than left behind.
   */
  async function syncPriceRows(eventId: string, c: DraftCheck): Promise<string | null> {
    const wantItems = c.itemRows.map((r) => ({ event_id: eventId, ...r }));
    const wantMods = c.modRows.map((r) => ({ event_id: eventId, ...r }));

    if (wantItems.length > 0) {
      const res = await supabase
        .from('event_item_prices')
        .upsert(wantItems, { onConflict: 'event_id,menu_item_id' });
      if (res.error) return explainAdminWriteError(res.error);
    }
    if (wantMods.length > 0) {
      const res = await supabase
        .from('event_modifier_prices')
        .upsert(wantMods, { onConflict: 'event_id,modifier_id' });
      if (res.error) return explainAdminWriteError(res.error);
    }

    let dropItems = supabase.from('event_item_prices').delete().eq('event_id', eventId);
    if (wantItems.length > 0) {
      dropItems = dropItems.not('menu_item_id', 'in', `(${wantItems.map((r) => r.menu_item_id).join(',')})`);
    }
    const di = await dropItems;
    if (di.error) return explainAdminWriteError(di.error);

    let dropMods = supabase.from('event_modifier_prices').delete().eq('event_id', eventId);
    if (wantMods.length > 0) {
      dropMods = dropMods.not('modifier_id', 'in', `(${wantMods.map((r) => r.modifier_id).join(',')})`);
    }
    const dm = await dropMods;
    if (dm.error) return explainAdminWriteError(dm.error);

    return null;
  }

  /** Writes the draft. Returns a sentence to show if anything went wrong, else null. */
  async function writeEvent(d: Draft, c: DraftCheck, name: string): Promise<string | null> {
    if (needsMigration) return writeLegacy(d, name);

    // Deliberately no `is_all_free`: the trigger derives it from pricing_mode.
    const row: Record<string, unknown> = { name, pricing_mode: d.mode };
    if (d.mode === 'sale') row.sale_percent = c.salePercent;

    let id = d.id;
    if (!id) {
      // A new event starts switched off, so writing it before its prices is harmless.
      const res = await supabase.from('events').insert({ ...row, is_active: false }).select('id').single();
      if (res.error) {
        if (isMissingColumnError(res.error)) {
          setNeedsMigration(true);
          return writeLegacy(d, name);
        }
        return explainAdminWriteError(res.error);
      }
      const newId = (res.data as { id: string }).id;
      id = newId;
      // If the prices below fail, Save again must update THIS event, not make a second.
      setDraft((cur) => (cur ? { ...cur, id: newId } : cur));
    }

    if (d.mode === 'custom') {
      const err = await syncPriceRows(id, c);
      if (err) return err;
    }

    if (d.id) {
      const res = await supabase.from('events').update(row).eq('id', id).select('id');
      if (res.error) {
        if (isMissingColumnError(res.error)) {
          setNeedsMigration(true);
          return writeLegacy(d, name);
        }
        return explainAdminWriteError(res.error);
      }
      if (!res.data || res.data.length === 0) return NOTHING_SAVED;
    }
    return null;
  }

  async function saveDraft() {
    if (!draft || !check || savingRef.current) return;
    const name = draft.name.trim();
    if (!name) return setEditorError('Give the event a name.');
    if (needsMigration && (draft.mode === 'sale' || draft.mode === 'custom')) {
      return setEditorError(NEEDS_SECURE_PAYMENTS_MIGRATION);
    }
    if (draft.mode === 'sale' && check.salePercent === null) {
      return setEditorError('Type how much to take off — a number from 1 to 100.');
    }
    if (draft.mode === 'custom' && (check.badItems.size > 0 || check.badMods.size > 0)) {
      return setEditorError(
        "Some prices aren't numbers. Fix the boxes outlined in red, or empty them to keep the menu price.",
      );
    }

    savingRef.current = true;
    setSaving(true);
    setEditorError('');
    try {
      const err = await writeEvent(draft, check, name);
      if (err) {
        setEditorError(err);
        return;
      }
      setDraft(null);
    } finally {
      savingRef.current = false;
      setSaving(false);
      fetchData();
    }
  }

  // ------------------------------------------------------------------------------------
  // Switching on and off
  // ------------------------------------------------------------------------------------

  async function toggleActive(event: Event) {
    if (busyRef.current) return;
    const pricing = pricingById.get(event.id);

    if (!event.is_active) {
      const running = events.find((e) => e.is_active && e.id !== event.id);
      const lines = [
        `Switch on "${event.name}"?`,
        pricing ? modeSentence(pricing) : '',
        'Every open menu changes to these prices straight away.',
        running ? `"${running.name}" will be switched off.` : '',
      ].filter(Boolean);
      if (!confirm(lines.join('\n\n'))) return;
    }

    busyRef.current = true;
    setBusyId(event.id);
    setPageError('');
    try {
      if (event.is_active) {
        const res = await supabase.from('events').update({ is_active: false }).eq('id', event.id).select('id');
        if (res.error) setPageError(`Couldn't switch it off: ${explainAdminWriteError(res.error)}`);
        else if (!res.data || res.data.length === 0) setPageError(NOTHING_SAVED);
        return;
      }

      // Others off first, then this one on. The other order would trip the
      // one-running-event index every time.
      const off = await supabase
        .from('events')
        .update({ is_active: false })
        .eq('is_active', true)
        .neq('id', event.id)
        .select('id');
      if (off.error) {
        setPageError(`Couldn't switch the other event off: ${explainAdminWriteError(off.error)}`);
        return;
      }
      const on = await supabase.from('events').update({ is_active: true }).eq('id', event.id).select('id');
      if (on.error || !on.data || on.data.length === 0) {
        const why = on.error ? explainAdminWriteError(on.error) : NOTHING_SAVED;
        setPageError(
          off.data && off.data.length > 0
            ? `The other event was switched off, but "${event.name}" didn't switch on. ${why} Right now no event is running — menus show normal prices.`
            : `"${event.name}" didn't switch on. ${why}`,
        );
      }
    } finally {
      busyRef.current = false;
      setBusyId(null);
      fetchData();
    }
  }

  async function deleteEvent(event: Event) {
    const warning = event.is_active
      ? `Delete "${event.name}"? It is running right now — menus go back to normal prices.`
      : `Delete "${event.name}"?`;
    if (!confirm(warning)) return;
    setPageError('');
    const { data, error } = await supabase.from('events').delete().eq('id', event.id).select('id');
    if (error) {
      setPageError(
        error.code === '23503'
          ? 'Could not delete this event because orders placed during it still reference it. Run supabase-fix-delete-constraints.sql in the Supabase SQL editor, then try again.'
          : `Could not delete this event: ${explainAdminWriteError(error)}`,
      );
      return;
    }
    if (!data || data.length === 0) setPageError(NOTHING_SAVED);
    fetchData();
  }

  if (loading) return <div className="flex justify-center py-20"><div className="w-12 h-12 border-4 border-primary/30 border-t-primary rounded-full animate-spin" /></div>;

  const running = events.find((e) => e.is_active);

  return (
    <div>
      <div className="flex items-center justify-between mb-6 gap-3">
        <div>
          <h1 className="text-2xl font-heading font-bold text-text-dark">Event Pricing</h1>
          <p className="text-sm text-text-light mt-1">
            Set up special prices for an event — free, a percent off, or your own prices — and switch it on when it starts. Only one can be running at a time.
          </p>
        </div>
        <Button size="sm" onClick={() => openEditor(null)}>
          + Event
        </Button>
      </div>

      {needsMigration && (
        <Card className="mb-4 border-warning/40 bg-warning/5">
          <p className="font-body text-sm text-text-dark">
            <span className="font-semibold">Percent off and Custom prices aren&apos;t switched on yet.</span>{' '}
            They need <code className="font-accent">{MIGRATION_FILE}</code> to be run in Supabase first. Until then an event can be Normal prices or Everything free.
          </p>
        </Card>
      )}

      {pageError && (
        <Card className="mb-4 border-danger/30 bg-danger/5">
          <div className="flex items-start justify-between gap-3">
            <p className="font-body text-sm text-danger">{pageError}</p>
            <button onClick={() => setPageError('')} className="shrink-0 text-sm text-text-light hover:text-text cursor-pointer" aria-label="Dismiss">✕</button>
          </div>
        </Card>
      )}

      <p className="mb-3 font-body text-sm text-text">
        {running ? (
          <>Running now: <span className="font-semibold text-success">{running.name}</span></>
        ) : (
          <>No event is running — the menu shows its normal prices.</>
        )}
      </p>

      <div className="space-y-3">
        {events.map((event) => {
          const pricing = pricingById.get(event.id) ?? null;
          const badge = pricing ? modeBadge(pricing) : null;
          return (
            <Card key={event.id} className={event.is_active ? 'ring-2 ring-success/30' : ''}>
              <div className="flex items-center justify-between gap-3 flex-wrap">
                <div className="min-w-0">
                  <h3 className="font-heading font-bold text-text-dark">{event.name}</h3>
                  <div className="flex gap-2 mt-1 flex-wrap">
                    {event.is_active && <Badge variant="success">Active</Badge>}
                    {badge && <Badge variant={badge.variant}>{badge.text}</Badge>}
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  <Button
                    size="sm"
                    variant={event.is_active ? 'danger' : 'success'}
                    onClick={() => toggleActive(event)}
                    disabled={busyId !== null}
                  >
                    {busyId === event.id ? 'Saving…' : event.is_active ? 'Switch off' : 'Switch on'}
                  </Button>
                  <button onClick={() => openEditor(event)} className="text-sm text-primary hover:underline cursor-pointer">Edit</button>
                  <button onClick={() => deleteEvent(event)} className="text-sm text-danger hover:underline cursor-pointer">Delete</button>
                </div>
              </div>
              <div className="mt-2">
                <PricePreview items={previewItems(customerMenu, pricing)} pricing={pricing} />
              </div>
            </Card>
          );
        })}
        {events.length === 0 && (
          <Card className="text-center py-8">
            <p className="text-text-light">No events yet. Press + Event to set one up.</p>
          </Card>
        )}
      </div>

      <Modal
        isOpen={!!draft}
        onClose={() => { if (!saving) setDraft(null); }}
        title={draft?.id ? 'Edit Event' : 'New Event'}
        size="lg"
        footer={
          draft && (
            <div className="border-t border-gray-100 px-5 py-4">
              {editorError && <p className="mb-3 font-body text-sm text-danger">{editorError}</p>}
              <div className="flex items-center justify-between gap-3">
                <div className="min-w-0 flex-1">
                  <PricePreview items={previewItems(customerMenu, draftPrices)} pricing={draftPrices} />
                </div>
                <div className="flex shrink-0 gap-2">
                  <Button variant="ghost" onClick={() => setDraft(null)} disabled={saving}>Cancel</Button>
                  <Button onClick={saveDraft} disabled={saving || !draft.name.trim()}>{saving ? 'Saving…' : 'Save'}</Button>
                </div>
              </div>
            </div>
          )
        }
      >
        {draft && check && (
          <EventEditor
            draft={draft}
            setDraft={setDraft}
            check={check}
            pricing={draftPrices}
            needsMigration={needsMigration}
            isRunning={!!draft.id && events.some((e) => e.id === draft.id && e.is_active)}
            sortedCats={sortedCats}
            menuByCat={menuByCat}
            customerMenu={customerMenu}
            sortedGroups={sortedGroups}
            modsByGroup={modsByGroup}
          />
        )}
      </Modal>
    </div>
  );
}

// --------------------------------------------------------------------------------------
// The editor
// --------------------------------------------------------------------------------------

interface EditorProps {
  draft: Draft;
  setDraft: React.Dispatch<React.SetStateAction<Draft | null>>;
  check: DraftCheck;
  pricing: EventPricing | null;
  needsMigration: boolean;
  isRunning: boolean;
  sortedCats: Category[];
  menuByCat: Map<string, MenuItem[]>;
  customerMenu: MenuItem[];
  sortedGroups: ModifierGroup[];
  modsByGroup: Map<string, Modifier[]>;
}

function EventEditor({
  draft,
  setDraft,
  check,
  pricing,
  needsMigration,
  isRunning,
  sortedCats,
  menuByCat,
  customerMenu,
  sortedGroups,
  modsByGroup,
}: EditorProps) {
  /** The "Set all in this category to…" boxes, keyed by category id. */
  const [bulk, setBulk] = useState<Record<string, string>>({});
  const [bulkError, setBulkError] = useState<Record<string, string>>({});

  const update = (patch: Partial<Draft>) => setDraft((cur) => (cur ? { ...cur, ...patch } : cur));
  const setItem = (id: string, box: ItemDraft) =>
    setDraft((cur) => (cur ? { ...cur, items: { ...cur.items, [id]: box } } : cur));
  const setMod = (id: string, text: string) =>
    setDraft((cur) => (cur ? { ...cur, mods: { ...cur.mods, [id]: text } } : cur));

  function applyBulk(catId: string, mode: 'price' | 'free') {
    const items = menuByCat.get(catId) ?? [];
    const text = (bulk[catId] ?? '').trim();
    let box: ItemDraft;
    if (mode === 'free') {
      box = { price: '', free: true };
    } else if (text === '') {
      // Blank + Apply = put the whole category back to menu prices.
      box = { price: '', free: false };
    } else {
      const price = parseAdminPrice(text);
      if (price === null) {
        setBulkError((cur) => ({ ...cur, [catId]: 'Type a price like 2.00' }));
        return;
      }
      box = { price: price.toFixed(2), free: false };
    }
    setBulkError((cur) => ({ ...cur, [catId]: '' }));
    setDraft((cur) => {
      if (!cur) return cur;
      const next = { ...cur.items };
      for (const item of items) next[item.id] = box;
      return { ...cur, items: next };
    });
  }

  // The live example for Percent off: a latte if the menu has one (it's the drink
  // people picture), otherwise the first drink that costs anything.
  const priced = customerMenu.filter((i) => listItemCents(i) > 0);
  const example = priced.find((i) => /latte/i.test(i.name)) ?? priced[0] ?? null;
  const exampleAddIn = [...modsByGroup.values()].flat().find((m) => m.is_available && listModifierCents(m) > 0) ?? null;

  const setCount = check.itemRows.length;
  const setModCount = check.modRows.length;

  return (
    <div className="space-y-5">
      <Input
        label="Event name"
        value={draft.name}
        onChange={(e) => update({ name: e.target.value })}
        placeholder="e.g., Youth Night, Easter Sunday"
      />

      {isRunning && (
        <p className="rounded-xl border border-success/30 bg-success/5 px-4 py-3 font-body text-sm text-text-dark">
          This event is running right now. Saving changes the prices on every open menu straight away.
        </p>
      )}

      <div>
        <p className="mb-2 text-sm font-accent font-semibold text-text">How are drinks priced?</p>
        <div className="grid gap-2 sm:grid-cols-2" role="radiogroup" aria-label="Pricing">
          {PRICING_MODES.map((mode) => {
            const selected = draft.mode === mode;
            const locked = needsMigration && (mode === 'sale' || mode === 'custom');
            return (
              <button
                key={mode}
                type="button"
                role="radio"
                aria-checked={selected}
                disabled={locked}
                onClick={() => update({ mode })}
                className={cn(
                  'rounded-xl border-2 p-3 text-left transition-all',
                  locked ? 'cursor-not-allowed opacity-50' : 'cursor-pointer',
                  selected ? 'border-primary bg-primary/5' : 'border-gray-200 bg-surface hover:border-gray-300',
                )}
              >
                <p className={cn('font-accent text-sm font-bold', selected ? 'text-primary' : 'text-text-dark')}>
                  {EVENT_PRICING_MODES[mode].label}
                </p>
                <p className="mt-0.5 font-body text-xs text-text-light">
                  {locked ? `Needs ${MIGRATION_FILE} to be run first.` : EVENT_PRICING_MODES[mode].blurb}
                </p>
              </button>
            );
          })}
        </div>
      </div>

      {draft.mode === 'sale' && (
        <div>
          <label htmlFor="sale-percent" className="block text-sm font-accent font-semibold text-text mb-1.5">
            How much off?
          </label>
          <div className="flex items-center gap-2">
            <input
              id="sale-percent"
              type="text"
              inputMode="decimal"
              value={draft.salePercent}
              onChange={(e) => update({ salePercent: e.target.value })}
              className={cn(priceBoxClass, check.salePercent === null ? 'border-danger' : 'border-gray-200')}
            />
            <span className="font-body text-sm text-text">% off every drink and add-in</span>
          </div>
          {check.salePercent === null ? (
            <p className="mt-1 text-sm text-danger">Type a number from 1 to 100.</p>
          ) : (
            <p className="mt-2 font-body text-sm text-text">
              {example ? (
                <>
                  A {formatCents(listItemCents(example))} {example.name} becomes{' '}
                  <span className="font-semibold text-success">{formatCents(itemCents(example, pricing), 'free')}</span>
                </>
              ) : (
                <>
                  A $4.75 drink becomes{' '}
                  <span className="font-semibold text-success">
                    {formatCents(itemCents({ id: 'example', base_price: 4.75, is_free: false }, pricing), 'free')}
                  </span>
                </>
              )}
              {exampleAddIn && (
                <>
                  , and a {formatCents(listModifierCents(exampleAddIn))} {exampleAddIn.name} becomes{' '}
                  <span className="font-semibold text-success">{formatCents(modifierCents(exampleAddIn, pricing), 'free')}</span>
                </>
              )}
              .
              {check.salePercent >= 100 && ' At 100% off this is the same as Everything free — nobody is asked for a card.'}
            </p>
          )}
        </div>
      )}

      {draft.mode === 'custom' && (
        <div className="space-y-5">
          <p className="rounded-xl border border-gray-200 bg-muted px-4 py-3 font-body text-sm text-text">
            Type the event price next to any drink. <span className="font-semibold">Leave a box empty to keep the menu price.</span>{' '}
            Right now {plural(setCount, 'drink has', 'drinks have')} an event price
            {setModCount > 0 ? ` and ${plural(setModCount, 'add-in has', 'add-ins have')} one` : ''}.
          </p>

          <div>
            <h3 className="mb-2 font-heading font-bold text-text-dark">Drinks</h3>
            <div className="space-y-4">
              {sortedCats.map((cat) => {
                const items = menuByCat.get(cat.id) ?? [];
                if (items.length === 0) return null;
                return (
                  <div key={cat.id} className="rounded-xl border border-gray-100">
                    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-gray-100 bg-muted px-3 py-2 rounded-t-xl">
                      <p className="font-accent text-sm font-bold text-text-dark">
                        {cat.name}
                        {!cat.is_active && <span className="ml-2 font-normal text-text-light">(hidden from the menu)</span>}
                      </p>
                      <div className="flex items-center gap-1.5">
                        <span className="font-body text-xs text-text-light">Set all to</span>
                        <input
                          type="text"
                          inputMode="decimal"
                          placeholder="$"
                          aria-label={`Set every ${cat.name} drink to this price`}
                          value={bulk[cat.id] ?? ''}
                          onChange={(e) => setBulk((cur) => ({ ...cur, [cat.id]: e.target.value }))}
                          className={cn(priceBoxClass, 'w-20', bulkError[cat.id] ? 'border-danger' : 'border-gray-200')}
                        />
                        <button
                          type="button"
                          onClick={() => applyBulk(cat.id, 'price')}
                          className="rounded-lg px-2 py-1 font-accent text-xs font-semibold text-primary hover:bg-primary/10 cursor-pointer"
                        >
                          Apply
                        </button>
                        <button
                          type="button"
                          onClick={() => applyBulk(cat.id, 'free')}
                          className="rounded-lg px-2 py-1 font-accent text-xs font-semibold text-success hover:bg-success/10 cursor-pointer"
                        >
                          All free
                        </button>
                      </div>
                    </div>
                    {bulkError[cat.id] ? (
                      <p className="px-3 pt-1 text-xs text-danger">{bulkError[cat.id]}</p>
                    ) : (
                      <p className="px-3 pt-1 font-body text-xs text-text-light">Leave &ldquo;Set all to&rdquo; empty and press Apply to put them all back to menu price.</p>
                    )}
                    <div className="divide-y divide-gray-100">
                      {items.map((item) => {
                        const box = draft.items[item.id] ?? { price: '', free: false };
                        const bad = check.badItems.has(item.id);
                        const list = listItemCents(item);
                        return (
                          <div key={item.id} className="flex items-center gap-3 px-3 py-2">
                            <div className="min-w-0 flex-1">
                              <p className="truncate font-body text-sm text-text-dark">
                                {item.name}
                                {!item.is_available && <span className="ml-1 text-xs text-text-light">(hidden)</span>}
                              </p>
                              <p className="font-body text-xs text-text-light">Menu price {formatCents(list, 'Free')}</p>
                            </div>
                            <input
                              type="text"
                              inputMode="decimal"
                              aria-label={`Event price for ${item.name}`}
                              placeholder={centsText(list)}
                              value={box.free ? '' : box.price}
                              disabled={box.free}
                              onChange={(e) => setItem(item.id, { price: e.target.value, free: false })}
                              className={cn(priceBoxClass, bad ? 'border-danger' : 'border-gray-200')}
                            />
                            <label className="flex shrink-0 items-center gap-1.5 cursor-pointer">
                              <input
                                type="checkbox"
                                checked={box.free}
                                onChange={(e) => setItem(item.id, { price: box.price, free: e.target.checked })}
                                className="accent-primary w-4 h-4"
                              />
                              <span className="font-body text-sm text-text">Free</span>
                            </label>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          <div>
            <h3 className="mb-1 font-heading font-bold text-text-dark">Add-ins</h3>
            <p className="mb-2 font-body text-xs text-text-light">
              Empty = menu price. Type 0 to make an add-in free for this event.
            </p>
            <div className="space-y-4">
              {sortedGroups.map((group) => {
                const mods = modsByGroup.get(group.id) ?? [];
                if (mods.length === 0) return null;
                return (
                  <div key={group.id} className="rounded-xl border border-gray-100">
                    <p className="border-b border-gray-100 bg-muted px-3 py-2 rounded-t-xl font-accent text-sm font-bold text-text-dark">
                      {group.name}
                    </p>
                    <div className="divide-y divide-gray-100">
                      {mods.map((mod) => {
                        const text = draft.mods[mod.id] ?? '';
                        const bad = check.badMods.has(mod.id);
                        const list = listModifierCents(mod);
                        return (
                          <div key={mod.id} className="flex items-center gap-3 px-3 py-2">
                            <div className="min-w-0 flex-1">
                              <p className="truncate font-body text-sm text-text-dark">
                                {mod.name}
                                {!mod.is_available && <span className="ml-1 text-xs text-text-light">(hidden)</span>}
                              </p>
                              <p className="font-body text-xs text-text-light">Menu price {formatCents(list, 'Free')}</p>
                            </div>
                            <input
                              type="text"
                              inputMode="decimal"
                              aria-label={`Event price for ${mod.name}`}
                              placeholder={centsText(list)}
                              value={text}
                              onChange={(e) => setMod(mod.id, e.target.value)}
                              className={cn(priceBoxClass, bad ? 'border-danger' : 'border-gray-200')}
                            />
                          </div>
                        );
                      })}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
