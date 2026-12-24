'use client';

import { useState, useEffect, useRef } from 'react';
import { supabase } from '@/lib/supabase';
import Card from '@/components/ui/Card';
import Button from '@/components/ui/Button';
import Modal from '@/components/ui/Modal';
import { OrderStatusBadge, PaymentBadge } from '@/components/ui/Badge';
import { hasIssue, issueSaveError, formatIssueTime } from '@/lib/order-issues';
import {
  PAYMENT_KIND_SHORT,
  cardBrandLabel,
  countable,
  formatMoney,
  isFreeKind,
  paymentKind,
  paymentMethodLabel,
  stripeDashboardUrl,
  summarizeMoney,
} from '@/lib/analytics';
import type { Order, OrderItem, OrderItemModifier, Modifier, OrderStatus } from '@/types';

interface FullOrder extends Order {
  order_items?: (OrderItem & {
    menu_item: { name: string };
    order_item_modifiers: (OrderItemModifier & { modifier: Modifier })[];
  })[];
  /** The code on the order — admin-only to read, so null if the embed was refused. */
  coupon?: { code: string } | null;
}

/**
 * Orders come in pages, newest first, with a "Load more" at the bottom. This used to be
 * a hard `.limit(200)`, which meant order 201 simply didn't exist on this page — and the
 * tiles summed the first 200 as if they were everything.
 *
 * Pages are fetched by time ("older than the last one I have"), not by row offset. An
 * offset shifts under you: a new order arriving pushes everything down by one, and an
 * order deleted here pulls everything up by one, which silently skips a row on the
 * next page. Asking for `created_at <= the oldest loaded` and dropping the ids already
 * on screen can repeat a row but can never skip one.
 */
const PAGE = 100;

const ORDER_SELECT = `
  *,
  order_items (
    *,
    menu_item:menu_items (name),
    order_item_modifiers (
      *,
      modifier:modifiers (*)
    )
  )`;

/** Is this Stripe key a test key? Decides whether "View in Stripe" opens the test dashboard. */
const STRIPE_KEY = process.env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY ?? '';

type PaymentFilter = 'all' | 'paid' | 'free' | 'refunded' | 'unpaid';

const STATUS_FILTERS: { label: string; value: OrderStatus | 'all' }[] = [
  { label: 'All', value: 'all' },
  { label: 'Pending', value: 'pending' },
  { label: 'Making', value: 'in_progress' },
  { label: 'Ready', value: 'ready' },
  { label: 'Completed', value: 'completed' },
  { label: 'Cancelled', value: 'cancelled' },
];

