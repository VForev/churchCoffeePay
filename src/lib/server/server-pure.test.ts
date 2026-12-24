/**
 * Run with:  npx tsx src/lib/server/server-pure.test.ts
 *
 * The pure rules the order server stands on. Each one guards money or access:
 *
 *   - the staff cookie (who may place a counter order, which skips the hours and the
 *     spam limit),
 *   - opening hours read in the shop's time zone (a UTC server would otherwise call the
 *     shop closed all Sunday morning),
 *   - reading a request as untrusted input (quantities, donations, totals),
 *   - code rules (expired / used up / unlock-only),
 *   - the Stripe key pair (a test/live mismatch fails every card).
 *
 * Imports only pure modules. Nothing here imports 'server-only', which would throw
 * outside Next.
 */

import { signStaffToken, verifyStaffToken, safeEqual } from '../staff-token';
import { clockAt, getShopStatus, isValidTimeZone, resolveShopTimeZone, DEFAULT_SETTINGS } from '../shop-status';
import { parsePrepareRequest, MAX_DONATION_CENTS } from '../order-request';
import { codeProblemAt, isUnlockOnlyCoupon, normalizeCode, unlockCoversCategory, unlockFromCouponRow } from '../code-rules';
import { checkStripeKeys, stripeKeyMode } from '../stripe-keys';
import { MAX_LINE_QUANTITY } from '../selection';
import type { Coupon, OrderingHours } from '@/types';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

let failures = 0;
function eq(name: string, actual: unknown, expected: unknown) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a === e) console.log(`  ok  ${name}`);
  else {
    failures++;
    console.log(`  FAIL ${name}\n       expected ${e}\n       got      ${a}`);
  }
}

// ── Staff token ─────────────────────────────────────────────────────────────────────
console.log('staff token');
const KEY = 'test-signing-key';
const T0 = 1_800_000_000_000;
const token = signStaffToken(KEY, T0, 60);
eq('a fresh token verifies', verifyStaffToken(KEY, token, T0 + 1000), true);
eq('it expires', verifyStaffToken(KEY, token, T0 + 61_000), false);
eq('a different key refuses it', verifyStaffToken('other-key', token, T0 + 1000), false);
const [exp, sig] = token.split('.');
eq('a pushed-out expiry breaks the signature', verifyStaffToken(KEY, `${Number(exp) + 10_000_000}.${sig}`, T0), false);
const flipped = sig.slice(0, -1) + (sig.endsWith('0') ? '1' : '0');
eq('a tampered signature is refused', verifyStaffToken(KEY, `${exp}.${flipped}`, T0), false);
eq('garbage is refused', verifyStaffToken(KEY, 'not-a-token', T0), false);
eq('empty is refused', verifyStaffToken(KEY, '', T0), false);
eq('no key refuses everything', verifyStaffToken('', token, T0), false);
eq('safeEqual same', safeEqual('1234', '1234'), true);
eq('safeEqual different length', safeEqual('1234', '12345'), false);

// ── Shop status in a time zone ──────────────────────────────────────────────────────
console.log('shop status');
// 2026-12-20 is a Sunday. 15:30 UTC is 9:30 in Chicago (CST, UTC−6) the same day.
const instant = new Date('2026-12-20T15:30:00Z');
eq('Chicago clock', clockAt(instant, 'America/Chicago'), { day: 0, minutes: 9 * 60 + 30 });
eq('UTC clock', clockAt(instant, 'UTC'), { day: 0, minutes: 15 * 60 + 30 });
// 03:00 UTC Monday is still Sunday 21:00 in Chicago.
eq('day boundary', clockAt(new Date('2026-12-21T03:00:00Z'), 'America/Chicago'), { day: 0, minutes: 21 * 60 });
eq('midnight is 0, not 24:00', clockAt(new Date('2026-12-21T06:00:00Z'), 'America/Chicago'), { day: 1, minutes: 0 });
const sundayHours: OrderingHours[] = [{ day_of_week: 0, is_open: true, open_time: '09:00:00', close_time: '11:30:00' }];
const settings = { ...DEFAULT_SETTINGS, ordering_override: 'auto' as const };
eq('open at 9:30 in Chicago', getShopStatus(settings, sundayHours, instant, 'America/Chicago').isOpen, true);
eq('closed at 15:30 UTC', getShopStatus(settings, sundayHours, instant, 'UTC').isOpen, false);
eq('a lock ignores the zone', getShopStatus({ ...settings, ordering_override: 'locked' }, sundayHours, instant, 'America/Chicago').isLocked, true);
eq('valid zone', isValidTimeZone('America/Chicago'), true);
eq('invalid zone', isValidTimeZone('Mars/Olympus'), false);
eq('env zone wins', resolveShopTimeZone('America/Denver', 'Asia/Tokyo'), 'America/Denver');
eq('request zone next', resolveShopTimeZone(undefined, 'America/Chicago'), 'America/Chicago');
eq('bad env falls to request', resolveShopTimeZone('nope', 'America/Chicago'), 'America/Chicago');
eq('fallback New York', resolveShopTimeZone(null, 'garbage'), 'America/New_York');

