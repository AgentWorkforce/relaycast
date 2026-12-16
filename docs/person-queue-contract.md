# Queue-only person delivery disposition (v1 proposal)

**Status:** the design for disposing of one delivery with one handle is agreed. Implementation and rollout are blocked. This is a code-review contract written against engine `2ff1ea85`. No endpoint, capability, migration, key or configuration exists today. This proposal changes no production code.

The executable reference is [`packages/engine/src/__tests__/personQueueContract.test.ts`](../packages/engine/src/__tests__/personQueueContract.test.ts). It is a self-contained synthetic model that imports no engine code and uses no database. It generates throwaway AES-256-GCM keys in-process. It pins observable rules and qualifies no backend.

## Ownership and coordination

- Relaycast owns handle issuance and resolution. Layered-relaycast owns the engine. That ownership is separate from #766.
- #766 (`ba1053b7`, merged as `2ff1ea85`) touches delivery and retention. It adds `conversation_id` and `reply_to_message_id` to the queue payload in `listDeliveriesUnlabeled` (`packages/engine/src/engine/delivery.ts:149`) and adds `beforeSnowflake`/`snowflakeAsc` to `packages/engine/src/engine/retention.ts`.
- Coordinate migration numbering with cs#26. The next free files are SQLite `0094_*` and pg `0021_*`, plus a regenerated `packages/engine/src/adapters/actor/migrations.generated.ts`.
- Coordinate native settlement semantics with #732 (see [Recipient settlement v1](delivery-settlement-v1.md)).
- Layered-control owns the Control adapter and the Web client follow-ups.
- Keep the #502 and #223 review pins unchanged. #496 sender receipts stay separate.

## Wire summary

P is the existing signed-in workspace conversation path from the person contract.

| Call | Behaviour |
| --- | --- |
| `GET P/roots`, `GET P/threads/{root}` | Side-effect free. These calls may add optional `delivery_handles: string[]` to eligible inbound messages that the engine verified and returned in that page. The delivery lookup is scoped by workspace, recipient, DM conversation and root (null for `P/roots`), never by message id alone. Control forwards only those rows, never scan-only rows. |
| `POST P/acks` | Body is `{"thread_id":null\|"<canonical decimal root>","handles":["<one handle>"]}`. Exactly one handle. Unknown keys are rejected. Maximum 32 KiB. Each handle is 1–512 ASCII base64url characters. |
| 200 | `{"changed":1,"unchanged":0}` or, for an authorized replay, `{"changed":0,"unchanged":1}`. |
| Errors (`{error,message}`) | 400 `invalid_ack`, 413 `payload_too_large`, 401 `unauthenticated`, 403 `forbidden`, 404 `delivery_unavailable`, 409 `delivery_conflict`, 503 `queue_ack_unavailable`. |

The engine disposition request Control calls carries the same body and the same exactly-one cardinality. Its route name is assigned at implementation. There is no proxy to, and no fallback onto, `POST /v1/deliveries/:id/ack`, `POST /v1/messages/:id/read`, the `delivery.ack` frame or settlement.

The model evaluates checks in this order. Every failure changes zero rows.

1. Authentication (401).
2. Body size (413).
3. Shape and cardinality (400).
4. Membership, DM participants and browser checks (403).
5. Capability: backend, key ring and floor (503).
6. Handle open, expiry and binding (404).
7. Inside the serialized transaction, in order: the floor fence (503); engine-owned authority re-read (403: workspace membership, DM exists in the bound workspace, DM active, recipient still a participant); handle expiry re-checked against transaction time (404); the row binding (404); disposition proof (200 `unchanged`); the row state and the delivery's own `expires_at` (200 or 409).

A revocation or expiry that lands after preflight but before the transition runs wins, with zero rows changed. The re-read covers only rows in the same engine database as the delivery. Control's session and browser checks live elsewhere, so there is no cross-database atomicity guarantee for them. Their only guarantee is preflight order.

## Inventory of existing readers and writers

