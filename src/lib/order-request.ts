/**
 * Reading a `PrepareOrderRequest` the way the server has to read anything a browser
 * sends: as untrusted input.
 *
 * The screens always send a well-formed request. This file exists for the requests no
 * screen sent: a quantity of 1e9, a name that is an object, 4,000 lines, a donation of
 * −$50. Each of those is refused here, before any database read, with a plain sentence
 * and nothing charged. Whatever passes comes out trimmed, typed and bounded, so the
 * rest of src/lib/server/orders.ts never has to wonder what a field holds.
 *
 * This is SHAPE only. Whether the drinks exist, the code works, or the shop is open is
 * decided later, against the database. Pure (no 'server-only') so it can be tested.
 */

import type { OrderErrorCode } from './order-contract';
import { MAX_INSTRUCTIONS_LENGTH, MAX_LINE_QUANTITY, MAX_ORDER_DRINKS } from './selection';
import { normalizeCode } from './code-rules';

/** Separate lines on one order. A big event order is a dozen, not hundreds. */
export const MAX_ORDER_LINES = 25;
/** Add-ins on one drink. The 30-syrup list still fits, with room to spare. */
export const MAX_MODIFIERS_PER_LINE = 40;
/** The write-in box: "what would you like?" in the customer's own words. */
export const MAX_WRITE_IN_LENGTH = 300;
/** A counter donation of more than $500 is a typo, not generosity. */
export const MAX_DONATION_CENTS = 50_000;
/** Anything a real order could come to, with plenty of room. */
const MAX_EXPECTED_TOTAL_CENTS = 10_000_000;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(v: unknown): v is string {
  return typeof v === 'string' && UUID_RE.test(v);
}

export interface ParsedOrderLine {
  menu_item_id: string;
  modifier_ids: string[];
  quantity: number;
  special_instructions: string | null;
}

export interface ParsedPrepareRequest {
  kind: 'cart' | 'write_in';
  source: 'mobile' | 'counter';
  /** Trimmed. Still has to pass validateFullName. */
  customer_name: string;
  lines: ParsedOrderLine[];
  write_in_text: string | null;
  /** Upper-cased and trimmed, or null. */
  coupon_code: string | null;
  unlock_code: string | null;
  donation_cents: number;
  giving_intent: boolean | null;
  device_id: string | null;
  time_zone: string | null;
  expected_total_cents: number;
  sms_phone: string | null;
}

export type ParsePrepareResult =
  | { ok: true; value: ParsedPrepareRequest }
  | { ok: false; code: OrderErrorCode; message: string; field?: 'name' | 'code' | 'phone' };

/**
 * What a malformed request is told. It isn't the customer's fault and there's nothing
 * they can fix, so the message says what helps: reload.
 */
const MALFORMED =
  'Something about this order didn’t come through right. Please refresh the page and try again — you have not been charged.';

function bad(detail: string): ParsePrepareResult {
  return { ok: false, code: 'server', message: `${MALFORMED} (${detail})` };
}

function optionalString(v: unknown, max: number): string | null | undefined {
  if (v === undefined || v === null) return null;
  if (typeof v !== 'string') return undefined; // the caller treats undefined as "malformed"
  const t = v.trim();
  if (t.length > max) return undefined;
  return t.length ? t : null;
}

