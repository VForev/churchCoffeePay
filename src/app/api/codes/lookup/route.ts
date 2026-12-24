/**
 * POST /api/codes/lookup — the "Have a code?" box. Body `{ code }` → CodeLookupResponse.
 *
 * Answers about ONE code, the one typed in. It never lists codes, and its "no" is the
 * same few words whether the code is misspelt or doesn't exist at all. Since
 * supabase-secure-payments.sql a browser can't read `coupons`, so this is the only way in.
 *
 * Per-IP limit: 30 lookups a minute. It's in memory, so it's best-effort (see
 * src/lib/server/limiter.ts). It slows down someone trying codes one after another,
 * and nobody typing their own code ever comes near it.
 *
 * This only reports what a code does. Nothing here grants anything. prepareOrder()
 * looks the code up again, fresh, right before an order is placed.
 */

import type { NextRequest } from 'next/server';
import type { CodeLookupResponse } from '@/lib/order-contract';
import { resolveCode } from '@/lib/server/codes';
import { getDb, ServerNotConfiguredError } from '@/lib/server/db';
import { clientIp, json, logServerError, readJsonBody } from '@/lib/server/http';
import { createLimiter } from '@/lib/server/limiter';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const lookups = createLimiter(30, 60_000);

export async function POST(req: NextRequest) {
  if (!lookups.hit(clientIp(req.headers))) {
    const reply: CodeLookupResponse = { ok: false, error: 'Too many tries. Wait a minute, then try your code again.' };
    return json(reply, 429);
  }

  let raw: unknown;
  try {
    raw = ((await readJsonBody(req, 4 * 1024)) as { code?: unknown } | null)?.code;
  } catch {
    const reply: CodeLookupResponse = { ok: false, error: 'That code isn’t valid.' };
    return json(reply, 400);
  }

  try {
    const res = await resolveCode(getDb(), raw);
    if (!res.ok) {
      const reply: CodeLookupResponse = { ok: false, error: res.error };
      return json(reply, res.reason === 'unavailable' ? 503 : 200);
    }
    const reply: CodeLookupResponse = { ok: true, coupon: res.coupon, unlock: res.unlock };
    return json(reply, 200);
  } catch (err) {
    if (!(err instanceof ServerNotConfiguredError)) logServerError('api.codes', err);
    const reply: CodeLookupResponse = {
      ok: false,
      error: 'We couldn’t check that code just now. Please try again in a moment.',
    };
    return json(reply, 503);
  }
}
