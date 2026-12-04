import type { NextConfig } from 'next';
import { clientApiCorsHeaders } from './src/lib/client-api-cors';

const clientWebBase = (process.env.PROCTOR_CLIENT_WEB_INTERNAL_BASE || 'http://127.0.0.1:4032').replace(/\/+$/, '');
const nextConfig: NextConfig = {
  agentRules: false,
  allowedDevOrigins: ['localhost', '127.0.0.1'],
  devIndicators: false,
  // ffprobe-static resolves a native executable relative to its own package.
  serverExternalPackages: ['ffprobe-static'],
  outputFileTracingIncludes: {
    '/api/exams/*/code-check*': ['./vendor/contest-code-check/**/*'],
    '/api/client/{upload,public-test-login}': ['./node_modules/ffprobe-static/bin/**/*'],
  },
  transpilePackages: ['@cwnupaa/proctor-shared'],
  async headers() {
    const cors = Object.entries(clientApiCorsHeaders).map(([key, value]) => ({ key, value }));
    return [
      { source: '/dashboard/system', headers: [{ key: 'Cache-Control', value: 'no-store' }] },
      { source: '/api/client/:action(heartbeat|credential-login|media-publish|whip|contest|qa)', headers: cors },
      { source: '/api/client/contest/:action(state|submit|leaderboard)', headers: cors },
      { source: '/api/client/qa/events', headers: cors },
    ];
  },
  async rewrites() {
    return [
      { source: '/contest/:path*', destination: `${clientWebBase}/contest/:path*` },
      { source: '/candidate', destination: `${clientWebBase}/` },
      { source: '/candidate-assets/_next/static/:path*', destination: `${clientWebBase}/_next/static/:path*` },
      { source: '/candidate-assets/brand/:path*', destination: `${clientWebBase}/brand/:path*` },
    ];
  },
  experimental: {
    cpus: 1,
    webpackMemoryOptimizations: true,
    proxyClientMaxBodySize: '90mb',
    serverActions: {
      bodySizeLimit: '90mb'
    }
  }
};

export default nextConfig;
