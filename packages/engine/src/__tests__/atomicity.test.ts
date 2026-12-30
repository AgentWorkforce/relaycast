import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { and, eq } from 'drizzle-orm';
import {
  attachFakeBatch as attachFakeBatchOn,
  injectInsertFailure,
  injectUpdateFailure,
  makeNodeStack,
  createWorkspace,
  registerAgent,
  stripTransactionCapability,
  type TestStack,
} from './conformance/harness.js';
import {
  agentIdentityAudit,
  senderIncarnations,
  agents,
  channelMembers,
  channels,
  deliveries,
  dmParticipants,
  files,
  messageAttachments,
  messageLogs,
  messages,
  nodes,
  readReceipts,
  pendingEvents,
  sessionEvents,
  workspaceEvents,
} from '../db/tables.js';
import { postMessage } from '../engine/message.js';
import { sendDm } from '../engine/dm.js';
import { createGroupDm, postGroupMessage } from '../engine/groupDm.js';
import { postReply } from '../engine/thread.js';
import { markRead } from '../engine/receipt.js';
import { acceptDeliveries, ackDelivery, ackDeliveriesUpToSeq, CumulativeAckCommittedError, DELIVERY_EXPIRY_BATCH_SIZE, markDeliveriesDelivered } from '../engine/delivery.js';
import { rotateAgentIdentity } from '../engine/agentIdentity.js';
import {
  applyStatusEventEffect,
  recordSessionEventWithIdempotency,
} from '../engine/sessionEvent.js';
import type { EngineDb, TransactionCapability } from '../ports/database.js';
import { requireTransactionCapability } from '../ports/database.js';

/**
 * Atomicity of multi-statement write paths.
 *
 * Three handle shapes, in `runAtomicWrites` priority order:
 *  1. Transaction-capable (Node adapter attaches `withTransaction`) — a
 *     failure mid-send rolls back every row of the send.
 *  2. Batch-capable (D1-style: the handle exposes `batch()`, as drizzle's
 *     `DrizzleD1Database` does natively) — all writes run as one atomic batch.
 *  3. Neither — plain sequential statements, the engine's historical behavior.
 */
