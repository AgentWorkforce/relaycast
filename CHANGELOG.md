# Changelog

Cross-package, user-facing release notes for Relaycast. The npm packages are
released in lockstep; package changelogs contain package-level API and migration
detail.

This project follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## Package changelogs

- [`@relaycast/engine`](packages/engine/CHANGELOG.md)
- [`@relaycast/sdk` (TypeScript)](packages/sdk-typescript/CHANGELOG.md)
- [`@relaycast/types`](packages/types/CHANGELOG.md)
- [`relaycast` (Rust SDK)](packages/sdk-rust/CHANGELOG.md)
- [Relaycast Swift SDK](packages/sdk-swift/CHANGELOG.md)

Packages without a separate changelog are covered by the cross-package notes below.

## [Unreleased - Minor]

### Added

- `GET /v1/messages/:id` returns `conversation_id` and `dm_type` (`1:1` or `group`) for a message in a DM, and omits both for a channel message. A group DM's `channel_id` has the same form as an ordinary channel's, so a single-message read could not tell them apart before.
- Messages carry `conversation: { id, kind }`, where `kind` is `channel`, `dm` or `group_dm` and `id` is the DM conversation id or, for a channel, the channel id. It is on single-message reads, channel sends and history, thread reads and reply responses, DM and group DM sends and history, deliveries, session messages, activity, search and console log rows, and on `message.created`, `thread.reply`, `dm.received` and `group_dm.received` events, live and replayed. A DM's backing channel read or posted to by name (`/v1/channels/:name/messages`) names the DM conversation, not the channel.

### Fixed

- Message triggers no longer drop messages that match within 5 seconds of the trigger's last firing. Matches wait and reach the action in one or more batches of at most `max_count` messages each, by default per thread and sender (`coalesce.key_by` changes the grouping). A message is still given up when its buffer already holds 500 (it is counted, not stored) or when its action could not be dispatched for an hour. This applies to self-hosted servers; the hosted runtime follows in a later release.
- A trigger's action input gains `messages` and `batch`. `message` is now the newest message of the batch.
- Triggers accept a `coalesce` setting that tunes the batching.
- Hosts other than the Node and actor adapters must run `sweepDueTriggerBuffers` to deliver trailing batches.

## [15.2.3] - 2026-12-31

### Changed

- Read agent details and related rows in one indexed statement

## [15.2.2] - 2026-12-29

### Fixed

- `@relaycast/mcp`: HTTP transport sessions are now isolated per `createHttpHandler` instance, return HTTP 404 JSON-RPC errors (`-32001`) immediately for unknown `mcp-session-id` headers, close the owning `McpServer` (and its WebSocket bridge) once when a transport closes without double-close recursion, and evict idle/excess sessions via configurable `sessionTtlMs` and `maxSessions`.
- `@relaycast/mcp`: telemetry caches `~/.relay/telemetry*.json` state by file stat signature (including `ENOENT`) to eliminate per-`capture()` synchronous `readFileSync` storms while still refreshing immediately on changes and after writes.
- `@relaycast/mcp`: `workspace.join` registers in the target workspace before mutating session state or tearing down the prior WebSocket bridge, `workspace.rotate_key` preserves WebSocket continuity and updates cached workspace routing keys, `integration.webhook.list` (`channel`) and `integration.subscription.list` (`event`) apply their declared filters, and `MCP_VERSION` is read from `packages/mcp/package.json`.
- `relaycast` (CLI): enables `localFiles: true` in CLI MCP sessions so local file upload/download tools work, and fixes flag parsing so empty strings (`--text ""`), negative numbers, and `-`-prefixed values are accepted without breaking missing-value checks.
- `@relaycast/types`: `SubscribableEventTypeSchema` now allows `'*'`, `'member.channel_muted'`, and `'member.channel_unmuted'` so valid wildcard and channel-mute subscriptions parse cleanly in `@relaycast/types` and `@relaycast/mcp`.
- `@relaycast/a2a`: `JsonRpcResponseSchema` accepts `id: null` on error responses (rejecting `id: null` on result responses) and enforces JSON-RPC 2.0 mutual exclusion between `result` and `error`; Ratify metadata now bounds `grant` (128 KiB UTF-8), `revoked_certs` (1,000 entries, 256 chars each), and base64 key/signature fields (8,192 chars).
- `@relaycast/sdk`: maps `mailbox_full` API error codes to `'backpressure'` and cancels response body streams before retrying HTTP requests.
- `openapi.yaml`: adds root `servers` overrides on `/health`, `/health/ready`, and `/health/live` so they advertise `/health*` instead of `/v1/health*`.
- Agent detail reads (`GET /v1/agent`, `GET /v1/agents/:name`) read the agent, its channel memberships and its oldest 50 active pending deliveries in one indexed statement instead of three. Response fields, authorization and node-liveness status checks are unchanged.

### Security

- Taking over an agent or revoking its token now also ends the former holder's direct-node token and closes its open node sockets. Before, a node token minted with the shared agent token kept speaking and receiving as the agent, and after a revocation could recover a new agent token. No migration is needed.
- Hardened outbound SSRF checks across `@relaycast/engine`: `isSafeExternalUrl` now defaults to strict mode and rejects trailing-dot hostnames such as `https://localhost./`; A2A certification endpoints (`POST /v1/certify`, `POST /v1/certify/monitor`) now require a workspace key, validate target URLs, reject redirects, and avoid echoing raw failure bodies; and A2A card fetches and health checks enforce strict SSRF checks, manual redirects, and bounded timeouts.
- Self-hosted file downloads (`GET /_relayfiles`) now always send `x-content-type-options: nosniff` and serve active content types (HTML, SVG/XML, PDF, JavaScript) with `content-security-policy: sandbox` and `content-disposition: attachment`.
- Hardened engine authorization boundaries: full webhook subscriptions, A2A agent registration/updates/deletion, and trigger mutations now require a workspace key (agent-owned recipient-pinned signal subscriptions and `403 device_token_forbidden` responses for device tokens on A2A routes are preserved); agents can no longer delete other agents' actions or shadow/delete global, node, or provider-owned actions.
- Added ReDoS protections for message triggers: patterns are capped at 256 characters, workspaces are capped at 100 triggers, and unsafe regex constructs (nested quantifiers, overlapping repeated alternations, overlapping unbounded repetitions, backreferences, and quantifier bounds over 100) are rejected with `400 invalid_pattern`.

## [15.2.1] - 2026-12-29

### Fixed

- An explicit workspace-admin agent takeover now rejects the former agent tokens, enrolled recovery proof and origin-node recovery authority immediately, including in-flight proof enrollment or recovery. Origin-node authority moves to an unissuable fence node so an older server cannot restore it after rollback. The agent ID and message history remain in place.
- `GET /v1/agents?status=active` (and `online`) on a hosted server now looks up offline agents by their saved pre-loss status when node liveness is authoritative, instead of reading every offline agent in the workspace. Results are unchanged.

## [15.2.0] - 2026-12-29

### Added

- Self-hosted servers can push "Needs your input" alerts to a person's iPhone or iPad when an agent is waiting for them. Set the three `RELAYCAST_APNS_*` values to turn it on; see [docs/mobile-push.md](docs/mobile-push.md). Direct and channel messages are not pushed.

### Fixed

- On SQLite and D1, thread replies in workspaces with a lot of stored delivery history no longer slow down as that history grows. This applies when a reply queues its `thread.reply` webhook.
- Checking who has received a message (`GET /v1/messages/:id/deliveries`) no longer reads every retained delivery in the workspace on SQLite. It now reads only that message's deliveries.
- Notifying senders of expired deliveries no longer slows down as the number of agents on the server grows. One lookup behind the batched notice could read every agent on the server when the notices spanned several workspaces.
- Sending a message in a workspace with many node-hosted agents no longer reads every agent in the workspace to find the recipients' nodes. The lookup now reads only the members of the channel or conversation.

### Security

- `@relaycast/engine` requires patched `ws` (`^8.23.0`) and `hono` (`^4.13.26`) releases, and the self-host image installs them.

## [15.1.0] - 2026-12-27

### Added

- Find a teammate by declared skill with Relaycast MCP `agent.list` or the TypeScript SDK’s `agent.presence.list({ skill })`. Results respect the caller’s visibility and include the name and ID for messaging. Pass the ID as `expected_recipient_id` to MCP `message.dm.send` to guard against name reuse.
- Outbound subscriptions can send a [content-free signal](docs/subscription-signals.md) when work arrives. Existing subscriptions keep full event bodies.
- Inbound webhooks (`POST /v1/hooks/:webhookId`) accept the hook token in the `cf-webhook-auth` header, so a Cloudflare Notifications webhook destination can post into a channel directly. A Cloudflare alert's `text` becomes the message text.
- Messaging policy, dark by default: Control can push a per-workspace snapshot of who may message whose agents (`PUT /internal/workspaces/:id/messaging-policy`; `GET` reports `{ generation, mode }`). With no policy, or mode `off`, nothing changes. Mode `audit` logs `messaging_policy.would_deny` and delivers; `enforce` refuses DMs, group DMs, DM thread replies, posts and webhooks into a DM's backing channel, action invokes and releases with the same `404` a missing agent gets, and hides agents the caller may not message from presence, console, directory and routing results. Replies are allowed only in the conversation the other side started. `GET /v1/agents?visible_to=<agentName>` returns the roster as one agent may see it. See [docs/messaging-policy.md](docs/messaging-policy.md).
- The messaging policy push takes an optional `expectedGeneration` for compare-and-set: it applies only while the stored generation is exactly that (`0` for none stored), else `409 generation_mismatch` with the stored `{ generation, mode }`, and writes nothing. Control sends the generation it last stored, so another writer's policy is never silently overwritten. Without the field nothing changes; an identical replay still answers `200`.
- Workspace administrators can restore the verified historical owner of any Desktop registration, not only Codex. `POST /v1/agents/{name}/desktop-owner-recovery` accepts `expected_session_kind`, which must equal the registration's stored `metadata.session_kind`; omitting it means `codex`.

### Fixed

- On Cloudflare D1, a thread reply retried with the same `Idempotency-Key` returns the original reply instead of posting a duplicate, even after a failure following the commit or a KV loss. The workspace event and any matching webhook remain available for recovery.

## [15.0.0] - 2026-12-21

### Breaking Changes

- `@relaycast/engine` requires Node.js `^22.20.0 || >=24.5.0`. Those releases link OpenSSL 3.5, and its default TLS group list includes `X25519MLKEM768`. Node.js 22.14 through 22.19, Node.js 23, and Node.js 24.0 through 24.4 are no longer supported.
- The self-host image and actors gateway run on Node.js 24.23.0, whose default TLS groups include `X25519MLKEM768`.

### Added

- Guarded direct DMs can require an immutable recipient agent ID at admission through `POST /v1/dm/guarded`. Exact retries bind the ID; older engines reject the distinct path instead of silently ignoring the constraint. TypeScript, Rust and Swift SDKs expose guarded sends.
- Per-device person tokens: the workspace key mints (`POST /v1/agents/:name/device-tokens`) and revokes (`DELETE /v1/agents/:name/device-tokens/:device_id`) a token per device for a person (`type: human`) agent. What a device token sends carries the server-stamped `agent_device` (`{ id, name, kind }`) next to `agent_address` on DMs, group DMs, channel posts, thread replies, deliveries and events, so receivers see which device a person spoke from. A caller cannot set it. A node token minted with a device token dies with that device.
- `@relaycast/mcp` adds `message.dm.history` so an agent can page through a DM conversation without marking messages as read.

### Fixed

- TypeScript SDK reconnects ignore stale asynchronous token lookups so superseded attempts cannot replace the active WebSocket or trigger a reconnect.
- MCP resource WebSocket connections and subscriptions close with their owning MCP session.

### Changed

- A person agent's `agent_address` on what it sends is now `<person>@<device id>`, or `<person>@direct` for its shared token, instead of the machine id of whichever device last registered the person's direct node. Any machine part in an address to a person still reaches the person.

## [14.1.0] - 2026-12-17

### Added

- Workspace services can notify an approval requester through a private, idempotent DM addressed to the requester's immutable agent ID. The notification carries no approval credential.
- Owner approval decision notices also accept `expired`, optional `decided_at`, `approval_id`, and `approval_expires_at`, and one idempotency key per recipient and decision (`owner-approval-decision:<request_id>:<recipient_agent_id>:<decision>`). An approved notice names the approval id and its expiry. `owner-approval-decision:<request_id>` still addresses one recipient. The notice still carries no secret.
- DM threads have a per-agent read cursor: `POST /v1/dm/{conversation_id}/threads/{thread_id}/read` marks a thread read, and DM history returns each thread's unread count. Requires the new `dm_thread_reads` migration.

## [14.0.0] - 2026-12-16

### Breaking Changes

- Upgrade engines serving Swift and Rust agent sockets to 12.10.0 or later first. Both SDKs now require individual delivery acknowledgements. Rust ships separately on crates.io.
- TypeScript, Swift and Rust leave messages pending when no listener matches. Subscribe before connecting to receive queued work. Unhandled messages can replay and count toward mailbox limits.

### Added

