import type { NextConfig } from "next";

/** The origin of a URL held in an env var, or null when it is unset or not a URL. */
function originOf(value: string | undefined): string | null {
  if (!value) return null;
  try {
    return new URL(value).origin;
  } catch {
    return null;
  }
}

// Content-Security-Policy (2026-12-10), sent as two headers on purpose.
//
// ENFORCED: frame-ancestors 'none' and nothing else. X-Frame-Options: DENY is
// already live, so nothing frames this site today and this cannot break a page.
//
// REPORT-ONLY: the full policy. The browser logs what it WOULD block and blocks
// nothing, so a missing origin costs a console line, not a broken page. Move it
// into the enforced header once it has run clean in production.
//
// Every origin is something the app was seen loading (the code, plus the live
// site in a browser, 2026-12-10). 'self' already covers the Cloudflare beacon's
// reports (/cdn-cgi/rum), the RSC and API fetches, next/font, the manifest and
// next/image (artwork shown through next/image is fetched by the server).
//   static.cloudflareinsights.com  Web Analytics beacon Cloudflare injects into every page
//   *.mzstatic.com, placehold.co   artwork drawn with a plain <img> on the live queue
//   audio-ssl.itunes.apple.com     30-second previews on the public request page
//   *.r2.cloudflarestorage.com     profile pictures: /api/media redirects to a signed R2
//                                  URL, and img-src is checked against the redirect target
//   NEXT_PUBLIC_SUPABASE_URL       the browser Supabase client (lib/auth-context.tsx) and
//                                  profile pictures stored before the move to R2
//   R2_PUBLIC_BASE_URL             profile pictures, when that base is set
//   worker-src blob:               canvas-confetti (request success page) runs in a Web
//                                  Worker it builds from a blob: URL
//   challenges.cloudflare.com      the Turnstile widget on /forgot-password: its script,
//                                  the iframe it draws, and its calls home
//
// script-src needs 'unsafe-inline': the App Router writes each page's data as
// inline <script> tags. Next can put a per-request nonce on them, but only on
// pages rendered per request, and /, /login, /signup and the legal pages are
// prerendered at build time; nonces would mean rendering every page per request,
// which is its own decision. style-src needs 'unsafe-inline' for the style
// attributes React, Radix and next/image render and the <style> sonner injects.
// next dev also needs eval (Fast Refresh) and Vercel Analytics' debug script.
const isDev = process.env.NODE_ENV === "development";
const supabaseOrigin = originOf(process.env.NEXT_PUBLIC_SUPABASE_URL);
const r2PublicOrigin = originOf(process.env.R2_PUBLIC_BASE_URL);

const sources = (...list: (string | null | false)[]) => list.filter(Boolean).join(" ");

const reportOnlyPolicy = [
  "default-src 'self'",
  `script-src ${sources(
    "'self'",
    "'unsafe-inline'",
    "https://static.cloudflareinsights.com",
    "https://challenges.cloudflare.com",
    isDev && "'unsafe-eval'",
    isDev && "https://va.vercel-scripts.com",
  )}`,
  "style-src 'self' 'unsafe-inline'",
  `img-src ${sources(
    "'self'",
    "https://*.mzstatic.com",
    "https://placehold.co",
    "https://*.r2.cloudflarestorage.com",
    supabaseOrigin,
    r2PublicOrigin,
  )}`,
  `connect-src ${sources("'self'", supabaseOrigin, "https://challenges.cloudflare.com")}`,
  "media-src 'self' https://audio-ssl.itunes.apple.com",
  "worker-src blob:",
  "frame-src https://challenges.cloudflare.com",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
].join("; ");

// /reset-password carries a live reset token in its URL, so its policy is
// ENFORCED, and it names no third-party origin: only this site's own scripts run
// there. That also blocks the Web Analytics beacon Cloudflare injects into every
// page, which would otherwise load on the one page where the URL is a secret.
// connect-src keeps Supabase only because lib/auth-context.tsx builds its browser
// client on every page; nothing here sends the token anywhere but /api.
const resetPasswordPolicy = [
  "default-src 'self'",
  `script-src ${sources("'self'", "'unsafe-inline'", isDev && "'unsafe-eval'")}`,
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  `connect-src ${sources("'self'", supabaseOrigin, isDev && "ws:")}`,
  "frame-src 'none'",
  "frame-ancestors 'none'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
].join("; ");

const nextConfig: NextConfig = {
  // 2026-08-29 (Cloudflare migration): imports switched to @libsql/client/web —
  // pure fetch transport, no native bindings — so the old serverExternalPackages
  // escape hatch (which existed to keep the NATIVE driver out of the bundle) is
  // gone and the client bundles cleanly on both Vercel and Workers.
  // Tracing drops hrana-client's ws shim, breaking the OpenNext bundle step —
  // same fix as ig-setter-pro; the package's default export is dependency-free.
  outputFileTracingIncludes: {
    "/**/*": ["./node_modules/@libsql/isomorphic-ws/**/*"],
  },
  typescript: {
    // Allows production builds to complete even if your project has type errors
    // Use ONLY if really needed for deployment speed/rescue
    ignoreBuildErrors: true,
  },
  images: {
    remotePatterns: [
      {
        protocol: "https",
        hostname: "is1-ssl.mzstatic.com",
      },
      {
        protocol: "https",
        hostname: "*.mzstatic.com",
      },
      {
        protocol: "https",
        hostname: "i1.sndcdn.com",
      },
      {
        protocol: "https",
        hostname: "files.stripe.com",
      }
    ],
  },
  async headers() {
    return [
      {
        // CORS for /api ported from vercel.json (2026-08-29, Cloudflare
        // migration). Vercel's regions:["iad1"] + maxDuration:30 have no
        // Workers equivalent and are deliberately dropped.
        source: "/api/:path*",
        headers: [
          { key: "Access-Control-Allow-Credentials", value: "true" },
          { key: "Access-Control-Allow-Origin", value: "*" },
          { key: "Access-Control-Allow-Methods", value: "GET,POST,PATCH,DELETE,OPTIONS" },
          { key: "Access-Control-Allow-Headers", value: "Content-Type, Authorization" },
        ],
      },
      {
        source: "/(.*)",
        headers: [
          {
            key: "X-Content-Type-Options",
            value: "nosniff",
          },
          {
            key: "X-Frame-Options",
            value: "DENY",
          },
          {
            key: "X-XSS-Protection",
            value: "1; mode=block",
          },
          {
            key: "Referrer-Policy",
            value: "strict-origin-when-cross-origin",
          },
          {
            key: "Permissions-Policy",
            value: "camera=(), microphone=(), geolocation=()",
          },
          {
            key: "Strict-Transport-Security",
            value: "max-age=31536000; includeSubDomains",
          },
          {
            key: "Content-Security-Policy",
            value: "frame-ancestors 'none'",
          },
          {
            key: "Content-Security-Policy-Report-Only",
            value: reportOnlyPolicy,
          },
        ],
      },
      {
        // Must come AFTER the rule above: for the same header name the later rule
        // wins (Next.js, and OpenNext's getNextConfigHeaders, which assigns in order).
        source: "/reset-password",
        headers: [
          { key: "Referrer-Policy", value: "no-referrer" },
          { key: "Content-Security-Policy", value: resetPasswordPolicy },
        ],
      },
    ];
  },
  env: {
    // Fallbacks to avoid build time crashes if these are accessed at build time (e.g. by client components)
    NEXT_PUBLIC_APP_URL: process.env.NEXT_PUBLIC_APP_URL || "http://localhost:3000",
  }
};

export default nextConfig;
