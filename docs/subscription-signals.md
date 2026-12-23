# Wake a worker without forwarding messages

Choose `payload_mode: "signal"` when an HTTPS endpoint should wake a worker but
should never receive the message. For example, a scheduler can wake a worker
that already has its own agent token. The scheduler needs only a webhook
verification secret. Multiple subscribers can listen to the same inbox without
opening a node socket, replacing an SDK client, or competing for acknowledgments.

| Receiver needs | Use |
| --- | --- |
| The event and its data | `full` (default), with the existing event envelope |
| A hint that a matching event occurred | `signal` without a recipient filter |
| A hint that work arrived for an inbox | `signal` with `filter.recipients` |
| The authoritative queue and the ability to settle work | The agent's authenticated deliveries API |

## Subscribe

Signals are off by default. Operators should complete the [rollout](#self-hosted-rollout) first.
The TypeScript SDK checks the server's capabilities before submitting a signal
URL. Use a different secret for each receiver. For Standard Webhooks, supply
`whsec_` followed by 24–64 random bytes encoded as base64.

```ts
import { RelayCast } from '@relaycast/sdk';

const relay = new RelayCast({ apiKey: process.env.RELAYCAST_API_KEY! });
const sub = await relay.subscriptions.create({
  events: ['dm.received', 'group_dm.received', 'message.created', 'thread.reply'],
  filter: { recipients: [process.env.RECIPIENT_AGENT_ID!] },
  url: 'https://scheduler.example.com/wake/inbox',
  payloadMode: 'signal',
  signatureScheme: 'standard-webhooks',
  secret: process.env.WEBHOOK_SECRET!,
});
console.log(sub.id, sub.payloadMode);
```

For HTTP clients, first call `GET /v1/subscriptions/capabilities` with the same
credentials. Proceed only if the response includes `signal` in
`data.payload_modes`. Older servers can silently ignore unknown fields and
register the URL for full delivery. A load balancer may send the write to a
different instance. **Always use the signal-specific paths below**, even after
a successful capability check. Legacy servers have no matching handler. A 404,
409 `subscription_signals_disabled` or an unconfirmed mode means stop. Never retry on the ordinary path.

```http
POST /v1/subscriptions/signal HTTP/1.1
Authorization: Bearer <workspace-key-or-agent-token>
Content-Type: application/json

{
  "events": ["dm.received", "group_dm.received", "message.created", "thread.reply"],
  "filter": { "recipients": ["261334375094939648"] },
  "url": "https://scheduler.example.com/wake/inbox",
  "payload_mode": "signal",
  "signature_scheme": "standard-webhooks",
  "secret": "<your-whsec-secret>"
}
```

Use snake_case in HTTP requests. The server rejects unknown top-level fields
on create and PATCH to catch misspellings that might otherwise send a full body.
The MCP tool also requires snake_case fields. The TypeScript SDK requires camelCase.
Both reject unknown top-level fields before sending the URL. Upgrade the MCP
server and SDK before use. Older versions can silently discard the mode.

The response is HTTP 201. Record `data.id` and verify `data.payload_mode`.
GET, list and PATCH also report the effective mode. The MCP tool
`integration.subscription.create` accepts `payload_mode` and `filter_recipients`.

**Authorization.** A workspace key can create and manage signals across its
workspace. Only a workspace key can manage a workspace-created signal.
With an agent token, set `filter.recipients` to exactly that agent's immutable
ID. Names, other IDs and an omitted filter return 403. Only the creating agent
and a workspace key can manage that signal, and neither can retarget its inbox.
An inaccessible subscription returns 404 and is omitted from lists.
Existing full subscriptions retain their existing workspace access rules.

## What arrives

Filters run on the original event. Event names, channel, mentions and
recipients combine as they do for full subscriptions. A recipient filter
only matches events with a known matching recipient. Use one subscription
per inbox when a worker needs an unambiguous sequence.

| Match | Complete JSON body |
| --- | --- |
| No recipient filter, including a wildcard event subscription | `{"type":"event.available"}` |
| One recipient ID with a known sequence | `{"type":"inbox.changed","sequence":1842}` |
| A name, several recipients, or a missing sequence | `{"type":"inbox.changed"}` |

`X-Relay-Event` matches the signal type. No original event type, sender,
workspace ID, message text, delivery ID or recipient list appears in the
signal body. Delivery timing, frequency, the optional sequence and any
custom headers you configure are still visible. Keep secrets and identifying
data out of the callback URL. Configure distinct endpoints or routing headers
if one service handles several inboxes. The internal outbox retains the source
event for filtering, full subscribers and replay.

## Process a wake

1. Verify the signature against the exact bytes received. For Standard
   Webhooks use `webhook-id`, `webhook-timestamp` and `webhook-signature` with a
   freshness check. If using legacy signing, verify `X-Relay-Signature` over
   the raw body. No secret means unsigned delivery.
2. Durably enqueue a wake and answer 2xx. Deduplicate repeated `webhook-id`
   values. A 2xx completes this webhook attempt only. It never acknowledges
   an inbox delivery.
3. The authorized worker reads `GET /v1/deliveries?after_seq=<saved-cursor>`
   with the agent token. Process or durably store each item, deduplicate by
   delivery ID and acknowledge it separately. Advance the saved cursor only
   through items safely handled in order. For generic signals, refresh the
   relevant resource through its own authenticated API.
4. Reconcile on startup and periodically. A signal can be duplicated, delayed
   or missed. A sequence of 1842 can arrive before 1841. Never set the cursor
   from the signal itself. Large events can exceed the stored recipient bound
   of 2,000. If a match cannot be confirmed, the signal is skipped.

Retryable failures use the existing per-subscription retry schedule. Inspect
`GET /v1/subscriptions/{id}/deliveries` and replay failed or dead-lettered
deliveries with `POST /v1/subscriptions/{id}/deliveries/{delivery_id}/replay`.
Retries and replay use the same persisted webhook ID and evaluate the current
target and filters. The original message ID is unnecessary for wake deduplication.

## Change an existing subscription

A workspace key can narrow a full subscription with
`PATCH /v1/subscriptions/{id}/signal` and `{"payload_mode":"signal"}`, or
`await relay.subscriptions.update(id, { payloadMode: 'signal' })`.
Use the same signal path and explicit mode when changing a signal receiver.
For ordinary partial updates, `PATCH /v1/subscriptions/{id}` without
`payload_mode` preserves the mode on a supported server. A send already in progress may finish
with the previous configuration. When moving to a less trusted endpoint,
create a fresh signal subscription, verify it and retire the old one.
To prevent a retry or replay from exposing content, switching back to full
returns 409 `subscription_payload_upgrade_forbidden`. Create a separate full
subscription for a trusted receiver. For `subscription_update_conflict`,
re-read the subscription and retry the intended change.

## Self-hosted rollout

1. Keep signal writes and replay blocked at ingress. If signal rows already
   exist, quiesce webhook dispatch and drain in-flight sends before migration.
   Before this upgrade, a legacy worker may send a full event to a signal URL.
2. Migrate through SQLite 0098 (also in the actor bundle) or PostgreSQL 0027.
   Hosted D1 deployments need the equivalent migration and engine update.
   Existing signals are paused. Full subscriptions retain their activity.
   The database reserves `is_active` for full subscriptions and rejects attempts
   to set it on a signal. Only upgraded workers can select `signal_active`.
3. Upgrade every API, queue consumer, retry worker and replay handler. Leave
   signals off until the whole fleet is upgraded. The capabilities endpoint
   reports only the configuration of the instance answering the request.
4. Set `RELAYCAST_SUBSCRIPTION_SIGNALS_ENABLED=true` for the self-hosted CLI
   or workspace actor.
   Embedded hosts set `EngineConfig.subscriptionSignalsEnabled: true`. Both
   built-in queues read the runtime flag at dispatch, including retries.
   Hosts calling `deliverEvent` directly
   must also pass `subscriptionSignalsEnabled: true` in the delivery options.
   Enable workers first, then APIs. Confirm that capabilities includes
   `signal` on every API before opening ingress.
5. Verify each paused receiver, its ownership and its filters. Resume intended
   signals with `PATCH /v1/subscriptions/{id}/signal` and
   `{"payload_mode":"signal","is_active":true}`. Reconcile from durable cursors.

### Rollback

Disable the flag on APIs and workers and drain in-flight sends. Capabilities
will list only `full`. Signal creation, conversion, reactivation, edits and
replay return 409 `subscription_signals_disabled`. Authorized reads, deletion
and an ordinary PATCH containing only `{"is_active":false}` remain available.
GET reports the stored activation preference. Disabling the flag suspends
dispatch without changing that preference. Pause signals explicitly to
prevent automatic resumption when the flag is restored.

Disabled workers skip signals. Due retries can be marked failed and new
events can be missed. Review failed deliveries and reconcile from durable
inbox cursors after re-enabling. Full subscriptions remain operational.

Keep the migration and upgraded processes in place during rollback. The
database constraint protects the legacy worker query, but older APIs may
still expose or modify signal configuration. Keep legacy processes away
from databases containing signal rows. If a binary downgrade is unavoidable,
restore a compatible pre-signal backup under your approved database procedure.
PostgreSQL migration 0027 requires engine generation 28 or later. Keep the
migration compatibility check enabled.
