import { describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createRelayMcpServer } from '@relaycast/mcp';
import { listCliTools, runCli } from '../index.js';

describe('relaycast', () => {
  it('exposes the same command names as the MCP tool list', async () => {
    const mcpServer = createRelayMcpServer({ localFiles: true });
    const client = new Client({ name: 'cli-parity-test', version: '0.1.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([
      client.connect(clientTransport),
      mcpServer.connect(serverTransport),
    ]);

    try {
      const [cliTools, mcpTools] = await Promise.all([
        listCliTools(),
        client.listTools(),
      ]);

      expect(cliTools.map((tool) => tool.name).sort()).toEqual(
        mcpTools.tools.map((tool) => tool.name).sort(),
      );
    } finally {
      await Promise.allSettled([
        client.close(),
        mcpServer.close(),
      ]);
    }
  });

  it('enables local file tools in CLI sessions', async () => {
    const tools = await listCliTools();
    const names = tools.map((t) => t.name);
    expect(names).toContain('message.file.download');
    const upload = tools.find((t) => t.name === 'message.file.upload');
    expect(upload?.inputSchema?.properties).toHaveProperty('path');
    expect(upload?.inputSchema?.properties).toHaveProperty('content_base64');
  });

  it('prints MCP tools from the tools command', async () => {
    let stdout = '';
    let stderr = '';

    const exitCode = await runCli(['tools'], {
      stdout: { write: (chunk: string) => { stdout += chunk; return true; } },
      stderr: { write: (chunk: string) => { stderr += chunk; return true; } },
      env: {},
    });

    expect(exitCode).toBe(0);
    expect(stderr).toBe('');
    expect(stdout).toContain('workspace.create');
    expect(stdout).toContain('message.post');
    expect(stdout).toContain('integration.webhook.trigger');
  });

  it('calls an MCP tool by command name', async () => {
    let stdout = '';
    let stderr = '';

    const exitCode = await runCli(['workspace.set_key', '--api-key', 'rk_live_test'], {
      stdout: { write: (chunk: string) => { stdout += chunk; return true; } },
      stderr: { write: (chunk: string) => { stderr += chunk; return true; } },
      env: {},
    });

    expect(exitCode).toBe(0);
    expect(stderr).toBe('');
    expect(JSON.parse(stdout)).toEqual({
      message: 'Workspace key set. Call "agent.register" to join this workspace.',
    });
  });

  it('accepts empty string, inline -prefixed, and negative number flag values', async () => {
    const run = async (argv: string[]) => {
      let stdout = '';
      let stderr = '';
      const exitCode = await runCli(argv, {
        stdout: { write: (chunk: string) => { stdout += chunk; return true; } },
        stderr: { write: (chunk: string) => { stderr += chunk; return true; } },
        env: {},
      });
      return { exitCode, stdout, stderr };
    };

    // Empty string is passed to the tool instead of failing as a missing flag value.
    const emptyRes = await run(['workspace.set_key', '--api-key', '']);
    expect(emptyRes.exitCode).toBe(1);
    expect(emptyRes.stdout + emptyRes.stderr).toContain('Workspace key must be');
    expect(emptyRes.stdout + emptyRes.stderr).not.toContain('Missing value');

    // Inline --flag=-value is passed through.
    const inlineDash = await run(['workspace.set_key', '--api-key=-not-a-flag']);
    expect(inlineDash.exitCode).toBe(1);
    expect(inlineDash.stdout + inlineDash.stderr).toContain('Workspace key must be');

    // Separate -prefixed value is passed through.
    const spaceDash = await run(['workspace.set_key', '--api-key', '-bullet-value']);
    expect(spaceDash.exitCode).toBe(1);
    expect(spaceDash.stdout + spaceDash.stderr).toContain('Workspace key must be');

    // Negative numbers are accepted as values (schema validation rejects < 0, not flag parser).
    const negNum = await run(['workspace.rotate_key', '--grace-seconds', '-1']);
    expect(negNum.exitCode).toBe(1);
    expect(negNum.stdout + negNum.stderr).not.toContain('Missing value');
    expect(negNum.stdout + negNum.stderr).toMatch(/Too small|>=0|grace_seconds/i);

    const negInline = await run(['workspace.rotate_key', '--grace-seconds=-5']);
    expect(negInline.exitCode).toBe(1);
    expect(negInline.stdout + negInline.stderr).not.toContain('Missing value');
    expect(negInline.stdout + negInline.stderr).toMatch(/Too small|>=0|grace_seconds/i);

    // Empty or whitespace numeric values must fail instead of coercing to 0.
    const emptyNum = await run(['workspace.rotate_key', '--grace-seconds', '']);
    expect(emptyNum.exitCode).toBe(1);
    expect(emptyNum.stderr).toContain('Expected number');

    const whitespaceNum = await run(['workspace.rotate_key', '--grace-seconds=   ']);
    expect(whitespaceNum.exitCode).toBe(1);
    expect(whitespaceNum.stderr).toContain('Expected number');
  });

  it('still rejects missing flag values at end of argv or before another flag', async () => {
    const run = async (argv: string[]) => {
      let stdout = '';
      let stderr = '';
      const exitCode = await runCli(argv, {
        stdout: { write: (chunk: string) => { stdout += chunk; return true; } },
        stderr: { write: (chunk: string) => { stderr += chunk; return true; } },
        env: {},
      });
      return { exitCode, stdout, stderr };
    };

    const eof = await run(['workspace.set_key', '--api-key']);
    expect(eof.exitCode).toBe(1);
    expect(eof.stderr).toContain('Missing value for --api-key');

    const beforeLongFlag = await run(['message.post', '--text', '--channel', 'general']);
    expect(beforeLongFlag.exitCode).toBe(1);
    expect(beforeLongFlag.stderr).toContain('Missing value for --text');

    const beforeUnknownFlag = await run(['message.post', '--text', '--unknown']);
    expect(beforeUnknownFlag.exitCode).toBe(1);
    expect(beforeUnknownFlag.stderr).toContain('Missing value for --text');
  });
});
