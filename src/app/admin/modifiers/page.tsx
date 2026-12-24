'use client';

import { useState, useEffect } from 'react';
import { supabase } from '@/lib/supabase';
import Button from '@/components/ui/Button';
import Input from '@/components/ui/Input';
import Card from '@/components/ui/Card';
import Modal from '@/components/ui/Modal';
import Badge from '@/components/ui/Badge';
import { explainAdminWriteError, NOTHING_SAVED, parseAdminPrice } from '@/lib/admin-errors';
import type { ModifierGroup, Modifier } from '@/types';

type GroupWithMods = ModifierGroup & { modifiers: Modifier[] };

/** The one ordering rule — same as the customer menu's, so admin previews the real thing. */
function sortByOrder<T extends { display_order: number; name?: string }>(rows: T[]): T[] {
  return [...rows].sort(
    (a, b) =>
      (a.display_order ?? 0) - (b.display_order ?? 0) ||
      (a.name ?? '').localeCompare(b.name ?? ''),
  );
}

export default function AdminModifiersPage() {
  const [groups, setGroups] = useState<GroupWithMods[]>([]);
  const [loading, setLoading] = useState(true);
  const [editGroup, setEditGroup] = useState<Partial<ModifierGroup> | null>(null);
  /**
   * `_priceText` is what is in the price box, as typed. `price_adjustment` only ever
   * holds the last value that parsed as a price, so clearing the box can't save NaN.
   */
  const [editMod, setEditMod] = useState<(Partial<Modifier> & { _groupId?: string; _priceText?: string }) | null>(null);
  const [groupError, setGroupError] = useState('');
  const [modError, setModError] = useState('');
  const [saving, setSaving] = useState(false);

  async function fetchData() {
    const { data: groupData } = await supabase.from('modifier_groups').select('*').order('display_order');
    const { data: modData } = await supabase.from('modifiers').select('*').order('display_order');

    const groupsWithMods = (groupData || []).map((g) => ({
      ...g,
      modifiers: (modData || []).filter((m) => m.group_id === g.id),
    }));
    setGroups(groupsWithMods);
    setLoading(false);
  }

  useEffect(() => { fetchData(); }, []);

  async function saveGroup() {
    if (!editGroup) return;
    setSaving(true);
    setGroupError('');
    let error: unknown = null;
    if (editGroup.id) {
      // `.select('id')`: an update row-level security ignores comes back with no error
      // and no rows, and must not close the box as if it had saved.
      const res = await supabase.from('modifier_groups').update({
        name: editGroup.name, is_required: editGroup.is_required,
        allow_multiple: editGroup.allow_multiple, display_order: editGroup.display_order,
      }).eq('id', editGroup.id).select('id');
      error = res.error ?? (res.data && res.data.length === 0 ? NOTHING_SAVED : null);
    } else {
      const res = await supabase.from('modifier_groups').insert({
        name: editGroup.name, is_required: editGroup.is_required || false,
        allow_multiple: editGroup.allow_multiple || false, display_order: groups.length,
      });
      error = res.error;
    }
    setSaving(false);
    if (error) { setGroupError(explainAdminWriteError(error)); return; }
    setEditGroup(null); fetchData();
  }

  async function saveMod() {
    if (!editMod) return;
    setSaving(true);
    setModError('');
    const groupId = editMod.group_id || editMod._groupId;
    const price = Math.round((Number(editMod.price_adjustment) || 0) * 100) / 100;
    let error: unknown = null;
    if (editMod.id) {
      const res = await supabase.from('modifiers').update({
        name: editMod.name, price_adjustment: price,
        is_default: editMod.is_default, is_available: editMod.is_available,
      }).eq('id', editMod.id).select('id');
      error = res.error ?? (res.data && res.data.length === 0 ? NOTHING_SAVED : null);
    } else {
      const group = groups.find((g) => g.id === groupId);
      const nextOrder = group ? group.modifiers.length : 0;
      const res = await supabase.from('modifiers').insert({
        group_id: groupId, name: editMod.name,
        price_adjustment: price,
        is_default: editMod.is_default || false, is_available: editMod.is_available ?? true,
        display_order: nextOrder,
      });
      error = res.error;
    }
    setSaving(false);
    if (error) { setModError(explainAdminWriteError(error)); return; }
    setEditMod(null); fetchData();
  }

  async function toggleModAvailable(mod: Modifier) {
    const { error } = await supabase
      .from('modifiers')
      .update({ is_available: !mod.is_available })
      .eq('id', mod.id);
    if (error) {
      alert(`Could not update availability: ${explainAdminWriteError(error)}`);
      return;
    }
    fetchData();
  }

  /**
   * Reorders a list and renumbers EVERY row 0,1,2,…
   *
   * Swapping just the two rows' display_order values looks equivalent but isn't:
   * seeded rows all share display_order = 0, so a swap writes 0 over 0 and the
   * ▲/▼ button appears to do nothing. Renumbering the whole list repairs the
   * ties on the first click.
   */
  async function persistOrder(
    table: 'modifier_groups' | 'modifiers',
    list: { id: string; display_order: number }[],
    movingId: string,
    direction: 'up' | 'down',
  ) {
    const sorted = sortByOrder(list);
    const idx = sorted.findIndex((r) => r.id === movingId);
    const swapIdx = direction === 'up' ? idx - 1 : idx + 1;
    if (idx < 0 || swapIdx < 0 || swapIdx >= sorted.length) return;

    [sorted[idx], sorted[swapIdx]] = [sorted[swapIdx], sorted[idx]];

    const results = await Promise.all(
      sorted.map((row, i) =>
        supabase.from(table).update({ display_order: i }).eq('id', row.id),
      ),
    );
    const failed = results.find((r) => r.error);
    if (failed?.error) alert(`Could not save the new order: ${explainAdminWriteError(failed.error)}`);
    fetchData();
  }

  const moveGroup = (group: ModifierGroup, direction: 'up' | 'down') =>
    persistOrder('modifier_groups', groups, group.id, direction);

  const moveMod = (groupId: string, mod: Modifier, direction: 'up' | 'down') => {
    const group = groups.find((g) => g.id === groupId);
    if (group) persistOrder('modifiers', group.modifiers, mod.id, direction);
  };

  if (loading) return <div className="flex justify-center py-20"><div className="w-12 h-12 border-4 border-primary/30 border-t-primary rounded-full animate-spin" /></div>;

  const sortedGroups = sortByOrder(groups);

  return (
    <div>
      <div className="flex items-center justify-between mb-6 flex-wrap gap-2">
        <div>
          <h1 className="text-2xl font-heading font-bold text-text-dark">Modifier Groups</h1>
          <p className="text-sm font-body text-text-light mt-0.5">
            The ▲/▼ order here is the order customers see when they customize a drink.
          </p>
        </div>
        <Button size="sm" onClick={() => { setGroupError(''); setEditGroup({ name: '', is_required: false, allow_multiple: false, display_order: groups.length }); }}>
          + Group
        </Button>
      </div>

      <div className="space-y-4">
        {sortedGroups.map((group, gIdx) => {
          const sortedMods = sortByOrder(group.modifiers);
          return (
            <Card key={group.id}>
              {/* Group header */}
              <div className="flex items-center justify-between mb-3">
                <div className="flex items-center gap-2">
                  {/* Group reorder */}
                  <div className="flex flex-col gap-0.5 mr-1">
                    <button
                      onClick={() => moveGroup(group, 'up')}
                      disabled={gIdx === 0}
                      className="w-5 h-4 flex items-center justify-center text-text-light hover:text-primary disabled:opacity-20 cursor-pointer text-xs"
                    >
                      ▲
                    </button>
                    <button
                      onClick={() => moveGroup(group, 'down')}
                      disabled={gIdx === sortedGroups.length - 1}
                      className="w-5 h-4 flex items-center justify-center text-text-light hover:text-primary disabled:opacity-20 cursor-pointer text-xs"
                    >
                      ▼
                    </button>
                  </div>
                  <h2 className="font-heading font-bold text-text-dark">{group.name}</h2>
                  {group.is_required && <Badge variant="danger">Required</Badge>}
                  {group.allow_multiple && <Badge variant="secondary">Multi-select</Badge>}
                  <span className="text-xs text-text-light font-body">({sortedMods.length} options)</span>
                </div>
                <div className="flex gap-2">
                  <button
                    onClick={() => { setModError(''); setEditMod({ _groupId: group.id, name: '', price_adjustment: 0, is_default: false, is_available: true }); }}
                    className="text-sm text-primary hover:underline cursor-pointer px-2 py-1"
                  >
                    + Option
                  </button>
                  <button
                    onClick={() => { setGroupError(''); setEditGroup(group); }}
                    className="text-sm text-text-light hover:underline cursor-pointer px-2 py-1"
                  >
                    Edit
                  </button>
                </div>
              </div>

              {/* Modifiers list */}
              <div className="space-y-1">
                {sortedMods.map((mod, mIdx) => (
                  <div key={mod.id} className="flex items-center gap-2 px-2 py-1.5 rounded-lg hover:bg-gray-50">
                    {/* Modifier reorder */}
                    <div className="flex flex-col gap-0.5 shrink-0">
                      <button
                        onClick={() => moveMod(group.id, mod, 'up')}
                        disabled={mIdx === 0}
                        className="w-5 h-4 flex items-center justify-center text-text-light hover:text-primary disabled:opacity-20 cursor-pointer text-xs"
                      >
                        ▲
                      </button>
                      <button
                        onClick={() => moveMod(group.id, mod, 'down')}
                        disabled={mIdx === sortedMods.length - 1}
                        className="w-5 h-4 flex items-center justify-center text-text-light hover:text-primary disabled:opacity-20 cursor-pointer text-xs"
                      >
                        ▼
                      </button>
                    </div>

                    <div className="flex-1 flex items-center gap-2 min-w-0">
                      <span className="text-sm font-body">{mod.name}</span>
                      {mod.price_adjustment > 0 && (
                        <span className="text-xs text-primary font-accent">+${mod.price_adjustment.toFixed(2)}</span>
                      )}
                      {mod.is_default && <Badge variant="primary">Default</Badge>}
                      {!mod.is_available && <Badge variant="neutral">Hidden</Badge>}
                    </div>

                    <div className="flex items-center gap-1 shrink-0">
                      <button
                        onClick={() => toggleModAvailable(mod)}
                        className={`text-xs px-2 py-1 rounded-lg border transition-colors cursor-pointer ${
                          mod.is_available
                            ? 'border-gray-200 text-text-light hover:bg-gray-50'
                            : 'border-success/30 text-success hover:bg-success/5'
                        }`}
                      >
                        {mod.is_available ? 'Hide' : 'Show'}
                      </button>
                      <button onClick={() => { setModError(''); setEditMod(mod); }} className="text-xs text-primary hover:underline cursor-pointer px-1.5 py-1">Edit</button>
                    </div>
                  </div>
                ))}
                {sortedMods.length === 0 && (
                  <p className="text-sm text-text-light px-3 py-2">No options yet — click &quot;+ Option&quot; to add some</p>
                )}
              </div>
            </Card>
          );
        })}
      </div>

      {/* Group Modal */}
      <Modal isOpen={!!editGroup} onClose={() => setEditGroup(null)} title={editGroup?.id ? 'Edit Group' : 'New Group'} size="sm">
        {editGroup && (
          <div className="space-y-4">
            <Input label="Name" value={editGroup.name || ''} onChange={(e) => setEditGroup({ ...editGroup, name: e.target.value })} />
            <div className="flex gap-4 flex-wrap">
              <label className="flex items-center gap-2 cursor-pointer">
                <input type="checkbox" checked={editGroup.is_required || false} onChange={(e) => setEditGroup({ ...editGroup, is_required: e.target.checked })} className="accent-primary w-4 h-4" />
                <span className="text-sm">Required selection</span>
              </label>
              <label className="flex items-center gap-2 cursor-pointer">
                <input type="checkbox" checked={editGroup.allow_multiple || false} onChange={(e) => setEditGroup({ ...editGroup, allow_multiple: e.target.checked })} className="accent-primary w-4 h-4" />
                <span className="text-sm">Allow multiple</span>
              </label>
            </div>
            <div className="flex justify-end gap-2">
              <Button variant="ghost" onClick={() => setEditGroup(null)}>Cancel</Button>
              <Button onClick={saveGroup} disabled={saving || !editGroup.name}>{saving ? 'Saving...' : 'Save'}</Button>
            </div>
            {groupError && <p className="text-sm text-danger">{groupError}</p>}
          </div>
        )}
      </Modal>

      {/* Modifier Modal */}
      <Modal isOpen={!!editMod} onClose={() => setEditMod(null)} title={editMod?.id ? 'Edit Option' : 'New Option'} size="sm">
        {editMod && (
          <div className="space-y-4">
            <Input label="Name" value={editMod.name || ''} onChange={(e) => setEditMod({ ...editMod, name: e.target.value })} />
            <Input
              label="Price Adjustment ($)"
              type="number"
              step="0.01"
              min="0"
              value={editMod._priceText ?? String(editMod.price_adjustment ?? 0)}
              onChange={(e) => {
                const text = e.target.value;
                const parsed = parseAdminPrice(text);
                setEditMod({ ...editMod, _priceText: text, ...(parsed === null ? {} : { price_adjustment: parsed }) });
              }}
              error={
                editMod._priceText !== undefined && parseAdminPrice(editMod._priceText) === null
                  ? `Not a price — saving keeps $${(Number(editMod.price_adjustment) || 0).toFixed(2)}`
                  : undefined
              }
            />
            <div className="flex gap-4 flex-wrap">
              <label className="flex items-center gap-2 cursor-pointer">
                <input type="checkbox" checked={editMod.is_default || false} onChange={(e) => setEditMod({ ...editMod, is_default: e.target.checked })} className="accent-primary w-4 h-4" />
                <span className="text-sm">Default selection</span>
              </label>
              <label className="flex items-center gap-2 cursor-pointer">
                <input type="checkbox" checked={editMod.is_available ?? true} onChange={(e) => setEditMod({ ...editMod, is_available: e.target.checked })} className="accent-primary w-4 h-4" />
                <span className="text-sm">Available</span>
              </label>
            </div>
            <div className="flex justify-end gap-2">
              <Button variant="ghost" onClick={() => setEditMod(null)}>Cancel</Button>
              <Button onClick={saveMod} disabled={saving || !editMod.name}>{saving ? 'Saving...' : 'Save'}</Button>
            </div>
            {modError && <p className="text-sm text-danger">{modError}</p>}
          </div>
        )}
      </Modal>
    </div>
  );
}