Paths are under `packages/engine/src/`. "Active" means `status IN ('queued','delivered')`. "Settled" means `status IN ('acked','failed','dead_lettered')`. No migration has a CHECK constraint on `deliveries.status`, so a new status value can be stored. Every reader below must be reviewed for it. **NOT IN** marks a guard written as `NOT IN (...)` that a new status would pass through.

### Dispatch, retry and redrive

- `engine/delivery.ts:1693` `fetchDueNodeDeliveryEvents` (`status='queued'`, :1702).
- `engine/nodeRedriveCandidates.ts:20` `readNodeRedriveCandidates`. Raw SQL at :38–40 filters `status='queued'` plus `route_node_kind`.
- `routes/deliveryRouting.ts:207` `recordDispatchRetry` (`queued`, :224).
- `routes/deliveryRouting.ts:228` `dispatchHttpPush`. The claim is at :301–310. It calls `ackDelivery` at :337 and :357.
- `routes/deliveryRouting.ts:448` `routeOneDeliveryOutcome`.
- `routes/deliveryRouting.ts:696` `sweepDueNodeDeliveries`.
- `adapters/actor/index.ts:604–605`: raw `MIN(next_attempt_at)` and `MIN(expires_at)` for actor alarms. **NOT IN** `('acked','dead_lettered','failed')`.

### Reconnect replay and backlog

- `engine/delivery.ts:1925` `deliverPendingToNode` and `:1992` `replayPendingToNode` (active plus `seq > delivery_ack_seq`, :2090 and :2111).
- `engine/delivery.ts:1833` `fetchQueuedWsBacklogEvents` (`queued`, :1878), via `routes/deliveryRouting.ts:637` `redriveWsBacklogForAgent`.
- `engine/deliverySocket.ts:9` `sendDurableDeliveryBatch` (active, or `+acked` outside replay, :43–48).
- Callers: `engine/node.ts:2325`, :4212, :4361, :4400 and :4487, and `node-reconnect.ts:24`.

### Queue listing

- `engine/delivery.ts:140` `listDeliveries` (default active, `settlement IS NULL` for explicit status, :157), behind `routes/delivery.ts:88` `GET /v1/deliveries`.
- `engine/delivery.ts:245` `pendingDeliveryForMessage`.
- `engine/agent.ts:622` `getAgentByName` (raw active filter, :661–662).
- `packages/actors-gateway/src/router.ts:95` only proxies `GET /v1/deliveries?wait=`.
- Inbox and DM reads never read `deliveries`: `engine/inbox.ts:94`, `engine/dm.ts:1051` and `engine/dm.ts:1163` count from `messages`.

### Capacity

- `engine/deliveryWrites.ts:125` `belowDepthCapSql` (raw active, :135 and :141). Its comment at :127 about a GET-route TTL sweep is stale: no GET sweeps.
- `engine/deliveryWrites.ts:90` `deliveryAdmissionSelect` and `:218` `newDeliveryIdentitySql`.
- `engine/workspaceDeliveryPolicy.ts:94` `currentWorkspaceDepth`, `:120` `workspaceActiveDepthSql` (raw, :124) and `:139` `newDeliveryCountSql` (raw, :146).

### Expiry and dead-letter

- `engine/delivery.ts:1355` `expireDueDeliveryBatch`. **NOT IN**, :1396.
- `engine/delivery.ts:1459` `deadLetterUnreachableDeliveryBatch`. **NOT IN**, :1519.
- Both run from `routes/deliveryRouting.ts:803` and :835.
- `engine/agent.ts:108` `buildDeadLetterReleasedAgentDeliveriesWrite` (raw active, :129).

### Recipient transitions

- `engine/delivery.ts:391` `failDelivery`. **NOT IN**, :416.
- `engine/delivery.ts:429` `deferDelivery`. **NOT IN** `('acked','dead_lettered')`, :476. A defer can move any other status back to `queued`.

### Retention and pruning

