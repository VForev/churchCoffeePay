/**
 * "Text me when my order is ready" — the parts both the browser and the server need.
 *
 * Nothing in here touches a secret or the database. The server half (who may be texted,
 * when, and the actual send) is src/lib/server/sms.ts and src/lib/telnyx.ts, both
 * `server-only`.
 *
 * How it fits together (build 2.1):
 *
 *   1. /checkout or /tablet: the customer types a number into the optional box. The page
 *      sends it along WITH THE ORDER as `sms_phone` (see order-contract.ts). The server
 *      creates the order and then, in the same request, calls `attachReadyText()`, which
 *      stores the number in `order_sms` — a table the public anon key cannot read or
 *      write (see supabase-sms-notifications.sql for why it isn't on `orders`).
 *
 *      There used to be a POST /api/sms/subscribe that took ANY order id and ANY number
 *      from the browser. Order ids are public (the lobby TV reads them), so anybody could
 *      point any order's text at any phone. It is gone on purpose — don't bring it back.
 *      The number now only ever reaches `order_sms` from the server that made the order.
 *
 *   2. /barista: when a card moves Making → Ready, `notifyOrderReady()` posts the order
 *      id to /api/sms/order-ready. The server checks the order really is Ready, claims
 *      the row so two barista screens can't both send, and sends one text via Telnyx.
 *   3. The number is wiped once the text has gone, and in any case after a day.
 *
 * Texting is OFF until three things are all true: the server switch (SMS_ENABLED=true
 * plus the Telnyx keys — `smsLive()`), the shop's own toggle (shop_settings.sms_enabled,
 * at /admin/settings), and US carrier registration actually being approved. See
 * SMS-SETUP.md.
 *
 * Every call here is best-effort. A text is a convenience; nothing about placing or
 * making an order may ever wait on it or fail because of it.
 */

/** Shown next to the checkbox and on /text-messages. Carriers require every part of it. */
export const SMS_PROGRAM_NAME = 'LOTG Coffee';
export const SMS_TERMS_PATH = '/text-messages';

/**
 * US / Canada numbers only, returned as E.164 (+1XXXXXXXXXX), or null if it isn't one.
 * Accepts the ways people actually type a number: (555) 123-4567, 555.123.4567,
 * +1 555 123 4567, 15551234567.
 */
export function normalizeUsPhone(input: string): string | null {
  const digits = (input ?? '').replace(/\D/g, '');
  const ten = digits.length === 11 && digits.startsWith('1') ? digits.slice(1) : digits;
  if (ten.length !== 10) return null;
  // North American numbering: area code and exchange can't start with 0 or 1.
  if (!/^[2-9]\d{2}[2-9]\d{6}$/.test(ten)) return null;
  // 555-01XX is reserved for fiction; nobody receives texts there.
  if (ten.slice(3, 6) === '555' && ten.slice(6, 8) === '01') return null;
  return `+1${ten}`;
}

/**
 * The error shown under the phone box, or '' when it's fine. Blank is fine — it just
 * means they don't want a text.
 */
export function phoneError(input: string): string {
  if (!input.trim()) return '';
  return normalizeUsPhone(input)
    ? ''
    : 'That doesn’t look like a US mobile number — fix it, or clear the box to skip the text.';
}

/** True when the box has something in it, i.e. they asked for a text. */
export function wantsReadyText(input: string): boolean {
  return input.trim().length > 0;
}

/**
 * The text itself. Plain ASCII on purpose: one emoji or curly apostrophe switches the
 * whole message to UCS-2, which halves the characters per segment and can double the
 * cost. Starts with the program name because carriers expect every message to say who
 * it's from.
 */
export function readyMessage(customerName: string): string {
  const name = customerName
    .normalize('NFKD')
    .replace(/[^\x20-\x7E]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 40);
  const greeting = name ? `Hi ${name}, your` : 'Your';
  return `${SMS_PROGRAM_NAME}: ${greeting} order is ready at the coffee bar! Reply STOP to opt out.`;
}