// ── Request parsing ─────────────────────────────────────────────────────────────────
console.log('request parsing');
const ID = '11111111-1111-4111-8111-111111111111';
const MOD = '22222222-2222-4222-8222-222222222222';
const base = {
  kind: 'cart',
  source: 'mobile',
  customer_name: '  Sarah   K ',
  lines: [{ menu_item_id: ID, modifier_ids: [MOD], quantity: 2, special_instructions: ' extra hot ' }],
  coupon_code: ' pastor ',
  expected_total_cents: 950,
};
const ok = parsePrepareRequest(base);
eq('a good request parses', ok.ok, true);
if (ok.ok) {
  eq('name trimmed and collapsed', ok.value.customer_name, 'Sarah K');
  eq('code upper-cased', ok.value.coupon_code, 'PASTOR');
  eq('instructions trimmed', ok.value.lines[0].special_instructions, 'extra hot');
  eq('no donation by default', ok.value.donation_cents, 0);
}
const code = (body: unknown) => {
  const r = parsePrepareRequest(body);
  return r.ok ? 'ok' : r.code;
};
eq('not an object', code('hello'), 'server');
eq('bad kind', code({ ...base, kind: 'gift' }), 'server');
eq('counter write-in refused', code({ ...base, kind: 'write_in', source: 'counter', write_in_text: 'tea' }), 'server');
eq('no lines', code({ ...base, lines: [] }), 'empty');
eq('quantity over max', code({ ...base, lines: [{ ...base.lines[0], quantity: MAX_LINE_QUANTITY + 1 }] }), 'item');
eq('fractional quantity', code({ ...base, lines: [{ ...base.lines[0], quantity: 1.5 }] }), 'server');
eq('zero quantity', code({ ...base, lines: [{ ...base.lines[0], quantity: 0 }] }), 'server');
eq('non-uuid drink', code({ ...base, lines: [{ ...base.lines[0], menu_item_id: "1' or 1=1" }] }), 'server');
eq('non-uuid add-in', code({ ...base, lines: [{ ...base.lines[0], modifier_ids: ['x'] }] }), 'server');
eq('too many drinks overall', code({ ...base, lines: Array(3).fill({ ...base.lines[0], quantity: 20 }) }), 'item');
eq('too many lines', code({ ...base, lines: Array(26).fill(base.lines[0]) }), 'item');
eq('negative donation', code({ ...base, donation_cents: -100 }), 'server');
eq('huge donation', code({ ...base, donation_cents: MAX_DONATION_CENTS + 1 }), 'server');
eq('missing total', code({ ...base, expected_total_cents: undefined }), 'server');
eq('float total', code({ ...base, expected_total_cents: 9.5 }), 'server');
eq('object name', code({ ...base, customer_name: { a: 1 } }), 'name');
eq('empty write-in', code({ ...base, kind: 'write_in', write_in_text: '   ' }), 'empty');
eq('long write-in', code({ ...base, kind: 'write_in', write_in_text: 'x'.repeat(301) }), 'item');
const odd = parsePrepareRequest({ ...base, device_id: 'abc"),(x', sms_phone: 'x'.repeat(50) });
eq('odd device id dropped, not refused', odd.ok && odd.value.device_id, null);
eq('junk phone dropped, not refused', odd.ok && odd.value.sms_phone, null);

