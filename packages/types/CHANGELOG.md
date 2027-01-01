# Changelog

All notable changes to `@relaycast/types` will be documented in this file.

See the [root changelog](../../CHANGELOG.md) for cross-package release highlights.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased - Minor]

### Added

- `MessageWithMetaSchema` has an optional `dm_type` (`1:1` or `group`), set with `conversation_id` on single-message reads of a DM message.
- `ConversationRefSchema` (`{ id, kind }`, kind `channel`, `dm` or `group_dm`), optional as `conversation` on `MessageWithMetaSchema` and on the `message.created`, `message.updated`, `thread.reply`, `dm.received` and `group_dm.received` event schemas. The engine sends it on every message route and event listed in the root changelog, channel sends, channel history and `message.created` included.

## [15.2.2] - 2026-12-29

### Fixed

- `SubscribableEventTypeSchema` now includes `'*'`, `'member.channel_muted'`, and `'member.channel_unmuted'` so valid engine wildcard and channel-mute subscriptions parse cleanly.

## [15.1.0] - 2026-12-27

### Added

- `AgentPresenceInfoSchema` accepts an optional `matched_skill` with the matching skill ID and name.
- Added subscription payload modes and strict `WebhookSignalSchema` for content-free webhook bodies.

## [15.0.0] - 2026-12-21

### Added

- `SendDmRequestSchema` accepts `expected_recipient_id` for guarded DM sends.
- `AgentDeviceSchema` / `AgentDevice` (`{ id, name, kind: desktop|cli|web|unknown }`) and an optional `agent_device` beside `agent_address` on message and delivery schemas.
- `parseCredential` classifies agent device tokens (`at_live_dv_…`, `ar_ad_…`) as kind `agent` with `agentDevice: true`; `encodeArCredential` takes `agentDevice`. `AR_AGENT_DEVICE_CODE` and `LEGACY_AGENT_DEVICE_PREFIX` name the shapes, and `redactCredentials` redacts `ar_ad_` tokens.

### Fixed

- `resolveEmoji` checks own properties only so inherited `Object.prototype` keys such as `constructor` or `__proto__` are returned unchanged.

## [14.1.0] - 2026-12-17

### Added

- `DmThreadReadStateSchema` and `MarkDmThreadReadRequestSchema`. `DmMessageSchema` and `MessageWithMetaSchema` accept `unread_reply_count` and `last_read_reply_id`; `DmLastMessageSchema` accepts `thread_id` and `reply_to_message_id`.

## [14.0.0] - 2026-12-16

### Added

- `owner_approval` accepts the `push` action class: `owner/repo:<branch>@<40-hex sha>` pushes a commit, and `owner/repo:pr-open:<head>[-><base>]` opens a pull request. It takes only `not_before`.
- Thread replies can carry an optional `conversation_id` when the thread belongs to a DM.
- `MessageWithMetaSchema` accepts optional `conversation_id` and `last_reply_at`; `DmMessageSchema` accepts `thread_id`, `reply_count` and `last_reply_at`; `DeliveryMessageSchema` accepts `reply_to_message_id` and `conversation_id`.

## [13.0.0] - 2026-12-07

### Added

- Dedicated `credential-intake:read` observer scope for qualified sender metadata; DM access still requires `dms:read` and explicit DM filters.
- `DeliveryDeliveredEventSchema` (sender-side), `DeliveryAckedEventSchema` and `DeliveryRepliedEventSchema` accept the optional `channel_id` and `channel` (channel posts) or `conversation_id` (DMs) the engine now sends on sender delivery receipts.
- Optional authenticated sender `reply_required` intent for direct DM/channel sends, immutably persisted with idempotency conflict detection. Receivers explicitly opt in through Fleet `relay:reply-intent-v1`, HTTP delivery `reply_intent_v1`, or polling `include_reply_intent=true`; omission remains unknown and legacy payloads stay unchanged.

## [12.16.0] - 2026-11-27

### Added

- `validateAgentName`, `canonicalizeAgentName`, `AGENT_NAME_MAX_LENGTH`, `AGENT_NAME_PATTERN`, and `AgentNameValidationResult` for enforcing printable non-whitespace ASCII agent names and case-insensitive canonical uniqueness across engine and downstream callers.