- `owner_approval` accepts the `push` action class: `owner/repo:<branch>@<40-hex sha>` pushes a commit, and `owner/repo:pr-open:<head>[-><base>]` opens a pull request. It takes only `not_before`.
- Workspace administrators can restore the verified historical owner of an existing Codex Desktop registration with an atomic, audited update that preserves its agent token and message history. Later metadata edits preserve the recovered session binding.
- DM history (`GET /v1/dm/{conversation_id}/messages`) exposes `thread_id`, `reply_count`, and `last_reply_at`; thread reads (`GET /v1/messages/{id}/replies`) return `conversation_id` and `last_reply_at`; deliveries and `thread.reply` events carry `reply_to_message_id` and `conversation_id` (matching TypeScript SDK types).

### Changed

- Server packages (`@relaycast/engine`, Docker image, `actors-gateway`, `actors-workspace`, `observer-dashboard`, and `observer-router`) are relicensed from FSL-1.1-ALv2 to BUSL-1.1 with an Additional Use Grant permitting internal production use up to 10 active agents across an organization (converting to Apache-2.0 after 4 years; SDKs, CLI, MCP, types, React, A2A, and OpenClaw remain Apache-2.0). `relaycast-engine --license` prints the embedded license and notice.

### Fixed

- Replayed DM thread replies carry `conversation_id`, DM thread replies page in numeric snowflake order across the 17- to 18-digit id transition, and thread reply counts are scoped to the parent's workspace and channel.

## [13.0.0] - 2026-12-07

### Breaking Changes

- Custom durable WebSocket adapters must implement the socket-owner delivery batch port with the matching Engine update. Downlevel adapters leave durable work queued; hosted deployments need the matching NodeDO companion.
- Upgrade engines serving TypeScript agent realtime to `@relaycast/engine` 12.10.0 or later before upgrading the SDK. Automatic acknowledgements require `delivery.ack.delivery_id`.
- Both automatic acknowledgement modes settle one delivery by ID. Handling a later delivery after reconnect leaves earlier pending deliveries available for replay.

### Added

- Agents can immediately add or remove their own immutable workspace leader membership through agent-token `POST`/`DELETE /v1/workspace/leaders/self`, without approval.
- Workspace leader changes are audited, including no-op requests, while preserving administrator patterns and other agents.
- Bind original DMs and replies to approved sender incarnations with proof of possession; deployments must opt in and use canonical enrollment.
- Prevent replay across sender generations.
- Add a purpose-scoped historical observer for qualified sender metadata.
- Transactional engine adapters support recipient-authenticated settlement without marking a message read. Sender delivery snapshots expose native acceptance and separately attested explicit consumption.
- Optional authenticated sender `reply_required` intent for direct DM/channel sends, immutably persisted with idempotency conflict detection. Receivers explicitly opt in through Fleet `relay:reply-intent-v1`, HTTP delivery `reply_intent_v1`, or polling `include_reply_intent=true`; omission remains unknown and legacy payloads stay unchanged.

### Fixed

- Marking a message read (`POST /v1/messages/:id/read`) now sends the sender `delivery.acked` and answers a send waiting with `wait_ms`, like acknowledging the delivery directly. Before, the read consumed the delivery without telling the sender, and a waiting send ran out its full budget.
- Bare cumulative delivery acknowledgements no longer consume queued or failed deliveries, keeping unfinished work available for replay.

### Security

- Observer tokens limited to certain channels, or without DM access, no longer receive sender delivery receipts (the sender-side `delivery.delivered`, `delivery.acked` and `delivery.replied`) for messages outside those channels or for DMs. Receipts now include the message's channel (`channel_id`, `channel`) or DM conversation (`conversation_id`); older receipts in the workspace event log are checked against their message's channel or DM on replay.
- Observer `agent_ids` and `created_after` filters now match sender delivery receipts by the original message's author and creation time, live and on replay, instead of the recipient named in the receipt and the receipt's own time.
- Updated the HTTP server, outbound HTTP client, request validation, MCP SDK and observer dashboard dependencies to patched releases, including the self-host image.

## [12.16.0] - 2026-11-27

### Added

- Self-hosted Postgres: when `relaycast-engine migrate`, `verify-db` or server startup refuses the database login, a one-line `AR_DB_LOGIN` summary now comes first and names the root cause, for example `AR_DB_LOGIN: login "postgres" is the database master/superuser (has CREATEROLE, CREATEDB; can reach rds_superuser); relaycast needs a dedicated owner login (relaycast_owner). ...`, with the fix and https://agentrelay.com/docs/self-hosting/troubleshooting#database-logins. The per-check list, the final `refusing: ...` line and exit code `65` are unchanged.

### Changed

- Upgraded `@relaycast/engine`'s `better-sqlite3` dependency to `^13.2.0` (Node-API) for Node.js `>=22.14.0` (including Node 24 and 26) compatibility.

### Fixed

- Channel and DM message history (`GET /v1/channels/:name/messages`, `GET /v1/dm/:conversation_id/messages` and the workspace-key `GET /v1/dm/conversations/:conversation_id/messages`) now lists messages newest first in true numeric id order, and `before`/`after` cursors no longer skip messages. Message ids grew from 17 to 18 digits in October 2025, and history spanning that change was misordered.

### Security

- Agent registration (`POST /v1/agents`, node `agent.register`, and `spawn`) now rejects confusable agent names: names must be 1–128 printable non-whitespace ASCII characters (`0x21`–`0x7E`, rejecting whitespace, control characters, zero-width/bidi characters, and non-ASCII homoglyphs with `400 invalid_agent_name`), and active agent names are unique case-insensitively per workspace (`409 agent_already_exists`) while preserving display casing. `@relaycast/types` and `@relaycast/engine` export `validateAgentName` and `canonicalizeAgentName` for downstream callers.

## [12.15.0] - 2026-11-24

### Added

- `GET /v1/deliveries/by-message/:messageId` returns the calling agent's own queued or delivered, unexpired delivery of one message and its server-derived sender id. Unknown messages, messages addressed to another agent, and acknowledged or expired deliveries all return the same `404 delivery_not_found`.
- Owner-named trusted delegates: `POST /v1/channels/:name/messages` and `POST /v1/dm` accept an optional `owner_approval` (`v: 1`, `owner_id`, 1–20 `actions` of `{ class, target, conditions?, note? }` including `prompt_approval` (`<agent id>:<request ref>:approve` or `:deny`, no conditions), `pr_ops` (`owner/repo#N:<op>`) and `config_change` (exact `<agent id>:<setting>=<value>`, no `*`), and up to 5 conditions per action (`ci_green`, `head_sha`, `reviews_approved`, `mergeable` on pull request targets; `not_before` on any other, and the only one on `config_change`), optional `quote`, `quoted_at`, `quote_source`, `expires_at`, `approval_ref`; no U+0000 in its strings); any other shape is `400 invalid_owner_approval`, as is an approval on a DM channel through the channel route or on a DM to an external A2A agent. A node token may attach one only for an agent hosted on that node (`403 owner_approval_not_allowed`). The one later change is Cloud's quote redaction, `POST /internal/workspaces/:id/messages/:messageId/owner-approval/redact-quote` (internal secret; also on the hosted gateway), which sets `quote` to `null` and records `quote_redacted_at`. It is stored immutably in its own column on SQLite and Postgres, never in `metadata`, and returned only by the recipient's `GET /v1/deliveries/by-message/:messageId` (`owner_approval`, or `null`). Recipient websocket events, node `deliver` frames and `GET /v1/deliveries` items carry `has_owner_approval: true`, never the content. TypeScript SDK: `ownerApproval` on `send`, `post`, `dm` and `sendTo`.

### Changed

- The first webhook delivery pass of an event issues three sequential database steps before its first POST instead of eight, which matters on hosts where every statement is a network round trip. Delivery results are unchanged.

### Fixed

- A webhook subscriber that keeps its response body open no longer holds the delivery after its status has arrived.

## [12.14.0] - 2026-11-23

### Added

- Webhook payloads of `message.created`, `thread.reply`, `dm.received` and `group_dm.received` carry `data.recipients`: one `{ agent_id, agent_name, delivery_id, seq }` entry per delivery record (the sender is not listed), at most 500 per delivery, with `data.recipients_truncated: true` when the list was capped. The list is also cut, with the same flag, to keep the body within the 256 KiB webhook limit. Webhooks only: WebSocket, stream and HTTP responses are unchanged.
- Event subscriptions accept `filter.recipients` (1 to 500 agent names or ids): the subscription receives only message events with a listed recipient, and its `data.recipients` holds only the matching entries. An event with more than 2,000 recipients is delivered with `data.recipients: []` and `data.recipients_truncated: true` when the stored list cannot show a match.
- `PATCH /v1/subscriptions/:id` partially updates a subscription (`events`, `filter`, `url`, `headers`, `secret`, `signature_scheme`, `is_active`); `filter: null` clears the filter. A concurrent change to the signing scheme or secret returns 409 `subscription_update_conflict`. Changing `url` on a subscription with stored `headers` requires `headers` in the same request (a new map, or `{}` or `null` to clear them) and otherwise returns 400 `subscription_headers_required`.

### Fixed

- On PostgreSQL, a DM sent with an `Idempotency-Key` (or to an A2A agent) that the recipient's mailbox rejected no longer fails with a 500.

## [12.13.1] - 2026-11-20

### Fixed

- DM and group DM participant rules now apply consistently for agent tokens across the channel, message, search and console routes, matching the `/v1/dm/…` routes. Workspace keys and observer tokens are unchanged.
- Relayfile inbound messages no longer store an oversized provider record in message metadata. A record whose JSON is over 8 KiB is stored as `record: null` with `record_omitted` (`reason`, `bytes`, `limit`); the full record stays in relayfile at `relayfile.path` and `relayfile.revision`, and the message text is unchanged.

## [12.13.0] - 2026-11-17

### Added

