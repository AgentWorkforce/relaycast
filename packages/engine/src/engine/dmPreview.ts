import { inArray, sql } from 'drizzle-orm';
import type { getDb } from '../db/index.js';
import * as sqlx from '../db/sqlx.js';
import { dmConversations } from '../db/tables.js';
import { queryInChunks } from '../lib/queryChunks.js';

/** Preview the latest message in each conversation, including the caller's own messages. */
export async function latestDmMessageIds(db: ReturnType<typeof getDb>, conversationIds: string[]): Promise<string[]> {
  // Newest by numeric snowflake order (length, then text): one
  // idx_messages_channel_length_id seek per conversation.
  const latestMessageIds = await queryInChunks(conversationIds, (ids) => db
    .select({
      lastId: sql<string | null>`(
        SELECT m.id FROM messages m WHERE m.channel_id = dm_conversations.channel_id
        ORDER BY length(m.id) DESC, ${sqlx.binaryText(db, sql`m.id`)} DESC LIMIT 1
      )`,
    })
    .from(dmConversations)
    .where(inArray(dmConversations.id, ids)));

  return latestMessageIds.flatMap((row) => row.lastId ?? []);
}
