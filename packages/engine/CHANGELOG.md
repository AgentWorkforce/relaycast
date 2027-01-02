# Changelog

All notable changes to `@relaycast/engine` will be documented in this file.

See the [root changelog](../../CHANGELOG.md) for cross-package release highlights.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased - Patch]

### Fixed

- Under a node liveness authority, `listAgents` for `active` reads stored-`active` rows node first, so it no longer walks the stored-`active` rows that build up on dead nodes (the sweep skips hosted rows under node authority). The SELECT is now three disjoint `UNION ALL` branches:
  - rows seen within the agent TTL, sought on `idx_agents_roster` `(workspace_id, status, last_seen)`;
  - quiet `via_node` rows, sought per candidate node on `idx_agents_location_node_liveness_revision`. The candidates are the distinct hosting nodes found by a recursive loose index scan whose checkpoint is missing or newer than `NODE_ONLINE_CANDIDATE_RECENCY_MS`;
  - the existing restore branch on `idx_agents_liveness_restore`.

  Results and probes are unchanged, and rows stay unordered. No new migration.
- On PostgreSQL, the TTL and checkpoint cutoffs of that read are now bound as whole-second `bigint` (new `sqlx.secondsBound`, the ceiling of the fractional cutoff; this is exact for `>=` and `<` on the whole-second columns) instead of `numeric`. A `numeric` bound cast `last_seen` and `last_heartbeat_at`, so their btrees could only filter, not seek the range. SQLite keeps the exact value.

## [15.3.1] - 2027-01-02

### Added

- `createActorRuntime` accepts `acceptLegacyCredentials` (default `false`). When `true`, an imported workspace keeps authenticating its legacy `rk_live_`, `at_live_`, `nt_live_`, `ot_live_` and `wh_live_` credentials over HTTP, WebSocket and inbound webhooks.
- With `acceptLegacyCredentials`, a workspace created on an actor still answers 401 to legacy credentials, and the actor still mints only `ar_` credentials.
- `@relaycast/engine/adapters/migration` exports the migration plan, the row encoding and digests, and the import protocol schema, without loading a database driver.
- Message triggers accept `coalesce` (`key_by`, `min_interval_ms`, `debounce_ms`, `max_wait_ms`, `max_count`) on `POST /v1/triggers` and `PATCH /v1/triggers/:id`, and return it.
- A trigger's action input gains `messages` (the batch, oldest first) and `batch`. `message` is now the newest entry of the batch. A batch holds one sender's messages.
- `sweepDueTriggerBuffers`, `nextTriggerFlushAt` and the optional `triggerWake` port let a host deliver a trigger's trailing batch. The Node and actor adapters run the sweep themselves.
- Migration `0101_trigger_buffers` (PostgreSQL `0030_trigger_buffers`) adds `triggers.coalesce`, `trigger_buffers` and `trigger_buffer_events`. Hosts that mirror the SQLite chain must copy it.

### Fixed

- A message that matched a trigger within 5 seconds of the trigger's last firing was skipped and never delivered. Matching messages now wait in a durable buffer and reach the action when the interval ends, in batches of at most `max_count`; a key that reaches `max_count` is invoked at once. A buffer stores at most 500 messages and counts further ones in `batch.overflow_count`.
- The 5 second interval applied to the whole trigger, so a match in one channel or thread suppressed a match in another. It now applies per thread and sender by default.
- A trigger whose action could not be dispatched lost the message and stayed muted for 5 seconds. The batch is now kept and retried with backoff as a new invocation, so delivery is at least once. A message is dropped, with a warning, only after it has waited one hour.

## [15.2.2] - 2026-12-29

### Fixed

- `getAgentByName` reads the agent row (with its node), its channel memberships and its oldest 50 unexpired `queued`/`delivered` deliveries in one statement instead of three. The statement is a `UNION ALL` of three tagged branches, each with its own index seek (`agents_workspace_name_unique`, `idx_channel_members_agent`, `idx_deliveries_agent_active_created`). Deliveries are ordered by `(created_at, id)` and capped before the rows are returned. Rows are decoded with the schema column codecs, so JSON and date fields keep their types on SQLite and PostgreSQL. `GET /v1/agent` now uses two statements (token lookup plus detail) instead of four. Node-liveness status is still checked on every read, and the response shape is unchanged.

### Security

- `POST /v1/agents/:name/takeover` and `POST /v1/agents/:name/revoke-token` now end the former holder's direct-node token (`POST /v1/agent/node-token`). Before, an `nt_live_` token minted with the shared agent token kept posting as the agent, and its open socket kept receiving deliveries. After `revoke-token` it could also recover a new agent token through `/recover`. Both operations now overwrite the direct node's token hash and clear its rotation slots in the same atomic batch, then close the node's sockets through `disconnectNode`, with retries. The former holder still gets `agent.identity_taken_over` before its socket closes. The node row stays, so the new holder mints a fresh node token as usual, and an older server refuses the old one after a rollback.
- A node-token mint, or an origin-node recovery over HTTP, that authenticated just before a takeover or revocation is refused with `409 agent_identity_conflict` instead of undoing it.
- Releasing an agent with `delete_agent` closes every socket of its direct node, not only those opened with a device token. The in-process registry drops frames that arrive on a socket it has already force-closed.
- The in-process registry's `disconnectNode` runs the same teardown as a dropped socket: the node and its agents go offline and dispatched work is rescheduled at once, instead of at a later liveness sweep.
- A takeover or revocation also fails the built-in releases still open on the agent's direct node with `agent_release_generation_conflict`, in the same atomic batch, and notifies their caller. The socket that could have answered them is closed, so they would otherwise stay `dispatched`. This includes a release whose frame was sent but not yet recorded, and one sent just before the socket closed.
- A node socket that authenticated before a takeover or revocation but attached after it is closed. The in-process registry re-checks the opening token after attach (`nodeTokenHash`), and the actor runtime refuses a direct-node socket grant issued before the change, and does not re-attach a socket whose close was lost. Nothing is sent to an unregistered socket until its token check settles. A grant issued in the same second as the change is refused too; the client reconnects for a new one.
- For hosts: no migration and no required change. `disconnectNode` must close every socket of the node, should run the host's usual lost-connection teardown, and should ignore later frames from them. A host that calls `handleNodeControlMessage` itself can pass the new optional `connectionNodeTokenHash` (the hash of the node token that opened the socket), which refuses an `agent.recover` sent between the revocation and the socket close. `attachAuthenticatedNodeSocket` now passes it to `attachNodeSocket` as `nodeTokenHash`.
- `isSafeExternalUrl` now defaults to `strict: true` (callers opting out for local/test URLs must pass `{ strict: false }`) and strips trailing FQDN dots (such as `https://localhost./`) before loopback, `.local`/`.internal`, and IP checks.
- Hardened A2A certification (`POST /v1/certify`, `POST /v1/certify/monitor`, `runCertification`) to require a workspace key, enforce SSRF checks on `agent_url` and normalized agent-card URLs (outside `environment: 'test'`), disable redirect following (`redirect: 'manual'`), add an 8s timeout to agent-card fetches, and avoid echoing raw non-JSON/internal response bodies on failure.
- Hardened A2A `fetchAgentCard`, `healthCheckAgent`, and `pingExternalAgent` (`runA2aHealthChecks`) to enforce strict SSRF checks on both target and normalized agent-card URLs, set `redirect: 'manual'`, reject 3xx responses, and bound `healthCheckAgent` with a 5s timeout.
- On self-hosted `GET /_relayfiles`, always send `x-content-type-options: nosniff`, and send `content-security-policy: sandbox` and `content-disposition: attachment` for active content types (`text/html`, `text/xml`, `application/xml`, `application/pdf`, `*+xml`, `*javascript*`, `*ecmascript*`).
- Full-payload outbound subscriptions (`POST /v1/subscriptions`) now require a workspace key (`403 forbidden` for agent tokens), and `visibleSubscription` restricts agent tokens solely to their own recipient-pinned `payload_mode: "signal"` subscriptions (`signal_agent_id = caller`). Agent tokens can still check `GET /v1/subscriptions/capabilities` and manage their own signals.
- `DELETE /v1/actions/:name` now rejects non-owner agent tokens and node/provider actions with `403 forbidden`, and `POST /v1/actions` rejects agent tokens attempting to shadow or overwrite global, node-scoped, or provider-owned actions with `403 forbidden`. Workspace keys retain full admin access and cross-agent re-registration of agent-hosted actions continues to work.
- `POST /v1/a2a/register`, `PATCH /v1/a2a/agents/:name`, and `DELETE /v1/a2a/agents/:name` now require a workspace key (`403 forbidden` for ordinary agent tokens), while continuing to return `403 device_token_forbidden` for device tokens.
- `POST /v1/triggers`, `PATCH /v1/triggers/:id`, and `DELETE /v1/triggers/:id` now require a workspace key. Trigger patterns are bounded to 256 characters, workspaces are capped at 100 triggers (`429 trigger_limit_exceeded`), and unsafe backtracking constructs (nested quantifiers, overlapping repeated alternations, overlapping unbounded repetitions, backreferences, and quantifier bounds over 100) are rejected with `400 invalid_pattern`.

## [15.2.1] - 2026-12-29

### Fixed

- `POST /v1/agents/:name/takeover` immediately clears both former shared-agent token slots and the former recovery proof, and moves origin-node recovery authority to an unissuable fence node so rollback cannot restore the former node's access, while retaining the agent ID and audit. In-flight proof enrollment and recovery recheck their authority at the atomic write. Proven `/recover` rotations keep their existing short token overlap.
- Under a node liveness authority, `listAgents` for `active`/`online` (and other non-offline statuses) no longer reads every offline row in the workspace to find restore candidates. The SELECT is now two disjoint branches joined with `UNION ALL`. Stored-status rows seek `idx_agents_roster` on `(workspace_id, status)`. The offline branch looks rows up by their saved `status_before_liveness_loss` through the new partial index `idx_agents_liveness_restore` on `(workspace_id, status, status_before_liveness_loss)`, so only offline rows whose saved status matches are considered. This narrows the lookup; it does not bound how many rows are scanned. Rows not hosted via a node, and rows whose node checkpoint is older than `NODE_ONLINE_CANDIDATE_RECENCY_MS`, are still skipped. Membership and probes are unchanged; rows come back stored-status first, and their order was never specified. New index migration: SQLite 0100, PostgreSQL 0029 (additive; `min_compatible_generation: 29`), actor bundle. Until a database applies it, the offline branch falls back to `idx_agents_roster`.

## [15.2.0] - 2026-12-29

### Added

- Mobile push alerts on the Node server ([docs/mobile-push.md](../../docs/mobile-push.md)): `PUT|DELETE /v1/mobile/push-device` registers a person's device with its `apns_topic`, and `POST /v1/notifications/owner-inbox` accepts an alert hint under a separate `oia_live_` credential and pushes it through APNs under each device's topic. Needs `RELAYCAST_APNS_PRIVATE_KEY_BASE64`, `RELAYCAST_APNS_KEY_ID` and `RELAYCAST_APNS_TEAM_ID` (or the `apns` option of `createServer`); without them devices can register and the alert endpoint answers `503`. The routes are mounted only when the host sets the `mobilePush` port. New tables `mobile_push_devices` and `owner_inbox_alert_{scopes,credentials,deliveries}` and `owner_inbox_alerts` (SQLite 0098–0099, PostgreSQL 0026–0028, actor bundle). Push registration is tied to the agent credential used to register and stops when that credential expires or is revoked.

### Fixed

- SQLite and D1 now look up a thread reply's `thread.reply` webhook recipients through `deliveries_message_agent_unique`. Before, without `ANALYZE`, they could search a workspace-leading deliveries index and filter the workspace's whole delivery history. This affects the D1 `pending_events` `INSERT … SELECT` and the sender-incarnation reply path. The `workspace_id` guard still applies (as a filter on SQLite), and the PostgreSQL SQL is unchanged.
- `getMessageDeliveries` keeps its workspace term out of SQLite index selection (new `messageDeliveriesQuery`, using `sqlx.unindexed`), so the read starts from `deliveries_message_agent_unique (message_id)`. Without table statistics SQLite could start from a `(workspace_id, ...)` index and walk the workspace's retained deliveries for each call. PostgreSQL emits the term unchanged.
- The node-binding lookup behind batched agent-scoped context events (`sendNodeContextEventsToAgents`, used by the delivery-expiry `delivery.failed` fan-out) is now served by key lookups when a chunk spans workspaces. The per-workspace OR alone could be planned as a scan of `agents`; a chunk that mixes workspaces now also binds a top-level `agent_id IN (...)`. To stay under D1's 100-bound-parameter limit, a chunk holds 32 targets (was 40). Results and send order are unchanged.
- `prepareAuthorityFanout` looks up a channel's or conversation's node-hosted members through an uncorrelated membership `IN` list (new `authorityFanoutAudienceQuery`), so SQLite starts from the audience and reads each member by `(workspace_id, id)`. The earlier correlated `EXISTS` walked every unreleased agent of the workspace on each send, once per channel post, DM, thread reply and inbound webhook message.

### Security

- Raised the minimum `ws` to `^8.23.0` (memory exhaustion through automatic pong responses, GHSA-37g9-w4hg-h9qr) and `hono` to `^4.13.26` (unchecked `Host` header in the AWS Lambda adapters, GHSA-fchq-xxfc-3c5m).

## [15.1.0] - 2026-12-27

### Added

- `GET /v1/agents/presence?skill=` matches a native agent’s declared skill ID or name and returns `matched_skill` alongside presence, subject to the usual observer and messaging filters.
- Outbound subscriptions accept `payload_mode: signal` on the new `/signal` write paths with recipient-scoped hints, signed delivery, retries and replay. `GET /v1/subscriptions/capabilities` advertises supported modes. Apply SQLite 0097 or PostgreSQL 0025 and upgrade all API servers and webhook workers before enabling signals.
- `POST /v1/hooks/:webhookId` reads the hook token from `cf-webhook-auth` when no `Authorization` header is sent, and verifies it exactly like a bearer token. Conflicting tokens return 401. The actors gateway also accepts this header for routing webhook POSTs.
- Messaging policy (docs/messaging-policy.md), dark by default: no behaviour changes until Control pushes a policy in mode `audit` or `enforce`. `PUT /internal/workspaces/:id/messaging-policy` (internal secret) replaces a workspace's snapshot (`generation`, `mode`, `defaultScope`, `people`, `guestGrants`, optional `agents`, and optional `relaycastWorkspaceId`, which must match the path, else `400 workspace_mismatch`, and `workspaceId`, ignored) in one transaction fenced on generation and body fingerprint, so concurrent pushes never mix; any body change needs a new generation (a generation at or below the stored one, or the same one with another body, is `409 stale_generation`; an identical replay `200`). Caps are `MESSAGING_POLICY_LIMITS` (10,000 people, 50 allow and 100 teams per person, 25,000 of each in all, 10,000 guest grants, 50,000 agents, ids up to 64 characters), so the largest body fits the gateway's 16 MiB `MESSAGING_POLICY_MAX_BODY_BYTES`. `GET` on the same path returns `{ generation, mode }`. New additive tables `messaging_policies`, `messaging_policy_people`, `messaging_policy_guest_grants`, `messaging_policy_agents` and `messaging_reply_grants` (SQLite 0096, Postgres 0023, actor bundle).
- Enforcement runs inside `sendDm` (and the A2A routes over it), group DM create, post and add participant, DM thread replies, channel posts (with attachments), inbound webhooks and relayfile integration messages into a channel that backs a DM or group DM (`404 channel_not_found`, `404 webhook_not_found`; ordinary channels are not gated), action invoke (caller to handler agent) and release (the policy runs after the name resolves and before the identity or generation guard, so a denial is exactly what a missing agent gets: `404`, or the absent `409` for `release-exact`). `audit` logs one `messaging_policy.would_deny` JSON line (workspace, agents, reason, surface; no content) and delivers; `enforce` answers `404 agent_not_found` (`404 action_not_found` for an action). Accepted messages record a 30-day reply grant for the conversation they were sent in, honoured only there; `reply_to_message_id` must name the recipient's message in the same conversation within those 30 days. Mode `off` costs one cached policy-row read per workspace every 5 seconds. A failed policy read uses the cached policy (`enforce` included), or admits the send only when this process holds none, and logs `messaging_policy.read_failed`. An applied push is written straight into the serving process's cache, and a full cache (1,000 workspaces) evicts mode-off workspaces before the least recently used.
- In `enforce` mode an agent caller of `GET /v1/agents/presence`, `/v1/console/agents`, `/v1/directory/agents`, `/v1/directory/search`, `/v1/directory/agents/:slug` (404), `/v1/console/stats` (`unique_agents`), `POST /v1/route` candidates and the members of a DM-backed channel sees only agents it may message (websocket presence is not filtered) (`audit` logs `messaging_policy.would_hide`). `GET /v1/agents?visible_to=<agentName>` (workspace key) and `GET /internal/workspaces/:id/agents?visible_to=` return the roster as that agent may see it.
- The actors gateway forwards the messaging policy and roster routes to the workspace actor.
- `PUT /internal/workspaces/:id/messaging-policy` accepts an optional `expectedGeneration` (integer, 0 to 2^53 - 1, below `generation`; else `400 invalid_request`). When present the push is a compare-and-set: the policy-row upsert replaces the row only `WHERE generation = expectedGeneration` inside the same transaction (SQLite, D1 batch and PostgreSQL), and the existing fence rolls the replacement back otherwise, so of concurrent pushes expecting the same generation exactly one applies. Expecting a stored row (above 0), the insert branch can never apply, so a row removed after the pre-read is a mismatch at 0, not recreated. The fence now admits only the transaction whose own upsert wrote the row (a per-push mark, restored to the body fingerprint before commit), so of identical concurrent pushes, with or without `expectedGeneration`, one applies and the others answer `replayed: true` without rewriting the snapshot. A stored generation other than `expectedGeneration` (0: none stored) is `409 generation_mismatch` with `error.details` `{ generation, mode }` of the stored policy, and nothing is written or written through to the cache. An identical replay of the stored generation still answers `200 replayed: true` whatever `expectedGeneration` says; `expectedGeneration` is not part of the replay fingerprint. Absent, behaviour is unchanged. `putMessagingPolicy` gains the `generation_mismatch` result.
- `POST /v1/agents/:name/desktop-owner-recovery` accepts an optional `expected_session_kind` (1 to 64 characters) and restores the owner of any Desktop registration whose stored `metadata.session_kind` is exactly that string, for the update and an idempotent replay alike. Omitting it means `codex`; a registration with a missing or non-string kind or session ID never matches (`409 desktop_owner_conflict`).

