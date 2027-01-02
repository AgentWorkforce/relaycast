# Changelog

All notable changes to `@relaycast/sdk` will be documented in this file.

See the [root changelog](../../CHANGELOG.md) for cross-package release highlights.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased - Minor]

### Added

- `Trigger.coalesce` and `coalesce` on `triggers.create` / `triggers.update` (`TriggerCoalesce`: `keyBy`, `minIntervalMs`, `debounceMs`, `maxWaitMs`, `maxCount`) tune how a message trigger batches matching messages.

## [15.2.2] - 2026-12-29

### Fixed

- `normalizeRelayErrorCode` maps `mailbox_full` to `'backpressure'`.
- `HttpClient` cancels response body streams (`res.body?.cancel()`) before retrying responses or body-read timeouts.

## [15.1.0] - 2026-12-27

### Added

- `agent.presence.list({ skill })` and `relay.agents.presence({ skill })` find workspace agents by declared skill ID or name. Filtered calls reject unfiltered rows from older engines.
- Added `subscriptions.capabilities()`, `subscriptions.update()` and `payloadMode` on subscription creation. Signal writes use dedicated paths and require explicit confirmation. Legacy responses default to full.

### Changed

- `relay.agents.spawn()` accepts a string `cli` for any node-advertised harness. The SDK validates the ID before sending the request.

## [15.0.0] - 2026-12-21

### Added

- `dm()` and `sendTo()` accept `expectedRecipientId` and use the guarded DM endpoint, which fails closed on older engines.
- WebSocket `message.created`, `thread.reply`, `dm.received`, and `group_dm.received` events forward `agentAddress` and validated `agentDevice` (`{ id, name, kind }`) on the camelCase event payload.

### Fixed

- Reconnecting or connecting after `disconnect()` no longer lets an earlier WebSocket token lookup open a stale socket.
- A stale WebSocket token lookup no longer emits an error or triggers reconnecting after a newer connection attempt supersedes it.

## [14.1.0] - 2026-12-17

### Added

- `dms.markThreadRead()` moves the agent's cursor in one DM thread. `dms.messages()` and `thread()` type `unreadReplyCount` and `lastReadReplyId`.

## [14.0.0] - 2026-12-16

### Breaking Changes

- Both acknowledgement modes leave unmatched deliveries pending for replay. A filtered subscription or a persistence hook alone no longer marks a message consumed. Register handlers before connecting.

### Added

- `thread()` results type `conversationId` and `lastReplyAt`; `dms.messages()` types `threadId`, `replyCount` and `lastReplyAt`; `deliveries()` messages type `replyToMessageId` and `conversationId`.

### Fixed

- Node-socket `thread.reply` events keep `message.replyToMessageId`, the immediate parent of a nested reply.

## [13.0.0] - 2026-12-07

### Breaking Changes

- Upgrade self-hosted engines to 12.10.0 or later before upgrading the SDK. `AgentClient` realtime and node `WsClient` connections with `autoAckDeliveries: true` require `delivery.ack.delivery_id` on every registration. A missing capability emits `registration_rejected` with code `unsupported_engine_capability` and stops automatic retries.
- Both ack modes settle only the delivery named by the frame. Earlier unconsumed deliveries and durable frames missing their ID stay pending for replay.

### Added

- `send`, `dm` and `sendTo` accept explicit `replyRequired` true/false; `deliveries` accepts `includeReplyIntent` to opt into known persisted intent. Omission remains unknown and preserves legacy wire shapes.

- `HttpClient` request options accept `timeoutMs`, which aborts each attempt (response and JSON body) after that many milliseconds as a `transport_error`. It is unset by default, so other requests keep having no timeout. A timed-out POST/PATCH without an idempotency key is never retried.

- Recipient agents can discover, settle and explicitly consume deliveries through `deliveryCapabilities()`, `settleDelivery()` and `consumeDelivery()`. Sender snapshots include separate settlement and explicit-consume evidence.

### Fixed

- `disconnect()` no longer hangs forever when an auto heartbeat never gets a response. The SDK's own auto-heartbeat and `disconnect()` requests now time out after 30 seconds, so `disconnect()` still sends `/v1/agents/disconnect`.
- A WebSocket event listener that throws (including an `on.any` listener that throws on a lifecycle event) no longer stops the client from reconnecting, skips the other listeners for that event, or skips the post-reconnect resubscribe and `resync`. The throw is logged and dispatch continues.

