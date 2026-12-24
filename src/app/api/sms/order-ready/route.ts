import { NextRequest, NextResponse } from 'next/server';
import { sendReadyText, smsLive } from '@/lib/server/sms';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Send the "your order is ready" text for one order. Called by /barista on Making → Ready,
 * fire-and-forget. All the rules (order must really be Ready, one text per order, at most
 * three tries, numbers wiped) live in sendReadyText() in src/lib/server/sms.ts.
 *
 * There is no login here — the barista board doesn't have one — which is fine because this
 * route can only ever text the number a customer gave for THEIR OWN order, and only once.
 * The number gets into `order_sms` only from the server that created the order; nothing
 * the caller sends here can choose who is texted or what it says.
 *
 * Always answers 200 with {sent, error?} for a well-formed request, so the board can tell
 * "nobody asked for a text" (sent:false, no error — say nothing) from "the text failed"
 * (error — tell the barista to call the name).
 */

// ---------------------------------------------------------------------------------------
// A small per-IP limit. Honest about what it is: it lives in one serverless instance's
// memory, so Netlify starting a second instance starts a second count, and a cold start
// forgets it. It isn't the protection — sendReadyText() can't be made to send more than
// one text per order whatever the rate — it just stops a script hammering this route into
// a pile of database reads. Generous, because a whole bar of barista screens on church
// wifi shares one IP: 60 a minute is an order going Ready every second.
// ---------------------------------------------------------------------------------------
const WINDOW_MS = 60_000;
const MAX_PER_WINDOW = 60;
const hits = new Map<string, { count: number; resetAt: number }>();

function clientIp(req: NextRequest): string {
  return (
    req.headers.get('x-nf-client-connection-ip') ??
    req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ??
    req.headers.get('x-real-ip') ??
    'unknown'
  );
}

function overLimit(ip: string): boolean {
  const now = Date.now();
  // Keep the map from growing without bound on a long-lived instance.
  if (hits.size > 5000) {
    for (const [key, entry] of hits) if (entry.resetAt <= now) hits.delete(key);
  }
  const entry = hits.get(ip);
  if (!entry || entry.resetAt <= now) {
    hits.set(ip, { count: 1, resetAt: now + WINDOW_MS });
    return false;
  }
  entry.count++;
  return entry.count > MAX_PER_WINDOW;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function POST(req: NextRequest) {
  // Switched off: answer before reading anything. This is every request until the carrier
  // registration is approved and SMS_ENABLED=true is set.
  if (!smsLive()) return NextResponse.json({ sent: false });

  if (overLimit(clientIp(req))) {
    return NextResponse.json({ sent: false, error: 'Too many requests — try again in a minute' }, { status: 429 });
  }

  const body = await req.json().catch(() => null);
  const orderId = typeof body?.orderId === 'string' ? body.orderId : '';
  if (!UUID.test(orderId)) {
    return NextResponse.json({ sent: false, error: 'Invalid order' }, { status: 400 });
  }

  return NextResponse.json(await sendReadyText(orderId));
}