- `engine/rowidRetention.ts:53` `SETTLED_DELIVERIES` (raw settled).
- `engine/rowidRetention.ts:82` `recoverExpiredActiveDeliveries` (raw DELETE of active rows, :94–105).
- `engine/rowidRetention.ts:137` `pruneRowidPages` re-checks status at :227.
- `engine/boundedRetention.ts:43` (raw settled) and `:92` `pruneBounded`.
- Partial index `idx_deliveries_settled_retention` (`db/schema.ts`, `deliveries` table at :1344; pg `db/migrations-pg/0000_init.sql:854–869`).
- `engine/workspaceDrain.ts:54`.
- FK cascades from `messages`, `agents` and `workspaces` delete delivery rows outside retention.

### Legacy ACK and read cursors

- `engine/delivery.ts:362` `ackDelivery`, behind `routes/delivery.ts:143`.
- `engine/delivery.ts:501` `readCursorWrites`. It writes `read_receipts`, `channel_members.last_read_id` and the DM participant cursor.
- `engine/delivery.ts:540` `ackRows`. The status UPDATE is at :567. It guards **NOT IN** `('acked','dead_lettered')` at :550.
- `engine/delivery.ts:600` `ackNodeDelivery` and `:770` `ackDeliveriesUpToSeq`, through the `delivery.ack` frame at `engine/node.ts:4569`.
- Cumulative barrier: raw **NOT IN** at `engine/delivery.ts:686`, plus `cumulativeAckCursor` :647.
- `engine/receipt.ts:58` `markReadAndApplyReplies` (active, :99), behind `routes/receipt.ts:22`.
- `engine/delivery.ts:981` `acceptDeliveries`.
- `engine/delivery.ts:1061` `recordDeliveryEvidence` (active only, :1094).
- Reply links: `engine/delivery.ts:1205` `buildReplyLinkWrite` (raw `IN ('delivered','acked')`, :1218 and :1226).

These ACK paths cannot provide queue-only disposition. Each one couples the transition with read receipts, cursors, acceptance or the cumulative seq.

### Sender projections

- `engine/delivery.ts:96` `projectedDeliveryStatus` and `:100` `serializeDelivery`.
- `engine/deliveryState.ts` `deliveryStateOf`.
- `engine/delivery.ts:1116` `readDeliveryStates`, via `routes/sendWait.ts:60`.
- `engine/delivery.ts:1246` `getMessageDeliveries`, behind `routes/delivery.ts:197`.
- `engine/deliveryReceipts.ts:38` `notifySenderDeliveryReceipts` (filter :73–76).
- `engine/dm.ts:918–922` embeds the **raw** `status` in the DM send receipt. `engine/dm.ts:939–948` holds the outbox recipients.
- `engine/senderIncarnation.ts:308`.

### Regression scripts with raw status SQL

These are under `packages/engine/scripts/`, not `src/`.

- `capacity-http-regression.mjs`: :73, :157–217 and :282–288.
- `pending-retention-regression.mjs`: :58.
- `a2a-review-regression.mjs`: :309–697.

### GET side effects

- `routes/dm.ts:298`, `routes/dm.ts:325` and `routes/thread.ts:182` read only `messages` and participants.
- The only GET write is the debounced `touchLastSeen` in the agent auth middleware (`middleware/auth.ts:89–91`). Issuance must add no write. The person path must also not attribute that touch to issuance.

### Hosted and external boundaries

- Node SQLite, PostgreSQL, D1 (one shared database across gradually deployed Worker versions), and durable actors.
- Durable actors keep one SQLite database per actor, so the reader floor must exist in every actor database.
- Control (layered-control) holds the signed-in session and calls the engine.
- `packages/actors-gateway` proxies but never touches the table.
- The SDK's ACK traffic is `markRead` (`packages/sdk-typescript/src/agent.ts:994`), `ackDelivery` (:1069), and the `delivery.ack`/`delivery.accepted` frames (`packages/sdk-typescript/src/ws.ts:1009` and :966). None of them can carry a handle.

## Persisted state (proposed)