describe('atomic write paths', () => {
  let stack: TestStack;
  beforeEach(() => { stack = makeNodeStack(); });
  afterEach(() => stack.close());

  /** Workspace + channel with alice and bob joined; no messages yet. */
  async function seed() {
    const ws = await createWorkspace(stack.app, 'txn-ws');
    const alice = await registerAgent(stack.app, ws.workspaceKey, 'alice');
    const bob = await registerAgent(stack.app, ws.workspaceKey, 'bob');

    const createRes = await stack.app.request('/v1/channels', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${ws.workspaceKey}` },
      body: JSON.stringify({ name: 'team-chat' }),
    });
    expect(createRes.status).toBeLessThan(300);
    for (const token of [alice.token, bob.token]) {
      const joinRes = await stack.app.request('/v1/channels/team-chat/join', {
        method: 'POST',
        headers: { authorization: `Bearer ${token}` },
      });
      expect(joinRes.status).toBeLessThan(300);
    }

    const db = stack.runtime.handle.db;
    const [channel] = await db
      .select({ id: channels.id })
      .from(channels)
      .where(eq(channels.name, 'team-chat'));

    return { ws, alice, bob, channelId: channel.id, db };
  }

  const stripCapability = stripTransactionCapability;

  function attachFakeBatch(db: EngineDb, beforeExecute?: () => Promise<void>): string[][] {
    return attachFakeBatchOn(stack, db, beforeExecute);
  }

  function expectStatementOn(batch: string[], verb: 'insert' | 'update', table: string): void {
    const pattern = verb === 'insert' ? `insert into "${table}"` : `update "${table}"`;
    expect(
      batch.some((sql) => sql.startsWith(pattern)),
      `expected a \`${pattern}\` statement in batch: ${JSON.stringify(batch)}`,
    ).toBe(true);
  }

  describe('with the transaction capability (Node adapter)', () => {
    it('rolls back the message when the deliveries insert fails mid channel send', async () => {
      const { ws, alice, channelId, db } = await seed();

      const restore = injectInsertFailure(db, deliveries, 'injected deliveries failure');
      await expect(
        postMessage(db, ws.workspaceId, channelId, alice.agentId, { text: 'hello' }),
      ).rejects.toThrow('injected deliveries failure');
      restore();

      // No orphan rows: the message and its log were rolled back with the deliveries.
      expect(await db.select().from(messages)).toHaveLength(0);
      expect(await db.select().from(messageLogs)).toHaveLength(0);
      expect(await db.select().from(deliveries)).toHaveLength(0);
    });

    it('rolls back the message when the deliveries insert fails mid DM send', async () => {
      const { ws, alice, db } = await seed();

      const restore = injectInsertFailure(db, deliveries, 'injected deliveries failure');
      await expect(
        sendDm(db, ws.workspaceId, alice.agentId, { to: 'bob', text: 'psst' }),
      ).rejects.toThrow('injected deliveries failure');
      restore();

      expect(await db.select().from(messages)).toHaveLength(0);
      expect(await db.select().from(messageLogs)).toHaveLength(0);
      expect(await db.select().from(deliveries)).toHaveLength(0);
    });

    it('rolls back group DM message and attachments when the deliveries insert fails', async () => {
      const { ws, alice, db } = await seed();
      const group = await createGroupDm(db, ws.workspaceId, alice.agentId, {
        participants: ['bob'],
        name: 'ops',
      });
      const fileId = 'file_group_attachment';
      await db.insert(files).values({
        id: fileId,
        workspaceId: ws.workspaceId,
        uploadedBy: alice.agentId,
        filename: 'notes.txt',
        contentType: 'text/plain',
        sizeBytes: 5,
        storageKey: `${ws.workspaceId}/${fileId}/notes.txt`,
        status: 'complete',
      });

      const restore = injectInsertFailure(db, deliveries, 'injected deliveries failure');
      await expect(
        postGroupMessage(db, ws.workspaceId, group.id, alice.agentId, {
          text: 'hello group',
          attachments: [fileId],
        }),
      ).rejects.toThrow('injected deliveries failure');
      restore();

      expect(await db.select().from(messages)).toHaveLength(0);
      expect(await db.select().from(messageAttachments)).toHaveLength(0);
      expect(await db.select().from(deliveries)).toHaveLength(0);
      expect(await db.select().from(files)).toHaveLength(1);
    });

    it('rolls back thread replies when the deliveries insert fails', async () => {
      const { ws, alice, bob, channelId, db } = await seed();
      const parent = await postMessage(db, ws.workspaceId, channelId, alice.agentId, { text: 'hello' });

      const restore = injectInsertFailure(db, deliveries, 'injected deliveries failure');
      await expect(
        postReply(db, ws.workspaceId, parent.id, bob.agentId, { text: 'reply' }),
      ).rejects.toThrow('injected deliveries failure');
      restore();

      expect(await db.select().from(messages)).toHaveLength(1);
      expect(await db.select().from(messages).where(eq(messages.threadId, parent.id))).toHaveLength(0);
      expect(await db.select().from(messageLogs)).toHaveLength(1);
      expect(await db.select().from(deliveries)).toHaveLength(1);
    });

    it('rolls back markRead read state when the lastReadId update fails', async () => {
      const { ws, alice, bob, channelId, db } = await seed();
      const sent = await postMessage(db, ws.workspaceId, channelId, alice.agentId, { text: 'hello' });

      const restore = injectUpdateFailure(db, channelMembers, 'injected lastReadId failure');
      await expect(markRead(db, ws.workspaceId, sent.id, bob.agentId)).rejects.toThrow(
        'injected lastReadId failure',
      );
      restore();

      // The receipt insert and delivery transition were rolled back with it.
      expect(await db.select().from(readReceipts)).toHaveLength(0);
      const [delivery] = await db.select().from(deliveries);
      expect(delivery.status).toBe('queued');

      // And the path still completes once nothing fails.
      const receipt = await markRead(db, ws.workspaceId, sent.id, bob.agentId);
      expect(receipt?.message_id).toBe(sent.id);
      expect(await db.select().from(readReceipts)).toHaveLength(1);
    });

    it('does not advance the DM cursor when the delivery is already dead-lettered', async () => {
      const { ws, alice, bob, db } = await seed();
      const sent = await sendDm(db, ws.workspaceId, alice.agentId, { to: 'bob', text: 'psst' });
      const [delivery] = await db.select().from(deliveries).where(eq(deliveries.messageId, sent.id));
      await db.update(deliveries).set({ status: 'dead_lettered' }).where(eq(deliveries.id, delivery.id));

      const acked = await ackDelivery(db, ws.workspaceId, bob.agentId, delivery.id);

      expect(acked?.changed).toBe(false);
      expect(acked?.delivery.status).toBe('dead_lettered');
      const [cursor] = await db.select().from(dmParticipants).where(eq(dmParticipants.agentId, bob.agentId));
      expect(cursor.lastReadId).toBeNull();
      expect(await db.select().from(readReceipts)).toHaveLength(0);
    });

    it('acks a cumulative backlog in chunks and moves the cursor only on the last one', async () => {
      const { ws, alice, bob, channelId, db } = await seed();
      await db.insert(nodes).values({
        id: 'node_ack_chunk',
        workspaceId: ws.workspaceId,
        name: 'ack-chunk',
        tokenHash: 'ack-chunk-token',
      });
      await db.update(agents).set({
        locationType: 'via_node',
        locationNodeId: 'node_ack_chunk',
        providerName: 'default',
      }).where(eq(agents.id, bob.agentId));

      const count = DELIVERY_EXPIRY_BATCH_SIZE + 1;
      for (let i = 0; i < count; i++) {
        await postMessage(db, ws.workspaceId, channelId, alice.agentId, { text: `n${i}` });
      }
      const bobRows = await db.select().from(deliveries).where(eq(deliveries.agentId, bob.agentId));
      expect(bobRows).toHaveLength(count);
      // A bare up_to_seq consumes only rows the socket write already recorded.
      await db.update(deliveries).set({ status: 'delivered' }).where(eq(deliveries.agentId, bob.agentId));
      const upToSeq = Math.max(...bobRows.map((row) => row.seq));

      const restore = injectUpdateFailure(db, dmParticipants, 'injected chunk cursor failure', {
        skip: DELIVERY_EXPIRY_BATCH_SIZE,
        times: 1,
      });
      const failure = await ackDeliveriesUpToSeq(
        db, ws.workspaceId, 'node_ack_chunk', 'default', 'bob', upToSeq,
      ).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(CumulativeAckCommittedError);
      if (!(failure instanceof CumulativeAckCommittedError)) throw new Error('missing committed ACK evidence');
      expect(failure.originalFailure).toMatchObject({ message: 'injected chunk cursor failure' });
      expect(failure.committed.acked_delivery_ids).toHaveLength(DELIVERY_EXPIRY_BATCH_SIZE);
      expect(new Set(failure.committed.acked_delivery_ids)).toEqual(new Set(
        [...bobRows].sort((a, b) => a.seq - b.seq).slice(0, DELIVERY_EXPIRY_BATCH_SIZE).map(row => row.id),
      ));
      expect(failure.message).toBe('Cumulative acknowledgement did not complete after partial settlement');
      expect(JSON.stringify(failure)).not.toContain('injected chunk cursor failure');
      expect(JSON.stringify(failure)).not.toContain(bobRows[0]!.id);
      restore();

      const mid = await db.select().from(deliveries).where(eq(deliveries.agentId, bob.agentId));
      expect(mid.filter((row) => row.status === 'acked')).toHaveLength(DELIVERY_EXPIRY_BATCH_SIZE);
      expect(mid.filter((row) => row.status === 'delivered')).toHaveLength(1);
      const [paused] = await db.select({ seq: agents.deliveryAckSeq }).from(agents).where(eq(agents.id, bob.agentId));
      expect(paused.seq).toBe(0);

      const done = await ackDeliveriesUpToSeq(
        db, ws.workspaceId, 'node_ack_chunk', 'default', 'bob', upToSeq,
      );
      expect(done?.acked).toBe(1);
      const after = await db.select().from(deliveries).where(eq(deliveries.agentId, bob.agentId));
      expect(after.every((row) => row.status === 'acked')).toBe(true);
      const [finished] = await db.select({ seq: agents.deliveryAckSeq }).from(agents).where(eq(agents.id, bob.agentId));
      expect(finished.seq).toBe(upToSeq);
    });

    it('keeps the DM read cursor at the last acked message when a later chunk fails', async () => {
      const { ws, alice, bob, db } = await seed();
      await db.insert(nodes).values({
        id: 'node_ack_dm_chunk',
        workspaceId: ws.workspaceId,
        name: 'ack-dm-chunk',
        tokenHash: 'ack-dm-chunk-token',
      });
      await db.update(agents).set({
        locationType: 'via_node',
        locationNodeId: 'node_ack_dm_chunk',
        providerName: 'default',
      }).where(eq(agents.id, bob.agentId));

      const count = DELIVERY_EXPIRY_BATCH_SIZE + 1;
      for (let i = 0; i < count; i++) {
        await sendDm(db, ws.workspaceId, alice.agentId, { to: 'bob', text: `dm${i}` });
      }
      const bobRows = (await db.select().from(deliveries).where(eq(deliveries.agentId, bob.agentId)))
        .sort((a, b) => a.seq - b.seq);
      expect(bobRows).toHaveLength(count);
      await db.update(deliveries).set({ status: 'delivered' }).where(eq(deliveries.agentId, bob.agentId));
      const upToSeq = bobRows[count - 1].seq;
      const endOfChunkOne = bobRows[DELIVERY_EXPIRY_BATCH_SIZE - 1].messageId;
      const endOfBacklog = bobRows[count - 1].messageId;

      const restore = injectUpdateFailure(db, dmParticipants, 'injected dm chunk cursor failure', {
        skip: DELIVERY_EXPIRY_BATCH_SIZE,
        times: 1,
      });
      const failure = await ackDeliveriesUpToSeq(
        db, ws.workspaceId, 'node_ack_dm_chunk', 'default', 'bob', upToSeq,
      ).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(CumulativeAckCommittedError);
      if (!(failure instanceof CumulativeAckCommittedError)) throw new Error('missing committed ACK evidence');
      expect(failure.originalFailure).toMatchObject({ message: 'injected dm chunk cursor failure' });
      expect(failure.committed.acked_delivery_ids).toHaveLength(DELIVERY_EXPIRY_BATCH_SIZE);
      expect(new Set(failure.committed.acked_delivery_ids)).toEqual(new Set(
        [...bobRows].sort((a, b) => a.seq - b.seq).slice(0, DELIVERY_EXPIRY_BATCH_SIZE).map(row => row.id),
      ));
      expect(failure.message).toBe('Cumulative acknowledgement did not complete after partial settlement');
      expect(JSON.stringify(failure)).not.toContain('injected dm chunk cursor failure');
      expect(JSON.stringify(failure)).not.toContain(bobRows[0]!.id);
      restore();

      const [paused] = await db.select().from(dmParticipants).where(eq(dmParticipants.agentId, bob.agentId));
      expect(paused.lastReadId).toBe(endOfChunkOne);

      const done = await ackDeliveriesUpToSeq(
        db, ws.workspaceId, 'node_ack_dm_chunk', 'default', 'bob', upToSeq,
      );
      expect(done?.acked).toBe(1);
      const [finished] = await db.select().from(dmParticipants).where(eq(dmParticipants.agentId, bob.agentId));
      expect(finished.lastReadId).toBe(endOfBacklog);
    });

    it('rolls back a delivery ack when the DM read cursor update fails', async () => {
      const { ws, alice, bob, db } = await seed();
      const sent = await sendDm(db, ws.workspaceId, alice.agentId, { to: 'bob', text: 'psst' });
      const [delivery] = await db.select().from(deliveries).where(eq(deliveries.messageId, sent.id));

      const restore = injectUpdateFailure(db, dmParticipants, 'injected dm cursor failure');
      await expect(ackDelivery(db, ws.workspaceId, bob.agentId, delivery.id)).rejects.toThrow(
        'injected dm cursor failure',
      );
      restore();

      const [after] = await db.select().from(deliveries).where(eq(deliveries.id, delivery.id));
      expect(after.status).toBe('queued');
      const [participant] = await db.select().from(dmParticipants).where(eq(dmParticipants.agentId, bob.agentId));
      expect(participant.lastReadId).toBeNull();

      const acked = await ackDelivery(db, ws.workspaceId, bob.agentId, delivery.id);
      expect(acked?.changed).toBe(true);
      const [cursor] = await db.select().from(dmParticipants).where(eq(dmParticipants.agentId, bob.agentId));
      expect(cursor.lastReadId).toBe(sent.id);
    });

    it('commits concurrent transactional sends without interleaving', async () => {
      const { ws, alice, bob, channelId, db } = await seed();

      const results = await Promise.all(
        Array.from({ length: 5 }, (_, i) =>
          postMessage(db, ws.workspaceId, channelId, alice.agentId, { text: `msg ${i}` }),
        ),
      );

      expect(new Set(results.map((r) => r.id)).size).toBe(5);
      expect(await db.select().from(messages)).toHaveLength(5);
      // One delivery per message for bob, the only other member. Concurrent
      // inserts allocate distinct values and advance the durable high-water.
      const deliveryRows = await db
        .select({ seq: deliveries.seq })
        .from(deliveries)
        .where(eq(deliveries.agentId, bob.agentId));
      expect(deliveryRows.map((row) => row.seq).sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5]);
      const [recipient] = await db
        .select({ deliverySeq: agents.deliverySeq })
        .from(agents)
        .where(eq(agents.id, bob.agentId));
      expect(recipient.deliverySeq).toBe(5);
    });
  });

  describe('with a batch-capable handle (D1-style)', () => {
    it('atomically rotates an identity and appends its audit record', async () => {
      const { ws, alice, db } = await seed();
      const [before] = await db
        .select({ tokenHash: agents.tokenHash })
        .from(agents)
        .where(eq(agents.id, alice.agentId));
      await db.insert(senderIncarnations).values({ id: 'si_atomic_fixture', workspaceId: ws.workspaceId, agentId: alice.agentId, publicKey: 'public-test-key', enrollmentRef: 'test-enrollment', enrollmentRevision: 'test-revision', logicalRuntimeId: 'test-runtime', allowedTranslatorId: null, issuedAt: new Date(), observedAt: new Date(), validUntil: new Date(Date.now() + 60000), fence: 7 });
      const batches = attachFakeBatch(db);

      const recovered = await rotateAgentIdentity(db, {
        workspaceId: ws.workspaceId,
        agentId: alice.agentId,
        agentName: 'alice',
      }, {
        authority: 'current_agent_token',
        actor: 'agent:alice',
        reason: 'D1 atomicity test',
        originActor: 'conformance/atomicity',
      }, 'recover', { expectedTokenHash: before.tokenHash });

      expect(recovered.audit_id).toMatch(/^aid_/);
      expect(batches).toHaveLength(1);
      // Token change, its audit record, dropping the agent's device tokens, and retiring sender incarnations.
      expect(batches[0]).toHaveLength(4);
      expectStatementOn(batches[0], 'update', 'sender_incarnations');
      expectStatementOn(batches[0], 'update', 'agents');
      expectStatementOn(batches[0], 'insert', 'agent_identity_audit');
      expect(batches[0].some((sql) => sql.startsWith('delete from "agent_device_tokens"'))).toBe(true);
      const [after] = await db
        .select({ tokenHash: agents.tokenHash, previousTokenHash: agents.previousTokenHash })
        .from(agents)
        .where(eq(agents.id, alice.agentId));
      expect(after.tokenHash).not.toBe(before.tokenHash);
      expect(after.previousTokenHash).toBe(before.tokenHash);
      expect(await db.select().from(agentIdentityAudit)).toHaveLength(1);
      const [retired] = await db.select().from(senderIncarnations).where(eq(senderIncarnations.id, 'si_atomic_fixture'));
      expect(retired.retiredAt).not.toBeNull();
      expect(retired.fence).toBe(8);
    });

    it('revokes an admin-taken-over recovery proof in the same D1 batch', async () => {
      const { ws, alice, db } = await seed();
      const batches = attachFakeBatch(db);

      await rotateAgentIdentity(db, {
        workspaceId: ws.workspaceId,
        agentId: alice.agentId,
        agentName: 'alice',
      }, {
        authority: 'workspace_admin',
        actor: 'operator-test',
        reason: 'unproven legacy registration',
        originActor: 'conformance/atomicity',
      }, 'takeover');

      expect(batches).toHaveLength(1);
      expect(batches[0]).toHaveLength(8);
      expectStatementOn(batches[0], 'update', 'action_invocations');
      expect(batches[0].some((statement) => statement.startsWith('insert into "nodes"'))).toBe(true);
      expectStatementOn(batches[0], 'update', 'nodes');
      expect(batches[0].some((statement) => statement.startsWith('delete from "agent_recovery_credentials"'))).toBe(true);
      const [after] = await db.select({
        previousTokenHash: agents.previousTokenHash,
        previousTokenExpiresAt: agents.previousTokenExpiresAt,
      }).from(agents).where(eq(agents.id, alice.agentId));
      expect(after).toEqual({ previousTokenHash: null, previousTokenExpiresAt: null });
    });

    it('does not append an audit record when the target changes before a D1 batch', async () => {
      const { ws, alice, db } = await seed();
      const [before] = await db.select({ tokenHash: agents.tokenHash })
        .from(agents).where(eq(agents.id, alice.agentId));
      attachFakeBatch(db, async () => {
        await db
          .update(agents)
          .set({ name: 'alice-renamed' })
          .where(eq(agents.id, alice.agentId));
      });

      await expect(rotateAgentIdentity(db, {
        workspaceId: ws.workspaceId,
        agentId: alice.agentId,
        agentName: 'alice',
      }, {
        authority: 'current_agent_token',
        actor: 'agent:alice',
        reason: 'stale target test',
        originActor: 'conformance/atomicity',
      }, 'recover', { expectedTokenHash: before.tokenHash })).rejects.toMatchObject({ code: 'agent_identity_conflict' });

      expect(await db.select().from(agentIdentityAudit)).toHaveLength(0);
    });

    it('channel send issues exactly one batch: message + deliveries + message_log', async () => {
      const { ws, alice, bob, channelId, db } = await seed();
      const batches = attachFakeBatch(db);

      const sent = await postMessage(db, ws.workspaceId, channelId, alice.agentId, { text: 'hello' });

      expect(batches).toHaveLength(1);
      expect(batches[0]).toHaveLength(3);
      expectStatementOn(batches[0], 'insert', 'messages');
      expectStatementOn(batches[0], 'insert', 'deliveries');
      expectStatementOn(batches[0], 'insert', 'message_logs');

      // `.returning()` rows come back through the batch results.
      expect(sent.id).toBeTruthy();
      expect(sent.text).toBe('hello');
      expect(Date.parse(sent.created_at)).not.toBeNaN();

      expect(await db.select().from(messages)).toHaveLength(1);
      const [delivery] = await db.select().from(deliveries);
      expect(delivery.agentId).toBe(bob.agentId);
      expect(await db.select().from(messageLogs)).toHaveLength(1);
    });

    it('channel deliveries are derived from membership at batch execution time', async () => {
      const { ws, alice, bob, channelId, db } = await seed();
      let removed = false;
      attachFakeBatch(db, async () => {
        if (removed) return;
        removed = true;
        await db
          .delete(channelMembers)
          .where(and(eq(channelMembers.channelId, channelId), eq(channelMembers.agentId, bob.agentId)));
      });

      const sent = await postMessage(db, ws.workspaceId, channelId, alice.agentId, { text: 'hello' });

      expect(sent._deliveries).toHaveLength(0);
      expect(await db.select().from(messages)).toHaveLength(1);
      expect(await db.select().from(deliveries)).toHaveLength(0);
    });

    it('DM send issues exactly one batch: message + delivery + message_log', async () => {
      const { ws, alice, bob, db } = await seed();
      const batches = attachFakeBatch(db);

      const sent = await sendDm(db, ws.workspaceId, alice.agentId, { to: 'bob', text: 'psst' });

      expect(batches).toHaveLength(1);
      expect(batches[0]).toHaveLength(3);
      expectStatementOn(batches[0], 'insert', 'messages');
      expectStatementOn(batches[0], 'insert', 'deliveries');
      expectStatementOn(batches[0], 'insert', 'message_logs');

      expect(sent.message.id).toBeTruthy();
      const dmMessages = await db.select().from(messages);
      expect(dmMessages).toHaveLength(1);
      const [delivery] = await db.select().from(deliveries);
      expect(delivery.agentId).toBe(bob.agentId);
      expect(await db.select().from(messageLogs)).toHaveLength(1);
    });

    it('group DM send issues exactly one batch: message + deliveries', async () => {
      const { ws, alice, bob, db } = await seed();
      const conv = await createGroupDm(db, ws.workspaceId, alice.agentId, { participants: ['bob'] });
      const batches = attachFakeBatch(db);

      const sent = await postGroupMessage(db, ws.workspaceId, conv.id, alice.agentId, { text: 'hi group' });

      expect(batches).toHaveLength(1);
      expect(batches[0]).toHaveLength(2);
      expectStatementOn(batches[0], 'insert', 'messages');
      expectStatementOn(batches[0], 'insert', 'deliveries');

      expect(sent.message.id).toBeTruthy();
      const [delivery] = await db.select().from(deliveries);
      expect(delivery.agentId).toBe(bob.agentId);
      expect(delivery.messageId).toBe(sent.message.id);
    });

    it('thread reply issues exactly one batch: reply + deliveries + the parent\'s reply link', async () => {
      const { ws, alice, bob, channelId, db } = await seed();
      const parent = await postMessage(db, ws.workspaceId, channelId, alice.agentId, { text: 'root' });
      const batches = attachFakeBatch(db);

      const reply = await postReply(db, ws.workspaceId, parent.id, bob.agentId, { text: 'on it' });

      expect(batches).toHaveLength(1);
      expect(batches[0]).toHaveLength(3);
      expectStatementOn(batches[0], 'insert', 'messages');
      expectStatementOn(batches[0], 'insert', 'deliveries');
      // The parent's delivery to the replier is marked inside the reply's batch.
      expectStatementOn(batches[0], 'update', 'deliveries');

      expect(reply.thread_id).toBe(parent.id);
      const [delivery] = await db
        .select()
        .from(deliveries)
        .where(eq(deliveries.messageId, reply.id));
      expect(delivery.agentId).toBe(alice.agentId);
    });

    it('markRead issues exactly one batch: pending-reply lock read + receipt + delivery transition + read cursors', async () => {
      const { ws, alice, bob, channelId, db } = await seed();
      const sent = await postMessage(db, ws.workspaceId, channelId, alice.agentId, { text: 'hello' });
      const batches = attachFakeBatch(db);

      const receipt = await markRead(db, ws.workspaceId, sent.id, bob.agentId);

      expect(batches).toHaveLength(1);
      expect(batches[0]).toHaveLength(5);
      // Lock the delivery before generating read evidence, matching legacy ACK.
      expect(batches[0][0]).toMatch(/^select "id", "reply_message_id", "replied_at" from "deliveries"/);
      expect(batches[0][1]).toMatch(/^insert into "read_receipts"/);
      expectStatementOn(batches[0], 'update', 'deliveries');
      expectStatementOn(batches[0], 'update', 'channel_members');
      expectStatementOn(batches[0], 'update', 'dm_participants');

      expect(receipt?.message_id).toBe(sent.id);
      const [delivery] = await db.select().from(deliveries);
      expect(delivery.status).toBe('acked');
    });

    it('acks a DM delivery and its read cursor in one batch', async () => {
      const { ws, alice, bob, db } = await seed();
      const sent = await sendDm(db, ws.workspaceId, alice.agentId, { to: 'bob', text: 'psst' });
      const [delivery] = await db.select().from(deliveries).where(eq(deliveries.messageId, sent.id));
      const batches = attachFakeBatch(db);

      const acked = await ackDelivery(db, ws.workspaceId, bob.agentId, delivery.id);

      expect(acked?.changed).toBe(true);
      expect(batches).toHaveLength(1);
      expect(batches[0][1]).toMatch(/^select "id", "reply_message_id", "replied_at" from "deliveries"/);
      expect(batches[0][2]).toMatch(/^insert into "read_receipts"/);
      expectStatementOn(batches[0], 'update', 'deliveries');
      expectStatementOn(batches[0], 'update', 'dm_participants');
      const [cursor] = await db.select().from(dmParticipants).where(eq(dmParticipants.agentId, bob.agentId));
      expect(cursor.lastReadId).toBe(sent.id);
    });

    it('marks a delivery delivered in one batch: pending-reply read + transition', async () => {
      const { ws, alice, db } = await seed();
      const sent = await sendDm(db, ws.workspaceId, alice.agentId, { to: 'bob', text: 'psst' });
      const [delivery] = await db.select().from(deliveries).where(eq(deliveries.messageId, sent.id));
      await db.update(deliveries).set({ status: 'queued', deliveredAt: null }).where(eq(deliveries.id, delivery.id));
      const batches = attachFakeBatch(db);

      expect(await markDeliveriesDelivered(db, ws.workspaceId, [delivery.id])).toEqual({ delivered: [delivery.id], replied: [] });

      expect(batches).toHaveLength(1);
      expect(batches[0]).toHaveLength(2);
      expect(batches[0][0]).toMatch(/^select "id", "reply_message_id", "replied_at" from "deliveries"/);
      expectStatementOn(batches[0], 'update', 'deliveries');
    });

    it('accepts a node delivery in one batch: pending-reply read + transition', async () => {
      const { ws, alice, bob, db } = await seed();
      stack.runtime.handle.sqlite.prepare("INSERT INTO nodes(id,workspace_id,name,token_hash) VALUES ('node_atomic',?,'node','node-key')").run(ws.workspaceId);
      await db.update(agents).set({ locationType: 'via_node', locationNodeId: 'node_atomic', providerName: 'provider' }).where(eq(agents.id, bob.agentId));
      const sent = await sendDm(db, ws.workspaceId, alice.agentId, { to: 'bob', text: 'psst' });
      const [delivery] = await db.select().from(deliveries).where(eq(deliveries.messageId, sent.id));
      const batches = attachFakeBatch(db);

      const accepted = await acceptDeliveries(db, ws.workspaceId, 'node_atomic', 'provider', 'bob', { deliveryId: delivery.id });

      expect(accepted).toMatchObject({ accepted_delivery_ids: [delivery.id], replied_delivery_ids: [] });
      expect(batches).toHaveLength(1);
      expect(batches[0]).toHaveLength(2);
      expect(batches[0][0]).toMatch(/^select "id", "reply_message_id", "replied_at" from "deliveries"/);
      expectStatementOn(batches[0], 'update', 'deliveries');
    });

    it('a failed batch applies nothing — no orphan message rows', async () => {
      const { ws, alice, channelId, db } = await seed();
      const batches = attachFakeBatch(db);

      const restore = injectInsertFailure(db, deliveries, 'injected deliveries failure');
      await expect(
        postMessage(db, ws.workspaceId, channelId, alice.agentId, { text: 'hello' }),
      ).rejects.toThrow('injected deliveries failure');
      restore();

      // The batch was attempted (failure happened inside it, not before it)...
      expect(batches).toHaveLength(1);
      // ...and all-or-nothing semantics rolled back everything, message included.
      expect(await db.select().from(messages)).toHaveLength(0);
      expect(await db.select().from(deliveries)).toHaveLength(0);
      expect(await db.select().from(messageLogs)).toHaveLength(0);
    });
  });

  describe('with neither capability (sequential fallback)', () => {
    it('still sends successfully', async () => {
      const { ws, alice, bob, channelId, db } = await seed();
      stripCapability(db);

      const sent = await postMessage(db, ws.workspaceId, channelId, alice.agentId, { text: 'hello' });
      expect(sent.id).toBeTruthy();
      expect(await db.select().from(messages)).toHaveLength(1);
      const [delivery] = await db.select().from(deliveries);
      expect(delivery.agentId).toBe(bob.agentId);
      expect(await db.select().from(messageLogs)).toHaveLength(1);
    });

    it('still marks read successfully', async () => {
      const { ws, alice, bob, channelId, db } = await seed();
      const sent = await postMessage(db, ws.workspaceId, channelId, alice.agentId, { text: 'hello' });
      stripCapability(db);

      const receipt = await markRead(db, ws.workspaceId, sent.id, bob.agentId);
      expect(receipt?.message_id).toBe(sent.id);
      const [delivery] = await db.select().from(deliveries);
      expect(delivery.status).toBe('acked');
    });

    it('leaves the orphan message on mid-send failure (pre-capability behavior)', async () => {
      const { ws, alice, channelId, db } = await seed();
      stripCapability(db);

      const restore = injectInsertFailure(db, deliveries, 'injected deliveries failure');
      await expect(
        postMessage(db, ws.workspaceId, channelId, alice.agentId, { text: 'hello' }),
      ).rejects.toThrow('injected deliveries failure');
      restore();

      // Sequential statements have no rollback: the message row survives
      // with no delivery rows — exactly the historical bare-handle behavior.
      expect(await db.select().from(messages)).toHaveLength(1);
      expect(await db.select().from(deliveries)).toHaveLength(0);
    });
  });

  /**
   * relaycast#425: the keyed status.* event mutation must be one atomic unit
   * with its completion marker, or a crash between the durable event claim
   * and the agent-row status write leaves a replay permanently unable to
   * tell "never applied" apart from "applied", stranding a stale agent row
   * behind a 201 response forever.
   */
  describe('session event status effect (relaycast#425)', () => {
    async function seedAgent() {
      const ws = await createWorkspace(stack.app, 'status-atomicity-ws');
      const alice = await registerAgent(stack.app, ws.workspaceKey, 'alice');
      const db = stack.runtime.handle.db;
      return { ws, alice, db };
    }

    function markLegacyStatusEvents(db: EngineDb) {
      // The test schema already has 0056's additive columns and trigger. Run
      // the migration's real backfill/marker statements while omitting only
      // DDL that would otherwise try to add the same objects twice.
      const migration = readFileSync(
        new URL('../db/migrations/0056_session_event_status_completion.sql', import.meta.url),
        'utf8',
      )
        .replace(/^ALTER TABLE (?:agents|session_events) ADD COLUMN .*;\n/gm, '')
        .replace(/CREATE TRIGGER agents_status_reconciliation_timestamp[\s\S]*?END;\n\n/, '');
      stack.runtime.handle.sqlite.exec(migration);
    }

    it('rolls back the status write and completion marker together when the agent update fails', async () => {
      const { ws, alice, db } = await seedAgent();
      const { event } = await recordSessionEventWithIdempotency(
        db,
        ws.workspaceId,
        alice.agentId,
        { type: 'status.blocked', payload: {} },
        'status-failure-1',
      );

      const restore = injectUpdateFailure(db, agents, 'injected agent status failure');
      await expect(
        applyStatusEventEffect(db, ws.workspaceId, alice.agentId, event.id, 'blocked'),
      ).rejects.toThrow('injected agent status failure');
      restore();

      const [agentRow] = await db.select({ status: agents.status }).from(agents).where(eq(agents.id, alice.agentId));
      expect(agentRow!.status).not.toBe('blocked');
      const [eventRow] = await db.select({ statusAppliedAt: sessionEvents.statusAppliedAt }).from(sessionEvents).where(eq(sessionEvents.id, event.id));
      expect(eventRow!.statusAppliedAt).toBeNull();
    });

    it('replays a keyed status event whose mutation never completed and finishes it exactly once', async () => {
      const { ws, alice, db } = await seedAgent();
      const idempotencyKey = 'status-crash-replay-1';

      // First attempt: the durable event claim commits, but the process
      // crashes before the agent status mutation runs — modeled directly
      // since the route always calls both in sequence.
      const first = await recordSessionEventWithIdempotency(
        db, ws.workspaceId, alice.agentId, { type: 'status.blocked', payload: {} }, idempotencyKey,
      );
      expect(first.replayed).toBe(false);
      expect(first.pendingStatusApplication).toBe(true);

      // Retry after the "crash": the event is replayed, but the completion
      // marker is still NULL, so the interrupted mutation must be redone.
      const replay = await recordSessionEventWithIdempotency(
        db, ws.workspaceId, alice.agentId, { type: 'status.blocked', payload: {} }, idempotencyKey,
      );
      expect(replay.replayed).toBe(true);
      expect(replay.pendingStatusApplication).toBe(true);
      expect(replay.event.id).toBe(first.event.id);

      await applyStatusEventEffect(db, ws.workspaceId, alice.agentId, replay.event.id, 'blocked');

      const [agentRow] = await db.select({ status: agents.status }).from(agents).where(eq(agents.id, alice.agentId));
      expect(agentRow!.status).toBe('blocked');

      // A further replay now sees the completion marker set and must not
      // report a pending mutation again.
      const secondReplay = await recordSessionEventWithIdempotency(
        db, ws.workspaceId, alice.agentId, { type: 'status.blocked', payload: {} }, idempotencyKey,
      );
      expect(secondReplay.replayed).toBe(true);
      expect(secondReplay.pendingStatusApplication).toBe(false);

      expect(await db.select().from(sessionEvents)).toHaveLength(1);
    });

    it('reconciles an already-applied pre-marker status without refanout', async () => {
      const { ws, alice, db } = await seedAgent();
      const key = 'status-legacy-backfill-1';
      const first = await recordSessionEventWithIdempotency(
        db, ws.workspaceId, alice.agentId, { type: 'status.blocked', payload: {} }, key,
      );

      // Model the historical route: the status write completed before 0056,
      // but no completion marker existed yet. Apply the actual migration's
      // UPDATE against this Node database while leaving its ALTER statements
      // out because the current test schema already has both columns.
      await db.update(agents).set({ status: 'blocked' }).where(eq(agents.id, alice.agentId));
      await db.update(agents).set({
        statusUpdatedAt: new Date(new Date(first.event.created_at).getTime() + 1_000),
      }).where(eq(agents.id, alice.agentId));
      markLegacyStatusEvents(db);

      const replay = await recordSessionEventWithIdempotency(
        db, ws.workspaceId, alice.agentId, { type: 'status.blocked', payload: {} }, key,
      );
      expect(replay.event.id).toBe(first.event.id);
      expect(replay.pendingStatusApplication).toBe(true);

      const batches = attachFakeBatch(db);
      await expect(
        applyStatusEventEffect(db, ws.workspaceId, alice.agentId, replay.event.id, 'blocked'),
      ).resolves.toEqual({ claimed: true, mutated: false });
      expect(batches).toHaveLength(1);
      const [agentRow] = await db.select({ status: agents.status }).from(agents).where(eq(agents.id, alice.agentId));
      expect(agentRow!.status).toBe('blocked');
      const [eventRow] = await db.select({ statusAppliedAt: sessionEvents.statusAppliedAt })
        .from(sessionEvents).where(eq(sessionEvents.id, first.event.id));
      expect(eventRow!.statusAppliedAt).not.toBeNull();
    });

    it('replays an interrupted pre-marker status when current state differs', async () => {
      const { ws, alice, db } = await seedAgent();
      const first = await recordSessionEventWithIdempotency(
        db, ws.workspaceId, alice.agentId, { type: 'status.blocked', payload: {} }, 'status-legacy-pending-1',
      );
      await db.update(agents).set({
        statusUpdatedAt: new Date(new Date(first.event.created_at).getTime() - 1_000),
      }).where(eq(agents.id, alice.agentId));
      markLegacyStatusEvents(db);

      const replay = await recordSessionEventWithIdempotency(
        db, ws.workspaceId, alice.agentId, { type: 'status.blocked', payload: {} }, 'status-legacy-pending-1',
      );
      expect(replay.pendingStatusApplication).toBe(true);
      const batches = attachFakeBatch(db);
      await expect(
        applyStatusEventEffect(db, ws.workspaceId, alice.agentId, replay.event.id, 'blocked'),
      ).resolves.toEqual({ claimed: true, mutated: true });
      expect(batches).toHaveLength(1);
      const [agentRow] = await db.select({ status: agents.status }).from(agents).where(eq(agents.id, alice.agentId));
      expect(agentRow!.status).toBe('blocked');
      const [eventRow] = await db.select({ statusAppliedAt: sessionEvents.statusAppliedAt })
        .from(sessionEvents).where(eq(sessionEvents.id, first.event.id));
      expect(eventRow!.statusAppliedAt).not.toBeNull();
    });

    it('does not clobber a later non-event status writer during legacy replay', async () => {
      const { ws, alice, db } = await seedAgent();
      const key = 'status-legacy-later-writer-1';
      const first = await recordSessionEventWithIdempotency(
        db, ws.workspaceId, alice.agentId, { type: 'status.blocked', payload: {} }, key,
      );
      const eventAt = new Date(first.event.created_at);
      await db.update(agents).set({
        status: 'waiting',
        statusUpdatedAt: new Date(eventAt.getTime() + 1_000),
      }).where(eq(agents.id, alice.agentId));
      markLegacyStatusEvents(db);

      const replay = await recordSessionEventWithIdempotency(
        db, ws.workspaceId, alice.agentId, { type: 'status.blocked', payload: {} }, key,
      );
      await expect(
        applyStatusEventEffect(db, ws.workspaceId, alice.agentId, replay.event.id, 'blocked'),
      ).resolves.toEqual({ claimed: true, mutated: false });
      const [agentRow] = await db.select({ status: agents.status }).from(agents)
        .where(eq(agents.id, alice.agentId));
      expect(agentRow!.status).toBe('waiting');
    });

    it('does not clobber a later heartbeat/liveness write during legacy replay', async () => {
      const { ws, alice, db } = await seedAgent();
      const key = 'status-legacy-heartbeat-1';
      const first = await recordSessionEventWithIdempotency(
        db, ws.workspaceId, alice.agentId, { type: 'status.blocked', payload: {} }, key,
      );
      // Put the legacy event in the past, then use the real last_seen writer;
      // 0056's trigger records that liveness write in status_updated_at.
      await db.update(sessionEvents).set({
        createdAt: new Date(Date.now() - 10_000),
      }).where(eq(sessionEvents.id, first.event.id));
      await db.update(agents).set({ lastSeen: new Date() }).where(eq(agents.id, alice.agentId));
      markLegacyStatusEvents(db);

      const replay = await recordSessionEventWithIdempotency(
        db, ws.workspaceId, alice.agentId, { type: 'status.blocked', payload: {} }, key,
      );
      await expect(
        applyStatusEventEffect(db, ws.workspaceId, alice.agentId, replay.event.id, 'blocked'),
      ).resolves.toEqual({ claimed: true, mutated: false });
      const [agentRow] = await db.select({ status: agents.status }).from(agents)
        .where(eq(agents.id, alice.agentId));
      expect(agentRow!.status).toBe('active');
    });

    it.each([
      { name: 'same status', status: 'blocked' },
      { name: 'different status', status: 'waiting' },
    ])('treats an equal legacy write timestamp conservatively ($name)', async ({ status }) => {
      const { ws, alice, db } = await seedAgent();
      const key = `status-legacy-equal-${status}`;
      const first = await recordSessionEventWithIdempotency(
        db, ws.workspaceId, alice.agentId, { type: 'status.blocked', payload: {} }, key,
      );
      const eventAt = new Date(first.event.created_at);
      await db.update(agents).set({
        status,
        statusUpdatedAt: eventAt,
      }).where(eq(agents.id, alice.agentId));
      markLegacyStatusEvents(db);

      const replay = await recordSessionEventWithIdempotency(
        db, ws.workspaceId, alice.agentId, { type: 'status.blocked', payload: {} }, key,
      );
      await expect(
        applyStatusEventEffect(db, ws.workspaceId, alice.agentId, replay.event.id, 'blocked'),
      ).resolves.toEqual({ claimed: true, mutated: false });
      const [agentRow] = await db.select({ status: agents.status }).from(agents)
        .where(eq(agents.id, alice.agentId));
      expect(agentRow!.status).toBe(status);
    });

    it('allows only one concurrent legacy replay to recover an older row', async () => {
      const { ws, alice, db } = await seedAgent();
      const key = 'status-legacy-race-1';
      const first = await recordSessionEventWithIdempotency(
        db, ws.workspaceId, alice.agentId, { type: 'status.blocked', payload: {} }, key,
      );
      await db.update(agents).set({
        statusUpdatedAt: new Date(new Date(first.event.created_at).getTime() - 1_000),
      }).where(eq(agents.id, alice.agentId));
      markLegacyStatusEvents(db);

      const [left, right] = await Promise.all([
        applyStatusEventEffect(db, ws.workspaceId, alice.agentId, first.event.id, 'blocked'),
        applyStatusEventEffect(db, ws.workspaceId, alice.agentId, first.event.id, 'blocked'),
      ]);
      expect([left.claimed, right.claimed].sort()).toEqual([false, true]);
      expect([left.mutated, right.mutated].sort()).toEqual([false, true]);
      const [agentRow] = await db.select({ status: agents.status }).from(agents)
        .where(eq(agents.id, alice.agentId));
      expect(agentRow!.status).toBe('blocked');
    });

    it('applies the status write and completion marker in a single D1-style batch', async () => {
      const { ws, alice, db } = await seedAgent();
      const { event } = await recordSessionEventWithIdempotency(
        db, ws.workspaceId, alice.agentId, { type: 'status.idle', payload: {} }, 'status-batch-1',
      );
      const batches = attachFakeBatch(db);

      await applyStatusEventEffect(db, ws.workspaceId, alice.agentId, event.id, 'idle');

      expect(batches).toHaveLength(1);
      expect(batches[0]).toHaveLength(2);
      expectStatementOn(batches[0], 'update', 'agents');
      expectStatementOn(batches[0], 'update', 'session_events');

      const [agentRow] = await db.select({ status: agents.status }).from(agents).where(eq(agents.id, alice.agentId));
      expect(agentRow!.status).toBe('idle');
      const [eventRow] = await db.select({ statusAppliedAt: sessionEvents.statusAppliedAt }).from(sessionEvents).where(eq(sessionEvents.id, event.id));
      expect(eventRow!.statusAppliedAt).not.toBeNull();
    });

    it('terminalizes an older pending replay without clobbering a newer applied status', async () => {
      const { ws, alice, db } = await seedAgent();
      const old = await recordSessionEventWithIdempotency(
        db, ws.workspaceId, alice.agentId, { type: 'status.blocked', payload: {} }, 'status-order-old',
      );
      const newer = await recordSessionEventWithIdempotency(
        db, ws.workspaceId, alice.agentId, { type: 'status.active', payload: {} }, 'status-order-new',
      );

      const newerEffect = await applyStatusEventEffect(
        db, ws.workspaceId, alice.agentId, newer.event.id, 'active',
      );
      expect(newerEffect).toEqual({ claimed: true, mutated: true });

      const oldReplay = await recordSessionEventWithIdempotency(
        db, ws.workspaceId, alice.agentId, { type: 'status.blocked', payload: {} }, 'status-order-old',
      );
      expect(oldReplay.pendingStatusApplication).toBe(true);
      const oldEffect = await applyStatusEventEffect(
        db, ws.workspaceId, alice.agentId, oldReplay.event.id, 'blocked',
      );
      expect(oldEffect).toEqual({ claimed: true, mutated: false });

      const [agentRow] = await db.select({ status: agents.status }).from(agents).where(eq(agents.id, alice.agentId));
      expect(agentRow!.status).toBe('active');
      const oldRow = await db.select({ statusAppliedAt: sessionEvents.statusAppliedAt })
        .from(sessionEvents).where(eq(sessionEvents.id, old.event.id));
      expect(oldRow[0]!.statusAppliedAt).not.toBeNull();
    });

    it('preserves newer status ordering when old and new effects race', async () => {
      const { ws, alice, db } = await seedAgent();
      const old = await recordSessionEventWithIdempotency(
        db, ws.workspaceId, alice.agentId, { type: 'status.blocked', payload: {} }, 'status-order-race-old',
      );
      const newer = await recordSessionEventWithIdempotency(
        db, ws.workspaceId, alice.agentId, { type: 'status.active', payload: {} }, 'status-order-race-new',
      );

      const [oldEffect, newerEffect] = await Promise.all([
        applyStatusEventEffect(db, ws.workspaceId, alice.agentId, old.event.id, 'blocked'),
        applyStatusEventEffect(db, ws.workspaceId, alice.agentId, newer.event.id, 'active'),
      ]);
      expect(oldEffect.claimed).toBe(true);
      expect(newerEffect.claimed).toBe(true);
      const [agentRow] = await db.select({ status: agents.status }).from(agents).where(eq(agents.id, alice.agentId));
      expect(agentRow!.status).toBe('active');
      const rows = await db.select({ statusAppliedAt: sessionEvents.statusAppliedAt })
        .from(sessionEvents).where(eq(sessionEvents.agentId, alice.agentId));
      expect(rows.every((row) => row.statusAppliedAt !== null)).toBe(true);
    });

    it('uses the same ordering fence in a D1-style atomic batch', async () => {
      const { ws, alice, db } = await seedAgent();
      const old = await recordSessionEventWithIdempotency(
        db, ws.workspaceId, alice.agentId, { type: 'status.blocked', payload: {} }, 'status-order-d1-old',
      );
      const newer = await recordSessionEventWithIdempotency(
        db, ws.workspaceId, alice.agentId, { type: 'status.active', payload: {} }, 'status-order-d1-new',
      );
      const batches = attachFakeBatch(db);

      await expect(
        applyStatusEventEffect(db, ws.workspaceId, alice.agentId, newer.event.id, 'active'),
      ).resolves.toEqual({ claimed: true, mutated: true });
      await expect(
        applyStatusEventEffect(db, ws.workspaceId, alice.agentId, old.event.id, 'blocked'),
      ).resolves.toEqual({ claimed: true, mutated: false });
      expect(batches).toHaveLength(2);
      const [agentRow] = await db.select({ status: agents.status }).from(agents).where(eq(agents.id, alice.agentId));
      expect(agentRow!.status).toBe('active');
    });

    it('marks a released agent event complete without emitting status side effects', async () => {
      const { ws, alice, db } = await seedAgent();
      await db.update(agents).set({ status: 'released' }).where(eq(agents.id, alice.agentId));
      const { event } = await recordSessionEventWithIdempotency(
        db, ws.workspaceId, alice.agentId, { type: 'status.active', payload: {} }, 'status-released-1',
      );

      const effect = await applyStatusEventEffect(db, ws.workspaceId, alice.agentId, event.id, 'active');
      expect(effect).toEqual({ claimed: true, mutated: false });
      const [agentRow] = await db.select({ status: agents.status }).from(agents).where(eq(agents.id, alice.agentId));
      expect(agentRow!.status).toBe('released');
      const [eventRow] = await db.select({ statusAppliedAt: sessionEvents.statusAppliedAt })
        .from(sessionEvents).where(eq(sessionEvents.id, event.id));
      expect(eventRow!.statusAppliedAt).not.toBeNull();
      expect(await db.select().from(workspaceEvents).where(and(
        eq(workspaceEvents.workspaceId, ws.workspaceId),
        eq(workspaceEvents.type, 'agent.status.active'),
      ))).toHaveLength(0);
      expect(await db.select().from(pendingEvents).where(and(
        eq(pendingEvents.workspaceId, ws.workspaceId),
        eq(pendingEvents.eventType, 'agent.status.active'),
      ))).toHaveLength(0);
    });

    it('does not fan out or enqueue a released agent status through the HTTP route', async () => {
      const { ws, alice, db } = await seedAgent();
      await db.update(agents).set({ status: 'released' }).where(eq(agents.id, alice.agentId));

      const response = await stack.app.request('/v1/agents/alice/events', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${ws.workspaceKey}`,
          'Idempotency-Key': 'status-released-route-1',
        },
        body: JSON.stringify({ type: 'status.active', payload: {} }),
      });
      expect(response.status).toBe(201);
      await stack.settle();

      expect(await db.select().from(workspaceEvents).where(and(
        eq(workspaceEvents.workspaceId, ws.workspaceId),
        eq(workspaceEvents.type, 'agent.status.active'),
      ))).toHaveLength(0);
      expect(await db.select().from(pendingEvents).where(and(
        eq(pendingEvents.workspaceId, ws.workspaceId),
        eq(pendingEvents.eventType, 'agent.status.active'),
      ))).toHaveLength(0);
    });

    it('rejects a bare handle with neither atomicity capability rather than silently applying only half the write', async () => {
      const { ws, alice, db } = await seedAgent();
      const { event } = await recordSessionEventWithIdempotency(
        db, ws.workspaceId, alice.agentId, { type: 'status.blocked', payload: {} }, 'status-bare-1',
      );
      stripCapability(db);

      await expect(
        applyStatusEventEffect(db, ws.workspaceId, alice.agentId, event.id, 'blocked'),
      ).rejects.toThrow('Atomic write capability required');

      const [agentRow] = await db.select({ status: agents.status }).from(agents).where(eq(agents.id, alice.agentId));
      expect(agentRow!.status).not.toBe('blocked');
    });

    it('resolves genuinely concurrent keyed status posts to one applied status without interleaving', async () => {
      const ws = await createWorkspace(stack.app, 'status-race-ws');
      const runner = await registerAgent(stack.app, ws.workspaceKey, 'runner');
      const headers = {
        'content-type': 'application/json',
        authorization: `Bearer ${ws.workspaceKey}`,
        'Idempotency-Key': 'status-race-1',
      };
      const body = JSON.stringify({ type: 'status.waiting', payload: {} });
      const postEvent = () => stack.app.request('/v1/agents/runner/events', { method: 'POST', headers, body });

      const [first, second] = await Promise.all([postEvent(), postEvent()]);
      expect([first.status, second.status]).toEqual([201, 201]);

      const db = stack.runtime.handle.db;
      const [agentRow] = await db.select({ status: agents.status }).from(agents).where(eq(agents.id, runner.agentId));
      expect(agentRow!.status).toBe('waiting');
      expect(await db.select().from(sessionEvents).where(eq(sessionEvents.agentId, runner.agentId))).toHaveLength(1);
    });

    it('lets only the atomic completion winner emit status side effects', async () => {
      const ws = await createWorkspace(stack.app, 'status-side-effect-race-ws');
      const runner = await registerAgent(stack.app, ws.workspaceKey, 'runner');
      const subscription = await stack.app.request('/v1/subscriptions', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${ws.workspaceKey}` },
        body: JSON.stringify({ events: ['*'], url: 'http://127.0.0.1:1/hook' }),
      });
      expect(subscription.status).toBe(201);

      const db = stack.runtime.handle.db;
      const handle = requireTransactionCapability(db);
      const originalWithTransaction = handle.withTransaction.bind(db);
      let releaseFirstTransaction!: () => void;
      const firstTransactionDelayed = new Promise<void>((resolve) => { releaseFirstTransaction = resolve; });
      let delayed = false;
      handle.withTransaction = async (fn) => {
        if (!delayed) {
          delayed = true;
          await firstTransactionDelayed;
        }
        return originalWithTransaction(fn);
      };

      const headers = {
        'content-type': 'application/json',
        authorization: `Bearer ${ws.workspaceKey}`,
        'Idempotency-Key': 'status-side-effect-race-1',
      };
      const body = JSON.stringify({ type: 'status.waiting', payload: {} });
      const postEvent = () => stack.app.request('/v1/agents/runner/events', { method: 'POST', headers, body });
      const firstPost = postEvent();
      // Ensure the second request reaches its pending-status path while the
      // first writer is paused, rather than relying on scheduler luck.
      await new Promise((resolve) => setTimeout(resolve, 10));
      const secondPost = postEvent();
      await new Promise((resolve) => setTimeout(resolve, 10));
      releaseFirstTransaction();
      const [first, second] = await Promise.all([firstPost, secondPost]);
      expect([first.status, second.status]).toEqual([201, 201]);
      await stack.settle();
      handle.withTransaction = originalWithTransaction;

      const matchingWorkspaceEvents = await db.select().from(workspaceEvents).where(and(
        eq(workspaceEvents.workspaceId, ws.workspaceId),
        eq(workspaceEvents.type, 'agent.status.waiting'),
      ));
      const matchingOutboxRows = await db.select().from(pendingEvents).where(and(
        eq(pendingEvents.workspaceId, ws.workspaceId),
        eq(pendingEvents.eventType, 'agent.status.waiting'),
      ));
      expect(matchingWorkspaceEvents).toHaveLength(1);
      expect(matchingOutboxRows).toHaveLength(1);
      expect(await db.select().from(sessionEvents).where(eq(sessionEvents.agentId, runner.agentId))).toHaveLength(1);
    });
  });
});