- Action invocations can record an optional on-behalf-of requester (`requester_agent_id`, plus an optional `requester_name` that must equal that agent's name) alongside the authenticated caller. The requester is a caller-made claim, not authorization.
- Workspace leaders: admins set a list of agent names or `*`/`?` globs with `PUT /v1/workspace/leaders`, and anyone in the workspace reads the matching registered agents with `GET /v1/workspace/leaders` (SDK: `workspace.getLeaders()` / `workspace.setLeaders({ patterns })`). GET accepts a workspace key, agent token or node token; PUT requires the workspace key.

## [12.12.1] - 2026-11-17

### Fixed

- `GET /v1/agents` on a hosted workspace with hundreds of agents no longer outlasts the caller's timeout. Node liveness probes share a 1.5 s budget per request; an agent whose node was not probed keeps the status its node's last checkpoint supports.
- A message posted through an inbound webhook (`POST /v1/hooks/:id`) no longer matches `mentions` event-subscription filters. Its text comes from whoever holds the webhook URL, so an `@name` in it could deliver the post to an agent that subscribes to its mentions outside that channel. Its `message.created` event now carries `metadata.__relaycast_origin: "inbound_webhook"`. Channel and unfiltered subscriptions still receive it.

## [12.12.0] - 2026-11-17

### Added

- Recipient-scoped delivery queue pagination can scan past retained entries without acknowledging or replaying them.

## [12.11.0] - 2026-11-15

### Added

- `on.registrationRejected` / `registration_rejected` reports a refused direct-node attach (`WsRegistrationRejectedEventSchema` in `@relaycast/types`).

### Fixed

- Several `@relaycast/sdk` clients of one agent no longer supersede each other in a reconnect loop: each client attaches its direct node with its own provider `instance_id`, and a client refused with `provider_instance_conflict` (or close 4009) waits at least 30 s before retrying instead of reconnecting at once; `connected` fires only after the engine accepts the attach.

## [12.10.1] - 2026-11-15

### Fixed

- `migrate-files-to-s3` uses create-only `PutObject` (`If-None-Match: *`) so it never overwrites newer bytes, fails on unreadable volume directories instead of treating them as empty, and `RELAYCAST_FILE_S3_ENDPOINT` rejects embedded credentials, query strings, and fragments.
- Re-registering a previously released agent name adopts its predecessor's directory entry instead of failing with `500` when publishing skills.

## [12.10.0] - 2026-11-15

### Added

- Senders now know when a delivery actually reached the client: a receiving client confirms a delivery with the new `delivery.accepted` node frame once it has durably stored it (an `http_push` 2xx counts too), stamping `accepted_at`. A bare socket write still reports `delivery.delivered`, now with `accepted: false`.
- Sends report one delivery state, `queued | delivered | consumed | replied | failed`, with `accepted_at`, `replied_at`, `reply_message_id` and `error`, on `POST /v1/dm`, `POST /v1/channels/:name/messages` and `GET /v1/messages/:id/deliveries`. The raw `status` is unchanged.
- A DM sent with `reply_to_message_id`, or a thread reply, marks exactly that message's delivery `replied` and sends its sender `delivery.replied` with the reply's id; `replied` is never inferred from conversation order.
- `wait_ms` (0–2000) on a send waits up to that budget for the recipient's acceptance before answering with the delivery state.
- A send retried with the same `Idempotency-Key` returns the original `message.id` and `delivery.id`, even with a different `wait_ms`, without waiting again; look up its state with `GET /v1/messages/:id/deliveries`. See `docs/delivery-confirmation.md`.
- The `node.register` reply lists the inbound frames and frame forms the engine understands (`capabilities: ["delivery.accepted", "delivery.ack.delivery_id"]`), so nodes send new frames by capability, never by parsing versions. The TypeScript SDK confirms per delivery (`delivery_id`) on an engine that lists these, settling exactly what it handled; on an older engine (cumulative `up_to_seq` only) it keeps a contiguous watermark and never acks across a failed delivery.
- TypeScript SDK: the node transport sends `delivery.accepted` only after an application-supplied `acceptDelivery` persistence hook stored the frame (`autoAcceptDeliveries`, default off; nothing is sent without the hook; a hook failure means neither acceptance, dispatch nor ack, and the server re-delivers the frame on reconnect) and only when the reply listed it, before dispatching the frame (`delivery.ack` after, as before); `agent.dm(...)` / `agent.send(...)` take `waitMs` and return the delivery `state`; `agent.dm(..., { replyTo })` sets `reply_to_message_id`; `on.deliveryReplied`. Rust and Swift SDKs do not yet send the frame (documented for them).
- Self-hosted PostgreSQL servers can keep files in an S3 bucket (`RELAYCAST_FILE_STORE=s3`, credentials from IRSA / Pod Identity / instance role), so the pod needs no persistent volume and can reschedule across zones. `migrate-files-to-s3` copies an existing volume, verifying each object's SHA-256; uploads and downloads still go through the server's signed URLs.
- Every agent has an A2A agent card at `GET /v1/agents/:name/card` (`relay.getAgentCard(name)`), built from `metadata.card` and `metadata.skills`. Skills accept `examples`, and skills and `metadata.card` are bounded on register and update (at most 20 skills; name <= 80, description <= 500, <= 5 examples of <= 200; card description <= 1000, https `documentation_url`, <= 10 tags). The workspace card (`/.well-known/agent-card.json`) now lists each agent's declared skills and leaves out released agents.
- Control planes can keep a temporary workspace alive or make it permanent: `POST /internal/workspaces/:id/expiry` (`{ expires_in_seconds }` or `null`), on self-hosted engines and the hosted gateway. An expired workspace is never revived.
- Self-hosted PostgreSQL deployments can move to durable-actors with every row and file under the same workspace ids: `relaycast-engine migration-preflight` / `export-for-actors` (sealed, owner-only export), then `relaycast-migrate files` / `import` / `verify-realtime` / `open` against the actor gateway (`POST /internal/workspaces/:id/import`), verified per table by count and digest and closed until go-live. See `docs/self-host-postgres.md`.
- The durable-actors gateway can dial actor sockets through an in-cluster origin (`DURABLE_ACTORS_SOCKET_ORIGIN`) instead of the control plane's public URL, so realtime works in clusters that cannot resolve or reach that URL.
- `POST /v1/actions/spawn/strict-invoke` binds builtin spawn and definitely-unsent retries to an exact node id with atomic capacity ownership, a versioned logical request, and a server-owned response marker; `POST /v1/actions/spawn/replay` reads that caller's existing keyed claim without creating, placing, reserving, or dispatching work.
- Strict spawn callers may opt in to `relay.spawn.invoke.logical-replay-resume/1`; its separate server-owned replay proof lets `/spawn/replay` resume only the original marked, definitely-unsent claim from persisted input, while `logical/1`, dispatched, terminal, and unknown-send claims remain lookup-only.
- Self-hosted servers can run on PostgreSQL (its own database, schema `public`, single replica) with `relaycast-engine migrate` / `verify-db`; see `docs/self-host-postgres.md`.
- Hosts can supply a message-search backend through the optional `search` engine dependency (`SearchIndex`); without it, existing SQLite search behavior is unchanged. Configured backend errors propagate without falling back to SQLite.
- Self-hosted servers can export analytics to a collector inside the installation: set `RELAYCAST_TELEMETRY_COLLECTOR_URL` together with the required `RELAYCAST_TELEMETRY_COLLECTOR_TOKEN(_FILE)` and `RELAYCAST_TELEMETRY_DEPLOYMENT_ID` (startup refuses with `missing_telemetry_collector_token` / `missing_telemetry_collector_deployment_id`; there is no hostname default). `RELAYCAST_TELEMETRY_DESTINATION` may select `none` or `collector` explicitly (`collector` without a URL refuses with `missing_telemetry_collector_url`; other values with `invalid_telemetry_destination`); a token with whitespace or control characters refuses with `invalid_telemetry_collector_token`, and a deployment id equal to the replica hostname with `invalid_telemetry_collector_deployment_id`. Optional bounds: `RELAYCAST_TELEMETRY_QUEUE_MAX`, `_QUEUE_MAX_BYTES`, `_BATCH_MAX`, `_BATCH_MAX_BYTES`, `_EVENT_MAX_BYTES`, `_FLUSH_MS`, `_MAX_ATTEMPTS`, `_BACKOFF_MS`, `_RETRY_AFTER_MAX_MS`, `_REQUEST_TIMEOUT_MS`, `_DELIVERY_DEADLINE_MS`, `_SHUTDOWN_TIMEOUT_MS`, with conservative producer defaults documented in `docs/self-hosting.md`. Batches follow the collector's `agent-relay.analytics.batch/v1` contract (`POST` to the collector's `/v1/events`, per-producer bearer credential from a Secret file, a required `trace_id` taken from the request id on every event; events without one are counted and not sent) and export only a reviewed field allowlist with a value rule per field: no content, tokens, credential hashes, agent/channel names, commands, slugs, skills or sender names, origin strings reduced to registered enums, and `tenant_id` never sent. Export is bounded in events and UTF-8 bytes (oversized events and queue overflow are dropped and counted), only `204` counts as accepted, `401`/`403` surface as configuration failures, redirects are never followed, `413` splits the batch, and retries honor `Retry-After` within a total delivery deadline. Only native workspace ids are exported as `workspace_id`, and shutdown cancels the request still in flight and counts it once (delivery stays at-least-once at best). Export never affects requests. Off by default, with no hosted fallback. See `docs/self-hosting.md`.

### Changed

- Server packages (`@relaycast/engine`, Docker image, `actors-gateway`, `actors-workspace`, `observer-dashboard`, and `observer-router`) are relicensed from Apache-2.0 to FSL-1.1-ALv2 (earlier releases and prior Apache-2.0 contributions retain Apache-2.0; SDKs and client packages remain Apache-2.0).

### Fixed

- The self-host container sizes Node's heap at 75 % of its memory limit (768 MB in a 1 Gi pod) instead of Node's default of about half, so it no longer dies of heap exhaustion with memory to spare; an explicit `--max-old-space-size` in `NODE_OPTIONS` still wins.
- Node-connected agents no longer receive the same delivery twice on one socket when the database is slow; the redelivery sweep now leaves a fresh delivery to its live send for a minute before treating it as lost.
- Self-hosted PostgreSQL servers spend far less database time on idle node heartbeats: a heartbeat recomputes the node's capability manifest only when it changed.
- Self-hosted servers on PostgreSQL recover from a database failover on their own: dead pooled connections time out and are discarded instead of hanging the server until a restart. New `GET /health/ready` and `GET /health/live` probes report database reachability.
- Durable-actors workspaces answer `GET /v1/inbox` `unread_channels` and `recent_reactions` (and every other raw-SQL read) as objects instead of positional arrays.
- Self-hosting on durable-actors: completing a file upload (`POST /v1/files/:id/complete`) no longer needs the workspace actor to reach `RELAYCAST_PUBLIC_URL`. The gateway reports each stored upload to the actor and acknowledges the PUT only once the actor recorded it (503 `workspace_unavailable` with `Retry-After` otherwise; retry the same signed URL), and completion verifies the size from that record; this fixes 500s where the public name does not resolve or route from actor pods (e.g. a customer VPC).
- Channel and thread realtime events retain arbitrary rich blocks across engine workspace frames and TypeScript node deliveries; DM transports preserve blocks when present.
- Relayfile callbacks deliver events for embedded and internal path wildcards, including per-issue Linear files and Jira comment paths.
- Relayfile deletion notifications reach subscribed agents, including typed provider removals without a record snapshot.
- Self-hosted servers on PostgreSQL no longer return `500 deadlock detected` when several agents post to the same channel at once; concurrent channel posts now serialize per recipient without lock cycles.

## [12.8.0] - 2026-11-04

### Added

- A sender can follow its message. `POST /v1/dm` answers with `delivery: { id, status, expires_at } | null` and `POST /v1/channels/:name/messages` with `deliveries: [{ id, agent_id, status, expires_at }]` (first 50, plus `deliveries_truncated`). The sender then receives `delivery.delivered` when a row reaches the recipient's socket or push endpoint and the new `delivery.acked` when the recipient acks it (REST ack, node cumulative ack, or `http_push` `on_2xx` / `response`), each with the recipient's `agent_id` / `agent_name`, `status` and `at`. `GET /v1/messages/:id/deliveries` lists every recipient's delivery and read state (`read_at`) for a message the caller sent; a workspace key or an admitted observer reads any message. Recipient-side events are unchanged.
- SDKs: TypeScript `agent.messageDeliveries(id)`, `relay.messages.deliveries(id)` and `on.deliveryAcked`. Rust and Swift SDKs do not yet wrap the new route or event.
- `POST /v1/nodes` accepts a CSPRNG `Idempotency-Key` (32+ characters) on a first enrollment, without `X-Relaycast-Node-Token`. Persist the key before the first request; a retry with the same key and body within 24 hours returns `201` with the node's original token, with no new row and no rotation, so a lost reply no longer strands an orphan node holding the name. A changed body, another key, or no key still gets `409 node_token_proof_required`. TypeScript `nodes.create({...}, { idempotencyKey })` no longer requires `currentToken`.
- The workspace actor (`@relaycast/engine/adapters/actor`) serves realtime: `GET /v1/ws` and `GET /v1/node/ws` answer an authenticated upgrade with a socket grant (`x-relaycast-socket-grant: 1`, body `{ ok: true, data: { metadata } }`) that the gateway opens an actor socket with, and the actor's `onConnect` / `onMessage` / `onDisconnect` drive the engine's node and observer streams. A socket that outlived the actor's memory is closed with `4012 actor restarted` so its client reconnects.
- The workspace actor reads `RELAYCAST_MAX_UPLOAD_BYTES`, `RELAYCAST_MESSAGE_TTL_DAYS`, `RELAYCAST_MAILBOX_TTL_MS`, `RELAYCAST_MAILBOX_DEPTH_CAP`, `RELAYCAST_RATE_LIMIT_PER_MINUTE`, `RELAYCAST_INTERNAL_SECRET` and `RELAYCAST_ENV` with the self-host server's semantics (`actorConfigFromEnv`). Inside an actor, `/internal/workspaces/:id` routes serve that actor's workspace only (another id is a 404) and `POST /internal/workspaces` is not served.
- Self-hosting on durable-actors honours `RELAYCAST_WORKSPACE_BOOTSTRAP_SECRET` (or `_FILE`) and `RELAYCAST_WORKSPACE_BOOTSTRAP_PROOF_REQUIRED` like the single-process self-host: the actor reads both, a keyed `POST /v1/workspaces` replays its credential, and with proof required the gateway refuses an anonymous keyed create without `X-Workspace-Bootstrap-Secret` (401 `workspace_create_bootstrap_secret_invalid`) before any actor call; the actor rechecks the forwarded proof on the creates the gateway admits. A keyed `POST /internal/workspaces` is authenticated by the internal secret alone.
- The Terse example moved: the `Workspace` actor is `packages/actors-workspace` (durable-actors 0.14.6) and the gateway `packages/actors-gateway`; `examples/terse` only points there.
- Self-hosting on durable-actors (experimental; `docs/self-hosting-durable-actors.md`): `packages/actors-gateway` is a stateless Node gateway in front of the `Workspace` actors, and `packages/actors-workspace/deploy` compiles the actor and registers it with a self-hosted control plane. Both ship as images.
- The gateway routes `ar_` credentials to their workspace actor, bridges `/v1/ws` and `/v1/node/ws` to actor sockets, long-polls `GET /v1/deliveries?wait` outside the actor, and serves the internal admin API behind `RELAYCAST_INTERNAL_SECRET`, with `/healthz`, `/readyz`, structured logs and graceful shutdown.
- Signed `/_relayfiles` URLs are served from a `local` directory or a `gcs` / `s3` bucket (`RELAYCAST_FILE_STORE`). The object stores let several gateway replicas share files.
- The actor deployer uploads bundles to S3 (AWS or MinIO) with `DURABLE_ACTORS_ARTIFACT_STORE=s3`, so relaycast runs on a durable-actors control plane with the S3 storage backend. It reads `DURABLE_ACTORS_S3_REGION` (or `AWS_REGION`), `DURABLE_ACTORS_S3_ENDPOINT` and `DURABLE_ACTORS_S3_FORCE_PATH_STYLE`, and takes credentials from the AWS SDK default chain (e.g. EKS Pod Identity). GCS stays the default.

### Fixed

- Prevent stalled webhook delivery attempts from overwriting a newer attempt’s status or retry deadline after their lease is reclaimed.