- **Status `disposed`** on `deliveries`, plus a nullable `queue_disposition` JSON column holding `{prior_status, disposed_at}`. This is never `acked`, never `ackedAt` and never `settlement`. Disposition never sets `settled_at`, `acked_at`, `accepted_at` or any other evidence timestamp. Settled history retention for a `disposed` row ages from `queue_disposition.disposed_at`. The distinct status keeps every active-only reader (dispatch, replay, listing, capacity, backlog) excluding the row with no change. Disposition writes nothing else: no read receipt, no cursor, no `accepted_at`, no `explicit_consume`, no presence or `last_seen`, no reply link, no cumulative seq, no event, no receipt and no notification.
- **Table `queue_disposition_replays`**, keyed by `delivery_id`. It holds `workspace_id`, `recipient_id`, `dm_conversation_id`, `message_id`, `root_id` (null for top level), `disposed_at` and `replay_until`. It has no FK cascade from `deliveries` or `messages`. This replay proof survives queue-row pruning.
- **Table `engine_reader_floor`** (single row): `reader_version`, `disposition_writes` (`enabled|disabled`) and `updated_at`.
- **Table `engine_reader_heartbeats`**: `instance_id`, `reader_version` and `heartbeat_at`.
- On durable actors, each actor database carries its own floor row.

## Required reader changes (release A, before any write)

Every NOT IN guard above passes `disposed` through. If only the status were added, an older reader would:

- dead-letter disposed rows on expiry and overwrite the outcome;
- move them back to `queued` on defer (redelivery);
- overwrite them on fail;
- schedule futile actor alarms;
- block every cumulative ACK prefix;
- never prune them;
- leak `status:"disposed"` to senders through `dm.ts:918`.

Release A therefore must:

1. Exclude `disposed` from expiry, dead-letter, fail, defer and actor alarms.
2. Treat `disposed` as crossable in the cumulative barrier and in `cumulativeAckCursor`.
3. Add `disposed` to the settled retention predicates, keyed on `queue_disposition.disposed_at` rather than any settlement or evidence timestamp. This includes `idx_deliveries_settled_retention`, which needs a migration.
4. Project `prior_status` in every sender projection and never emit `disposed`.
5. Keep later genuine evidence: a legacy ACK, `markRead`, settlement or a reply on a disposed row behaves as it would on the prior status, with its normal effects. A pending reply link stays inert until such genuine evidence arrives.
6. Update the regression scripts.

## Enforceable persistent reader floor

The engine has no fence today. `db/migrationPlan.ts` and `db/migrate.ts` let a binary run against a database that holds migrations it does not know. Disposition writes are fenced as follows.

1. **Release A (reader-aware) ships first, with issuance and writes absent.** On boot and on every heartbeat it writes its `reader_version` to `engine_reader_heartbeats` and reads the floor. It refuses to serve, failing closed, if its version is below `reader_version`.
2. **Raise the floor** to `DISPOSITION_READER_VERSION` with a conditional update. The update succeeds only if every heartbeat in the liveness window is at least that version. Pre-A binaries write no heartbeat, so the heartbeat check cannot see them. Excluding them needs both of these on every deployment that shares the database, self-host included:
   - **Enforceable deployment admission.** A mechanism that stops a pre-A binary from starting against the database or receiving traffic. Examples are a pinned minimum version in deployment tooling, or a schema change that pre-A readers fail closed on. D1 gradual deployment must be at 100% with no older version in the rollout. Every durable-actor class must be redeployed.
   - **Drain or fence of old readers.** Every pre-A process and in-flight Worker version must be stopped or fenced off before the raise, not just superseded.

   A self-host upgrade note alone does not meet this gate. A deployment that cannot show both keeps the floor down, and the disposition endpoint returns 503 `queue_ack_unavailable` there.
3. **Enable writes.** `disposition_writes='enabled'` is allowed only when the floor is at least `DISPOSITION_READER_VERSION`.
4. **Fence inside the write.** Each disposition UPDATE and replay-table insert carries `EXISTS (SELECT 1 FROM engine_reader_floor WHERE reader_version >= N AND disposition_writes = 'enabled')` in the same transaction. A preflight read alone is not enough.
5. **Issuance** happens only while the same predicate holds, as last read within one heartbeat. Otherwise GET returns no handles.
6. **Monotonic floor.** Lowering below `DISPOSITION_READER_VERSION` is refused while any `disposed` row, `queue_disposition` value or replay row exists.

