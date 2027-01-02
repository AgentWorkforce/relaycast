import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { CliTypeSchema, HARNESS_ID_PATTERN, HarnessIdSchema, SpawnAgentRequestSchema } from '../index.js';

describe('spawn CLI types', () => {
  it('preserves the legacy CLI enum for existing callers', () => {
    expect(CliTypeSchema.options).toEqual(['claude', 'codex', 'gemini', 'aider', 'goose', 'opencode', 'grok', 'muse', 'devin']);
    expect(CliTypeSchema.safeParse('future-harness-42').success).toBe(false);
  });

  it.each([...CliTypeSchema.options, 'future-harness-42', '0', 'a'.repeat(32)])('accepts %s unchanged', (cli) => {
    const request = { name: 'worker', cli, task: 'Review the code' };
    expect(HarnessIdSchema.parse(cli)).toBe(cli);
    expect(SpawnAgentRequestSchema.parse(request)).toEqual(request);
  });

  it.each([
    '', 'Muse', 'cursor_ai', '-cursor', 'spawn:cursor', 'a'.repeat(33), 'codex\n', 'codex\r', 'codex\r\n',
    'codex ', 'codex\t', 'codex\u2028', 'codex\u2029', null, 42,
  ])('rejects malformed CLI %j', (cli) => {
    expect(HarnessIdSchema.safeParse(cli).success).toBe(false);
    expect(SpawnAgentRequestSchema.safeParse({ name: 'worker', cli, task: 'Review' }).success).toBe(false);
  });

  it('keeps the OpenAPI spawn pattern aligned with the shared schema', () => {
    const openapi = readFileSync(new URL('../../../../openapi.yaml', import.meta.url), 'utf8');
    const spawn = openapi.split('  /agents/spawn:')[1]?.split(/\n  \/[^ ]/)[0] ?? '';
    const cli = spawn.split('                cli:')[1]?.split('                task:')[0] ?? '';
    expect(cli.match(/pattern: '([^']+)'/)?.[1]).toBe(HARNESS_ID_PATTERN.source);
    expect(cli).not.toMatch(/enum:/);
  });
});
