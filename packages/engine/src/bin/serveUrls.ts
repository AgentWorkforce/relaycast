import { lookup } from 'node:dns/promises';
import type { AddressInfo } from 'node:net';

/** Resolve all local choices, including IPv6, without relying on their order. */
async function localhostAddresses(): Promise<string[]> {
  return (await lookup('localhost', { all: true })).map(({ address }) => address);
}

/** Pick a reachable workspace example without changing the origin used to sign file URLs. */
export async function serveUrls(
  { address, family, port }: AddressInfo,
  options: { hostname?: string; baseUrl?: string },
  resolveLocalhost = localhostAddresses,
) {
  const host = family === 'IPv6' ? `[${address}]` : address;
  const listener = `http://${host}:${port}`;
  const wildcard = address === '::' || address === '0.0.0.0';
  const workspace = options.baseUrl ?? (wildcard ? `http://localhost:${port}` : listener);
  let warning: string | undefined;
  if (options.hostname !== undefined && options.baseUrl === undefined) {
    if (wildcard) {
      warning = 'Remote clients cannot use the default localhost origin for signed file URLs.';
    } else {
      // A lookup failure should not turn an already successful bind into a startup failure.
      const addresses: string[] = await resolveLocalhost().catch(() => []);
      if (!addresses.includes(address)) {
        warning = `Signed file URLs default to localhost, which may not reach ${listener}.`;
      }
    }
  }
  return { listener, workspace, warning };
}
