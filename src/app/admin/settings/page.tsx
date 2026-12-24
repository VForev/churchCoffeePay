'use client';

import { useState, useEffect } from 'react';
import { supabase } from '@/lib/supabase';
import Button from '@/components/ui/Button';
import Input from '@/components/ui/Input';
import { TextArea } from '@/components/ui/Input';
import Card from '@/components/ui/Card';
import { fetchShopConfig, getShopStatus, DAY_NAMES, DEFAULT_SETTINGS } from '@/lib/shop';
import { cn } from '@/lib/utils';
import type { ShopSettings, OrderingHours, OrderingOverride } from '@/types';

const OVERRIDE_OPTIONS: { value: OrderingOverride; label: string; help: string }[] = [
  { value: 'auto', label: 'Follow Schedule', help: 'Opens and closes on the hours below' },
  { value: 'open', label: 'Force Open', help: 'Take orders now, ignoring the schedule' },
  { value: 'closed', label: 'Force Closed', help: 'Stop taking orders — e.g. you ran out early' },
  {
    value: 'locked',
    label: '🔒 Lock Everything',
    help: 'Nobody can order — access codes stop working too',
  },
];

/**
 * The column a "no such column" error is complaining about, or null for any other error.
 *
 * PostgREST names exactly ONE column per rejection — 'coupons_enabled' in the schema
 * cache form, "coupons_enabled" in the raw Postgres form — so a database missing three
 * optional columns has to be asked three times to find out.
 */
function missingColumnName(error: { code?: string; message?: string } | null): string | null {
  if (!error) return null;
  const message = error.message ?? '';
  const isMissing =
    error.code === 'PGRST204' ||
    error.code === '42703' ||
    /in the schema cache|does not exist/i.test(message);
  if (!isMissing) return null;

  const quoted = message.match(/'([^']+)'/) ?? message.match(/"([^"]+)"/);
  return quoted ? quoted[1] : null;
}

/** Which migration adds each optional column, so the page can name the file to run. */
const COLUMN_MIGRATIONS: Record<string, string> = {
  coupons_enabled: 'supabase-v2-features.sql',
  sms_enabled: 'supabase-sms-notifications.sql',
  donations_enabled: 'supabase-v2-features.sql',
  donation_label: 'supabase-v2-features.sql',
  donation_presets: 'supabase-v2-features.sql',
  ordering_override: 'supabase-v2-features.sql',
  closed_message: 'supabase-v2-features.sql',
  service_title: 'supabase-v2-features.sql',
  service_subtitle: 'supabase-v2-features.sql',
  spam_limit_enabled: 'supabase-order-rate-limit.sql',
  spam_max_orders: 'supabase-order-rate-limit.sql',
  spam_window_minutes: 'supabase-order-rate-limit.sql',
};

/**
 * Saves the settings row, dropping any column this database doesn't have and trying again.
 *
 * The alternative — one all-or-nothing write — means a database one migration behind can't
 * save ANYTHING on this page. That is how "Force Closed" stops working: the admin needs to
 * shut ordering down right now and the save dies on a coupon toggle they never touched.
 * Whatever the database can store gets stored; the page then says which columns were left
 * out and which file adds them.
 */
async function saveShopSettings(
  payload: Record<string, unknown>,
): Promise<{ error: { message?: string } | null; dropped: string[] }> {
  const body = { ...payload };
  const dropped: string[] = [];

  // One attempt per optional column, plus one that succeeds. Bounded so a server that
  // keeps naming a column we can't drop can never spin here.
  for (let attempt = 0; attempt <= Object.keys(payload).length; attempt++) {
    const { error } = await supabase.from('shop_settings').upsert(body);
    if (!error) return { error: null, dropped };

    const column = missingColumnName(error);
    // 'id' is the primary key — without it this stops being an upsert of the one row.
    if (!column || column === 'id' || !(column in body)) return { error, dropped };

    delete body[column];
    dropped.push(column);
  }

  return { error: null, dropped };
}

/** Postgres hands back "09:00:00"; <input type="time"> wants "09:00". */
function toTimeInput(time: string): string {
  return time.slice(0, 5);
}

