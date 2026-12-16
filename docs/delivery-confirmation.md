# Delivery confirmation

Trustworthy, bounded confirmation that a message reached the software on the
other side — not just a socket — with one sender-facing state vocabulary, a
short wait budget on the send, and a later status route.

## Design findings (what existed, what changed)

Before this change the delivery row had three signals:

| Stored `status` | Set by | What it proved |
| --- | --- | --- |
| `queued` | the send's admission write | the row exists; delivery continues |
| `delivered` | `markDeliveriesDelivered` after `nodeConnections.sendToProvider` returned `true` (a ws socket write accepted by the host) or an `http_push` 2xx | for ws: the host wrote bytes to a socket. Nothing about the receiver. |
| `acked` | `POST /v1/deliveries/:id/ack`, `POST /v1/messages/:id/read`, node `delivery.ack` by ID or cumulative sequence, `http_push` `on_2xx` / `response` ack modes | the recipient acknowledged |

Agent SDKs acknowledge one delivery by ID. If Bob gets message 2 first after
a reconnect, his receipt leaves message 1 available for replay. A message with
no matching listener stays pending. Register listeners before connecting.

| Client | When it acknowledges |
| --- | --- |
| TypeScript, default | All matching handlers and the promises they return succeed. |
| TypeScript, `on-receipt` | Dispatch to a matching handler starts. |
| Rust | The SDK hands the event to a subscribed raw or typed channel. The application may still lag behind. |
| Swift | The matching synchronous callbacks return. Tasks they start may still be running. |

**What the hosted NodeDO does with inbound frames.** relaycast-cloud's
`NodeDO.webSocketMessage` hands the raw frame string to the engine's
`handleNodeControlMessage` (`@relaycast/engine/node-control`). The worker
parses it only to recover a request id for error correlation and to recognise
a heartbeat (`parseFleetBrokerToRelaycastMessage` inside a `try`); an unknown
type is not rejected by the worker. So a new frame type is handled by adding
it to `FleetBrokerToRelaycastMessageSchema` (`@relaycast/types`) and to the
engine's `handleNodeControlMessage` switch — which this change does — and the
hosted gateway picks it up when it bumps engine + types. `fleet/wire.ts` in
the cloud repo only holds outbound (relaycast → broker) types. The cloud repo
must also copy migration `0081_delivery_confirmation.sql` into its
`src/db/migrations/` (its CLAUDE.md lockstep rule).

Decisions:

