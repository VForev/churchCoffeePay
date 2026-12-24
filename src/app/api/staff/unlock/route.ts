/**
 * POST /api/staff/unlock — body `{ pin }`. A correct PIN sets the httpOnly staff cookie
 * for 30 days and answers `{ ok: true }`. A wrong one waits a moment and answers
 * `{ ok: false, error }`. See src/lib/server/staff.ts for the rules and the limits.
 */

import type { NextRequest } from 'next/server';
import { setStaffCookie, unlockWithPin } from '@/lib/server/staff';
import { clientIp, json, logServerError, readJsonBody } from '@/lib/server/http';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(req: NextRequest) {
  let pin: unknown;
  try {
    pin = ((await readJsonBody(req, 1024)) as { pin?: unknown } | null)?.pin;
  } catch {
    return json({ ok: false, error: 'That PIN isn’t right.' }, 400);
  }
  try {
    const res = await unlockWithPin(pin, clientIp(req.headers));
    if (!res.ok) return json({ ok: false, error: res.error }, res.status);
    const reply = json({ ok: true }, 200);
    if (res.token) setStaffCookie(reply, res.token);
    return reply;
  } catch (err) {
    logServerError('api.staff.unlock', err);
    return json({ ok: false, error: 'Something went wrong. Please try again.' }, 500);
  }
}
