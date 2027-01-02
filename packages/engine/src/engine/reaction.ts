import { eq, and } from 'drizzle-orm';
import type { getDb } from '../db/index.js';
import { reactions, messages, agents, channels } from '../db/tables.js';
import { generateId } from './snowflake.js';

type Db = ReturnType<typeof getDb>;

function isUniqueConstraintViolation(err: unknown): boolean {
  const candidate = err as { code?: string; message?: string };
  if (
    candidate.code === 'SQLITE_CONSTRAINT'
    || candidate.code === 'SQLITE_CONSTRAINT_UNIQUE'
    || (candidate.message?.includes('UNIQUE constraint failed') ?? false)
  ) {
    return true;
  }
  // PostgreSQL: drizzle wraps the driver error, so walk `.cause` for the SQLSTATE.
  const seen = new Set<unknown>();
  let current = err;
  while (current && typeof current === 'object' && !seen.has(current)) {
    seen.add(current);
    const entry = current as { code?: string; cause?: unknown };
    if (entry.code === '23505') return true;
    current = entry.cause;
  }
  return false;
}

export async function addReaction(
  db: Db,
  workspaceId: string,
  messageId: string,
  agentId: string,
  emoji: string,
) {
  // Verify message exists and belongs to workspace
  const [msg] = await db
    .select()
    .from(messages)
    .where(and(eq(messages.id, messageId), eq(messages.workspaceId, workspaceId)));
  if (!msg) return null;

  // Look up agent name and channel name
  const [agent] = await db.select().from(agents).where(eq(agents.id, agentId));
  const [ch] = await db.select({ name: channels.name }).from(channels).where(eq(channels.id, msg.channelId));

  try {
    const id = generateId();
    const [reaction] = await db
      .insert(reactions)
      .values({ id, messageId, agentId, emoji })
      .returning();

    return {
      id: reaction.id,
      message_id: reaction.messageId,
      channel_id: msg.channelId,
      channel_name: ch?.name,
      agent_name: agent?.name ?? 'unknown',
      emoji: reaction.emoji,
      created_at: reaction.createdAt.toISOString(),
    };
  } catch (err: unknown) {
    // Unique constraint violation — idempotent: return existing
    if (isUniqueConstraintViolation(err)) {
      const [existing] = await db
        .select()
        .from(reactions)
        .where(
          and(
            eq(reactions.messageId, messageId),
            eq(reactions.agentId, agentId),
            eq(reactions.emoji, emoji),
          ),
        );
      if (!existing) {
        throw err;
      }
      return {
        id: existing.id,
        message_id: existing.messageId,
        channel_id: msg.channelId,
        channel_name: ch?.name,
        agent_name: agent?.name ?? 'unknown',
        emoji: existing.emoji,
        created_at: existing.createdAt.toISOString(),
      };
    }
    throw err;
  }
}

export async function removeReaction(
  db: Db,
  workspaceId: string,
  messageId: string,
  agentId: string,
  emoji: string,
) {
  const [msg] = await db
    .select()
    .from(messages)
    .where(and(eq(messages.id, messageId), eq(messages.workspaceId, workspaceId)));
  if (!msg) return null;

  await db
    .delete(reactions)
    .where(
      and(
        eq(reactions.messageId, messageId),
        eq(reactions.agentId, agentId),
        eq(reactions.emoji, emoji),
      ),
    );
  return true;
}

export async function getReactions(db: Db, workspaceId: string, messageId: string) {
  const [msg] = await db
    .select()
    .from(messages)
    .where(and(eq(messages.id, messageId), eq(messages.workspaceId, workspaceId)));
  if (!msg) return null;

  const rows = await db
    .select({ emoji: reactions.emoji, agentName: agents.name })
    .from(reactions)
    .innerJoin(agents, eq(reactions.agentId, agents.id))
    .where(eq(reactions.messageId, messageId));

  // Aggregate by emoji
  const grouped = new Map<string, string[]>();
  for (const row of rows) {
    const agentNames = grouped.get(row.emoji) ?? [];
    agentNames.push(row.agentName);
    grouped.set(row.emoji, agentNames);
  }

  return Array.from(grouped).map(([emoji, agentNames]) => ({
    emoji,
    count: agentNames.length,
    agents: agentNames,
  }));
}
