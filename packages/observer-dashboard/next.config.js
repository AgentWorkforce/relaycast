function buildConnectSrc() {
  const sources = new Set(["'self'", 'https:', 'wss:']);
  const override = process.env.RELAY_SERVER_URL;
  if (override) {
    try {
      const url = new URL(override);
      sources.add(url.origin);
      const wsProto = url.protocol === 'https:' ? 'wss:' : 'ws:';
      sources.add(`${wsProto}//${url.host}`);
    } catch {
      // Ignore malformed env overrides when building CSP headers.
    }
  }
  if (process.env.NODE_ENV === 'development') {
    sources.add('http://localhost:*');
    sources.add('ws://localhost:*');
    sources.add('http://127.0.0.1:*');
    sources.add('ws://127.0.0.1:*');
  }
  return [...sources].join(' ');
}

function buildContentSecurityPolicy() {
  const scriptSrc = [
    "'self'",
    "'unsafe-inline'",
    ...(process.env.NODE_ENV === 'development' ? ["'unsafe-eval'"] : []),
  ].join(' ');

  return [
    "default-src 'self'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    "object-src 'none'",
    `script-src ${scriptSrc}`,
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' data: https://fonts.gstatic.com",
    "img-src 'self' data: https:",
    `connect-src ${buildConnectSrc()}`,
  ].join('; ');
}

/** @type {import('next').NextConfig} */
const nextConfig = {
  basePath: "/observer",
  async headers() {
    const securityHeaders = [
      { key: 'X-Content-Type-Options', value: 'nosniff' },
      { key: 'X-Frame-Options', value: 'DENY' },
      { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
      { key: 'Content-Security-Policy', value: buildContentSecurityPolicy() },
    ];
    return [
      // With `basePath: "/observer"`, Next.js redirects `/observer/` to `/observer`;
      // include `/` so the canonical root response carries the headers too.
      { source: '/', headers: securityHeaders },
      { source: '/(.*)', headers: securityHeaders },
    ];
  },
};
module.exports = nextConfig;
