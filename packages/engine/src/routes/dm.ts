import { captureSenderBody, senderQualification } from '../middleware/senderBody.js';
import { assertNoProtectedSenderClaim, protectedSenderSend } from '../engine/senderIncarnation.js';
import { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../env.js';
import { requireAgentToken } from '../middleware/auth.js';
import { rateLimit } from '../middleware/rateLimit.js';
import { admitMessage, assertMessageAdmitted } from '../middleware/admission.js';
import { jsonIdempotentOk, parseIdempotencyKey, runIdempotent } from '../middleware/idempotency.js';
import { sha256Hex } from '../lib/crypto.js';
import * as dmEngine from '../engine/dm.js';
import { requireAgentAddress } from '../engine/address.js';
import { resolveMailboxConfig } from '../engine/mailboxConfig.js';
import { resolveWorkspaceDeliveryPolicyFor } from '../engine/workspaceDeliveryPolicy.js';
import { publishWorkspaceEvent } from './fanout.js';
import { notifyDeliveryRejections, notifyRepliedDeliveries, routeDeliveryOutcomes } from './deliveryRouting.js';
import { buildDmReceivedEventData, sentDmDeliveryReceipt, withoutRecipient } from '../engine/deliveryWire.js';
import { awaitSentDeliveries, resolveSendWaitMs, sendWaitMsSchema } from './sendWait.js';
import { runInBackground } from './background.js';
import { sendWebhookEvent, webhookEventMatcher } from './webhookOutbox.js';
import { emitServerEvent } from '../lib/serverTelemetry.js';
import { asCodedError, errorResponse } from '../lib/httpError.js';
import { jsonError, jsonOk, parseJsonBody, parseQueryParams } from '../lib/httpResponse.js';
import { parsePaginationQuery, positiveIntQueryParam } from '../lib/httpQuery.js';
import { canonicalJson } from '../engine/messageMetadata.js';
import { parsePrivateEvidence } from '../engine/privateEvidence.js';
import { INVALID_OWNER_APPROVAL, parseOwnerApproval } from '../engine/ownerApproval.js';

export const dmRoutes = new Hono<AppEnv>();

// Exactly one recipient: `to` (agent name or `@self`), or `address`
// (`agent@machine`, which also requires the agent to be on that machine).
const sendDmSchema = z.object({
  to: z.string().min(1).optional(),
  address: z.string().min(1).optional(),
  expected_recipient_id: z.string().min(1).optional(),
  text: z.string().min(1),
  /** Explicit authenticated sender intent; omission remains unknown. */
  reply_required: z.boolean().optional(),
  attachments: z.array(z.string()).optional(),
  data: z.record(z.string(), z.unknown()).nullable().optional(),
  mode: z.enum(['wait', 'steer']).default('wait'),
  // The recipient's message this DM answers (explicit `replied` correlation).
  reply_to_message_id: z.string().min(1).max(64).optional(),
  // Confirmation budget (ms, 0–2000): park for the recipient's acceptance.
  // Not part of the idempotency fingerprint: a retry may wait differently.
  wait_ms: sendWaitMsSchema.optional(),
  // Validated separately so a bad approval is `invalid_owner_approval`.
  owner_approval: z.unknown().optional(),
  private_evidence: z.unknown().optional(),
}).refine((body) => (body.to === undefined) !== (body.address === undefined), {
  path: ['to'],
});

const listDmConversationsQuerySchema = z.object({
  limit: positiveIntQueryParam({ max: 100 }),
});

const markThreadReadSchema = z.object({
  /** The newest reply read. */
  message_id: z.string().min(1).max(64),
});

// Guarded sends have a distinct endpoint so older servers return 404 rather
// than silently dropping an unknown expected-recipient field.
for (const path of ['/dm', '/dm/guarded', '/dm/with-evidence'] as const) dmRoutes.post(
  path,
  requireAgentToken,
  rateLimit,
  captureSenderBody,
  admitMessage,
  async (c) => {
    try {
      const db = c.get('db');
      const workspace = c.get('workspace');
      const agent = c.get('agent');
      const signedRawBody = c.get('senderRawBody');
      const parsed = await parseJsonBody(c, sendDmSchema, (failure) => {
        const hasToIssue = failure.error.issues.some((issue) => issue.path[0] === 'to');
        const hasTextIssue = failure.error.issues.some((issue) => issue.path[0] === 'text');
        return hasToIssue
          ? 'exactly one of "to" (agent name) or "address" (agent@machine) is required'
          : hasTextIssue
            ? 'text is required'
            : 'invalid dm body';
      });
      if (!parsed.ok) {
        return parsed.response;
      }
      const { address, text, attachments, data, mode, reply_to_message_id: replyToMessageId, reply_required,
        expected_recipient_id: expectedRecipientId } = parsed.data;
      if (path !== '/dm/with-evidence' && (path === '/dm/guarded') !== (expectedRecipientId !== undefined)) {
        return jsonError(c, 'invalid_request', path === '/dm/guarded'
          ? 'expected_recipient_id is required for a guarded DM'
          : 'Use /v1/dm/guarded for an expected recipient ID', 400);
      }
      const wait = resolveSendWaitMs(c, parsed.data.wait_ms);
      if (!wait.ok) return wait.response;
      const evidence = parsePrivateEvidence(path.endsWith('/with-evidence'), parsed.data);
      if (!evidence.ok) {
        return jsonError(c, 'invalid_private_evidence', 'Use the with-evidence path and supply one valid private_evidence envelope without owner_approval', 400);
      }
      const private_evidence = evidence.value;
      const ownerApproval = parseOwnerApproval(parsed.data.owner_approval);
      if (!ownerApproval.ok) {
        return jsonError(c, INVALID_OWNER_APPROVAL, ownerApproval.message, 400);
      }
      const owner_approval = ownerApproval.value;
      if (address !== undefined) requireAgentAddress(address);
      // The engine resolves an addressed recipient from `address`; `to` then
      // only names the request in the idempotency fingerprint.
      const to = parsed.data.to ?? address!;
      const normalizedAttachments = attachments && attachments.length > 0 ? attachments : undefined;
      // `data` is digested rather than embedded. It is caller-supplied and can
      // be large — a Ratify proof bundle runs to MAX_PROOF_BUNDLE_BYTES (128
      // KiB) — and the fingerprint is serialized into the stored idempotency
      // record, kept for the TTL, and string-compared on every replay. Inlining
      // it put ~256 KiB per DM into the KV record and made each replay compare
      // the whole payload. A digest answers the only question the fingerprint
      // asks — "is this the same request?" — in constant size.
      // An addressed send fingerprints its address, so reusing a key for a
      // different address (or for a send by name) is a conflict, not a replay.
      const fingerprintBody = {
        to,
        ...(address !== undefined ? { address } : {}),
        ...(expectedRecipientId !== undefined ? { expected_recipient_id: expectedRecipientId } : {}),
        text,
        ...(normalizedAttachments ? { attachments: normalizedAttachments } : {}),
        ...(data !== undefined ? { data_sha256: await sha256Hex(canonicalJson(data)) } : {}),
        // Only when given, so records written before the field existed still replay.
        ...(replyToMessageId !== undefined ? { reply_to_message_id: replyToMessageId } : {}),
        ...(reply_required !== undefined ? { reply_required } : {}),
        ...(private_evidence ? { private_evidence_sha256: await sha256Hex(canonicalJson(private_evidence)) } : {}),
        // Present only with an approval, so earlier fingerprints still replay.
        ...(owner_approval ? { owner_approval_sha256: await sha256Hex(canonicalJson(owner_approval)) } : {}),
      };
      // Existing KV records used insertion-order JSON. Accept that format only
      // as a replay-compatible fingerprint during the 24-hour TTL window.
      const legacyFingerprintBody = data === undefined ? fingerprintBody : {
        ...fingerprintBody,
        data_sha256: await sha256Hex(JSON.stringify(data)),
      };
      const withMode = (body: typeof fingerprintBody) => mode === 'steer'
        ? { ...body, mode }
        : body;
      // Keep the outer encoding byte-compatible with the pre-canonical format
      // so a rolled-back engine accepts records written by this version. Only
      // the nested caller data digest needs canonical ordering.
      const fingerprint = JSON.stringify(withMode(fingerprintBody));
      const legacyFingerprint = JSON.stringify(withMode(legacyFingerprintBody));

      const { key: idempotencyKey, error: idempotencyError } = parseIdempotencyKey(c.req.header('Idempotency-Key'));
      if (idempotencyError) {
        return jsonError(c, 'invalid_idempotency_key', idempotencyError, 400);
      }
      if (expectedRecipientId !== undefined && !idempotencyKey) {
        return jsonError(c, 'invalid_request', 'A guarded DM requires Idempotency-Key', 400);
      }

      const { incarnation, proof: runtimeProof, translation, qualified } = senderQualification(c.req);
      if (!qualified) await assertNoProtectedSenderClaim(db, workspace.id, agent!.id, idempotencyKey);
      const mailbox = resolveMailboxConfig(c.get('engine').config, workspace.id);
      const toDmReceivedEventData = (data: Awaited<ReturnType<typeof dmEngine.sendDm>>) => buildDmReceivedEventData(data, {
        fromName: agent!.name,
      });

      // `data.to` is the resolved recipient name; `to` may be a raw address.
      const trackDmSent = (data: { conversation_id: string; id: string; to?: string }) => emitServerEvent(c, workspace.id, 'dm.sent', {
        conversation_id: data.conversation_id,
        message_id: data.id,
        from_agent_id: agent!.id,
        to_agent_name: data.to ?? to,
      });

      type AdmissionHandler = NonNullable<NonNullable<Parameters<typeof dmEngine.sendDm>[4]>['afterAdmission']>;
      const afterAdmission: AdmissionHandler = (data, event) => {
              runInBackground(c, c.get('engine').realtime.publishToWorkspaceStream({
                workspaceId: workspace.id, event: { ...event.payload, seq: event.seq },
              }), 'publish admitted dm.received');
              if (event.outboxId) {
                runInBackground(c, c.get('engine').webhookQueue.send({
                  type: 'dm.received', workspaceId: workspace.id,
                  data: event.webhookData, outboxId: event.outboxId,
                }), 'queue admitted dm.received');
              }
              if (data._delivery) runInBackground(c,
                routeDeliveryOutcomes(c, [data._delivery], 'dm.received', event.data),
                'route admitted dm delivery');
              if (data._delivery_rejections.length) runInBackground(c,
                notifyDeliveryRejections(c, agent!.id, data._delivery_rejections),
                'notify admitted dm delivery rejection');
              trackDmSent(data);
      };
      let capturedAdmission: Parameters<AdmissionHandler> | undefined;
      let qualifiedPolicy: Awaited<ReturnType<typeof resolveWorkspaceDeliveryPolicyFor>>;
      const protectedResult = qualified ? await protectedSenderSend({
        db, config: c.get('engine').config.senderIncarnations, legacyKv: c.get('engine').kv, legacyScope: 'dm:direct', workspaceId: workspace.id, agentId: agent!.id,
        path: c.req.path, rawBody: signedRawBody!, incarnation: incarnation!, proof: runtimeProof!, translation, requestKey: idempotencyKey,
        prepareFresh: async () => { qualifiedPolicy = await resolveWorkspaceDeliveryPolicyFor(c.get('engine').config, workspace); },
        recipientIds: async (tx) => {
          const recipient = await dmEngine.resolveDirectRecipient(tx, workspace.id, agent!.id, to, address);
          if (expectedRecipientId !== undefined && recipient?.agent.id !== expectedRecipientId) {
            throw dmEngine.recipientIdentityMismatch();
          }
          if (!recipient) return [];
          return [recipient.agent.id];
        },
        operation: (tx) => {
          assertMessageAdmitted(c);
          return dmEngine.sendDm(tx, workspace.id, agent!.id, { to, text, attachments: normalizedAttachments, data, mode, reply_to_message_id: replyToMessageId, ...(reply_required !== undefined ? { reply_required } : {}), ...(private_evidence ? { private_evidence } : {}), ...(owner_approval ? { owner_approval } : {}) }, { mailbox, address, expectedRecipientAgentId: expectedRecipientId, workspaceDeliveryPolicy: qualifiedPolicy, senderDevice: c.get('agentDevice'), senderQualified: true, afterAdmission: (...args) => { capturedAdmission = args; } });
        },
      }) : undefined;
      const idempotent = protectedResult ? { ...protectedResult, status: 201 } : await runIdempotent({
        workspaceId: workspace.id,
        actorId: agent!.id,
        scope: 'dm:direct',
        key: idempotencyKey,
        status: 201,
        // Backward compatibility: historical fingerprint excluded mode (equivalent to wait).
        // Only include mode when explicit steer is requested.
        fingerprint,
        storageFingerprint: legacyFingerprint,
        compatibleFingerprints: legacyFingerprint === fingerprint ? [] : [legacyFingerprint],
        ttlSecondsForResult: (result) => result._idempotency_ttl_seconds,
        kv: c.get('engine').kv,
        operation: async () => {
          assertMessageAdmitted(c);
          const hasWebhookSubscriptions = await webhookEventMatcher(c, workspace.id, 'dm.received');
          return dmEngine.sendDm(db, workspace.id, agent!.id, {
            to,
            text,
            attachments: normalizedAttachments,
            data,
            mode,
            reply_to_message_id: replyToMessageId,
            ...(reply_required !== undefined ? { reply_required } : {}),
            ...(private_evidence ? { private_evidence } : {}), ...(owner_approval ? { owner_approval } : {}),
          }, { mailbox, resolveWorkspaceDeliveryPolicy: () => resolveWorkspaceDeliveryPolicyFor(c.get('engine').config, workspace), idempotencyKey, address,
            expectedRecipientAgentId: expectedRecipientId,
            senderDevice: c.get('agentDevice'),
            hasWebhookSubscriptions,
            afterAdmission,
          });
        },
        afterOperation: async (data) => {
          if (data._notifications_durable) return;
          await sendWebhookEvent(c, {
            type: 'dm.received',
            workspaceId: workspace.id,
            data: toDmReceivedEventData(data),
          }, data._delivery ? [data._delivery] : []);
        },
      });

      if (protectedResult && !protectedResult.replayed && capturedAdmission) afterAdmission(...capturedAdmission);
      if (protectedResult && !protectedResult.replayed && !protectedResult.data._notifications_durable) await sendWebhookEvent(c, { type: 'dm.received', workspaceId: workspace.id, data: toDmReceivedEventData(protectedResult.data) }, protectedResult.data._delivery ? [protectedResult.data._delivery] : []);

      const effectiveIdempotent = idempotent.data._idempotency_replayed && !idempotent.replayed
        ? { ...idempotent, replayed: true }
        : idempotent;

      if (!effectiveIdempotent.replayed && !effectiveIdempotent.data._notifications_durable) {
        const {
          _delivery,
          _delivery_rejections,
          ...publicDmData
        } = effectiveIdempotent.data as typeof effectiveIdempotent.data & {
          _delivery?: Parameters<typeof routeDeliveryOutcomes>[1][number] | null;
          _delivery_rejections?: Parameters<typeof notifyDeliveryRejections>[2];
        };
        const eventData = toDmReceivedEventData(effectiveIdempotent.data);
        runInBackground(c, publishWorkspaceEvent(c, 'dm.received', eventData), 'publish dm.received');

        if (_delivery) {
          runInBackground(
            c,
            routeDeliveryOutcomes(c, [_delivery], 'dm.received', eventData),
            'route dm delivery',
          );
        }
        if (_delivery_rejections && _delivery_rejections.length > 0) {
          runInBackground(
            c,
            notifyDeliveryRejections(c, agent!.id, _delivery_rejections),
            'fanout delivery rejected',
          );
        }

        trackDmSent(publicDmData);
      }

      // An explicit answer marked the named message's delivery to this agent
      // `replied` in the send's own atomic unit (after the engine verified
      // the reference); tell its sender. Fresh sends only: a replay created
      // nothing new.
      if (!effectiveIdempotent.replayed && effectiveIdempotent.data._replied_delivery_ids?.length) {
        runInBackground(
          c,
          notifyRepliedDeliveries(c, effectiveIdempotent.data._replied_delivery_ids),
          'notify replied delivery',
        );
      }

      // The sender's handle on the recipient's delivery row: `null` when no
      // row was created (a rejected delivery). Replays read `_delivery` back
      // from the idempotency record — KV or the durable claim the admission
      // batch stamped — so a replayed response carries the same `delivery`
      // and never parks. Qualified initial responses use that same immutable
      // admission receipt, regardless of wait_ms. An unsigned fresh send parks for the row's
      // acceptance and answers with its state then.
      const sentDelivery = effectiveIdempotent.data._delivery;
      const delivery = !sentDelivery
        ? null
        : qualified || effectiveIdempotent.replayed
          ? sentDmDeliveryReceipt(sentDelivery)
          : withoutRecipient((await awaitSentDeliveries(c, workspace.id, [sentDelivery], wait.waitMs))[0]!);
      return jsonIdempotentOk(c, {
        ...effectiveIdempotent,
        data: { ...effectiveIdempotent.data, delivery },
      });
    } catch (err: unknown) {
      return errorResponse(c, err);
    }
  },
);

// GET /v1/dm/conversations - list DM conversations
dmRoutes.get(
  '/dm/conversations',
  requireAgentToken,
  rateLimit,
  async (c) => {
    try {
      const query = parseQueryParams(c, listDmConversationsQuerySchema, 'Invalid DM conversation query');
      if (!query.ok) {
        return query.response;
      }
      const db = c.get('db');
      const workspace = c.get('workspace');
      const agent = c.get('agent');
      const conversations = await dmEngine.listConversations(
        db,
        workspace.id,
        agent!.id,
        { limit: query.data.limit },
      );
      return jsonOk(c, conversations);
    } catch (err: unknown) {
      return errorResponse(c, err);
    }
  },
);

// GET /v1/dm/:conversation_id/messages - get DM messages
dmRoutes.get(
  '/dm/:conversation_id/messages',
  requireAgentToken,
  rateLimit,
  async (c) => {
    const db = c.get('db');
    const workspace = c.get('workspace');
    const agent = c.get('agent');
    const query = parsePaginationQuery(c);
    if (!query.ok) {
      return query.response;
    }
    const { limit, before, after } = query.data;

    const conversationId = c.req.param('conversation_id');
    try {
      const msgs = await dmEngine.getDmMessages(
        db,
        workspace.id,
        conversationId,
        agent!.id,
        { limit, before, after },
      );
      return jsonOk(c, msgs);
    } catch (err: unknown) {
      if ((asCodedError(err).status ?? 500) < 500) {
        return errorResponse(c, err);
      }
      throw err;
    }
  },
);

// POST /v1/dm/:conversation_id/threads/:thread_id/read - mark a DM thread read
dmRoutes.post(
  '/dm/:conversation_id/threads/:thread_id/read',
  requireAgentToken,
  rateLimit,
  async (c) => {
    try {
      const parsed = await parseJsonBody(c, markThreadReadSchema, '"message_id" is required');
      if (!parsed.ok) {
        return parsed.response;
      }
      return jsonOk(c, await dmEngine.markDmThreadRead(
        c.get('db'),
        c.get('workspace').id,
        c.req.param('conversation_id'),
        c.req.param('thread_id'),
        c.get('agent')!.id,
        parsed.data.message_id,
      ));
    } catch (err: unknown) {
      return errorResponse(c, err);
    }
  },
);
