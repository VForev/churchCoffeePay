'use client';

import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { supabase } from '@/lib/supabase';
import Card from '@/components/ui/Card';
import { cn } from '@/lib/utils';
import { issueReasons, formatIssueTime } from '@/lib/order-issues';
import {
  makeSeconds,
  waitSeconds,
  durationStats,
  bucketDurations,
  formatDuration,
  formatMinutes,
  missingReason,
  formatClock,
  isSaneDuration,
  MAX_SANE_MINUTES,
  EMPTY_STATS,
} from '@/lib/order-timing';
import {
  COLUMN_GROUPS,
  PAGE_SIZE,
  PAYMENT_KINDS,
  PAYMENT_KIND_LABELS,
  eventRowPricing,
  fetchAllRows,
  formatMoney,
  formatMoneyOrDash,
  loadAnalyticsOrders,
  ordersCsv,
  rankCounts,
  summarize,
  type AnalyticsOrder,
  type ColumnGroup,
} from '@/lib/analytics';
import type { Event } from '@/types';

/**
 * Admin analytics.
 *
 * Everything on this page answers to two controls at the top — a time window and
 * an event — and every number below them is computed from the same fetched set,
 * so nothing can disagree with anything else. "Reset" puts both back to today.
 *
 * Cancelled orders are excluded everywhere: they were never made and never paid for.
 *
 * The arithmetic lives in src/lib/analytics.ts, not here — Order History shows the same
 * Sales and Collected tiles and has to agree with this page to the cent. This file
 * fetches, filters and draws.
 *
 * The money words, because they are easy to blur and each one answers a different
 * question:
 *
 *   Sales              the drinks, after codes, without donations  Σ (total − tip_amount)
 *   Donations          the checkout donation (counter only now)     Σ tip_amount
 *   Collected by card  what card customers ended up paying           Σ paid totals − refunds
 *   Stripe fees / Net  only what Stripe has REPORTED via the webhook — never estimated
 *   Value given away   menu value minus what was charged            free events, % off, codes
 *
 * The old "Revenue" tile was Sales and Donations added together, which is neither.
 */

type RangeKey = 'today' | 'yesterday' | 'week' | 'month' | 'all' | 'custom';

const RANGES: { key: RangeKey; label: string }[] = [
  { key: 'today', label: 'Today' },
  { key: 'yesterday', label: 'Yesterday' },
  { key: 'week', label: 'Last 7 days' },
  { key: 'month', label: 'Last 30 days' },
  { key: 'all', label: 'All time' },
  { key: 'custom', label: 'Custom range' },
];

/** "No event" is a real answer — most Sundays are just regular service. */
const NO_EVENT = 'none';
const ALL_EVENTS = 'all';

/**
 * A flagged order. Fetched on its own rather than as columns on AnalyticsOrder, because
 * the issue columns arrive in a migration — if a shop hasn't run it, this one query fails
 * and the rest of the dashboard carries on as normal.
 */
interface IssueOrder {
  id: string;
  customer_name: string;
  created_at: string;
  event_id: string | null;
  issue_flagged_at: string | null;
  issue_note: string | null;
  order_items: { quantity: number; menu_item: { name: string } | null }[];
}

function startOfDay(d: Date): Date {
  const copy = new Date(d);
  copy.setHours(0, 0, 0, 0);
  return copy;
}

function toInputDate(d: Date): string {
  const local = new Date(d.getTime() - d.getTimezoneOffset() * 60000);
  return local.toISOString().slice(0, 10);
}

/** Turns a preset into the actual window we query. `null` bounds mean "unbounded". */
function resolveRange(
  key: RangeKey,
  customFrom: string,
  customTo: string,
): { from: Date | null; to: Date | null; label: string } {
  const today = startOfDay(new Date());
  const endOfToday = new Date(today.getTime() + 86400000 - 1);

  switch (key) {
    case 'today':
      return { from: today, to: endOfToday, label: 'Today' };
    case 'yesterday': {
      const yesterday = new Date(today.getTime() - 86400000);
      return { from: yesterday, to: new Date(today.getTime() - 1), label: 'Yesterday' };
    }
    case 'week':
      return { from: new Date(today.getTime() - 6 * 86400000), to: endOfToday, label: 'Last 7 days' };
    case 'month':
      return { from: new Date(today.getTime() - 29 * 86400000), to: endOfToday, label: 'Last 30 days' };
    case 'all':
      return { from: null, to: null, label: 'All time' };
    case 'custom': {
      const from = customFrom ? startOfDay(new Date(`${customFrom}T00:00:00`)) : null;
      const to = customTo ? new Date(`${customTo}T23:59:59.999`) : null;
      const label =
        from && to
          ? `${from.toLocaleDateString()} – ${to.toLocaleDateString()}`
          : 'Pick a start and end date';
      return { from, to, label };
    }
  }
}