/**
 * A phone number fit for a log line or an on-screen error: every digit but the last two
 * becomes `*`. "+13128675309" → "+*********09".
 *
 * Server logs on Netlify are readable by anyone with access to the site's dashboard, and
 * the barista board shows the error text to whoever is standing at it. Neither needs the
 * number — the last two digits are enough to tell "was it the right phone?" apart.
 */
export function maskPhone(phone: string): string {
  // A digit is masked when at least two more digits follow it, wherever the separators are.
  return (phone ?? '').replace(/\d(?=(?:\D*\d){2})/g, '*');
}

/**
 * Masks every phone-looking run of digits inside free text — Telnyx's own error messages
 * quote the number back ("+13128675309 is not a valid mobile number"), and those messages
 * go to the server log, to `order_sms.last_error` and to the barista's screen.
 *
 * Anything with 7+ digits counts. Over-masking an error code costs nothing; leaking a
 * number breaks the promise on /text-messages.
 */
export function redactPhones(text: string): string {
  return (text ?? '').replace(/\+?\d[\d\s().-]{5,}\d/g, (run) =>
    run.replace(/\D/g, '').length >= 7 ? maskPhone(run) : run,
  );
}

/**
 * The per-number daily cap's key: an HMAC-SHA256 of the E.164 number, as 64 hex chars,
 * or null when the input isn't a US number at all.
 *
 * Why a hash and not the number: the cap has to remember a number for 24 hours AFTER the
 * text has gone, and the promise on /text-messages is that the number itself is deleted
 * once the text is sent. A keyed hash can answer "have we seen this phone today?" without
 * being the phone. The key matters: there are only ten billion US numbers, so a plain
 * SHA-256 could be reversed by trying them all; with a secret key (SESSION_SIGNING_KEY on
 * the server) it can't.
 *
 * The input is normalised first, so "(312) 867-5309" and "+1 312 867 5309" are the same
 * phone — otherwise a stranger could dodge the cap by typing the number differently.
 *
 * Uses Web Crypto (global in Node 18+ and in browsers), which keeps this file free of
 * Node imports so the browser bundle that also uses it doesn't break. Only the server
 * ever calls it.
 */
export async function smsPhoneHash(phone: string, key: string): Promise<string | null> {
  const e164 = normalizeUsPhone(phone);
  if (!e164) return null;
  const enc = new TextEncoder();
  const cryptoKey = await globalThis.crypto.subtle.importKey(
    'raw',
    enc.encode(key || 'lotg-coffee-sms'),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = await globalThis.crypto.subtle.sign('HMAC', cryptoKey, enc.encode(e164));
  return Array.from(new Uint8Array(sig), (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Is texting switched on at the SERVER (SMS_ENABLED=true and the Telnyx keys set)? False
 * on any failure. Pages must ALSO check `settings.sms_enabled` — this is only the half the
 * browser can't see for itself.
 */
export async function fetchSmsEnabled(): Promise<boolean> {
  try {
    const res = await fetch('/api/sms', { cache: 'no-store' });
    if (!res.ok) return false;
    const body = await res.json();
    return body?.enabled === true;
  } catch {
    return false;
  }
}

export interface ReadyTextResult {
  /** True only when a text actually went out on this call. */
  sent: boolean;
  /** Set when this order wanted a text and it failed — worth telling the barista. */
  error?: string;
}

/** Called by /barista when an order moves to Ready. Never throws. */
export async function notifyOrderReady(orderId: string): Promise<ReadyTextResult> {
  try {
    const res = await fetch('/api/sms/order-ready', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ orderId }),
    });
    const body = await res.json().catch(() => null);
    return { sent: body?.sent === true, error: body?.error || undefined };
  } catch {
    // Offline barista tablet: say nothing. The board itself will be showing Reconnecting.
    return { sent: false };
  }
}