export function parsePrepareRequest(body: unknown): ParsePrepareResult {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return bad('not an order');
  const b = body as Record<string, unknown>;

  const kind = b.kind;
  if (kind !== 'cart' && kind !== 'write_in') return bad('kind');
  const source = b.source;
  if (source !== 'mobile' && source !== 'counter') return bad('source');
  // There is no write-in box on the tablet. A counter write-in would be a free,
  // unpriced order that skips the spam limit, so it isn't accepted at all.
  if (kind === 'write_in' && source !== 'mobile') return bad('write-in from the counter');

  if (typeof b.customer_name !== 'string' || b.customer_name.length > 200) {
    return { ok: false, code: 'name', message: 'Please enter your name.', field: 'name' };
  }
  const customer_name = b.customer_name.trim().replace(/\s+/g, ' ');

  const lines: ParsedOrderLine[] = [];
  let write_in_text: string | null = null;

  if (kind === 'cart') {
    if (!Array.isArray(b.lines) || b.lines.length === 0) {
      return { ok: false, code: 'empty', message: 'There are no drinks in this order yet.' };
    }
    if (b.lines.length > MAX_ORDER_LINES) {
      return {
        ok: false,
        code: 'item',
        message: `That's more than ${MAX_ORDER_LINES} different drinks on one order. Please split it into two orders.`,
      };
    }
    let drinks = 0;
    for (const raw of b.lines) {
      if (!raw || typeof raw !== 'object') return bad('a drink');
      const l = raw as Record<string, unknown>;
      if (!isUuid(l.menu_item_id)) return bad('a drink id');
      const mods = l.modifier_ids ?? [];
      if (!Array.isArray(mods) || mods.length > MAX_MODIFIERS_PER_LINE || !mods.every(isUuid)) {
        return bad('add-ins');
      }
      const q = l.quantity;
      if (typeof q !== 'number' || !Number.isInteger(q) || q < 1) return bad('quantity');
      if (q > MAX_LINE_QUANTITY) {
        return {
          ok: false,
          code: 'item',
          message: `At most ${MAX_LINE_QUANTITY} of one drink per order — for more, please talk to the barista.`,
        };
      }
      drinks += q;
      const instr = optionalString(l.special_instructions, MAX_INSTRUCTIONS_LENGTH);
      if (instr === undefined) {
        return {
          ok: false,
          code: 'item',
          message: `Special instructions can be at most ${MAX_INSTRUCTIONS_LENGTH} characters.`,
        };
      }
      lines.push({
        menu_item_id: l.menu_item_id.toLowerCase(),
        modifier_ids: (mods as string[]).map((m) => m.toLowerCase()),
        quantity: q,
        special_instructions: instr,
      });
    }
    if (drinks > MAX_ORDER_DRINKS) {
      return {
        ok: false,
        code: 'item',
        message: `That's more than ${MAX_ORDER_DRINKS} drinks on one order. Please split it, or talk to the barista.`,
      };
    }
  } else {
    if (typeof b.write_in_text !== 'string') {
      return { ok: false, code: 'empty', message: 'Write what you’d like first.' };
    }
    const text = b.write_in_text.trim();
    if (!text) return { ok: false, code: 'empty', message: 'Write what you’d like first.' };
    if (text.length > MAX_WRITE_IN_LENGTH) {
      return { ok: false, code: 'item', message: `Please keep it under ${MAX_WRITE_IN_LENGTH} characters.` };
    }
    write_in_text = text;
  }

  const couponRaw = optionalString(b.coupon_code, 64);
  const unlockRaw = optionalString(b.unlock_code, 64);
  if (couponRaw === undefined || unlockRaw === undefined) {
    return { ok: false, code: 'code', message: 'That code isn’t valid.', field: 'code' };
  }

  let donation_cents = 0;
  if (b.donation_cents !== undefined && b.donation_cents !== null) {
    const d = b.donation_cents;
    if (typeof d !== 'number' || !Number.isInteger(d) || d < 0 || d > MAX_DONATION_CENTS) {
      return bad('donation');
    }
    donation_cents = d;
  }

  const giving_intent = typeof b.giving_intent === 'boolean' ? b.giving_intent : null;

  // A random id from localStorage (src/lib/device.ts). Anything that isn't that shape is
  // dropped rather than refused. It only ever narrows the spam limit's match, and the
  // name still matches without it.
  const device_id =
    typeof b.device_id === 'string' && /^[A-Za-z0-9_-]{1,100}$/.test(b.device_id) ? b.device_id : null;

  const time_zone = typeof b.time_zone === 'string' && b.time_zone.length <= 64 ? b.time_zone : null;

  const e = b.expected_total_cents;
  if (typeof e !== 'number' || !Number.isInteger(e) || e < 0 || e > MAX_EXPECTED_TOTAL_CENTS) {
    return bad('total');
  }

  // The number is normalised again by the texting code. Here it only has to be a short
  // string, and a junk one is dropped: a text is a convenience, never a reason to refuse.
  const smsRaw = typeof b.sms_phone === 'string' ? b.sms_phone.trim() : '';
  const sms_phone = smsRaw && smsRaw.length <= 40 ? smsRaw : null;

  return {
    ok: true,
    value: {
      kind,
      source,
      customer_name,
      lines,
      write_in_text,
      coupon_code: couponRaw ? normalizeCode(couponRaw) : null,
      unlock_code: unlockRaw ? normalizeCode(unlockRaw) : null,
      donation_cents,
      giving_intent,
      device_id,
      time_zone,
      expected_total_cents: e,
      sms_phone,
    },
  };
}
