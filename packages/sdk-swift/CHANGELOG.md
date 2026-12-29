# Changelog

All notable changes to `relaycast-swift` will be documented in this file.

See the [root changelog](../../CHANGELOG.md) for cross-package release highlights.

## [Unreleased]

## [15.2.2] - 2026-12-29

### Fixed

- `WsClient` no longer resets `reconnectAttempt` or emits `.open` before the WebSocket handshake succeeds, guards scheduled reconnects against `Task.isCancelled` and `closed` so `disconnect()` cannot reopen the socket, and protects `options`/`reconnectAttempt` accesses under `lock`.
- `HttpClient` rethrows `CancellationError` immediately without retrying, honors `Retry-After` on both `429` and `503` responses with a 60s upper cap, and creates `JSONEncoder`/`JSONDecoder` per operation instead of sharing non-`Sendable` instances.
- Clarified in `Package.swift` and `README.md` that the root `Package.swift` is the sole SwiftPM manifest.

## [15.0.0] - 2026-12-21

### Added

- `AgentClient.dmGuarded` sends an expected recipient ID through the distinct guarded DM endpoint.

## [14.0.0] - 2026-12-16

### Breaking Changes

- Agent sockets require `delivery.ack.delivery_id` (engine 12.10.0+). An incompatible registration reports an error and stops reconnecting. Acknowledgements follow matching synchronous callbacks and cover only the named message.

## [13.0.0] - 2026-12-07

### Added

- Support the purpose-specific `credential-intake:read` observer scope. This adds a public enum case; downstream exhaustive switches must handle it or include an appropriate fallback.

### Fixed

- A node WebSocket client sends `delivery.ack { delivery_id }` after the `node.register` reply lists `delivery.ack.delivery_id`. Older engines, and frames with no `delivery_id`, still get `delivery.ack { up_to_seq }`.
- Reconnect races no longer let an old connection disrupt the replacement connection's delivery acknowledgements.

## [12.7.0] - 2026-11-03

### Added

- `ListDeliveriesOptions.waitMs` long-polls `GET /v1/deliveries?wait=`.

## [12.3.0] - 2026-10-31

### Added

- `relay.credentials.upgrade(_:)`: exchange a legacy credential (this client's key, or the one given) for the `ar_` credential of the same principal through `POST /v1/credentials/upgrade`; returns `CredentialUpgradeResponse`.

## [12.0.0] - 2026-10-27

### Removed

- `Workspace.plan`; servers no longer return it.

### Fixed

- `ActionInvocation` decodes hosted records keyed by `invocation_id` (a plain `id` still decodes) and keeps `id` as a deprecated alias of `invocationId`, so polling or completing an invocation no longer fails as an invalid API response. `completed_at` and nonnegative `duration_ms` are included.

## [10.0.2] - 2026-10-11

### Fixed

- `allDMConversations()` follows bounded server cursors and still returns the complete conversation array, with a malformed-cursor progress guard.

## [9.0.0] - 2026-10-06

### Added

- `CreateNodeRequest.machineId` and `nodes.create(request, currentToken:idempotencyKey:)` support machine-aware enrollment and recoverable rotation without placing credentials in JSON; unkeyed creates are never replayed after an ambiguous failure.

### Changed

- Automatic retries default to idempotent HTTP methods or requests carrying an idempotency key; unkeyed `POST` and `PATCH` requests are sent once unless a caller explicitly enables retries.

## [8.16.0] - 2026-10-01

### Added

- Workspace creation accepts arbitrary JSON metadata, and updates shallow merge metadata with top-level null values deleting keys.

## [7.0.0] - 2026-08-07

### Changed

- `NodeRosterEntry.load` is optional; provider and direct-agent heartbeats no longer label placeholder utilization as measured.

## [6.1.0] - 2026-07-16

### Fixed

- Allowed agent models to decode the hosted lifecycle statuses used during realtime connection setup.

## [6.0.0] - 2026-07-09

### Added

- Added `NodeProvider` support for hosting agents and node-scoped actions from Swift.

## [0.1.0]

### Added

- Added initial SwiftPM package.
- Added `RelayCast`, `AgentClient`, `HttpClient`, `WsClient`, core models, realtime event helpers,
  retrying REST requests, origin/harness headers, idempotency headers, and snake_case JSON wire
  encoding.
- Added focused unit tests for headers, casing, retries, API errors, high-level registration, and
  agent message sends.