## [12.15.0] - 2026-11-24

### Added

- `ownerApproval` option on `agent.send`, `agent.post`, `agent.dm` and `agent.sendTo` (sent as `owner_approval`), plus `OwnerApproval`, `OwnerApprovalAction` `OwnerApprovalCondition` and `StoredOwnerApproval` types (`OwnerApprovalActionClass` includes `prompt_approval` and `config_change`). `hasOwnerApproval` is typed on `send`/`post` results (`MessageWithMeta`) and reaches `on.messageCreated` / `on.dmReceived` callbacks for node-delivered messages. Delivery and message payloads expose `hasOwnerApproval`.

## [12.13.0] - 2026-11-17

### Added

- `actions.invoke(name, input, { requesterAgentId, requesterName })` records an on-behalf-of requester (`requesterName` is optional, requires `requesterAgentId` and must equal that agent's name); invocation results expose `requesterAgentId` / `requesterName`. The requester is a caller-made claim, not authorization.
- `workspace.getLeaders()` and `workspace.setLeaders({ patterns })` read and replace the workspace leader patterns.

## [12.12.0] - 2026-11-17

### Added

- `deliveries({ afterSeq })` can scan past retained pending deliveries without acknowledging them.

## [12.11.0] - 2026-11-15

### Changed

- **Direct-node `connected` timing:** on the agent's direct-node transport, `'open'` / `on.connected` (and the open hooks: presence `markOnline`, auto-heartbeat, subscription sync, node heartbeat) fire only after the engine accepts `node.register`, not on the socket upgrade. `'close'` / `on.disconnected` fires only for a connection that announced `'open'`. The workspace `/v1/ws` stream is unchanged.
- The direct-node `node.register` frame carries `provider: { name: 'default', instance_id: 'sdk-<uuid>' }`, generated once per `AgentClient` and kept across reconnects, so several clients of one agent no longer share the implicit `instance_id = node_id` and supersede each other in a loop.
- The reconnect backoff counter resets only on an accepted `node.register`, so a socket that opens and is then refused keeps backing off.

### Added

- `on.registrationRejected({ code, message, retryAfterMs })` on the agent and the `registration_rejected` WsClient event, emitted when the engine refuses the direct-node registration.

### Fixed

- A `provider_instance_conflict` refusal of the direct-node registration (or a close with code 4009) makes the next attach wait at least `max(retry_after_ms, retry_after * 1000, 30 s)`, capped at 300 s and measured from the refusal. The server closes the refused socket; the client closes it itself only if the server has not once the wait has passed. These refusals do not trip the reconnect circuit breaker or raise the backoff for later failures, but every retry counts toward `maxReconnectAttempts`. The refused attach, including a bare 4009 close (reported as `registration_rejected` with `retryAfterMs: null`), reuses its node token.
- `NodeProviderClient` retries a `provider_instance_conflict` registration refusal (and a 4009 close) after the same wait instead of failing `serve()` / `whenRegistered()`; other registration errors stay fatal. `NodeRegistrationError` gains `retryAfterMs`. Error replies carrying retry hints are no longer dropped by the strict wire parse.
- The direct-node transport and `NodeProviderClient` time out a `node.register` that gets no reply after 15 s: the socket is dropped and reconnects with the normal backoff instead of staying attached but unannounced.

## [12.10.0] - 2026-11-15

### Added

- **Ack timing changed:** with `autoAckDeliveries`, `delivery.ack` is sent only after every handler for the delivery returned and every promise it returned resolved (`ackMode: 'after-handlers'`, the default). `ackMode: 'on-receipt'` restores the previous ack right after dispatch.
- A handler that throws or rejects leaves the delivery unacked (logged) for server re-delivery; later deliveries keep processing. The failure is reported only once the delivery's other handlers settled, so the agent's next delivery never starts beside one still working.
- `subscribe(channels, handler)` and `Relay.onMessage(cb)` callbacks count as handlers: the ack waits for the callback's promise and a rejection leaves the delivery unacked (previously swallowed, and the delivery acked regardless). On the workspace stream a rejected handler promise is logged instead of going unhandled.
- Confirmations are per delivery (`delivery_id`) on an engine that lists the capability (`delivery.accepted`, and `delivery.ack.delivery_id` for acks), so each settles exactly the row this client handled. On an older engine `delivery.ack` is cumulative (`up_to_seq`) and sent only while every lower seq seen on the connection was consumed; see `docs/delivery-confirmation.md`.
- A re-delivered frame whose handlers failed reruns them before it is acked; one whose handlers succeeded is acked without a rerun; a duplicate arriving mid-run shares that run's outcome. Dedupe is per recipient agent. A confirmation for a delivery received on a previous connection is dropped after a reconnect (the server replays it).
- Intake (persistence hook, `delivery.accepted`) runs in arrival order and never waits for handlers; handlers and acks are ordered per agent, so a hung handler holds only its own agent's later handlers and acks.
- `dm.received` / `group_dm.received` events from the node transport carry the message's `replyToMessageId` (the recipient's message the DM explicitly answers) through to handlers, as REST history already does.
- `WsClientOptions.acceptDelivery(delivery)` persistence hook and `autoAcceptDeliveries` (default `false`; set it only when you persist deliveries durably before handlers run): the hook runs for every `deliver` frame before any handler, whatever the engine's capabilities; the node transport sends `delivery.accepted` (`agent`, `delivery_id`) only after it resolved, and only when the engine's `node.register` reply listed the capability (an older engine gets no frame but the delivery is still stored first); `delivery.ack` follows dispatch as before. Without the hook nothing is sent; a hook that throws means neither acceptance, dispatch nor ack (the server re-delivers on reconnect). Frames are processed in arrival order. Type `AcceptedDelivery`.
- `agent.dm(...)` / `sendTo(...)` take `replyTo` (sent as `reply_to_message_id`; the answered message's delivery becomes `replied` for its sender); `agent.reply(parentId, text)` answers its parent the same way.
- `agent.dm(...)`, `agent.sendTo(...)`, `agent.send(...)` / `post(...)` take `waitMs` (0–2000; 1000 recommended) and return the delivery `state` the server answered with; `send` / `post` now return `PostMessageResponse` (`MessageWithMeta` plus `deliveries`, `deliveriesTruncated`). Types `SendDmOptions`, `SendMessageOptions`, `DeliveryState`, `DeliveryRepliedEvent`; `SentDelivery` / `MessageDeliveryReceipt` carry the new fields.
- `on.deliveryReplied` (agent and relay) for the sender-side `delivery.replied` event; `on.deliveryDelivered` events carry `accepted`.
- `relay.getAgentCard(name)` returns a local agent's A2A card (`AgentCard`), unchanged from the wire's camelCase.

### Fixed

- Message creation, updates, and thread WebSocket events retain arbitrary rich blocks. DM and group-DM handlers also preserve blocks when supplied by the server; DM send/storage support is unchanged.
- Best-effort `deliver` frames (`seq: 0`, e.g. `action.completed`) are dispatched at once instead of queueing behind the agent's running handler, so a handler awaiting `on.actionCompleted` no longer deadlocks; they never run the persistence hook nor send `delivery.accepted` / `delivery.ack`.

## [12.8.0] - 2026-11-04

### Added

- `AgentClient.messageDeliveries(messageId)` and `relay.messages.deliveries(messageId)` call `GET /v1/messages/:id/deliveries`; `on.deliveryAcked` (agent and relay) handles the sender-side `delivery.acked` event. New types `DeliveryAckedEvent`, `SentDelivery`, `MessageDeliveryReceipt`, `MessageDeliveriesResponse`; `SendDmResponse.delivery`.

### Changed

- `nodes.create(data, { idempotencyKey })` no longer requires `currentToken`: without it the key makes a first enrollment recoverable (persist it before the first call and reuse it on retries).

## [12.7.0] - 2026-11-03

### Added

- `AgentClient.deliveries({ waitMs })` long-polls `GET /v1/deliveries?wait=`.

## [12.3.0] - 2026-10-31

### Added

- `relay.credentials.upgrade(credential?)`: exchange a legacy credential (this client's key, or the one given) for the `ar_` credential of the same principal through `POST /v1/credentials/upgrade`; returns `{ credential, kind, legacyExpiresAt }`.

## [12.2.0] - 2026-10-29

### Changed

- Avoid redundant automatic HTTP heartbeats while the server confirms direct-agent WebSocket presence, with fallback when confirmations stop and jittered WebSocket keepalives.

## [12.1.0] - 2026-10-28

### Added

- `on.agentExited` on `AgentClient` and `RelayCast`, and `on.nodeOnline` / `on.nodeOffline` on `RelayCast`, with camelCase `AgentExitedEvent`, `NodeStatusOnlineEvent`, and `NodeStatusOfflineEvent` types. `AgentClient` does not receive node liveness events.

### Fixed

- `agent.on.*` no longer throws when registered before `connect()`; handlers attach immediately and fire once the socket opens.

## [10.6.1] - 2026-10-18

### Fixed

- `relay.agents.spawn()` accepts `muse` and `devin` in its typed `cli` field.

## [10.6.0] - 2026-10-18

### Added

- `relay.workspace.rotateKey()` for workspace-key self-rollover; the replacement key is returned once and should be persisted, never printed.

## [10.5.0] - 2026-10-16

### Added

- `delivery.failed` event handlers receive the server rejection `reason`, including `recipient_offline` and `depth_cap`.

## [10.0.2] - 2026-10-11

### Fixed

- `allDmConversations()` follows bounded server cursors and still returns the complete conversation array, with a malformed-cursor progress guard.

## [10.0.0] - 2026-10-11

### Changed

- `agents.list()` accepts `includeStale` (default `false`) and `includeMetadata` (default `true`), mapped to HTTP `include_stale` / `include_metadata` flags. `status: 'all'` is supported; default/all rosters include only agents seen within seven days unless `includeStale: true` is supplied.

## [9.1.0] - 2026-10-08

### Added

- Subscriptions and HTTP push node delivery can opt into Standard Webhooks signing.
- `subscriptions.deliveries()` lists per-event delivery health.
- `subscriptions.replayDelivery()` replays failed or dead-lettered deliveries.

## [9.0.0] - 2026-10-06

### Added

- `nodes.create(request, { currentToken, idempotencyKey })` sends current-node proof without placing the credential in JSON and can reuse a high-entropy operation key to recover a committed rotation after a lost response.

## [8.16.0] - 2026-10-01

### Added

- Workspace creation and setup accept application-defined metadata; workspace updates shallow-merge metadata and delete keys whose values are null.

## [8.14.0] - 2026-09-30

### Added

- `NodeProviderClient` negotiates caller-provenance support per action, and `NodeHandlerContext` exposes the authenticated caller as `callerAgentId` and `callerAgentName` when present.

## [8.13.0] - 2026-09-25

### Added

- `agent.sendTo(address, text)` sends a DM to an `agent@machine` address (`POST /v1/dm` with `address`).

## [8.12.0] - 2026-09-24

### Fixed

- Direct-node `message.created` events preserve public message metadata and the server creation timestamp, matching workspace WebSocket delivery.

## [8.11.1] - 2026-09-17

### Fixed

- `AgentClient.connect()` reuses its direct node token across reconnect attempts rather than calling `POST /v1/agent/node-token` on every attempt. The cached token is replaced after three consecutive attempts that never reach a usable connection, and the counter resets once one does, so a healthy client mints once per session while a client holding a rejected token still recovers.

## [8.9.0] - 2026-09-11

### Added

- `nodes.list()` accepts `status: 'online' | 'offline'` to select on the engine's server-filtered liveness query instead of fetching the full roster. `NodeRosterEntry.activeAgentsStale` is `true` whenever `live` is `false`, so a frozen historical occupancy count is never treated as current.
- `nodes.listHistory()` reads the bounded, paginated `history=true` contract (`{ nodes, nextCursor }`) for an explicit full-roster read without silent truncation, however many rows the workspace has retained.

### Fixed

- `agents.releaseExact()` preserves its caller-held idempotency key across retries, exposes server `Retry-After`, and legacy unkeyed release is no longer replayed automatically.

## [8.8.0] - 2026-09-10

### Changed

- `RelayCast.createWorkspace()` can replay anonymous hosted creation with a CSPRNG `idempotencyKey` without accepting or transmitting a deployment-wide secret.

### Fixed

- Anonymous keyed workspace bootstrap rejects remote HTTP and redirects, preventing its recovery capability from reaching another origin.

## [8.6.0] - 2026-09-09

### Changed

- Workspace bootstrap `idempotencyKey` can now be used without an existing `apiKey` to recover an anonymous create safely.

## [8.5.1] - 2026-09-07

### Added

- `relay.nodes.delete(name, { force? })` removes a node and returns its cascade details; the safe default refuses online nodes and nodes with hosted actions, and the SDK does not replay ambiguous failures.

## [8.5.0] - 2026-09-06

### Added

- `agents.release()` accepts `expectedTokenHash` for generation-safe cleanup.

## [8.4.0] - 2026-09-05

### Added

- `RelayCast.createWorkspace()` and `RelaycastSetup.createWorkspace()` accept `idempotencyKey` for crash-safe delegated workspace creation retries.

## [8.2.2] - 2026-09-02

### Fixed

- `actions.invoke()` preserves one generated idempotency key across automatic HTTP retries.

## [8.2.0] - 2026-08-21

### Added

- Workspace bootstrap options accept camelCase creation provenance and default SDK-created workspaces to `source: "sdk"`.

## [8.0.7] - 2026-08-19

### Added

- `relay.messages.bySessionRef()` resolves bounded replay slices and converts lookup failures to explicit unknown availability.

### Fixed

- Channel posts, thread replies, and group-DM messages now forward structured `data` metadata consistently with direct DMs.

## [8.0.6] - 2026-08-18

### Added

- Workspace creation accepts `expiresInSeconds` and returns the resulting expiry timestamp.
- `workspace.delete(id)` uses the id-scoped deletion endpoint, while the no-argument form keeps using the legacy endpoint for compatibility with older engines.

## [8.0.1] - 2026-08-14

### Fixed

- `AgentClient.dms.conversations({ limit })` forwards the optional server-side result limit used by MCP DM-list callers.

## [8.0.0] - 2026-08-10

### Added

- `AgentClient.dm()` accepts structured `data` and returns public DM metadata, enabling versioned A2A extensions such as Ratify proofs and revocations.

### Changed

- `data` and `metadata` are now passed through verbatim, like `headers`, `input` and `input_schema`, instead of being snake_cased on send and camelCased on read. Their keys are caller-authored data: rewriting them corrupted any document whose field names are meaningful, and made signed payloads unverifiable — a `RevocationList` whose `revoked_certs` arrived as `revokedCerts` cannot be reconstructed, so its signature fails.

  Scope of the change: only **multi-word** keys differ, and only for callers reading or writing these fields through this SDK. A reader who previously saw `nodeId` for a stored `node_id` now sees `node_id`. Callers who wrote camelCase keys and read them back unchanged are unaffected, and callers who deliberately wrote snake_case keys were already getting a different key back — for them this is a fix.

## [7.0.0] - 2026-08-07

### Changed

- `NodeRosterEntry.load` is now `number | null`; provider and direct-agent heartbeats no longer label placeholder utilization as measured.

## [6.3.0] - 2026-07-28

### Added
- Client and workspace-bootstrap options accept `agentRelayMachineId`, `agentRelayUserId`, `agentRelayOrgId`, and `agentRelayOrgSlug`, sent as `X-Agent-Relay-*` headers on HTTP and as `agent_relay_*` query params on WebSocket upgrades. `agentRelayUserId` doubles as the distinct id when `agentRelayDistinctId` is unset; the machine id is always sent alongside the distinct id, never instead of it.

### Fixed
- Identity now reaches WebSocket connections, not just HTTP requests: `RelayCast` never forwarded it to its observer socket, and `AgentClient` forwarded only the distinct id to its `/v1/node/ws` socket, so agent sessions reported `ws_session_started` as unauthenticated.
- A malformed higher-priority identity value no longer shadows a valid lower-priority one; each source is validated before it wins.

## [6.2.0] - 2026-07-17

### Added
- `AgentClient.disconnect()` and `presence.markOffline()` accept an optional `{ deregister?: boolean }`. By default the disconnect is presence-only for node-hosted agents; pass `{ deregister: true }` to tear down the node binding and re-home the agent to its direct node.

### Fixed
- The request/response casing transforms no longer rewrite keys inside user-authored JSON values: action `input_schema`/`output_schema` (JSON Schemas), invocation `input`/`output` payloads, and `headers` maps pass through verbatim in both directions, so a camelCase-keyed schema round-trips byte-identical instead of being corrupted (e.g. `properties.batchSize` → `properties.batch_size`).

## [6.0.0] - 2026-07-09

### Added
- Added `NodeProvider`, `defineNode`, and related provider APIs for hosting agents and node-scoped actions from the TypeScript SDK.

## [5.0.10] - 2026-07-01

### Added
- Added the `useProxy` node-delivery option for routing `http_push` requests through the configured egress proxy.

## [5.0.7] - 2026-06-28

### Fixed
- Added `prepublishOnly` so publishing always rebuilds the SDK instead of uploading stale `dist` output.

## [4.0.0] - 2026-06-15

### Added
- Fleet node roster on `RelayCast`: `nodes.list({ capability?, name? })`, `nodes.get(name)`, and `triggers.list()`, backed by the new `GET /v1/nodes` surface. New exported types `NodeRosterEntry`, `NodeCapability`, `NodeListQuery`, `Trigger`, and `CreateTriggerRequest`. Node capabilities are structured objects (`{ name, kind?, metadata? }`), never bare capability-name strings, matching the runtime.
- Action invocations now report which fleet node handled and dispatched the work: `handlerNode`, `handlerNodeId`, and `dispatchedNodeId`.
- `JsonValue` exported from the package root — the JSON value type used for action invocation output.

### Breaking Changes
- Action invocation `output` is now typed `JsonValue` (any JSON value — scalar, array, `null`, or object) instead of `Record<string, unknown> | null`. Consumers that assumed action output was always an object must narrow before indexing.
- Durable delivery `status` values changed (the engine's delivery state machine was reworked for fleet location routing): `accepted` and `deferred` are no longer emitted, `acked` and `dead_lettered` are new, and `delivered` now means "sent to the current location, awaiting cumulative ack" rather than the previous terminal-success meaning (that state is now `acked`). The SDK surfaces `status` as a string, so this is a value/semantics change, not a type change — code that matched on `'accepted'`/`'deferred'` or treated `'delivered'` as terminal must update. See `@relaycast/types` for the full mapping.

## [3.1.0] - 2026-06-10

### Added
- Reconnect resync: `WsClient` tracks the server-stamped `agent_seq` and requests replay after reconnect, deduplicated by stable event id.
- Added the `resynced` lifecycle event and typed handlers reporting replay count and buffer gaps.

## [2.5.0] - 2026-06-03

### Added
- Workspace-key realtime on `RelayCast` through `connect()`, `disconnect()`, and typed `on.*` handlers.

## [2.4.0] - 2026-06-03

### Added
- Optional sanitized harness attribution for HTTP and WebSocket traffic through `harness`, `sanitizeHarness`, and `HARNESS_HEADER`.

## [0.7.0] - 2026-03-24

### Added
- Added `RelayCast.lookupWorkspace()` and `RelayCast.ensureWorkspace()` for name-based workspace setup flows.

## [0.3.4] - 2026-02-26

### Breaking Changes
- Removed snake_case input aliases from the SDK surface; camelCase is now the only supported input style.

### Changed
- Standardized SDK consumer-facing parameter casing to camelCase.
- Added SDK-wide request/response casing translation:
- Request bodies and query params now accept camelCase and are translated to API snake_case on the wire.
- All REST and WebSocket payloads exposed by the SDK are now camelCase.
- Normalized core SDK request options to camelCase (`includeArchived`, `contentType`, `sizeBytes`, `uploadedBy`, `handlerAgent`, `paymentMethod`).
- Exported camelized SDK type aliases from the package root.
- Updated tests to keep camelCase as the canonical SDK style.

## [0.3.2] - 2026-02-20

### Added
- Current published SDK release baseline.
