'use client';

/**
 * The staff PIN in front of /tablet.
 *
 * Why the counter needs one at all: /tablet is the screen that says `source: 'counter'`,
 * and a counter order is treated differently by the server — the spam limit doesn't
 * apply (the barista serves a whole queue from it), the donation box charges through
 * Stripe, and the opening hours are ignored. Before build 2.1 anybody who knew the URL
 * got all of that. Now the server only honours 'counter' from a device that has been
 * unlocked with the STAFF_PIN (an httpOnly cookie set by /api/staff/unlock — this file
 * never sees or stores the PIN after sending it), and answers `staff_required`
 * otherwise. See src/lib/server/staff.ts.
 *
 * This component is only the friendly half. The server is the lock; this is the sign on
 * the door that says why it's locked and how to open it, written for a volunteer who has
 * never seen it before and is standing in front of a queue.
 *
 * When no STAFF_PIN is set on the server, /api/staff/status says `required: false` and
 * nobody ever sees this.
 */

import { useRef, useState } from 'react';
import { cn } from '@/lib/utils';
import {
  STAFF_STATUS_PATH,
  STAFF_UNLOCK_PATH,
  type StaffStatusResponse,
} from '@/lib/order-contract';

/** Clears this device's staff cookie. Not in order-contract.ts because nothing is sent. */
export const STAFF_LOCK_PATH = '/api/staff/lock';

/**
 * Is a PIN needed, and does this device already have it? `null` when the server can't
 * be reached or doesn't have the route yet — the caller then shows the screen normally,
 * and if a PIN really is needed the server says `staff_required` at Pay time, which
 * brings this gate up then. Failing open here is safe precisely because the server is
 * the one enforcing it; failing closed would lock the counter out over a wifi blip.
 */
export async function fetchStaffStatus(): Promise<StaffStatusResponse | null> {
  try {
    const res = await fetch(STAFF_STATUS_PATH, { cache: 'no-store', credentials: 'same-origin' });
    if (!res.ok) return null;
    const body = (await res.json().catch(() => null)) as StaffStatusResponse | null;
    if (!body || typeof body.required !== 'boolean') return null;
    return { required: body.required, unlocked: body.unlocked === true };
  } catch {
    return null;
  }
}

/** Forgets the PIN on this device. Never throws — the caller shows the gate regardless. */
export async function lockThisDevice(): Promise<void> {
  try {
    await fetch(STAFF_LOCK_PATH, { method: 'POST', credentials: 'same-origin' });
  } catch {
    // Offline. The gate still goes up on screen; the cookie expires on its own.
  }
}

interface Props {
  /** Called once the server has accepted the PIN and set the cookie. */
  onUnlocked: () => void;
  /** An extra line above the box, e.g. why the gate came back mid-order. */
  note?: string;
}

export default function StaffPinGate({ onUnlocked, note }: Props) {
  const [pin, setPin] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  // Not money, so not useSubmitLock — but Enter and a tap together would still send the
  // PIN twice, and a server that counts wrong guesses shouldn't count one guess as two.
  const sending = useRef(false);

  async function submit() {
    if (sending.current) return;
    const typed = pin.trim();
    if (!typed) {
      setError('Type the PIN first.');
      return;
    }
    sending.current = true;
    setBusy(true);
    setError('');
    try {
      const res = await fetch(STAFF_UNLOCK_PATH, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ pin: typed }),
      });
      const body = (await res.json().catch(() => null)) as { ok?: boolean; error?: string } | null;
      if (body?.ok) {
        setPin('');
        onUnlocked();
        return;
      }
      setPin('');
      setError(body?.error || 'That PIN didn’t work. Try again, or ask the coffee lead.');
    } catch {
      setError('We couldn’t reach the server — check the wifi and try again.');
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="staff-pin-title"
      className="fixed inset-0 z-50 flex items-center justify-center bg-bg p-6"
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
        className="w-full max-w-sm rounded-2xl bg-surface p-8 text-center shadow-sm"
      >
        <div className="mb-4 text-5xl" aria-hidden>
          ☕
        </div>
        <h1 id="staff-pin-title" className="mb-2 font-heading text-2xl font-bold text-text-dark">
          Coffee team only
        </h1>
        <p className="mb-6 font-body text-base text-text-light">
          This screen takes payments, so it&apos;s for the coffee team. Enter the staff PIN — ask
          the coffee lead if you don&apos;t know it.
        </p>
        {note && <p className="mb-4 rounded-xl bg-muted px-4 py-3 font-body text-sm text-text">{note}</p>}

        <label htmlFor="staff-pin" className="sr-only">
          Staff PIN
        </label>
        <input
          id="staff-pin"
          // Password, so the customer standing at the counter doesn't watch it typed.
          type="password"
          inputMode="numeric"
          pattern="[0-9]*"
          autoComplete="off"
          autoCorrect="off"
          spellCheck={false}
          maxLength={32}
          autoFocus
          value={pin}
          onChange={(e) => {
            setPin(e.target.value);
            if (error) setError('');
          }}
          placeholder="PIN"
          className={cn(
            'w-full rounded-xl border-2 bg-bg px-4 py-4 text-center font-accent text-3xl tracking-[0.4em] text-text-dark placeholder:tracking-normal placeholder:text-text-light focus:outline-none',
            error ? 'border-danger' : 'border-gray-200 focus:border-primary',
          )}
        />
        {error && <p className="mt-3 font-body text-sm text-danger">{error}</p>}

        <button
          type="submit"
          disabled={busy}
          className={cn(
            'mt-6 w-full touch-manipulation rounded-2xl py-4 font-accent text-xl font-bold transition-all',
            busy
              ? 'cursor-not-allowed bg-gray-100 text-text-light'
              : 'cursor-pointer bg-primary text-white hover:bg-primary-light active:scale-95',
          )}
        >
          {busy ? 'Checking…' : 'Unlock'}
        </button>
      </form>
    </div>
  );
}