The model's tests cover a mixed heartbeat refusing the raise, a below-floor boot refused, and lowering refused after a disposition.

## Rollback through outstanding handles

- To stop writers, set `disposition_writes='disabled'`. Writes then fail inside the transaction with 503 `queue_ack_unavailable`, and issuance stops within one heartbeat.
- Roll the binary back to release A or later, never below it. A still reads every disposition correctly.
- Outstanding handles, including a handle whose committed response was lost, get 503 with zero writes. The client neither retries blindly nor falls back.
- After re-enabling within validity, the identical request returns `unchanged` for the committed row and `changed` for an uncommitted one.
- After expiry the client re-fetches. A disposed row is never reissued.
- Rollback below A needs a reviewed reverse data migration. None is authorized.

## Handles and keys

- **Format.** A handle is `base64url(version | kid_len | kid | iv(12) | tag(16) | AES-256-GCM(ciphertext))`. The AAD is `version | kid_len | kid`. The plaintext binds workspace, recipient person, DM conversation, message, delivery, scope (null or root), `iat` and `exp`. No raw IDs appear in clear.
- **Issuance** happens in memory on GET for eligible inbound rows only: recipient is the viewer, the row's workspace, DM conversation and root match the request scope, status is active, settlement is null, `expires_at` has not passed, and the row is on the loaded page. `exp - iat` is at most 15 minutes.
- **Resolution** rejects all of these with 404 `delivery_unavailable` and the same body, without disclosing binding details:
  - a non-canonical base64url encoding, a wrong version or an unknown kid;
  - a failed authentication tag (tampering) or a forgery under another key;
  - `exp <= now`;
  - `iat > now + skew`;
  - a lifetime over 15 minutes;
  - any binding mismatch with the request context, the body scope or the row.
- **Handle expiry never changes a delivery.** Only the existing `expires_at` expiry does.
- **Dedicated engine key ring.** It is versioned by kid and replica-consistent:
  - A new key becomes verify-capable on every replica first.
  - It may sign only after every live replica acknowledges it.
  - The previous key stays verify-only until `retired_at + 15 min + skew`. Removing it earlier is refused.
  - An unknown kid is rejected.
- **Without a key ring, or on an unqualified backend,** the server issues nothing and returns 503.
- The key's provisioning, storage, rotation cadence and replica distribution need a separate lifecycle review. No key or configuration action is authorized.

## Resolution, replay, expiry and pruning

- **Serialization.** Each request runs in one serialized transaction with a conditional single-row transition from active to `disposed`. Distinct concurrent handles for the same row converge: one change total, the rest `unchanged`.
- **Disposition proof.** A row with a matching binding and a non-null `queue_disposition` returns `unchanged`, whatever its current status. This holds even after later genuine evidence, such as a legacy ACK, moved it to `acked`. The reply writes nothing and never overwrites that terminal evidence.
- **Conflicts.** `acked`, `failed`, `dead_lettered` and settled rows with no disposition proof return 409 `delivery_conflict` and keep their evidence. So does an active row past its own `expires_at`, which is left to the expiry sweep.
- **Replay after pruning.** When the queue row is gone, a matching replay row with `now <= replay_until` returns `unchanged`. Otherwise the result is 404.
- **Replay window.** `replay_until = disposed_at + 15 min + skew + max replica lag`. Every valid handle was minted before the disposition, because disposed rows are never reissued. That holds only while issuance reads stay within the replica-lag bound, which is a backend proof item.
- **Independent retention.** The disposition record lives on the delivery row under settled history retention, now including `disposed` and aged from `disposed_at`. Replay proof lives in `queue_disposition_replays` until `replay_until`. Pruning one never deletes the other. Tombstones are pruned only after `replay_until`.
- **Exact scope.** Disposition applies to the one recipient delivery, shared across that person's devices. Distinct rows, the peer's rows and unrelated deliveries are untouched.

## Client rules

