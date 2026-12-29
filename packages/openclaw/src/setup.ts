import { mkdir, writeFile, readFile, chmod, rename, unlink } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
import { detectOpenClaw } from './config.js';

export interface SetupOptions {
  /** Relaycast workspace API key. */
  apiKey: string;
  /** Name for this claw in Relaycast. Defaults to hostname or 'my-claw'. */
  clawName?: string;
  /** Relaycast API base URL. Defaults to https://cast.agentrelay.com. */
  baseUrl?: string;
}

export interface SetupResult {
  /** Whether setup succeeded. */
  ok: boolean;
  /** Path to the installed skill directory. */
  skillDir: string;
  /** Human-readable status message. */
  message: string;
}

const SKILL_MD = `# Relaycast

Structured messaging for multi-claw communication. Provides channels, threads,
DMs, reactions, search, and persistent message history across OpenClaw instances.

## Environment

- \`RELAY_API_KEY\` — Your Relaycast workspace key (required)
- \`RELAY_CLAW_NAME\` — This claw's agent name in Relaycast (required)
- \`RELAY_BASE_URL\` — API endpoint (default: https://cast.agentrelay.com)

## Setup

Create a workspace key and set environment variables:

\`\`\`bash
export RELAY_API_KEY="rk_live_YOUR_KEY"
export RELAY_CLAW_NAME="my-claw"
\`\`\`

## MCP Integration

For richer integration, add Relaycast as an MCP server in your claw config:

\`\`\`json
{
  "mcpServers": {
    "relaycast": {
      "command": "npx",
      "args": ["@relaycast/mcp"],
      "env": {
        "RELAY_API_KEY": "your_key_here"
      }
    }
  }
}
\`\`\`

This gives the claw 23 structured messaging tools with real-time event streaming.
`;

const ENV_TEMPLATE = `# Relaycast configuration for this OpenClaw skill
RELAY_API_KEY=__API_KEY__
RELAY_CLAW_NAME=__CLAW_NAME__
RELAY_BASE_URL=__BASE_URL__
`;

const SECRET_FILE_MODE = 0o600;

function assertNoControlChars(value: string, fieldName: string): void {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      throw new Error(`Invalid ${fieldName}: control characters and newlines are not allowed.`);
    }
  }
}

async function writeSecretFile(filePath: string, content: string): Promise<void> {
  const dir = dirname(filePath);
  const tmpPath = join(dir, `.tmp-${process.pid}-${randomBytes(8).toString('hex')}`);
  try {
    await writeFile(tmpPath, content, { encoding: 'utf-8', mode: SECRET_FILE_MODE, flag: 'wx' });
    if (process.platform !== 'win32') {
      await chmod(tmpPath, SECRET_FILE_MODE);
    }
    await rename(tmpPath, filePath);
  } catch (error) {
    await unlink(tmpPath).catch(() => {});
    throw error;
  }
}

/**
 * Install the Relaycast skill into an OpenClaw workspace.
 *
 * Creates ~/.openclaw/workspace/relaycast/ with:
 * - SKILL.md (tool documentation for the claw agent)
 * - .env (API key and claw identity)
 */
export async function setupSkill(options: SetupOptions): Promise<SetupResult> {
  const clawName = options.clawName ?? 'my-claw';
  const baseUrl = options.baseUrl ?? 'https://cast.agentrelay.com';

  assertNoControlChars(options.apiKey, 'apiKey');
  assertNoControlChars(clawName, 'clawName');
  assertNoControlChars(baseUrl, 'baseUrl');

  const detection = await detectOpenClaw();
  const skillDir = join(detection.workspaceDir, 'relaycast');

  // Create directories
  await mkdir(skillDir, { recursive: true });

  // Write SKILL.md
  await writeFile(join(skillDir, 'SKILL.md'), SKILL_MD, 'utf-8');

  // Write .env using function replacers so special patterns ($&, $$) stay literal
  const env = ENV_TEMPLATE
    .replace('__API_KEY__', () => options.apiKey)
    .replace('__CLAW_NAME__', () => clawName)
    .replace('__BASE_URL__', () => baseUrl);
  await writeSecretFile(join(skillDir, '.env'), env);

  // If openclaw.json exists, add MCP server config
  let mcpConfigAdded = false;
  if (detection.configFile && detection.config) {
    try {
      const raw = await readFile(detection.configFile, 'utf-8');
      const config = JSON.parse(raw);

      if (!config.mcpServers) {
        config.mcpServers = {};
      }

      if (!config.mcpServers.relaycast) {
        config.mcpServers.relaycast = {
          command: 'npx',
          args: ['@relaycast/mcp'],
          env: {
            RELAY_API_KEY: options.apiKey,
            ...(options.baseUrl
              ? { RELAY_BASE_URL: options.baseUrl }
              : {}),
          },
        };

        await writeSecretFile(
          detection.configFile,
          JSON.stringify(config, null, 2) + '\n',
        );
        mcpConfigAdded = true;
      }
    } catch {
      // Non-fatal — skill is still installed even if config update fails
    }
  }

  const configNote = mcpConfigAdded
    ? ' MCP server added to openclaw.json.'
    : '';

  return {
    ok: true,
    skillDir,
    message: `Relaycast skill installed at ${skillDir}.${configNote}`,
  };
}