### Fixed

- PostgreSQL groups concurrent socket delivery updates and consecutive single-message acknowledgments within each workspace to reduce contention during channel fanout.
- PostgreSQL now commits the last page of a cumulative delivery acknowledgment and its replay cursor together. A failed final commit leaves that page available for retry.
- PostgreSQL now groups concurrent sender delivery receipts per workspace to reduce connection pool contention during channel fanout.
- PostgreSQL migration 0024 indexes delivery rows that can still change state so cumulative acknowledgments can skip retained terminal history. On large databases, schedule the index build during a maintenance window because it blocks writes to deliveries.
- `GET /v1/channels/:name/messages` and `GET /v1/messages/:id` now scope `reply_count` for observer tokens using `fetchThreadReplyStats`, matching `GET /v1/messages/:id/replies`.
- `GET /v1/messages/:id/replies` applies an observer token's `agent_ids` filter in SQL before `limit` pagination so disallowed replies cannot hide allowed ones behind an empty page.
- On Cloudflare D1, `POST /v1/messages/:id/replies` with an `Idempotency-Key` commits the reply, its receipt, the workspace event and any matching webhook outbox entry in one atomic batch. A retry within 24 hours returns the original reply even if the first request failed after the commit or KV lost the cached result. Concurrent requests with the same key create one reply. A different payload under the same key still returns `409 idempotency_key_reused`.
- A keyed thread reply whose receipt survives only in the database (the D1 receipt above, or the unsigned-reply claim kept when sender incarnations are enabled) is replayed while host admission refuses new sends, instead of returning the host's denial.

## [15.0.0] - 2026-12-21

### Breaking Changes

- `@relaycast/engine` requires Node.js `^22.20.0 || >=24.5.0`. Node.js 22.20.0 and 24.5.0 are the first releases of their lines linked with OpenSSL 3.5, whose default TLS group list includes `X25519MLKEM768` along with the classical groups. TLS 1.2 stays enabled. Node.js 22.14 through 22.19, Node.js 23, and Node.js 24.0 through 24.4 are no longer supported.

### Added

- `POST /v1/dm/guarded` requires an idempotency key and `expected_recipient_id`, checked inside atomic message admission. A reassigned name fails with `409 recipient_identity_mismatch`; old servers reject the new path.
- `POST /v1/agents/:name/device-tokens` (workspace key) mints or re-mints one device's token for a person (`type: human`) agent: body `{ agent_id, device: { id, name, kind: desktop|cli|web }, ttl_seconds? }`, response `{ agent_id, device, token, expires_at }`. One live token per (agent, device id), shown once and stored only as a hash in the new `agent_device_tokens` table (SQLite migration 0095, Postgres 0022; additive). `DELETE /v1/agents/:name/device-tokens/:device_id` revokes one at once. Tokens are `at_live_dv_…` / `ar_ad_…` agent credentials; their shape selects the device table, so authentication stays one indexed lookup and ordinary agent tokens are unaffected.
- Sends by a person agent store the server-owned `__relaycast_sender_device` and serve it as `agent_device` beside `agent_address` (DMs, group DMs, channel posts, thread replies, deliveries, webhooks and realtime events); `kind: unknown` for the shared token or an unbound node / workspace-key send (a person send through a device-bound node token carries that device instead). Caller-supplied `__relaycast_` keys are still dropped. Non-person senders carry no `agent_device`.

### Changed

- PostgreSQL skips redundant metadata writes on repeat direct messages when the existing reservation, channel and both active participants match.

