import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, join, normalize, sep } from 'node:path';
import { z } from 'zod';
import type { FileStorage } from '../../ports/files.js';

const URL_TTL_SECONDS = 3600;
const ROUTE_PREFIX = '/_relayfiles';

// Content types a browser may run script from when rendered inline: HTML,
// any XML (an XHTML or SVG document can hide under any `+xml` type), script
// types, and PDF (viewers run embedded JavaScript and active forms).
const ACTIVE_CONTENT_TYPE = /^\s*(text\/html|text\/xml|application\/xml|application\/pdf|[a-z]+\/[a-z0-9.+-]*(\+xml|javascript|ecmascript))\b/i;

const tokenPayloadSchema = z.object({
  key: z.string(),
  op: z.enum(['put', 'get']),
  exp: z.number(),
  /** `put` only: the exact byte length and content type the upload must have. */
  size: z.number().int().positive().optional(),
  type: z.string().optional(),
});

type TokenPayload = z.infer<typeof tokenPayloadSchema>;

/**
 * Where file bytes live behind the signed `/_relayfiles` route: local disk
 * ({@link DiskBlobStore}) or an S3 bucket (`S3BlobStore`). Keys are the
 * engine-assigned storage keys (`<workspaceId>/<id>/<name>`).
 */
export interface FileBlobStore {
  /** Store exactly `bytes` under `key`, replacing any previous object atomically. */
  write(key: string, bytes: Buffer, contentType: string): Promise<void>;
  /** The object's bytes and content type, or null when absent. */
  read(key: string): Promise<{ bytes: Buffer; contentType: string } | null>;
  /** The object's size, or null when absent; any other failure throws. */
  stat(key: string): Promise<{ sizeBytes: number } | null>;
  /** Remove the objects; idempotent. */
  delete(keys: string[]): Promise<void>;
}

/** File bytes on local disk under `dir` (the default self-host store). */
export class DiskBlobStore implements FileBlobStore {
  constructor(readonly dir: string) {}

  async stat(key: string): Promise<{ sizeBytes: number } | null> {
    try {
      const info = await stat(this.resolvePath(key));
      return info.isFile() ? { sizeBytes: info.size } : null;
    } catch (err) {
      // Only a missing object means "never uploaded"; any other failure is a
      // storage error the caller should surface rather than report as a 409.
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw err;
    }
  }

  async delete(keys: string[]): Promise<void> {
    for (const storageKey of keys) {
      const path = this.resolvePath(storageKey);
      // Also sweep temporaries a crashed write left beside the object.
      const prefix = `${basename(path)}.`;
      const leftovers = await readdir(dirname(path)).catch(() => [] as string[]);
      await Promise.all([
        rm(path, { force: true }),
        rm(`${path}.ct`, { force: true }),
        ...leftovers
          .filter((name) => name.startsWith(prefix) && /\.tmp(\.ct)?$/.test(name))
          .map((name) => rm(join(dirname(path), name), { force: true })),
      ]);
    }
  }

  /** Resolve a storage key to an absolute path under `dir`, rejecting traversal. */
  resolvePath(key: string): string {
    const rel = normalize(key).replace(/^(\.\.(\/|\\|$))+/, '');
    const abs = join(this.dir, rel);
    if (!abs.startsWith(this.dir + sep) && abs !== this.dir) {
      throw Object.assign(new Error('invalid storage key'), { code: 'invalid_key', status: 400 });
    }
    return abs;
  }

  async write(key: string, bytes: Buffer, contentType: string): Promise<void> {
    const path = this.resolvePath(key);
    await mkdir(dirname(path), { recursive: true });
    // Write to a temporary file and rename it into place, so a concurrent
    // stat/read never sees a partially written object.
    // The content type is published only after the bytes, so a failed PUT
    // never leaves stored bytes paired with another upload's type.
    const tmp = `${path}.${randomUUID()}.tmp`;
    const ctTmp = `${tmp}.ct`;
    try {
      await writeFile(tmp, bytes);
      await writeFile(ctTmp, contentType || 'application/octet-stream');
      await rename(tmp, path);
      await rename(ctTmp, `${path}.ct`);
    } catch (err) {
      await Promise.all([rm(tmp, { force: true }), rm(ctTmp, { force: true })]);
      throw err;
    }
  }

  async read(key: string): Promise<{ bytes: Buffer; contentType: string } | null> {
    const path = this.resolvePath(key);
    try {
      const bytes = await readFile(path);
      let contentType = 'application/octet-stream';
      try {
        contentType = (await readFile(`${path}.ct`, 'utf8')).trim() || contentType;
      } catch { /* no sidecar */ }
      return { bytes, contentType };
    } catch {
      return null;
    }
  }
}

/**
 * Self-host file storage replacing Cloudflare R2: upload/download URLs are
 * short-lived HMAC-signed links pointing back at the engine-mounted handler
 * ({@link createFileRouteHandler}), so the client PUT/GET flow matches the
 * hosted (presigned-R2) experience whichever {@link FileBlobStore} holds the
 * bytes. Clients never talk to the blob store directly.
 */
export class SignedRouteFileStorage implements FileStorage {
  constructor(
    readonly blobs: FileBlobStore,
    private readonly baseUrl: string,
    private readonly secret: string,
  ) {}

  private sign(payload: TokenPayload): string {
    const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
    const mac = createHmac('sha256', this.secret).update(body).digest('base64url');
    return `${body}.${mac}`;
  }

