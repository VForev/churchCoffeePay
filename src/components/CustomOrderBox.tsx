'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { useSubmitLock, type SubmitOutcome } from '@/lib/submit-lock';
import { getDeviceId } from '@/lib/device';
import { rememberMyOrder } from '@/lib/my-order';
import { browserTimeZone, prepareOrder } from '@/lib/order-api';
import Card from '@/components/ui/Card';
import Button from '@/components/ui/Button';
import Input, { TextArea } from '@/components/ui/Input';
import { validateFullName, MAX_NAME_LENGTH } from '@/lib/profanity';
import { clearActiveUnlock, type AccessUnlock } from '@/lib/access-code';
import { fetchShopConfig, getShopStatus } from '@/lib/shop';

/**
 * Free-text "write your own order" box, shown only when an access code allows it
 * (e.g. a brothers' meeting). The typed request rides along as the hidden Custom Order
 * item's special instructions, so it lands on the barista board and printed label like
 * any other order. It's a free order — no payment, no cart.
 *
 * The server makes it (`prepareOrder({ kind: 'write_in' })`): it re-checks the code is
 * still active and still opens the write-in box, applies the spam limit, and writes the
 * order with its one drink row, item count and code use in a single transaction. This
 * box used to do all of that itself with the public key — including deleting the order
 * again if the drink row failed — and none of it is possible from a browser any more.
 */
export default function CustomOrderBox({
  unlock,
  queueWait,
}: {
  unlock: AccessUnlock;
  queueWait: number | null;
}) {
  const router = useRouter();
  const [name, setName] = useState('');
  const [request, setRequest] = useState('');
  const [nameError, setNameError] = useState('');
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  /**
   * Same guard as /checkout, for the same reason: `submitting` is state and only greys
   * the button on the next render, while submit() awaits the shop config and the access
   * code first. Write-ins take no card, which makes them the easiest thing on the site
   * to send twice by tapping twice.
   */
  const sendLock = useSubmitLock();

  const note = unlock.customOrderNote?.trim() || "We'll do our best — if we can't make it, we won't. Sorry!";

  async function submit(e: React.FormEvent) {
    e.preventDefault();

    const nameCheck = validateFullName(name);
    if (!nameCheck.ok) {
      setNameError(nameCheck.error ?? 'Please enter a valid name');
      return;
    }
    setNameError('');

    if (!request.trim()) {
      setError('Write what you’d like first.');
      return;
    }

    await sendLock.run(sendOrder);
  }

  /**
   * Everything past the first await. It is a separate function so the lock wraps it
   * whole — this used to be four hand-written `sending.current = false` lines, one per
   * bail-out, and the fifth bail-out somebody adds later is a button that never comes
   * back. Returning 'try-again' is now the only way out that re-arms it.
   */
  async function sendOrder(): Promise<SubmitOutcome> {
    setSubmitting(true);
    setError('');

    // Fast feedback only — the server checks the lock again, and it is the one that
    // counts. A lock stops write-ins too, and this page may have been sitting open since
    // before it went on, so ask the database rather than the state we loaded with.
    const config = await fetchShopConfig();
    if (getShopStatus(config.settings, config.hours).isLocked) {
      return stop('Ordering has been closed — your order was not sent.', { forgetCode: true });
    }

    const result = await prepareOrder({
      kind: 'write_in',
      source: 'mobile',
      customer_name: name.trim(),
      write_in_text: request.trim(),
      unlock_code: unlock.code,
      device_id: getDeviceId(),
      time_zone: browserTimeZone(),
      // A write-in is free by definition. If the server ever disagreed it would say
      // price_changed rather than charge, and this box has no card form anyway.
      expected_total_cents: 0,
    });

    if (result.status === 'placed') {
      // Same as a paid order: the live board pins this to the top of their own screen.
      rememberMyOrder(result.order_id);
      const waitParam = queueWait !== null ? `&wait=${queueWait + 1}` : '';
      router.push(`/checkout/confirmation?name=${encodeURIComponent(name.trim())}${waitParam}`);
      // Held: the order is sent and the browser is navigating. The button must not come
      // back underneath a route transition.
      return 'finished';
    }

    if (result.status === 'error') {
      if (result.field === 'name' || result.code === 'name') {
        setNameError(result.message);
        return stop(result.message);
      }
      // The code stopped working (switched off, used up) or the shop locked: forget the
      // unlock so the rest of the menu stops offering what it can no longer do.
      const codeGone = result.code === 'code' || result.code === 'closed' || result.code === 'locked';
      return stop(result.message, { forgetCode: codeGone });
    }

    // 'payment_required' / 'price_changed' would mean the server wants money for a
    // write-in. Nothing has been charged — there is no card on this box — so say so.
    return stop(
      result.status === 'price_changed'
        ? result.message
        : 'This order can’t be sent from here — please ask at the counter. You have not been charged.',
    );
  }

  /**
   * Every way out of sendOrder() that isn't success. Nothing was sent and nothing was
   * charged, so the button comes back — 'try-again' is the only outcome that re-arms
   * the lock, and having it in one place is what stops a future bail-out forgetting to.
   */
  function stop(message: string, opts: { forgetCode?: boolean } = {}): SubmitOutcome {
    if (opts.forgetCode) clearActiveUnlock();
    setSubmitting(false);
    setError(message);
    return 'try-again';
  }

  return (
    <Card className="border-2 border-warm/30 bg-warm/5">
      <h3 className="font-heading text-lg font-bold text-text-dark">Write your own order</h3>
      <p className="mt-1 font-body text-sm text-warm">{note}</p>

      <form onSubmit={submit} className="mt-4 space-y-4">
        <Input
          label="First & Last Name"
          placeholder="e.g. Sarah K"
          value={name}
          maxLength={MAX_NAME_LENGTH}
          error={nameError}
          onChange={(e) => {
            setName(e.target.value);
            if (nameError) setNameError('');
          }}
          required
        />
        <TextArea
          label="What would you like?"
          rows={3}
          placeholder="e.g. A decaf oat milk latte, extra hot"
          value={request}
          onChange={(e) => {
            setRequest(e.target.value);
            if (error) setError('');
          }}
        />
        {error && <p className="text-sm text-danger">{error}</p>}
        <Button type="submit" fullWidth size="lg" disabled={submitting || !request.trim()}>
          {submitting ? 'Sending…' : 'Send my order'}
        </Button>
      </form>
    </Card>
  );
}