- A person agent's sender address is `<person>@<device id>`, or `<person>@direct` for an unknown device; the person's direct node `machine_id` is still recorded for the roster but no longer used for the sender address. An address to a person matches whatever its machine part (display only).
- Identity recovery, takeover, `revoke-token` and agent deletion/release delete all of the agent's device tokens; `rotate-token` does not. A device token, and a node token minted with one, is refused (403 `device_token_forbidden`) by `rotate-token`, `POST /v1/agents/:name/recover` (as bearer auth), the node socket's `agent.recover`, and `POST /v1/agent/recovery-credential`, so it never obtains the shared token. `POST /v1/credentials/upgrade` refuses legacy agent device tokens (`at_live_dv_`, 403 `device_token_forbidden`; `ar_ad_` answers 409 `credential_not_legacy`), whereas legacy device-bound node tokens can upgrade in place while preserving their device binding. Device ids `unknown` and `direct` are reserved.
- A node token minted through `POST /v1/agent/node-token` with a device token is bound to that device (new nullable `nodes.device_token_hash`, in the same migrations): it authenticates only while that exact device token is live, so a device revoke, re-mint or expiry, a takeover, `revoke-token` or agent deletion ends it. Each node socket remembers the binding of the token that opened it (the actor runtime keeps it in the signed socket grant and in `_actor_sockets.device_token_hash`, added in place on existing actors). A revocation closes exactly the sockets opened with that device, whatever the node row's binding is by then. An expired device's socket is closed at its next heartbeat. A socket opened with a device-bound node token cannot `agent.recover` or `agent.register`. An upgraded legacy node token is also refused on the node WebSocket once its device is gone. A host that passes no binding (`connectionDeviceTokenHash` undefined) is judged by the node row's binding, never as unbound; `null` means tracked and unbound. Revocations name the device tokens they killed, and `NodeConnectionRegistry.disconnectNodeDeviceSockets` (optional) closes the sockets opened with them. Heartbeats check a bound socket's device through a cache (until its expiry or 5 minutes), not on every beat. The actor runtime re-checks the device when a grant connects, and tears down a replayed socket whose device is gone. Agent delete closes the direct node's sockets. A post over a bound node token as its person carries that device as `agent_device`. Node tokens minted with the shared token are unchanged.
- A direct node posts to a channel only as its own agent (its implicit node's agent, or the agent located on it): any other `from` answers 403 `from_not_allowed`. Agents can no longer be bound or placed on another agent's direct node. Broker nodes are unchanged.
- A device token cannot register an A2A agent (`POST /v1/a2a/register`, 403 `device_token_forbidden`).
- `agent_device` is also served on reconnect replay of channel posts and group DMs and in workspace DM history. `ar_ad_` tokens are redacted in logs and observer text.

### Fixed

- `GET /v1/messages/:id/replies` gives a scoped observer token a thread parent whose `reply_count` and `last_reply_at` cover only the replies its `agent_ids` filter allows. They used to count every reply.
- Hardened device-bound node socket lifecycle: retry transient failures when closing revoked device sockets, isolate individual dead-device socket teardown failures on actor wake so sibling teardowns still run, and check untracked direct-node checkpoint heartbeats against cached node device liveness (evicting cache on revocation).
- SQLite FTS search filters hits by workspace rowids before message lookup and BM25 scoring.

## [14.1.0] - 2026-12-17

### Added

- `POST /internal/workspaces/:id/owner-approval-decisions` wakes one agent with a private DM for an `approved`, `denied`, or `expired` owner-approval request. Optional `decided_at`, `approval_id`, and `approval_expires_at` are included when sent; an approved notice names the approval id and its expiry. The DM carries no secret. The idempotency key is `owner-approval-decision:<request_id>` or `owner-approval-decision:<request_id>:<recipient_agent_id>:<decision>`.
- `POST /v1/dm/{conversation_id}/threads/{thread_id}/read` moves the calling agent's cursor in one DM thread. It creates no receipt, acknowledges no delivery and leaves the conversation's unread count alone.
- DM history and DM thread parents return `unread_reply_count` and `last_read_reply_id` for the calling agent.
- `GET /v1/dm/conversations` returns `thread_id` and `reply_to_message_id` on `last_message`.
- New table `dm_thread_reads` (SQLite `0094_dm_thread_reads.sql`, PostgreSQL `0021_dm_thread_reads.sql`). Apply it before serving this version; existing tables are unchanged.

### Fixed

- `GET /v1/dm/conversations` previews the numerically newest message. Text order could pick an older 17-digit id over a newer 18-digit one.

## [14.0.0] - 2026-12-16

### Added

- DM history (`GET /v1/dm/{conversation_id}/messages`) returns `thread_id`, `reply_count` and `last_reply_at` per message.
- Thread reads (`GET /v1/messages/{id}/replies`) return `conversation_id` on DM-backed parents and replies, and `last_reply_at` on the parent.
- Deliveries return `reply_to_message_id`, plus `conversation_id` for DM messages. The workspace `thread.reply` event message carries `reply_to_message_id`, the immediate parent; `parent_id` remains the canonical root.

### Changed

- Server packages (`@relaycast/engine`, Docker image, `actors-gateway`, `actors-workspace`, `observer-dashboard`, and `observer-router`) are relicensed from FSL-1.1-ALv2 to BUSL-1.1 with an Additional Use Grant permitting internal production use up to 10 active agents across an organization (converting to Apache-2.0 after 4 years; SDKs, CLI, MCP, types, React, A2A, and OpenClaw remain Apache-2.0). `relaycast-engine --license` prints the embedded license and notice.

### Fixed

- Replayed DM thread replies include the same `conversation_id` as live replies so clients can route them to DM subscribers.
- DM thread replies page in numeric snowflake order, so DM threads spanning the 2025-10 change from 17- to 18-digit ids no longer misorder or skip replies at cursors. Channel thread reads are unchanged. No schema change: the existing `idx_messages_thread` still seeks the thread.
- Thread reads and reply stats only count replies in the parent's workspace and channel.

## [13.0.0] - 2026-12-07

### Breaking Changes

- Custom durable WebSocket adapters must implement `sendDurableDeliveryBatchToProvider` on the actual socket owner; otherwise durable work stays queued, with no split send/mark fallback.
- Out-of-process socket owners must use the `sendDurableDeliveryBatch` node-control export and keep writes and delivered-state commits inside their cumulative-ACK barrier. Callers must chunk pages: more than 50 frames is rejected.
- Connection-scoped bare cumulative ACKs require the actual current `providerConnectionId`. Missing owner identity keeps these ACKs closed; a supersession flag alone is insufficient.
- Hosts retrying one logical control frame must retain its opaque `createNodeControlFrameContext` across attempts, preventing recipient-generation changes.
- Upgrade the matching hosted adapter with Engine.

### Added

- Agents can immediately add or remove their own immutable workspace leader membership through agent-token `POST`/`DELETE /v1/workspace/leaders/self`, without approval.
- Workspace leader changes are audited, including no-op requests, while preserving administrator patterns and other agents.

- Bind original DMs and replies to approved sender incarnations with proof of possession; deployments must opt in and use canonical enrollment.
- Prevent replay across sender generations.
- Add a purpose-scoped historical observer for qualified sender metadata.

- Optional authenticated sender `reply_required` intent for direct DM/channel sends, immutably persisted with idempotency conflict detection. Receivers explicitly opt in through Fleet `relay:reply-intent-v1`, HTTP delivery `reply_intent_v1`, or polling `include_reply_intent=true`; omission remains unknown and legacy payloads stay unchanged.

### Fixed

- A bare cumulative ACK never consumes a queued predecessor. Failed rows keep their metadata and pin the replay cursor while allowing exact higher delivered rows to be acknowledged. Pruned positions can be crossed only below the freshly checked allocation counter; future unallocated sequences cannot advance it. Each atomic ACK page rechecks current status and read effects against concurrent fail/defer operations. Named `delivery_id` ACK semantics are unchanged.
- Socket-owner send/mark serialization prevents a fast cumulative ACK from being discarded while a successful delivered-state commit is still pending. Mark failures remain replay-uncertain.
- `POST /v1/messages/:id/read` now sends the sender `delivery.acked` and wakes a send waiting with `wait_ms` for each delivery the read moves to `acked`. Previously the sender's view stayed at `delivered` and the send ran out its full budget.
- A repeated read sends no duplicate notification; a reply applied by the same read still sends `delivery.replied`, even if sending `delivery.acked` failed.
- Recover verified qualified receipts independently of fresh delivery-policy and Control resolver outages, with immutable admission-time delivery responses.
- Recover semantically identical unsigned reply retries after cache loss.
- Refuse qualified replies involving external A2A proxies.
- Retain millisecond authority observations and positive subsecond lifetimes without regressing an older same-revision snapshot.
- Preserve channel context on qualified reply streams and durable replay.
- Preserve current schema guards when an unfinished actor import crosses an upgrade.
- Advertise sender challenge deadlines at their persisted second boundary.

### Security

- Sender delivery receipts (`delivery.delivered`, `delivery.acked`, `delivery.replied`) now carry the message's `channel_id` and `channel` (channel posts) or `conversation_id` (DMs), so observer-token channel and DM filters apply to them on the live workspace stream and in `GET /v1/workspace/events`. Previously these receipts had no channel or conversation context, so an observer limited to other channels, or without DM access, still received the message id, delivery id, recipient and timing for every delivery in the workspace. This affects every ack path (`POST /v1/deliveries/:id/ack`, `POST /v1/messages/:id/read`, node `delivery.ack`, `http_push` ack modes) and the delivered and replied receipts.
- Sender delivery receipts without channel or DM context are visible only to observers with access to every channel and DM. Older receipts are matched to their message's channel or DM on `GET /v1/workspace/events`.
- Observer `agent_ids` and `created_after` filters now match a sender delivery receipt by its message's author and creation time, not its recipient or the receipt's time.
- `observerAllowsEvent` takes an optional third argument, the receipt's message (`{ agent_id, created_at }`). Custom `RealtimeBus` implementations must pass the new optional `observerMessage` from `publishToWorkspaceStream` through to it; without it, those filters reject sender receipts.

## [12.16.0] - 2026-11-27

### Added

- `summarizeIdentityFailure(result, mode, expectedRole?)`, `DB_LOGIN_ERROR_CODE` (`AR_DB_LOGIN`) and `DB_LOGIN_DOCS_URL` from `@relaycast/engine/adapters/postgres`: a pure one-line summary of a failed `verifyIdentity` result. A master/superuser-shaped login (any of `not_superuser`, `not_createrole`, `not_createdb`, `not_replication`, `not_bypassrls`, `no_privileged_memberships` failed, or a reachable `rds_superuser`/`azure_pg_admin`/`cloudsqlsuperuser`/`alloydbsuperuser`) is named as such with the reason and the `configure-rds.sh` fix; a login other than the expected role names both; anything else lists the failed checks. `migrate`, `verify-db` and the other verified commands print it on stderr before the identity check list, and `PostgresIdentityError` (new optional `expectedRole` argument and `summary` property) leads its message with it. `verifyIdentity`, its checks and SQL, the check list, the `refusing: ...` line and exit code `65` are unchanged.

### Changed

- Upgraded `better-sqlite3` to `^13.2.0` (Node-API prebuilds) and declared `"engines": { "node": ">=22.14.0" }` for Node.js 22.14+, 24, and 26 compatibility.

### Fixed

- `getMessages`, `getDmMessages` and `getDmMessagesForWorkspace` order and compare message ids numerically, by `(length(id), id)`, instead of as text. Snowflake ids are decimal TEXT that widened from 17 to 18 digits in October 2025, so history spanning that change was misordered and `before`/`after` cursors skipped messages across it. Each page is read as at most three index range reads, one per id width, so an empty poll after the newest id stays an index seek. The new `idx_messages_channel_length_id` index `(channel_id, length(id), id)` replaces `idx_messages_channel_time` (SQLite migration 0090, Postgres 0014, where the id is indexed `COLLATE "C"`).

### Security

- Reject confusable agent names across `POST /v1/agents`, node `agent.register`, and `spawn`: names must be 1–128 printable non-whitespace ASCII characters (`0x21`–`0x7E`), blocking whitespace, control characters, zero-width/bidi characters, and non-ASCII homoglyphs with `400 invalid_agent_name`, and reserved names (`__relay_webhook__`, `#released-`) are matched case-insensitively. Active agent names are now enforced case-insensitively per workspace via `agents.canonical_name` and a partial unique index `agents_workspace_canonical_name_unique` (`WHERE canonical_name IS NOT NULL AND status <> 'released'`; SQLite `0089_agent_canonical_name.sql`, Postgres `0011_agent_canonical_name.sql`–`0013_agent_canonical_name_unique.sql`), returning `409 agent_already_exists` on case variants while preserving display casing and safely migrating pre-existing legacy rows. Releasing or deleting an agent clears `canonical_name` so the name can be re-registered under any casing. Re-exports `validateAgentName`, `canonicalizeAgentName`, `assertRegistrableAgentName`, `AGENT_NAME_MAX_LENGTH`, and `AGENT_NAME_PATTERN`.

## [12.15.0] - 2026-11-24

### Added

- Agent-token `GET /v1/deliveries/by-message/:messageId` returns `{ message_id, sender_agent_id, workspace_id, channel_id, delivery_reason }` for the calling agent's own queued or delivered, unexpired delivery of one message, without the inbox page limit. Unknown messages, messages addressed to another agent, and acknowledged or expired deliveries all return the same `404 delivery_not_found`, so it reveals no other recipient's delivery.
- `owner_approval` on channel posts and `POST /v1/dm`, validated against the v1 contract (including `prompt_approval` targets `<agent id>:<ref>:approve|deny` with no conditions, `pr_ops` targets `owner/repo#N:<op>`, `config_change` and per-action `conditions`; `400 invalid_owner_approval` otherwise) and stored in `messages.owner_approval` (SQLite `0087_message_owner_approval.sql`; Postgres `0008_message_owner_approval.sql` as `jsonb` plus `0009_message_owner_approval_immutable.sql`). A trigger on each dialect refuses any update that changes, clears or adds it except Cloud's one-time quote redaction (SQLite `0088_owner_approval_quote_redaction.sql`, Postgres `0010_owner_approval_quote_redaction.sql`), served by `POST /internal/workspaces/:id/messages/:messageId/owner-approval/redact-quote` (internal secret; `{ message_id, quote_redacted_at, already_redacted }`, `404 owner_approval_not_found`; advertised as `owner_approval.redact_quote` in `/internal/capabilities`), and the workspace actor keeps that trigger installed during an import. Strings containing U+0000 (which Postgres `jsonb` cannot store), approvals posted to a DM or group DM channel through the channel route, and approvals on a DM to an external A2A agent are `400 invalid_owner_approval`; a node token may attach an approval only for a `from` agent hosted on that node (`403 owner_approval_not_allowed`). It is part of the Idempotency-Key fingerprint. `GET /v1/deliveries/by-message/:messageId` returns it as `owner_approval` (or `null`); `dm.received` / `message.created` events, node `deliver` frames (live and replayed) and `GET /v1/deliveries` messages carry only `has_owner_approval: true`.

### Changed

- `deliverEvent` issues three sequential database steps before the first POST of an event's first delivery pass instead of eight: it reads the outbox row once, in parallel with the subscriptions, writes the initialized flag and the delivery rows in one atomic write (one transaction on PostgreSQL), and claims each target's delivery row directly. A retry pass, a pass with no matching target and a pass without a fetch keep the full path. Results are unchanged; a stale or expired row the direct claims skip is settled in the same pass.

### Fixed

- `attemptDelivery` no longer awaits `response.body.cancel()` after a webhook POST's headers have arrived, so a subscriber that keeps its response body open cannot hold the delivery. A cancel that throws synchronously used to turn a 2xx into a retryable failure; the delivery is now classified by its status.

## [12.14.0] - 2026-11-23

### Added

- Webhook payloads of `message.created`, `thread.reply`, `dm.received` and `group_dm.received` carry `data.recipients`: one `{ agent_id, agent_name, delivery_id, seq }` entry per delivery record of the event (the sender is not listed; a self-DM or a mailbox-rejected DM carries `[]`). A delivered body holds at most 500 entries and the outbox row at most 2,000; `data.recipients_truncated: true` marks a capped list. A list that would push the body over the 256 KiB webhook limit is cut to fit (UTF-8 bytes) with the same flag, instead of failing the delivery. The field is webhook-only.
- `filter.recipients` on event subscriptions (1 to 500 agent names or ids): matches an event with a listed entry in `data.recipients`, and the delivered `data.recipients` then holds only the matching entries. An event without a recipient list never matches. Stored entries past the first 500 are kept only for recipient-filtered subscriptions that want the event. An event with more than 2,000 recipients whose stored list shows no match is still delivered, with `data.recipients: []` and `data.recipients_truncated: true`, when the subscription's other filters match.
- `PATCH /v1/subscriptions/:id` partially updates `events`, `filter` (`null` clears), `url`, `headers` (replaced as a whole), `secret` (`null` clears), `signature_scheme` and `is_active`, with the URL and `whsec_` secret rules of create checked against the resulting row. The write is conditional on the signing scheme and secret that were read; a concurrent change returns 409 `subscription_update_conflict`. Changing `url` on a subscription with stored `headers` requires `headers` in the same request (a new map, or `{}` or `null` to clear them) and otherwise returns 400 `subscription_headers_required`, so credentials for the old endpoint are never sent to the new one; a `url`-only change is also conditional on the url and the absence of headers that were read. The route validates with `UpdateSubscriptionRequestSchema` from `@relaycast/types`.

### Changed

- The webhook outbox pre-check asks whether an active subscription wants the event (`events` and `filter`) instead of whether any subscription exists, so events no subscription matches write no outbox row. The read is bounded and cached per request; with more than 100 active subscriptions, or when the read fails, every event is enqueued as before. Inbound A2A DMs use the same pre-check as `/v1/dm`.

### Fixed

- PostgreSQL: `sqlx.jsonSet` stores a SQL NULL value as JSON `null`, as SQLite does, instead of nulling the whole document. A keyed or A2A-egress DM rejected by the recipient's mailbox failed its receipt stamp with a NOT NULL violation (500).

## [12.13.1] - 2026-11-20

### Fixed

- DM participant rules are applied consistently for agent tokens. For an agent that is not an active participant of a DM or group DM, `/v1/channels/:name` (detail, messages, members, read-status, update, topic, archive, leave, mute, unmute) and `/v1/messages/:id` (get, replies, reactions, readers) answer `404`, as does posting to the channel, including a node token posting as a non-participant `from`. `join` and `invite` are refused on DM-backed channels for every agent; add group DM members through `/v1/dm/:conversation_id/participants`. `GET /v1/search` and `GET /v1/console/messages` drop DM rows the agent does not participate in.
- The relayfile inbound bridge bounds the provider record it stores in message metadata, which is copied into the message row, webhook outbox and stream events. A record whose JSON exceeds 8 KiB (UTF-8) is stored as `record: null` plus `record_omitted: { reason: 'too_large', bytes, limit }`; other metadata, the message text and the idempotency fingerprint are unchanged. Hosts can change the limit with `relayfileRecordMetadataMaxBytes` in the engine config (`0` never stores a record; invalid values use the default).

## [12.13.0] - 2026-11-17

### Added

- `POST /v1/actions/:name/invoke` and `/v1/actions/spawn/strict-invoke` accept an optional `requester_agent_id` (an agent in the workspace) and an optional `requester_name`, which requires `requester_agent_id` and must equal that agent's current name (otherwise 400 `invalid_request`); the recorded name is always the agent's name. Both are returned on the invoke response and `GET /v1/actions/:name/invocations/:id`, and an Idempotency-Key reused with a different requester returns 409 `idempotency_key_reused`. The requester is a claim by the authenticated caller, not authorization.
- `GET /v1/workspace/leaders` resolves the workspace's leader patterns against registered agents; `PUT /v1/workspace/leaders` replaces or clears them. GET accepts a workspace key, agent token or node token; PUT requires the workspace key. Stored in the new nullable `workspaces.leaders` column (SQLite migration 0086, Postgres 0007); emits `workspace.leaders.updated` with `pattern_count`.

## [12.12.1] - 2026-11-17

### Changed

- Authenticated agent requests now refresh `agents.last_seen` at most once per 120 s (was 30 s) to cut heartbeat UPDATE load; the 5 minute liveness TTL is unchanged.

### Fixed

- `GET /v1/agents` under a node liveness authority returns in bounded time. It probed every distinct hosting node, eight at a time with a 2 s deadline each, so a roster of a few hundred direct agents took longer than the hosted caller's 15 s timeout. Probes now share a 1.5 s budget per request (`NODE_LIVENESS_PROBE_BUDGET_MS`), nodes whose row was checkpointed online go first, freshest first, and a node whose last checkpoint is older than any online node keeps is offline without a probe, as `GET /v1/nodes?status=online` already assumes. An agent whose node was not probed in time takes its status from that node's checkpoint: a node checkpointed `online` within that bound counts as live, so the agent keeps its stored status instead of turning `offline`. Probed nodes are decided as before.
- A message posted through an inbound webhook (`POST /v1/hooks/:id`) no longer matches `mentions` event-subscription filters. Its text comes from whoever holds the webhook URL, so an `@name` in it could deliver the post to an agent that subscribes to its mentions outside that channel. Its `message.created` event now carries `metadata.__relaycast_origin: "inbound_webhook"`. Channel and unfiltered subscriptions still receive it.
- The invocation sweep (`sweepTimedOutInvocations`) no longer sleeps 5 s inside a run or walks every open invocation. Each phase now handles at most `maxRowsPerPass` rows per run (default 50), oldest first, and gets its own share of `budgetMs` (default 4000 ms): an equal split of what is left over the phases still to run, so unused time carries forward and one slow phase cannot starve expiry or retries. A phase stops starting new work once its share is spent, and its cursor records the last row it checked, including rows it left open, so the next run continues from there. Never-dispatched rows are failed in sub-batches of 5, and each sub-batch's `action.failed` effects are sent before the budget is checked again, so a run overruns by at most one sub-batch and never fails a row without notifying its caller. The never-dispatched grace now works across two runs. One run records when it saw expired candidates, in `maintenance_cursors`. A run at least the grace later fails them, and only if they still have no recorded dispatch attempt. Expired never-dispatched rows that held a capacity hold without a strict placement token used to match neither failure path. They are now failed with `never_dispatched_expired`, and their slot is returned. Without that fix they stayed pending and restarted the sleep on every run. Pass `onReport` to get a per-run report of these counts.

## [12.12.0] - 2026-11-17

### Added

- `GET /v1/deliveries?after_seq=...` scans the caller's queue in sequence order while preserving retained delivery state.

## [12.10.1] - 2026-11-15

### Fixed

- `migrate-files-to-s3` uses create-only `PutObject` (`If-None-Match: *`) so it never overwrites newer bytes, fails on unreadable volume directories instead of treating them as empty, and `RELAYCAST_FILE_S3_ENDPOINT` rejects embedded credentials, query strings, and fragments.
- An agent whose name was released and registered again can publish skills again. Its predecessor's directory entry still held the workspace-unique slug, so `PATCH /v1/agents/:name` with skills, and registration with skills, returned `500`. The released agent's entry is now adopted. A slug held by a live agent returns `409 directory_slug_taken`.

## [12.10.0] - 2026-11-15

### Added

- Senders can tell whether the receiving software holds a message: a node's new `delivery.accepted` frame (or an `http_push` 2xx) marks the delivery `delivered` and sends `delivery.delivered` with `accepted: true`. A ws socket write alone stays `accepted: false`. See `docs/delivery-confirmation.md`.
- Delivery receipts and send responses carry a derived `state` (`queued`, `delivered`, `consumed`, `replied`, `failed`) plus `accepted_at`, `replied_at`, `reply_message_id` and `error`. A socket write without acceptance reads `queued`; `status` is unchanged.
- Agents can answer a specific message: `POST /v1/dm` takes `reply_to_message_id` (else `400 invalid_request`), a thread reply answers its parent, and the answered delivery becomes `replied` with a `delivery.replied` event to its sender. Nothing is inferred from conversation order.
- A reply to a delivery not yet handed over (raw `queued`, e.g. during reconnect replay) is kept and applied when the row is delivered or acked; a row that fails or expires never becomes `replied`.
- Message, thread, DM history and session responses expose `reply_to_message_id`.
- `POST /v1/dm` and `POST /v1/channels/:name/messages` accept `wait_ms` (0–2000, 1000 recommended) to answer once the deliveries are accepted, consumed, replied or failed, or with their current state when the budget ends.
- `delivery.ack` accepts `{ agent, delivery_id }` to ack one row, so an out-of-order success no longer hides an earlier unconsumed row from reconnect replay.
- The `node.register` reply lists `capabilities: ['delivery.accepted', 'delivery.ack.delivery_id']` (`NODE_CAPABILITIES`), so nodes can detect support without parsing versions.
- Migration `0081_delivery_confirmation.sql` adds nullable `deliveries.accepted_at`, `replied_at`, `reply_message_id` and `messages.reply_to_message_id` (no backfill). relaycast-cloud must copy it into `src/db/migrations/`.
- Hosts implementing `DeliveryWaiters` can add the optional `waitForDeliveryState` / `notifyDeliveryState` to support `wait_ms`; without them a send answers at once. `InProcessDeliveryWaiters` implements both.
- Node adapter: `SignedRouteFileStorage` over a `FileBlobStore` (`DiskBlobStore`, the default, or `S3BlobStore`), selected for the PostgreSQL server by `RELAYCAST_FILE_STORE=local|s3` and `RELAYCAST_FILE_S3_BUCKET` / `_REGION` / `_PREFIX` / `_ENDPOINT` / `_FORCE_PATH_STYLE`. `createNodeRuntime*` take `fileBlobs`. New `migrate-files-to-s3 [--from <dir>]` subcommand. `@aws-sdk/client-s3` is an optional peer dependency, loaded only when S3 is configured. `LocalFileStorage` is unchanged for callers.
- `GET /v1/agents/:name/card` returns the agent's A2A card (camelCase, A2A spec shape, `x-agent-relay` extension); `buildAgentCard` builds it. Register and `PATCH /v1/agents/:name` validate skills (with new `examples`) and `metadata.card` against the bounds in `@relaycast/types`; requests over them now fail with 400. The workspace card uses declared skills (`<agent>/<skill id>`) and excludes released agents.
- `POST /internal/workspaces/:id/expiry` moves or clears a live workspace's deadline (`setWorkspaceExpiry`, `MAX_WORKSPACE_EXPIRY_SECONDS`); `INTERNAL_CAPABILITIES.workspace_admin.expiry` advertises it.
- Workspace migration from PostgreSQL to durable-actors: `migration-preflight` and `export-for-actors` subcommands, `@relaycast/engine/adapters/actor` `ActorRuntime.importData` (the `begin` / `chunk` / `finish` / `open` / `abort` / `status` protocol; derived triggers are suspended while search indexes stay live, and the workspace answers `503 workspace_importing` until the operator opens it), sealed owner-only exports bounded by rows and bytes, and `MAX_IMPORT_BODY_BYTES` / `WORKSPACE_IMPORTING_CODE` from `@relaycast/engine/gateway`.
- `POST /v1/actions/spawn/strict-invoke` accepts the `relay.spawn.invoke.logical/1` contract, pins builtin placement and retries to the exact node id, and permits only `worker_cwd` rematerialization for the same logical request and key. A server-owned response marker proves the contract was applied. `POST /v1/actions/spawn/replay` performs a lookup-only read of an existing caller-scoped claim without creating, placing, reserving, or dispatching work; a same-key strict-invoke retry resumes definitely-unsent work.
- `relay.spawn.invoke.logical-replay-resume/1` adds an explicit, separately proven replay capability. `/spawn/replay` may resume only an originally marked pre-dispatch claim from its persisted materialized input; it never creates or falls back, and unmarked, dispatched, terminal, or unknown-send claims never resend.
- New `@relaycast/engine/adapters/postgres` connection layer and `relaycast-engine migrate` / `verify-db` CLI for self-hosted PostgreSQL, with verify-full TLS and a pinned CA; neither creates schemas or roles. Targets schema `public` of a dedicated database; the CA file may also come from `NODE_EXTRA_CA_CERTS`.  See `docs/self-host-postgres.md`.
- The server serves from PostgreSQL when any `RELAYCAST_DATABASE_*` variable is set, including message, directory, skill and routing search; the container image adds `migrate` and `verify-db` subcommands. Single-replica only.
- Hosts can supply a message-search backend through the optional `search` engine dependency (`SearchIndex`); without it, existing SQLite search behavior is unchanged. Configured backend errors propagate without falling back to SQLite.
- `CollectorTelemetrySink` / `createCollectorTelemetrySink`: an opt-in `TelemetrySink` that projects observations and exceptions into a version 1 export envelope (`EXPORT_ENVELOPE_VERSION`, `projectObservation`, `projectException`) and POSTs bounded batches to a self-host collector in its `agent-relay.analytics.batch/v1` wire shape (`{ schema, events }`, each event `version`, `event_id`, `occurred_at`, `component`, `deployment_id`, `event`, `trace_id`, optional `workspace_id`, `properties`; `tenant_id` is never sent, since Relaycast is a native workspace with no separate tenant model: workspace events carry `workspace_id` only, installation-wide events neither). `trace_id` is mandatory and never invented: it is the engine request id (`ObservationFor.traceId`, set by `emitServerEvent` from the request id; an exception's context `request_id`), and it stays the same across retries and `413` splits, as `event_id` does. `projectObservation` / `projectException` return `null` for an event without a well-formed trace id.
- Analytics allowlist: `ANALYTICS_FIELD_RULES` gives every exported field a value rule (`id`: opaque engine ids only, checked by `isOpaqueId`; `count`; `number`; `flag`; `enum`: a fixed value set, anything else becomes `other`), `ANALYTICS_EVENT_FIELDS` lists each observation kind's exported fields, and `ANALYTICS_DROPPED_FIELDS` names the observation fields that are never exported (`agent_name`, `invited_agent_name`, `channel_name`, `command`, `action_name`, `slug`, `skill`, `emoji`, `provider`). Origin strings are reduced to registered enums (`origin_app`, `origin_actor_type`, `origin_client` from `REGISTERED_ORIGIN_APPS`, `REGISTERED_ORIGIN_ACTOR_TYPES`, `REGISTERED_ORIGIN_CLIENTS`; `unknown` when absent, `other` otherwise); the origin actor name and client version are never exported. Exceptions export only a registered classification: `error_name` from `REGISTERED_ERROR_NAMES` (otherwise `unregistered`), `error_code` only when in `REGISTERED_ERROR_CODES` (otherwise omitted) and an allowlisted `operation`. The registries are the only path: a name or code that merely matches a code-like pattern is not exported, and messages and context never are.
- Collector delivery: queue count, queue bytes, batch count, batch bytes, event bytes, flush interval, attempts, request timeout, delivery deadline and shutdown timeout are all bounded and configurable (`queueMax` 1000, `queueMaxBytes` 1048576, `batchMax` 50, `batchMaxBytes` 262144, `eventMaxBytes` 8192, `flushIntervalMs` 2000, `maxAttempts` 3, `requestTimeoutMs` 5000, `deliveryDeadlineMs` 60000, `shutdownTimeoutMs` 5000). These are conservative producer defaults; the collector contract does not publish numbers. Byte budgets are measured in serialized UTF-8 bytes (`utf8Bytes`, `wireEventBytes`, `WIRE_BATCH_FRAME_BYTES`): an event over `eventMaxBytes` is dropped and counted as `oversized`, batches are formed under both `batchMax` and `batchMaxBytes`, and when the queue count or byte budget is exhausted the newest event is dropped and counted as `queueFull`. The per-event delivery deadline starts at enqueue and covers queued time, all attempts and all waits; a batch uses its earliest event's deadline, retries and `413` splits never reset it, each request timeout is clipped to the time left, and exhausted events are dropped and counted as `expired`. Only `204` is acceptance; `200`, `202`, `206` and any other `2xx` are protocol errors, retried within the budget and then counted as loss. Collector responses follow the collector contract: `400` and other `4xx` are terminal and counted as `rejected`; `401`/`403` are terminal configuration failures (counted in `configFailures` and logged with a `CONFIGURATION FAILURE` prefix under their own rate limit); redirects use `redirect: 'manual'` and are never followed or retried with the token; `413` splits the batch to a bounded depth and a single event that is still too large is counted as `oversized`; `429`/`503`/`507`/other `5xx`/timeouts are retried. `Retry-After` is honored only as unsigned decimal delta-seconds, capped at 30 s and clipped to the delivery and shutdown deadlines (HTTP-dates and malformed values are ignored; `0` never allows extra attempts). `stats()` reports `enqueued`, `exported`, `dropped`, `queueFull`, `oversized`, `configFailures`, `rejected`, `expired`, `failedBatches`, `retries`, `splits` and `queuedBytes`. Failures log a rate-limited stderr line and are never re-captured. The URL is the complete endpoint including `/v1/events` (no path is appended) and must not carry credentials, a query string or a fragment; it must be https except for loopback, `*.svc` / `*.svc.cluster.local` and single-label hosts.
- `createNodeRuntime` / `startServer` accept `telemetryCollector: { url, bearerToken, deployment, queueMax?, queueMaxBytes?, batchMax?, batchMaxBytes?, eventMaxBytes?, flushIntervalMs?, maxAttempts?, requestTimeoutMs?, deliveryDeadlineMs?, shutdownTimeoutMs? }` (an explicit `telemetry` still wins). `bearerToken` and `deployment` are required, with no hostname fallback: a missing one throws `CollectorConfigError` with code `missing_telemetry_collector_token` or `missing_telemetry_collector_deployment_id`, and a malformed deployment id throws `invalid_telemetry_collector_deployment_id`. `NodeRuntime.closeTelemetry()` drains the sink and `RunningServer.stop()` awaits that drain. Without the option the no-op sink is unchanged.

- Collector review repairs (#636): `exportProperties(event)` re-projects properties at the wire through the per-kind allowlist and the fixed exception classification, so a hand-built `ExportEvent` cannot export `agent_name`, other product facts, or raw exception names/codes. `EXPORT_EVENT_SCOPES` fixes each kind's scope (observations: workspace; `exception`: installation-only, `workspace_id` always null) and `validateExportEvent(event, identity?)` returns an `ExportEventInvalidReason` (`unregistered_kind`, `missing_trace_id`, `missing_event_id`, `missing_workspace_id`, `unauthorized_workspace_id`, `tenant_id_not_allowed`, `deployment_mismatch`, `component_mismatch`); the sink counts refused events in `stats().invalid` (`CollectorTelemetryStats`) and the HTTP transport refuses such a batch before sending. Non-`204` `2xx`, `507` and redirects are counted in `protocolErrors`, `storageFailures` and `redirects`. The bearer token must match `BEARER_TOKEN_PATTERN` (visible ASCII, no whitespace), else `invalid_telemetry_collector_token`; a deployment id equal to the replica hostname (`replicaHostnames`, by default `os.hostname()` and `HOSTNAME`) is refused with `invalid_telemetry_collector_deployment_id`. `resolveTelemetryDestination` / `TELEMETRY_DESTINATIONS` and `telemetryDestination` on `createNodeRuntime` / `startServer` select `none` or `collector` explicitly (`missing_telemetry_collector_config`, `unsupported_telemetry_destination`). New options `backoffMs` (500) and `retryAfterMaxMs` (30000, at most 30000). The batch being sent counts against `queueMax` / `queueMaxBytes` (`inFlight`, `inFlightBytes`); `413` split halves inherit the parent's delivery deadline; an attempt that outlives its timeout is abandoned even if the transport ignores `timeoutMs` (`attemptTimeouts`). `workspace_id` must match the native workspace-id grammar (`isArWorkspaceId`, exported as `workspaceIdOf`); observations with any other workspace text are counted `invalid` and never sent, and exceptions never carry a workspace id. At the shutdown deadline the batcher aborts the in-flight attempt through the new `BatchAttempt.signal` (the HTTP transport cancels its fetch), counts that batch once as dropped and ignores a late completion; no exactly-once delivery is implied.

### Changed

- Server packages (`@relaycast/engine`, Docker image, `actors-gateway`, `actors-workspace`, `observer-dashboard`, and `observer-router`) are relicensed from Apache-2.0 to FSL-1.1-ALv2 (earlier releases and prior Apache-2.0 contributions retain Apache-2.0; SDKs and client packages remain Apache-2.0).
- `markDeliveriesDelivered` returns `{ delivered, replied }` instead of an id list. `acceptDeliveries`, `ackNodeDelivery` and `ackDeliveriesUpToSeq` also return `replied_delivery_ids`, and `ackDelivery` returns `repliedDeliveryIds`.

### Fixed

- S3 file storage: the startup bucket check is bounded (30 s, with a 5 s connect timeout on every S3 request), so an unreachable endpoint fails startup with an error instead of hanging it; `migrate-files-to-s3` reads `files` rows in primary-key pages after the runtime identity checks; a read an S3-compatible store returns without a checksum logs a one-time warning.
- The node sweep's ordered per-agent ws redrive stops at the first never-attempted row younger than `NODE_REDRIVE_INITIAL_GRACE_SECONDS` (60 s), leaving it to its live send; a later sweep redrives it if that send was lost. A live send whose `delivered` mark had not committed was otherwise re-sent on the same socket.
- `node.heartbeat` recomputes the node's capability union only when the beat changed its provider's capabilities, or at most every `NODE_UNION_REPAIR_INTERVAL_MS` (5 min) per node to repair a manifest written out of band; load, agents and liveness still refresh on every beat. `refreshNodeAggregate` takes `capabilities: false` to skip the union.
- PostgreSQL pool: TCP keepalive, a connect timeout (`RELAYCAST_DATABASE_CONNECT_TIMEOUT_MS`, default 10 s), a runtime query timeout (`RELAYCAST_DATABASE_QUERY_TIMEOUT_MS`, default 60 s) and `idle_in_transaction_session_timeout` (`RELAYCAST_DATABASE_IDLE_IN_TRANSACTION_TIMEOUT_MS`, default 60 s). A connection-fatal error destroys the client and returns its pool slot, including when drizzle's `transaction()` fails at `BEGIN` and never releases it. `/health/ready` and `/health/live` probe the database.
- `sqlx.all` returns plain objects on SQLite handles that give drizzle positional rows (the workspace actor adapter), so raw reads such as the inbox's unread channels and recent reactions no longer serialize as tuples.
- PostgreSQL: delivery seq allocation locks recipient agent rows `FOR NO KEY UPDATE` instead of `FOR UPDATE`. The message insert's foreign-key share lock on the sender row conflicted with `FOR UPDATE`, so concurrent posts by members of one channel deadlocked (SQLSTATE 40P01). `runAtomicWrites` also retries a deadlock-victim transaction built from a builder up to three times, logging each retry.
- Strict exact-node spawn persists pre-dispatch placement and reservation
  ownership atomically on SQLite, D1, and PostgreSQL. Same-key retries resume
  only definitely-unsent work on the selected node; concurrent retries cannot
  reserve twice, and unknown socket-send outcomes are not auto-replayed.
  Recovery retains accepted dispatches while workers register, rejects
  action-only providers before reservation, fences stale same-second retries
  with a monotonic generation, and backfills immutable handler authority for
  registered invocations created before the snapshot migration.
- Workspace WebSocket message, update, and thread frames preserve arbitrary rich blocks; DM transforms retain blocks when present without changing DM send/storage support.
- Relayfile callbacks deliver valid Linear and Jira segment-glob events instead of dropping them with `path_mismatch`; matching resolves repeated slashes and dot segments while preserving case and percent escapes.
- Relayfile inbound callbacks deliver authenticated `file.deleted` events, preserving metadata and paths when no snapshot is available.
- Actor adapter: `ActorRuntime.fileStored(key, size)` records the size a gateway stored for a pending upload of the actor's workspace (in `_actor_kv`, kept for the upload URL's lifetime plus 15 minutes), and `SignedUrlFileStorage` takes an optional `storedSize` that `statObject` consults before its `statFetch` call (kept for gateways that predate `fileStored`), so upload completion no longer requires actor egress to the public origin.

## [12.8.0] - 2026-11-04

### Added

- `GET /v1/messages/:id/deliveries`: `{ message_id, deliveries: [{ id, agent_id, agent_name, status, created_at, delivered_at, acked_at, dead_lettered_at, error, read_at }] }`, one read joining `deliveries` to `read_receipts`, creation order, capped at 500 (`MESSAGE_DELIVERIES_MAX`). An agent token must be the message's sender; any other message is `404 message_not_found`. A workspace key reads any message; an observer token is gated like `GET /v1/messages/:id` (`messages:read`, or `dms:read` with `include_dms`, plus filters); node tokens are refused.
- `POST /v1/dm` responds with `delivery: { id, status, expires_at } | null`; `POST /v1/channels/:name/messages` responds with `deliveries: [{ id, agent_id, status, expires_at }]` capped at 50 (`SENT_DELIVERIES_RESPONSE_MAX`) and `deliveries_truncated`. Idempotent replays carry the same rows. Existing fields are unchanged.
- Sender-side delivery events through the agent-scoped dispatch path (workspace stream plus the sender's node `context.update`): `delivery.delivered` when `markDeliveriesDelivered` moves a row `queued` -> `delivered` (inline routing, the scheduled redrive, and node reconnect replay), and the new `delivery.acked` from `POST /v1/deliveries/:id/ack`, a node's cumulative `delivery.ack`, and `http_push` `on_2xx` / `response` acks. Payload: `delivery_id`, `message_id`, recipient `agent_id` / `agent_name`, `status`, `at`. Rows with no sender agent and self-addressed rows emit nothing. Every recipient-side emit, including the recipient's `delivery.delivered` on ack, is unchanged. `notifySenderDeliveryReceipts` resolves a whole batch in one chunked read (D1-safe), never one per row; `POST /v1/messages/:id/read` records the read without a `delivery.acked` (`message.read` already reaches the sender).
- `deliverPendingToNode` and `handleNodeReconnect` accept optional `DeliveryReplayDeps` (`realtime`, `nodeConnections`, `config`); the engine's node-control handler passes its `completionDeps`. Without them a replay delivers but tells no sender. `markDeliveriesDelivered` returns the transitioned ids; `ackDeliveriesUpToSeq` returns `acked_delivery_ids`; `DeliveryFanoutRecord` carries `expiresAt`.
- `POST /v1/nodes`: an `Idempotency-Key` without `X-Relaycast-Node-Token` makes a first enrollment recoverable. The minted token is derived from the key and request (like a rotation's replacement) and the row keeps the key/body binding in `rotation_idempotency_key_hash` / `rotation_request_digest` / `previous_token_expires_at` with `previous_token_hash` null; an identical proof-less retry inside 24 hours replays `201` with the same token. No schema migration. `createNodeToken`'s `rotationRecovery` option is now `keyedRecovery`.
- `@relaycast/engine/adapters/actor`: `ActorRealtime` runs the engine's realtime over a durable actor's sockets; `upgrade` / `upgradeNode` answer a socket grant instead of a 101.
- `SOCKET_GRANT_HEADER`, `SocketPrincipalSchema`, `SocketGrantSchema` and `isSocketGrant` describe that grant, exported from the actor adapter and `@relaycast/engine/gateway`.
- The actor runtime gains `onConnect` / `onMessage` / `onDisconnect` and a `sockets` option; a socket the actor cannot restore is closed `4012 actor restarted`.
- `toActorCloseCode` maps engine close codes into durable-actors' range (1008 → 4008, 1012 → 4012).
- `actorConfigFromEnv(env)` reads the actor's engine config from the self-host variables and throws `ConfigError` on a bad value; like `bin/serve.ts`, it trims `RELAYCAST_INTERNAL_SECRET` and treats blank as unset.
- `InProcessRealtime.setBackgroundScheduler` hands the adapter's fire-and-forget work to the host; unset, it runs detached as before.
- `loadActiveObserverToken(db, workspaceId, tokenId)` is exported from the node adapter.
- `@relaycast/engine/adapters/actor`: attached sockets are kept in the actor's `_actor_sockets` table (`ACTOR_SOCKETS_TABLE`, `ActorSocketTable`) and replayed on the next activation, so an actor's sleep costs its clients no reconnect.
- `InProcessRealtime.attachNodeSocket` takes `{ connectionId, earlyDrain }`; `nodeConnectionState` / `restoreNodeConnectionState` / `providerConnectionId` expose a node connection's binding to hosts that persist it.
- `ensureActorSchema(sql)` applies the engine migrations and the adapter's tables inside an actor call; read-only when current.
- `@relaycast/engine/gateway` exports `INTERNAL_CAPABILITIES`, the document `/internal/capabilities` serves.
- `NodeConnectionRegistry.isConnectionSuperseded?(connectionId)`: true once a reconnect's `node.register` moved the connection's provider to a newer socket.
- Socket grants are signed: `signSocketPrincipal` / `verifySocketPrincipal` / `canonicalSocketPrincipal` / `SOCKET_GRANT_MAX_AGE_MS` (also from `@relaycast/engine/gateway`); a principal gains `iat`, `nonce` and `sig`, and `onConnect` refuses one that is unsigned, tampered, older than 120 s or already attached (4401).
- `deriveKeyedWorkspaceId(bootstrapSecret, idempotencyKey)` in `@relaycast/engine/gateway`: the workspace id a keyed create lands on, so a gateway routes its retry to the same actor.
- `actorConfigFromEnv` reads `RELAYCAST_WORKSPACE_BOOTSTRAP_SECRET` (or `_FILE`) with `bin/serve.ts`'s exact-bytes semantics and `RELAYCAST_WORKSPACE_BOOTSTRAP_PROOF_REQUIRED` (`true` or `false`; anything else is a `ConfigError`), so a workspace actor runs the engine's keyed-create replay and bootstrap-secret proof policy.
- `NodeConnectionRegistry.isConnectionSuperseded?` is required of every registry that re-binds a provider to a newer connection; `handleNodeControlMessage` also takes `connectionSuperseded` and `supersededProviderName` per frame.
- `INTERNAL_CAPABILITIES` and `WORKSPACE_KEY_MAX_GRACE_MS` live in `engine/internalCapabilities.ts`, a module without database imports.

### Changed

- `POST /v1/nodes` no longer returns `400 node_rotation_idempotency_requires_current_token`; a key shorter than 32 characters is `400 node_rotation_idempotency_key_too_weak` with or without proof.
- `createActorRuntime` runs no SQL in the actor's constructor: the schema is applied inside the first call and commits with it, so a failed `create` leaves no half-built actor; a wake with a current schema runs no DDL.
- `/internal/workspaces/:id` and `/internal/workspaces/:id/api-key` answer 404 for another workspace's id on a single-workspace host (`config.workspaceId`), where `POST /internal/workspaces` is also a 404.
- The workspace actor binds no `DeliveryWaiters`: `GET /v1/deliveries?wait` answers at once inside an actor (its host long-polls).

### Fixed

- Prevent stalled webhook delivery attempts from overwriting a newer attempt’s status or retry deadline after their lease is reclaimed.
- Reduce database work during settled webhook outbox cleanup while preserving retention and deletion counts (migration `0082_pending_events_settled_retention.sql`).
- A direct agent whose client reconnects before the server notices the old socket stays online: the new socket supersedes the old one instead of being refused `provider_instance_conflict`, on the Node self-host and the workspace actor.
- After such a reconnect the agent's actions are invokable at once, instead of answering 503 `handler_unavailable` until the next heartbeat.
- Frames a superseded node socket still had queued are answered `connection_superseded`, so a stale `node.deregister` no longer removes the new socket's binding and actions; frames settling in-flight work still pass.
- A key push (`POST /internal/workspaces/:id/api-key`) that creates a workspace on a workspace actor keeps the pushed key's routing tag, so the workspace can mint credentials.
- `actorMigrationsCurrent` compares recorded names with the plan instead of counting rows, which read as current with superseded files recorded and a newer one missing.
- A keyed create's retry that reaches its actor after the gateway's keyring rotated keeps the workspace's original tag instead of answering 502.
- A superseded node socket's settling frames (`action.result`) resolve to the provider the connection held, so the dispatched invocation settles.

## [12.7.0] - 2026-11-03

### Added

- `GET /v1/deliveries` accepts `wait` (0–25000 ms). When the list is empty the request parks until a delivery is created for the agent, the wait expires or the client disconnects. A woken request lists again with the same `status` and `limit` and parks again for the rest of the wait if that is still empty. Only creation notifies: a poll filtered to `delivered`, `acked`, `failed` or `dead_lettered` is not woken by a transition into that status, only by a matching creation or the wait expiring. A blank `wait` is a 400. A parked request issues no statements.
- `DeliveryWaiters`, `InProcessDeliveryWaiters`, `MAX_DELIVERY_WAIT_MS`, `DELIVERY_NOTIFY_MEMORY_MS` and `EngineProviders.deliveryWaiters`. `routeDeliveryOutcomes` notifies the recipients of every created delivery beside routing it: socket pushes never wait on the notify, which is awaited after routing for at most 2 s and logged on failure or timeout. A waiter whose empty read started before a notify landed resolves at once. `createNodeRuntime` binds `InProcessDeliveryWaiters` and answers parked waits when it closes. The workspace actor binds none: a wait inside an actor call would hold its mailbox, so `wait` answers at once there. A host without the port answers `wait` at once.

### Removed

- `actions_provided` and `actions_available_to` on agent detail (`getAgentByName`, `GET /v1/agent`, `GET /v1/agents/:name`), and the workspace `actions` read that built them.

### Changed

- `node.heartbeat` reads no action rows unless the provider's action capabilities changed. Registration and heartbeats materialize before persisting the new capabilities, so a failed materialization is retried by the next frame.
- The writes that change which row may claim a workspace-global alias settle it in the same atomic unit. Registering an agent-hosted action demotes a default provider's alias of that name. Deleting an agent-hosted action, a provider pruning a global row or dropping `global`, deregistering a provider, and deleting a node promote the oldest default-provider row of each name left without a claimant (`claimOrphanedGlobalAliases`).
- A row edited outside the engine is corrected the next time the provider registers or changes its action capabilities; a heartbeat with unchanged capabilities leaves it.
- Agent retention keeps an agent that handles a registered action (`ownership_protected`).
- `deleteAction` deletes only rows registered through the API (no `handler_provider`) and throws `409 action_provider_owned` when a node provider offers every row of the name; a provider removes its actions by no longer advertising them.

### Fixed

- `GET /v1/nodes?status=online` under a liveness authority checks only nodes with a recent heartbeat checkpoint, so it no longer times out in workspaces with many historical nodes. The checkpoint bound (`NODE_ONLINE_CANDIDATE_RECENCY_MS`) leaves four minutes for a checkpoint shed under database pressure to land, so a node heartbeating through a three-minute overload stays listed. `status=offline` lists rows past the bound without checking them.
- `GET /v1/nodes` without `history` honors `limit` when `status` is set: rows are taken in `id` order and probing stops once `limit` nodes match. An observer's `active_agents` counts are read for the returned nodes only.
- Node list liveness probes run as a pool of eight workers instead of lockstep batches of eight, so one slow probe no longer stalls the seven beside it.
- The inbox mention lookup prefilters bodies with `instr(body, '@name')` instead of `LIKE`, so it stays within D1's 50-byte LIKE pattern cap for any agent name. Results are unchanged: `parseMessageMentions` is case-sensitive and needs the literal `@name`.
- `reconcileInventory` deactivates missing agents' node bindings and offlines the agents with one statement pair per 90-id chunk, all in one atomic batch. A node that drops more agents than one D1 statement can bind no longer fails the sync with `too many SQL variables`.
- `toErrorDetails` appends each `cause` message to `error_message`, so a Drizzle `Failed query: ...` log line carries the D1 reason (constraint, bind limit, overload).

## [12.6.2] - 2026-11-02

### Fixed

- `inventory.sync` completes and reschedules only spawn invocations, the only ones an agent inventory describes. Other open invocations dispatched to the provider (`task.run`, native-session delivery) are no longer redispatched to another node by a snapshot that never lists them; provider disconnect and the dispatch-timeout sweep recover them. The reply's `open_invocations` counts open spawns.

## [12.6.1] - 2026-11-02

### Changed

- `SqliteApiKeyAuthProvider` resolves a legacy credential and its workspace in one indexed query per kind, matching `ar_` verification: the agent, node and observer lookups join their workspace, and the current and rotation-grace slots match together. The returned principal and workspace rows are unchanged, including `expires_at` and `last_seen`.

## [12.6.0] - 2026-11-01

### Added

- `handleNodeControlMessage` accepts `workspaceDeadline` (a `WorkspaceDeadlineHolder`, exported from `@relaycast/engine/node-control`): heartbeats check the held `workspaces.expires_at` copy, every other gated frame reads the row and refreshes it.
- `handleNodeControlMessage` accepts `heartbeatCheckpoint: { role }` for a heartbeat the socket owner verified is identical to the last accepted one in the same liveness generation; the engine then skips the transition read and the drain.
- `NodeLivenessAuthority.invalidate?(workspaceId, nodeId)`. The engine calls it for an agent's direct node after a bind, unbind, recover, deregister, inventory adoption or release commits, so a socket owner stops acknowledging presence from memory.
- Migration `0080_nodes_context_reachable_index.sql`: partial index `idx_nodes_context_reachable`.

### Changed

- `node.heartbeat` re-materializes a provider's actions when its action-kind capabilities change or its persisted actions no longer match them; capacity changes (the broker's live-agent roster) do not prune and rewrite action rows.
- `node.heartbeat` updates the node aggregate, name and version in one statement (`refreshNodeAggregate`) and reads the drain state in one statement.
- `settleNodeOffline` scans only the agents routed through the settling node.
- `sendNodePresenceContext` starts from reachable nodes (`idx_nodes_context_reachable`) instead of every active binding in the workspace.

## [12.5.0] - 2026-11-01

### Removed

- Removed the `request.authenticated` observation kind (`ENGINE_OBSERVATION_FACTS`, `EngineObservationKind`) and its per-request emission; `@relaycast/types` drops `relaycast_server_request_authenticated`. Legacy-credential `Deprecation` / `Link` / `Sunset` headers are unchanged.

## [12.4.0] - 2026-11-01

### Added

- `listAgents(db, workspaceId, undefined, { names })` and `GET /v1/agents?names=` (repeated, 1 to 100) look up named agents in one query, with the same projection and presence as the roster.
- `GET /v1/agents` sends a weak `ETag` and returns `304` for a matching `If-None-Match`.

### Changed

- Under node liveness authority, `listAgents` pushes a sound status bound into SQL for every status but `offline`, leaves offline hosted rows with no saved pre-loss status out of the default roster's SQL once they are older than the recency window, and inspects each node once per call. Measured on the largest production workspace (7,388 roster rows): the default roster selects 679 rows and makes 386 authority calls instead of 7,015 rows and 7,015 calls; `status=waiting` selects 0 rows instead of 7,388.

## [12.3.0] - 2026-10-31

### Added

- Every deployment accepts both credential families: legacy `rk_live_` / `at_live_` / `nt_live_` / `ot_live_` / `wh_live_` through the existing lookups, and `ar_<ws|ag|nd|ob|wh>_<wsid>_<tag>_<secret><crc>` through one indexed query on the kind's table, scoped to the named workspace. `EngineConfig.credentialFormat` picks the family a deployment mints: `'legacy'` (default) or `'ar'`, which needs `EngineConfig.credentialTagger`. Deterministic workspace keys (idempotent and bootstrap creates) follow it; `ar_` derivation binds the workspace id and tag, and create replay recovers a key under every tag the tagger knows, so it survives keyring rotation, and skips `ar_` for a workspace id that is not a snowflake. A keyed node-token rotation replay recovers the committed token under whichever tag it carries.
- `createCredentialTagSigner(keyring)` / `parseCredentialKeyring(json)` (engine root and `@relaycast/engine/gateway`): the routing tag of a workspace's `ar_` credentials, `<version><10 base62 of HMAC-SHA256(key, wsid)>`, and its verification with the keyring alone. Rotation adds a version; a tag verifies with the version it names.
- `POST /v1/credentials/upgrade`: authenticated by a legacy credential of any kind, returns the `ar_` credential for the same principal. The legacy credential keeps authenticating (REST, `/v1/node/ws`, inbound webhook triggers) for `EngineConfig.legacyCredentialGraceSeconds` (default 30 days, at most 10 years), and only while the principal holds the `ar_` credential. The `ar_` credential has a random secret; the grace record keeps it sealed (AES-GCM, key derived from the legacy credential), so upgrading the same legacy credential again, or concurrently, returns the same one, and nothing outside the server's record rebuilds it. 10 upgrades per principal per minute. A workspace key upgrades only where `EngineConfig.allowWorkspaceKeyRotation` is set; elsewhere its control plane owns it and the route answers `403 workspace_key_rotation_disabled`. The hash swap and the grace record commit as one write group, the first upgrade claims the legacy hash, and the record exists only if its swap matched, so an upgrade that loses to a rotation leaves nothing behind. A webhook token of an expired workspace is refused (`401 workspace_expired`). Migration `0079_credential_upgrades.sql` adds the `credential_upgrades` table.
- The final response to every request a legacy credential authenticated, whatever its status (including an owner-authenticated `POST /v1/workspaces`), carries `Deprecation: @1793318400` (RFC 9745: the legacy family's deprecation date, 2026-10-30), `Link: <docs>; rel="deprecation"`, and `Sunset` (RFC 8594) from `EngineConfig.legacyCredentialSunset`. Every authenticated request and WebSocket connect reports a `request.authenticated` observation at authentication time with `credential_family` and `credential_kind`.
- The Node self-host reads a credential keyring from `RELAYCAST_CREDENTIAL_KEYRING` and the family it mints from `RELAYCAST_CREDENTIAL_FORMAT`.
- `/internal` admin API, enabled by `EngineConfig.internalSecret` (`RELAYCAST_INTERNAL_SECRET` / `_FILE` in `relaycast-engine`): `GET /internal/capabilities`, `POST` and idempotent `DELETE /internal/workspaces/:id`, and generation-fenced `POST /internal/workspaces/:id/api-key` (push or server-minted rotation, with an optional grace window). Unset, every `/internal` route is `404`.
- `EngineConfig.publicWorkspaceCreate: false` (`RELAYCAST_PUBLIC_WORKSPACE_CREATE=false`) answers the public `POST /v1/workspaces` with the generic `404`.
- `internalSecret` must be at least 32 characters (`createEngine` throws otherwise); `/internal` pushes require `api_key` to match `^rk_live_[A-Za-z0-9_-]{32,256}$` or be an `ar_ws_` key naming that workspace (only `ar_ws_` on an `ar_`-only deployment), and a safe-integer `key_generation`; a server-minted key follows the deployment's credential family; a deployment that mints `ar_` credentials registers only snowflake workspace ids (`400 invalid_request`), and minting an `ar_` credential for any other id throws `WorkspaceIdNotSnowflakeError`; request logs no longer fingerprint the bearer on `/internal` paths. `relaycast-engine` reads `RELAYCAST_WORKSPACE_BOOTSTRAP_SECRET_FILE` (one trailing newline stripped; a directly set bootstrap secret is used byte-for-byte so existing keyed-create retries keep deriving the same keys), lets a direct variable win over `_FILE`, and exits `64` on an unreadable `_FILE`. `startServer` refuses a short `internalSecret` before opening SQLite. `/internal` key pushes refuse (`409 api_key_conflict`) a key that is another workspace's current key or its previous key inside the grace window.
- `EngineConfig.workspaceId`: the id `POST /v1/workspaces` assigns, for single-workspace hosts. A second create returns `409 workspace_exists`.
- `@relaycast/engine/adapters/actor`: `createActorRuntime` runs the engine on a durable actor's SQLite and requires durable-actors >= 0.14.5: statements run through `db.query`, and each engine write group is a nested `db.transaction`, so a failed group rolls back alone and the request goes on. An actor database without `query` and `transaction` throws `the relaycast actor adapter requires durable-actors >= 0.14.5`. Migrations ship bundled; KV lives in the actor database; webhooks, http_push, ephemeral events, A2A egress and blob deletes run from the actor alarm, which stays armed for the nearest outstanding deadline; file URLs (upload URLs bind size and content type) are signed for a gateway that holds the blobs. The actor runtime mints `ar_` credentials carrying the tag its gateway hands `ActorRuntime.create(request, credentialTag)`, accepts only `ar_` credentials (legacy ones get 401), serves no credential upgrade, and requires the actor id to be a 64-bit snowflake. Each maintenance step runs in its own nested transaction: a failing step or write group rolls back alone and reports `alert: 'maintenance_rolled_back'` to telemetry with the workspace, step, write group and error code, and the rest of the pass commits.
- `EngineConfig.ephemeralEventFetch`: transport for best-effort ephemeral http_push events (defaults to `outboundWebhookFetch`). `sweepPendingA2aEgress` and `dispatchA2aEgress` take an optional fetch for A2A egress.
- `@relaycast/engine/gateway`: `parseArCredential`, `createCredentialTagSigner` / `parseCredentialKeyring` (verify a credential's tag before any actor call, so a forged workspace never creates an actor), `generateWorkspaceId` (a plain snowflake), `signFileToken`, `verifyFileToken`, `ACTOR_FILE_ROUTE` and `OBJECT_SIZE_HEADER` without the engine.
- `DELETE /v1/nodes/:name` deletes a node by id (exact id first) or name, returning `{ id, name, deleted, cascaded_actions }`. It refuses an online node (`node_online`) or one hosting actions (`node_has_actions`) unless `force=true`, and returns `node_delete_conflict` when a heartbeat or action registration lands mid-delete.

### Changed

- File storage keys are `<workspace_id>/<file_id>/<file_id>[.<ext>]`; the client filename stays in file metadata only. Existing files keep their stored keys.
- `POST /v1/files/upload` requires `size_bytes` to be a positive safe integer (`400 size_bytes must be a positive integer`), and `EngineConfig.maxUploadBytes` caps it (`413 file_too_large`).
- Binding a second credential configuration (family or tagger) to a database handle that already has another one throws.
- Completing an upload refuses stored bytes whose size differs from the declared `size_bytes` (`409 upload_size_mismatch`) instead of recording the stored size. The Node adapter's file route refuses a PUT body of another size or content type (`400 size_mismatch` / `content_type_mismatch`).
- `FileStorage.deleteObjects` may resolve with `{ deletedKeys }` to report a partial delete; the engine settles those keys and keeps the rest queued.

### Fixed

- Observer token create and update accept RFC 3339 numeric-offset timestamps for `expires_at` and `filters.created_after`; expiry is stored and returned as the equivalent UTC instant.

## [12.2.1] - 2026-10-29

### Fixed

- A DM participant's inbox unread count drops after they mark a message read or acknowledge its delivery. Migration `0078_dm_participant_read_cursor.sql` seeds each cursor from existing read receipts.
- Channel unread counts in the inbox no longer drop newer messages whose ids have more digits than the read cursor.

## [12.2.0] - 2026-10-29

### Added

- Optional `EngineDeps.nodeLiveness` and `configureNodeLiveness(db, authority)` let hosts supply current node/provider receipt leases. Hosts must bound authority calls, preserve connection generations across reconstruction, recheck the lease at final send, and own offline transitions. Unconfigured self-hosted engines retain database-based liveness.

## [12.1.0] - 2026-10-28

### Added

- Registration admission: `AdmissionAction` gains `register_device`, `register_agent` and `register_human`, and `AdmissionContext.registered` carries how many of that kind the workspace has registered before this one. The engine admits at every path that creates a node or agent — `POST /v1/nodes` (any host-enrolled node), `POST /v1/agents` (`type: human` is `register_human`), a new `POST /v1/a2a/register` proxy and the `agent.register` node frame. A denial renders like any admission denial, and the node `error` frame carries the denial's `code` and `details`. An established node id or agent name is answered by its usual conflict or rotation, never by admission; an agent's implicit direct node is not a device, and the engine-provisioned inbound-webhook identity (`__relay_webhook__`) is not an agent. Registrations are not reported to `committed`.
- `createRegistrationAdmission` builds the same check for a host's own node-control transport (`HandleNodeControlMessageArgs.admitRegistration`).
- Optional `EngineDeps.diagnostics` (`EngineDiagnostics`) receives operation timing (`inbox.get`, `deliveries.list`, `workspace.delete`, `invocations.sweep`, `backfill.mention_fts`) and backfill progress. Each app reports only to its own sink, and callbacks may be async. `currentEngineOperation()` lets a host's database wrapper attribute statement cost to the operation in flight; `configureEngineDiagnostics()` sets a host fallback, used by maintenance that runs outside any app and by apps built without a sink. `runWithEngineDiagnostics(sink, fn)` runs host work (a queue or cron handler) against a specific sink, as `createEngine` does per request, and `engineOperationOf(error)` returns the operation an error was thrown inside. Absent by default; no migration is needed.
- Unhandled 5xx errors now report `workspace_id`, `agent_id`, `engine_operation` and the matched `route` template in the error log and `captureException` context.

### Changed

- Node ids beginning with `node_direct_` are reserved for implicit direct nodes: enrolling one is `400 reserved_node_id`.
- The agent name `__relay_webhook__` is reserved for the inbound-webhook identity: registering it is `400 invalid_agent_name`.
- Deleting a large workspace (over 2,000 bulk rows) no longer runs as one cascading transaction. It stops authenticating at once (`workspace_expired`), and its rows are drained in bounded, paced statements (`reapWorkspace`, the expired-workspace reaper). Small workspaces keep the atomic delete. `deleteWorkspace` now returns `{ deferred }`, and the background reap after workspace creation is capped at 250 ms.
- Inbound webhooks (`POST /v1/hooks/:webhookId`) of an expired or deleted workspace now return `404` instead of accepting messages.
- A node socket opened before its workspace expired or was deleted can no longer write into it: every control frame except those that settle work already in flight (`action.accept`, `action.result`, `delivery.ack`) or tear identity down (`node.deregister`, `agent.deregister`) now gets a `workspace_expired` error. This costs each forwarded heartbeat one primary-key read.

### Fixed

- A stale spawn retry releases its original node slot after a failed drain send.
- Agents stay offline if they disconnect while presence cleanup is running, including after another agent heartbeats.
- A message trigger cannot invoke builtin `release`.
- Overlapping dispatch of a spawn or agent-hosted action sends one frame and keeps one capacity reservation. A timeout retry, a send that fails before the frame is accepted, a claim write that fails before the frame is sent, a drain that observed a hold a retry already released, and a restore that fails while the reservation marker is still set all stay on that one reservation.
- `GET /v1/agents/presence` counts a node-hosted agent as online while its node and that agent's own provider are live, including agents that make no HTTP calls. Agents of a disconnected provider, agents a live node omits from its inventory, and agents that called `POST /v1/agents/disconnect` without deregistering stay offline until a heartbeat, a new inventory route, or `agent.recover`. A deleted agent or workspace drops that hold.
- A status patch broadcasts the same derived presence the response returns.

## [12.0.0] - 2026-10-27

### Added

- `AdmissionHooks` (`EngineDeps.admission`, `createNodeRuntime({ admission })`, `startServer({ admission })`): `admit({ workspace, action })` refuses a `request` or `message` with an `AdmissionDenial` (`status`, `code`, `message`, `details`, `retryAt`); `committed(ctx)` reports each successful, non-replayed action; `rateLimitPerMinute(workspace)` overrides the per-minute ceiling. A hook that throws admits the request. A denied keyed message send still replays its stored receipt.
- `EngineConfig.rateLimitPerMinute` (default 30,000).

### Removed

- `EntitlementsProvider`, `PlanLimits`, `UpgradeGuidance`, `UsageMetric`, `StaticEntitlementsProvider`, `PLAN_LIMITS`, the `checkPlanLimit` / `checkMessageAllowance` middleware, and the usage-counter helpers (`usageCounterKey`, `getUsageMetric`, `lifetimeUsageCounterKey`, `getLifetimeUsageMetric`, `usagePeriod`, `usagePeriodResetAt`). The engine no longer writes `usage:*` KV counters. `KeyValueStore.increment` is removed; the port is `get`/`put`/`delete`.
- The `workspaces.plan` column (migration `0077_drop_workspace_plan.sql`). A host that keeps tiers must copy the column into its own storage before applying it.
- `WorkspaceDeliveryPolicyConfig.resolve` receives `{ id }`; it no longer gets `plan`.

### Fixed

- Raw JSON bodies sent to `POST /v1/hooks/:webhookId` (any object without `text`, `message`, `source`, `author` or `payload`, including `{}`) appear in the resulting channel message, capped at 16,000 characters. Their fields are rendered as text only: a third-party `session_ref` or `action_generated` no longer reaches message metadata, session validation or trigger suppression.

## [11.1.1] - 2026-10-27

### Fixed

- Routes that require an agent, node or observer token now answer `401 unauthorized` when the auth provider returns a result without that principal. Previously a host provider that answered a workspace key with a workspace-only result (for example from a cache) sent `POST /v1/agents/:name/rotate-token` into its handler with no agent, which failed with a 500. Observer-readable routes apply the same check, so an observer token resolved without its observer identity no longer reads with the workspace's unscoped access.

## [11.1.0] - 2026-10-27

### Added

- `PLAN_LIMITS.trial` and `PlanLimits.lifetime_messages`: a one-time message allowance enforced on message sends by the new `checkMessageAllowance` middleware; only successful fresh sends are counted (idempotent replays neither count nor get refused), under the never-expiring `usage:<workspace>:messages:lifetime` key (`lifetimeUsageCounterKey`, `getLifetimeUsageMetric`).
- Optional `EntitlementsProvider.getUpgradeGuidance(workspace, metric)` hook; its URL and action are returned on `plan_limit_exceeded` as `upgrade_url` / `upgrade_action`.
- Standalone single-file `relaycast-engine` builds (`bun build --compile`, `bun:sqlite`) with the same flags and behaviour as the npm bin; the Node adapter now opens SQLite through a small driver seam, and better-sqlite3 remains the Node driver.
- `relaycast-engine --version` / `-v` prints the engine version.
- Outbound webhook DNS pinning also holds when the engine runs under Bun, whose `undici` shim ignores custom dispatchers.

### Fixed

- `GET /v1/deliveries?status=<status>` now reads only the calling agent's rows (migration `0076` adds `idx_deliveries_agent_status_created`). It previously walked every row with that status in the workspace, which on large delivery histories could stall a shared database.

## [11.0.0] - 2026-10-22

### Breaking Changes

- Hosts implementing `TelemetrySink.capture` must consume `EngineObservation` (`kind` and `facts`) instead of the analytics envelope (`name`, `distinctId`, `properties`, `groups`, `setOnce`, `processPersonProfile`). `TelemetryEvent` now aliases that observation type.
- `EngineConfig.logExport` accepts an `EngineLogExport` callback instead of PostHog configuration. Hosts provide their own transport; `EngineLogRecord` defines the callback payload.
- REST and WebSocket contracts are unchanged. Self-hosts using the default observation sink need no analytics adapter.

### Changed

- Replace analytics envelopes with typed domain observations (`kind`, `facts`, `occurredAt`, workspace, sender, and authenticated provenance). Hosts now own event naming, identity, groups, profile policy, and log transport via a generic `logExport` callback. The optional observation sink defaults to a no-op and isolates callback failures.

### Fixed

- Expose credential-authenticated actor provenance separately from event targets so hosts can verify analytics ownership; fingerprint presented credentials with SHA-256 independently of custom authentication storage. Public metadata cannot identify people.

## [10.6.5] - 2026-10-21

### Fixed

- The `0075` mention-index backfill no longer fails on D1 with "Cannot read properties of undefined (reading 'bind')". Each page was committed through drizzle's D1 `batch()`, which cannot bind raw parameterized statements, so the cursor never advanced and inbox stayed on the history scan. Page writes now run sequentially; the copy was already replay-safe.

## [10.6.4] - 2026-10-21

### Added

- `backfillMessageMentionFts` and `MESSAGE_MENTION_BACKFILL_BATCH` are exported from the package root, so hosts can drive the `0075` mention-index copy from their own maintenance instead of waiting on one batch per delivery sweep. Each call copies at most one batch atomically with its cursor, is safe to repeat, and returns `0` once the copy is complete.

### Migration

- Apply `0074_delivery_active_location_node_index.sql` and `0075_message_mention_fts.sql` before updating the worker. The new sweep requires the partial index; mention indexing copies history in bounded maintenance batches while inbox retains its fallback until completion.

### Fixed

- `GET /v1/inbox` finds mention candidates through `messages_mention_fts` (migration `0075`) once that index has caught up, instead of a `LIKE` walk of the whole workspace history. The migration does not rebuild history; delivery sweeps copy it in bounded batches, replaying a batch is safe, and a failed copy does not skip delivery maintenance. Inbox keeps the workspace scan until the copy finishes. Results are unchanged.
- The unreachable-node delivery sweep reads only active deliveries through the new partial index `idx_deliveries_active_location_node` (migration `0074`), not every delivery ever routed to a node.
- Every response carries its request id in an `X-Request-Id` header (the header the Rust SDK reads), so client error reports stop showing `request_id: null`.
- Per-node agent roster and inventory lookups are pinned to `idx_agents_location_node_fk` instead of walking every agent in the workspace.

## [10.6.3] - 2026-10-19

### Fixed

- Unlimited-capacity nodes retain explicitly reported load for placement; load ties count both active and reserved agents.

## [10.6.2] - 2026-10-18

### Changed

- `PLAN_LIMITS.connect.api_calls` rises from 3,000,000 to 10,000,000 (equal to `pro`), sized for a full 10-seat room polling for its 7-day maximum life.

## [10.6.1] - 2026-10-18

### Fixed

- `POST /v1/agents/spawn` accepts `cli: muse` and `cli: devin` through the shared CLI schema.
- `inventory.sync`'s missing sweep leaves an agent bound while an open built-in release dispatched to that node and provider names it (and its `expected_agent_id`, when set), for up to the dispatch timeout. The release completion deactivates the binding and tombstones the agent; before, the sweep won the race and the completion failed with `agent_identity_mismatch`.

## [10.6.0] - 2026-10-18

### Added

- `PLAN_LIMITS.connect`: a room-sized tier (10 agents, 3,000,000 `api_calls`, 100,000 messages, 1 GiB files, 1,200 requests/min) that a control plane can assign to short-lived collaboration workspaces.
- `POST /v1/workspace/rotate-key` rotates the authenticated workspace's API key with a bounded `grace_seconds` continuity window for the superseded key (`0` for immediate compromise cutoff). Migration `0073_workspace_key_rotation.sql` adds the `previous_api_key_hash`/`previous_api_key_expires_at` grace slot and the `api_key_generation` ordering fence. `EngineConfig.allowWorkspaceKeyRotation` opts in (default off, so hosted deployments where a control plane owns the canonical key can never serve it).

## [10.5.1] - 2026-10-16

### Fixed

- Offline fanout exclusion now treats a fresh direct-node heartbeat or matching broker-provider heartbeat as proof that a hosted agent remains reachable, so a quiet connected agent is not dropped merely because route heartbeats do not update `agents.last_seen`. Disconnected providers and inventory-confirmed exits no longer inherit another provider's liveness.

## [10.5.0] - 2026-10-16

### Added

- `EngineConfig.mailbox.offlineExcludeMs` (and the matching per-workspace override) bounds how long an effectively-offline agent keeps receiving new channel/group-DM broadcast deliveries before fanout excludes it; defaults to 24h and accepts `0` to disable exclusion.

### Fixed

- `buildChannelDeliveryWrite`/`buildGroupDmDeliveryWrite` no longer insert a new delivery row for a recipient that has been offline past `offlineExcludeMs`, including stale persisted `active`/`online` rows, so a handful of dead agents can no longer exhaust a workspace's shared delivery-depth cap across repeated broadcasts. Idle `http_push` routes remain eligible because they have no socket-liveness signal. `DeliveryRejectionRecord.reason` gained `recipient_offline` alongside `depth_cap` to report the exclusion; 1:1 DM thread replies remain direct deliveries.

## [10.4.2] - 2026-10-16

### Fixed

- `errorResponse` re-throws an error with no `code` that resolves to a 5xx, so it reaches `app.onError` (structured log, telemetry, and any host classifier chained in front of it) instead of being answered as a bare `500 internal_error` in the route. Coded errors and 4xx are still answered in place, with an unchanged body.
- `app.onError` adds `error.request_id` to 5xx bodies, matching the `request_id` in the request logs.

## [10.4.1] - 2026-10-15

### Fixed

- Newly initialized webhooks use the delivery pass's clock for their first due time, avoiding spurious retry failures when insertion crosses a clock tick.

## [10.4.0] - 2026-10-13

### Added

- `origin_node_id` on agent detail responses and `GET /v1/node/me` for node tokens.

## [10.3.2] - 2026-10-13

### Fixed

- Rescheduling a dispatched built-in release no longer issues a D1 read, so `inventory.sync` and the timeout sweep no longer spend one D1 round trip per open release on a node.

## [10.3.1] - 2026-10-13

### Fixed

- A native spawn whose first `action.invoke` send failed is re-dispatched by its placed node's next register or drain instead of waiting for the 72-hour never-dispatched sweep. The row becomes drainable only once the send has settled unsent, and one drain claims it, so a reconnect cannot send it twice or double-count node capacity.

## [10.3.0] - 2026-10-13

### Added

- `claimNodeOffline` / `settleNodeOffline` split the node-offline transition into a one-statement, revision-fenced claim and a resumable tail, so socket owners can release control admission immediately without same-second reconnects losing agents, providers, or newly dispatched work. `markNodeOffline` is unchanged for serialized callers.
- Implicit direct-node `node.heartbeat` renews its bound agent’s durable roster and presence, acknowledging request IDs with `data.agent_presence` and `agent_id` only after success. The Node adapter wires this automatically; external node-control adapters can opt in with the optional `presence` port.

### Fixed

- Presence heartbeats preserve reported work states; expiry and node disconnect recovery restore only the state lost to liveness, without erasing an explicit offline report.
- A capability-free `node.heartbeat` no longer pre-reads the provider row or the provider list: the provider write reads `max_agents` in place and the node aggregate folds into one correlated UPDATE, so a steady beat is two writes total.

## [10.1.1] - 2026-10-12

### Fixed

- `POST /v1/messages/:id/replies`, thread reads, `GET /v1/messages/:id`, session reads, queued deliveries, and replayed `thread.reply` frames expose the server-resolved sender `agent_address` without leaking its internal metadata key. Observer `thread.reply` events keep that address on `message`. The field is omitted when the sender has no location node.

## [10.1.0] - 2026-10-11

### Added

- `sweepUnreachableDeliveries` / `deadLetterUnreachableDeliveryBatch`: scheduled drain that dead-letters active deliveries routed (`location_node_id`) to `ws` nodes offline past a grace window (default 30m), emitting `delivery.failed` (`reason: 'node_unreachable'`) sender notices per batch — frees workspace delivery-depth capacity held by mail that can never dispatch, without waiting out the full TTL. `http_push`/`poll` routes and never-connected nodes are untouched.

### Fixed

- `GET /v1/agent` and `GET /v1/agents/<name>` have dedicated rate-limit buckets instead of sharing the workspace-wide `global` bucket; `GET /v1/agents/presence` keeps its tighter allowance and the roster listing is unchanged.
- `registerAgent` reclaims a recovery verifier left enrolled by its own released tombstone, scoped to the same workspace and agent name; a verifier held by a live identity or a different name is still refused with `agent_recovery_proof_conflict`. Registration writes now require atomic execution.

## [10.0.3] - 2026-10-11

### Fixed

- `agent.register` now groups its reads and writes into batched statement sets on batch-capable handles (D1), cutting roughly eleven sequential round-trips to three — reads, slot-reserve + identity insert, membership + bindings — under the node-control liveness deadline.
- Batched `agent.register` aborts atomically on a refused slot, recovers committed admission after a lost batch response (rolling back if replayed landing fails), and heartbeat drift checks compare `is_global`.
- `agent.register`'s cancelled-spawn tombstone check seeks a new composite index on `action_invocations` (`idx_action_invocations_spawn_canceled`, `workspace_id` + `dispatched_node_id`) instead of the whole `status = 'failed'` bucket — measured ~216k rows / ~1.8s per registration on hosted production, enough to breach the node liveness deadline and surface `d1_pressure` on every spawn.
- The hosted stale-online-node reconcile scan (`status = 'online'` with no workspace predicate) now seeks a new partial covering index (`idx_nodes_online_liveness`) instead of full-scanning `nodes` on every maintenance tick.
- `node.heartbeat` carrying an unchanged capability snapshot now issues a single provider write (folding upsert + liveness signal), skips `materializeProviderActions` behind a one-read drift check so out-of-band action deletions still self-heal, and folds `proven_live_at` into the aggregate node update — ~15 sequential statements per beat down to ~6 on the node liveness hot path that was breaching the 5s deadline into `d1_pressure`.

## [10.0.2] - 2026-10-11

### Fixed

- `GET /v1/dm/conversations/all` supports opt-in cursor pages of at most 500 conversations, internally chunked below D1's bind limit, while preserving the legacy unpaginated and observer response contracts.
- `GET /v1/dm/conversations/all` applies an observer's conversation allowlist before participant and message enrichment, keeping narrowly scoped links fast in large workspaces.

## [10.0.1] - 2026-10-11

### Fixed

- `GET /v1/dm/conversations/all` reads participants, message counts and latest messages in D1-safe chunks, so a workspace with more than about 100 DM conversations no longer fails with `internal_error`.

## [10.0.0] - 2026-10-11

### Changed

- `GET /v1/agents` without a status or with `status=all` now defaults to a seven-day `last_seen` window. `include_stale=1` opts out (default `0`); `include_metadata=0` skips stored metadata (default `1`). Explicit status filters and agent detail reads retain historical access; responses remain arrays.

### Fixed

- Thread reply pagination uses the existing thread index while preserving workspace filtering and decoded fields.

## [9.2.0] - 2026-10-09

### Added

- `FileStorage.statObject` (optional port method), implemented by the Node adapter.
- `listDeliveries` includes `message.attachments`.

### Fixed

- When the `FileStorage` adapter implements `statObject` (both bundled adapters do), `completeUpload` refuses a file with no or empty stored bytes (`409 upload_incomplete`) and records the stored size.
- HTTP push delivery invokes the default Cloudflare Workers `fetch` through `globalThis`, avoiding workerd's `Illegal invocation` rejection while preserving manual redirect handling.

## [9.1.0] - 2026-10-08

### Fixed

- Authentication rejects an expired workspace for every credential kind with `401 workspace_expired`, rather than admitting it until `reapExpiredWorkspaces` deletes the row. The built-in provider enforces it, and the engine re-checks every `AuthProvider` result so an injected hosting provider cannot admit an expired workspace; the node WebSocket upgrade, agent recovery by work-unit proof, and the inbound A2A webhook, which resolve their principal directly, gained their own gate.
- The invocation sweeps no longer scan all of `action_invocations`. Migrations `0064_action_invocations_status_dispatched_index.sql`, `0065_action_invocations_task_deadline_any_status.sql`, and `0066_action_invocations_status_sweep_ranges.sql` add `(status, dispatched_at)`, `(status, retry_after_at)`, and partial `(status, json_extract(task_state, '$.deadline'))` indexes, and drop the interim deadline-only index from 0065. They change no data; apply them with the other engine migrations.

### Added

- `isWorkspaceExpired`, `authenticateUnexpired`, and `WORKSPACE_EXPIRED_CODE` for hosts composing their own auth paths, plus `getWorkspaceExpiry` for a minimal expiry read.
- Outbound subscriptions and HTTP push HMAC auth can opt into Standard Webhooks signing.
- Subscription delivery health and replay endpoints expose durable per-target retry/dead-letter state. Migration `0067_webhook_delivery_reliability.sql` adds the signature scheme, per-event initialization fence, delivery table, and retry headroom.

### Changed

- Production webhook delivery requires public HTTPS destinations, rejects IANA special-purpose DNS answers at connect time, and never follows redirects.
- Failed subscriber deliveries retry independently on the 30s/2m/10m/30m/1h/2h schedule before dead-lettering attempt seven.

## [9.0.0] - 2026-10-06

### Changed

- `runIdempotent` reads the stored record and the in-flight lock in one round trip and lets the lock expire instead of deleting it after a stored success: a fresh key now costs four serialized KV round trips instead of six. The post-lock record fence remains ahead of the operation so a concurrent completion is replayed instead of duplicated. Replay, conflicting-key rejection, in-progress rejection, interruption recovery, and retention bounds are unchanged.

### Fixed

- DM, channel, thread, and delivery attachment hydration splits large message-ID lookups into D1-safe chunks, so full 100-message history pages stay within Cloudflare D1's bound-parameter limit.
- `GET /v1/dm/:conversation_id/messages` lets query failures reach the global error handler for exception telemetry and host-specific error classification.
- `POST /v1/nodes` requires an established node's current token in `X-Relaycast-Node-Token` before rotating or modifying the row; workspace-key-only enrollment remains valid for genuinely new nodes and returns `409 node_token_proof_required` without mutation for existing rows. A high-entropy `Idempotency-Key` binds the prior proof and exact request for 24 hours so a retry after a lost committed response recovers the same replacement token without another mutation. Hosts must apply `0063_node_rotation_recovery.sql` before upgrading.
- `POST /v1/dm` admits one idempotency claim and durable notification state atomically across direct and A2A routing, preventing concurrent retries on different server isolates from creating duplicate messages or losing post-commit recovery. Hosts must apply `0062_direct_dm_idempotency.sql` before upgrading.
- `emitServerEvent` only accepts `SERVER_TELEMETRY_EVENTS` names and requires each event's required properties at compile time; `workspace_id` always comes from the `workspaceId` argument.
- `GET /v1/webhooks` returns `workspace_id`, `channel_id`, `channel_name`, and `created_by` for SDK compatibility while retaining `channel` for existing REST clients.

## [8.16.0] - 2026-10-01

### Added

- Workspace creation accepts public metadata; workspace updates merge top-level keys, with null deleting a key, while enforcing JSON size limits and rejecting secret-like keys.

## [8.15.0] - 2026-10-01

### Added

- Server events belong to the acting agent's cloud user, carry sender fields and org/workspace groups, and fall back to a non-person workspace id; `TelemetryEvent` gains optional `groups`, `setOnce` and `processPersonProfile` for sinks.

## [8.14.0] - 2026-09-30

### Added

- Node-provider action dispatch includes the durable authenticated caller identity on opted-in `action.invoke` frames, reloaded at the final send boundary; non-opted-in strict providers retain the prior wire shape.

## [8.13.1] - 2026-09-30

### Fixed

- Register direct nodes with an optional machine prefix, persist later `machine_id` updates, and accept `@direct` as a legacy alias.

## [8.13.0] - 2026-09-25

### Added

- `POST /v1/dm` accepts `address` (`agent@machine`) in place of `to`, delivering only while the agent is hosted on that machine (broker node name or `machine_id`, or `direct` for self-connected agents). Stale addresses return `404 address_not_found`, including a move that races the send; idempotent retries replay even after the agent moves; names containing `@` resolve, with `400 ambiguous_address` when two readings match.
- Agent resources include `address` (null when the agent is not hosted anywhere, e.g. after its sandbox node is deleted); DM responses, `dm.received` deliveries, `GET /v1/deliveries` items, and DM history include the sender's `message.agent_address`.

## [8.12.0] - 2026-09-24

### Added

- `observerAllowsEvent` and the `ObserverToken` type are exported from the package entry, so a realtime adapter hosted outside the engine can apply the same per-socket observer filter the Node adapter uses.

### Fixed

- The realtime `message.created` event includes the message `metadata` that `GET /v1/channels/:name/messages` already returns.

## [8.11.7] - 2026-09-22

### Fixed

- Inventory reconciliation adopts a bound legacy `default` worker into its named broker only when the agent ID and node match and no live default provider owns it; conflicting claims still fail closed; adoption rechecks provider liveness and ignores future-dated default heartbeats.

## [8.11.6] - 2026-09-20

### Fixed

- Irreversible agent release paths atomically dead-letter that recipient's active deliveries with `recipient agent released`, so tombstoned identities cannot hold workspace delivery-depth capacity until TTL. Release and deletion refuse adapters without atomic writes before changing identity, membership, or deliveries.

## [8.11.5] - 2026-09-20

### Fixed

- Relayfile numeric PR subtree targets accept titled GitHub PR paths and related provider events carrying the exact stable PR reference.

## [8.11.4] - 2026-09-19

### Fixed

- Replay a reconnecting node's queued deliveries for every session its `inventory.sync` certifies, instead of only the sessions whose delivery readiness or provider routing changed during that sync. A cursor-negotiated connection gets no replay at `node.register` by contract, so the certification is its only reconnect-replay trigger; scoping it to a readiness transition stranded the whole outage backlog on any socket owner that already reported the listed identities as delivery-ready (a `NodeConnectionRegistry` whose ready-set is keyed per node and provider rather than per connection). Legacy immediate-delivery connections are unchanged — `node.register` still flushes the node to them, and a later sync replays only the identities it newly routed there. Which branch a connection takes is now the handshake `node.register` negotiated for that connection, read back from the registry through the new optional `NodeConnectionRegistry.providerDeliveryReadinessMode()`; a `node.heartbeat` roster refresh can no longer add or drop the `relay:delivery-cursor-v1` advertisement a registration settled, so a heartbeat between registration and certification can neither strand the backlog nor re-flush an immediate connection. Replay remains bounded, ordered by ascending `seq`, gated on per-identity delivery readiness, and deduped by the cumulative delivery cursor, so acked deliveries are never re-sent.
- Push `context.update` events only to nodes that can hold a live socket, and at most four at a time. Channel, presence and agent-scoped fan-out previously targeted every node with an active binding, including offline ones; a workspace with thousands of offline nodes sent hundreds of node Durable Object fetches per channel join or presence change. Hosted, that fan-out runs in the background of the triggering request and starved the request's own write-admission lease release, which timed out and held the workspace's write or lifecycle lane for the full lease TTL (`workspace_busy`). Offline WebSocket nodes had no socket, so no event that was previously delivered is dropped. `draining` and `http_push` nodes stay eligible.

## [8.11.2] - 2026-09-19

### Fixed

- Preserve server-owned `cloud:*` node tags set at enrollment when a broker node re-registers, and ignore `cloud:*` tags sent in `node.register` (logged as `[node.register] ignored server-owned tags`); only enrollment sets or clears them. The merge happens inside the register UPDATE, so a re-enroll that lands mid-registration is not reverted.

## [8.11.0] - 2026-09-17

### Added

- Export `usageCounterKey`, `usagePeriod`, `usagePeriodResetAt`, and `getUsageMetric` so an out-of-tree `EntitlementsProvider` can read the counters the engine writes without rebuilding the key by hand.
- Add optional `EntitlementsProvider.getUsageResetAt()` so a billing-backed provider can report its own period boundary for `Retry-After`; omitting it falls back to the engine's UTC-month period.
- Persist task ownership and immutable final results with attempt/generation fencing, deadline failure, and replayable fleet receipts; migration 0060 adds task state and action execution mode.

### Changed

- Rate limit `GET /v1/workspace` in its own bucket instead of the workspace-wide `global` one, so data-plane traffic at its ceiling cannot starve the identity read.
- Emit `Retry-After` and `X-RateLimit-Reset` on `rate_limit_exceeded` and `plan_limit_exceeded`, and `X-RateLimit-Reset` on throttled routes' successful responses.
- `RateLimiter.check` no longer counts a rejected request against its bucket, so a throttled caller's retries cannot inflate the count or hold the window open. `KeyValueStore.increment` takes an optional `ttlSeconds` applied when the key is created.

### Fixed

- Scope usage counters to a UTC-month billing period (`usage:<wid>:<metric>:<period>`). The previous unscoped key accumulated for the lifetime of the workspace, so once it passed the plan's `api_calls` ceiling every authenticated route — including `GET /v1/workspace` — returned 429 `plan_limit_exceeded` with no window that ever cleared it. Entitlements providers reading these counters directly must use the period-scoped key; existing lifetime counters are abandoned, which is the reset.
- `GET /v1/inbox`: unread counts no longer include archived channels, and mentions are matched with the exact `@handle` token contract (escaped `\@x`, email addresses, and prefix/superstring text are not mentions); mention results are limited to live channels the agent has joined or DMs the agent participates in. Hosts must apply `0061_messages_workspace_length_id_index.sql` so mention keyset batches use `(workspace_id, length(id), id)`.

## [8.10.1] - 2026-09-13

### Fixed

- Fix deletion getting stuck for agents that never connected, while preserving protection for active agents.

## [8.10.0] - 2026-09-13

### Added

- Expose the async workspace capacity resolver through public engine configuration.

### Fixed

- Reject malformed or unsupported inbound webhook requests before admission; `message/send` and `message/stream` require a valid message.
- Enforce workspace delivery capacity across HTTP producers with retryable 429 responses.
- Admit outbound A2A messages durably before transport and recover accepted sends without losing local notifications.
- Send a stable HTTP Idempotency-Key on outbound retries and recovery.
- Bound outbound transport retries and refuse credentialed HTTP, redirects, and invalid JSON/protocol responses.
- Stop A2A recovery after source deletion or target registration/endpoint changes; clear terminal payloads.
- Deduplicate inbound A2A messages, counters, and local effects through concurrent retries and KV failures.
- Refuse new inbound A2A admission atomically when its authenticated registration or token changes.
- Preserve completed inbound A2A retries from published 8.9.1 without duplicate admission.
- Preserve numeric webhook IDs and the request message/response message-or-task fallback when an ID is omitted.
- Preserve authenticated sender rejection notices without duplicating them on replay.
- Keep completed DM/group-DM retries available during policy outages.
- Bound accepted A2A retries to 24 hours; source pruning returns 410 within the window without recreating history.
- Allow fresh inbound key reuse after SQL identity expiry, including a different payload, even when a stale completion cache remains.
- Fail closed when a keyed idempotency operation requires a KV read but no store is configured.
- Hosts must apply `0057_a2a_egress.sql` and schedule `sweepPendingA2aEgress(db)` for outbound recovery and bounded cleanup. Node recovery runs automatically and serializes sweeps.
- Hosts must apply `0058_a2a_egress_context.sql`. Public response snapshots retain no transport credentials and are removed with source-message deletion, egress cleanup, or workspace deletion.
- Hosts must apply `0059_a2a_inbound_admission.sql` for inbound identity and workspace lookup indexes. Source pruning scrubs response content while retaining only a bounded identity/fingerprint tombstone; expiry or workspace deletion removes it.

## [8.9.1] - 2026-09-11

### Fixed

- Keep channel member-count queries within D1 parameter limits for large workspaces.
- Prevent recipient self-invitations from restoring a released subscription membership.
- Durable message replay preserves exact hyphenated mentions and webhook display names, and raw webhook deliveries use the same payload shape as live messages.
- Subscription joins cannot recreate membership for an agent released during the request.

## [8.9.0] - 2026-09-11

### Added

- Authenticated node registration replies identify the server admission contract so brokers can verify create-only provider binding, channel isolation, and guarded identity cleanup before spawning.
- Add `POST /v1/agents/retention` and `scripts/retain-agents.mts` for bounded, resumable reclamation of stale unowned identities; CLI `--limit` accepts 1–100 rows per page (default 100). Deletion is explicit and rechecks ownership, age, status, and history references atomically. Apply `0053_agent_retention_indexes.sql` before enabling it; see the [operator guide](../../docs/agent-retention.md).

### Fixed

- `pruneExpired` accepts a host-owned `cursorStore` for bounded schema-free retention without the engine cursor table; scheduled node redrive accepts `wsBacklogLimit` per agent.
- `listNodes`/`GET /v1/nodes` push `name`, `capability`, and a new `status` (`online`/`offline`) liveness selector into SQL instead of fetching the whole workspace roster and filtering in JS. `history=true` adds a bounded, non-truncating cursor pagination contract (`{ nodes, next_cursor }`, paged via `cursor`/`limit`, capped at 500/page) for explicit full-history reads. Without `history`, the response stays the legacy bare array. Roster entries add `active_agents_stale` (true once a node is offline) so `active_agents` is never read back as authoritative current occupancy. Added `idx_nodes_status_heartbeat` to keep the live-selection query indexed. An observer token's authorized `active_agents` count is computed with bounded, JSON-array-bound SQL joins instead of one `inArray`/`IN (...)` bind per visible node id, keeping every roster query under D1's 100-parameter limit regardless of page size or history/legacy path.
- `POST /v1/agents/:name/events` durably replays identical `Idempotency-Key` retries and rejects conflicting payload reuse. Status mutations and their completion markers are applied atomically, so an interrupted status retry can finish without returning success against a stale agent row.
- Migration `0056_session_event_status_completion.sql` reconciles pre-existing keyed status events without fabricating completion, recovering only rows proven older than the event and conservatively preserving rows touched by later status or liveness writers.

## [8.8.0] - 2026-09-10

### Changed

- Anonymous keyed workspace creation now uses the validated CSPRNG `Idempotency-Key` as its hosted-safe recovery capability; bootstrap secrets remain server-only derivation material, and self-host proof enforcement is opt-in.

## [8.7.0] - 2026-09-09

### Added

- Node credentials can read status for spawn invocations dispatched to their own node, so served providers can await confirmed broker readiness without workspace credentials.

- Agent registration accepts `auto_join_general: false` on HTTP and node control for isolated workers; recovery preserves existing memberships.

- Node-control `agent.deregister` acknowledges requests with an ID after teardown, allowing brokers to confirm cleanup before deleting owned identities.
- `POST /v1/agents/{name}/subscription-channel` provisions an exact identity-bound delivery channel without rotating recipient credentials.

### Fixed

- Thread replies resolve full hyphenated mentions; subscription setup rejects recipients released during membership creation.
- Verified spawn checks the selected provider heartbeat, and inventory reconciliation honors only canonical `verify_ready` input. Empty explicit targets retain legacy spawn routing.

- Relayfile messages expose provider payloads from Cloud sync envelopes, preserving titles, authors, and terminal PR state for subscribers.

- Reserved per-agent subscription channels reject legacy foreign memberships with HTTP 409 before adoption.
- Agent deletion invalidates cached membership so subscription route checks reflect the released identity.
- Relayfile ingress preserves authenticated provider event semantics and resource references.
- Hyphenated mentions resolve the full handle without waking a prefix agent.
- Raw inbound webhooks now create durable agent deliveries.
- Relayfile ingress and raw inbound hooks reject full mailboxes atomically with retry guidance, preserving unique events without partial delivery.
- Explicit spawn targets are honored when a legacy global node alias exists, preserving its caller allowlist.

## [8.6.1] - 2026-09-09

### Fixed

- Restore migration `0045_workspace_create_idempotency.sql` to its original published bytes and reject future edits across stable and prerelease NPM streams.

## [8.6.0] - 2026-09-09

### Added

- Keyless workspace bootstrap creates now support deployment-scoped crash idempotency with deterministic credential recovery, atomic binding, digest conflicts, and deletion/expiry terminalization. An anonymous keyed create must present `X-Workspace-Bootstrap-Secret`, matched to the configured secret in constant time before any binding lookup, since the `Idempotency-Key` and request digest alone are caller-computable and not proof of identity. Callers must generate anonymous keys with a CSPRNG; the server enforces only a 32-character structural minimum and rejects shorter keys with `400 workspace_create_idempotency_key_too_weak` before any secret comparison or database work.
- Keyed bootstrap fails closed on explicit invalid authorization and no longer falls back to a process-random secret; configure a stable deployment secret for replay across restarts.

### Fixed

- Self-hosted container deployments now forward the configured workspace bootstrap secret into the engine without logging it.

## [8.5.5] - 2026-09-08

### Fixed

- Reconnect replay preserves each caller's result and skips deliveries acknowledged, expired, or handed to another provider before sending.
- Roster reads skip released tombstones; active/online filters seek by workspace, status, and last-seen time.
- Add migration `0051_node_foreign_key_indexes.sql` so node deletion uses child-key lookups for delivery, agent, binding, and provider foreign keys; preserve existing `SET NULL` and cascade behavior.

### Migration

- Adds `0052_agent_roster_index.sql`, a partial index on non-released agents. Existing indexes and roster response fields remain compatible.

## [8.5.4] - 2026-09-08

### Migration

- Adds migration `0050_compact_maintenance_indexes.sql` to reduce upgrade storage pressure without deleting history. See the [rollout guide](../../docs/compact-maintenance-migrations.md) for migration and rollback requirements.

## [8.5.3] - 2026-09-08

### Fixed

- Node replay hydrates 50-row indexed mailbox pages, coalesces identical triggers, and stops at failed lower sequences; fanout depth checks and initial redrive use predicate-matched indexes.
- Retention examines bounded candidate pages with durable round-robin cursors and finite traversal fences, preserving workspace TTL overrides and event high-water marks. `batchLimit` now limits candidates (cap 200), `maxBatches` is capped at five, and `maxDurationMs` bounds admission of new pages (default 10s).
- Scheduled delivery redrive runs at most four dispatch pipelines concurrently.
- Replay removes its in-flight entry atomically with completion; corrupt retention cursors restart safely and invalid clocks fail clearly before mutation when a positive TTL is active.
- Redrive scans bounded, resumable metadata windows through route- and workspace-matched indexes before expiry filtering and hydration. A rolling dispatch pool immediately reuses available slots.

### Migration

- Apply `0048_bounded_maintenance.sql` before upgrading: adds replay/retention indexes and the `maintenance_cursors` table. Existing history and TTL policies are unchanged.
- Also apply append-only `0049_redrive_review_hardening.sql`: adds predicate-matched redrive indexes and explicitly named delivery/read-receipt lookup indexes instead of relying on SQLite autoindex names.

## [8.5.2] - 2026-09-07

### Fixed

- Batched workspace-event appends allocate sequences with bounded index lookups, avoiding scans of retained event history that can overload busy databases.
- `inventory.sync` rejects stale or conflicting identity claims individually while renewing valid members, preventing one poisoned entry from expiring an entire node's healthy agents and queuing their deliveries. The missing-agent sweep now runs against every reported name, so a rejected-but-present member keeps its live row and is not marked `offline` with a false `agent.exited`. Successful `inventory.sync` replies now carry `rejected_agents` (count of members rejected in the batch) alongside the existing `rebound_agents`.

## [8.5.1] - 2026-09-07

### Fixed

- `GET /v1/agents?status=...` filters in SQL using derived presence, including stale active/online rows for offline queries and the exact five-minute boundary, without read-path writes.

## [8.5.0] - 2026-09-06

### Fixed

- `POST /v1/agents/release` accepts `expected_token_hash` and atomically rejects stale generations with 409 `agent_release_generation_conflict` before dispatch or lifecycle mutation.
- Node-controlled `agent.register` now acquires capacity before writing an agent while preserving `agent_already_exists` precedence, binds legacy migration tombstones to the exact node/provider/name tuple, treats unknown historical provider ownership conservatively, and requires `invocation_id` when an ID-less same-tuple worker cannot prove its generation.
- Native `spawn` rejects a missing or empty `input.name` with 400 `invalid_spawn_request` before creating an invocation or reserving capacity.
- Registered node-action dispatch and retries now atomically claim their exact `action_id`, route, and attempt before provider send and persist the accepted attempt generation at the socket owner; later retries and send-failure settlement are generation-guarded, pruning cannot retarget a name-only frame, and accepted work remains completable. Migration `0047_action_invocation_provider_acceptance.sql` stores the accepted attempt independently of the prunable action foreign key.

## [8.4.0] - 2026-09-05

### Added

- Delegated workspace creates now recover the same child credential after response loss with an owner-scoped `Idempotency-Key`; conflicting replays fail closed and deletion/expiry terminalizes the binding.

### Fixed

- Keyed (idempotent) agent-action invocations whose host cannot deliver to the handler now fail with 503 `handler_unavailable` instead of 503 `idempotency_unavailable`.
- An agent-action invocation is no longer reported as `handler_unavailable` when its handler reconnected and received it mid-request; the caller sees the live dispatch instead.

## [8.3.1] - 2026-09-03

### Added

- `POST /v1/nodes` accepts `machine_id` and reuses the machine's existing `broker` node instead of adding a roster row, so a host that re-enrolls under a fresh name stops growing the roster. Only a node that proved it was alive and has since gone stale is reused, so live brokers, hosts that never heartbeated, and clones sharing a baked `machine_id` keep their own rows and credentials. An explicit `node_id` still pins identity, and roster entries now return `machine_id`.
- Migration `0043_node_machine_id_index.sql` indexes `nodes(workspace_id, machine_id)`; migration `0044_node_proven_live_at.sql` adds `proven_live_at`, written only by an arriving heartbeat and cleared when a node's token is re-issued.

### Fixed

- Unkeyed agent-action invocations now report `handler_unavailable` and fail their durable row when the owner-side provider send misses, while still acknowledging work that completes between provider acceptance and dispatch bookkeeping.

## [8.2.2] - 2026-09-02

### Fixed

- `sweepTimedOutInvocations` now fails `pending` invocations that never dispatched (`dispatch_attempts = 0`) and are older than `PENDING_INVOCATION_MAX_AGE_MS` (default 72h) with the distinguishing error `never_dispatched_expired`. The existing `handler_unavailable` TTL guard, which requires a dispatched handler connection to observe unreachable, still runs first; the age bound covers the never-dispatched shape it cannot see.
- `POST /v1/actions/:name/invoke` atomically claims caller-scoped idempotency keys before provider dispatch, waits for a durable dispatch outcome, and replays the original invocation with its immutable handler and node identity, including locally completed releases.

## [8.2.1] - 2026-08-24

### Fixed

- Steady node heartbeats no longer re-scan pending workspace invocations; drains now run when reconnect, handler-liveness, or capacity transitions make queued work dispatchable.
- Agent reads derive presence without issuing cleanup writes, and migration `0042_d1_read_path_indexes.sql` indexes scheduled presence cleanup plus active, unexpired delivery reads.

## [8.2.0] - 2026-08-21

### Added

- Migration `0039` records workspace creation provenance and usage classification; workspace-key metadata returns the complete attribution record while observer tokens receive identity-redacted provenance.

## [8.1.3] - 2026-08-20

### Fixed

- Migration `0041_d1_hot_path_indexes.sql` adds a partial pending-invocation workspace index for node drains and a DM-channel lookup index for activity feeds, eliminating two production D1 scan hot paths.

## [8.1.2] - 2026-08-19

### Fixed

- Activity-feed reads use `idx_messages_workspace` for newest-first results instead of sorting every message in the workspace.

## [8.1.1] - 2026-08-19

### Fixed

- The scheduled expiry sweep drains up to fifty 50-row batches per invocation and batches failure fanout; migration `0040_delivery_retry_due_index.sql` adds the global partial retry index and should be applied after the expired backlog has drained.

## [8.1.0] - 2026-08-19

### Added

- Fleet registration persists placement-safe repository keys as public node tags for placement readback.

### Security

- Registration derives `repo:` node tags only from `repo_keys` whenever that field is present. A registration carrying it, including as an empty list, drops every `repo:` tag supplied in `tags`, so a node cannot advertise a repository through a tag it made up. Non-`repo:` tags still round-trip, and registrations that omit `repo_keys` keep the pre-`repo_keys` tag-only behavior.

## [8.0.7] - 2026-08-19

### Added

- Migration `0038` adds indexed `session_ref` message lookup and a payload-free session ledger; the API reports bounded replay slices and the live effective message-retention boundary without guessing when availability is unknown.

## [8.0.6] - 2026-08-18

### Added

- Migration `0036` adds indexed workspace expiry. The engine adds bounded automatic reaping and authenticated `DELETE /v1/workspaces/:id`, with complete database and blob-storage deletion.
- Migration `0037` adds upload-capability expiry metadata and a durable file-cleanup outbox. Workspace deletion commits its cleanup tombstones atomically with the database cascade, retries storage failures after commit, and retains each tombstone long enough to remove a late presigned upload.

### Changed

- `FileStorage` has an optional idempotent batch object-deletion capability; lifecycle deletion returns 503 before database changes when an adapter does not provide it. Queue/cron-backed hosts can use the exported `drainFileCleanup` helper directly; `reapExpiredWorkspaces` and the Node adapter also drain it automatically.

## [8.0.5] - 2026-08-18

### Fixed

- Workspace creation now requires atomic storage for the workspace and default
  channel, and classifies exhausted transient writes with a safe storage error.
- Uncoded server errors no longer expose SQL statements or bound parameters in
  API responses.

## [8.0.3] - 2026-08-15

### Fixed

- Removing an agent that has authored messages now succeeds. The agent row is
  retained so its messages keep their author, while the name is freed for reuse
  and the old credential stops authenticating.
- A removed or released agent is no longer a delivery target: its channel and
  direct-message memberships are cleared with it.
- A released agent can no longer be revived to `active` by a late heartbeat, and
  id-scoped updates no longer resolve to a released row.

## [8.0.1] - 2026-08-14

### Fixed

- DM conversation and unread-inbox enrichment batches large identifier sets below D1's bound-parameter ceiling, so long-lived agents no longer lose both read paths after accumulating more than 100 conversations.

### Security

- `PATCH /v1/agents/:name/legacy-identity` atomically claims an offline legacy agent's identity, while generic agent updates cannot overwrite the verifier.

## [8.0.0] - 2026-08-10

### Added

- A2A registration accepts a remote `target_agent`; a connection update endpoint completes reciprocal credentials, and registered peer tokens can deliver versioned message metadata to local DMs with normal realtime delivery.

### Fixed

- Agent-card discovery resolves the workspace from an explicit `/:workspace/` path segment before host-label inference, and serves the sole workspace when a deployment has exactly one and no selector was given. Deployments with more than one workspace, and unresolved explicit selectors, return `workspace_not_found`.

## [7.0.0] - 2026-08-07

### Fixed

- Node heartbeats now accept absent/null `load` and require `load_reported` before trusting a numeric measurement.
- Migration `0034` leaves historical placeholder load values unreported.
- `GET /v1/nodes` now returns null load until a direct node, or every constituent provider of a broker node, reports a genuine measurement.
- Future-dated heartbeats no longer count as fresh.
- Broker capacity remains unlimited when any constituent provider is unbounded.

## [6.3.2] - 2026-08-02

### Fixed

- `sendDm` atomically reserves each deterministic 1:1 conversation ID for its workspace and sorted participant pair, so a collision returns `409 dm_conversation_id_collision` on every driver instead of resolving to another pair's conversation or failing with an uncaught database error. Migration `0033` adds `dm_conversation_reservations` and backfills existing 1:1 DMs; see the migration header for the pre-flight audit to run before applying it.

## [6.3.1] - 2026-07-31

### Fixed

- `sendDm` re-resolving a 1:1 conversation now clears `dm_participants.left_at` for both participants instead of no-opping on conflict. A 1:1 with a departed participant previously resolved to the same conversation while its roster still showed the departure; the conversation id is unchanged either way, since it derives only from the workspace and the sorted agent pair.

## [6.3.0] - 2026-07-28

### Added
- `extractActorIdentity(request)` reads caller-declared identity from the `X-Agent-Relay-Machine-Id` / `-User-Id` / `-Org-Id` / `-Org-Slug` headers, falling back to the matching `agent_relay_*` query params for WebSocket upgrades. Malformed or oversized values are dropped rather than truncated.
- Server events carry `actor_machine_id` / `actor_user_id` / `actor_org_id` / `actor_org_slug` and `is_authenticated`, and key on the caller's user id when present (`actor_user_id ?? client_distinct_id ?? workspace_id`). Analytics dimensions only; they never affect authorization.

## [6.2.0] - 2026-07-17

### Added
- Added durable `agent.exited` events on every node-hosted agent exit (deregistration, missing from an inventory sync, and release), delivered to the durable workspace event log, webhook subscribers, and the spawn caller's mailbox, and carrying `agent_id`, `agent_name`, `node_id`, `invocation_id`, and a `reason`.
- Added durable `node.status.online` / `node.status.offline` events on node liveness transitions (offline carries a `reason` such as `liveness_timeout`, `disconnected`, or `deregistered`), delivered to the workspace event log and webhook subscribers.
- `handleAgentDisconnect` accepts an optional `{ deregister?: boolean }` argument, and `POST /v1/agents/disconnect` accepts an optional `{ deregister?: boolean }` body.
- `sweepTimedOutInvocations` accepts `handlerUnreachableTtlMs`/`completionDeps` and `@relaycast/engine/node-invocations` exports `ACTION_HANDLER_UNREACHABLE_TTL_MS`: an agent-handled invocation whose handler stays continuously unreachable for the TTL is failed with `handler_unavailable` and the caller receives `action.failed`. Migration `0032` adds `action_invocations.handler_unreachable_since` (the grace clock resets on recovery, so a brief handler restart never kills an in-flight invocation).

### Changed
- `handleAgentDisconnect` / `POST /v1/agents/disconnect` are presence-only by default for node-hosted agents: the active `agent_node_bindings` row and node slot are kept (deliveries keep flowing to the still-running session) instead of deactivating the binding and re-homing `location_node_id` to the offline direct node. Pass `deregister: true` for the previous full teardown. Skipped and re-homing paths now log at warn.

### Fixed
- `createNodeToken` (`POST /v1/nodes`) resolves the target node by `node_id` when supplied instead of by name: a matching id is rotated in place (renaming if `name` differs), a new id creates a new node, and a `name` held by a different node throws `node_name_conflict` (409) — matching `node.register` — instead of silently rotating and reshaping the other node. Name-only enrollment (no `node_id`) still rotates by name. A name that is empty or still `#`-prefixed after stripping the single reference `#` is rejected with `invalid_node_name` (400).
- Cursor-negotiating node providers keep their delivery-ready agent set on a same-connection `node.register` re-register (`setProviderDeliveryReadiness` no longer resets it to empty), fixing silent message drops until the mailbox TTL when a broker reconnects without re-announcing every hosted agent. Readiness-skipped `ws.node.v1` deliveries now stamp `last_dispatch_error` + `next_attempt_at` (without counting a `dispatch_attempts`) so they are observable and retryable instead of a bare silent queued row.
- The periodic delivery sweep now redrives queued ws-node rows, not just `http_push`: `fetchDueHttpPushDeliveryEvents`/`sweepDueHttpPushDeliveries` are renamed to `fetchDueNodeDeliveryEvents`/`sweepDueNodeDeliveries` (old names kept as deprecated aliases). Queued ws-node rows are redriven per agent in ascending `seq` order (stopping at the first undeliverable row so a later seq never outruns an earlier one), and a failed live `ws.node.v1` send now stamps `last_dispatch_error` + `next_attempt_at` (counting a `dispatch_attempts`), so a delivery whose single background dispatch was lost or failed retries with ~30s spacing until the node reconnects instead of dead-lettering after the mailbox TTL.
- `POST /v1/actions` re-registers an existing action name as an idempotent refresh (200) of its description, handler, schemas, `available_to`, and `is_active` instead of a 500 unique-constraint error; residual races return 409 `action_name_conflict`. Moving the handler to a different agent, or `DELETE /v1/actions/:name`, terminally fails invocations still in flight toward the old handler and emits `action.failed` to their callers.
- `POST /v1/actions/:name/invoke` fails fast with 503 `handler_unavailable` when the handler agent's connection is not live (unless the action opted into `queue`), instead of creating an invocation that pends forever toward a dead handler.

## [6.1.0] - 2026-07-16

### Added
- Message retention remains opt-in (`pruneExpired` still defaults `messageTtlDays` to `null`). Self-host can now opt in to a deployment-wide message TTL: `startServer` accepts `eventQueue` (`DurableEventQueueOptions`, including `retention`), and the `relaycast-engine` CLI exposes `RELAYCAST_MESSAGE_TTL_DAYS` (positive = prune after N days; unset or `0`/negative = keep forever).

### Fixed
- Messages created by an inbound webhook (`POST /v1/hooks/:webhookId`) evaluate channel message triggers, so a trigger bound to an action fires for webhook-authored messages (with the webhook's caller name preserved on the invocation) instead of only for agent-authored ones.

## [6.0.5] - 2026-07-13

### Added
- Exported the provider-attach arbitration policy from `@relaycast/engine/node-control`: `providerAttachDecision()` plus `PROVIDER_ATTACH_LIVENESS_MS`, so an out-of-process socket owner (a hosted NodeDO) mirrors the spec §3.1 decision from one source of truth instead of hand-copying the constant and logic.

### Fixed
- Provider-attach arbitration accepts an unbound provider regardless of a caller's last-seen timestamp instead of reporting a false live-instance conflict.

## [6.0.4] - 2026-07-13

### Fixed
- Moved delivery TTL expiry out of inbox reads into bounded scheduled D1-safe batches, keeping reads available through cleanup failures without duplicating sender failure notices.

## [6.0.3] - 2026-07-12

### Fixed
- Kept per-agent delivery sequences monotonic across delivery pruning and message-retention cascades, including migration repair for active rows hidden behind an acknowledged cursor.
- Negotiated node brokers receive each resumed agent's authoritative delivery ACK cursor before replay or live delivery, with provider-scoped reconnect inventory and control frames that cannot disturb another provider's agents, cursors, or invocations.

## [6.0.2] - 2026-07-11

### Fixed
- Logged node teardown failures with provider and node context while preserving the original error stack.

## [6.0.1] - 2026-07-11

### Fixed
- Serialized provider attachment so concurrent registration cannot drop a provider's capabilities from the node aggregate.
- Rescheduling a node-scoped action onto a fallback node targets the provider that owns the action and honors that provider's liveness and queue policy. Previously a crash-recovery reschedule onto a multi-provider node could dispatch to the broker or queue behind an offline non-queued owner, leaving the invocation stuck.
- Message triggers fire node-scoped (fleet-provider) actions: a trigger bound to an action name now resolves plain node-scoped actions and dispatches them node-addressed, so `defineNode`'s onMessage→action handlers run. Previously the trigger's workspace-global resolver excluded node-scoped actions, so such triggers never fired.
- Provider-attach conflict honors spec §3.1: a restarted node instance (new `instance_id`) supersedes a stale binding instead of being rejected, while a genuinely live duplicate still rejects. The 35s attach window covers the built-in SDKs' 30s node heartbeat cadence with scheduling slack while remaining below the 45s node TTL.
- Self-host (file-backed SQLite): route every write through one async gate so a raw statement write can no longer busy-wait the event loop while a transaction holds the write lock. Under concurrent node registration, this deadlocked on `busy_timeout` and silently dropped a provider's capabilities from the node aggregate (#250).
- Node control logs a rejected `node.register`/`node.heartbeat` (e.g. `node_name_conflict`, a UNIQUE violation) at warn level with workspace/node/provider/code context, so a node left half-registered by a rejected message is no longer invisible server-side.
- Message-trigger dispatch failures are logged at warn with trigger/action/workspace context instead of being swallowed, so a trigger whose action is missing or unroutable is diagnosable.

## [6.0.0] - 2026-07-09

### Added
- Allowed multiple named providers to share a logical node while retaining provider-owned capabilities, actions, liveness, and routing policy.
- Added provider disconnect hooks and corrected aggregate node state after a provider disconnects.

## [5.1.1] - 2026-07-08

### Added
- Added Relayfile inbound integration ingress and delivery to node agents.

## [5.1.0] - 2026-07-02

### Added
- Added the durable workspace event log used by observer clients.

## [5.0.12] - 2026-07-02

### Fixed
- Recognized wrapped Cloudflare D1 unique-constraint errors so duplicate observer-token names return `409 observer_token_name_conflict` instead of `500`.

## [5.0.11] - 2026-07-01

### Fixed
- Allowed observer tokens to read workspace metadata.

## [5.0.10] - 2026-07-01

### Added
- Added optional egress proxying for `http_push` delivery.

## [5.0.9] - 2026-07-01

### Fixed
- Fixed `http_push` delivery on Cloudflare when `redirect: 'error'` rejects a dispatch.

## [5.0.8] - 2026-06-30

### Fixed
- Delivered ephemeral reactions, receipts, and presence events to `http_push` nodes.

## [5.0.7] - 2026-06-28

### Added
- Emitted `message.created` from inbound webhook triggers.

## [5.0.6] - 2026-06-27

### Added
- Preserved inbound webhook payloads in message metadata.

## [5.0.5] - 2026-06-26

### Added
- Exported node invocation helpers from the engine package.

## [5.0.4] - 2026-06-26

### Added
- Exported agent disconnect handling from the engine package.

## [5.0.3] - 2026-06-26

### Added
- Exported the node-control handler from the engine package.

## [5.0.2] - 2026-06-26

### Changed
- Routed agent fanout events through node streams.

## [5.0.1] - 2026-06-25

### Changed
- Made realtime delivery node-only.

## [5.0.0] - 2026-06-25

### Added
- Added first-class `direct_ws`, `fleet_ws`, and `http_push` node delivery contracts, agent bindings, HTTP authentication and acknowledgement modes, and retry state.

### Changed
- Refactored route handlers, route response helpers, and service internals without changing the public HTTP envelopes or API behavior.
- Split engine internals into focused modules for background jobs, migrations, node adapters, websocket handling, and shared route utilities.

## [4.2.0] - 2026-06-23

### Changed
- Consolidated route response helpers so handlers consistently emit `{ ok: true, data: ... }` and `{ ok: false, error: ... }` envelopes.
- Added focused coverage for response helper behavior across engine HTTP routes.

## [4.1.6] - 2026-06-21

### Changed
- Version alignment release; no engine-specific runtime changes.

## [4.1.5] - 2026-06-20

### Added
- Allowed `grok` in the agent spawn CLI allowlist.

## [4.1.4] - 2026-06-19

### Fixed
- Returned `workspace_id` from agent registration responses for SDK parity.

## [4.1.2] - 2026-06-19

### Changed
- Consolidated duplicated error, serialization, and attachment helpers used by engine routes.

## [4.1.1] - 2026-06-18

### Changed
- Version alignment release; no engine-specific runtime changes.

## [4.1.0] - 2026-06-18

### Added
- Accepted node roster snapshots in `node.heartbeat` frames.

## [4.0.0] - 2026-06-15

### Breaking Changes
- Reworked durable delivery status semantics for fleet location routing: `accepted` and `deferred` are no longer emitted, `queued`, `acked`, and `dead_lettered` model the lifecycle, and `delivered` now means sent to the current location while awaiting ack.
- Added a migration path that rewrites existing durable delivery rows to the new fleet mailbox status model.

### Added
- Fleet node registry, node-native actions, placement, triggers, and node control channel support.
- Bounded durable mailbox with fleet location routing, per-workspace rollout controls, and single-delivery migration safeguards.
- Retention pruning with per-workspace TTLs and webhook outbox follow-ups.

### Changed
- Removed `origin_surface` from the telemetry origin contract.

### Fixed
- Restored Node websocket build compatibility after the telemetry origin contract change.

## [3.1.1] - 2026-06-11

### Changed
- Version alignment release; no engine-specific runtime changes.

## [3.1.0] - 2026-06-10

### Changed
- Version alignment release; no engine-specific runtime changes.

## [3.0.0] - 2026-06-10

### Added
- Atomic multi-statement write paths and write batches for hosted and D1-backed adapters.
- Durable webhook outbox support for the Node adapter and persist-first queue-backed adapters.
- Spawn request `model` propagation through to spawn events.

### Changed
- Renamed telemetry attribution from `harness` to `origin_actor`.

## [2.5.1] - 2026-06-03

### Fixed
- Sent telemetry through the hosted ingestion proxy.

## [2.5.0] - 2026-06-03

### Changed
- Made telemetry a no-op when no key is configured.
- Accepted and forwarded the Agent Relay distinct identity for telemetry attribution.

## [2.4.0] - 2026-06-03

### Added
- End-to-end harness attribution using the SDK sender and the server-side User-Agent-style contract.

## [2.3.0] - 2026-06-03

### Changed
- Aligned the engine service contract with SDK v8 expectations.

### Fixed
- Prevented metadata author spoofing.
- Removed an unreachable action-denied branch.

## [2.2.0] - 2026-06-02

### Added
- Durable delivery inbox APIs for listing, acking, failing, and deferring deliveries.

### Fixed
- Made delivery transitions concurrency-safe and idempotent without duplicate events.
- Normalized legacy `pending` deliveries and corrected deferred, recoverable-failure, and terminal-delivered edge cases.
- Returned `400` for malformed JSON in the delivery fail endpoint.

## [2.1.0] - 2026-06-01

### Changed
- Version alignment release; no engine-specific runtime changes after the initial tracked package baseline.

## [1.1.7] - 2026-06-01

### Added
- Initial portable `@relaycast/engine` package with an independent publish flow.
- Node and SQLite self-host adapter plus portable ports for auth, database, files, KV, presence, rate limiting, realtime, and telemetry.
- Core engine and route modules for workspaces, channels, threads, messages, DMs, group DMs, reactions, receipts, search, files, agents, A2A, actions, directories, webhooks, routing, console, system prompts, and resync.
- Database migrations and conformance tests for portable engine behavior.

### Changed
- Tightened types and validation to reduce cast-based implementation debt.
- Replaced Node `crypto` usage with Web Crypto for portability.

### Fixed
- Reused soft-removed A2A proxy agents on re-registration.
- Hardened security, correctness, and robustness issues found during review.
- Used a conservative rate-limit fallback when entitlement checks fail.
- Removed the bundled MCP implementation from the engine package.
