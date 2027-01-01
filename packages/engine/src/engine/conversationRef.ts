import { and, eq } from 'drizzle-orm';
import type { getDb } from '../db/index.js';
import { channels, dmConversations } from '../db/tables.js';

/**
 * Where a message lives, stated by the server so no caller has to infer it
 * from an id's form or from which optional fields a route happens to send.
 *
 * `id` is the DM conversation id for a DM or group DM, and the channel id for
 * an ordinary channel. The backing channel of a DM is never a `channel`.
 */
export type ConversationKind = 'channel' | 'dm' | 'group_dm';
export type ConversationRef = { id: string; kind: ConversationKind };

export interface ConversationRefInput {
  /** The message's channel row id (a DM's backing channel for a DM message). */
  channelId?: string | null;
  /** `dm_conversations.id` for the channel, or null/undefined when the caller looked and found none. */
  conversationId?: string | null;
  /** `dm_conversations.dm_type`. */
  dmType?: string | null;
  /** `channels.channel_type`: 0 channel, 1 one-to-one DM, 2 group DM. */
  channelType?: number | null;
}

function dmKind(dmType: string | null | undefined, channelType: number | null | undefined): ConversationKind | undefined {
  if (dmType === 'group' || (dmType == null && channelType === 2)) return 'group_dm';
  if (dmType === '1:1' || (dmType == null && channelType === 1)) return 'dm';
  return undefined;
}

/**
 * The conversation a message lives in, or undefined when the caller cannot
 * say which kind it is. Pass `conversationId` only from a lookup of the
 * message's channel in `dm_conversations`: a missing one then means an
 * ordinary channel. A DM conversation whose type is unknown gets no value,
 * rather than a guessed one.
 */
export function conversationRef(input: ConversationRefInput): ConversationRef | undefined {
  if (input.conversationId) {
    const kind = dmKind(input.dmType, input.channelType);
    return kind ? { id: input.conversationId, kind } : undefined;
  }
  // A DM-backed channel row without its conversation: the id is not known here.
  if (input.channelType != null && input.channelType !== 0) return undefined;
  return input.channelId ? { id: input.channelId, kind: 'channel' } : undefined;
}

/** `conversationRef` as a spreadable `conversation` field, absent when unknown. */
export function conversationField(input: ConversationRefInput): { conversation?: ConversationRef } {
  const conversation = conversationRef(input);
  return conversation ? { conversation } : {};
}

/**
 * What `conversationRef` needs for every message of one channel, read in one
 * statement: the channel's type and, for a DM-backed channel, its conversation.
 * A caller that serves many messages of the channel reads this once. An
 * unknown channel gives an empty input, so no `conversation` is sent.
 */
export async function fetchChannelConversation(
  db: ReturnType<typeof getDb>,
  workspaceId: string,
  channelId: string,
): Promise<ConversationRefInput> {
  const [row] = await db
    .select({
      channelId: channels.id,
      channelType: channels.channelType,
      conversationId: dmConversations.id,
      dmType: dmConversations.dmType,
    })
    .from(channels)
    .leftJoin(dmConversations, eq(dmConversations.channelId, channels.id))
    .where(and(eq(channels.id, channelId), eq(channels.workspaceId, workspaceId)))
    .limit(1);
  return row ?? {};
}