export default function AdminOrdersPage() {
  const [orders, setOrders] = useState<FullOrder[]>([]);
  const [loading, setLoading] = useState(true);
  const [dateFilter, setDateFilter] = useState('');
  const [statusFilter, setStatusFilter] = useState<OrderStatus | 'all'>('all');
  const [paymentFilter, setPaymentFilter] = useState<PaymentFilter>('all');
  /** True while the last page came back full — there may be older orders to load. */
  const [hasMore, setHasMore] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  /** A failed fetch must never look like "No orders found". */
  const [loadError, setLoadError] = useState<string | null>(null);
  /** Only the newest fetch may write: a slow one for the old date filter can't land last. */
  const fetchSeq = useRef(0);
  /** Coupons are admin-only to read; if the embed is refused once, stop asking for it. */
  const couponEmbedOk = useRef(true);
  /** Only orders a barista flagged as having gone wrong — see src/lib/order-issues.ts. */
  const [issuesOnly, setIssuesOnly] = useState(false);
  const [search, setSearch] = useState('');
  const [showArchived, setShowArchived] = useState(false);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [confirmModal, setConfirmModal] = useState<{ type: 'archive' | 'delete' | 'restore'; order: FullOrder } | null>(null);
  const [actionLoading, setActionLoading] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  // Bulk selection: tick individual orders (or "select all" of what's filtered) and then
  // archive or delete them in one go. Held as a Set of order ids so it survives filter
  // changes — select all pending, switch to Free, add those too, then delete the lot.
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [bulkModal, setBulkModal] = useState<'delete' | 'archive' | 'restore' | null>(null);
  const [bulkLoading, setBulkLoading] = useState(false);
  const [bulkError, setBulkError] = useState<string | null>(null);
  const [bulkDone, setBulkDone] = useState<number | null>(null);

  // "Delete ALL orders" — gated behind re-typing the admin login password.
  const [wipeOpen, setWipeOpen] = useState(false);
  const [wipePassword, setWipePassword] = useState('');
  const [wipeLoading, setWipeLoading] = useState(false);
  const [wipeError, setWipeError] = useState<string | null>(null);
  const [wipeDone, setWipeDone] = useState<number | null>(null);

  function openWipe() {
    setWipePassword('');
    setWipeError(null);
    setWipeDone(null);
    setWipeOpen(true);
  }

  /**
   * One page of orders, newest first, at or before `before` (null = from the newest).
   * The date filter is a LOCAL day: `new Date('2026-12-20')` parses as UTC midnight,
   * which in Central time is 6pm the evening before — so a Sunday's early orders went
   * missing from that Sunday and Saturday night's appeared in it.
   */
  async function fetchPage(before: string | null, size: number) {
    const build = (withCoupon: boolean) => {
      let query = supabase
        .from('orders')
        .select(withCoupon ? `${ORDER_SELECT}, coupon:coupons!coupon_id (code)` : ORDER_SELECT)
        .order('created_at', { ascending: false })
        .order('id', { ascending: false })
        .limit(size);

      if (showArchived) {
        query = query.not('archived_at', 'is', null);
      } else {
        query = query.is('archived_at', null);
      }

      if (dateFilter) {
        const start = new Date(`${dateFilter}T00:00:00`);
        const end = new Date(start);
        end.setDate(end.getDate() + 1);
        query = query.gte('created_at', start.toISOString()).lt('created_at', end.toISOString());
      }

      if (before) query = query.lte('created_at', before);
      return query;
    };

    let res = await build(couponEmbedOk.current);
    if (res.error && couponEmbedOk.current) {
      // The code name is a nicety; the order list is not. Retry without the embed.
      const retry = await build(false);
      if (!retry.error) couponEmbedOk.current = false;
      res = retry;
    }
    return {
      rows: (res.data ?? []) as unknown as FullOrder[],
      error: res.error?.message ?? null,
    };
  }

  /** Adds `incoming` to `existing`, skipping ids already there (see PAGE above). */
  function mergeOrders(existing: FullOrder[], incoming: FullOrder[]) {
    const seen = new Set(existing.map((o) => o.id));
    return [...existing, ...incoming.filter((o) => !seen.has(o.id))];
  }

  /**
   * (Re)loads from the newest order. After an archive, delete or flag change it reloads
   * at least as many as were on screen, so acting on order 250 doesn't throw the admin
   * back to the first 100.
   */
  async function fetchOrders(keepAtLeast = PAGE) {
    const mine = ++fetchSeq.current;
    let rows: FullOrder[] = [];
    let more = true;
    let error: string | null = null;

    const target = Math.max(PAGE, keepAtLeast);
    while (more && rows.length < target) {
      const before = rows.length ? rows[rows.length - 1].created_at : null;
      const page = await fetchPage(before, PAGE);
      if (page.error) {
        error = page.error;
        break;
      }
      const merged = mergeOrders(rows, page.rows);
      more = page.rows.length === PAGE && merged.length > rows.length;
      rows = merged;
    }

    if (mine !== fetchSeq.current) return;
    setLoadError(error);
    if (!error) {
      setOrders(rows);
      setHasMore(more);
    }
    setLoading(false);
  }

  /** The next page down. `all` keeps going to the end — the admin's call on a big day. */
  async function loadMore(all = false) {
    if (loadingMore || orders.length === 0) return;
    const mine = ++fetchSeq.current;
    setLoadingMore(true);
    let rows = orders;
    let more = true;
    let error: string | null = null;

    do {
      const page = await fetchPage(rows[rows.length - 1].created_at, PAGE);
      if (page.error) {
        error = page.error;
        break;
      }
      const merged = mergeOrders(rows, page.rows);
      more = page.rows.length === PAGE && merged.length > rows.length;
      rows = merged;
    } while (all && more);

    if (mine === fetchSeq.current) {
      setLoadError(error);
      setOrders(rows);
      setHasMore(error ? hasMore : more);
    }
    setLoadingMore(false);
  }

  useEffect(() => { fetchOrders(); }, [dateFilter, showArchived]);

  async function archiveOrder(order: FullOrder) {
    setActionError(null);
    setActionLoading(true);
    const { error } = await supabase
      .from('orders')
      .update({ archived_at: new Date().toISOString() })
      .eq('id', order.id);
    setActionLoading(false);
    if (error) {
      setActionError(`Could not archive this order: ${error.message}`);
      return;
    }
    setConfirmModal(null);
    fetchOrders(orders.length);
  }

  async function restoreOrder(order: FullOrder) {
    setActionError(null);
    setActionLoading(true);
    const { error } = await supabase
      .from('orders')
      .update({ archived_at: null })
      .eq('id', order.id);
    setActionLoading(false);
    if (error) {
      setActionError(`Could not restore this order: ${error.message}`);
      return;
    }
    setConfirmModal(null);
    fetchOrders(orders.length);
  }

  async function deleteOrder(order: FullOrder) {
    setActionError(null);
    setActionLoading(true);
    const { error } = await supabase.from('orders').delete().eq('id', order.id);
    setActionLoading(false);
    if (error) {
      setActionError(
        error.code === '23503'
          ? 'Could not delete this order because other records still reference it. Run supabase-fix-delete-constraints.sql in the Supabase SQL editor, then try again.'
          : `Could not delete this order: ${error.message}`,
      );
      return;
    }
    setConfirmModal(null);
    fetchOrders(orders.length);
  }

  /**
   * Deletes EVERY order (active and archived). Guarded by re-entering the admin login
   * password: we verify it by re-authenticating the signed-in user before touching a row,
   * so a stray click on the button can't wipe the table. order_items and their modifiers
   * are removed automatically by the ON DELETE CASCADE on their foreign keys.
   */
  async function wipeAllOrders() {
    setWipeError(null);
    setWipeLoading(true);
    try {
      const { data: userData } = await supabase.auth.getUser();
      const email = userData.user?.email;
      if (!email) {
        setWipeError('You are not signed in anymore. Log in again and retry.');
        return;
      }

      const { error: authError } = await supabase.auth.signInWithPassword({
        email,
        password: wipePassword,
      });
      if (authError) {
        setWipeError('That password is not correct. Nothing was deleted.');
        return;
      }

      const { error, count } = await supabase
        .from('orders')
        .delete({ count: 'exact' })
        .not('id', 'is', null); // matches every row

      if (error) {
        setWipeError(
          error.code === '23503'
            ? 'Some orders are still referenced by other records. Run supabase-fix-delete-constraints.sql in the Supabase SQL editor, then try again.'
            : `Could not delete orders: ${error.message}`,
        );
        return;
      }

      setWipeDone(count ?? 0);
      setWipePassword('');
      fetchOrders();
    } finally {
      setWipeLoading(false);
    }
  }

  /** Clears a flag once the problem has been dealt with (refund given, note read). */
  async function clearIssue(order: FullOrder) {
    const { error } = await supabase
      .from('orders')
      .update({ issue_flagged_at: null, issue_note: null })
      .eq('id', order.id);
    if (error) {
      setActionError(issueSaveError(error));
      return;
    }
    fetchOrders(orders.length);
  }

  const filtered = orders.filter((o) => {
    if (issuesOnly && !hasIssue(o)) return false;
    if (statusFilter !== 'all' && o.status !== statusFilter) return false;
    // Paid / free / unpaid come from paymentKind() — the same split as the dashboard's
    // Payments panel. "Refunded" overlaps "Paid" on purpose: a refunded order was paid.
    if (paymentFilter !== 'all') {
      const kind = paymentKind(o).kind;
      if (paymentFilter === 'paid' && kind !== 'paid') return false;
      if (paymentFilter === 'free' && !isFreeKind(kind)) return false;
      if (paymentFilter === 'unpaid' && kind !== 'unpaid') return false;
      if (paymentFilter === 'refunded' && !((o.refunded_amount ?? 0) > 0)) return false;
    }
    if (search && !o.customer_name.toLowerCase().includes(search.toLowerCase())) return false;
    return true;
  });

  // The same definitions as the dashboard, from the same function: Sales is the drinks
  // after codes (no donations), Collected is card payments less refunds, and cancelled
  // orders count toward neither — they're listed here, but they were never made or paid.
  const money = summarizeMoney(countable(filtered));
  const cancelledInView = filtered.length - countable(filtered).length;
  const unpaidCount = orders.filter((o) => paymentKind(o).kind === 'unpaid').length;
  /** On the pill: how many flagged orders exist at all. On the card: how many are in view. */
  const issueCount = orders.filter(hasIssue).length;
  const filteredIssueCount = filtered.filter(hasIssue).length;

  // ─── Bulk selection ───────────────────────────────────────────────────────────
  const filteredIds = filtered.map((o) => o.id);
  const selectedVisible = filteredIds.filter((id) => selected.has(id));
  const allFilteredSelected = filteredIds.length > 0 && selectedVisible.length === filteredIds.length;

  function toggleSelect(id: string) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function toggleSelectAllFiltered() {
    setSelected((prev) => {
      const next = new Set(prev);
      if (allFilteredSelected) filteredIds.forEach((id) => next.delete(id));
      else filteredIds.forEach((id) => next.add(id));
      return next;
    });
  }

  function clearSelection() {
    setSelected(new Set());
  }

  function openBulk(type: 'delete' | 'archive' | 'restore') {
    setBulkError(null);
    setBulkDone(null);
    setBulkModal(type);
  }

  /**
   * Runs the chosen action on every selected id in one request. Delete removes the rows
   * (order_items cascade); archive/restore just flip archived_at. The FK-constraint hint
   * matches the single-row delete so the fix is the same message.
   */
  async function runBulk() {
    if (!bulkModal) return;
    const ids = [...selected];
    if (ids.length === 0) return;

    setBulkError(null);
    setBulkLoading(true);
    try {
      let error, count: number | null | undefined;
      if (bulkModal === 'delete') {
        ({ error, count } = await supabase.from('orders').delete({ count: 'exact' }).in('id', ids));
      } else {
        const archived_at = bulkModal === 'archive' ? new Date().toISOString() : null;
        ({ error, count } = await supabase
          .from('orders')
          .update({ archived_at }, { count: 'exact' })
          .in('id', ids));
      }

      if (error) {
        setBulkError(
          error.code === '23503'
            ? 'Some of these orders are still referenced by other records. Run supabase-fix-delete-constraints.sql in the Supabase SQL editor, then try again.'
            : `Could not ${bulkModal} the selected orders: ${error.message}`,
        );
        return;
      }

      setBulkDone(count ?? ids.length);
      clearSelection();
      fetchOrders(orders.length);
    } finally {
      setBulkLoading(false);
    }
  }

  if (loading) {
    return (
      <div className="flex justify-center py-20">
        <div className="w-12 h-12 border-4 border-primary/30 border-t-primary rounded-full animate-spin" />
      </div>
    );
  }

  return (
    <div>
      <div className="flex items-center justify-between mb-5 flex-wrap gap-3">
        <h1 className="text-2xl font-heading font-bold text-text-dark">Order History</h1>
        <div className="flex items-center gap-2">
          <button
            onClick={() => { clearSelection(); setShowArchived(!showArchived); }}
            className={`text-sm font-accent px-3 py-1.5 rounded-lg border transition-colors cursor-pointer ${
              showArchived
                ? 'bg-warning/10 border-warning/30 text-text-dark'
                : 'bg-gray-50 border-gray-200 text-text-light hover:bg-gray-100'
            }`}
          >
            {showArchived ? 'Showing Archived' : 'Show Archived'}
          </button>
          <button
            onClick={openWipe}
            className="text-sm font-accent px-3 py-1.5 rounded-lg border border-danger/30 bg-danger/5 text-danger transition-colors cursor-pointer hover:bg-danger/10"
          >
            Delete all orders
          </button>
        </div>
      </div>

      {/* Filters row */}
      <div className="flex flex-col sm:flex-row gap-3 mb-5">
        <input
          type="text"
          placeholder="Search by name..."
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          className="flex-1 px-4 py-2 rounded-xl border border-gray-200 bg-surface font-body text-sm min-w-0"
        />
        <input
          type="date"
          value={dateFilter}
          onChange={(e) => setDateFilter(e.target.value)}
          className="px-4 py-2 rounded-xl border border-gray-200 bg-surface font-body text-sm"
        />
        {dateFilter && (
          <button
            onClick={() => setDateFilter('')}
            className="px-3 py-2 text-sm text-text-light hover:text-text cursor-pointer"
          >
            Clear date
          </button>
        )}
      </div>

      {/* Status filter pills */}
      <div className="flex flex-wrap gap-2 mb-3">
        {STATUS_FILTERS.map((f) => (
          <button
            key={f.value}
            onClick={() => setStatusFilter(f.value)}
            className={`px-3 py-1.5 rounded-full text-sm font-accent transition-colors cursor-pointer ${
              statusFilter === f.value
                ? 'bg-primary text-white'
                : 'bg-surface border border-gray-200 text-text-light hover:border-primary/30'
            }`}
          >
            {f.label}
          </button>
        ))}
      </div>

      {/* Payment type pills — lets you isolate (and bulk-delete) free orders */}
      <div className="flex flex-wrap items-center gap-2 mb-5">
        <span className="text-xs text-text-light font-accent mr-1">Type:</span>
        {([
          { label: 'All', value: 'all' },
          { label: 'Paid', value: 'paid' },
          { label: 'Free', value: 'free' },
          { label: 'Refunded', value: 'refunded' },
          // Only offered when there is something to find: under build 2.1 an unpaid
          // order shouldn't exist, so a permanent "Unpaid" pill would just be noise.
          ...(unpaidCount > 0 || paymentFilter === 'unpaid'
            ? [{ label: `Unpaid (${unpaidCount})`, value: 'unpaid' as const }]
            : []),
        ] as { label: string; value: PaymentFilter }[]).map((f) => (
          <button
            key={f.value}
            onClick={() => setPaymentFilter(f.value)}
            className={`px-3 py-1.5 rounded-full text-sm font-accent transition-colors cursor-pointer ${
              paymentFilter === f.value
                ? 'bg-primary text-white'
                : 'bg-surface border border-gray-200 text-text-light hover:border-primary/30'
            }`}
          >
            {f.label}
          </button>
        ))}

        {/* Problem orders — what a barista flagged from the board during service */}
        <button
          onClick={() => setIssuesOnly(!issuesOnly)}
          className={`px-3 py-1.5 rounded-full text-sm font-accent transition-colors cursor-pointer ml-auto ${
            issuesOnly
              ? 'bg-danger text-white'
              : 'bg-surface border border-gray-200 text-text-light hover:border-danger/40 hover:text-danger'
          }`}
        >
          ⚠ Issues only{issueCount > 0 ? ` (${issueCount})` : ''}
        </button>
      </div>

      {loadError && (
        <div className="mb-5 rounded-2xl bg-danger/10 px-5 py-4 font-body text-sm text-text">
          <strong className="font-accent text-danger">Couldn&apos;t load orders.</strong> What&apos;s
          below may be out of date or incomplete. The database said:{' '}
          <code className="rounded bg-surface px-1 py-0.5 font-accent text-xs">{loadError}</code>
        </div>
      )}

      {/* Summary — the same words, and the same arithmetic, as the dashboard */}
      <div className="grid grid-cols-2 lg:grid-cols-5 gap-4 mb-2">
        <Card>
          <p className="text-sm text-text-light">Orders</p>
          <p className="text-2xl font-heading font-bold">{filtered.length}</p>
        </Card>
        <Card>
          <p className="text-sm text-text-light">Sales</p>
          <p className="text-2xl font-heading font-bold">{formatMoney(money.salesCents)}</p>
          <p className="text-xs text-text-light">Drinks, after codes</p>
        </Card>
        <Card>
          <p className="text-sm text-text-light">Collected by card</p>
          <p className="text-2xl font-heading font-bold">{formatMoney(money.collectedCents)}</p>
          <p className="text-xs text-text-light">Less refunds</p>
        </Card>
        <Card>
          <p className="text-sm text-text-light">Donations</p>
          <p className="text-2xl font-heading font-bold">{formatMoney(money.donationCents)}</p>
        </Card>
        <Card className={filteredIssueCount > 0 ? 'border border-danger/30 bg-danger/5' : ''}>
          <p className="text-sm text-text-light">Flagged issues</p>
          <p
            className={`text-2xl font-heading font-bold ${filteredIssueCount > 0 ? 'text-danger' : ''}`}
          >
            {filteredIssueCount}
          </p>
        </Card>
      </div>

      <p className="mb-5 font-body text-xs text-text-light">
        {hasMore
          ? `Totals cover the ${orders.length} most recent orders loaded so far — load more below for older ones.`
          : 'Totals cover every order matching the date and archive filters.'}
        {cancelledInView > 0 &&
          ` ${cancelledInView} cancelled order${cancelledInView === 1 ? ' is' : 's are'} listed but not counted, the same as on the dashboard.`}
      </p>

      {/* Selection / bulk-action bar */}
      {filtered.length > 0 && (
        <div className="flex items-center gap-3 flex-wrap mb-3 rounded-xl border border-gray-200 bg-surface px-4 py-2.5">
          <label className="flex items-center gap-2 cursor-pointer select-none">
            <input
              type="checkbox"
              checked={allFilteredSelected}
              ref={(el) => {
                if (el) el.indeterminate = selectedVisible.length > 0 && !allFilteredSelected;
              }}
              onChange={toggleSelectAllFiltered}
              className="h-4 w-4 accent-primary"
            />
            <span className="text-sm font-accent text-text">
              {selected.size > 0 ? `${selected.size} selected` : `Select all ${filtered.length}`}
            </span>
          </label>

          {selected.size > 0 && (
            <>
              <button
                onClick={clearSelection}
                className="text-sm text-text-light hover:text-text cursor-pointer"
              >
                Clear
              </button>
              <div className="flex items-center gap-2 ml-auto">
                {showArchived ? (
                  <Button size="sm" variant="ghost" className="border border-gray-200" onClick={() => openBulk('restore')}>
                    Restore {selected.size}
                  </Button>
                ) : (
                  <Button
                    size="sm"
                    variant="ghost"
                    className="border border-warning/30 text-text-dark hover:bg-warning/5"
                    onClick={() => openBulk('archive')}
                  >
                    Archive {selected.size}
                  </Button>
                )}
                <Button size="sm" variant="danger" onClick={() => openBulk('delete')}>
                  Delete {selected.size}
                </Button>
              </div>
            </>
          )}
        </div>
      )}

      {/* Orders List */}
      <div className="space-y-2">
        {filtered.map((order) => {
          const isExpanded = expandedId === order.id;
          const isSelected = selected.has(order.id);
          return (
            <Card
              key={order.id}
              className={`${showArchived ? 'opacity-75' : ''} ${isSelected ? 'ring-2 ring-primary/40' : ''} ${
                hasIssue(order) ? 'border border-danger/30 bg-danger/5' : ''
              }`}
            >
              <div className="flex items-start gap-3">
                <input
                  type="checkbox"
                  checked={isSelected}
                  onChange={() => toggleSelect(order.id)}
                  aria-label={`Select order for ${order.customer_name}`}
                  className="mt-1 h-4 w-4 shrink-0 cursor-pointer accent-primary"
                />
                {/* Main row — click to expand */}
                <button
                  type="button"
                  className="flex-1 min-w-0 text-left cursor-pointer"
                  onClick={() => setExpandedId(isExpanded ? null : order.id)}
                >
                <div className="flex items-center justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <h3 className="font-heading font-bold text-sm text-text-dark truncate">
                        {order.customer_name}
                      </h3>
                      <OrderStatusBadge status={order.status} />
                      <PaymentBadge status={order.payment_status} />
                      {/* Why a free order was free: event, code, write-in or $0 on the
                          menu. Older orders didn't record it; theirs is a best guess. */}
                      {(() => {
                        const { kind, guessed } = paymentKind(order);
                        if (!isFreeKind(kind)) return null;
                        return (
                          <span
                            className="font-accent text-[11px] text-text-light"
                            title={guessed ? 'An older order that did not record why it was free — this is a best guess' : undefined}
                          >
                            {PAYMENT_KIND_SHORT[kind]}
                            {guessed ? '?' : ''}
                          </span>
                        );
                      })()}
                      {(order.refunded_amount ?? 0) > 0 && (
                        <span className="rounded-full bg-warning/10 px-2 py-0.5 font-accent text-[11px] font-bold text-text-dark">
                          {(order.refunded_amount ?? 0) >= order.total
                            ? 'Refunded'
                            : `Refunded ${formatMoney(Math.round((order.refunded_amount ?? 0) * 100))}`}
                        </span>
                      )}
                      {hasIssue(order) && (
                        <span className="rounded-full bg-danger px-2 py-0.5 font-accent text-[11px] font-bold uppercase text-white">
                          ⚠ Issue
                        </span>
                      )}
                    </div>
                    {hasIssue(order) && order.issue_note && (
                      <p className="text-xs font-semibold text-danger mt-0.5">{order.issue_note}</p>
                    )}
                    <p className="text-xs text-text-light mt-0.5">
                      {new Date(order.created_at).toLocaleString()}
                      {' · '}{order.order_source}
                      {order.discount_amount > 0 && ` · -$${order.discount_amount.toFixed(2)} off`}
                      {order.tip_amount > 0 && ` · $${order.tip_amount.toFixed(2)} donation`}
                    </p>
                  </div>
                  <div className="flex items-center gap-3 shrink-0">
                    <span className="font-accent font-bold text-lg">
                      {order.total === 0 ? 'Free' : `$${order.total.toFixed(2)}`}
                    </span>
                    <span className="text-text-light text-sm">{isExpanded ? '▲' : '▼'}</span>
                  </div>
                </div>
                </button>
              </div>

              {/* Expanded detail */}
              {isExpanded && (
                <div className="mt-3 pt-3 border-t border-gray-100">
                  {/* What the barista said went wrong, and a way to sign it off */}
                  {hasIssue(order) && (
                    <div className="mb-4 flex flex-wrap items-start justify-between gap-3 rounded-xl bg-danger/10 px-4 py-3">
                      <div className="min-w-0">
                        <p className="font-accent text-xs font-bold uppercase tracking-wide text-danger">
                          ⚠ Issue flagged
                          {order.issue_flagged_at
                            ? ` · ${formatIssueTime(order.issue_flagged_at)}`
                            : ''}
                        </p>
                        <p className="mt-0.5 font-body text-sm text-text-dark">
                          {order.issue_note || 'No note was left.'}
                        </p>
                      </div>
                      <Button
                        size="sm"
                        variant="ghost"
                        className="border border-danger/30 text-danger hover:bg-danger/10"
                        onClick={() => clearIssue(order)}
                      >
                        Clear flag
                      </Button>
                    </div>
                  )}

                  {/* Order items */}
                  {order.order_items && order.order_items.length > 0 ? (
                    <div className="space-y-2 mb-4">
                      {order.order_items.map((item) => (
                        <div key={item.id} className="text-sm">
                          <span className="font-body font-semibold">
                            {item.quantity}x {item.menu_item?.name}
                          </span>
                          {item.order_item_modifiers?.length > 0 && (
                            <p className="text-xs text-text-light pl-4">
                              {item.order_item_modifiers.map((m) => m.modifier?.name).filter(Boolean).join(', ')}
                            </p>
                          )}
                          {item.special_instructions && (
                            <p className="text-xs text-warm pl-4 italic">&ldquo;{item.special_instructions}&rdquo;</p>
                          )}
                        </div>
                      ))}
                    </div>
                  ) : (
                    <p className="text-xs text-text-light mb-4">No item details available</p>
                  )}

                  <PaymentDetails order={order} />

                  {/* Action buttons */}
                  <div className="flex gap-2 flex-wrap">
                    {showArchived ? (
                      <>
                        <Button
                          size="sm"
                          variant="ghost"
                          className="border border-gray-200"
                          onClick={() => setConfirmModal({ type: 'restore', order })}
                        >
                          Restore
                        </Button>
                        <Button
                          size="sm"
                          variant="danger"
                          onClick={() => setConfirmModal({ type: 'delete', order })}
                        >
                          Delete Permanently
                        </Button>
                      </>
                    ) : (
                      <>
                        <Button
                          size="sm"
                          variant="ghost"
                          className="border border-warning/30 text-text-dark hover:bg-warning/5"
                          onClick={() => setConfirmModal({ type: 'archive', order })}
                        >
                          Archive
                        </Button>
                        <Button
                          size="sm"
                          variant="danger"
                          onClick={() => setConfirmModal({ type: 'delete', order })}
                        >
                          Delete
                        </Button>
                      </>
                    )}
                  </div>
                </div>
              )}
            </Card>
          );
        })}
        {filtered.length === 0 && !loadError && (
          <Card className="text-center py-8">
            <p className="text-text-light">
              {showArchived ? 'No archived orders' : 'No orders found'}
              {dateFilter ? ' for this date' : ''}
              {hasMore ? ' in the orders loaded so far' : ''}
            </p>
          </Card>
        )}

        {hasMore && (
          <div className="flex flex-wrap items-center justify-center gap-2 pt-2">
            <Button variant="ghost" className="border border-gray-200" onClick={() => loadMore(false)} disabled={loadingMore}>
              {loadingMore ? 'Loading…' : `Load ${PAGE} more`}
            </Button>
            <Button variant="ghost" className="border border-gray-200" onClick={() => loadMore(true)} disabled={loadingMore}>
              Load all
            </Button>
          </div>
        )}
      </div>

      {/* Confirm Modal */}
      {confirmModal && (
        <Modal
          isOpen
          onClose={() => { setConfirmModal(null); setActionError(null); }}
          title={
            confirmModal.type === 'archive'
              ? 'Archive Order'
              : confirmModal.type === 'restore'
              ? 'Restore Order'
              : 'Delete Order Permanently'
          }
          size="sm"
        >
          <div className="space-y-4">
            <p className="text-sm text-text">
              {confirmModal.type === 'archive' &&
                `Archive order for ${confirmModal.order.customer_name}? It will be hidden from the default view but can be restored.`}
              {confirmModal.type === 'restore' &&
                `Restore order for ${confirmModal.order.customer_name}? It will appear in the active orders list again.`}
              {confirmModal.type === 'delete' &&
                `Permanently delete order for ${confirmModal.order.customer_name}? This cannot be undone.`}
            </p>
            {actionError && (
              <p className="text-sm text-danger bg-danger/5 border border-danger/20 rounded-lg px-3 py-2">
                {actionError}
              </p>
            )}
            <div className="flex justify-end gap-2">
              <Button
                variant="ghost"
                onClick={() => { setConfirmModal(null); setActionError(null); }}
                disabled={actionLoading}
              >
                Cancel
              </Button>
              <Button
                variant={confirmModal.type === 'restore' ? 'success' : confirmModal.type === 'archive' ? 'secondary' : 'danger'}
                onClick={() => {
                  if (confirmModal.type === 'archive') archiveOrder(confirmModal.order);
                  else if (confirmModal.type === 'restore') restoreOrder(confirmModal.order);
                  else deleteOrder(confirmModal.order);
                }}
                disabled={actionLoading}
              >
                {actionLoading
                  ? 'Working...'
                  : confirmModal.type === 'archive'
                  ? 'Archive'
                  : confirmModal.type === 'restore'
                  ? 'Restore'
                  : 'Delete'}
              </Button>
            </div>
          </div>
        </Modal>
      )}

      {/* Bulk action confirm (delete / archive / restore the selected orders) */}
      {bulkModal && (
        <Modal
          isOpen
          onClose={() => { if (!bulkLoading) setBulkModal(null); }}
          title={
            bulkModal === 'delete'
              ? `Delete ${selected.size} order${selected.size === 1 ? '' : 's'}`
              : bulkModal === 'archive'
              ? `Archive ${selected.size} order${selected.size === 1 ? '' : 's'}`
              : `Restore ${selected.size} order${selected.size === 1 ? '' : 's'}`
          }
          size="sm"
        >
          {bulkDone !== null ? (
            <div className="space-y-4">
              <p className="text-sm text-text">
                {bulkModal === 'delete' ? 'Deleted' : bulkModal === 'archive' ? 'Archived' : 'Restored'}{' '}
                {bulkDone} order{bulkDone === 1 ? '' : 's'}.
              </p>
              <div className="flex justify-end">
                <Button variant="secondary" onClick={() => setBulkModal(null)}>Done</Button>
              </div>
            </div>
          ) : (
            <div className="space-y-4">
              <p className="text-sm text-text">
                {bulkModal === 'delete' ? (
                  <>Permanently delete the <strong>{selected.size}</strong> selected order{selected.size === 1 ? '' : 's'} and everything on them? This cannot be undone.</>
                ) : bulkModal === 'archive' ? (
                  <>Archive the <strong>{selected.size}</strong> selected order{selected.size === 1 ? '' : 's'}? They&apos;ll be hidden from the default view but can be restored.</>
                ) : (
                  <>Restore the <strong>{selected.size}</strong> selected order{selected.size === 1 ? '' : 's'} to the active list?</>
                )}
              </p>
              {bulkError && (
                <p className="text-sm text-danger bg-danger/5 border border-danger/20 rounded-lg px-3 py-2">
                  {bulkError}
                </p>
              )}
              <div className="flex justify-end gap-2">
                <Button variant="ghost" onClick={() => setBulkModal(null)} disabled={bulkLoading}>
                  Cancel
                </Button>
                <Button
                  variant={bulkModal === 'restore' ? 'success' : bulkModal === 'archive' ? 'secondary' : 'danger'}
                  onClick={runBulk}
                  disabled={bulkLoading}
                >
                  {bulkLoading
                    ? 'Working...'
                    : bulkModal === 'delete'
                    ? `Delete ${selected.size}`
                    : bulkModal === 'archive'
                    ? `Archive ${selected.size}`
                    : `Restore ${selected.size}`}
                </Button>
              </div>
            </div>
          )}
        </Modal>
      )}

      {/* Delete ALL orders — requires the admin login password */}
      {wipeOpen && (
        <Modal
          isOpen
          onClose={() => setWipeOpen(false)}
          title="Delete ALL orders"
          size="sm"
        >
          {wipeDone !== null ? (
            <div className="space-y-4">
              <p className="text-sm text-text">
                Deleted {wipeDone} order{wipeDone === 1 ? '' : 's'}. This can&apos;t be undone.
              </p>
              <div className="flex justify-end">
                <Button variant="secondary" onClick={() => setWipeOpen(false)}>
                  Done
                </Button>
              </div>
            </div>
          ) : (
            <div className="space-y-4">
              <p className="text-sm text-text">
                This permanently deletes <strong>every order</strong> (active and archived) and
                everything on them. It cannot be undone. Type your admin password to confirm.
              </p>
              <input
                type="password"
                autoFocus
                placeholder="Admin password"
                value={wipePassword}
                onChange={(e) => setWipePassword(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && wipePassword && !wipeLoading) wipeAllOrders();
                }}
                className="w-full px-4 py-2 rounded-xl border border-gray-200 bg-surface font-body text-sm"
              />
              {wipeError && (
                <p className="text-sm text-danger bg-danger/5 border border-danger/20 rounded-lg px-3 py-2">
                  {wipeError}
                </p>
              )}
              <div className="flex justify-end gap-2">
                <Button variant="ghost" onClick={() => setWipeOpen(false)} disabled={wipeLoading}>
                  Cancel
                </Button>
                <Button
                  variant="danger"
                  onClick={wipeAllOrders}
                  disabled={wipeLoading || wipePassword.length === 0}
                >
                  {wipeLoading ? 'Deleting...' : 'Delete all orders'}
                </Button>
              </div>
            </div>
          )}
        </Modal>
      )}
    </div>
  );
}

