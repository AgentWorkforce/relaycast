import { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../env.js';
import { requireAuth, requireAgentToken, requireWorkspaceRead, requireWorkspaceKey } from '../middleware/auth.js';
import { hideDmChannelFromOutsiders } from '../middleware/dmAccess.js';
import { agentDmAccessForChannelName } from '../engine/dmAccess.js';
import { filterMessageableAgents, messagingPolicyActive } from '../engine/messagingPolicy.js';
import { rateLimit } from '../middleware/rateLimit.js';
import * as channelEngine from '../engine/channel.js';
import { fanoutToChannel, fanoutToWorkspace } from './fanout.js';
import { runInBackground } from './background.js';
import { sendWebhookEvent } from './webhookOutbox.js';
import { emitServerEvent } from '../lib/serverTelemetry.js';
import { errorResponse } from '../lib/httpError.js';
import {
  getChannelObserverResource,
  getObserverTokenFromContext,
  observerAllowsAgent,
  observerAllowsChannel,
  type ObserverToken,
} from '../engine/observerToken.js';
import {
  jsonCreated,
  jsonError,
  jsonNoContent,
  jsonNotFound,
  jsonOk,
  parseJsonBody,
} from '../lib/httpResponse.js';

export const channelRoutes = new Hono<AppEnv>();

const createChannelSchema = z.object({
  name: z.string().min(1),
  topic: z.string().nullable().optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});

const updateChannelSchema = z.object({
  topic: z.string().nullable().optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});

const updateChannelTopicSchema = z.object({
  topic: z.string(),
});

const inviteChannelSchema = z.object({
  agent_name: z.string().min(1),
});

function channelNotFound(c: Parameters<typeof jsonNotFound>[0], name: string) {
  return jsonNotFound(c, 'channel_not_found', `Channel "${name}" not found`);
}

function observerChannelAllowed(
  observer: ObserverToken | undefined,
  channel: { id?: string | null; name?: string | null; channel_type?: number | null; channelType?: number | null },
) {
  return observerAllowsChannel(observer, channel);
}

// POST /v1/channels - create channel
channelRoutes.post(
  '/channels',
  requireAuth,
  rateLimit,
  async (c) => {
    try {
      const db = c.get('db');
      const workspace = c.get('workspace');
      const agent = c.get('agent');
      const parsed = await parseJsonBody(c, createChannelSchema, 'name is required');
      if (!parsed.ok) {
        return parsed.response;
      }
      const { name, topic, metadata } = parsed.data;

      const result = await channelEngine.createChannel(
        db,
        workspace.id,
        { name, topic: topic ?? undefined, metadata },
        agent?.id,
      );

      // Workspace-wide fanout so all online agents learn about the new channel.
      const eventData = { ...result, channel_name: result.name };
      runInBackground(c, fanoutToWorkspace(c, 'channel.created', eventData), 'fanout channel.created');

      await sendWebhookEvent(c, {
        type: 'channel.created',
        workspaceId: workspace.id,
        data: { ...result, created_by_name: agent?.name },
      });
      emitServerEvent(c, workspace.id, 'channel.created', {
        channel_id: result.id,
        channel_name: result.name,
      });

      return jsonCreated(c, result);
    } catch (err: unknown) {
      return errorResponse(c, err);
    }
  },
);

// GET /v1/channels - list channels
channelRoutes.get(
  '/channels',
  requireWorkspaceRead('channels:read'),
  rateLimit,
  async (c) => {
    try {
      const db = c.get('db');
      const workspace = c.get('workspace');
      const includeArchived = c.req.query('include_archived') === 'true';
      const observer = getObserverTokenFromContext(c);
      const channels = await channelEngine.listChannels(
        db,
        workspace.id,
        includeArchived,
      );
      return jsonOk(c, channels.filter((channel) => observerChannelAllowed(observer, channel)));
    } catch (err: unknown) {
      return errorResponse(c, err);
    }
  },
);

// GET /v1/channels/:name - get channel with members
channelRoutes.get(
  '/channels/:name',
  requireWorkspaceRead('channels:read'),
  hideDmChannelFromOutsiders(),
  rateLimit,
  async (c) => {
    try {
      const db = c.get('db');
      const workspace = c.get('workspace');
      const name = c.req.param('name');
      const observer = getObserverTokenFromContext(c);
      if (observer) {
        const resource = await getChannelObserverResource(db, workspace.id, name);
        if (!resource || !observerChannelAllowed(observer, resource)) {
          return channelNotFound(c, name);
        }
      }
      const channel = await channelEngine.getChannel(db, workspace.id, name);
      if (!channel) return channelNotFound(c, name);
      if (observer) {
        const visibleMembers = channel.members.filter((m) => observerAllowsAgent(observer, m.agent_id));
        return jsonOk(c, { ...channel, members: visibleMembers, member_count: visibleMembers.length });
      }
      return jsonOk(c, channel);
    } catch (err: unknown) {
      return errorResponse(c, err);
    }
  },
);

// PATCH /v1/channels/:name - update channel
channelRoutes.patch(
  '/channels/:name',
  requireAuth,
  hideDmChannelFromOutsiders(),
  rateLimit,
  async (c) => {
    try {
      const db = c.get('db');
      const workspace = c.get('workspace');
      const name = c.req.param('name');
      const parsed = await parseJsonBody(c, updateChannelSchema, 'invalid channel update body');
      if (!parsed.ok) {
        return parsed.response;
      }
      const body = parsed.data;
      const updated = await channelEngine.updateChannel(
        db,
        workspace.id,
        name,
        body,
      );
      if (!updated) {
        return channelNotFound(c, name);
      }

      const eventData = { ...updated, channel_name: updated.name };
      runInBackground(c, fanoutToChannel(c, updated.id, 'channel.updated', eventData), 'fanout channel.updated');
      await sendWebhookEvent(c, {
        type: 'channel.updated',
        workspaceId: workspace.id,
        data: { ...updated, channel_name: name },
      });
      emitServerEvent(c, workspace.id, 'channel.updated', {
        channel_id: updated.id,
        channel_name: updated.name,
      });

      return jsonOk(c, updated);
    } catch (err: unknown) {
      return errorResponse(c, err);
    }
  },
);

// PATCH /v1/channels/:name/topic - set channel topic
// Alias for PATCH /v1/channels/:name with { topic }, kept for backwards compatibility.
channelRoutes.patch(
  '/channels/:name/topic',
  requireAuth,
  hideDmChannelFromOutsiders(),
  rateLimit,
  async (c) => {
    try {
      const db = c.get('db');
      const workspace = c.get('workspace');
      const name = c.req.param('name');
      const parsed = await parseJsonBody(c, updateChannelTopicSchema, 'topic is required');
      if (!parsed.ok) {
        return parsed.response;
      }
      const { topic } = parsed.data;

      const updated = await channelEngine.updateChannel(
        db,
        workspace.id,
        name,
        { topic },
      );
      if (!updated) {
        return channelNotFound(c, name);
      }

      const eventData = { ...updated, channel_name: name };
      runInBackground(c, fanoutToChannel(c, updated.id, 'channel.updated', eventData), 'fanout channel.updated topic');
      await sendWebhookEvent(c, {
        type: 'channel.updated',
        workspaceId: workspace.id,
        data: { ...updated, channel_name: name },
      });
      emitServerEvent(c, workspace.id, 'channel.topic.updated', {
        channel_id: updated.id,
        channel_name: updated.name,
      });

      return jsonOk(c, updated);
    } catch (err: unknown) {
      return errorResponse(c, err);
    }
  },
);

// DELETE /v1/channels/:name - archive channel (soft delete)
channelRoutes.delete(
  '/channels/:name',
  requireAuth,
  hideDmChannelFromOutsiders(),
  rateLimit,
  async (c) => {
    try {
      const db = c.get('db');
      const workspace = c.get('workspace');
      const name = c.req.param('name');
      const archived = await channelEngine.archiveChannel(
        db,
        workspace.id,
        name,
      );
      if (!archived) {
        return channelNotFound(c, name);
      }

      const channel = await channelEngine.getChannel(db, workspace.id, name);
      if (channel) {
        const eventData = { channel_name: name };
        runInBackground(c, fanoutToChannel(c, channel.id, 'channel.archived', eventData), 'fanout channel.archived');
      }
      await sendWebhookEvent(c, {
        type: 'channel.archived',
        workspaceId: workspace.id,
        data: { channel_name: name },
      });
      emitServerEvent(c, workspace.id, 'channel.archived', {
        channel_name: name,
      });

      return jsonNoContent(c);
    } catch (err: unknown) {
      return errorResponse(c, err);
    }
  },
);

// POST /v1/channels/:name/join - agent joins channel (agent token required)
channelRoutes.post(
  '/channels/:name/join',
  requireAgentToken,
  hideDmChannelFromOutsiders({ refuseParticipants: true }),
  rateLimit,
  async (c) => {
    try {
      const db = c.get('db');
      const workspace = c.get('workspace');
      const agent = c.get('agent');
      const name = c.req.param('name');
      const result = await channelEngine.joinChannel(
        db,
        workspace.id,
        name,
        agent!.id,
      );

      try {
        const channel = await channelEngine.getChannel(db, workspace.id, name);
        if (channel) {
          const eventData = { channel_name: name, agent_id: agent!.id, agent_name: agent!.name };
          runInBackground(c, fanoutToChannel(c, channel.id, 'member.joined', eventData), 'fanout member.joined');
        }
      } catch {
        // Ignore cache update failures
      }

      await sendWebhookEvent(c, {
        type: 'member.joined',
        workspaceId: workspace.id,
        data: { channel_name: name, agent_id: agent!.id, agent_name: agent!.name },
      });
      emitServerEvent(c, workspace.id, 'channel.joined', {
        channel_name: name,
        agent_id: agent!.id,
      });

      return jsonOk(c, result);
    } catch (err: unknown) {
      return errorResponse(c, err);
    }
  },
);

// POST /v1/channels/:name/leave - agent leaves channel (agent token required)
channelRoutes.post(
  '/channels/:name/leave',
  requireAgentToken,
  hideDmChannelFromOutsiders({ refuseParticipants: true }),
  rateLimit,
  async (c) => {
    try {
      const db = c.get('db');
      const workspace = c.get('workspace');
      const agent = c.get('agent');
      const name = c.req.param('name');
      await channelEngine.leaveChannel(
        db,
        workspace.id,
        name,
        agent!.id,
      );

      // Fanout before removing member so leaver receives event
      try {
        const channel = await channelEngine.getChannel(db, workspace.id, name);
        if (channel) {
          const eventData = { channel_name: name, agent_id: agent!.id, agent_name: agent!.name };
          runInBackground(c, fanoutToChannel(c, channel.id, 'member.left', eventData), 'fanout member.left');
        }
      } catch {
        // Ignore fanout failures
      }

      await sendWebhookEvent(c, {
        type: 'member.left',
        workspaceId: workspace.id,
        data: { channel_name: name, agent_id: agent!.id, agent_name: agent!.name },
      });
      emitServerEvent(c, workspace.id, 'channel.left', {
        channel_name: name,
        agent_id: agent!.id,
      });

      return jsonNoContent(c);
    } catch (err: unknown) {
      return errorResponse(c, err);
    }
  },
);

// GET /v1/channels/:name/members - list channel members
channelRoutes.get(
  '/channels/:name/members',
  requireWorkspaceRead('channels:read'),
  hideDmChannelFromOutsiders(),
  rateLimit,
  async (c) => {
    try {
      const db = c.get('db');
      const workspace = c.get('workspace');
      const name = c.req.param('name');
      const observer = getObserverTokenFromContext(c);
      if (observer) {
        const channel = await getChannelObserverResource(db, workspace.id, name);
        if (!channel || !observerChannelAllowed(observer, channel)) {
          return channelNotFound(c, name);
        }
      }
      const members = await channelEngine.getMembers(
        db,
        workspace.id,
        name,
      );
      const visibleMembers = observer
        ? members.filter((m) => observerAllowsAgent(observer, m.agent_id))
        : members;
      // Messaging policy: an agent caller sees the members of a DM-backed
      // channel it may message (ordinary channels are out of scope).
      const agent = c.get('agent');
      if (agent && await messagingPolicyActive(db, workspace.id)
        && await agentDmAccessForChannelName(db, workspace.id, agent.id, name) === 'participant') {
        return jsonOk(c, await filterMessageableAgents(db, workspace.id, agent.id, visibleMembers, (m) => m.agent_id, 'channel.members'));
      }
      return jsonOk(c, visibleMembers);
    } catch (err: unknown) {
      return errorResponse(c, err);
    }
  },
);

// POST /v1/channels/:name/invite - invite agent to channel
channelRoutes.post(
  '/channels/:name/invite',
  requireAuth,
  hideDmChannelFromOutsiders({ refuseParticipants: true }),
  rateLimit,
  async (c) => {
    try {
      const db = c.get('db');
      const workspace = c.get('workspace');
      const agent = c.get('agent');
      const name = c.req.param('name');
      const parsed = await parseJsonBody(c, inviteChannelSchema, 'agent_name is required');
      if (!parsed.ok) {
        return parsed.response;
      }
      const { agent_name: agentName } = parsed.data;

      // For invite, we need to know who's doing the inviting
      const inviterAgentId = agent?.id;
      if (!inviterAgentId) {
        return jsonError(c, 'agent_token_required', 'Agent token required to invite others', 403);
      }

      const result = await channelEngine.inviteAgent(
        db,
        workspace.id,
        name,
        inviterAgentId,
        agentName,
      );

      try {
        const members = await channelEngine.getMembers(db, workspace.id, name);
        const channel = await channelEngine.getChannel(db, workspace.id, name);
        if (channel) {
          const invitedMember = members.find((member) => member.agent_name === agentName);
          const eventData = { channel_name: name, agent_id: invitedMember?.agent_id, agent_name: agentName };
          runInBackground(c, fanoutToChannel(c, channel.id, 'member.joined', eventData), 'fanout member.invited');
        }
      } catch {
        // Ignore cache update failures
      }

      await sendWebhookEvent(c, {
        type: 'member.joined',
        workspaceId: workspace.id,
        data: { channel_name: name, agent_name: agentName, invited_by: agent?.name },
      });
      emitServerEvent(c, workspace.id, 'channel.invited', {
        channel_name: name,
        invited_agent_name: agentName,
      });

      return jsonOk(c, result);
    } catch (err: unknown) {
      return errorResponse(c, err);
    }
  },
);

// POST /v1/channels/:name/mute - mute channel (agent token required)
channelRoutes.post(
  '/channels/:name/mute',
  requireAgentToken,
  hideDmChannelFromOutsiders(),
  rateLimit,
  async (c) => {
    try {
      const db = c.get('db');
      const workspace = c.get('workspace');
      const agent = c.get('agent');
      const name = c.req.param('name');
      const result = await channelEngine.muteChannel(
        db,
        workspace.id,
        name,
        agent!.id,
      );

      try {
        const channel = await channelEngine.getChannel(db, workspace.id, name);
        if (channel) {
          const eventData = { channel_name: name, agent_id: agent!.id, agent_name: agent!.name };
          runInBackground(c, fanoutToChannel(c, channel.id, 'member.channel_muted', eventData), 'fanout member.channel_muted');
        }
      } catch {
        // Ignore cache update failures
      }

      await sendWebhookEvent(c, {
        type: 'member.channel_muted',
        workspaceId: workspace.id,
        data: { channel_name: name, agent_id: agent!.id, agent_name: agent!.name },
      });
      emitServerEvent(c, workspace.id, 'channel.muted', {
        channel_name: name,
        agent_id: agent!.id,
      });

      return jsonOk(c, result);
    } catch (err: unknown) {
      return errorResponse(c, err);
    }
  },
);

// POST /v1/channels/:name/unmute - unmute channel (agent token required)
channelRoutes.post(
  '/channels/:name/unmute',
  requireAgentToken,
  hideDmChannelFromOutsiders(),
  rateLimit,
  async (c) => {
    try {
      const db = c.get('db');
      const workspace = c.get('workspace');
      const agent = c.get('agent');
      const name = c.req.param('name');
      const result = await channelEngine.unmuteChannel(
        db,
        workspace.id,
        name,
        agent!.id,
      );

      try {
        const channel = await channelEngine.getChannel(db, workspace.id, name);
        if (channel) {
          const eventData = { channel_name: name, agent_id: agent!.id, agent_name: agent!.name };
          runInBackground(c, fanoutToChannel(c, channel.id, 'member.channel_unmuted', eventData), 'fanout member.channel_unmuted');
        }
      } catch {
        // Ignore cache update failures
      }

      await sendWebhookEvent(c, {
        type: 'member.channel_unmuted',
        workspaceId: workspace.id,
        data: { channel_name: name, agent_id: agent!.id, agent_name: agent!.name },
      });
      emitServerEvent(c, workspace.id, 'channel.unmuted', {
        channel_name: name,
        agent_id: agent!.id,
      });

      return jsonOk(c, result);
    } catch (err: unknown) {
      return errorResponse(c, err);
    }
  },
);

// Workspace owners provision routing without rotating or borrowing the recipient's token.
channelRoutes.post('/agents/:name/subscription-channel', requireWorkspaceKey, rateLimit, async (c) => {
  try {
    return jsonOk(c, await channelEngine.ensureAgentSubscriptionChannel(c.get('db'), c.get('workspace').id, c.req.param('name')));
  } catch (err: unknown) {
    return errorResponse(c, err);
  }
});
