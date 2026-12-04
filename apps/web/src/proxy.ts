import { NextResponse, type NextRequest } from 'next/server';
import { clientApiCorsHeaders, clientApiPreflight } from './lib/client-api-cors';

export function proxy(request: NextRequest) {
  if (request.method === 'OPTIONS') return clientApiPreflight();
  const response = NextResponse.next();
  for (const [name, value] of Object.entries(clientApiCorsHeaders)) response.headers.set(name, value);
  return response;
}

export const config = {
  // High-frequency routes in next.config.ts use static CORS headers. Upload
  // handlers own their streaming request body. Keep the legacy preflight for
  // other client API paths, including unknown paths from older releases.
  matcher: [
    '/api/client/((?!(?:upload|public-test-login|live-frame|voice|qa(?:/(?:image|events))?|heartbeat|credential-login|media-publish|whip|contest(?:/(?:state|submit|leaderboard))?)/?$).*)',
    '/api/client',
    '/api/login-requests/:path*',
    '/api/uploads/:path+',
  ],
};
