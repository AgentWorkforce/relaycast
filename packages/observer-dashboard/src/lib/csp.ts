export interface CspOptions {
  relayServerUrl?: string;
  nodeEnv?: string;
}

export function buildConnectSrc(options: CspOptions = {}): string {
  const relayServerUrl = options.relayServerUrl ?? process.env.RELAY_SERVER_URL;
  const nodeEnv = options.nodeEnv ?? process.env.NODE_ENV;
  const sources = new Set(["'self'", 'https:', 'wss:']);
  if (relayServerUrl) {
    try {
      const url = new URL(relayServerUrl);
      sources.add(url.origin);
      const wsProto = url.protocol === 'https:' ? 'wss:' : 'ws:';
      sources.add(`${wsProto}//${url.host}`);
    } catch {
      // Ignore malformed env overrides when building CSP headers.
    }
  }
  if (nodeEnv === 'development') {
    sources.add('http://localhost:*');
    sources.add('ws://localhost:*');
    sources.add('http://127.0.0.1:*');
    sources.add('ws://127.0.0.1:*');
  }
  return [...sources].join(' ');
}

export function buildContentSecurityPolicy(options: CspOptions = {}): string {
  const nodeEnv = options.nodeEnv ?? process.env.NODE_ENV;
  const scriptSrc = [
    "'self'",
    "'unsafe-inline'",
    ...(nodeEnv === 'development' ? ["'unsafe-eval'"] : []),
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
    `connect-src ${buildConnectSrc(options)}`,
  ].join('; ');
}
