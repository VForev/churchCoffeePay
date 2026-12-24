/**
 * Do the two Stripe keys belong together?
 *
 * The publishable key (NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY, in the page) and the secret
 * key (STRIPE_SECRET_KEY, on the server) must both be test keys or both be live keys.
 * Mixing them is easy to do in the Netlify UI, and it fails in the worst way: the server
 * creates a payment in one mode, the phone tries to confirm it in the other, and every
 * card is refused with an error that reads like a bad card. So the server checks the
 * pair before it starts a payment. On a mismatch it refuses with a plain message, and
 * nothing is charged.
 *
 * Pure, so it can be tested. It reads only the key prefixes, never the rest.
 */

export type StripeMode = 'test' | 'live';

/** 'test' / 'live' from a key's prefix (sk_, pk_ or rk_ restricted), or null if it isn't one. */
export function stripeKeyMode(key: string | null | undefined): StripeMode | null {
  const m = /^(sk|pk|rk)_(test|live)_/.exec((key ?? '').trim());
  return m ? (m[2] as StripeMode) : null;
}

export type StripeKeyCheck =
  | { ok: true; mode: StripeMode }
  | { ok: false; message: string };

/**
 * Whether card payments can work with these keys. Every message is written for whoever
 * has the Netlify login. Nothing secret goes in it: it names the variables, not their
 * values.
 */
export function checkStripeKeys(
  secretKey: string | null | undefined,
  publishableKey: string | null | undefined,
): StripeKeyCheck {
  const secret = (secretKey ?? '').trim();
  const publishable = (publishableKey ?? '').trim();
  if (!secret) {
    return { ok: false, message: 'Card payments aren’t set up yet: STRIPE_SECRET_KEY is missing on the server.' };
  }
  if (/^pk_/.test(secret)) {
    return {
      ok: false,
      message: 'Card payments are set up wrong: STRIPE_SECRET_KEY holds a publishable key (pk_…). It needs the secret key (sk_… or rk_…).',
    };
  }
  const secretMode = stripeKeyMode(secret);
  if (!secretMode) {
    return { ok: false, message: 'Card payments are set up wrong: STRIPE_SECRET_KEY doesn’t look like a Stripe secret key.' };
  }
  if (!publishable) {
    return {
      ok: false,
      message: 'Card payments aren’t set up yet: NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY is missing. (After setting it, the site has to be rebuilt.)',
    };
  }
  const publishableMode = stripeKeyMode(publishable);
  if (!publishableMode || !/^pk_/.test(publishable)) {
    return {
      ok: false,
      message: 'Card payments are set up wrong: NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY doesn’t look like a Stripe publishable key (pk_…).',
    };
  }
  if (publishableMode !== secretMode) {
    return {
      ok: false,
      message:
        `Card payments are switched off because the two Stripe keys don't match: the secret key is a ${secretMode} key ` +
        `and the publishable key is a ${publishableMode} key. Both must be test keys or both live keys. ` +
        `Fix them in Netlify, then rebuild the site.`,
    };
  }
  return { ok: true, mode: secretMode };
}
