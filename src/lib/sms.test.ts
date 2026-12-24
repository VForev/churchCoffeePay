/**
 * Run with:  npm run test:sms
 *
 * The phone parser decides whether a customer gets their text, and the message decides
 * what it costs: anything outside plain ASCII flips the whole SMS to UCS-2 encoding.
 * The masking and hashing helpers are what keep a full number out of logs and what make
 * the per-number daily cap impossible to dodge by typing the number differently.
 */

import { maskPhone, normalizeUsPhone, phoneError, readyMessage, redactPhones, smsPhoneHash, wantsReadyText } from './sms';

let failures = 0;
function check(label: string, actual: unknown, expected: unknown) {
  if (actual !== expected) {
    failures++;
    console.error(`FAIL ${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

// Ways people really type a number
for (const input of ['(312) 867-5309', '312-867-5309', '312.867.5309', '3128675309', '+1 312 867 5309', '1 (312) 867-5309']) {
  check(`accepts ${input}`, normalizeUsPhone(input), '+13128675309');
}

// Not a US mobile number
for (const input of ['', '555-0199', '012 555 0199', '312 055 0199', '+44 20 7946 0958', '312555019', '31255501999', 'call me', '212-555-0123']) {
  check(`rejects ${JSON.stringify(input)}`, normalizeUsPhone(input), null);
}

check('blank phone is fine (no text wanted)', phoneError(''), '');
check('blank phone wants no text', wantsReadyText('  '), false);
check('typed phone wants a text', wantsReadyText('312'), true);
check('half a number is an error', phoneError('312 867') !== '', true);
check('good phone no error', phoneError('312 867 5309'), '');

// Message
const msg = readyMessage('Sarah K');
check('message names the customer', msg.includes('Hi Sarah K,'), true);
check('message says who it is from', msg.startsWith('LOTG Coffee:'), true);
check('message has opt-out', msg.includes('Reply STOP'), true);
check('message is one GSM segment', msg.length <= 160, true);

const fancy = readyMessage('José ☕ O’Brien');
check('fancy name stays ASCII', /^[\x20-\x7E]*$/.test(fancy), true);
check('accent kept as plain letter', fancy.includes('Jose'), true);

check('long name still one segment', readyMessage('A'.repeat(200)).length <= 160, true);
check('blank name', readyMessage('   ').startsWith('LOTG Coffee: Your order'), true);

// Masking — never more than the last two digits in a log line or on the barista's screen
check('mask E.164', maskPhone('+13128675309'), '+*********09');
check('mask typed number keeps separators', maskPhone('(312) 867-5309'), '(***) ***-**09');
check('mask blank', maskPhone(''), '');
check('mask two digits is nothing to hide', maskPhone('42'), '42');

const telnyxError = redactPhones('Telnyx: +13128675309 is not a valid mobile number');
check('redact hides the number', telnyxError.includes('3128675'), false);
check('redact keeps the last two digits', telnyxError.includes('09 is not'), true);
check('redact keeps the words', telnyxError.startsWith('Telnyx: +'), true);
check('redact leaves short codes alone', redactPhones('Telnyx: HTTP 422 (code 40310)'), 'Telnyx: HTTP 422 (code 40310)');
check('redact typed format', redactPhones('to (312) 867-5309 failed').includes('867'), false);

async function hashChecks() {
  const key = 'test-key';
  const a = await smsPhoneHash('(312) 867-5309', key);
  const b = await smsPhoneHash('+1 312 867 5309', key);
  const c = await smsPhoneHash('1-312-867-5309', key);
  check('hash is 64 hex chars', /^[0-9a-f]{64}$/.test(a ?? ''), true);
  check('same phone typed two ways hashes the same', a, b);
  check('same phone typed three ways hashes the same', a, c);
  check('different phone, different hash', (await smsPhoneHash('312 867 5308', key)) === a, false);
  check('different key, different hash', (await smsPhoneHash('312 867 5309', 'other-key')) === a, false);
  check('hash does not contain the number', (a ?? '').includes('3128675309'), false);
  check('not a phone, no hash', await smsPhoneHash('call me', key), null);
  check('blank key still hashes (fallback key)', /^[0-9a-f]{64}$/.test((await smsPhoneHash('312 867 5309', '')) ?? ''), true);
}

hashChecks().then(() => {
  if (failures) {
    console.error(`\n${failures} failure(s)`);
    process.exit(1);
  }
  console.log('sms: all checks passed');
});
