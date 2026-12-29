/** @type {import('next').NextConfig} */
const enableHsts = process.env.ENABLE_HSTS === 'true' || process.env.NODE_ENV === 'production' && process.env.DISABLE_HSTS !== 'true';
const hstsHeader = enableHsts
  ? [{ key: 'Strict-Transport-Security', value: 'max-age=63072000; includeSubDomains' }]
  : [];

const nextConfig = {
  reactStrictMode: true,
  transpilePackages: ['@trafficpulse/classifier'],
  serverExternalPackages: ['better-sqlite3', 'pg'],
  output: 'standalone',
  // next/image is not used. Disabling it removes the /_next/image attack surface.
  images: { unoptimized: true },
  poweredByHeader: false,
  async headers() {
    return [
      {
        source: '/:path*',
        headers: [
          {
            key: 'X-DNS-Prefetch-Control',
            value: 'on',
          },
          ...hstsHeader,
          {
            key: 'X-Content-Type-Options',
            value: 'nosniff',
          },
          {
            key: 'X-Frame-Options',
            value: 'DENY',
          },
          {
            key: 'Referrer-Policy',
            value: 'strict-origin-when-cross-origin',
          },
          {
            key: 'Permissions-Policy',
            value: 'camera=(), microphone=(), geolocation=(), payment=()',
          },
          {
            key: 'Content-Security-Policy',
            // 'unsafe-eval' is only required by the development server for React refresh.
            value: `default-src 'self'; script-src 'self' 'unsafe-inline'${process.env.NODE_ENV === 'production' ? '' : " 'unsafe-eval'"}; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'`,
          },
        ],
      },
    ];
  },
};

export default nextConfig;
