/**
 * GET /api/staff/status → { required, unlocked }. See src/lib/server/staff.ts.
 *
 * `unlocked` is true whenever counter orders would be accepted from this browser. When
 * no STAFF_PIN is set that's always true, so a tablet never shows a PIN screen that has
 * nothing to unlock.
 */

import type { NextRequest } from 'next/server';
import type { StaffStatusResponse } from '@/lib/order-contract';
import { staffAccess, staffPinRequired } from '@/lib/server/staff';
import { json } from '@/lib/server/http';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  const access = staffAccess(req);
  const reply: StaffStatusResponse = {
    required: staffPinRequired(),
    unlocked: access === 'open' || access === 'unlocked',
  };
  return json(reply, 200);
}
