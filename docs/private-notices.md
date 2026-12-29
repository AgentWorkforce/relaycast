# Private system notices

A trusted service can send a short message to one immutable agent ID in a workspace.
The engine selects the reserved `__relay_private_notice__` identity and uses the recipient's
DM mailbox. This bypasses ordinary DM policy only on the protected route. Notices grant
no authority. Keep secrets and sensitive action details behind authenticated lookups.

## Upgrading an existing workspace

If an agent already holds this name (including a case variant), it keeps its credentials
and remains manageable. Notice delivery returns `503 private_notice_unavailable` until
the name is free. Verify the existing agent's identity and migrate its workload before
an operator releases it. Relaycast never adopts it based on its name, type or metadata.

## Provisioning

Node and Docker read `RELAYCAST_NOTICE_SENDERS` or `RELAYCAST_NOTICE_SENDERS_FILE`.
Supply a JSON list with one record per credential, with `workspace_id`, `producer_id`
and `secret`. Use a different random secret for every workspace and producer. Prefix
a base64url-encoded 32-byte random value with `pns_live_`. Keep this file on the
server. Give each service only its own credential. Never reuse the admin secret.

Embedded hosts may supply `EngineConfig.noticeSenders` with `workspaceId`,
`producerId` and `secret`. A gateway can call `parseNoticeSenders` with the JSON and
admin credential, then `authorizeNoticeSender` with the entries, workspace ID and
Authorization header before forwarding to the engine. Rotate by adding another secret
under the same producer ID, switching the writer, then removing the old secret.

The route is disabled by default. A separately configured admin can inspect
`GET /internal/capabilities` for `private_notices.version` equal to 1. This indicates
host support. Each workspace needs its own entry.

## Sending and retrying

POST to `/internal/workspaces/{id}/notices` with a bearer credential, JSON content type
and a stable `Idempotency-Key` of 1–256 visible ASCII characters without spaces.
The request is limited to 16 KiB and 600 attempts per minute per producer and workspace.

```json
{"recipient_agent_id":"12345","text":"Your export is ready. Open your inbox to review it."}
```

A 201 receipt contains `data.message_id` and `data.delivery_id`. A null delivery ID
means mailbox admission declined the delivery. Preserve the same route, recipient, key
and text across retries for less than 24 hours from the first attempt. Changed payloads
conflict. The historical approval endpoint uses a separate identity and deduplication
scope. Finish existing retries there. Never fall back between the two endpoints.
