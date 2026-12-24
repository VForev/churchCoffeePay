/**
 * POST /api/staff/lock — forgets the staff PIN on this browser ("Lock this tablet").
 * After this, counter orders from it are refused until the PIN is typed again.
 */

import { clearStaffCookie } from '@/lib/server/staff';
import { json } from '@/lib/server/http';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST() {
  const reply = json({ ok: true }, 200);
  clearStaffCookie(reply);
  return reply;
}
