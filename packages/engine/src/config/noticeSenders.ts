import { z } from 'zod';
import { constantTimeEqual } from '../lib/crypto.js';

const id = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const secret = z.string().regex(/^pns_live_[A-Za-z0-9_-]{32,128}$/);
const entry = z.object({ workspaceId: id, producerId: id, secret }).strict();
const entries = z.array(entry).max(4096);

export type NoticeSender = z.infer<typeof entry>;

export function validateNoticeSenders(value: readonly NoticeSender[] | undefined, admin?: string) {
  if (value === undefined) return;
  const parsed = entries.safeParse(value);
  if (!parsed.success || new Set(parsed.data.map(row => row.secret)).size !== parsed.data.length ||
      parsed.data.some(row => row.secret === admin)) {
    throw new Error('Invalid noticeSenders configuration. Each credential must be dedicated to one producer and workspace.');
  }
  return parsed.data;
}

export function parseNoticeSenders(raw: string, admin?: string): NoticeSender[] {
  try {
    const rows = z.array(z.object({ workspace_id: id, producer_id: id, secret }).strict()).max(4096)
      .parse(JSON.parse(raw));
    return validateNoticeSenders(rows.map(row => ({
      workspaceId: row.workspace_id, producerId: row.producer_id, secret: row.secret,
    })), admin) ?? [];
  } catch {
    // Neither a JSON parse error nor a schema error may expose credentials.
    throw new Error('Invalid private notice sender configuration');
  }
}

export async function authorizeNoticeSender(
  senders: readonly NoticeSender[], workspaceId: string, authorization: string,
): Promise<NoticeSender | undefined> {
  const candidates = senders.filter(entry => entry.workspaceId === workspaceId);
  const token = authorization.startsWith('Bearer ') ? authorization.slice(7) : '';
  const matches = await Promise.all(candidates.map(entry => constantTimeEqual(token, entry.secret)));
  return candidates[matches.indexOf(true)];
}
