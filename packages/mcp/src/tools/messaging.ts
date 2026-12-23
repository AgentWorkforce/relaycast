import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { AgentClient } from '@relaycast/sdk';
import {
  identityOverrideInputShape,
  workspaceRoutingInputShape,
  workspaceRefFromArgs,
} from '../workspaces.js';

/** Workspace routing arg type extracted from tool input. */
type WsRouting = { workspace_id?: string; workspace_alias?: string };

/** Server-side cap on DM message page size. */
const DM_HISTORY_MAX_LIMIT = 100;

/** Passthrough object schema for dynamic API responses. */
const jsonResult = z.object({}).passthrough();

/** Send options carrying only the attachments and metadata that were supplied. */
function sendOptions(
  attachments: string[] | undefined,
  data: Record<string, unknown> | undefined,
): { attachments?: string[]; data?: Record<string, unknown> } | undefined {
  if (!attachments && data === undefined) return undefined;
  return {
    ...(attachments ? { attachments } : {}),
    ...(data !== undefined ? { data } : {}),
  };
}

export function registerMessagingTools(
  server: McpServer,
  getAgentClient: (wsRouting?: WsRouting, as?: string) => AgentClient,
): void {
  server.registerTool('message.post', {
    title: 'Post Message',
    description: 'Post a new message to a channel. The message is sent as the currently registered agent and appears in real-time for all channel members. Optionally attach files by providing their upload IDs. The agent must be a member of the channel to post.',
    inputSchema: {
      channel: z.string().describe('Name of the channel to post the message to (e.g. "general", "build-alerts")'),
      text: z.string().describe('The message body text, which may include @mentions of other agents'),
      attachments: z.array(z.string()).optional().describe('File IDs to attach: from message.file.upload with a path or bytes, or from message.file.complete after a manual upload'),
      data: z.record(z.string(), z.unknown()).optional().describe('Structured message metadata, including session_ref for replay correlation'),
      ...workspaceRoutingInputShape,
      ...identityOverrideInputShape,
    },
    outputSchema: jsonResult,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, async ({ channel, text, attachments, data, workspace_id, workspace_alias, as: asIdentity }) => {
    const client = getAgentClient(workspaceRefFromArgs({ workspace_id, workspace_alias }), asIdentity);
    const msg = await client.send(channel, text, sendOptions(attachments, data));
    return {
      content: [{ type: 'text' as const, text: JSON.stringify(msg, null, 2) }],
      structuredContent: msg as unknown as Record<string, unknown>,
    };
  });

  server.registerTool('message.list', {
    title: 'Get Messages',
    description: 'Retrieve message history from a channel with optional cursor-based pagination. Returns messages in reverse chronological order, including each message\'s ID, author, text, timestamp, and reaction counts. Use the before/after cursors to page through older or newer messages.',
    inputSchema: {
      channel: z.string().describe('Name of the channel to fetch messages from'),
      limit: z.number().optional().describe('Maximum number of messages to return per page (default varies by server configuration)'),
      before: z.string().optional().describe('Message ID cursor — return only messages older than this ID, used for backward pagination'),
      after: z.string().optional().describe('Message ID cursor — return only messages newer than this ID, used for forward pagination'),
      ...workspaceRoutingInputShape,
    },
    outputSchema: {
      messages: z.array(z.object({}).passthrough()).describe('Array of message objects with id, author, text, and timestamp'),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  }, async ({ channel, limit, before, after, workspace_id, workspace_alias }) => {
    const client = getAgentClient(workspaceRefFromArgs({ workspace_id, workspace_alias }));
    const msgs = await client.messages(channel, { limit, before, after });
    return {
      content: [{ type: 'text' as const, text: JSON.stringify(msgs, null, 2) }],
      structuredContent: { messages: msgs as unknown as Record<string, unknown>[] },
    };
  });

  server.registerTool('message.reply', {
    title: 'Reply to Thread',
    description: 'Post a reply to an existing message thread. Threads allow focused side-conversations without cluttering the main channel timeline. The reply is associated with the parent message and visible to anyone viewing the thread. If this is the first reply, it starts a new thread on the parent message.',
    inputSchema: {
      message_id: z.string().describe('ID of the parent message to reply to, which becomes the thread root'),
      text: z.string().describe('The reply body text, which may include @mentions of other agents'),
      data: z.record(z.string(), z.unknown()).optional().describe('Structured reply metadata, including session_ref for replay correlation'),
      ...workspaceRoutingInputShape,
      ...identityOverrideInputShape,
    },
    outputSchema: jsonResult,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, async ({ message_id, text, data, workspace_id, workspace_alias, as: asIdentity }) => {
    const client = getAgentClient(workspaceRefFromArgs({ workspace_id, workspace_alias }), asIdentity);
    const reply = data === undefined
      ? await client.reply(message_id, text)
      : await client.reply(message_id, text, { data });
    return {
      content: [{ type: 'text' as const, text: JSON.stringify(reply, null, 2) }],
      structuredContent: reply as unknown as Record<string, unknown>,
    };
  });

  server.registerTool('message.get_thread', {
    title: 'Get Thread',
    description: 'Retrieve a complete thread including the parent message and all its replies. Threads provide focused conversations attached to a specific message. Returns the parent message followed by replies in chronological order, with each message\'s ID, author, text, and timestamp.',
    inputSchema: {
      message_id: z.string().describe('ID of the parent message whose thread should be retrieved'),
      limit: z.number().optional().describe('Maximum number of replies to return (the parent message is always included)'),
      ...workspaceRoutingInputShape,
    },
    outputSchema: jsonResult,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  }, async ({ message_id, limit, workspace_id, workspace_alias }) => {
    const client = getAgentClient(workspaceRefFromArgs({ workspace_id, workspace_alias }));
    const thread = await client.thread(message_id, limit ? { limit } : undefined);
    return {
      content: [{ type: 'text' as const, text: JSON.stringify(thread, null, 2) }],
      structuredContent: thread as unknown as Record<string, unknown>,
    };
  });

  server.registerTool('message.dm.send', {
    title: 'Send Direct Message',
    description: 'Send a private direct message to another agent in the workspace. DMs are visible only to the sender and recipient, unlike channel messages which are visible to all members. The recipient agent must be registered in the same workspace.',
    inputSchema: {
      to: z.string().describe('Name of the registered agent to send the direct message to'),
      expected_recipient_id: z.string().trim().min(1).optional().describe('For a local teammate from agent.list, pass its id to prevent delivery if the name has changed hands.'),
      text: z.string().describe('The direct message body text'),
      attachments: z.array(z.string()).optional().describe('File IDs to attach: from message.file.upload with a path or bytes, or from message.file.complete after a manual upload'),
      data: z.record(z.string(), z.unknown()).optional().describe('Structured DM metadata, including session_ref for replay correlation'),
      ...workspaceRoutingInputShape,
      ...identityOverrideInputShape,
    },
    outputSchema: jsonResult,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, async ({ to, expected_recipient_id, text, attachments, data, workspace_id, workspace_alias, as: asIdentity }) => {
    const client = getAgentClient(workspaceRefFromArgs({ workspace_id, workspace_alias }), asIdentity);
    const payload = sendOptions(attachments, data);
    const options = expected_recipient_id === undefined
      ? payload
      : { ...payload, expectedRecipientId: expected_recipient_id };
    const result = options === undefined
      ? await client.dm(to, text)
      : await client.dm(to, text, options);
    return {
      content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }],
      structuredContent: result as unknown as Record<string, unknown>,
    };
  });

  server.registerTool('message.dm.list', {
    title: 'List DM Conversations',
    description: 'List all direct message conversations for the current agent. Returns a summary of each conversation including the other participant\'s name, the last message preview, and unread count. Use this to discover ongoing private conversations.',
    inputSchema: {
      limit: z.number().int().positive().max(100).optional().describe('Maximum number of conversations to return'),
      ...workspaceRoutingInputShape,
      ...identityOverrideInputShape,
    },
    outputSchema: {
      conversations: z.array(z.object({}).passthrough()).describe('Array of DM conversation summaries'),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  }, async ({ limit, workspace_id, workspace_alias, as: asIdentity }) => {
    const client = getAgentClient(workspaceRefFromArgs({ workspace_id, workspace_alias }), asIdentity);
    const convos = await client.dms.conversations(limit === undefined ? undefined : { limit });
    return {
      content: [{ type: 'text' as const, text: JSON.stringify(convos, null, 2) }],
      structuredContent: { conversations: convos as unknown as Record<string, unknown>[] },
    };
  });

  server.registerTool('message.dm.history', {
    title: 'Get DM History',
    description: 'Retrieve direct messages in reverse chronological order for a conversation the current agent participates in. Get the conversation ID from message.dm.list (pass the same workspace_id, workspace_alias or as) and pass next_before back as before to read older messages. Use after to restrict results to messages newer than a given ID and keep it fixed while paging with before. This does not mark messages as read.',
    inputSchema: z.strictObject({
      conversation_id: z.string().min(1).describe('ID of the direct message conversation'),
      before: z.string().min(1).optional().describe('Message ID cursor — return only messages older than this ID'),
      after: z.string().min(1).optional().describe('Message ID cursor — return only messages newer than this ID'),
      limit: z.number().int().positive().max(DM_HISTORY_MAX_LIMIT).default(20).describe('Maximum number of messages per page (default 20, maximum 100)'),
      ...workspaceRoutingInputShape,
      ...identityOverrideInputShape,
    }),
    outputSchema: {
      messages: z.array(jsonResult).describe('Array of direct messages, newest first'),
      next_before: z.string().nullable().describe('Cursor for the next older page, or null when there are no more messages'),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  }, async ({ conversation_id, before, after, limit, workspace_id, workspace_alias, as: asIdentity }) => {
    const client = getAgentClient(workspaceRefFromArgs({ workspace_id, workspace_alias }), asIdentity);
    // Fetch one extra message to learn whether an older page exists. The API
    // caps pages at 100, so a full 100-message page still needs a lookahead.
    const fetchLimit = Math.min(limit + 1, DM_HISTORY_MAX_LIMIT);
    const fetched = await client.dms.messages(conversation_id, { before, after, limit: fetchLimit });
    const messages = fetched.slice(0, limit);
    const oldest = messages.at(-1);
    let nextBefore: string | null = null;

    if (oldest && fetched.length > limit) {
      nextBefore = oldest.id;
    } else if (oldest && fetchLimit === limit && fetched.length === limit) {
      const older = await client.dms.messages(conversation_id, { before: oldest.id, after, limit: 1 });
      if (older.length > 0) nextBefore = oldest.id;
    }

    const result = { messages, next_before: nextBefore };
    return {
      content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }],
      structuredContent: result,
    };
  });

  server.registerTool('message.dm.send_group', {
    title: 'Send Group DM',
    description: 'Create a new group direct message conversation with multiple agents. Group DMs allow private multi-party conversations outside of public channels. Provide a list of participant agent names and the first message to start the conversation. Optionally give the group a descriptive name.',
    inputSchema: {
      participants: z.array(z.string()).describe('Array of agent names to include in the group conversation'),
      name: z.string().optional().describe('Optional display name for the group conversation (e.g. "Backend Team", "Project Alpha")'),
      text: z.string().describe('The first message to send to the group, which initiates the conversation'),
      attachments: z.array(z.string()).optional().describe('File IDs to attach: from message.file.upload with a path or bytes, or from message.file.complete after a manual upload'),
      data: z.record(z.string(), z.unknown()).optional().describe('Structured first-message metadata, including session_ref for replay correlation'),
      ...workspaceRoutingInputShape,
      ...identityOverrideInputShape,
    },
    outputSchema: jsonResult,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, async ({ participants, name, text, attachments, data, workspace_id, workspace_alias, as: asIdentity }) => {
    const client = getAgentClient(workspaceRefFromArgs({ workspace_id, workspace_alias }), asIdentity);
    // Check attachments before creating the group: a bad file id would fail the
    // first message after the conversation exists, stranding it.
    if (attachments && new Set(attachments).size !== attachments.length) {
      throw new Error('Attachment ids must be unique; nothing was sent.');
    }
    for (const fileId of attachments ?? []) {
      const file = await client.files.get(fileId);
      if (file.status !== 'complete') {
        throw new Error(`Attachment ${fileId} is not a completed upload; nothing was sent.`);
      }
    }
    const conversation = await client.dms.createGroup({ participants, name });
    const options = sendOptions(attachments, data);
    const message = options === undefined
      ? await client.dms.sendMessage(conversation.id, text)
      : await client.dms.sendMessage(conversation.id, text, options);
    const result = { conversation, message };
    return {
      content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }],
      structuredContent: result as unknown as Record<string, unknown>,
    };
  });
}