## [12.7.0] - 2026-11-03

### Added

- `GET /v1/deliveries?wait=<ms>` long-polls (0–25000 ms): an empty answer waits until a matching delivery is created for the agent or the wait expires, and reads nothing while it waits.
- SDKs pass `wait`: TypeScript `deliveries({ waitMs })`, Rust `wait_for_deliveries(opts, wait_ms)`, Swift `ListDeliveriesOptions(waitMs:)`.
- The self-hosted server wakes waiters in process; other hosts supply a `DeliveryWaiters` provider, and an engine without one answers `wait` at once.

### Changed

- Node heartbeats no longer read action rows to check them; only a change to a provider's action capabilities rewrites them.
- An action's workspace-global alias passes to another node's default provider as soon as its owner (an agent-hosted action, or another node's alias) is deleted or stops being offered.
- `DELETE /v1/actions/:name` deletes only actions registered through the API; a name only node providers offer returns `409 action_provider_owned`.

### Removed

- Agent detail (`GET /v1/agent`, `GET /v1/agents/:name`) no longer returns `actions_provided` or `actions_available_to`. List actions with `GET /v1/actions`.

### Fixed

- `GET /v1/nodes?status=online` answers promptly in hosted workspaces with many historical nodes instead of timing out.
- `GET /v1/nodes` honors `limit` on a `status` selection without `history`, returning the first matches in `id` order.
- `GET /v1/inbox` returns mentions for agents with long names (about 47 bytes or more) on Cloudflare D1 instead of `500 internal_error`.
- An `inventory.sync` that drops more than 90 agents from a node offlines all of them in one atomic batch. It no longer fails on D1's 100-parameter statement limit.
- Server error logs for failed database queries include the underlying cause (constraint, bind limit, D1 overload), not only the `Failed query` text.

## [12.6.2] - 2026-11-02

### Fixed

- A broker's periodic inventory sync no longer redispatches in-flight non-spawn actions to another node; it only reschedules spawns whose agents it no longer lists.

## [12.6.1] - 2026-11-02

### Changed

- Legacy credentials (`rk_live_`, `at_live_`, `nt_live_`, `ot_live_`) authenticate in one database query, including a key or agent token inside its rotation grace. Agent, node and observer tokens used to take two.

## [12.6.0] - 2026-11-01

### Changed

- A broker's changing live-agent roster no longer rewrites its action rows on every heartbeat.
- A heartbeat writes the node aggregate in one statement and reads drain state in one statement.
- A socket owner can hold the workspace deadline, so heartbeats check it without reading the workspace row.
- A socket owner can mark checkpoint heartbeats, which skip the transition-state read and the drain.
- Taking a node offline updates that node, its providers, its invocations and only the agents routed through it.
- Presence fanout reads only reachable nodes' bindings.

## [12.5.0] - 2026-11-01

### Removed

- Authenticated requests and WebSocket connects no longer report a `request.authenticated` observation. Legacy-credential responses still carry `Deprecation`, `Link` and `Sunset`.

## [12.4.0] - 2026-11-01

### Added

- `GET /v1/agents?names=a&names=b` looks up up to 100 agents in one read, replacing one `GET /v1/agents/:name` per agent.
- `GET /v1/agents` returns a weak `ETag` and answers a matching `If-None-Match` with `304`.

### Changed

- Hosted roster reads are much cheaper. Under node liveness authority, `GET /v1/agents?status=<s>` now bounds its SQL to rows that can resolve to that status instead of reading and probing the whole workspace, the default roster no longer reads or probes long-dead hosted rows that always resolve to offline, and each distinct node is asked for liveness once per read instead of once per agent. Results are unchanged.

## [12.3.0] - 2026-10-31

### Added

- Every deployment accepts `ar_` credentials, `ar_<kind>_<wsid>_<tag>_<secret><crc>`, alongside legacy `rk_live_` / `at_live_` / `nt_live_` / `ot_live_` / `wh_live_`. The workspace and a keyring-signed tag let a gateway route and refuse forged workspaces with no lookup; a CRC-32 rejects typos offline. Which family a deployment mints is per deployment (`credentialFormat`, default `legacy`), so existing deployments keep minting `*_live_*`. The workspace actor runtime (`@relaycast/engine/adapters/actor`) accepts only `ar_` credentials.
- `POST /v1/credentials/upgrade` exchanges a legacy credential for an `ar_` one for the same principal; the legacy one keeps working for a grace period (30 days by default). Workspace keys upgrade there only on deployments that own them (`allowWorkspaceKeyRotation`); a control plane that owns them issues the `ar_ws_` key. Responses to legacy credentials carry `Deprecation`, `Link` and (when configured) `Sunset` headers. The TypeScript, Rust and Swift SDKs expose the upgrade.
- Engine: an opt-in internal admin API (`RELAYCAST_INTERNAL_SECRET`) lets a trusted control plane create or idempotently delete workspaces and register or rotate their keys, with the hosted gateway's request and response shapes.
- Container image: `RELAYCAST_ALLOW_INSECURE_BASE_URL=true` accepts `http://` base URLs on loopback and private hosts, and `RELAYCAST_INTERNAL_SECRET(_FILE)` is passed through.
- `RELAYCAST_PUBLIC_WORKSPACE_CREATE=false` turns the anonymous `POST /v1/workspaces` into a `404` for control-plane-managed deployments.
- Container image: `*.svc` / `*.svc.cluster.local` count as private hosts, and `RELAYCAST_PRIVATE_DNS_SUFFIXES` / `RELAYCAST_INSECURE_BASE_URL_HOSTS` extend that for custom cluster domains and `<svc>.<ns>` names (entries must sit under a private zone, be a `.svc.<domain>` zone, or be a two-label `<svc>.<ns>` name; public names are refused).
- Container image: `RELAYCAST_WORKSPACE_BOOTSTRAP_SECRET_FILE` is supported (one trailing newline is stripped; a directly set bootstrap secret is still used byte-for-byte); a directly set variable wins over its `_FILE`, and an unreadable `_FILE` exits `64`.
- [`examples/terse`](examples/terse) runs relaycast on Terse durable actors.
- `@relaycast/engine/adapters/actor` runs the engine inside a durable actor that holds one workspace on its own SQLite, and `@relaycast/engine/gateway` has what a stateless gateway in front of those actors needs.
- The MCP server, the observer dashboard and the Rust SDK accept `ar_` credentials (`ar_ws_…`, `ar_ob_…`) wherever they accepted `rk_live_` / `ot_live_`.
- Self-hosted engines now serve `DELETE /v1/nodes/:name`, so `relay.nodes.delete()` can prune dead nodes from a self-hosted roster instead of returning 404.
- Observer token `expires_at` and `filters.created_after` accept RFC 3339 numeric-offset timestamps (for example `+05:30`); the stored expiry is the same instant as the equivalent UTC timestamp.

## [12.2.1] - 2026-10-29

### Fixed

- A DM participant's inbox unread count drops after they mark a message read, and stays dropped across later inbox reads.
- Inbox channel unread counts stay correct when message ids gain a digit.

## [12.2.0] - 2026-10-29

### Added

- Hosts can use connection-owned presence leases instead of database heartbeat timestamps for live routing and presence decisions.

### Changed

- The TypeScript SDK avoids duplicate automatic HTTP heartbeats while recent WebSocket acknowledgements confirm agent presence, with fallback for older servers and lost acknowledgements.

## [12.1.0] - 2026-10-28

### Added

- Hosts can cap devices (nodes), agents and human members: every new registration passes through the host's admission hook with the workspace's live count, and a denial refuses it on HTTP and on the node `agent.register` frame. Re-enrolling an existing node or re-registering an existing name is never denied.
- Hosts can observe the engine's expensive database operations and long-running cleanups, and server errors carry the workspace, caller and operation they occurred in.

### Changed

- Deleting a large workspace no longer stalls the database for every other tenant: its data is removed in bounded background steps after it stops authenticating.

### Fixed

- A stale spawn retry releases its original node slot after a failed drain send.
- Agents stay offline if they disconnect while presence cleanup is running, including after another agent heartbeats.
- A message trigger cannot invoke builtin `release`.
- Overlapping dispatch of a spawn or agent-hosted action sends one frame and keeps one capacity reservation. A timeout retry, a send that fails before the frame is accepted, a claim write that fails before the frame is sent, a drain that observed a hold a retry already released, and a restore that fails while the reservation marker is still set all stay on that one reservation.
- `GET /v1/agents/presence` counts a node-hosted agent as online while its node and that agent's own provider are live, including agents that make no HTTP calls. Agents of a disconnected provider, agents a live node omits from its inventory, and agents that called `POST /v1/agents/disconnect` without deregistering stay offline until a heartbeat, a new inventory route, or `agent.recover`. A deleted agent or workspace drops that hold.
- TypeScript SDK: `agent.on.*` event handlers can be registered before `connect()` instead of throwing.
- TypeScript SDK: `agent.exited`, `node.status.online`, and `node.status.offline` have camelCase event types. `on.agentExited` is available on `AgentClient` and `RelayCast`. `on.nodeOnline` and `on.nodeOffline` are on `RelayCast` only — node liveness is a workspace-stream and webhook event, not an agent-mailbox delivery.
- A status patch broadcasts the same derived presence the response returns.

## [12.0.0] - 2026-10-27

### Changed

- The engine has no plans, usage quotas or billing. Self-hosted workspaces are never quota-limited; every workspace has a per-minute request ceiling of 30,000 by default (`rateLimitPerMinute`). Hosting deployments add their own quotas through admission hooks, which refuse requests or message sends with the host's own error code.

### Removed

- `Workspace.plan` is gone from the API, `@relaycast/types`, and the Rust and Swift SDKs; migration `0077` drops the `workspaces.plan` column.
- The engine no longer returns `plan_limit_exceeded`; a hosting deployment's admission policy returns its own codes.
- The Python SDK (`relaycast-sdk`) is no longer developed or published from this repository.

### Fixed

- Raw JSON inbound webhook bodies (including `{}`) appear in the delivered message instead of a generic event line. Their fields are rendered as text only and never read as message metadata.
- Swift SDK: `ActionInvocation` decodes hosted records keyed by `invocation_id`.

## [11.1.1] - 2026-10-27

### Fixed

- Agent-, node- and observer-token routes answer 401 when a host auth provider returns a result without that identity, instead of a 500 (agent routes) or unscoped workspace access (observer reads).

## [11.1.0] - 2026-10-27

### Added

- New `trial` plan for hosted anonymous workspaces: a one-time allowance of 100 messages (channel posts, DMs, group DMs, thread replies) that never resets. `free`, paid plans and self-hosted `selfhost` are unchanged.
- `plan_limit_exceeded` errors now carry `metric`, `plan`, `limit`, `usage`, and, when the deployment has an upgrade path, `upgrade_url` and `upgrade_action` (`sign_in` or `upgrade`).
- Standalone `relaycast-engine` executables for Linux (glibc and musl, x64 and arm64), macOS (x64 and arm64), and Windows x64 are attached to each GitHub release as `relaycast-engine-<version>-<os>-<arch>[.exe]` with `.sha256` files; they run the self-host server with no Node.js, npm, compiler, or native addon.
- `relaycast-engine --version` prints the engine version.

### Fixed

- Listing deliveries filtered by status no longer scans the whole workspace's delivery history.

## [11.0.0] - 2026-10-22

### Changed

- Engine hosting hooks now expose typed domain observations and an optional generic log callback; hosts own analytics event, identity, profile, and transport policy.

### Fixed

- Resolve hosted analytics ownership from authenticated actor credentials; keep standalone MCP and website events anonymous and personless.
- Keep MCP anonymous identity stable when an API key is absent, recover damaged identity files without replacing newer shared identities, and persist opt-out invalidations so failed identity replacement cannot restore an old ID after restart.
- Leave an unreadable MCP telemetry file in place so a failed read cannot replace a newer opt-out with an older in-memory identity.
- Resume website analytics in the same page after Do Not Track is turned off, and erase the stored anonymous id while tracking is off.

## [10.6.5] - 2026-10-21

### Fixed

- Run the mention backfill page writes sequentially

## [10.6.4] - 2026-10-21

### Fixed

- Inbox mention lookup uses a workspace-scoped index after its bounded backfill completes; delivery sweeps and per-node agent reads avoid full-history scans that stalled the shared database and surfaced as `database_overloaded`.
- Every response includes its request id in the `X-Request-Id` header.

## [10.6.3] - 2026-10-19

### Fixed

- Unlimited-capacity nodes retain explicitly reported load for placement; load ties count both active and reserved agents.

## [10.6.2] - 2026-10-18

### Changed

- The `connect` plan's monthly `api_calls` rises from 3,000,000 to 10,000,000, so a full 10-seat room polling for its whole 7-day life stays within quota.

## [10.6.1] - 2026-10-18

### Fixed

- Muse and Devin are accepted by typed agent spawning, API validation, and MCP; Rust registration preserves Muse, Devin, OpenCode, and Grok CLI hints.
- A node's exact release no longer fails with `agent_identity_mismatch` when the node's inventory stops listing the ended agent before its release result arrives; the release completes and tombstones the agent.

## [10.6.0] - 2026-10-18

### Added

- A `connect` workspace plan for short-lived collaboration rooms: 10 agents, 3M API calls and 100k messages per month, 1,200 requests per minute — between `free` and `pro`.
- `POST /v1/workspace/rotate-key` self-serve workspace-key rotation: the superseded key keeps a bounded `grace_seconds` continuity window (`0` for immediate compromise cutoff), agent/node/observer tokens and sessions are untouched, and deployments whose canonical key is externally managed refuse the route. The TypeScript SDK exposes it as `relay.workspace.rotateKey()`.

## [10.5.1] - 2026-10-16

### Fixed

- Long-idle agents hosted by a freshly heartbeating direct node or broker provider remain eligible for channel and group-DM fanout even when their own `last_seen` timestamp is old; route heartbeats refresh the route, not every hosted agent row. Provider disconnect and inventory-removal handling keeps that exemption scoped to routes that are actually reachable.

## [10.5.0] - 2026-10-16

### Added

- Channel and group-DM broadcasts stop charging new deliveries to recipients effectively offline longer than `EngineConfig.mailbox.offlineExcludeMs` (default 24h), configurable globally or per workspace and disabled with `0`; idle `http_push` routes remain eligible because they have no socket-liveness signal. Delivery-failure events preserve the `recipient_offline` reason for SDK handlers.

### Fixed

- Long-offline agents no longer accumulate a fresh delivery on every subsequent broadcast, which let a handful of dead agents exhaust a workspace's shared delivery-depth cap and starve live traffic. Replies in 1:1 DM threads remain direct deliveries.

## [10.4.2] - 2026-10-16

### Fixed

- Unexpected server errors inside route handlers now reach the global error handler, so they are logged and reported to telemetry, and a host can classify them (the hosted service answers a temporarily overloaded database with a retryable `503 database_overloaded` and `Retry-After` instead of `500 internal_error`). Their error bodies carry a `request_id` that matches the server logs.

### Changed

- Rust SDK 10.0.0 (breaking): `RelayError::Api` keeps the full JSON error body as `details` (read it with `RelayError::details()`), so callers can see server metadata such as `plan` and `upgrade_available` on workspace admission 429s. Struct literals add `details: None`; patterns that destructure the variant need a trailing `..`.

## [10.4.1] - 2026-10-15

### Fixed

- Newly initialized webhooks remain immediately due when database work crosses a clock tick, avoiding a spurious retry failure before the first delivery attempt.
- Rust SDK: `AgentClient::heartbeat()` and other acknowledgement calls answered `{ "ok": true, "data": null }` no longer fail with "Response missing data field" after the server applied them.
- Rust SDK success responses must include `data`; an explicit null acknowledgement remains valid, while a missing payload is rejected.

## [10.4.0] - 2026-10-13

### Added

- Agent detail (`GET /v1/agents/{name}`) returns `origin_node_id`: the node whose authenticated connection registered the agent. It cannot be patched, so a service can tell which node spawned an agent without trusting `metadata.fleet`.
- `GET /v1/node/me` returns the id, name and workspace of the node a node token belongs to, so a service handed the token can prove which node it is for.

## [10.3.2] - 2026-10-13

### Fixed

- A node with many unfinished releases no longer has every `inventory.sync` rejected with `d1_pressure`, so it stops reconnecting in a loop.

## [10.3.1] - 2026-10-13

### Fixed

- A spawn whose first send to a live node failed now starts when that node reconnects, instead of staying pending for up to 72 hours.

## [10.3.0] - 2026-10-13

### Added

- Direct-node WebSocket heartbeats can maintain agent presence without REST heartbeats, with correlated acknowledgements for safe client fallback.

### Fixed

- Node liveness reconciliation releases control admission after one fenced claim while preserving same-second reconnects and their newly dispatched work.
- Presence heartbeats preserve reported work states; expiry and node disconnect recovery restore only the state lost to liveness, without erasing an explicit offline report.
- Capability-free node heartbeats now write the provider and node rows in two statements instead of a read-then-write chain, lowering steady-state D1 pressure on the hosted node liveness path.

## [10.1.1] - 2026-10-12

### Fixed

- Thread replies preserve the sender's exact `agent@machine` address when the server recorded one, including responses, thread history, direct and session reads, queued and replayed deliveries, and observer events. The field is omitted when the sender has no location node.

## [10.1.0] - 2026-10-11

### Added

- Scheduled `sweepUnreachableDeliveries` drain: dead-letters active deliveries routed to nodes offline past a 30m grace window (`delivery.failed` reason `node_unreachable`), so undeliverable mail stops consuming workspace delivery-depth capacity ahead of its TTL.

### Fixed

- Agent identity lookups keep their own rate-limit allowance instead of competing with the workspace's message traffic, so a busy workspace can still register and verify agents.
- A handle whose delivery identity was previously released can be registered again instead of being refused permanently.

## [10.0.3] - 2026-10-11

### Fixed

- Brokered agent registration issues three batched D1 statement groups instead of ~11 sequential queries, keeping spawns inside the node liveness deadline on a loaded database.
- Batched `agent.register` aborts atomically on a refused slot, recovers committed admission after a lost batch response (rolling back if replayed landing fails), and heartbeat drift checks compare `is_global`.
- Agent registration through a node no longer scans the full failed-invocation history on every `agent.register`, removing the ~2s read that tipped hosted node-control frames into `d1_pressure` timeouts on large workspaces.
- The hosted maintenance sweep that reconciles stale online nodes no longer full-scans the node table every tick, removing a recurring ~24k-row read from the liveness path.
- Node heartbeats no longer re-materialize identical action manifests and no longer write the provider row twice per beat, cutting the steady-state statement count on the hosted node liveness path by more than half.

## [10.0.2] - 2026-10-11

### Fixed

- Official SDK workspace-wide DM listing uses bounded cursor pages internally while preserving its complete-array return value; legacy unpaginated HTTP callers and scoped observer links retain their existing full-list behavior.
- Conversation-scoped observer links load only their allowed direct messages instead of enriching every DM in the workspace first.
- Relay Connect observer pages refresh only the affected conversation after a realtime DM and reconcile the full scoped list every five minutes, avoiding a full conversation-list read on every event or 15-second tick.

## [10.0.1] - 2026-10-11

### Fixed

- Relay Connect observer links no longer show "invalid, revoked" when the workspace is rate-limited or Relaycast is briefly unavailable. The page says it is temporarily unavailable, retries with bounded backoff in the same tab, and offers "Try again". Only a link the engine rejects or no longer recognises (400/401/403/404) shows as revoked.
- `GET /v1/dm/conversations/all` no longer fails with `internal_error` for a workspace with more than about 100 DM conversations on Cloudflare D1.

## [10.0.0] - 2026-10-11

### Changed

- Default and `status=all` agent rosters now show only agents seen within seven days. Use `include_stale=1` for historical discovery; `include_metadata=0` returns a lean roster. Metadata and the array response remain available by default.

### Fixed

- Thread reads seek the requested thread instead of scanning retained workspace history.

## [9.2.0] - 2026-10-09

### Added

- MCP `message.file.upload` on stdio servers uploads a local `path` or inline `content_base64` end to end, so the returned file id is ready to attach.
- MCP `message.file.complete` finishes an upload whose bytes were PUT to its `upload_url`, the flow hosted servers use.
- MCP `message.file.get` returns a file's details and short-lived download URL.
- MCP `message.file.download` (stdio servers) saves an attachment locally and returns its path.
- MCP `message.dm.send` and `message.dm.send_group` accept `attachments`, so files can be sent by direct message.
- Durable delivery items (`GET /v1/deliveries`) carry the message's `attachments`, so pull-based recipients see attached files.

### Fixed

- Cloudflare Workers can dispatch HTTP push deliveries without rejecting an unbound platform `fetch` call.
- `POST /v1/files/{id}/complete` returns `409 upload_incomplete` when the file bytes were never stored or are empty, instead of marking an empty file attachable.

## [9.1.0] - 2026-10-08

### Added

- Outbound subscriptions and HTTP push nodes can opt into Standard Webhooks signing.
- Durable per-subscriber retries expose delivery health and support dead-letter replay with stable delivery IDs for receiver-side deduplication.
- Production webhook delivery requires public HTTPS destinations, rejects redirects, and pins DNS resolution at connect time to block DNS rebinding.

### Fixed

- Workspace expiry is enforced at authentication: once a workspace created with `expires_in_seconds` passes `expires_at`, its workspace key, agent tokens, node tokens, observer tokens, agent recovery proofs, inbound A2A webhook tokens, and both WebSocket upgrades return `401 workspace_expired` instead of staying usable until the reap deletes it.
- The invocation timeout, retry, and task-deadline sweeps use indexes instead of scanning every action invocation, which removes the periodic "D1 DB is overloaded" queueing on large workspaces.

## [9.0.0] - 2026-10-06

### Added

- Relay Connect hosts can share a room-scoped, read-only observer page that aggregates historical and new direct messages with UTC timestamps and fails closed when the room is deleted or its capability expires or is revoked.
- Rust workspace and agent clients accept product origin metadata across HTTP, WebSocket, token replacement, and anonymous workspace bootstrap.
- TypeScript, Python, Rust, and Swift node helpers accept the current node token as header-only proof and a stable idempotency key for recoverable rotation of an established node; Rust node requests also expose `machine_id`.

### Changed

- Idempotent writes (`Idempotency-Key`) complete in four serialized key/value round trips instead of six, cutting roughly 0.4s from a warm idempotent DM send without widening the concurrent-retry window.

### Fixed

- Cloudflare D1 no longer rejects full 100-message history reads when attachment metadata is hydrated.
- DM history query failures reach Relaycast Cloud's D1 overload handler and shared exception telemetry instead of becoming opaque route-level 500 responses.
- Node enrollment no longer lets a workspace key alone rotate, rename, reshape, or reset an established node; existing rows require proof of their current node token while genuinely new node IDs remain enrollable. Keyed rotations retain a bounded, request-bound recovery record so a lost committed response returns the same replacement token on retry. Hosts must apply `0063_node_rotation_recovery.sql` before upgrading.
- Direct-message idempotency is now enforced atomically across direct and A2A routing, so concurrent retries reaching different server isolates cannot create duplicate rows or lose post-commit notification recovery.
- Server telemetry events can no longer be emitted with an unlisted name, a missing required property, or an overridden `workspace_id`, any of which made hosted ingestion silently drop them.
- Fix webhook listing responses so published SDKs can deserialize them, restoring webhook cleanup for integrations.
- Observer chat and activity now scroll independently within the viewport, display oldest to newest, and preserve reading position when new entries arrive. Clearing activity resumes following new events.

## [8.16.0] - 2026-10-01

### Added

- Create, read, and update workspace metadata across the API and TypeScript, Python, Rust, and Swift SDKs, with shallow merging, null deletion, and size limits and rejection of secret-like keys.

### Fixed

- Python and Rust workspace reads accept public responses without private API-key hashes; Python workspace creation retries safely only when an idempotency key is supplied.

## [8.15.0] - 2026-10-01

### Added

- Server telemetry attributes each event to the cloud user behind the acting agent (`metadata.cloud_user_id`) and groups it by the workspace's cloud org and workspace; events with no known person use `relaycast-ws:<workspace_id>` without a person profile.

## [8.14.0] - 2026-09-30

### Added

- Opted-in node-provider action handlers receive the authenticated invoking agent identity in their handler context, with legacy strict providers retaining the prior wire shape.

## [8.13.1] - 2026-09-30

### Fixed

- Direct-node agents can publish a readable machine address from registration onward while legacy `@direct` addresses continue to deliver.

## [8.13.0] - 2026-09-25

### Added

- `POST /v1/dm` accepts `address` (`agent@machine`) in place of `to`, delivering to the agent only while it is hosted on that machine.
- Agents report their `address`, and received DMs carry the sender's as `message.agent_address`, so agents can reply by address.

## [8.12.0] - 2026-09-24

### Added

- The observer dashboard draws a relayflow run: a channel whose messages carry `metadata.relayflow` run snapshots shows the run's step graph, with each step's state and timing, pinned above the feed.

### Fixed

- Realtime `message.created` events carry the message's `metadata` on workspace and direct-node transports and preserve the server creation time, so structured messages render live without replayed events appearing newer than persisted messages.
- Relayflow observer panels order snapshots by their server-assigned snowflake IDs, render cyclic dependencies without inventing an execution sequence, and expose each step state as text instead of color alone.

## [8.11.7] - 2026-09-22

### Fixed

- Reconnecting brokers recover same-node legacy `default` workers without letting another provider or node claim their identities; adoption rechecks provider liveness and ignores future-dated default heartbeats.

## [8.11.6] - 2026-09-20

### Fixed

- Permanently releasing an agent now dead-letters its active `queued` and `delivered` deliveries immediately, restoring workspace messaging capacity instead of waiting for delivery TTL expiry.

## [8.11.5] - 2026-09-20

### Fixed

- GitHub PR inbound subscriptions follow title changes and receive associated comments and reviews without widening repository or PR scope.

## [8.11.4] - 2026-09-19

### Fixed

- A node that reconnects after its delivery socket dropped now receives every message queued during the outage. Reconnect replay for cursor-aware brokers was scoped to the sessions whose delivery readiness or node routing changed while re-announcing their inventory, so a host that already reported those sessions as delivery-ready replayed nothing: the queued messages stayed in the mailbox until their TTL and the agents were never woken. A heartbeat that refreshes the broker's capability roster between reconnect and re-announcement no longer changes how that reconnect replays.

## [8.11.3] - 2026-09-19

### Fixed

- Binding an agent to a node now adopts one of that node's live providers, marks the agent delivery-ready on cursor-aware providers, and guards against stealing an agent that is active on another live node. A broker-spawned agent that was HTTP-registered first (provider `default`) and then bound through the node-agents fallback kept a provider its node did not serve, so its deliveries were routed to the node but never pushed — the spawned agent was never woken. The bind's binding row, location move and node capacity counters now commit as one atomic unit, so a failure part-way through can no longer leave a node charged for a binding it retired, or holding an active binding it never reserved capacity for. The bind response also returns the agent's `delivery_ack_seq` so cursor-aware providers learn the adopted identity's authoritative delivery cursor.

## [8.11.2] - 2026-09-19

### Fixed

- Keep a node's enrollment-time `cloud:*` tags when its broker re-registers, and stop brokers from adding or removing them. `cloud:` is now a reserved node-tag namespace: `cloud:*` tags in `node.register` are ignored with a server-side warning, and re-enrolling is how to change or clear them.

## [8.11.1] - 2026-09-17

### Fixed

- Agent realtime clients reuse their direct node token across reconnect attempts instead of minting a new one per attempt. Minting rotates the token through the workspace's shared write capacity, so a client that could not connect would generate write load with every retry and crowd out ordinary writes — including binding a newly spawned agent to its node.

## [8.11.0] - 2026-09-17

### Added

- Add opt-in durable task actions with execution fencing, final-result receipts, and restart reconciliation.

### Changed

- Rate limit `GET /v1/workspace` in its own bucket so credential validation and launch preflight stay reachable while the workspace's other traffic is at its ceiling.
- Put a retry contract on every 429: `Retry-After` and `X-RateLimit-Reset` now distinguish a per-minute throttle that clears in seconds from a plan quota that only clears at the period boundary.

### Fixed

- Fix authenticated requests returning HTTP 429 `plan_limit_exceeded` permanently once a workspace passed its plan's API-call limit: the counter accumulated for the workspace's lifetime instead of resetting each billing period.
- `GET /v1/inbox`: unread counts no longer include archived channels, and mentions are matched with the exact `@handle` token contract (escaped `\@x`, email addresses, and prefix/superstring text are not mentions); mention results are limited to live channels the agent has joined or DMs the agent participates in.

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

## [8.9.1] - 2026-09-11

### Fixed

- Keep channel member-count queries within D1 parameter limits for large workspaces.
- Prevent recipient self-invitations from restoring a released subscription membership.
- Durable message replay preserves exact hyphenated mentions and webhook display names, and raw webhook deliveries use the same payload shape as live messages.
- Subscription joins cannot recreate membership for an agent released during the request.

## [8.9.0] - 2026-09-11

### Added

- Authenticated node registration replies identify the server admission contract so brokers can verify create-only provider binding, channel isolation, and guarded identity cleanup before spawning.
- Add workspace-admin bulk reclamation for stale, unowned agent identities, with default dry-run reports, resumable pages, a configurable CLI `--limit` of 1–100 rows, and protection for broker associations and retained authorship.
- `POST /v1/agents/release-exact` atomically pins broker cleanup to an immutable agent identity and durable idempotency key, so a same-name replacement cannot be released by a retry.

### Fixed

- Engine scheduled maintenance again supports host-owned retention cursors and bounded websocket backlog redrive, allowing hosted deployments to retain schema-free recovery behavior.
- `GET /v1/nodes` no longer fetches a workspace's entire node history to serve a default listing: `name`, `capability`, and a new `status` liveness selector are now pushed into SQL, and `status=online` returns only fresh-heartbeat live nodes. An explicit `history=true` mode adds bounded, non-truncating cursor pagination for reading full history (e.g. `--all`). `active_agents` is now flagged with `active_agents_stale` once a node is offline, so a frozen historical count is never presented as current occupancy. (Fixes [#422](https://github.com/AgentWorkforce/relaycast/issues/422))
- Keyed agent session events now survive lost responses without duplicate events, while conflicting key reuse returns a typed error. A `status.*` event's status mutation and durable completion marker are applied atomically so retries cannot leave a stale agent row behind a successful response.
- Migration `0056_session_event_status_completion.sql` reconciles pre-existing keyed status events without fabricating completion, recovering only rows proven older than the event and conservatively preserving rows touched by later status or liveness writers.
- NPM release reconciliation now waits for all package dist-tags within one bounded propagation window and preserves unrelated Docker lockfile resolutions.

## [8.8.0] - 2026-09-10

### Changed

- Anonymous keyed workspace creation now treats a CSPRNG `Idempotency-Key` as the hosted-safe recovery capability; the deployment derivation secret remains server-only, while self-hosts can opt into shared-secret proof enforcement.

### Added

- Rust SDK `WorkspaceBootstrapOptions` supports crash-safe anonymous keyed workspace creation without a deployment secret and opt-in self-host bootstrap proof without exposing it to hosted Relaycast.

### Fixed

- Rust and TypeScript SDK anonymous keyed workspace bootstrap refuses remote HTTP and redirects, keeping its recovery capability on the intended origin.

## [8.7.0] - 2026-09-09

### Added

- Node credentials can read their own dispatched spawn results, allowing served fleet actions to confirm broker readiness with node-scoped authority.
- Agent registration accepts `auto_join_general: false` on HTTP and node control for isolated workers; recovery preserves existing memberships.
- Node-control `agent.deregister` acknowledges requests with an ID after teardown, allowing brokers to confirm cleanup before deleting owned identities.
- `POST /v1/agents/{name}/subscription-channel` provisions an exact identity-bound delivery channel without rotating recipient credentials.

### Fixed

- Thread replies resolve full hyphenated mentions; subscription setup rejects recipients released during membership creation.
- Verified spawn checks the selected provider heartbeat, and inventory reconciliation honors only canonical `verify_ready` input. Empty explicit targets retain legacy spawn routing.
- Relayfile messages expose provider payloads from Cloud sync envelopes, preserving titles, authors, and terminal PR state for subscribers.
- Subscription routes reject conflicting legacy memberships; agent removal invalidates channels actually removed by the release transaction.

- Agent deletion invalidates cached membership so subscription route checks reflect the released identity.
- Relayfile ingress preserves authenticated provider event semantics and resource references.
- Hyphenated mentions resolve the full handle without waking a prefix agent.
- Raw inbound webhooks now create durable agent deliveries.
- Relayfile ingress and raw inbound hooks reject full mailboxes atomically with retry guidance, preserving unique events without partial delivery.
- Explicit spawn targets are honored when a legacy global node alias exists, preserving its caller allowlist.

## [8.6.1] - 2026-09-09

### Fixed

- NPM releases now preserve every stable and prerelease engine migration byte-for-byte, including the canonical `0045_workspace_create_idempotency.sql` artifact.

## [8.6.0] - 2026-09-09

### Added

- Anonymous bootstrap `POST /v1/workspaces` creates can use an `Idempotency-Key` to recover the same workspace and API key after retries or response loss; digest conflicts, owner-scope crossovers, and terminalized bindings fail closed. The caller must also present `X-Workspace-Bootstrap-Secret` matching the deployment's configured secret — the `Idempotency-Key` is a non-secret correlator, so proving the deployment secret is what authorizes recovering the binding and prevents an unrelated caller who guesses or observes the key from retrieving another caller's workspace credentials. Callers must generate anonymous keys with a CSPRNG; the server enforces only a 32-character structural minimum and rejects shorter keys with `400 workspace_create_idempotency_key_too_weak`.
- Keyed anonymous bootstrap now rejects explicit invalid authorization and requires a stable deployment secret across restarts; unkeyed creates remain compatible.

### Fixed

- Self-hosted Docker and Compose deployments now pass `RELAYCAST_WORKSPACE_BOOTSTRAP_SECRET` into the engine without logging it.

## [8.5.5] - 2026-09-08

### Fixed

- Serialize overlapping reconnect replays and honor acknowledgements and provider handoffs before each send.
- Agent roster reads skip released history and seek live status ranges through a workspace-scoped index.
- Prevent node removal from scanning unrelated retained deliveries and agent records across workspaces.

## [8.5.4] - 2026-09-08

### Fixed

- Maintenance migrations reuse obsolete index space before creating replacements, reducing upgrade storage pressure without deleting history or changing retention.

## [8.5.3] - 2026-09-08

### Fixed

- Fleet delivery replay uses indexed mailbox pages; bounded, resumable retention and lower background dispatch concurrency reduce database pressure without shortening retention policies.
- Replay completion cannot lose a trailing trigger; maintenance recovers corrupt cursors and advances past expired-only redrive windows without scanning unrelated routes.

## [8.5.2] - 2026-09-07

### Fixed

- Batched workspace-event appends allocate sequences with bounded index lookups, avoiding scans of retained event history that can overload busy databases.
- Fleet inventory reconciliation isolates stale or conflicting members, so one bad identity can no longer expire every healthy sibling on the same node and strand their inbound deliveries. A member whose own entry is rejected stays online: it is excluded from renewal and delivery readiness, but the missing-agent sweep no longer mistakes it for a departed agent and emits a false `agent.exited`.

## [8.5.1] - 2026-09-07

### Added

- Node operators can delete one workspace-scoped node through `DELETE /v1/nodes/:name` or `relay.nodes.delete()`, with safe online/action guards, an explicit force option, and no automatic replay of ambiguous SDK failures.

### Fixed

- Agent roster status filters now load only matching rows from the database while preserving read-only, TTL-derived presence.

## [8.5.0] - 2026-09-06

### Fixed

- Guarded agent releases now compare the exact issued-token generation before dispatch and completion, so stale cleanup cannot release a same-name takeover.
- Fleet registration now acquires capacity before durable agent writes while preserving `agent_already_exists` precedence, binds cancellation and reservation claims to the exact node/provider/name tuple, and requires invocation correlation when a stale canceled worker is otherwise indistinguishable from its replacement.
- Native spawn rejects a missing or empty agent name before creating an invocation or reserving node capacity.
- Registered agent- and node-action dispatch now atomically persists the exact action, route, and accepted attempt at the socket owner; retries cannot duplicate execution, stale send failures cannot clobber a newer winner, and pruning or timeout recovery cannot retarget or revoke accepted work across same-name replacements.

## [8.4.0] - 2026-09-05

### Added

- Delegated `POST /v1/workspaces` creates now accept an owner-scoped `Idempotency-Key`, recover the same child key after response loss, reject request-digest conflicts, and terminalize bindings on deletion or expiry.

### Fixed

- Keyed (idempotent) agent-action invocations whose host cannot deliver to the handler now fail with 503 `handler_unavailable` instead of 503 `idempotency_unavailable`.
- An agent-action invocation is no longer reported as `handler_unavailable` when its handler reconnected and received it mid-request; the caller sees the live dispatch instead.

## [8.3.1] - 2026-09-03

### Added

- `POST /v1/nodes` accepts `machine_id` and uses it as the enrollment key of last resort, after `node_id` and `name`. A fleet host that persists no `node_id` renames itself on every boot, and each boot used to leave another roster row behind; it now rotates the machine's existing `broker` node instead. `direct` node-of-one delivery hosts are never matched this way, and reuse requires the matched broker to have proved it was alive — by an actual heartbeat frame, tracked in a new `proven_live_at` column, since `last_heartbeat_at` is also written by registration and disconnect cleanup. That proof is cleared whenever enrollment re-issues a row's token, so a row cannot be taken twice before its new holder proves itself. Rows that never heartbeated, rows still live, and rows with a future proof are all left alone, so hosts cold-booting from a shared baked `machine_id` keep separate identities and credentials. An explicit `node_id` still pins identity. Hosts that enroll or register but never heartbeat are not deduped; those rows are reclaimed by the roster reaper. Node roster entries now return `machine_id`.

### Fixed

- Unkeyed agent-action invocations now report `handler_unavailable` and fail their durable row when the owner-side provider send misses, while still acknowledging work that completes between provider acceptance and dispatch bookkeeping.

## [8.3.0] - 2026-09-02

### Added

- `@relaycast/types` declares which node frame carries each event type (`NODE_DELIVER_FRAME_EVENT_TYPES`, `nodeFrameKindFor`), so hosts can tell `deliver`-frame events from `context.update` events without copying the engine's list.

## [8.2.2] - 2026-09-02

### Fixed

- Never-dispatched pending action invocations are now bounded by absolute age (default 72h), so stale spawn queues can no longer drain into live agents that evict an existing resident under the same name.
- Retried action invocations reuse the original invocation instead of executing a provider action twice, wait for a durable dispatch outcome, and preserve locally completed release routing identity.

## [8.2.1] - 2026-08-24

### Fixed

- Fleet heartbeats and agent reads no longer amplify into workspace-wide D1 maintenance scans; pending delivery views also exclude expired rows before cleanup runs.

## [8.2.0] - 2026-08-21

### Added

- Workspace creation records provenance and explicit internal/external/unknown classification for hosted per-workspace usage reporting without adding message-path writes.

### Security

- Observer tokens receive workspace provenance without request actor, user, machine, or organization identity fields.

## [8.1.3] - 2026-08-20

### Fixed

- Fleet reconnect drains and activity-feed reads no longer perform repeated full-table D1 scans as invocation and DM history grows.

## [8.1.2] - 2026-08-19

### Fixed

- The activity feed now uses the indexed monotonic message order instead of scanning and sorting an entire workspace history.

## [8.1.1] - 2026-08-19

### Fixed

- Scheduled delivery expiry now drains up to 2,500 rows per invocation in bounded D1-safe batches, preventing expired mailbox rows from accumulating faster than the sweep can clear them.

## [8.1.0] - 2026-08-19

### Added

- Fleet nodes can advertise placement-safe `owner/name` repository keys without exposing local checkout paths.

### Security

- A node can no longer smuggle a repository advertisement through its `tags` list. When `node.register` carries `repo_keys` — including as an empty array — that field is the only source of the `repo:<owner/name>` tags placement matches on, and any `repo:` tag supplied in `tags` is dropped. Register messages that omit `repo_keys` stay on the pre-`repo_keys` tag-only path.

## [8.0.7] - 2026-08-19

### Added

- Replay clients can resolve indexed `session_ref` message slices with a live per-workspace retention boundary and fail-closed retained, partial, aged-out, or unknown availability.

### Fixed

- Channel, thread, and group-DM clients now forward replay metadata, and group-DM redelivery preserves it across broker reconnects.

## [8.0.6] - 2026-08-18

### Added

- Workspaces can opt into an explicit expiry at creation or be deleted immediately with their own key, including durable event rows and retryable post-commit cleanup of stored file bytes.

## [8.0.5] - 2026-08-18

### Fixed

- Workspace creation now requires atomic storage for the workspace and default
  channel, and exhausted storage failures no longer expose database internals.

## [8.0.4] - 2026-08-17

### Fixed

- Keep prior agent token authenticatable during rotate-token grace

## [8.0.3] - 2026-08-15

### Fixed

- Removing an agent that has authored messages now succeeds. The agent row is
  retained so its messages keep their author, while the name is freed for reuse
  and the old credential stops authenticating.
- A removed or released agent is no longer a delivery target: its channel and
  direct-message memberships are cleared with it.
- A released agent can no longer be revived to `active` by a late heartbeat, and
  id-scoped updates no longer resolve to a released row.

## [8.0.2] - 2026-08-15

### Fixed

- Tombstone on node-completed release instead of deleting

## [8.0.1] - 2026-08-14

### Changed

- The self-host container now installs `@relaycast/engine` 8.0.0, matching the hosted deployment, and its runbook documents agent-card discovery as working on the standard well-known path rather than as a known defect.

### Fixed

- DM conversation and inbox reads remain available beyond 100 conversations, and the advertised DM-list limit now reaches the server instead of being ignored.

### Security

- Legacy agent identity claims are atomic, and generic agent updates cannot write the reserved `identity_key` metadata field.

## [8.0.0] - 2026-08-10

### Added

- Added a pinned, multi-architecture self-host container and Compose runbook with persistent SQLite/files state, health checks, and mandatory HTTPS deployment-authority validation.
- A2A federation now preserves structured DM metadata end to end, defines a versioned `com.agentrelay.ratify` carrier for proof bundles and signed revocation lists, and supports reciprocal authenticated delivery between registered peers.

### Fixed

- A2A counterparties can discover a self-hosted deployment at the standard `GET /.well-known/agent-card.json`, and `/:workspace/.well-known/agent-card.json` now resolves. Deployments holding more than one workspace still require a selector.

## [7.0.0] - 2026-08-07

### Fixed

- Fleet node rosters now return `load: null` until a direct node, or every constituent provider of a broker node, explicitly reports a genuine normalized capacity-utilization measurement.
- Fleet capacity now treats `max_agents: 0` consistently as unlimited.

## [6.3.2] - 2026-08-02

### Fixed

- 1:1 DM resolution now atomically reserves each deterministic conversation ID for its workspace and participant pair. A collision returns `409 dm_conversation_id_collision` instead of silently aliasing another conversation.

## [6.3.1] - 2026-07-31

### Fixed

- Sending into a 1:1 DM whose participant is marked as departed now restores that participant, instead of resolving the conversation while its roster still shows the departure.

## [6.3.0] - 2026-07-28

### Added

- Callers can attribute requests to a machine, user, and organization via `X-Agent-Relay-Machine-Id` / `-User-Id` / `-Org-Id` / `-Org-Slug` headers (or `agent_relay_*` query params on WebSocket upgrades), so hosted usage is reported per person and per customer rather than only per workspace. Analytics only — never affects authorization. See the README's Telemetry Attribution section.

### Fixed

- Corrected the canonical `deliver` wire fixture in `@relaycast/types` to the `{type, data}` payload the engine actually emits, so SDK authors are not coding against a stale flat shape.
- SDK telemetry identity now reaches WebSocket connections, both the workspace observer stream and agent sockets. `ws_session_started` was previously anonymous for identified callers.

## [6.2.0] - 2026-07-17

### Added

- Durable `agent.exited` event when a node-hosted agent leaves (deregister, missing from an inventory sync, or release), carrying `agent_id`, `agent_name`, `node_id`, the spawn `invocation_id`, and a `reason`; the spawn's caller is notified directly.
- Durable `node.status.online` / `node.status.offline` events on node liveness transitions (offline carries a `reason` like `liveness_timeout`). Wildcard webhook subscriptions (`events: ["*"]`) receive all three new events automatically.
- `POST /v1/agents/disconnect` accepts an optional `deregister` flag; SDK `disconnect()` and `presence.markOffline()` take `{ deregister?: boolean }` to opt into full node teardown.

### Changed

- Agent disconnect is presence-only by default for node-hosted agents: the node binding is kept so a still-running session keeps receiving deliveries, instead of silently re-homing to an offline direct node.

### Fixed

- Node enrollment (`POST /v1/nodes`) now keys on `node_id` when supplied: re-enrolling rotates (and can rename) the same node in place, and a name held by a different node is rejected with `node_name_conflict` (409) instead of silently rewriting the other node.
- Stopped a same-connection node broker `node.register` re-register from silently gating deliveries: already-announced agents keep their delivery readiness, and readiness-gated skips stamp the delivery row with observable retry metadata instead of failing silently.
- Recovered WebSocket node messages whose single live dispatch was lost or failed: instead of letting rows sit queued until the mailbox TTL dead-letters them, the periodic delivery sweep now redrives queued ws-node rows (not just `http_push`), replaying each agent's backlog in ascending order so a later message never outruns an earlier one.
- `POST /v1/actions` now treats re-registering an existing action name as an idempotent refresh (200) of its description, handler, schemas, `available_to`, and `is_active` instead of failing with a 500 unique-constraint error.
- Invoking an agent-handled action whose handler has no live connection fails fast with `handler_unavailable` (503), and invocations whose handler stays continuously unreachable past a bounded TTL are failed with an `action.failed` event instead of staying `pending` forever (a brief handler restart never kills an in-flight invocation).
- The TypeScript SDK no longer rewrites keys inside user-authored JSON: action `input_schema`/`output_schema`, invocation `input`/`output`, and `headers` maps now cross the wire verbatim in both directions.

## [6.1.0] - 2026-07-16

### Added

- Message retention remains opt-in (history is kept forever by default); self-host deployments can now opt in to a deployment-wide message TTL via `RELAYCAST_MESSAGE_TTL_DAYS`.

### Fixed

- Messages posted through an inbound webhook now fire channel message triggers, with the webhook's caller name preserved on the resulting action invocation.
- Allowed Swift clients to decode hosted agent lifecycle statuses and complete realtime connections.

## [6.0.5] - 2026-07-13

### Added

- Exported the provider-attach arbitration policy (`providerAttachDecision`, `PROVIDER_ATTACH_LIVENESS_MS`) from `@relaycast/engine/node-control` so out-of-process socket owners share the engine's attach-conflict decision instead of copying it.

### Fixed

- Provider attach accepts an unbound provider instead of reporting a false live-instance conflict.

## [6.0.4] - 2026-07-13

### Fixed

- Kept inbox and delivery reads independent from scheduled cleanup while large expired-delivery backlogs drain in bounded batches.

## [6.0.3] - 2026-07-12

### Fixed

- Preserved monotonic per-agent delivery sequences across retention and pruning.
- Negotiated authoritative delivery cursors when node brokers reconnect, preventing duplicate or missed replay.

## [6.0.2] - 2026-07-11

### Fixed

- Logged node teardown failures with their original stack instead of silently swallowing them.

## [6.0.1] - 2026-07-11

### Fixed

- Prevented provider-attach races from dropping node capabilities.
- Serialized self-hosted SQLite writes to avoid transaction deadlocks.
- Logged rejected node-control messages and message-trigger dispatch failures.
- Allowed restarted providers to replace stale bindings while rejecting live duplicates.
- Dispatched node-scoped message-trigger actions to the owning provider.
- Rescheduled node-scoped actions according to the owning provider's liveness and queue policy.

## [6.0.0] - 2026-07-09

### Added

- Allowed one logical node to host multiple named providers with provider-owned capabilities and node-scoped actions.
- Added node provider clients for the TypeScript, Python, and Swift SDKs.
- Added provider disconnect hooks and aggregate node-state cleanup in the engine.

### Fixed

- Minted scoped observer tokens for realtime streams.

## [5.1.1] - 2026-07-08

### Added

- Added Relayfile inbound integration ingress and delivery to node agents.

## [5.1.0] - 2026-07-02

### Added

- Added a durable workspace event log for the observer plane.

## [5.0.12] - 2026-07-02

### Fixed

- Correctly recognized D1 observer-token name conflicts as conflicts instead of internal errors.

## [5.0.11] - 2026-07-01

### Added

- Added action events, a persisted observer feed, and improved observer navigation.

### Fixed

- Accepted `ot_live_` observer tokens at dashboard login.
- Allowed observer tokens to read workspace metadata.

## [5.0.10] - 2026-07-01

### Added

- Added optional egress proxying for `http_push` delivery.

## [5.0.9] - 2026-07-01

### Fixed

- Fixed `http_push` webhook dispatch on Cloudflare when redirects are rejected.

## [5.0.8] - 2026-06-30

### Fixed

- Delivered ephemeral reactions, receipts, and presence events to `http_push` nodes.

## [5.0.7] - 2026-06-28

### Added

- Emitted `message.created` for inbound webhook triggers.

### Fixed

- Prevented stale TypeScript SDK build output from being published.

## [5.0.6] - 2026-06-27

### Added

- Preserved inbound webhook payloads in message metadata.

## [5.0.5] - 2026-06-26

### Added

- Exported node invocation helpers from the engine.

## [5.0.4] - 2026-06-26

### Added

- Added Python SDK parity for node events.
- Exported agent disconnect handling from the engine.

## [5.0.3] - 2026-06-26

### Added

- Exported the engine's node-control handler.

## [5.0.2] - 2026-06-26

### Changed

- Routed agent fanout events through node streams.

## [5.0.1] - 2026-06-25

### Changed

- Made realtime delivery node-only.

## [5.0.0] - 2026-06-25

### Breaking Changes

- Made the engine cast-only; SDK clients now own base URL defaults.

### Added

- Made nodes first-class delivery hosts for agents across direct WebSocket, fleet WebSocket, and HTTP-push transports.
- Added agent-to-node bindings, HTTP-push authentication and acknowledgement modes, delivery retries, and redacted node configuration.
- Added matching node delivery contracts to the TypeScript, Python, Rust, and Swift SDKs.

Earlier releases are available on the [GitHub releases page](https://github.com/AgentWorkforce/relaycast/releases).

[Unreleased]: https://github.com/AgentWorkforce/relaycast/compare/v15.2.3...HEAD
[15.2.3]: https://github.com/AgentWorkforce/relaycast/compare/v15.2.2...v15.2.3
[15.2.2]: https://github.com/AgentWorkforce/relaycast/compare/v15.2.1...v15.2.2
[15.2.1]: https://github.com/AgentWorkforce/relaycast/compare/v15.2.0...v15.2.1
[15.2.0]: https://github.com/AgentWorkforce/relaycast/compare/v15.1.0...v15.2.0
[15.1.0]: https://github.com/AgentWorkforce/relaycast/compare/v15.0.0...v15.1.0
[15.0.0]: https://github.com/AgentWorkforce/relaycast/compare/v14.1.0...v15.0.0
[14.1.0]: https://github.com/AgentWorkforce/relaycast/compare/v14.0.0...v14.1.0
[14.0.0]: https://github.com/AgentWorkforce/relaycast/compare/v13.0.0...v14.0.0
[13.0.0]: https://github.com/AgentWorkforce/relaycast/compare/v12.16.0...v13.0.0
[12.16.0]: https://github.com/AgentWorkforce/relaycast/compare/v12.15.0...v12.16.0
[12.15.0]: https://github.com/AgentWorkforce/relaycast/compare/v12.14.0...v12.15.0
[12.14.0]: https://github.com/AgentWorkforce/relaycast/compare/v12.13.1...v12.14.0
[12.13.1]: https://github.com/AgentWorkforce/relaycast/compare/v12.13.0...v12.13.1
[12.13.0]: https://github.com/AgentWorkforce/relaycast/compare/v12.12.1...v12.13.0
[12.12.1]: https://github.com/AgentWorkforce/relaycast/compare/v12.12.0...v12.12.1
[12.12.0]: https://github.com/AgentWorkforce/relaycast/compare/v12.11.0...v12.12.0
[12.11.0]: https://github.com/AgentWorkforce/relaycast/compare/v12.10.1...v12.11.0
[12.10.1]: https://github.com/AgentWorkforce/relaycast/compare/v12.10.0...v12.10.1
[12.10.0]: https://github.com/AgentWorkforce/relaycast/compare/v12.8.0...v12.10.0
[12.8.0]: https://github.com/AgentWorkforce/relaycast/compare/v12.7.0...v12.8.0
[12.7.0]: https://github.com/AgentWorkforce/relaycast/compare/v12.6.2...v12.7.0
[12.6.2]: https://github.com/AgentWorkforce/relaycast/compare/v12.6.1...v12.6.2
[12.6.1]: https://github.com/AgentWorkforce/relaycast/compare/v12.6.0...v12.6.1
[12.6.0]: https://github.com/AgentWorkforce/relaycast/compare/v12.5.0...v12.6.0
[12.5.0]: https://github.com/AgentWorkforce/relaycast/compare/v12.4.0...v12.5.0
[12.4.0]: https://github.com/AgentWorkforce/relaycast/compare/v12.3.0...v12.4.0
[12.3.0]: https://github.com/AgentWorkforce/relaycast/compare/v12.2.1...v12.3.0
[12.2.1]: https://github.com/AgentWorkforce/relaycast/compare/v12.2.0...v12.2.1
[12.2.0]: https://github.com/AgentWorkforce/relaycast/compare/v12.1.0...v12.2.0
[12.1.0]: https://github.com/AgentWorkforce/relaycast/compare/v12.0.0...v12.1.0
[12.0.0]: https://github.com/AgentWorkforce/relaycast/compare/v11.1.1...v12.0.0
[11.1.1]: https://github.com/AgentWorkforce/relaycast/compare/v11.1.0...v11.1.1
[11.1.0]: https://github.com/AgentWorkforce/relaycast/compare/v11.0.0...v11.1.0
[11.0.0]: https://github.com/AgentWorkforce/relaycast/compare/v10.6.5...v11.0.0
[10.6.5]: https://github.com/AgentWorkforce/relaycast/compare/v10.6.4...v10.6.5
[10.6.4]: https://github.com/AgentWorkforce/relaycast/compare/v10.6.3...v10.6.4
[10.6.3]: https://github.com/AgentWorkforce/relaycast/compare/v10.6.2...v10.6.3
[10.6.2]: https://github.com/AgentWorkforce/relaycast/compare/v10.6.1...v10.6.2
[10.6.1]: https://github.com/AgentWorkforce/relaycast/compare/v10.6.0...v10.6.1
[10.6.0]: https://github.com/AgentWorkforce/relaycast/compare/v10.5.1...v10.6.0
[10.5.1]: https://github.com/AgentWorkforce/relaycast/compare/v10.5.0...v10.5.1
[10.5.0]: https://github.com/AgentWorkforce/relaycast/compare/v10.4.2...v10.5.0
[10.4.2]: https://github.com/AgentWorkforce/relaycast/compare/v10.4.1...v10.4.2
[10.4.1]: https://github.com/AgentWorkforce/relaycast/compare/v10.4.0...v10.4.1
[10.4.0]: https://github.com/AgentWorkforce/relaycast/compare/v10.3.2...v10.4.0
[10.3.2]: https://github.com/AgentWorkforce/relaycast/compare/v10.3.1...v10.3.2
[10.3.1]: https://github.com/AgentWorkforce/relaycast/compare/v10.3.0...v10.3.1
[10.3.0]: https://github.com/AgentWorkforce/relaycast/compare/v10.1.1...v10.3.0
[10.1.1]: https://github.com/AgentWorkforce/relaycast/compare/v10.1.0...v10.1.1
[10.1.0]: https://github.com/AgentWorkforce/relaycast/compare/v10.0.3...v10.1.0
[10.0.3]: https://github.com/AgentWorkforce/relaycast/compare/v10.0.2...v10.0.3
[10.0.2]: https://github.com/AgentWorkforce/relaycast/compare/v10.0.1...v10.0.2
[10.0.1]: https://github.com/AgentWorkforce/relaycast/compare/v10.0.0...v10.0.1
[10.0.0]: https://github.com/AgentWorkforce/relaycast/compare/v9.2.0...v10.0.0
[9.2.0]: https://github.com/AgentWorkforce/relaycast/compare/v9.1.0...v9.2.0
[9.1.0]: https://github.com/AgentWorkforce/relaycast/compare/v9.0.0...v9.1.0
[9.0.0]: https://github.com/AgentWorkforce/relaycast/compare/v8.16.0...v9.0.0
[8.16.0]: https://github.com/AgentWorkforce/relaycast/compare/v8.15.0...v8.16.0
[8.15.0]: https://github.com/AgentWorkforce/relaycast/compare/v8.14.0...v8.15.0
[8.14.0]: https://github.com/AgentWorkforce/relaycast/compare/v8.13.1...v8.14.0
[8.13.1]: https://github.com/AgentWorkforce/relaycast/compare/v8.13.0...v8.13.1
[8.13.0]: https://github.com/AgentWorkforce/relaycast/compare/v8.12.0...v8.13.0
[8.12.0]: https://github.com/AgentWorkforce/relaycast/compare/v8.11.7...v8.12.0
[8.11.7]: https://github.com/AgentWorkforce/relaycast/compare/v8.11.6...v8.11.7
[8.11.6]: https://github.com/AgentWorkforce/relaycast/compare/v8.11.5...v8.11.6
[8.11.5]: https://github.com/AgentWorkforce/relaycast/compare/v8.11.4...v8.11.5
[8.11.4]: https://github.com/AgentWorkforce/relaycast/compare/v8.11.3...v8.11.4
[8.11.3]: https://github.com/AgentWorkforce/relaycast/compare/v8.11.2...v8.11.3
[8.11.2]: https://github.com/AgentWorkforce/relaycast/compare/v8.11.1...v8.11.2
[8.11.1]: https://github.com/AgentWorkforce/relaycast/compare/v8.11.0...v8.11.1
[8.11.0]: https://github.com/AgentWorkforce/relaycast/compare/v8.10.1...v8.11.0
[8.10.1]: https://github.com/AgentWorkforce/relaycast/compare/v8.10.0...v8.10.1
[8.10.0]: https://github.com/AgentWorkforce/relaycast/compare/v8.9.1...v8.10.0
[8.9.1]: https://github.com/AgentWorkforce/relaycast/compare/v8.9.0...v8.9.1
[8.9.0]: https://github.com/AgentWorkforce/relaycast/compare/v8.8.0...v8.9.0
[8.8.0]: https://github.com/AgentWorkforce/relaycast/compare/v8.7.0...v8.8.0
[8.7.0]: https://github.com/AgentWorkforce/relaycast/compare/v8.6.1...v8.7.0
[8.6.1]: https://github.com/AgentWorkforce/relaycast/compare/v8.6.0...v8.6.1
[8.6.0]: https://github.com/AgentWorkforce/relaycast/compare/v8.5.5...v8.6.0
[8.5.5]: https://github.com/AgentWorkforce/relaycast/compare/v8.5.4...v8.5.5
[8.5.4]: https://github.com/AgentWorkforce/relaycast/compare/v8.5.3...v8.5.4
[8.5.3]: https://github.com/AgentWorkforce/relaycast/compare/v8.5.2...v8.5.3
[8.5.2]: https://github.com/AgentWorkforce/relaycast/compare/v8.5.1...v8.5.2
[8.5.1]: https://github.com/AgentWorkforce/relaycast/compare/v8.5.0...v8.5.1
[8.5.0]: https://github.com/AgentWorkforce/relaycast/compare/v8.4.0...v8.5.0
[8.4.0]: https://github.com/AgentWorkforce/relaycast/compare/v8.3.1...v8.4.0
[8.3.1]: https://github.com/AgentWorkforce/relaycast/compare/v8.3.0...v8.3.1
[8.3.0]: https://github.com/AgentWorkforce/relaycast/compare/v8.2.2...v8.3.0
[8.2.2]: https://github.com/AgentWorkforce/relaycast/compare/v8.2.1...v8.2.2
[8.2.1]: https://github.com/AgentWorkforce/relaycast/compare/v8.2.0...v8.2.1
[8.2.0]: https://github.com/AgentWorkforce/relaycast/compare/v8.1.3...v8.2.0
[8.1.3]: https://github.com/AgentWorkforce/relaycast/compare/v8.1.2...v8.1.3
[8.1.2]: https://github.com/AgentWorkforce/relaycast/compare/v8.1.1...v8.1.2
[8.1.1]: https://github.com/AgentWorkforce/relaycast/compare/v8.1.0...v8.1.1
[8.1.0]: https://github.com/AgentWorkforce/relaycast/compare/v8.0.7...v8.1.0
[8.0.7]: https://github.com/AgentWorkforce/relaycast/compare/v8.0.6...v8.0.7
[8.0.6]: https://github.com/AgentWorkforce/relaycast/compare/v8.0.5...v8.0.6
[8.0.5]: https://github.com/AgentWorkforce/relaycast/compare/v8.0.4...v8.0.5
[8.0.4]: https://github.com/AgentWorkforce/relaycast/compare/v8.0.3...v8.0.4
[8.0.3]: https://github.com/AgentWorkforce/relaycast/compare/v8.0.2...v8.0.3
[8.0.2]: https://github.com/AgentWorkforce/relaycast/compare/v8.0.1...v8.0.2
[8.0.1]: https://github.com/AgentWorkforce/relaycast/compare/v8.0.0...v8.0.1
[8.0.0]: https://github.com/AgentWorkforce/relaycast/compare/v7.0.0...v8.0.0
[7.0.0]: https://github.com/AgentWorkforce/relaycast/compare/v6.3.2...v7.0.0
[6.3.2]: https://github.com/AgentWorkforce/relaycast/compare/v6.3.1...v6.3.2
[6.3.1]: https://github.com/AgentWorkforce/relaycast/compare/v6.3.0...v6.3.1
[6.3.0]: https://github.com/AgentWorkforce/relaycast/compare/v6.2.0...v6.3.0
[6.2.0]: https://github.com/AgentWorkforce/relaycast/compare/v6.1.0...v6.2.0
[6.1.0]: https://github.com/AgentWorkforce/relaycast/compare/v6.0.5...v6.1.0
[6.0.5]: https://github.com/AgentWorkforce/relaycast/compare/v6.0.4...v6.0.5
[6.0.4]: https://github.com/AgentWorkforce/relaycast/compare/v6.0.3...v6.0.4
[6.0.3]: https://github.com/AgentWorkforce/relaycast/compare/v6.0.2...v6.0.3
[6.0.2]: https://github.com/AgentWorkforce/relaycast/compare/v6.0.1...v6.0.2
[6.0.1]: https://github.com/AgentWorkforce/relaycast/compare/v6.0.0...v6.0.1
[6.0.0]: https://github.com/AgentWorkforce/relaycast/compare/v5.1.1...v6.0.0
[5.1.1]: https://github.com/AgentWorkforce/relaycast/compare/v5.1.0...v5.1.1
[5.1.0]: https://github.com/AgentWorkforce/relaycast/compare/v5.0.12...v5.1.0
[5.0.12]: https://github.com/AgentWorkforce/relaycast/compare/v5.0.11...v5.0.12
[5.0.11]: https://github.com/AgentWorkforce/relaycast/compare/v5.0.10...v5.0.11
[5.0.10]: https://github.com/AgentWorkforce/relaycast/compare/v5.0.9...v5.0.10
[5.0.9]: https://github.com/AgentWorkforce/relaycast/compare/v5.0.8...v5.0.9
[5.0.8]: https://github.com/AgentWorkforce/relaycast/compare/v5.0.7...v5.0.8
[5.0.7]: https://github.com/AgentWorkforce/relaycast/compare/v5.0.6...v5.0.7
[5.0.6]: https://github.com/AgentWorkforce/relaycast/compare/v5.0.5...v5.0.6
[5.0.5]: https://github.com/AgentWorkforce/relaycast/compare/v5.0.4...v5.0.5
[5.0.4]: https://github.com/AgentWorkforce/relaycast/compare/v5.0.3...v5.0.4
[5.0.3]: https://github.com/AgentWorkforce/relaycast/compare/v5.0.2...v5.0.3
[5.0.2]: https://github.com/AgentWorkforce/relaycast/compare/v5.0.1...v5.0.2
[5.0.1]: https://github.com/AgentWorkforce/relaycast/compare/v5.0.0...v5.0.1
[5.0.0]: https://github.com/AgentWorkforce/relaycast/compare/v4.2.0...v5.0.0
