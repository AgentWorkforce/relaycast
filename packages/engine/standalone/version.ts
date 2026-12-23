/** Standalone replacement for `src/bin/version.ts`: the version is inlined at bundle time. */
import pkg from '../package.json' with { type: 'json' };

export function engineVersion(): string {
  return pkg.version;
}

declare const EMBEDDED_ENGINE_LICENSE: string;

export function engineLicense(): string {
  return EMBEDDED_ENGINE_LICENSE;
}