  private url(payload: TokenPayload): string {
    const base = this.baseUrl.replace(/\/$/, '');
    return `${base}${ROUTE_PREFIX}?token=${this.sign(payload)}`;
  }

  async createUploadUrl(args: { storageKey: string; contentType: string; sizeBytes: number }): Promise<{ uploadUrl: string; expiresAt: string }> {
    const exp = Math.floor(Date.now() / 1000) + URL_TTL_SECONDS;
    return {
      uploadUrl: this.url({ key: args.storageKey, op: 'put', exp, size: args.sizeBytes, type: args.contentType }),
      expiresAt: new Date(exp * 1000).toISOString(),
    };
  }

  async createDownloadUrl(args: { storageKey: string }): Promise<string> {
    const exp = Math.floor(Date.now() / 1000) + URL_TTL_SECONDS;
    return this.url({ key: args.storageKey, op: 'get', exp });
  }

  statObject(args: { storageKey: string }): Promise<{ sizeBytes: number } | null> {
    return this.blobs.stat(args.storageKey);
  }

  deleteObjects(args: { storageKeys: string[] }): Promise<void> {
    return this.blobs.delete(args.storageKeys);
  }

  verify(token: string | null): TokenPayload | null {
    if (!token) return null;
    const dot = token.lastIndexOf('.');
    if (dot < 0) return null;
    const body = token.slice(0, dot);
    const mac = token.slice(dot + 1);
    const expected = createHmac('sha256', this.secret).update(body).digest('base64url');
    const a = Buffer.from(mac);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
    try {
      const parsed = tokenPayloadSchema.safeParse(
        JSON.parse(Buffer.from(body, 'base64url').toString('utf8')),
      );
      if (!parsed.success) return null;
      const payload = parsed.data;
      if (payload.exp * 1000 < Date.now()) return null;
      return payload;
    } catch {
      return null;
    }
  }

  write(key: string, bytes: Buffer, contentType: string): Promise<void> {
    return this.blobs.write(key, bytes, contentType);
  }

  read(key: string): Promise<{ bytes: Buffer; contentType: string } | null> {
    return this.blobs.read(key);
  }
}

/** {@link SignedRouteFileStorage} over local disk under `dir`. */
export class LocalFileStorage extends SignedRouteFileStorage {
  constructor(dir: string, baseUrl: string, secret: string) {
    super(new DiskBlobStore(dir), baseUrl, secret);
  }
}

/** The body when it is exactly `size` bytes; null otherwise. Stops reading once it passes `size`. */
async function readExactly(request: Request, size: number): Promise<Buffer | null> {
  const declared = request.headers.get('content-length');
  if (declared !== null && Number(declared) !== size) return null;
  const chunks: Uint8Array[] = [];
  let length = 0;
  if (request.body) {
    for await (const chunk of request.body as unknown as AsyncIterable<Uint8Array>) {
      length += chunk.byteLength;
      if (length > size) return null;
      chunks.push(chunk);
    }
  }
  return length === size ? Buffer.concat(chunks, length) : null;
}

/**
 * Build a `fetch`-style handler for `${ROUTE_PREFIX}` PUT/GET. The Node
 * entrypoint mounts it so signed upload/download URLs resolve.
 */
export function createFileRouteHandler(storage: SignedRouteFileStorage) {
  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const payload = storage.verify(url.searchParams.get('token'));
    if (!payload) {
      return Response.json({ ok: false, error: { code: 'forbidden', message: 'Invalid or expired token' } }, { status: 403 });
    }

    try {
      if (request.method === 'PUT' && payload.op === 'put') {
        // The token binds the upload's exact size and content type.
        const contentType = request.headers.get('content-type') ?? 'application/octet-stream';
        if (payload.type !== undefined && contentType !== payload.type) {
          return Response.json({ ok: false, error: { code: 'content_type_mismatch', message: 'Content-Type does not match the upload' } }, { status: 400 });
        }
        const bytes = payload.size === undefined ? Buffer.from(await request.arrayBuffer()) : await readExactly(request, payload.size);
        if (!bytes) {
          return Response.json({ ok: false, error: { code: 'size_mismatch', message: 'Body size does not match the upload' } }, { status: 400 });
        }
        await storage.write(payload.key, bytes, contentType);
        return Response.json({ ok: true });
      }
      if (request.method === 'GET' && payload.op === 'get') {
        const file = await storage.read(payload.key);
        if (!file) {
          return Response.json({ ok: false, error: { code: 'not_found', message: 'File not found' } }, { status: 404 });
        }
        const headers: Record<string, string> = {
          'content-type': file.contentType,
          // Never let a browser sniff another type; sandbox and force download
          // for any document type that can run active content.
          'x-content-type-options': 'nosniff',
        };
        if (ACTIVE_CONTENT_TYPE.test(file.contentType)) {
          headers['content-security-policy'] = 'sandbox';
          headers['content-disposition'] = 'attachment';
        }
        return new Response(new Uint8Array(file.bytes), { status: 200, headers });
      }
    } catch (err) {
      const e = err as { status?: number; message?: string };
      return Response.json({ ok: false, error: { code: 'file_error', message: e.message ?? 'error' } }, { status: e.status ?? 500 });
    }

    return Response.json({ ok: false, error: { code: 'method_not_allowed', message: 'Token/method mismatch' } }, { status: 405 });
  };
}

export const FILE_ROUTE_PREFIX = ROUTE_PREFIX;
