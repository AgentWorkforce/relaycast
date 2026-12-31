import { conversationField } from '../../engine/conversationRef.js';
import { eq, and, sql } from 'drizzle-orm';
import type { EngineDb } from '../../ports/database.js';
import type { SearchIndex, MessageSearchQuery, MessageSearchResult } from '../../ports/search.js';
import { agents, channels } from '../../db/tables.js';
import { buildFtsQuery } from '../../engine/searchQuery.js';
import * as sqlx from '../../db/sqlx.js';
import { messageMentionIndexReady } from '../../engine/inbox.js';

/**
 * The search query restricted to one workspace on messages_mention_fts. Both
 * indexes tokenize with unicode61, so `body : (q)` matches the same rows as
 * messages_fts `MATCH q`. FTS5 strings escape `"` by doubling it.
 */
export function workspaceFtsMatch(workspaceId: string, ftsQuery: string): string {
  return `workspace_id : "${workspaceId.replace(/"/g, '""')}" AND body : (${ftsQuery})`;
}

/** Shared FTS5 implementation for the existing SQLite/D1/actor database handles. */
export class SqliteSearchIndex implements SearchIndex {
  constructor(private readonly db: EngineDb) {}

  async searchMessages({ workspaceId, ...opts }: MessageSearchQuery): Promise<MessageSearchResult[]> {
    const db = this.db;
    const limit = Math.min(Math.max(opts.limit || 20, 1), 100);

    const ftsQuery = buildFtsQuery(opts.q);
    if (!ftsQuery) return [];

    // Resolve optional filters to IDs
    let channelId: string | undefined;
    if (opts.channel) {
      const [ch] = await db
        .select()
        .from(channels)
        .where(and(eq(channels.workspaceId, workspaceId), eq(channels.name, opts.channel)));
      // A requested channel filter that resolves to nothing must yield no results,
      // not silently fall through to an unfiltered search.
      if (!ch) return [];
      channelId = ch.id;
    }

    let agentId: string | undefined;
    if (opts.from) {
      const [agent] = await db
        .select()
        .from(agents)
        .where(and(eq(agents.workspaceId, workspaceId), eq(agents.name, opts.from)));
      if (!agent) return [];
      agentId = agent.id;
    }

    // messages_fts has no workspace column, so its MATCH yields every tenant's
    // hits. Once messages_mention_fts (which indexes workspace_id) is fully
    // backfilled, its workspace-scoped MATCH is materialized once as the
    // candidate rowid set. The unary `+` keeps that set out of messages_fts's
    // xBestIndex: pushed down as `rowid IN`, FTS5 re-runs the whole query
    // (bm25 IDF scans included) once per candidate. As a plain filter, foreign
    // hits are dropped while still in the doclist, before any messages read or
    // bm25 call. Rank still comes from messages_fts: bm25 over the mention
    // index counts workspace_id tokens in document length and would reorder.
    const workspaceMatch = await messageMentionIndexReady(db)
      ? workspaceFtsMatch(workspaceId, ftsQuery)
      : null;

    // Build the FTS5 query with parameterized SQL.
    // bm25() returns negative values where more negative = more relevant,
    // so ORDER BY rank ASC gives best results first.
    const rows = await sqlx.all<{
      workspace_id: string;
      id: string;
      channel_id: string;
      channel_name: string;
      channel_type: number;
      conversation_id: string | null;
      agent_id: string;
      agent_name: string | null;
      body: string;
      created_at: number;
      rank: number;
    }>(db, sql`
      SELECT m.workspace_id, m.id, m.channel_id, c.name AS channel_name, c.channel_type, dc.id AS conversation_id, m.agent_id, a.name AS agent_name, m.body, m.created_at,
             bm25(messages_fts) AS rank
      FROM messages_fts fts
      JOIN messages m ON m.rowid = fts.rowid
      JOIN channels c ON c.id = m.channel_id
      LEFT JOIN dm_conversations dc ON dc.channel_id = c.id
      LEFT JOIN agents a ON a.id = m.agent_id
      WHERE messages_fts MATCH ${ftsQuery}
        ${workspaceMatch ? sql`AND +fts.rowid IN (SELECT rowid FROM messages_mention_fts WHERE messages_mention_fts MATCH ${workspaceMatch})` : sql``}
        AND m.workspace_id = ${workspaceId}
        ${channelId ? sql`AND m.channel_id = ${channelId}` : sql``}
        ${agentId ? sql`AND m.agent_id = ${agentId}` : sql``}
        ${opts.before ? sql`AND m.id < ${opts.before}` : sql``}
        ${opts.after ? sql`AND m.id > ${opts.after}` : sql``}
      ORDER BY rank, m.id DESC
      LIMIT ${limit}
    `);

    return rows.map((row) => ({
      workspace_id: row.workspace_id,
      id: row.id,
      channel_id: row.channel_id,
      channel_name: row.channel_name || 'unknown',
      channel_type: row.channel_type,
      conversation_id: row.conversation_id,
      ...conversationField({ channelId: row.channel_id, conversationId: row.conversation_id, channelType: row.channel_type }),
      agent_id: row.agent_id,
      agent_name: row.agent_name || 'unknown',
      text: row.body,
      created_at: new Date(row.created_at * 1000).toISOString(),
      relevance_score: row.rank,
    }));
  }
}