## [12.15.0] - 2026-11-24

### Added

- `OwnerApprovalSchema` / `OwnerApproval` (and `OwnerApprovalAction`, `OwnerApprovalConditionSchema` / `OwnerApprovalCondition`, `OWNER_APPROVAL_ACTION_CLASSES` with `prompt_approval` and `config_change`; approval strings refuse U+0000; `prompt_approval` targets end in `:approve` or `:deny` and take no conditions; `pr_ops` targets are `owner/repo#N:<op>`; `StoredOwnerApprovalSchema` adds the read-only `quote_redacted_at`): the v1 delegate owner approval. `PostMessageRequest` and `SendDmRequest` accept `owner_approval`; `CoreMessagePayload`, `MessageWithMeta` and `DeliveryMessage` expose `has_owner_approval?: true`.

## [12.14.0] - 2026-11-23

### Added

- Optional `recipients` (1 to 500 agent names or ids) on `SubscriptionFilterSchema`, plus the `UpdateSubscriptionRequestSchema` and `WebhookRecipientSchema` schemas and their `UpdateSubscriptionRequest` and `WebhookRecipient` types. `UpdateSubscriptionRequestSchema` is the schema the server validates `PATCH /v1/subscriptions/:id` with: `events` is a non-empty string array, `url` is non-empty, `headers` may be `null`, and an empty object is rejected.

## [12.13.0] - 2026-11-17

### Added