export default function AdminDashboard() {
  const [range, setRange] = useState<RangeKey>('today');
  const [customFrom, setCustomFrom] = useState(toInputDate(new Date()));
  const [customTo, setCustomTo] = useState(toInputDate(new Date()));
  const [eventFilter, setEventFilter] = useState<string>(ALL_EVENTS);

  const [events, setEvents] = useState<Event[]>([]);
  const [orders, setOrders] = useState<AnalyticsOrder[]>([]);
  const [issues, setIssues] = useState<IssueOrder[]>([]);
  /** False until supabase-order-issues.sql has been run — the panel says so instead of lying with a zero. */
  const [issuesReady, setIssuesReady] = useState(true);
  /**
   * Column groups this database turned out not to have (see COLUMN_GROUPS in
   * src/lib/analytics.ts). Each panel that needs a missing group says which file to run,
   * instead of showing a zero it can't stand behind.
   */
  const [dropped, setDropped] = useState<ColumnGroup[]>([]);
  /** Set when the orders query itself failed, so an error never reads as "no orders". */
  const [loadError, setLoadError] = useState<string | null>(null);
  /** True only if the paging runaway guard was hit — said on screen, never silent. */
  const [truncated, setTruncated] = useState(false);
  /** Orders fetched so far, for the spinner on a long "All time". */
  const [progress, setProgress] = useState(0);
  const [lowStock, setLowStock] = useState<
    { name: string; current_stock: number; unit: string }[]
  >([]);
  const [loading, setLoading] = useState(true);
  /**
   * Paging makes a long window several round trips, so switching from "All time" to
   * "Today" mid-load could otherwise let the slow, older answer land last and overwrite
   * the new one. Every fetch takes a number; only the newest one may write.
   */
  const fetchSeq = useRef(0);

  const activeWindow = resolveRange(range, customFrom, customTo);
  const fromISO = activeWindow.from?.toISOString() ?? null;
  const toISO = activeWindow.to?.toISOString() ?? null;

  const fetchData = useCallback(async () => {
    const mine = ++fetchSeq.current;
    setLoading(true);
    setProgress(0);

    // Several column groups arrive in their own migrations (the make-time stamps, the
    // giving choice, the build 2.1 payment columns) or through an embed that might be
    // refused (code names, categories). loadAnalyticsOrders asks for all of them and,
    // each time PostgREST names a missing column, drops that one group and retries — so
    // a shop a migration behind still gets a fully working dashboard and only the panel
    // whose columns are missing goes quiet. It also pages past PostgREST's 1000-row cap,
    // which used to cut "All time" off without a word.
    const ordersLoad = loadAnalyticsOrders(
      (select, from, to) => {
        let q = supabase
          .from('orders')
          .select(select)
          .neq('status', 'cancelled')
          // `id` breaks ties between orders stamped in the same instant, so a page
          // boundary can't fall between two of them and show one twice or neither.
          .order('created_at', { ascending: true })
          .order('id', { ascending: true });
        if (fromISO) q = q.gte('created_at', fromISO);
        if (toISO) q = q.lte('created_at', toISO);
        return q.range(from, to) as unknown as PromiseLike<{
          data: unknown[] | null;
          error: { code?: string; message?: string } | null;
        }>;
      },
      { onProgress: (n) => mine === fetchSeq.current && setProgress(n) },
    );

    // Same window, same exclusion of cancelled orders, so "issue rate" divides two
    // numbers counted the same way. A flag on a cancelled order is still visible at
    // /admin/orders, which shows every status. Paged like the main query.
    const issuesLoad = fetchAllRows<IssueOrder>((from, to) => {
      let q = supabase
        .from('orders')
        .select(
          `id, customer_name, created_at, event_id, issue_flagged_at, issue_note,
           order_items ( quantity, menu_item:menu_items (name) )`,
        )
        .not('issue_flagged_at', 'is', null)
        .neq('status', 'cancelled')
        .order('issue_flagged_at', { ascending: false })
        .order('id', { ascending: true });
      if (fromISO) q = q.gte('created_at', fromISO);
      if (toISO) q = q.lte('created_at', toISO);
      return q.range(from, to) as unknown as PromiseLike<{
        data: IssueOrder[] | null;
        error: { code?: string; message?: string } | null;
      }>;
    });

    const [loaded, eventsRes, inventoryRes, issuesRes] = await Promise.all([
      ordersLoad,
      supabase.from('events').select('*').order('created_at', { ascending: false }),
      supabase.from('inventory_items').select('*'),
      issuesLoad,
    ]);

    if (mine !== fetchSeq.current) return; // a newer fetch has started; this one is stale

    setIssuesReady(!issuesRes.error);
    setIssues(issuesRes.error ? [] : issuesRes.rows);

    setDropped(loaded.dropped);
    setTruncated(loaded.truncated);
    // If even the plainest query fails, an empty list would render as "no orders in this
    // window" — a quiet Sunday and a broken query looking identical is the worst possible
    // outcome on a page whose whole job is reporting numbers.
    setLoadError(loaded.error ? (loaded.error.message ?? 'Unknown error') : null);
    setOrders(loaded.orders);

    setEvents((eventsRes.data ?? []) as Event[]);
    setLowStock(
      (inventoryRes.data ?? [])
        .filter((i) => i.current_stock <= i.low_stock_threshold)
        .map((i) => ({ name: i.name, current_stock: i.current_stock, unit: i.unit })),
    );
    setLoading(false);
  }, [fromISO, toISO]);

  // Which panels lost their columns. A failed load isn't "missing a migration" — the red
  // banner covers that — so these only go false when a group was genuinely dropped.
  const timingReady = !dropped.includes('timing');
  const givingReady = !dropped.includes('giving');
  const paymentReady = !dropped.includes('payment');
  const listPriceReady = !dropped.includes('listPrice');
  const couponReady = !dropped.includes('coupon');
  const categoryReady = !dropped.includes('category');

  useEffect(() => {
    // A half-filled custom range would query a nonsense window, so wait for both ends.
    if (range === 'custom' && (!customFrom || !customTo)) return;
    fetchData();
  }, [fetchData, range, customFrom, customTo]);

  /** Everything below is derived from this one filtered list — one source of truth. */
  const filtered = useMemo(() => {
    if (eventFilter === ALL_EVENTS) return orders;
    if (eventFilter === NO_EVENT) return orders.filter((o) => !o.event_id);
    return orders.filter((o) => o.event_id === eventFilter);
  }, [orders, eventFilter]);

  const stats = useMemo(() => summarize(filtered), [filtered]);

  /**
   * The giving choice, as a rate over the orders that were actually asked — never over
   * every order. Counter orders on /tablet are never offered the $3, so dividing by all
   * orders would report the shop getting worse at asking every time the counter is busy.
   */
  const giving = useMemo(() => {
    const asked = stats.gaveYes + stats.gaveNo;
    return {
      yes: stats.gaveYes,
      no: stats.gaveNo,
      asked,
      notAsked: stats.orderCount - asked,
      rate: asked ? (stats.gaveYes / asked) * 100 : 0,
    };
  }, [stats]);

  /**
   * What went wrong, grouped the three ways that actually change what you'd do about it:
   * by reason (fix the process), by drink (fix the recipe or the training), and by hour
   * (staff the rush differently).
   */
  const issueStats = useMemo(() => {
    const scoped =
      eventFilter === ALL_EVENTS
        ? issues
        : eventFilter === NO_EVENT
          ? issues.filter((i) => !i.event_id)
          : issues.filter((i) => i.event_id === eventFilter);

    const reasonCounts = new Map<string, number>();
    const drinkCounts = new Map<string, number>();
    const hourCounts = new Map<number, number>();
    let drinksAffected = 0;

    for (const order of scoped) {
      // One order can carry several reasons; each counts once for that order.
      for (const reason of issueReasons(order.issue_note)) {
        reasonCounts.set(reason, (reasonCounts.get(reason) ?? 0) + 1);
      }

      const when = new Date(order.issue_flagged_at ?? order.created_at).getHours();
      hourCounts.set(when, (hourCounts.get(when) ?? 0) + 1);

      for (const item of order.order_items ?? []) {
        const qty = item.quantity ?? 1;
        drinksAffected += qty;
        const name = item.menu_item?.name ?? 'Unknown';
        drinkCounts.set(name, (drinkCounts.get(name) ?? 0) + qty);
      }
    }

    return {
      list: scoped,
      drinksAffected,
      reasons: rankCounts(reasonCounts, 8),
      drinks: rankCounts(drinkCounts, 8),
      byHour: [...hourCounts.entries()]
        .map(([hour, count]) => ({ hour, count }))
        .sort((a, b) => a.hour - b.hour),
    };
  }, [issues, eventFilter]);

  /**
   * How long orders took.
   *
   * Two different durations, reported side by side because they answer different
   * questions: MAKE time (Start Making → Mark Ready) says how fast the bar is, WAIT time
   * (ordered → ready) says what the customer actually experienced, queue included. A bar
   * can be quick and the wait still be long, which is a staffing answer rather than a
   * training one — reporting only one of the two hides which.
   *
   * Orders with no usable stamps are counted separately rather than dropped silently:
   * "12 orders weren't timed" is itself worth knowing, and an average quietly computed
   * over half the morning is worse than one that says how much it covers.
   */
  const timingStats = useMemo(() => {
    const timed = filtered
      .map((order) => ({ order, make: makeSeconds(order), wait: waitSeconds(order) }))
      .filter((row) => isSaneDuration(row.make));

    const untimed = filtered.filter((o) => !isSaneDuration(makeSeconds(o)));

    // Average make time by hour of day — the rush shows up here as a taller bar. Rounded
    // to whole minutes because HourChart draws counts, and half a minute isn't a bar.
    const byHourTotals = new Map<number, { total: number; n: number }>();
    for (const { order, make } of timed) {
      const hour = new Date(order.created_at).getHours();
      const entry = byHourTotals.get(hour) ?? { total: 0, n: 0 };
      byHourTotals.set(hour, { total: entry.total + (make ?? 0), n: entry.n + 1 });
    }

    return {
      rows: timed,
      untimed,
      make: durationStats(timed.map((r) => r.make)),
      wait: filtered.length ? durationStats(filtered.map(waitSeconds)) : EMPTY_STATS,
      buckets: bucketDurations(timed.map((r) => r.make)),
      byHour: [...byHourTotals.entries()]
        .map(([hour, v]) => ({ hour, count: Math.round(v.total / v.n / 60) }))
        .sort((a, b) => a.hour - b.hour),
      /** Slowest first — the orders worth asking about are at the top. */
      slowest: [...timed].sort((a, b) => (b.make ?? 0) - (a.make ?? 0)),
    };
  }, [filtered]);

  /**
   * One row per event, each from the same summarize() the tiles use, run over the same
   * fetched set — so clicking a row filters the page to exactly the numbers in that row.
   * The pricing column prefers what the orders themselves recorded (see eventRowPricing):
   * an event switched from free to normal afterwards must not relabel the free Sunday.
   */
  const eventRows = useMemo(() => {
    const known = new Set(events.map((e) => e.id));
    const rows = events.map((e) => {
      const mine = orders.filter((o) => o.event_id === e.id);
      return {
        id: e.id,
        name: e.name,
        isActive: e.is_active,
        pricing: eventRowPricing(e, mine),
        ...summarize(mine),
      };
    });

    const untagged = orders.filter((o) => !o.event_id);
    if (untagged.length > 0) {
      rows.push({
        id: NO_EVENT,
        name: 'Regular service (no event)',
        isActive: false,
        pricing: eventRowPricing(null, untagged),
        ...summarize(untagged),
      });
    }

    // Orders tagged to an event that has since been deleted would otherwise belong to no
    // row at all, and the table would quietly add up to less than the tiles above it.
    const orphaned = orders.filter((o) => o.event_id && !known.has(o.event_id));
    if (orphaned.length > 0) {
      rows.push({
        id: '__deleted__',
        name: 'Events since deleted',
        isActive: false,
        pricing: orphaned.some((o) => o.pricing_mode) ? eventRowPricing(null, orphaned) : 'Unknown',
        ...summarize(orphaned),
      });
    }

    return rows
      .filter((r) => r.orderCount > 0)
      .sort((a, b) => b.salesCents - a.salesCents || b.orderCount - a.orderCount);
  }, [events, orders]);

  /**
   * The filtered orders as a spreadsheet. Built in the browser from the very list the
   * page is showing — the same window, the same event, cancelled orders excluded — so
   * the file and the tiles always agree. One row per order.
   */
  function downloadCsv() {
    const names = Object.fromEntries(events.map((e) => [e.id, e.name]));
    const csv = ordersCsv(filtered, names);
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const from = activeWindow.from ? toInputDate(activeWindow.from) : 'start';
    const to = activeWindow.to ? toInputDate(activeWindow.to) : toInputDate(new Date());
    const link = document.createElement('a');
    link.href = url;
    link.download = `lotg-orders-${from}-to-${to}.csv`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    // Revoked a moment later: some browsers start the download asynchronously.
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  /**
   * Stripe fee and net tiles. Only ever the numbers Stripe reported through the webhook:
   * a 2.9% + 30¢ estimate would look exactly like a real figure on the tile, and the
   * day the rate changes nobody would know which one they were reading. When only some
   * payments have been reported, the tile says how many.
   */
  const stripeTile = (() => {
    const blank = { fee: '—', net: '—' };
    if (!paymentReady) {
      return { ...blank, note: 'Needs supabase-secure-payments.sql', netNote: 'Needs supabase-secure-payments.sql' };
    }
    if (stats.paidCount === 0) return { ...blank, note: 'No card payments', netNote: 'No card payments' };
    if (stats.feeReportedCount === 0) {
      return {
        ...blank,
        note: 'Appears once Stripe reports it',
        netNote: 'Appears once Stripe reports the fees',
      };
    }
    const coverage =
      stats.feeReportedCount < stats.paidCount
        ? `${stats.feeReportedCount} of ${stats.paidCount} payments reported`
        : 'All payments reported';
    return {
      fee: formatMoney(stats.feeCents),
      net: formatMoney(stats.netCents),
      note: coverage,
      netNote: `After fees and refunds · ${coverage}`,
    };
  })();

  function resetFilters() {
    setRange('today');
    setCustomFrom(toInputDate(new Date()));
    setCustomTo(toInputDate(new Date()));
    setEventFilter(ALL_EVENTS);
  }

  const eventName =
    eventFilter === ALL_EVENTS
      ? 'All events'
      : eventFilter === NO_EVENT
        ? 'Regular service'
        : (events.find((e) => e.id === eventFilter)?.name ?? 'Event');

  return (
    <div>
      <div className="mb-5 flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="font-heading text-2xl font-bold text-text-dark">Dashboard</h1>
          <p className="mt-0.5 font-body text-sm text-text-light">
            Showing <strong className="text-text">{activeWindow.label}</strong> · {eventName}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <button
            onClick={downloadCsv}
            disabled={loading || !!loadError || filtered.length === 0}
            title="Every order shown on this page, one row each, as a spreadsheet"
            className="cursor-pointer rounded-xl border border-gray-200 bg-surface px-4 py-2 font-accent text-sm font-semibold text-text hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-50"
          >
            ⬇ Download CSV
          </button>
          <button
            onClick={fetchData}
            className="cursor-pointer rounded-xl border border-gray-200 bg-surface px-4 py-2 font-accent text-sm font-semibold text-text hover:bg-gray-50"
          >
            ↻ Refresh
          </button>
          <button
            onClick={resetFilters}
            className="cursor-pointer rounded-xl border border-gray-200 bg-surface px-4 py-2 font-accent text-sm font-semibold text-text hover:bg-gray-50"
          >
            Reset to today
          </button>
        </div>
      </div>

      {/* Filters — one row, above everything they control */}
      <Card className="mb-6">
        <div className="mb-3 flex flex-wrap gap-2">
          {RANGES.map((r) => (
            <button
              key={r.key}
              onClick={() => setRange(r.key)}
              className={cn(
                'cursor-pointer rounded-full px-4 py-2 font-accent text-sm font-semibold transition-colors',
                range === r.key
                  ? 'bg-primary text-white'
                  : 'bg-bg text-text-light hover:bg-gray-100 hover:text-text',
              )}
            >
              {r.label}
            </button>
          ))}
        </div>

        <div className="flex flex-wrap items-end gap-4">
          {range === 'custom' && (
            <div className="flex flex-wrap items-end gap-2">
              <label className="font-body text-xs text-text-light">
                From
                <input
                  type="date"
                  value={customFrom}
                  max={customTo || undefined}
                  onChange={(e) => setCustomFrom(e.target.value)}
                  className="mt-1 block rounded-xl border-2 border-gray-200 px-3 py-2 font-body text-sm text-text-dark focus:border-primary focus:outline-none"
                />
              </label>
              <label className="font-body text-xs text-text-light">
                To
                <input
                  type="date"
                  value={customTo}
                  min={customFrom || undefined}
                  onChange={(e) => setCustomTo(e.target.value)}
                  className="mt-1 block rounded-xl border-2 border-gray-200 px-3 py-2 font-body text-sm text-text-dark focus:border-primary focus:outline-none"
                />
              </label>
            </div>
          )}

          <label className="font-body text-xs text-text-light">
            Event
            <select
              value={eventFilter}
              onChange={(e) => setEventFilter(e.target.value)}
              className="mt-1 block rounded-xl border-2 border-gray-200 px-3 py-2 font-body text-sm text-text-dark focus:border-primary focus:outline-none"
            >
              <option value={ALL_EVENTS}>All events</option>
              <option value={NO_EVENT}>Regular service (no event)</option>
              {events.map((e) => (
                <option key={e.id} value={e.id}>
                  {e.name}
                  {e.is_active ? ' (running now)' : ''}
                </option>
              ))}
            </select>
          </label>
        </div>
      </Card>

      {loadError && (
        <div className="mb-6 rounded-2xl bg-danger/10 px-5 py-4 font-body text-sm text-text">
          <strong className="font-accent text-danger">Couldn&apos;t load orders.</strong> Nothing
          below is real — this is a failed query, not an empty day. The database said:{' '}
          <code className="rounded bg-surface px-1 py-0.5 font-accent text-xs">{loadError}</code>
        </div>
      )}

      {!loading && truncated && (
        <div className="mb-6 rounded-2xl bg-danger/10 px-5 py-4 font-body text-sm text-text">
          <strong className="font-accent text-danger">This window is too big to load in one go.</strong>{' '}
          Only the first {orders.length.toLocaleString()} orders are counted below. Pick a
          shorter time range for totals you can trust.
        </div>
      )}

      {/* Hoisted out of the timing panel below, which only renders once the window has
          orders in it — a missing migration would otherwise be invisible on exactly the
          quiet day someone goes looking for why no times are recorded. */}
      {!loading && !timingReady && (
        <div className="mb-6 rounded-2xl bg-warning/10 px-5 py-4 font-body text-sm text-text">
          <strong className="font-accent">Order times aren&apos;t being recorded yet.</strong> Run{' '}
          <strong className="font-accent">supabase-order-timing.sql</strong> in the Supabase SQL
          editor. From then on, every order the barista taps <strong>Start Making</strong> and
          then <strong>Mark Ready</strong> on is timed and appears in &ldquo;How long orders
          took&rdquo;. Orders placed before that can&apos;t be back-filled. If you&apos;ve
          already run it, reload the API schema cache: Supabase →{' '}
          <strong>Settings → API → Reload schema</strong>.
        </div>
      )}

      {loading ? (
        <div className="flex flex-col items-center justify-center gap-3 py-20">
          <div className="h-12 w-12 animate-spin rounded-full border-4 border-primary/30 border-t-primary" />
          {/* A long "All time" is several pages; a number moving says it isn't stuck. */}
          {progress >= PAGE_SIZE && (
            <p className="font-body text-sm text-text-light">
              Loaded {progress.toLocaleString()} orders…
            </p>
          )}
        </div>
      ) : stats.orderCount === 0 ? (
        <Card>
          <p className="py-10 text-center font-body text-text-light">
            No orders in this window. Try a wider time range.
          </p>
        </Card>
      ) : (
        <>
          {/* Headline numbers. Every money word is defined once, in src/lib/analytics.ts,
              and the note under each tile says what it does and doesn't include. */}
          <div className="mb-4 grid grid-cols-2 gap-4 xl:grid-cols-4">
            <StatCard label="Orders" value={stats.orderCount.toLocaleString()} big />
            <StatCard label="Drinks made" value={stats.drinkCount.toLocaleString()} big />
            <StatCard
              label="Sales"
              value={formatMoney(stats.salesCents)}
              note="Drinks, after codes. Not donations."
              big
            />
            <StatCard
              label="Collected by card"
              value={formatMoney(stats.collectedCents)}
              note={
                paymentReady
                  ? 'Card payments, less refunds'
                  : 'Card payments — refunds need supabase-secure-payments.sql'
              }
              big
            />
          </div>
          <div className="mb-6 grid grid-cols-2 gap-4 lg:grid-cols-4 xl:grid-cols-7">
            <StatCard
              label="Donations"
              value={formatMoney(stats.donationCents)}
              note="At the counter — phone gifts go to Pushpay"
            />
            <StatCard label="Discounts given" value={formatMoney(stats.discountCents)} note="Taken off by codes" />
            <StatCard
              label="Refunds"
              value={paymentReady ? formatMoney(stats.refundCents) : '—'}
              note={
                !paymentReady
                  ? 'Needs supabase-secure-payments.sql'
                  : `${stats.refundedCount} order${stats.refundedCount === 1 ? '' : 's'}`
              }
            />
            <StatCard label="Stripe fees" value={stripeTile.fee} note={stripeTile.note} />
            <StatCard label="Net to bank" value={stripeTile.net} note={stripeTile.netNote} />
            <StatCard
              label="Avg paid order"
              value={formatMoneyOrDash(stats.avgPaidOrderCents)}
              note="Per card payment"
            />
            <StatCard
              label="Drinks per order"
              value={stats.drinksPerOrder === null ? '—' : stats.drinksPerOrder.toFixed(1)}
            />
          </div>

          <div className="mb-6 grid grid-cols-1 gap-6 lg:grid-cols-2">
            <Card>
              <ChartHeading title="Busiest times" subtitle="Orders placed, by hour of day" />
              <HourChart hours={stats.byHour} />
            </Card>

            <Card>
              <ChartHeading title="Busiest days" subtitle="Orders placed, by day of the week" />
              {/* In week order, not size order, and days with none are kept: "nobody
                  orders on Wednesdays" is an answer, not a gap. */}
              <BarList rows={stats.byWeekday} unit="orders" keepZeros />
            </Card>

            <Card>
              <ChartHeading title="Hot vs cold" subtitle="Which cup you reached for" />
              <BarList
                rows={[
                  { name: 'Hot drinks', count: stats.hotDrinks },
                  { name: 'Cold drinks', count: stats.icedDrinks },
                  { name: 'Not a drink / unknown', count: stats.unknownDrinks },
                ].filter((r) => r.count > 0)}
                unit="drinks"
              />

              <div className="mt-5 border-t border-gray-100 pt-4">
                <ChartHeading title="How they ordered" subtitle="" />
                <BarList
                  rows={[
                    { name: 'On their phone', count: stats.mobileOrders },
                    { name: 'At the counter', count: stats.counterOrders },
                  ].filter((r) => r.count > 0)}
                  unit="orders"
                />
              </div>
            </Card>

            <Card>
              <ChartHeading title="Most ordered drinks" subtitle="By number of cups" />
              <BarList rows={stats.topItems} unit="cups" />
            </Card>

            <Card>
              <ChartHeading title="Most used add-ins" subtitle="Syrups, milks, extras" />
              <BarList rows={stats.topModifiers} unit="times" />
            </Card>

            <Card>
              <ChartHeading
                title="Sales by drink"
                subtitle="What each drink brought in at the price charged, add-ins included"
              />
              <BarList rows={stats.salesByDrink} unit="" format={formatMoney} />
              <p className="mt-3 font-body text-xs text-text-light">
                Before codes — what codes took off is under <strong>Discounts by code</strong>.
                Free drinks aren&apos;t listed here; they&apos;re in <strong>Most ordered drinks</strong>.
              </p>
            </Card>

            <Card>
              <ChartHeading title="Sales by category" subtitle="The same, grouped by menu category" />
              {!categoryReady && (
                <MissingNotice>
                  Categories couldn&apos;t be read, so everything is under &ldquo;No category&rdquo;.
                </MissingNotice>
              )}
              <BarList rows={stats.salesByCategory} unit="" format={formatMoney} />
            </Card>

            <Card>
              <ChartHeading title="Discounts by code" subtitle="Money off, and how many orders used each code" />
              {!couponReady && (
                <MissingNotice>
                  Code names couldn&apos;t be read (sign in again as an admin), so they&apos;re
                  grouped under one line.
                </MissingNotice>
              )}
              <BarList
                rows={stats.discountsByCode.map((r) => ({
                  name: `${r.name} · ${r.uses} use${r.uses === 1 ? '' : 's'}`,
                  count: r.count,
                }))}
                unit=""
                format={formatMoney}
                keepZeros
              />
            </Card>
          </div>

          {/* How every order was paid for. The first thing to look at if the money
              doesn't add up — and the one place an unpaid order shows up as an alarm. */}
          <Card className="mb-6">
            <ChartHeading title="Payments" subtitle="How every order in this window was paid for" />

            {!paymentReady && (
              <MissingNotice>
                Why an order was free, refunds, Stripe fees and payment methods aren&apos;t
                recorded yet — run <strong className="font-accent">{COLUMN_GROUPS.payment.migration}</strong>.
                Until then the free orders below are a best guess.
              </MissingNotice>
            )}

            <div className="mb-5 grid grid-cols-2 gap-3 sm:grid-cols-4">
              <MiniStat label="Paid by card" value={stats.paidCount.toLocaleString()} />
              <MiniStat label="Free" value={stats.freeCount.toLocaleString()} />
              <MiniStat label="Unpaid" value={stats.kinds.unpaid.toLocaleString()} alert={stats.kinds.unpaid > 0} />
              <MiniStat
                label="Value given away"
                value={stats.givenAwayCoveredCount > 0 ? formatMoney(stats.givenAwayCents) : '—'}
              />
            </div>

            {stats.kinds.unpaid > 0 && (
              <p className="mb-4 rounded-xl bg-danger/10 px-4 py-3 font-body text-sm text-text">
                <strong className="font-accent text-danger">
                  {stats.kinds.unpaid} order{stats.kinds.unpaid === 1 ? ' was' : 's were'} never paid for.
                </strong>{' '}
                Every order placed since build 2.1 is either paid by card or free for a reason, so
                this should be 0. Find {stats.kinds.unpaid === 1 ? 'it' : 'them'} in{' '}
                <a href="/admin/orders" className="text-primary underline">
                  Order History
                </a>
                .
              </p>
            )}
            {stats.paidWithoutStripeId > 0 && (
              <p className="mb-4 rounded-xl bg-danger/10 px-4 py-3 font-body text-sm text-text">
                <strong className="font-accent text-danger">
                  {stats.paidWithoutStripeId} paid order{stats.paidWithoutStripeId === 1 ? ' has' : 's have'} no
                  Stripe payment on record.
                </strong>{' '}
                There is nothing to match {stats.paidWithoutStripeId === 1 ? 'it' : 'them'} against in
                Stripe. Orders from before build 2.1 may look like this; new ones should not.
              </p>
            )}

            <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
              <div>
                <ChartHeading title="Paid or free, and why" subtitle="Every order counts once" />
                <BarList
                  rows={PAYMENT_KINDS.map((k) => ({ name: PAYMENT_KIND_LABELS[k], count: stats.kinds[k] })).filter(
                    (r) => r.count > 0,
                  )}
                  unit="orders"
                />
                {stats.guessedKinds > 0 && (
                  <p className="mt-3 font-body text-xs text-text-light">
                    <strong>{stats.guessedKinds}</strong> free order{stats.guessedKinds === 1 ? ' was' : 's were'}{' '}
                    placed before the shop recorded why an order was free. Their reason is a best
                    guess from the code and event on them.
                  </p>
                )}
              </div>

              <div>
                <ChartHeading title="How they paid" subtitle="Card payments, as Stripe reported them" />
                {!paymentReady ? (
                  <p className="font-body text-sm text-text-light">
                    Recorded once {COLUMN_GROUPS.payment.migration} has run.
                  </p>
                ) : (
                  <>
                    <BarList rows={stats.paymentMethods} unit="payments" />
                    <div className="mt-5 border-t border-gray-100 pt-4">
                      <ChartHeading title="Card brand" subtitle="" />
                      <BarList rows={stats.cardBrands} unit="payments" />
                    </div>
                  </>
                )}
              </div>

              <div className="lg:col-span-2">
                <ChartHeading
                  title="Value given away"
                  subtitle="What the drinks cost on the menu, minus what was charged for them"
                />
                {!paymentReady ? (
                  <p className="font-body text-sm text-text-light">
                    Recorded once {COLUMN_GROUPS.payment.migration} has run.
                  </p>
                ) : stats.givenAwayCoveredCount === 0 ? (
                  <p className="font-body text-sm text-text-light">
                    None of these orders recorded a menu value — only orders placed after{' '}
                    {COLUMN_GROUPS.payment.migration} do.
                  </p>
                ) : (
                  <>
                    <p className="mb-3 font-body text-sm text-text">
                      <strong className="font-heading text-lg text-text-dark">
                        {formatMoney(stats.givenAwayCents)}
                      </strong>{' '}
                      across free events, percent-off and custom prices, and codes. Covers{' '}
                      <strong>{stats.givenAwayCoveredCount}</strong> of {stats.orderCount} orders
                      {stats.givenAwayCoveredCount < stats.orderCount &&
                        ' — the rest were placed before menu values were recorded'}
                      .
                    </p>
                    {listPriceReady && stats.givenAwayByDrink.length > 0 && (
                      <>
                        <ChartHeading
                          title="Given away by drink"
                          subtitle="Event pricing only — codes come off the whole order, so they're not split by drink"
                        />
                        <BarList rows={stats.givenAwayByDrink} unit="" format={formatMoney} />
                      </>
                    )}
                  </>
                )}
              </div>
            </div>
          </Card>

          {/* Who said yes to the $3 — the choice, never the money. See the note below. */}
          <Card className="mb-6">
            <ChartHeading
              title="The $3 Coffee & Tea gift"
              subtitle="Which Place Order button customers tapped"
            />

            {!givingReady ? (
              <p className="rounded-xl bg-warning/10 px-4 py-3 font-body text-sm text-text">
                Nothing is being recorded yet. Run{' '}
                <strong className="font-accent">supabase-giving-intent.sql</strong> in the Supabase
                SQL editor — from then on, every phone order records which of the two Place Order
                buttons was tapped. Orders placed before that can&apos;t be back-filled. Already
                run it? Reload the API schema cache: Supabase →{' '}
                <strong>Settings → API → Reload schema</strong>.
              </p>
            ) : giving.asked === 0 ? (
              <p className="py-6 text-center font-body text-sm text-text-light">
                No orders in this window were asked. Only phone orders get the choice —
                counter orders on the tablet never see it.
              </p>
            ) : (
              <>
                <div className="mb-5 grid grid-cols-2 gap-3 sm:grid-cols-4">
                  <MiniStat label="Said they&rsquo;d give" value={giving.yes.toString()} />
                  <MiniStat label="Said not today" value={giving.no.toString()} />
                  <MiniStat label="Said yes" value={`${giving.rate.toFixed(0)}%`} />
                  <MiniStat label="Never asked" value={giving.notAsked.toString()} />
                </div>

                <BarList
                  rows={[
                    { name: 'Place Order & Give $3', count: giving.yes },
                    { name: 'Place Order — No Donation', count: giving.no },
                  ].filter((r) => r.count > 0)}
                  unit="orders"
                />

                <p className="mt-4 font-body text-xs text-text-light">
                  <strong className="font-accent">This is the button, not the money.</strong> The
                  $3 goes to Pushpay, which never tells us whether it arrived — so a
                  &ldquo;yes&rdquo; here is someone who chose to be sent to the giving page, and
                  nothing more. Of {stats.orderCount} orders in this window,{' '}
                  <strong>{giving.asked}</strong> were asked; the other {giving.notAsked} were
                  counter orders, write-ins, or placed before this was being recorded.
                </p>
              </>
            )}
          </Card>

          {/* How long orders took — the make-time record the board now stamps */}
          <Card className="mb-6">
            <ChartHeading
              title="How long orders took"
              subtitle="Timed from the barista board: Start Making → Mark Ready"
            />

            {!timingReady ? (
              <p className="rounded-xl bg-warning/10 px-4 py-3 font-body text-sm text-text">
                Order times aren&apos;t being recorded yet. Run{' '}
                <strong className="font-accent">supabase-order-timing.sql</strong> in the Supabase
                SQL editor — from then on, every order the barista starts and marks ready is
                timed. Orders placed before that can&apos;t be back-filled.
              </p>
            ) : timingStats.rows.length === 0 ? (
              <p className="py-6 text-center font-body text-sm text-text-light">
                No orders in this window were timed. An order is only timed when the barista taps
                <strong> Start Making</strong> and then <strong>Mark Ready</strong> on its card.
              </p>
            ) : (
              <>
                <div className="mb-5 grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
                  <MiniStat
                    label="Average to make"
                    value={formatMinutes(timingStats.make.averageSeconds)}
                  />
                  <MiniStat
                    label="Typical (median)"
                    value={formatDuration(timingStats.make.medianSeconds)}
                  />
                  <MiniStat label="Fastest" value={formatDuration(timingStats.make.fastestSeconds)} />
                  <MiniStat label="Slowest" value={formatDuration(timingStats.make.slowestSeconds)} />
                  <MiniStat
                    label="Ordered → ready"
                    value={formatMinutes(timingStats.wait.averageSeconds)}
                  />
                </div>

                <p className="mb-5 font-body text-xs text-text-light">
                  Based on <strong>{timingStats.rows.length}</strong> of {stats.orderCount} orders
                  {timingStats.untimed.length > 0 && (
                    <>
                      {' '}— {timingStats.untimed.length} weren&apos;t timed (never started on the
                      board, still being made, or left open longer than {MAX_SANE_MINUTES} minutes)
                    </>
                  )}
                  . <strong>Average to make</strong> is hands-on time; <strong>ordered → ready</strong>{' '}
                  includes the queue, which is what the customer felt.
                </p>

                <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
                  <div>
                    <ChartHeading title="How long each one took" subtitle="Orders, by make time" />
                    <BarList rows={timingStats.buckets} unit="orders" />
                  </div>

                  <div>
                    <ChartHeading
                      title="Slower when busy?"
                      subtitle="Average minutes to make, by hour ordered"
                    />
                    <HourChart hours={timingStats.byHour} unit={{ one: 'minute', many: 'minutes' }} />
                  </div>

                  <div className="lg:col-span-2">
                    <ChartHeading
                      title="Every order and its time"
                      subtitle="Slowest first — the long ones are the ones worth asking about"
                    />
                    <div className="max-h-80 overflow-y-auto pr-1">
                      <table className="w-full min-w-[420px] text-left">
                        <thead className="sticky top-0 bg-surface">
                          <tr className="border-b border-gray-100 font-accent text-xs uppercase tracking-wide text-text-light">
                            <th className="py-2 pr-4 font-semibold">Customer</th>
                            <th className="py-2 pr-4 font-semibold">Ordered</th>
                            <th className="py-2 pr-4 text-right font-semibold">Drinks</th>
                            <th className="py-2 pr-4 text-right font-semibold">Made in</th>
                            <th className="py-2 text-right font-semibold">Ordered → ready</th>
                          </tr>
                        </thead>
                        <tbody>
                          {timingStats.slowest.map(({ order, make, wait }) => (
                            <tr
                              key={order.id}
                              className="border-b border-gray-50 font-body text-sm"
                            >
                              <td className="py-2 pr-4 font-semibold text-text-dark">
                                {order.customer_name}
                              </td>
                              <td className="py-2 pr-4 text-text-light">
                                {formatClock(order.created_at)}
                              </td>
                              <td className="py-2 pr-4 text-right text-text-light">
                                {order.order_items?.reduce((n, i) => n + (i.quantity ?? 1), 0) ?? 0}
                              </td>
                              <td className="py-2 pr-4 text-right font-accent font-bold text-text-dark">
                                {formatDuration(make)}
                              </td>
                              <td className="py-2 text-right text-text-light">
                                {formatDuration(wait)}
                              </td>
                            </tr>
                          ))}

                          {/* Listed, not hidden: an order with no time is a gap in the record,
                              and pretending the list is complete is how the average stops
                              being trusted. */}
                          {timingStats.untimed.map((order) => (
                            <tr
                              key={order.id}
                              className="border-b border-gray-50 font-body text-sm text-text-light"
                            >
                              <td className="py-2 pr-4 font-semibold">{order.customer_name}</td>
                              <td className="py-2 pr-4">{formatClock(order.created_at)}</td>
                              <td className="py-2 pr-4 text-right">
                                {order.order_items?.reduce((n, i) => n + (i.quantity ?? 1), 0) ?? 0}
                              </td>
                              <td className="py-2 pr-4 text-right italic" colSpan={2}>
                                {missingReason(order)}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                </div>
              </>
            )}
          </Card>

          {/* Problem orders — the whole reason baristas flag them from the board */}
          <Card className="mb-6">
            <ChartHeading
              title="Problem orders"
              subtitle="Flagged by a barista while making them — what went wrong, and when"
            />

            {!issuesReady ? (
              <p className="rounded-xl bg-warning/10 px-4 py-3 font-body text-sm text-text">
                Issue tracking isn&apos;t set up yet. Run{' '}
                <strong className="font-accent">supabase-order-issues.sql</strong> in the Supabase
                SQL editor, then refresh this page.
              </p>
            ) : issueStats.list.length === 0 ? (
              <p className="py-6 text-center font-body text-sm text-text-light">
                Nothing was flagged in this window — every order went out clean. 🎉
              </p>
            ) : (
              <>
                <div className="mb-5 grid grid-cols-2 gap-3 sm:grid-cols-4">
                  <MiniStat label="Flagged orders" value={issueStats.list.length.toString()} alert />
                  <MiniStat
                    label="Of all orders"
                    value={
                      stats.orderCount
                        ? `${((issueStats.list.length / stats.orderCount) * 100).toFixed(1)}%`
                        : '—'
                    }
                    alert
                  />
                  <MiniStat label="Drinks involved" value={issueStats.drinksAffected.toString()} />
                  <MiniStat
                    label="Clean orders"
                    value={Math.max(stats.orderCount - issueStats.list.length, 0).toString()}
                  />
                </div>

                <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
                  <div>
                    <ChartHeading
                      title="What went wrong"
                      subtitle="An order counts once per reason on it"
                    />
                    <BarList rows={issueStats.reasons} unit="orders" tone="danger" />
                  </div>

                  <div>
                    <ChartHeading title="When it went wrong" subtitle="By hour flagged" />
                    <HourChart hours={issueStats.byHour} tone="danger" />
                  </div>

                  <div>
                    <ChartHeading
                      title="Drinks in flagged orders"
                      subtitle="Not proof of blame — but worth a look if one keeps appearing"
                    />
                    <BarList rows={issueStats.drinks} unit="cups" tone="danger" />
                  </div>

                  <div>
                    <ChartHeading title="Every flagged order" subtitle="Newest first" />
                    <div className="max-h-72 space-y-2 overflow-y-auto pr-1">
                      {issueStats.list.map((order) => (
                        <div key={order.id} className="rounded-xl bg-danger/5 px-3 py-2">
                          <div className="flex items-baseline justify-between gap-3">
                            <span className="truncate font-heading text-sm font-bold text-text-dark">
                              {order.customer_name}
                            </span>
                            <span className="shrink-0 font-accent text-xs text-text-light">
                              {formatIssueTime(order.issue_flagged_at ?? order.created_at)}
                            </span>
                          </div>
                          <p className="font-body text-sm text-text">
                            {order.issue_note || 'No note was left.'}
                          </p>
                        </div>
                      ))}
                    </div>
                    <p className="mt-3 font-body text-xs text-text-light">
                      Read the drinks on any of these, or clear a flag, at{' '}
                      <a href="/admin/orders" className="text-primary underline">
                        Order History
                      </a>
                      .
                    </p>
                  </div>
                </div>
              </>
            )}
          </Card>

          {/* Event comparison — the reason event_id gets stamped on every order */}
          <Card className="mb-6">
            <ChartHeading
              title="Events in this window"
              subtitle="Compare one event against another"
            />
            {eventRows.length === 0 ? (
              <p className="py-6 text-center font-body text-sm text-text-light">
                No orders in this window are tagged to an event.
              </p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full min-w-[760px] text-left">
                  <thead>
                    <tr className="border-b border-gray-100 font-accent text-xs uppercase tracking-wide text-text-light">
                      <th className="py-2 pr-4 font-semibold">Event</th>
                      <th className="py-2 pr-4 font-semibold">Pricing</th>
                      <th className="py-2 pr-4 text-right font-semibold">Orders</th>
                      <th className="py-2 pr-4 text-right font-semibold">Paid</th>
                      <th className="py-2 pr-4 text-right font-semibold">Free</th>
                      <th className="py-2 pr-4 text-right font-semibold">Drinks</th>
                      <th className="py-2 pr-4 text-right font-semibold">Sales</th>
                      <th className="py-2 pr-4 text-right font-semibold">Discounts</th>
                      <th className="py-2 text-right font-semibold">Given away</th>
                    </tr>
                  </thead>
                  <tbody>
                    {eventRows.map((row) => {
                      // Deleted events can't be picked in the Event filter, so their row
                      // is shown for the totals but isn't a link to nowhere.
                      const clickable = row.id !== '__deleted__';
                      return (
                        <tr
                          key={row.id}
                          onClick={clickable ? () => setEventFilter(row.id) : undefined}
                          className={cn(
                            'border-b border-gray-50 font-body text-sm',
                            clickable && 'cursor-pointer hover:bg-gray-50',
                          )}
                        >
                          <td className="py-2.5 pr-4 font-semibold text-text-dark">
                            {row.name}
                            {row.isActive && (
                              <span className="ml-2 rounded-full bg-success/10 px-2 py-0.5 font-accent text-xs font-bold text-success">
                                Running
                              </span>
                            )}
                          </td>
                          <td className="py-2.5 pr-4 text-text-light">{row.pricing}</td>
                          <td className="py-2.5 pr-4 text-right">{row.orderCount}</td>
                          <td className="py-2.5 pr-4 text-right">{row.paidCount}</td>
                          <td className="py-2.5 pr-4 text-right">{row.freeCount}</td>
                          <td className="py-2.5 pr-4 text-right">{row.drinkCount}</td>
                          <td className="py-2.5 pr-4 text-right font-accent font-semibold text-text-dark">
                            {formatMoney(row.salesCents)}
                          </td>
                          <td className="py-2.5 pr-4 text-right">{formatMoney(row.discountCents)}</td>
                          <td className="py-2.5 text-right">
                            {row.givenAwayCoveredCount > 0 ? formatMoney(row.givenAwayCents) : '—'}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
                <p className="mt-3 font-body text-xs text-text-light">
                  Click a row to filter the whole dashboard to that event. <strong>Pricing</strong>{' '}
                  is how the orders were priced when they were placed, where they recorded it, and
                  otherwise how the event is set now. <strong>Given away</strong> counts only orders
                  placed since {COLUMN_GROUPS.payment.migration}; &ldquo;—&rdquo; means none of
                  this event&apos;s orders recorded a menu value.
                </p>
              </div>
            )}
          </Card>
        </>
      )}

      {/* Low Stock Alert */}
      <Card>
        <ChartHeading title="Low stock alerts" subtitle="Current levels, not affected by the filters above" />
        {lowStock.length === 0 ? (
          <p className="font-body text-sm text-text-light">All inventory levels are good</p>
        ) : (
          <div className="space-y-2">
            {lowStock.map((item) => (
              <div
                key={item.name}
                className="flex items-center justify-between rounded-xl bg-warning/5 px-3 py-2"
              >
                <span className="font-body text-sm">{item.name}</span>
                <span className="font-accent text-sm font-semibold text-warning">
                  {item.current_stock} {item.unit} left
                </span>
              </div>
            ))}
          </div>
        )}
      </Card>
    </div>
  );
}

// ─── Presentation ─────────────────────────────────────────────────────────────

/**
 * A headline number. `note` is the one line under it saying what it does and doesn't
 * include — "Drinks, after codes. Not donations." — because a money tile with no
 * definition is how two people read the same dashboard and disagree.
 */
function StatCard({
  label,
  value,
  big,
  note,
}: {
  label: string;
  value: string;
  big?: boolean;
  note?: string;
}) {
  return (
    <Card>
      <p className="font-body text-sm text-text-light">{label}</p>
      <p
        className={cn(
          'mt-1 font-heading font-bold text-text-dark',
          big ? 'text-3xl' : 'text-2xl',
        )}
      >
        {value}
      </p>
      {note && <p className="mt-0.5 font-body text-xs text-text-light">{note}</p>}
    </Card>
  );
}

/**
 * The one-line "this panel is missing something" notice. Says what's missing and, where
 * it's a migration, which file adds it — never a zero the panel can't stand behind.
 */
function MissingNotice({ children }: { children: React.ReactNode }) {
  return (
    <p className="mb-3 rounded-xl bg-warning/10 px-3 py-2 font-body text-xs text-text">{children}</p>
  );
}

/**
 * A number inside a card, where a full StatCard would nest one card in another.
 * `alert` colors it red — used for the counts that mean something went wrong.
 */
function MiniStat({ label, value, alert }: { label: string; value: string; alert?: boolean }) {
  return (
    <div className={cn('rounded-xl px-3 py-2.5', alert ? 'bg-danger/10' : 'bg-bg')}>
      <p className="font-body text-xs text-text-light">{label}</p>
      <p
        className={cn(
          'mt-0.5 font-heading text-2xl font-bold',
          alert ? 'text-danger' : 'text-text-dark',
        )}
      >
        {value}
      </p>
    </div>
  );
}

function ChartHeading({ title, subtitle }: { title: string; subtitle: string }) {
  return (
    <div className="mb-3">
      <h2 className="font-heading font-bold text-text-dark">{title}</h2>
      {subtitle && <p className="font-body text-xs text-text-light">{subtitle}</p>}
    </div>
  );
}

/**
 * The two charts share one tone switch: navy for how trade went, red for what went wrong.
 * Colour is doing the same job in both, so a red bar always means a problem.
 */
type ChartTone = 'primary' | 'danger';
const TONE_BAR: Record<ChartTone, string> = { primary: 'bg-primary', danger: 'bg-danger' };

/**
 * Horizontal magnitude bars — one hue, value labelled on every row, in the order given.
 *
 * `format` turns the number into its label (money rows pass formatMoney and give
 * cents); the bar still scales by the raw number. `keepZeros` keeps a zero row as a
 * bare track instead of treating an all-zero list as "Nothing yet" — the weekday chart
 * needs all seven days.
 */
function BarList({
  rows,
  unit,
  tone = 'primary',
  format,
  keepZeros,
}: {
  rows: { name: string; count: number }[];
  unit: string;
  tone?: ChartTone;
  format?: (n: number) => string;
  keepZeros?: boolean;
}) {
  if (rows.length === 0 || (!keepZeros && rows.every((r) => r.count === 0))) {
    return <p className="font-body text-sm text-text-light">Nothing yet</p>;
  }

  const max = Math.max(...rows.map((r) => r.count));
  const label = (n: number) => (format ? format(n) : n.toLocaleString());

  return (
    <div className="space-y-2.5">
      {rows.map((row) => (
        <div key={row.name} title={`${row.name}: ${label(row.count)}${unit ? ` ${unit}` : ''}`}>
          <div className="mb-1 flex items-baseline justify-between gap-3">
            <span className="truncate font-body text-sm text-text-dark">{row.name}</span>
            <span className="shrink-0 font-accent text-sm font-semibold text-text">
              {label(row.count)}
            </span>
          </div>
          <div className="h-2 w-full rounded-full bg-bg">
            {/* A zero gets no bar at all, rather than the 2% sliver that says "a little". */}
            {row.count > 0 && max > 0 && (
              <div
                className={cn('h-2 rounded-full transition-all', TONE_BAR[tone])}
                style={{ width: `${Math.max((row.count / max) * 100, 2)}%` }}
              />
            )}
          </div>
        </div>
      ))}
    </div>
  );
}

/**
 * Vertical bars, one per hour that actually saw an order. `unit` names what the number
 * is in the tooltip — it used to say "orders" on the make-time chart too, where the
 * number is minutes.
 */
function HourChart({
  hours,
  tone = 'primary',
  unit = { one: 'order', many: 'orders' },
}: {
  hours: { hour: number; count: number }[];
  tone?: ChartTone;
  unit?: { one: string; many: string };
}) {
  if (hours.length === 0) {
    return <p className="font-body text-sm text-text-light">Nothing yet</p>;
  }

  const max = Math.max(...hours.map((h) => h.count));

  return (
    <div className="flex h-44 gap-2 overflow-x-auto pb-1">
      {hours.map(({ hour, count }) => (
        <div
          key={hour}
          className="flex h-full min-w-10 flex-1 flex-col items-center justify-end gap-1"
          title={`${formatHour(hour)}: ${count} ${count === 1 ? unit.one : unit.many}`}
        >
          <span className="font-accent text-xs font-semibold text-text">{count}</span>
          {/* The bar scales against the plot area only — the two labels sit outside it. */}
          <div className="flex w-full flex-1 items-end">
            <div
              className={cn('w-full rounded-t-md transition-all', TONE_BAR[tone])}
              style={{ height: `${max > 0 ? Math.max((count / max) * 100, 4) : 0}%` }}
            />
          </div>
          <span className="whitespace-nowrap font-body text-xs text-text-light">
            {formatHour(hour)}
          </span>
        </div>
      ))}
    </div>
  );
}

function formatHour(hour: number): string {
  const suffix = hour < 12 ? 'am' : 'pm';
  const display = hour % 12 === 0 ? 12 : hour % 12;
  return `${display}${suffix}`;
}
