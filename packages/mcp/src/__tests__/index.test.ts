import { readFileSync } from 'node:fs';
import { describe, it, expect } from 'vitest';
import { MCP_VERSION } from '../index.js';

describe('@relaycast/mcp', () => {
  it('exports MCP_VERSION matching package.json', () => {
    const pkg = JSON.parse(
      readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
    ) as { version: string };
    expect(MCP_VERSION).toBe(pkg.version);
  });
});

