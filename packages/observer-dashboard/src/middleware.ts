import { NextResponse } from 'next/server';
import { buildContentSecurityPolicy } from './lib/csp';

/**
 * Emit Content-Security-Policy at request time so runtime-only env vars
 * (such as `RELAY_SERVER_URL`) are reflected without rebuilding.
 */
export function middleware(): NextResponse {
  const response = NextResponse.next();
  response.headers.set('Content-Security-Policy', buildContentSecurityPolicy());
  return response;
}

export const config = {
  matcher: ['/', '/(.*)'],
};
