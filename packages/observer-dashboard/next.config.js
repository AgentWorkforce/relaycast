/** @type {import('next').NextConfig} */
const nextConfig = {
  basePath: "/observer",
  async headers() {
    const securityHeaders = [
      { key: 'X-Content-Type-Options', value: 'nosniff' },
      { key: 'X-Frame-Options', value: 'DENY' },
      { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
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
