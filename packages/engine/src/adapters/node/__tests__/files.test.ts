import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LocalFileStorage, createFileRouteHandler } from '../files.js';

describe('LocalFileStorage', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'relaycast-files-'));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('reports the stored size only once the object is written, leaving no temporary files', async () => {
    const storage = new LocalFileStorage(dir, 'http://localhost', 'secret');

    expect(await storage.statObject({ storageKey: 'ws/f1/shot.png' })).toBeNull();
    await storage.write('ws/f1/shot.png', Buffer.from('12345'), 'image/png');

    expect(await storage.statObject({ storageKey: 'ws/f1/shot.png' })).toEqual({ sizeBytes: 5 });
    expect((await storage.read('ws/f1/shot.png'))?.contentType).toBe('image/png');
    expect((await readdir(join(dir, 'ws', 'f1'))).sort()).toEqual(['shot.png', 'shot.png.ct']);
  });

  it('sweeps temporaries a crashed write left behind when the object is deleted', async () => {
    const storage = new LocalFileStorage(dir, 'http://localhost', 'secret');
    await storage.write('ws/f1/shot.png', Buffer.from('12345'), 'image/png');
    await writeFile(join(dir, 'ws', 'f1', 'shot.png.0b5e.tmp'), 'partial');
    await writeFile(join(dir, 'ws', 'f1', 'shot.png.0b5e.tmp.ct'), 'image/png');
    await writeFile(join(dir, 'ws', 'f1', 'other.png'), 'keep');

    await storage.deleteObjects({ storageKeys: ['ws/f1/shot.png'] });

    expect(await readdir(join(dir, 'ws', 'f1'))).toEqual(['other.png']);
  });

  it('surfaces storage failures instead of reporting a missing object', async () => {
    // A file where the object's parent directory should be: stat fails with
    // ENOTDIR, which is a storage fault, not "never uploaded".
    await writeFile(join(dir, 'ws'), 'not a directory');
    const storage = new LocalFileStorage(dir, 'http://localhost', 'secret');

    await expect(storage.statObject({ storageKey: 'ws/f1/shot.png' })).rejects.toMatchObject({ code: 'ENOTDIR' });
  });

  it('always sets nosniff and sandboxes active content types as attachments on GET /_relayfiles', async () => {
    const storage = new LocalFileStorage(dir, 'http://relay.test', 'secret');
    const handler = createFileRouteHandler(storage);

    const activeTypes = [
      'text/html',
      'text/html; charset=utf-8',
      'image/svg+xml',
      'application/pdf',
      'application/xhtml+xml',
      'text/xml',
      'application/xml',
      'application/javascript',
      'text/javascript',
    ];
    for (const [index, contentType] of activeTypes.entries()) {
      const key = `ws/active-${index}/payload`;
      await storage.write(key, Buffer.from('<script>alert(1)</script>'), contentType);
      const url = await storage.createDownloadUrl({ storageKey: key });
      const res = await handler(new Request(url, { method: 'GET' }));
      expect(res.status, contentType).toBe(200);
      expect(res.headers.get('x-content-type-options'), contentType).toBe('nosniff');
      expect(res.headers.get('content-security-policy'), contentType).toBe('sandbox');
      expect(res.headers.get('content-disposition'), contentType).toBe('attachment');
    }

    const passiveTypes = ['image/png', 'text/plain', 'application/json'];
    for (const [index, contentType] of passiveTypes.entries()) {
      const key = `ws/passive-${index}/payload`;
      await storage.write(key, Buffer.from('hello'), contentType);
      const url = await storage.createDownloadUrl({ storageKey: key });
      const res = await handler(new Request(url, { method: 'GET' }));
      expect(res.status, contentType).toBe(200);
      expect(res.headers.get('x-content-type-options'), contentType).toBe('nosniff');
      expect(res.headers.get('content-security-policy'), contentType).toBeNull();
      expect(res.headers.get('content-disposition'), contentType).toBeNull();
    }
  });
});
