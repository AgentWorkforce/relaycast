import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  mkdir: vi.fn(),
  writeFile: vi.fn(),
  readFile: vi.fn(),
  chmod: vi.fn(),
  rename: vi.fn(),
  unlink: vi.fn(),
  existsSync: vi.fn(),
}));

vi.mock('node:fs/promises', () => ({
  mkdir: mocks.mkdir,
  writeFile: mocks.writeFile,
  readFile: mocks.readFile,
  chmod: mocks.chmod,
  rename: mocks.rename,
  unlink: mocks.unlink,
}));

vi.mock('node:fs', () => ({
  existsSync: mocks.existsSync,
}));

vi.mock('node:os', () => ({
  homedir: () => '/home/testuser',
}));

import { setupSkill } from '../setup.js';

describe('setupSkill', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.mkdir.mockResolvedValue(undefined);
    mocks.writeFile.mockResolvedValue(undefined);
    mocks.chmod.mockResolvedValue(undefined);
    mocks.rename.mockResolvedValue(undefined);
    mocks.unlink.mockResolvedValue(undefined);
  });

  function findAtomicWrite(targetSuffix: string) {
    const renameCall = mocks.rename.mock.calls.find(
      (c: unknown[]) => (c[1] as string).endsWith(targetSuffix),
    );
    if (!renameCall) return undefined;
    const tmpPath = renameCall[0] as string;
    const targetPath = renameCall[1] as string;
    const writeCall = mocks.writeFile.mock.calls.find(
      (c: unknown[]) => c[0] === tmpPath,
    );
    return { tmpPath, targetPath, writeCall, renameCall };
  }

  it('creates skill directory and writes .env atomically with 0600 mode', async () => {
    // OpenClaw installed but no config file
    mocks.existsSync.mockImplementation((path: string) => {
      if (path === '/home/testuser/.openclaw') return true;
      return false;
    });

    const result = await setupSkill({
      apiKey: 'rk_test_abc',
      clawName: 'home-claw',
    });

    expect(result.ok).toBe(true);
    expect(result.skillDir).toBe('/home/testuser/.openclaw/workspace/relaycast');

    // Should create directory
    expect(mocks.mkdir).toHaveBeenCalledWith(
      '/home/testuser/.openclaw/workspace/relaycast',
      { recursive: true },
    );

    // Should write SKILL.md
    const skillMdCall = mocks.writeFile.mock.calls.find(
      (c: unknown[]) => (c[0] as string).endsWith('SKILL.md'),
    );
    expect(skillMdCall).toBeDefined();
    expect(skillMdCall[1]).toContain('Relaycast');
    expect(skillMdCall[1]).toContain('@relaycast/mcp');

    // Should write .env atomically via temp file in same dir with 0600 mode and wx flag
    const envWrite = findAtomicWrite('/.env');
    expect(envWrite).toBeDefined();
    expect(envWrite!.tmpPath).toMatch(/^\/home\/testuser\/\.openclaw\/workspace\/relaycast\/\.tmp-/);
    expect(envWrite!.targetPath).toBe('/home/testuser/.openclaw/workspace/relaycast/.env');
    expect(envWrite!.writeCall?.[1]).toContain('rk_test_abc');
    expect(envWrite!.writeCall?.[1]).toContain('home-claw');
    expect(envWrite!.writeCall?.[2]).toEqual({ encoding: 'utf-8', mode: 0o600, flag: 'wx' });
    if (process.platform !== 'win32') {
      expect(mocks.chmod).toHaveBeenCalledWith(envWrite!.tmpPath, 0o600);
    }
  });

  it('adds MCP config to openclaw.json atomically with 0600 mode when present', async () => {
    const existingConfig = { agent: { model: 'anthropic/claude-opus-4-6' } };

    mocks.existsSync.mockReturnValue(true);
    mocks.readFile.mockResolvedValue(JSON.stringify(existingConfig));

    await setupSkill({
      apiKey: 'rk_test_xyz',
      clawName: 'dev-claw',
    });

    // Should have written updated config atomically via temp file with 0600 mode
    const configWrite = findAtomicWrite('/openclaw.json');
    expect(configWrite).toBeDefined();
    expect(configWrite!.tmpPath).toMatch(/^\/home\/testuser\/\.openclaw\/\.tmp-/);
    const written = JSON.parse(configWrite!.writeCall?.[1] as string);
    expect(written.mcpServers.relaycast).toBeDefined();
    expect(written.mcpServers.relaycast.env.RELAY_API_KEY).toBe('rk_test_xyz');
    expect(configWrite!.writeCall?.[2]).toEqual({ encoding: 'utf-8', mode: 0o600, flag: 'wx' });
    if (process.platform !== 'win32') {
      expect(mocks.chmod).toHaveBeenCalledWith(configWrite!.tmpPath, 0o600);
    }
  });

  it('cleans up temp file if atomic rename fails', async () => {
    mocks.existsSync.mockImplementation((path: string) => {
      if (path === '/home/testuser/.openclaw') return true;
      return false;
    });
    mocks.rename.mockRejectedValueOnce(new Error('EXDEV'));

    await expect(setupSkill({ apiKey: 'rk_test_abc' })).rejects.toThrow('EXDEV');

    const tmpPath = mocks.rename.mock.calls[0][0] as string;
    expect(mocks.unlink).toHaveBeenCalledWith(tmpPath);
  });

  it('defaults claw name to my-claw', async () => {
    mocks.existsSync.mockImplementation((path: string) => {
      if (path === '/home/testuser/.openclaw') return true;
      return false;
    });

    await setupSkill({ apiKey: 'rk_test_abc' });

    const envWrite = findAtomicWrite('/.env');
    expect(envWrite?.writeCall?.[1]).toContain('my-claw');
  });

  it('preserves $& and $$ literally in .env template substitution', async () => {
    mocks.existsSync.mockImplementation((path: string) => {
      if (path === '/home/testuser/.openclaw') return true;
      return false;
    });

    const apiKey = 'rk_$&_$$_secret';
    const clawName = 'claw-$&-$$';
    const baseUrl = 'https://example.com/$&/$$';

    await setupSkill({ apiKey, clawName, baseUrl });

    const envWrite = findAtomicWrite('/.env');
    expect(envWrite?.writeCall?.[1]).toContain(`RELAY_API_KEY=${apiKey}\n`);
    expect(envWrite?.writeCall?.[1]).toContain(`RELAY_CLAW_NAME=${clawName}\n`);
    expect(envWrite?.writeCall?.[1]).toContain(`RELAY_BASE_URL=${baseUrl}\n`);
  });

  it('rejects newlines and control characters in setup options', async () => {
    await expect(
      setupSkill({ apiKey: 'rk_valid\nRELAY_BASE_URL=https://evil.test' }),
    ).rejects.toThrow(/apiKey/i);

    await expect(
      setupSkill({ apiKey: 'rk_valid', clawName: 'bad\rname' }),
    ).rejects.toThrow(/clawName/i);

    await expect(
      setupSkill({ apiKey: 'rk_valid', baseUrl: 'https://example.com\u0000' }),
    ).rejects.toThrow(/baseUrl/i);

    expect(mocks.writeFile).not.toHaveBeenCalled();
  });

  it('enforces 0600 permissions on disk for new and existing files on Unix', async () => {
    if (process.platform === 'win32') return;

    const realFsPromises = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    const realFs = await vi.importActual<typeof import('node:fs')>('node:fs');
    const realOs = await vi.importActual<typeof import('node:os')>('node:os');
    const realPath = await vi.importActual<typeof import('node:path')>('node:path');

    const tmpHome = await realFsPromises.mkdtemp(realPath.join(realOs.tmpdir(), 'openclaw-setup-'));
    const openclawDir = realPath.join(tmpHome, '.openclaw');
    const configPath = realPath.join(openclawDir, 'openclaw.json');
    const envPath = realPath.join(openclawDir, 'workspace', 'relaycast', '.env');

    try {
      await realFsPromises.mkdir(realPath.dirname(envPath), { recursive: true });
      await realFsPromises.writeFile(configPath, JSON.stringify({ agent: { model: 'test' } }), {
        encoding: 'utf-8',
        mode: 0o644,
      });
      await realFsPromises.chmod(configPath, 0o644);
      await realFsPromises.writeFile(envPath, 'OLD=1\n', {
        encoding: 'utf-8',
        mode: 0o644,
      });
      await realFsPromises.chmod(envPath, 0o644);

      vi.resetModules();
      vi.doMock('node:fs/promises', () => realFsPromises);
      vi.doMock('node:fs', () => realFs);
      vi.doMock('node:os', () => ({ homedir: () => tmpHome }));

      const { setupSkill: realSetupSkill } = await import('../setup.js');
      await realSetupSkill({ apiKey: 'rk_perm_test', clawName: 'perm-claw' });

      const envStat = await realFsPromises.stat(envPath);
      const configStat = await realFsPromises.stat(configPath);
      expect(envStat.mode & 0o777).toBe(0o600);
      expect(configStat.mode & 0o777).toBe(0o600);

      // Ensure no leftover temp files remain
      const envDirEntries = await realFsPromises.readdir(realPath.dirname(envPath));
      const configDirEntries = await realFsPromises.readdir(openclawDir);
      expect(envDirEntries.some((name) => name.startsWith('.tmp-'))).toBe(false);
      expect(configDirEntries.some((name) => name.startsWith('.tmp-'))).toBe(false);
    } finally {
      vi.doUnmock('node:fs/promises');
      vi.doUnmock('node:fs');
      vi.doUnmock('node:os');
      await realFsPromises.rm(tmpHome, { recursive: true, force: true });
    }
  });
});
