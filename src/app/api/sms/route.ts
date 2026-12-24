import { NextResponse } from 'next/server';
import { smsLive } from '@/lib/server/sms';

export const runtime = 'nodejs';
// Read on every request: SMS_ENABLED is flipped in Netlify's env vars, and a cached
// "false" from build time would hide the box even after texting is switched on.
export const dynamic = 'force-dynamic';

/**
 * Whether the server would actually send a text (SMS_ENABLED=true plus the Telnyx keys).
 * Pages show the "Text me when it's ready" box only when this AND the shop's own toggle
 * (shop_settings.sms_enabled) are both on. Reveals nothing but the one boolean.
 */
export async function GET() {
  return NextResponse.json({ enabled: smsLive() });
}
