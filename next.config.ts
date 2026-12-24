import type { NextConfig } from "next";

/**
 * Security headers on every page and route.
 *
 * These are the conservative ones, which break nothing:
 *   - nosniff: a browser won't guess that an upload or a JSON reply is a script.
 *   - Referrer-Policy: other sites see only our domain, never a full URL (a confirmation
 *     URL carries the customer's name).
 *   - X-Frame-Options SAMEORIGIN: nobody can put the checkout inside their own page and
 *     trick a tap. Our own pages can still frame each other.
 *   - Permissions-Policy: no camera, microphone or location, ever. The Payment Request
 *     API (Apple Pay / Google Pay buttons) is allowed for us and for Stripe's frame only.
 *
 * There's deliberately NO Content-Security-Policy yet. Stripe, Pushpay, Google Fonts (the
 * theme fonts) and Supabase realtime (wss:) all need to be allowed precisely, and a CSP
 * that's slightly wrong blocks card payments on a Sunday morning. If one is added, it
 * should run in Report-Only mode first.
 */
const securityHeaders = [
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "X-Frame-Options", value: "SAMEORIGIN" },
  {
    key: "Permissions-Policy",
    value: 'camera=(), microphone=(), geolocation=(), payment=(self "https://js.stripe.com")',
  },
];

const nextConfig: NextConfig = {
  async headers() {
    return [{ source: "/:path*", headers: securityHeaders }];
  },
};

export default nextConfig;