// ── Code rules ──────────────────────────────────────────────────────────────────────
console.log('code rules');
const now = new Date('2026-12-20T15:00:00Z');
const coupon = (over: Partial<Coupon>): Coupon => ({
  id: 'c1', code: 'PASTOR', discount_type: 'percentage', discount_value: 0, max_uses: null, times_used: 0,
  is_active: true, expires_at: null, created_at: '', ...over,
});
eq('normalize', normalizeCode('  pastor '), 'PASTOR');
eq('normalize non-string', normalizeCode(42), '');
eq('fine', codeProblemAt(coupon({}), now), null);
eq('expired', codeProblemAt(coupon({ expires_at: '2026-12-19T00:00:00Z' }), now), 'That code has expired.');
eq('used up', codeProblemAt(coupon({ max_uses: 5, times_used: 5 }), now), 'That code has been used up.');
eq('max_uses 0 means unlimited', codeProblemAt(coupon({ max_uses: 0, times_used: 99 }), now), null);
eq('0% is unlock-only', isUnlockOnlyCoupon(coupon({})), true);
eq('priority is not unlock-only', isUnlockOnlyCoupon(coupon({ is_priority: true })), false);
eq('free order is not unlock-only', isUnlockOnlyCoupon(coupon({ discount_type: 'free_item' })), false);
eq('discount is not unlock-only', isUnlockOnlyCoupon(coupon({ discount_value: 10 })), false);
eq('no unlock unless it opens ordering', unlockFromCouponRow(coupon({}), null), null);
const tea = unlockFromCouponRow(coupon({ unlocks_ordering: true, allowed_category_id: 'tea', is_priority: true }), 'Tea');
eq('unlock carries the category name', tea?.allowedCategoryName, 'Tea');
eq('unlock carries priority', tea?.isPriority, true);
eq('category allowed', unlockCoversCategory(tea, 'tea'), true);
eq('category refused', unlockCoversCategory(tea, 'coffee'), false);
eq('whole-menu unlock', unlockCoversCategory({ allowedCategoryId: null }, 'coffee'), true);
eq('no unlock covers nothing', unlockCoversCategory(null, 'coffee'), false);

// ── Stripe keys ─────────────────────────────────────────────────────────────────────
console.log('stripe keys');
eq('sk test', stripeKeyMode('sk_test_abc'), 'test');
eq('rk live', stripeKeyMode('rk_live_abc'), 'live');
eq('not a key', stripeKeyMode('whsec_abc'), null);
eq('matching pair', checkStripeKeys('sk_test_a', 'pk_test_b'), { ok: true, mode: 'test' });
eq('restricted live pair', checkStripeKeys('rk_live_a', 'pk_live_b'), { ok: true, mode: 'live' });
eq('mismatch refused', checkStripeKeys('sk_live_a', 'pk_test_b').ok, false);
eq('missing secret refused', checkStripeKeys('', 'pk_test_b').ok, false);
eq('publishable in the secret slot refused', checkStripeKeys('pk_test_a', 'pk_test_b').ok, false);
eq('secret in the publishable slot refused', checkStripeKeys('sk_test_a', 'sk_test_b').ok, false);
const mismatch = checkStripeKeys('sk_live_SECRETVALUE', 'pk_test_b');
eq('the message never contains the key', !mismatch.ok && mismatch.message.includes('SECRETVALUE'), false);

// ── The write-in item id ────────────────────────────────────────────────────────────
// orders.ts keeps its own copy of CUSTOM_ORDER_ITEM_ID because access-code.ts is a
// 'use client' file, and orders.ts can't be imported here ('server-only'). So the two
// files are read as text. If they ever differ, the server can't find the write-in item
// and every write-in order is refused.
console.log('write-in id');
const idIn = (file: string) =>
  readFileSync(join(__dirname, file), 'utf8').match(/export const CUSTOM_ORDER_ITEM_ID = '([^']+)'/)?.[1] ?? null;
const browserId = idIn('../access-code.ts');
eq('access-code.ts has the id', typeof browserId, 'string');
eq('orders.ts matches access-code.ts', idIn('orders.ts'), browserId);

if (failures > 0) {
  console.log(`\n${failures} failed`);
  process.exit(1);
}
console.log('\nall server tests passed');