export default function AdminSettingsPage() {
  const [settings, setSettings] = useState<ShopSettings>(DEFAULT_SETTINGS);
  const [hours, setHours] = useState<OrderingHours[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [savedAt, setSavedAt] = useState<number | null>(null);
  const [error, setError] = useState('');
  /** Columns this database doesn't have, discovered while saving. Named on the page so
      the admin knows exactly which migration is missing rather than losing the save. */
  const [missingColumns, setMissingColumns] = useState<string[]>([]);

  useEffect(() => {
    fetchShopConfig().then((config) => {
      setSettings(config.settings);
      setHours(config.hours);
      setLoading(false);
    });
  }, []);

  const status = getShopStatus(settings, hours);

  function updateDay(day: number, patch: Partial<OrderingHours>) {
    setHours((prev) => prev.map((h) => (h.day_of_week === day ? { ...h, ...patch } : h)));
  }

  async function save() {
    setSaving(true);
    setError('');

    const core = {
      id: 1,
      service_title: settings.service_title.trim() || 'LOTG Coffee',
      service_subtitle: settings.service_subtitle.trim(),
      donations_enabled: settings.donations_enabled,
      donation_label: settings.donation_label.trim() || 'Donation',
      donation_presets: settings.donation_presets.trim(),
      coupons_enabled: settings.coupons_enabled,
      sms_enabled: settings.sms_enabled,
      ordering_override: settings.ordering_override,
      closed_message: settings.closed_message.trim(),
    };

    const spam = {
      spam_limit_enabled: settings.spam_limit_enabled,
      // Clamped here as well as in the trigger: a blank number input reads as 0, and a
      // max of 0 would refuse every single order on the site.
      spam_max_orders: Math.min(Math.max(Math.round(settings.spam_max_orders) || 3, 1), 50),
      spam_window_minutes: Math.min(
        Math.max(Math.round(settings.spam_window_minutes) || 10, 1),
        240,
      ),
    };

    const { error: settingsError, dropped } = await saveShopSettings({ ...core, ...spam });
    setMissingColumns(dropped);

    const { error: hoursError } = await supabase.from('ordering_hours').upsert(
      hours.map((h) => ({
        day_of_week: h.day_of_week,
        is_open: h.is_open,
        open_time: h.open_time,
        close_time: h.close_time,
      })),
    );

    setSaving(false);

    if (settingsError || hoursError) {
      // "Lock Everything" on a database that predates it is a CHECK violation, not a
      // missing column — the value is rejected, so name the file that widens the check
      // rather than showing a constraint name nobody can act on.
      const raw = settingsError?.message ?? hoursError?.message ?? '';
      const lockRejected =
        settings.ordering_override === 'locked' && /ordering_override|check constraint/i.test(raw);

      setError(
        lockRejected
          ? 'Lock Everything isn’t allowed by this database yet. Run supabase-lock-ordering.sql in the Supabase SQL editor, then save again. Force Closed works in the meantime.'
          : raw || 'Could not save',
      );
      return;
    }
    setSavedAt(Date.now());
  }

  if (loading) {
    return (
      <div className="flex justify-center py-20">
        <div className="h-12 w-12 animate-spin rounded-full border-4 border-primary/30 border-t-primary" />
      </div>
    );
  }

  return (
    <div className="max-w-3xl">
      <div className="mb-6 flex flex-wrap items-center justify-between gap-2">
        <h1 className="font-heading text-2xl font-bold text-text-dark">Shop Settings</h1>
        <div className="flex items-center gap-3">
          {savedAt && !saving && (
            <span className="font-accent text-sm text-success">Saved ✓</span>
          )}
          <Button onClick={save} disabled={saving}>
            {saving ? 'Saving...' : 'Save Changes'}
          </Button>
        </div>
      </div>

      {error && (
        <p className="mb-4 rounded-xl bg-danger/5 px-4 py-3 text-sm text-danger">{error}</p>
      )}

      {/* Saved, but not all of it. Says exactly what didn't fit and which file adds it —
          the settings that DID save are already live, which is the point. */}
      {missingColumns.length > 0 && (
        <div className="mb-4 rounded-xl bg-warning/10 px-4 py-3 font-body text-sm text-text">
          <p>
            Saved — but this database doesn&apos;t have{' '}
            {missingColumns.map((c, i) => (
              <span key={c}>
                {i > 0 && (i === missingColumns.length - 1 ? ' and ' : ', ')}
                <code className="rounded bg-surface px-1 py-0.5 font-accent text-xs">{c}</code>
              </span>
            ))}
            , so {missingColumns.length === 1 ? 'that setting was' : 'those settings were'} left
            out. Everything else is live now.
          </p>
          <p className="mt-2">
            To fix it, run{' '}
            {[...new Set(missingColumns.map((c) => COLUMN_MIGRATIONS[c] ?? 'the matching migration'))].map(
              (file, i, all) => (
                <span key={file}>
                  {i > 0 && (i === all.length - 1 ? ' and ' : ', ')}
                  <strong className="font-accent">{file}</strong>
                </span>
              ),
            )}{' '}
            in the Supabase SQL editor, then save again. If you&apos;ve already run{' '}
            {missingColumns.length === 1 ? 'it' : 'them'}, reload the API schema cache: Supabase
            → <strong>Settings → API → Reload schema</strong> (or run{' '}
            <code className="rounded bg-surface px-1 py-0.5 font-accent text-xs">
              NOTIFY pgrst, &apos;reload schema&apos;;
            </code>
            ).
          </p>
        </div>
      )}

      {/* Live status readout */}
      <Card
        className={cn(
          'mb-6 border-2',
          status.isOpen
            ? 'border-success/40 bg-success/5'
            : status.isLocked
              ? 'border-danger/40 bg-danger/5'
              : 'border-warning/40 bg-warning/5',
        )}
      >
        <div className="flex items-center gap-3">
          <span
            className={cn(
              'h-3 w-3 rounded-full',
              status.isOpen ? 'animate-pulse bg-success' : status.isLocked ? 'bg-danger' : 'bg-warning',
            )}
          />
          <div>
            <p className="font-heading font-bold text-text-dark">
              {status.isOpen
                ? 'Customers can order right now'
                : status.isLocked
                  ? 'Ordering is locked — nobody can order'
                  : 'Ordering is closed right now'}
            </p>
            <p className="mt-0.5 font-body text-sm text-text-light">
              {status.isOpen && status.closesAt && `Closes at ${status.closesAt}.`}
              {!status.isOpen && status.nextOpensAt && `Opens ${status.nextOpensAt}.`}
              {status.reason === 'forced_open' && ' Forced open — ignoring the schedule.'}
              {status.reason === 'forced_closed' && ' Forced closed — ignoring the schedule.'}
              {status.reason === 'locked' && ' Locked — access codes are switched off too.'}
              {status.reason === 'no_hours_set' && ' No ordering hours are set yet.'}
            </p>
          </div>
        </div>
      </Card>

      {/* Banner */}
      <Card className="mb-6">
        <h2 className="mb-1 font-heading font-bold text-text-dark">Service Banner</h2>
        <p className="mb-4 font-body text-sm text-text-light">
          The big title customers see at the top of the menu and the live screen.
        </p>
        <div className="space-y-4">
          <Input
            label="Title"
            placeholder="LOTG Coffee"
            value={settings.service_title}
            onChange={(e) => setSettings({ ...settings, service_title: e.target.value })}
          />
          <Input
            label="Subtitle"
            placeholder="Sunday Service · Coffee in the lobby"
            value={settings.service_subtitle}
            onChange={(e) => setSettings({ ...settings, service_subtitle: e.target.value })}
          />
        </div>
      </Card>

      {/* Ordering availability */}
      <Card className="mb-6">
        <h2 className="mb-1 font-heading font-bold text-text-dark">Ordering Availability</h2>
        <p className="mb-4 font-body text-sm text-text-light">
          Use the override when the day doesn&apos;t go to plan — running late, or out of milk.
        </p>

        <div className="mb-5 grid gap-2 sm:grid-cols-2">
          {OVERRIDE_OPTIONS.map((opt) => {
            const selected = settings.ordering_override === opt.value;
            // The lock is the destructive one — it turns off the escape hatch everyone
            // else relies on, so it reads red rather than blending in with the others.
            const isLock = opt.value === 'locked';
            return (
              <button
                key={opt.value}
                onClick={() => setSettings({ ...settings, ordering_override: opt.value })}
                className={cn(
                  'cursor-pointer rounded-xl border-2 p-3 text-left transition-all',
                  selected
                    ? isLock
                      ? 'border-danger bg-danger/5'
                      : 'border-primary bg-primary/5'
                    : 'border-gray-200 bg-surface hover:border-gray-300',
                )}
              >
                <p
                  className={cn(
                    'font-accent text-sm font-bold',
                    selected ? (isLock ? 'text-danger' : 'text-primary') : 'text-text-dark',
                  )}
                >
                  {opt.label}
                </p>
                <p className="mt-0.5 font-body text-xs text-text-light">{opt.help}</p>
              </button>
            );
          })}
        </div>

        {settings.ordering_override === 'locked' && (
          <p className="mb-5 rounded-xl border border-danger/30 bg-danger/5 px-4 py-3 font-body text-sm text-danger">
            <strong className="font-accent font-bold">Ordering is locked.</strong> Nobody can place
            an order — not with an access code, not a group that already unlocked one. Anyone
            mid-order is stopped before they pay. The counter tablet at{' '}
            <strong>/tablet</strong> still works, so a barista can take an order face to face.
          </p>
        )}

        <TextArea
          label="Message shown when closed"
          rows={2}
          value={settings.closed_message}
          onChange={(e) => setSettings({ ...settings, closed_message: e.target.value })}
        />
      </Card>

      {/* Weekly hours */}
      <Card className="mb-6">
        <h2 className="mb-1 font-heading font-bold text-text-dark">Ordering Hours</h2>
        <p className="mb-4 font-body text-sm text-text-light">
          Customers can only place orders inside these windows.
        </p>

        <div className="space-y-2">
          {DAY_NAMES.map((dayName, day) => {
            const dayHours = hours.find((h) => h.day_of_week === day);
            if (!dayHours) return null;

            return (
              <div
                key={day}
                className={cn(
                  'flex flex-wrap items-center gap-3 rounded-xl border p-3 transition-colors',
                  dayHours.is_open ? 'border-primary/20 bg-primary/5' : 'border-gray-100 bg-surface',
                )}
              >
                <label className="flex w-32 shrink-0 cursor-pointer items-center gap-2">
                  <input
                    type="checkbox"
                    checked={dayHours.is_open}
                    onChange={(e) => updateDay(day, { is_open: e.target.checked })}
                    className="h-4 w-4 accent-primary"
                  />
                  <span
                    className={cn(
                      'font-accent text-sm font-semibold',
                      dayHours.is_open ? 'text-primary' : 'text-text-light',
                    )}
                  >
                    {dayName}
                  </span>
                </label>

                {dayHours.is_open ? (
                  <div className="flex flex-1 flex-wrap items-center gap-2">
                    <input
                      type="time"
                      value={toTimeInput(dayHours.open_time)}
                      onChange={(e) => updateDay(day, { open_time: e.target.value })}
                      className="rounded-lg border border-gray-200 bg-surface px-3 py-2 font-body text-sm text-text-dark focus:border-primary focus:outline-none"
                    />
                    <span className="font-body text-sm text-text-light">to</span>
                    <input
                      type="time"
                      value={toTimeInput(dayHours.close_time)}
                      onChange={(e) => updateDay(day, { close_time: e.target.value })}
                      className="rounded-lg border border-gray-200 bg-surface px-3 py-2 font-body text-sm text-text-dark focus:border-primary focus:outline-none"
                    />
                    {dayHours.close_time <= dayHours.open_time && (
                      <span className="font-accent text-xs text-danger">
                        Closing time must be after opening time
                      </span>
                    )}
                  </div>
                ) : (
                  <span className="font-body text-sm text-text-light">Closed</span>
                )}
              </div>
            );
          })}
        </div>
      </Card>

      {/* Donations */}
      <Card className="mb-6">
        <h2 className="mb-1 font-heading font-bold text-text-dark">Donations</h2>
        <p className="mb-4 font-body text-sm text-text-light">
          Turn this off for services where you&apos;d rather not ask.
        </p>

        <label className="mb-4 flex cursor-pointer items-center gap-3 rounded-xl border-2 border-gray-100 p-3 transition-colors hover:border-gray-200">
          <input
            type="checkbox"
            checked={settings.donations_enabled}
            onChange={(e) => setSettings({ ...settings, donations_enabled: e.target.checked })}
            className="h-5 w-5 accent-primary"
          />
          <div>
            <span className="font-accent text-sm font-semibold text-text-dark">
              Ask customers for a donation
            </span>
            <p className="font-body text-xs text-text-light">
              {settings.donations_enabled
                ? 'The donation box shows at checkout.'
                : 'Checkout hides the donation box entirely.'}
            </p>
          </div>
        </label>

        {settings.donations_enabled && (
          <div className="grid gap-4 sm:grid-cols-2">
            <Input
              label="What to call it"
              placeholder="Donation"
              value={settings.donation_label}
              onChange={(e) => setSettings({ ...settings, donation_label: e.target.value })}
            />
            <Input
              label="Quick amounts (comma-separated)"
              placeholder="1,2,5"
              value={settings.donation_presets}
              onChange={(e) => setSettings({ ...settings, donation_presets: e.target.value })}
            />
          </div>
        )}
      </Card>

      {/* Coupons */}
      <Card className="mb-6">
        <h2 className="mb-1 font-heading font-bold text-text-dark">Coupons</h2>
        <p className="mb-4 font-body text-sm text-text-light">
          Hide the coupon box when you&apos;re not running any codes — it only invites people to
          hunt for one they don&apos;t have.
        </p>

        <label className="flex cursor-pointer items-center gap-3 rounded-xl border-2 border-gray-100 p-3 transition-colors hover:border-gray-200">
          <input
            type="checkbox"
            checked={settings.coupons_enabled}
            onChange={(e) => setSettings({ ...settings, coupons_enabled: e.target.checked })}
            className="h-5 w-5 accent-primary"
          />
          <div>
            <span className="font-accent text-sm font-semibold text-text-dark">
              Let customers enter a coupon code
            </span>
            <p className="font-body text-xs text-text-light">
              {settings.coupons_enabled
                ? 'The code box shows at checkout and on the tablet.'
                : 'The code box is hidden while ordering is open. When you’re closed it still appears, so codes that open ordering keep working. To stop one code, disable it at Codes.'}
            </p>
          </div>
        </label>
      </Card>

      {/* Text when it's ready */}
      <Card className="mb-6">
        <h2 className="mb-1 font-heading font-bold text-text-dark">Text when it&apos;s ready</h2>
        <p className="mb-2 font-body text-sm text-text-light">
          The optional &ldquo;📱 Text me when it&apos;s ready&rdquo; box at checkout and on the
          tablet. Turn it off on mornings you don&apos;t want to offer texts — the barista calls
          names as usual.
        </p>
        <p className="mb-4 font-body text-sm text-text-light">
          Ticking this alone doesn&apos;t send anything. The box only appears once texting is
          also switched on for the website (the <code>SMS_ENABLED</code> setting in Netlify) and
          the phone carriers have approved the church&apos;s texting registration. Both steps are
          in <code>SMS-SETUP.md</code> in the project files.
        </p>

        <label className="flex cursor-pointer items-center gap-3 rounded-xl border-2 border-gray-100 p-3 transition-colors hover:border-gray-200">
          <input
            type="checkbox"
            checked={settings.sms_enabled}
            onChange={(e) => setSettings({ ...settings, sms_enabled: e.target.checked })}
            className="h-5 w-5 accent-primary"
          />
          <div>
            <span className="font-accent text-sm font-semibold text-text-dark">
              Offer &ldquo;Text me when it&apos;s ready&rdquo;
            </span>
            <p className="font-body text-xs text-text-light">
              {settings.sms_enabled
                ? 'The phone number box shows at checkout and on the tablet — as soon as texting is switched on for the website too.'
                : 'The phone number box is hidden at checkout and on the tablet. Anyone who already asked for a text still gets one when their order is marked Ready.'}
            </p>
          </div>
        </label>
      </Card>

      {/* Spam ordering */}
      <Card className="mb-6">
        <h2 className="mb-1 font-heading font-bold text-text-dark">Stopping spam orders</h2>
        <p className="mb-4 font-body text-sm text-text-light">
          Someone hammering the order button — a bored kid, a stuck finger, a joke — puts junk
          on the barista board mid-service. Past this many orders from the same phone (or the
          same name) inside the window, the next one is refused with a message asking them to
          wait. <strong>Counter orders on the tablet are never limited</strong>, so the barista
          can keep serving the queue in front of them.
        </p>

        <label className="mb-4 flex cursor-pointer items-center gap-3 rounded-xl border-2 border-gray-100 p-3 transition-colors hover:border-gray-200">
          <input
            type="checkbox"
            checked={settings.spam_limit_enabled}
            onChange={(e) => setSettings({ ...settings, spam_limit_enabled: e.target.checked })}
            className="h-5 w-5 accent-primary"
          />
          <div>
            <span className="font-accent text-sm font-semibold text-text-dark">
              Limit how fast one person can order
            </span>
            <p className="font-body text-xs text-text-light">
              {settings.spam_limit_enabled
                ? `More than ${settings.spam_max_orders} order${
                    settings.spam_max_orders === 1 ? '' : 's'
                  } in ${settings.spam_window_minutes} minutes is refused.`
                : 'Anyone can place as many orders as they like, as fast as they like.'}
            </p>
          </div>
        </label>

        {settings.spam_limit_enabled && (
          <div className="flex flex-wrap gap-4">
            <label className="font-body text-xs text-text-light">
              Orders allowed
              <input
                type="number"
                min={1}
                max={50}
                value={settings.spam_max_orders}
                onChange={(e) =>
                  setSettings({ ...settings, spam_max_orders: Number(e.target.value) })
                }
                className="mt-1 block w-28 rounded-xl border-2 border-gray-200 px-3 py-2 font-body text-sm text-text-dark focus:border-primary focus:outline-none"
              />
            </label>
            <label className="font-body text-xs text-text-light">
              Within (minutes)
              <input
                type="number"
                min={1}
                max={240}
                value={settings.spam_window_minutes}
                onChange={(e) =>
                  setSettings({ ...settings, spam_window_minutes: Number(e.target.value) })
                }
                className="mt-1 block w-28 rounded-xl border-2 border-gray-200 px-3 py-2 font-body text-sm text-text-dark focus:border-primary focus:outline-none"
              />
            </label>
          </div>
        )}

        {missingColumns.some((c) => c.startsWith('spam_')) ? (
          <p className="mt-4 rounded-xl bg-warning/10 px-4 py-3 font-body text-sm text-text">
            These limits weren&apos;t saved — the database doesn&apos;t have them yet. Run{' '}
            <strong className="font-accent">supabase-order-rate-limit.sql</strong> in the Supabase
            SQL editor, then save again. Everything else on this page saved fine.
          </p>
        ) : (
          <p className="mt-4 font-body text-xs text-text-light">
            Enforced inside the database, not in the browser, so clearing site data or opening a
            private tab doesn&apos;t get round it. Needs{' '}
            <strong className="font-accent">supabase-order-rate-limit.sql</strong> to have been
            run.
          </p>
        )}
      </Card>

      <div className="flex justify-end pb-6">
        <Button onClick={save} disabled={saving} size="lg">
          {saving ? 'Saving...' : 'Save Changes'}
        </Button>
      </div>
    </div>
  );
}