- **Acceptance is the only `delivered`.** `accepted_at` is stamped by
  `delivery.accepted` or an `http_push` 2xx (the receiving server's own
  answer). A ws socket write still moves the raw `status` to `delivered`
  (compatibility with #620 consumers) and still emits the sender's
  `delivery.delivered`, but with `accepted: false`, and the derived `state`
  stays `queued`: only `accepted: true` / `accepted_at` means the client has
  it. The SDK sends the acceptance only after an application-supplied
  persistence hook stored the frame; a client with no durable inbox sends
  nothing and is reported `queued` → `consumed`, never `delivered`.
- **`delivery.ack` stays the consumed signal**, stored as `acked`, exposed as
  `state: consumed`. An ack also stamps `accepted_at` if the receiver never
  sent the acceptance (consumed implies held).
- **`replied` is explicit correlation only.** A DM names what it answers
  with `reply_to_message_id` (verified: the recipient's own message, in that
  conversation, else `400 invalid_request`); a thread reply answers its
  parent. Exactly that message's delivery to the replier is marked, in the
  same atomic write as the reply message (a crash after the send cannot lose
  the mark; only the sender's `delivery.replied` is sent afterwards). Nothing
  is inferred from conversation order (the earlier draft's "mark every
  unanswered DM" heuristic was dropped entirely), and a row still raw
  `queued` (it may already be in flight: a reconnect-replay page is written
  before the engine marks it delivered) keeps the reply as a pending link and
  still reads `queued`; the row's move to delivered / consumed applies it in the same write,
  stamping `replied_at` then, and the sender hears `delivery.replied` after
  that `delivery.delivered` / `delivery.acked`; a row that fails or expires is
  never marked. The correlation is stored on the reply
  (`messages.reply_to_message_id`, exposed on message and DM history
  responses).
- **`wait_ms` waits for acceptance or better** (`state` past `queued`:
  delivered, consumed, replied, failed), never for a socket write: a legacy
  receiver that sends no `delivery.accepted` runs the budget out and the
  response says `state: queued` (raw `status: delivered`, `accepted_at:
  null`). A reply that lands during the wait answers it with `replied`.
- **`client_message_id` was not added.** `messages` has no dedicated column
  for a caller-supplied id (only `metadata` JSON and the deliveries'
  `idempotency_key`), and the brief rules out a second migration for it.
  `Idempotency-Key` on the send is the dedupe handle; the response's
  `message.id` + `delivery.id` are the lookup keys for
  `GET /v1/messages/:id/deliveries`.

## State vocabulary (sender-facing)

`state` is derived from the row on every read; `status` is the stored enum.

| `state` | Derived from | Meaning |
| --- | --- | --- |
| `failed` | `status` in `failed`, `dead_lettered` | not delivered; `error` says why |
| `replied` | `replied_at` set | the recipient explicitly answered it: a DM with `reply_to_message_id`, or a thread reply (`reply_message_id`) |
| `consumed` | `status = acked` | the recipient acknowledged (REST ack or read, node `delivery.ack`, `http_push` ack modes) |
| `delivered` | `accepted_at` set | the receiving software durably holds it (`delivery.accepted`, or an `http_push` 2xx) |
| `queued` | otherwise — including raw `status = delivered` with `accepted_at: null` | the row exists; delivery continues. A host-side socket write is not a receipt |

Carried on: `POST /v1/dm` → `delivery`, `POST /v1/channels/:name/messages` →
`deliveries[]` (`{ id, agent_id, status, state, accepted_at, replied_at, reply_message_id, error, expires_at }`),
`GET /v1/messages/:id/deliveries` → `deliveries[]` (adds `created_at`,
`delivered_at`, `acked_at`, `replied_at`, `reply_message_id`,
`dead_lettered_at`, `read_at`). `read_at` is `explicit_consume.recorded_at` once
an explicit consume is recorded, else the read receipt's time.

## Wire contract: `delivery.accepted` (broker / SDK → relaycast)

**Definition.** `delivery.accepted` means: *the receiving software holds this
delivery and will process it*, sent before any handler runs. It is not a
socket write (which proves only that bytes left the server) and not
consumption (the later `delivery.ack`).

**Where the durability of the claim comes from.** relaycast keeps the row
unacked and re-delivers it on reconnect until the client's `delivery.ack`,
so a client crash between acceptance and consumption is a re-delivery,
never a loss. A client may therefore send the acceptance once the delivery
is in its durable inbox **or** in an in-process queue that is backed by that
server-side retention. The Relay Desktop spawn node does the latter: it
queues, then acks only after writing the delivery into the agent session.
The TypeScript SDK dispatches synchronously to handlers with no queue, so
it sends the acceptance only behind the `acceptDelivery` persist hook; an
in-memory handler client reports `queued` → `consumed`, never `delivered`.

**Capability gate — never parse versions.** A successful `node.register`
reply lists the inbound frames (and frame forms) the engine understands
beyond the baseline in `data.capabilities` (`string[]`); this engine answers
`"capabilities": ["delivery.accepted", "delivery.ack.delivery_id"]`. Send
`delivery.accepted` only when the reply lists it, and `delivery.ack` with a
`delivery_id` only when the reply lists `delivery.ack.delivery_id`; an older
engine omits the field (or the entry) and would answer either frame with
`error { code: invalid_message }` (its `delivery.ack` is strict and requires
`up_to_seq`). Later frame types get their own entry. Re-read it on every
connection because a reconnect may reach a different engine. With
`autoAcceptDeliveries: true`, the configured `acceptDelivery` hook runs
before dispatch on an admitted connection even if the engine omits
the optional `delivery.accepted` capability.

```json
{"v":1,"type":"reply","id":"r1","ok":true,"data":{"provider":{"name":"default","instance_id":"…"},"accepted_capabilities":[],"capabilities":["delivery.accepted","delivery.ack.delivery_id"],"…":"…"}}
```

Send it only once the delivery is held as defined above (a durable inbox,
or a retention-backed in-process queue — not merely parsed in memory on
the way to a handler) and **before** any handler or model runs. A client
that holds neither must not send it; its deliveries are then reported
`queued` until consumed, which is the truth. Cumulative by `up_to_seq` like `delivery.ack`, or a
single row by `delivery_id`; at least one is required, both may be given.

```json
{"v":1,"type":"delivery.accepted","agent":"bob","delivery_id":"del_01J7FLEET000000000000201","up_to_seq":42}
```

```json
{"v":1,"type":"delivery.accepted","agent":"bob","up_to_seq":42}
```

Effect: every matching row of that agent (hosted by this node and provider)
that is still `queued` or `delivered` and not yet accepted moves to
`delivered` (`delivered_at` set if unset) with `accepted_at = now`. Rows
already acked, failed or dead-lettered are untouched. Repeats are no-ops. The
frame is fire-and-forget (no reply); a malformed one gets the usual
`error { code: invalid_message }`. It is admitted on a superseded socket and
after workspace expiry, like `delivery.ack`.

Then send `delivery.ack` once the delivery was **consumed** — every handler
for it completed — not when it was dispatched.

### TypeScript automatic acknowledgements

Upgrade every self-hosted instance serving node sockets to `@relaycast/engine`
12.10.0 or later before upgrading to the new SDK major. On every connection,
`AgentClient` and node `WsClient` with `autoAckDeliveries: true` require
`delivery.ack.delivery_id` in the successful reply to their own
`node.register`. If it is missing, the SDK emits `registration_rejected`
with code `unsupported_engine_capability`, closes the socket and stops retrying.
After upgrading the engine, restart the client. A raw node `WsClient` with
automatic acknowledgements disabled can register with an older engine.

Both modes send `delivery.ack { agent, delivery_id }` only when a handler
matches. The persistence hook alone can send `delivery.accepted`. The default
`after-handlers` waits for all handlers to succeed. `on-receipt` sends
immediately after dispatch, so a subsequent handler failure can still leave
that individual row acknowledged. A failed persistence hook prevents dispatch
and acknowledgement in both modes. A durable frame without a nonempty ID
stays unhandled and unacknowledged. Ephemeral frames (`seq: 0`) receive no ack.

For example, row 1 can remain unconsumed on a dropped connection and row 2
can arrive first on its replacement. A cumulative ack through 2 can consume
both rows. A named ack for 2 settles only row 2, leaves the recipient's
`delivery_ack_seq` cursor untouched and preserves row 1 for replay.
The engine also accepts cumulative frames from clients that manage their own
cursor. A bare `delivery.ack { agent, up_to_seq }` from the current registered
socket stops consuming rows at a queued or unknown predecessor. A failed row
stays failed and pins the replay cursor, while exact delivered rows above it can
still be acknowledged. Deferring that failure restores its original sequence
for replay. Already acknowledged, dead-lettered and retained-then-pruned
positions can be crossed only within the current durable allocation high-water;
an unallocated future sequence never advances the cursor. These predicates and
the row's read effects are rechecked together in each atomic write. This prefix may
include a row delivered on an earlier socket; it is not proof that every row
was handled by the current connection.

One logical bare ACK binds to the immutable recipient ID at its first scoped
Engine database observation, before the Engine control queue. Hosted internal
retries retain that same admission context; an initially missing recipient stays
unacknowledged. This is not an atomic snapshot of network arrival. A fresh frame
has its own admission, and named ACKs keep their individual delivery-ID semantics.

Durable WebSocket dispatch uses a socket-owner batch port: the owner writes each
frame and commits successful delivered-state transitions before releasing its
cumulative-ACK barrier. Hosted adapters must implement this in the socket-owning
isolate, rather than the calling worker. An older adapter without the port leaves
the work queued. A socket write followed by a failed database mark still has an
uncertain outcome and can be replayed; this does not provide exactly-once delivery.
[Counterexample and proof](design/cumulative-acknowledgements.md)

Intake and handler completion are separate stages. Intake (parse, the
persistence hook, `delivery.accepted`) runs in arrival order and never waits
for handlers; dispatch (handlers, then `delivery.ack`) is ordered per agent.
A slow or hung handler therefore holds only that agent's later handlers and
acks (those rows stay unacked server-side and are replayed on reconnect;
on a new connection they are stored and accepted at once but handled only
after the hung run let go), never the persistence or acceptance of later
frames, and never another agent hosted on the same client.

Sender-side events (workspace stream + the sender's node `context.update`):

```json
{"type":"delivery.delivered","delivery_id":"del_…","message_id":"msg_…","agent_id":"agt_…","agent_name":"bob","conversation_id":"…","status":"delivered","accepted":true,"at":"2026-11-04T04:00:00.000Z"}
{"type":"delivery.acked","delivery_id":"del_…","message_id":"msg_…","agent_id":"agt_…","agent_name":"bob","conversation_id":"…","status":"acked","at":"…"}
{"type":"delivery.replied","delivery_id":"del_…","message_id":"msg_…","agent_id":"agt_…","agent_name":"bob","conversation_id":"…","status":"replied","reply_message_id":"msg_…","at":"…"}
```

Each receipt names the message's DM conversation (`conversation_id`) or, for
a channel post, its channel (`channel_id`, `channel`), so an observer token's
channel and DM filters apply to receipts as they do to the message itself.
Its `agent_id` names the recipient, but observer `agent_ids` and
`created_after` filters match the message's author and creation time, as for
`GET /v1/messages/:id/deliveries`; the live stream carries those beside the
frame (never in it) and `GET /v1/workspace/events` looks them up by
`message_id`, so a receipt whose message cannot be resolved fails closed for
those filters. A receipt with neither (one logged before receipts carried
it, or a DM whose conversation row is gone) reaches only observers admitted to every channel and
every DM; `GET /v1/workspace/events` first looks the context up by
`message_id`, so older receipts keep reaching the observers their message
admits.

`delivery.acked` is sent for every row an ack path moves to `acked`, including
`POST /v1/messages/:id/read`, which consumes the reader's own `queued` or
`delivered` row; a row already settled reports nothing again. A reply the
reader sent while that row was still queued follows as `delivery.replied`.
The acks (`POST /v1/deliveries/:id/ack`, node `delivery.ack` with or without
`up_to_seq`, and the `http_push` ack modes) also stamp `accepted_at` if the
receiver never sent `delivery.accepted`; a read does not, so a row consumed
by a read without an acceptance keeps `accepted_at: null`.

A ws socket write emits `delivery.delivered` with `accepted: false` (kept
for #620 consumers; the row's `state` is still `queued`); the acceptance
then emits a second one with `accepted: true` (unless the acceptance landed
before the host's batch was read, in which case only the accepted one is
sent). Only `accepted: true` means the client has the message.

### Rust and Swift SDKs

Upgrade engines serving agent sockets to 12.10.0 or later first. Both clients
check their own `node.register` reply for `delivery.ack.delivery_id` on every
connection before dispatching early deliveries. An incompatible reply stops
automatic retries. Rust returns an error from `connect` on the first attempt
and reports reconnect errors on the lifecycle stream. Swift reports the error
through `on.error` and `on.permanentlyDisconnected`.

Neither client sends a separate `delivery.accepted` frame. Use
[Rust](../packages/sdk-rust/README.md) or [Swift](../packages/sdk-swift/README.md)
realtime for event notifications. Where a receipt must prove durable storage,
use the delivery API and acknowledge the ID after storing the message.

## Bounded wait on send: `wait_ms`

`POST /v1/dm` and `POST /v1/channels/:name/messages` accept `wait_ms` in the
body or as `?wait_ms=` (body wins), integer 0–2000, default 0 (compat). **1000
is the recommended value**: one acceptance round trip for a live receiver,
short enough to sit inside a tool call.

- The route creates the rows and starts routing as before, then parks on the
  engine's `DeliveryWaiters.waitForDeliveryState` for the named rows (DM: the
  one; channel: the first 50 the response names). Each wake re-reads the rows
  (no transaction is held while parked) and parks again on the ones still
  short. It returns once every row is accepted or settled (consumed, replied,
  failed), or when the budget ends — then with the rows as they stand.
- Wakes come from: `delivery.accepted`, every ack path (including
  `POST /v1/messages/:id/read`), `http_push` 2xx, the
  REST fail route, and the host-side socket write (which re-reads and keeps
  waiting, since it is not an acceptance).
- Every row the wait read also carries `explicit_consume` and `read_at` (its
  `recorded_at`). Both are `null` when no explicit consume was recorded when the
  send answered, including after a legacy ack or read. Both are omitted when the
  row was not read: a send that does not wait, a replay, or a host that cannot
  park. They do not extend the wait: acceptance still ends it, so a consume can
  follow a `null`. Read `GET /v1/messages/:id/deliveries` for the later state.
- Idempotent replays never park and repeat the stored receipt (`queued`).
- Hosts without a `DeliveryWaiters` that can park (the workspace actor; a
  Cloudflare host until its waiter implements `waitForDeliveryState`) answer
  at once; the client falls back to the events or
  `GET /v1/messages/:id/deliveries`.
- `wait_ms` is not part of the idempotency fingerprint.

The TypeScript SDK sends `delivery.accepted` only when all three hold:
`autoAcceptDeliveries: true` (default `false` — set it only when you persist
deliveries durably before handlers run), an `acceptDelivery(delivery)`
persistence hook is configured and has resolved for that frame, and the
`node.register` reply listed the capability. The first two alone make the
hook run before any handler for each valid durable delivery on an admitted
connection. A hook that throws or rejects
stored nothing, so that delivery is neither accepted, dispatched nor acked:
it stays unacked on the server and is re-delivered on reconnect, when the
hook and the handlers run again. Later frames on the connection still flow
(intake is in arrival order; acceptance then uses the per-delivery form
until the gap is re-delivered and persisted).

TypeScript: `agent.dm('bob', text, { waitMs: 1000, replyTo: theirMessageId })`,
`agent.reply(parentId, text)` (thread reply; answers the parent),
`agent.send('#general', text, { waitMs: 1000 })`; read `delivery.state` /
`deliveries[].state`.

## Dedupe

Retries of a send dedupe on `Idempotency-Key` (scope `dm:direct` /
`channel-message:<channel>`, 24 h); the replay carries the same `message.id`
and `delivery.id`, which are the keys for `GET /v1/messages/:id/deliveries`.
Node delivery is at-least-once; the SDK dedupes redelivered frames by
recipient agent and event id (one message delivered to two agents hosted on
the same client is handled and acked once per agent; only a frame whose
handlers succeeded counts as seen, so a re-delivery after a handler failure
reruns the handlers before anything is acked), and `delivery.accepted` /
`delivery.ack` for an already-settled row are no-ops.

## Storage

Migration `0081_delivery_confirmation.sql` adds nullable
`deliveries.accepted_at`, `replied_at`, `reply_message_id` and
`messages.reply_to_message_id` (no backfill, no index: rows are reached
through the delivery's id or the message's deliveries). Reply marking is one
UPDATE on the answered message's delivery to the replier; acceptance
settles a cumulative range in id-indexed pages of 50.

For bare cumulative `delivery.ack`, a page bounds candidate IDs per write, not
the total range cost: cumulative selection scans retained history and each page
rechecks and locks its live predecessor prefix. Total read, memory and lock cost
can grow with retained history; this repair establishes no backlog-size or
latency bound.