- Submit only after the row was received into the intended view. Never submit on prefetch, from counts, or for unloaded pages.
- Missing or empty `delivery_handles` means no action.
- After an uncertain transport failure, retry only the identical single-handle request, with bounded backoff, under the current signed-in scope.
- On 404, re-fetch the scoped page. Do not retry an expired handle.
- On 503, or on 404 from an old server, take no action and fall back to nothing.
- Never broaden to a peer-wide ACK.
- Do not log or persist handles in telemetry, URLs or local read cursors.
- Displayed-through stays device-local and advances only through contiguous displayed replies.

## Fixture coverage (synthetic)

`personQueueContract.test.ts` covers the following:

- **Fixture shape and GET.** Two roots, an ordinary message, two replies and an unloaded page. Zero-write GET issuance, with no handle for the viewer's own row or the unloaded row. Row lookup scoped by conversation and root, and no handle for an expired row.
- **Disposition, replay and concurrency.**
  - Disposing only the returned ordinary row, then one reply.
  - Unchanged read, acceptance, consume, reply-link, presence and cumulative records, with `settledAt` and `ackedAt` still null.
  - No reissuance; identical replay; lost response.
  - Concurrent handles and devices with exactly one change.
- **Validation and scope.**
  - Zero, two and malformed bodies rejected with 400 before writes.
  - 413 for an oversized body.
  - Foreign workspace, DM and root, and mixed scope, rejected with 404.
- **Handles and keys.**
  - Forged, tampered, unknown-kid, overlong-lifetime and expired handles rejected.
  - Expiry and re-fetch, with the delivery unchanged by handle expiry.
  - Key rotation with replica acknowledgement, overlap and refusal of early removal.
- **Authority.**
  - Revoked membership, an ended DM, failed browser checks and missing authentication.
  - Revocation while queued: membership, DM active, participant, DM workspace, handle expiry and delivery expiry re-checked inside the serialized transition, with zero writes.
- **Failure and evidence.**
  - Complete rollback when a failure is injected before commit.
  - 409 for a dead-lettered row that keeps its evidence; disposed rows excluded from expiry; a later genuine legacy ACK still lands.
  - A matching replay after that later ACK returns `unchanged` through disposition proof, with no write and the ACK evidence intact.
  - Replay after queue-row pruning, with retention aged from `disposedAt`; replay proof and disposition retention independent of each other.
- **Fencing and rollback.**
  - Reader-floor fencing and a monotonic floor.
  - Capability refused with 503 before any handle is opened, and writes disabled while a request is queued refused inside the transition.
  - Writer rollback through outstanding handles.
- **Unsupported servers and old clients.**
  - Unsupported servers closed: no handles, 503.
  - An old server's 404 with no fallback.
  - Only identical retries after a lost response.
  - An old client that omits handles changes nothing.

## Backend proof gate (unverified)

Before Control #502 is enabled, a separate Relaycast capability outside #766 must provide pinned tests for each supported backend. Without that proof the backend returns 503 `queue_ack_unavailable`. This proposal qualifies no backend. The tests must cover:

- participant-scoped lookup, scoped by conversation and root;
- authority and expiry re-checked inside the serialized transition, including revocation while queued;
- an authorized replay after later genuine evidence returning `unchanged` without overwriting it;
- disposition never setting `settled_at` or any evidence timestamp, with retention aged from `disposed_at`;
- the conditional single-row transition under concurrent devices, with two valid handles producing one change;
- complete rollback when a failure is injected before commit;
- an authorized replay after a lost committed response, returning `unchanged` even after queue pruning;
- binding evidence retained through the last valid expiry, across replica rotation;
- rejection of expired or revoked requests;
- the exact row leaving dispatch, retry, queue listing and active capacity only;
- sender projections and later genuine evidence preserved;
- the floor fence enforced inside the write transaction.

## Legacy rollout gate

- No GET-driven drain. Existing clients cannot submit handles.
- Before rollout, require one of these:
  - finite expiry for existing and new active rows, operational cleanup that includes the null-expiry backlog, and measured capacity under peak load; or
  - complete client migration plus verified backlog reconciliation.
- The default TTL alone is insufficient.
- Signed-in stream qualification stays separate.
- No rollout or data changes are authorized.