/**
 * How an order was paid for, in the expanded row: the method and card brand, what Stripe
 * kept, any refund, and a link straight to the payment in Stripe — the thing an admin
 * actually needs when someone says "I was charged twice".
 *
 * The orders query is `select('*')`, so a column that doesn't exist yet is simply absent
 * from the row; `'payment_method' in order` is how this tells "not recorded on this
 * database" from "recorded, but Stripe hasn't reported it yet".
 */
function PaymentDetails({ order }: { order: FullOrder }) {
  const recorded = 'payment_method' in order;
  const { kind, guessed } = paymentKind(order);
  const method = paymentMethodLabel(order.payment_method);
  const brand = cardBrandLabel(order.card_brand);
  const dollars = (n: number | null | undefined) =>
    n === null || n === undefined ? null : formatMoney(Math.round(n * 100));

  const rows: { label: string; value: string }[] = [];
  if (kind === 'paid') {
    rows.push({
      label: 'Paid with',
      value: method ? [method, brand].filter(Boolean).join(' · ') : recorded ? 'Not reported by Stripe yet' : '—',
    });
    rows.push({
      label: 'Stripe fee',
      value: dollars(order.stripe_fee) ?? (recorded ? 'Not reported by Stripe yet' : '—'),
    });
    if (order.stripe_net !== null && order.stripe_net !== undefined) {
      rows.push({ label: 'Reached the bank', value: dollars(order.stripe_net) ?? '—' });
    }
  } else {
    rows.push({
      label: 'Why it was free',
      value: isFreeKind(kind) ? `${PAYMENT_KIND_SHORT[kind]}${guessed ? ' (best guess — older order)' : ''}` : 'Unpaid',
    });
  }
  if ((order.refunded_amount ?? 0) > 0) {
    rows.push({
      label: 'Refunded',
      value: `${dollars(order.refunded_amount)}${order.refunded_at ? ` · ${new Date(order.refunded_at).toLocaleString()}` : ''}`,
    });
  }
  if (order.coupon?.code) rows.push({ label: 'Code', value: order.coupon.code.toUpperCase() });
  if (order.pricing_mode) rows.push({ label: 'Event pricing', value: order.pricing_mode });
  if (order.list_subtotal !== null && order.list_subtotal !== undefined) {
    rows.push({ label: 'Menu value', value: dollars(order.list_subtotal) ?? '—' });
  }

  return (
    <div className="mb-4 rounded-xl bg-bg px-4 py-3">
      <dl className="grid grid-cols-1 gap-x-6 gap-y-1 sm:grid-cols-2">
        {rows.map((r) => (
          <div key={r.label} className="flex justify-between gap-3 text-xs">
            <dt className="text-text-light">{r.label}</dt>
            <dd className="text-right font-accent font-semibold text-text-dark">{r.value}</dd>
          </div>
        ))}
      </dl>
      {order.stripe_payment_id && (
        <a
          href={stripeDashboardUrl(order.stripe_payment_id, STRIPE_KEY)}
          target="_blank"
          rel="noopener noreferrer"
          className="mt-2 inline-block font-accent text-xs font-semibold text-primary underline"
        >
          View in Stripe ↗
        </a>
      )}
    </div>
  );
}