- Optional nullable `requester_agent_id` and `requester_name` (always the requester agent's name) on action invocation responses.
- `WorkspaceLeadersSettings`, `WorkspaceLeader`, `WorkspaceLeadersResponse` and `SetWorkspaceLeadersRequest` schemas, plus the `relaycast_server_workspace_leaders_updated` server telemetry event (`pattern_count`).

## [12.12.0] - 2026-11-17

### Added

- Optional validated `after_seq` cursor on delivery queue queries.

## [12.11.0] - 2026-11-15

### Added

- `WsRegistrationRejectedEventSchema` (`registration_rejected`: `code`, `message`, `retry_after_ms` nullable) in `WsClientEventSchema`, the SDK-side event for a refused direct-node `node.register`.

## [12.10.0] - 2026-11-15

### Added

- `FleetDeliveryAckMessageSchema`: `up_to_seq` optional, optional `delivery_id` (at least one; `delivery_id` wins), moved beside `FleetDeliveryAcceptedMessageSchema` in the outer `FleetBrokerToRelaycastMessageSchema` union.
- `NodeRegisterReplyDataSchema.capabilities` (optional `string[]`; older engines omit it), `NODE_CAPABILITIES` / `NODE_CAPABILITY_DELIVERY_ACCEPTED` / `NODE_CAPABILITY_DELIVERY_ACK_BY_ID` (`delivery.ack.delivery_id`: the per-delivery `delivery.ack` form) / `NodeCapability`.
- `FleetDeliveryAcceptedMessageSchema` (`delivery.accepted`: `agent`, optional `delivery_id` / `up_to_seq`, at least one) in `FleetBrokerToRelaycastMessageSchema`; fixture `delivery.accepted.json`.
- `DeliveryStateSchema` (`queued | delivered | consumed | replied | failed`; `delivered` only with `accepted_at`). `SentDeliverySchema` gains `state`, `accepted_at`, `replied_at`, `reply_message_id`, `error`; `MessageDeliveryReceiptSchema` gains `state`, `accepted_at`, `replied_at`, `reply_message_id`. `SendDmRequestSchema` accepts `reply_to_message_id`; `SendDmRequestSchema` / `PostMessageRequestSchema` accept `wait_ms` (0–2000); `CoreMessagePayloadSchema` and `MessageWithMetaSchema` gain optional `reply_to_message_id`; `PostMessageResponseSchema` is the channel post response with `deliveries` / `deliveries_truncated`.
- `DeliveryRepliedEventSchema` (`delivery.replied`: `delivery_id`, `message_id`, recipient `agent_id` / `agent_name`, `status: 'replied'`, `reply_message_id`, `at`) in `ServerEventSchema`, `WsClientEventSchema` and `SubscribableEventTypeSchema`; `DeliveryDeliveredEventSchema` gains optional sender-side `accepted`.
- `AgentCardSchema`, `AgentCardMetadataSchema`, `AgentSkillsInputSchema`, `AgentMetadataInputSchema` and the card/skill bound constants. `AgentSkillInputSchema` gains `examples` and length bounds.

### Fixed

- `UpdateAgentRequestSchema` accepts `skills` and `capabilities`, matching the server.
- Realtime message payload schemas retain optional rich blocks, including explicit null and empty arrays.

## [12.8.0] - 2026-11-04

### Added

- `DeliveryAckedEventSchema` (`delivery.acked`: `delivery_id`, `message_id`, recipient `agent_id` / `agent_name`, `status: 'acked'`, `at`), in `ServerEventSchema`, `WsClientEventSchema` and `SubscribableEventTypeSchema`. `DeliveryDeliveredEventSchema` gains optional sender-side `agent_id`, `agent_name`, `status`, `at`.
- `SentDeliverySchema`, `MessageDeliveryReceiptSchema`, `MessageDeliveriesResponseSchema`; `SendDmResponseSchema.delivery` (`{ id, status, expires_at } | null`).

## [12.7.0] - 2026-11-03

### Added

- `ListDeliveriesQuerySchema.wait`: long-poll milliseconds, 0–25000. A blank value fails validation.

## [12.5.0] - 2026-11-01

### Removed

- Removed the `relaycast_server_request_authenticated` server telemetry event.

## [12.3.0] - 2026-10-31

### Added

- `parseCredential`, `credentialKind`, `credentialFamily`, `credentialWorkspaceId`, `isWorkspaceKey`, `isObserverToken`, `maskCredential` and `redactCredentials` (literal replacement text; finds credentials glued to surrounding text): the one classifier of credential shape for both families (legacy `*_live_*` and `ar_<kind>_<wsid>_<tag>_<secret><crc>`, checksum included), used by the engine and clients.
- `encodeArCredential`, `encodeArWorkspaceId`, `isArWorkspaceId`, `base62Encode` / `base62Decode`, `crc32`, and the `ar_` registry: `AR_KIND_CODES`, `AR_RESERVED_SERVICE_CODES` (`au`, for RelayAuth's `ar_au_<kind>_…`) and the segment lengths.
- `relaycast_server_request_authenticated` telemetry event (`workspace_id`, `credential_family`, `credential_kind`).

## [12.0.0] - 2026-10-27

### Removed

- `WorkspaceSchema.plan`.

## [11.1.0] - 2026-10-27

### Added

- Workspace `plan` accepts `trial`.

## [10.6.1] - 2026-10-18

### Fixed

- `CliTypeSchema`, `CliType`, and `SpawnAgentRequest` now accept `muse` and `devin`, alongside existing `opencode` and `grok` values.

## [10.6.0] - 2026-10-18

### Added

- `WorkspaceSchema.plan` accepts `connect` and `selfhost` (the self-host default, which the schema previously rejected).
- `RotateWorkspaceKeyRequest` / `RotateWorkspaceKeyResponse` wire schemas and the `relaycast_server_workspace_key_rotated` telemetry event.

## [10.5.0] - 2026-10-16

### Added

- `DeliveryFailedEvent.reason` preserves server rejection reasons such as `recipient_offline` and `depth_cap` for SDK event handlers.

## [10.4.0] - 2026-10-13

### Added

- `Agent.origin_node_id`: the node that registered an agent (agent detail only).

## [10.1.1] - 2026-10-12

### Added

- `MessageWithMeta.agent_address` and `SessionMessage.agent_address` are optional. Each is present when the server recorded the sender's `agent@machine` address, including on thread replies, and omitted when the sender has no location node. Session replay parsing keeps a recorded address.

## [10.0.0] - 2026-10-11

### Changed

- `AgentListQuerySchema` accepts `status: online | offline | away | active | idle | blocked | waiting | all` and optional boolean `include_stale` / `include_metadata` fields. HTTP encodes those flags as `0` or `1`; omitted flags use recent discovery and include metadata.

## [9.2.0] - 2026-10-09

### Added

- `DeliveryMessageSchema.attachments` (optional `FileAttachment[]`).

## [9.1.0] - 2026-10-08

### Added

- Subscriptions and HTTP push node auth support selecting the Standard Webhooks signature scheme.
- Webhook delivery types expose durable delivery status and replay responses.

## [9.0.0] - 2026-10-06

### Added

- `ServerTelemetryRequiredProperty<E>` exposes the properties `parseInternalTelemetryEvent` requires for each server telemetry event.

### Fixed

- `WebhookSchema` and `Webhook` include required `workspace_id`, `channel_id`, and `channel_name` plus optional nullable `created_by`; manually constructed webhook values must include the required identity fields.

## [8.16.0] - 2026-10-01

### Added

- Workspace create/update requests accept public JSON metadata validated by `WorkspaceMetadataSchema` (16 KiB, 100 top-level keys, 128 Unicode code points per key, eight nested object/array levels below the root; secret-like keys rejected).

## [8.15.0] - 2026-10-01

### Added

- `internalTelemetryEventSchema` accepts optional `groups`, `set_once` and `process_person_profile`; `TelemetrySenderProperties`, `TelemetryGroups` and `TelemetryPersonSetOnce` describe them.

## [8.14.0] - 2026-09-30

### Added

- Opted-in node-provider `action.invoke` frames may carry authenticated `caller_id` and `caller_name` provenance; exported metadata constants identify protocol version `v1`.

## [8.13.0] - 2026-09-25

### Added

- `AgentSchema.address` and `CoreMessagePayloadSchema.agent_address` (optional) for `agent@machine` addressing.

## [8.12.0] - 2026-09-24

### Added

- `MessageCreatedEvent` accepts the server-provided `created_at` timestamp used to keep replayed realtime messages in persisted creation order.

## [8.11.0] - 2026-09-17

### Added

- Add task action capability mode, correlated execution metadata, action.accept, and fenced final/interim result validation.

## [8.9.0] - 2026-09-11

### Added

- Authenticated node registration replies identify the server admission contract so brokers can verify create-only provider binding, channel isolation, and guarded identity cleanup before spawning.

## [8.7.0] - 2026-09-09

### Added

- `CreateAgentRequest.auto_join_general` allows explicit agent isolation from the default channel.

## [8.6.0] - 2026-09-09

### Changed

- Workspace creation responses support the same API-key recovery contract for anonymous bootstrap idempotency replays.

## [8.5.0] - 2026-09-06

### Added

- `ReleaseAgentRequest` accepts an optional lowercase SHA-256 `expected_token_hash` generation guard.

## [8.4.0] - 2026-09-05

### Changed

- `CreateWorkspaceResponse` now requires the `api_key` returned by workspace creation and authenticated idempotent replays.

## [8.3.0] - 2026-09-02

### Added

- `NODE_DELIVER_FRAME_EVENT_TYPES`, `NodeFrameKindSchema`, `isNodeDeliverFrameEventType`, and `nodeFrameKindFor` declare which event types nodes receive on the `deliver` frame (`message.created` and `thread.reply` durably; `message.read`, `message.reacted`, and the caller-addressed `action.completed`/`action.failed`/`action.denied`/`agent.exited`/`node.status.*` notifications best-effort); every other type travels as `context.update`.

## [8.2.0] - 2026-08-21

### Added

- Workspace schemas define creation provenance and internal/external/unknown usage classification.

## [8.1.0] - 2026-08-19

### Added

- `node.register` accepts placement-safe `repo_keys` and rejects path-shaped repository keys and tags. Keys are `owner/name` only; filesystem paths, UNC shares, clone URLs, and `.`/`..` segments are refused.

## [8.0.7] - 2026-08-19

### Added

- Added effective message-retention and session replay result schemas, including retained, partial, aged-out, and unknown availability.

## [8.0.6] - 2026-08-18

### Added

- Workspace creation and response schemas expose explicit expiry fields.

## [8.0.1] - 2026-08-14

### Added

- Declare the server audit event emitted after a legacy agent identity is claimed.

## [8.0.0] - 2026-08-10

### Added

- Direct-message requests accept structured `data`, and DM payloads expose the resulting public `metadata`.

## [7.0.0] - 2026-08-07

### Changed

- `node.heartbeat.load` may be absent or null when capacity utilization is unreported; `load_reported: true` explicitly identifies a numeric `[0,1]` value as a measurement while legacy placeholder numbers remain accepted but untrusted.

## [6.3.0] - 2026-07-28

### Added

- `SERVER_TELEMETRY_EVENTS` and `ServerTelemetryEventName` gain the 14 `relaycast_server_*` names the engine emits for actions, routing, the agent directory, channel mute/unmute, and inbound Relayfile delivery; `parseInternalTelemetryEvent` previously rejected them as unknown.

### Fixed

- Corrected the `fleet-wire/deliver.json` fixture payload to the `{type, data}` shape `buildDeliverPayload` emits, replacing the stale flat `{channel, text, sender, ...}` sample.

## [6.2.0] - 2026-07-17

### Added

- `AgentExitedEventSchema`, `NodeStatusOnlineEventSchema`, and `NodeStatusOfflineEventSchema` added to `ServerEventSchema` / `WsClientEventSchema`, and `agent.exited` / `node.status.online` / `node.status.offline` added to `SubscribableEventTypeSchema` so webhooks can subscribe to them.

## [6.0.3] - 2026-07-12

### Added

- `FLEET_DELIVERY_CURSOR_CAPABILITY` and optional `AgentRegisterReplyData.delivery_ack_seq` define the negotiated broker-restart cursor handshake while retaining the legacy reply shape.

## [4.0.0] - 2026-06-15

### Breaking Changes

- `DeliveryStatus` reworked for the durable mailbox / fleet location routing.
  The enum changed from `['accepted', 'delivered', 'deferred', 'failed']` to
  `['queued', 'delivered', 'acked', 'failed', 'dead_lettered']`:
  - `accepted` and `deferred` are **removed** — a row awaiting handling is now
    `queued`.
  - `acked` and `dead_lettered` are **added** — `acked` is the terminal success
    state; `dead_lettered` is the terminal TTL-expiry state.
  - `delivered` **changed meaning**: it now means "sent to the current location,
    awaiting cumulative ack", not the previous terminal-success meaning (that is
    now `acked`).

  | Old value   | New value | Notes                                  |
  | ----------- | --------- | -------------------------------------- |
  | `accepted`  | `queued`  | awaiting handling                      |
  | `deferred`  | `queued`  | retry windows tracked via `available_at` |
  | `delivered` | `acked`   | previous terminal success → `acked`    |
  | `delivered` | `delivered` | new meaning: sent, awaiting ack      |
  | `failed`    | `failed`  | unchanged                              |
  | —           | `dead_lettered` | new: TTL-expiry terminal failure |

  The engine migration (`0019_fleet_mailbox`) rewrites existing rows
  (`accepted`/`deferred` → `queued`, prior `delivered` → `acked`), so consumers
  reading `/v1/deliveries` see the new values after the engine deploys
  **regardless of the per-workspace fleet flag**. Code that matched on
  `accepted`/`deferred`, or treated `delivered` as terminal, must update.

### Added

- `DeliverySchema` gains fleet location and lifecycle fields: `seq`,
  `location_type`, `location_node_id`, `expires_at`, `delivered_at`, `acked_at`,
  and `dead_lettered_at`.
- `fleet-wire.ts` — the fleet node-control wire protocol, exported from the
  package root. Discriminated-union schemas/types for the node ↔ engine control
  channel: `node.register`/`heartbeat`/`deregister`, `agent.register`/`deregister`,
  `delivery.ack`, `action.invoke`/`action.result`, `inventory.sync`, `deliver`,
  `ping`, and the `reply`/`error` correlation frames, plus `FleetCapability`
  (`{ name, kind?, metadata? }`), `FleetWireJsonValue`, and
  `AgentRegisterReplyData` (`{ agent_id, token, name?, delivery_ack_seq? }`). Field casing is
  snake_case throughout.

## [3.1.1]

### Added

- Baseline: first release tracked in this changelog.
