import 'server-only';

/**
 * Small helpers every route in src/app/api/ needs, written once.
 */

import { createHash } from 'node:crypto';
import { NextResponse } from 'next/server';

/**
 * The caller's IP, for the best-effort per-IP limits only. Netlify puts the real client
 * address in x-nf-client-connection-ip. Elsewhere, the first x-forwarded-for hop is the
 * client. Neither header is proof of anything, and nothing here treats it as proof.
 */
export function clientIp(headers: Headers): string {
  const nf = headers.get('x-nf-client-connection-ip')?.trim();
  if (nf) return nf;
  const xff = headers.get('x-forwarded-for')?.split(',')[0]?.trim();
  if (xff) return xff;
  return 'unknown';
}

/**
 * A stable, non-reversible key for an IP. It's used for the card-testing count in
 * `pending_checkouts.client_key`, so the table never holds anyone's raw address.
 */
export function hashedClientKey(ip: string): string {
  const salt = process.env.SESSION_SIGNING_KEY || 'lotg-coffee-client-key';
  return createHash('sha256').update(`${ip}|${salt}`).digest('hex');
}

/** No request to these routes is anywhere near this big. A real order is ~2 KB. */
export const MAX_BODY_BYTES = 32 * 1024;

export class BodyTooLargeError extends Error {}
export class BadJsonError extends Error {}

/** Reads a JSON body with a size cap. Throws BodyTooLargeError / BadJsonError. */
export async function readJsonBody(req: Request, maxBytes = MAX_BODY_BYTES): Promise<unknown> {
  const declared = Number(req.headers.get('content-length') ?? '0');
  if (Number.isFinite(declared) && declared > maxBytes) throw new BodyTooLargeError();
  const text = await req.text();
  if (Buffer.byteLength(text, 'utf8') > maxBytes) throw new BodyTooLargeError();
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new BadJsonError();
  }
}

/** A JSON reply that no browser or CDN will cache. Every answer here is about one moment. */
export function json<T>(body: T, status = 200, init?: { headers?: Record<string, string> }): NextResponse {
  return NextResponse.json(body, {
    status,
    headers: { 'Cache-Control': 'no-store', ...(init?.headers ?? {}) },
  });
}

/**
 * Logs a server error without anything secret in it: the error's name and message
 * only, never the request body (it may hold a phone number) and never env values.
 */
export function logServerError(where: string, err: unknown): void {
  const e = err as { name?: string; message?: string; code?: string } | null;
  const detail = e ? `${e.name ?? 'Error'}${e.code ? ` [${e.code}]` : ''}: ${e.message ?? String(err)}` : String(err);
  console.error(`[${where}] ${detail.slice(0, 500)}`);
}
