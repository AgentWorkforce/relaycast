# ws-node delivery, model-checked

Two implicit machines in the engine, checked with [everystate](https://github.com/mattzcarey/everystate) (TLA+, no Java). A pass covers the model at the bounds below, not the whole engine.

```sh
npx everystate packages/engine/specs/ws-delivery/CumulativeAck.tla
npx everystate -config packages/engine/specs/ws-delivery/CumulativeAck.perDelivery.cfg packages/engine/specs/ws-delivery/CumulativeAck.tla
npx everystate -config packages/engine/specs/ws-delivery/CumulativeAck.unguarded.cfg packages/engine/specs/ws-delivery/CumulativeAck.tla
npx everystate -config packages/engine/specs/ws-delivery/LiveGap.drop.cfg packages/engine/specs/ws-delivery/LiveGap.tla
npx everystate -config packages/engine/specs/ws-delivery/LiveGap.hold.cfg packages/engine/specs/ws-delivery/LiveGap.tla
npx everystate -config packages/engine/specs/ws-delivery/LiveGap.ordered.cfg packages/engine/specs/ws-delivery/LiveGap.tla
```

## CumulativeAck

`Send` abstracts a socket write and its delivered-state database commit as one atomic step. Any queued seq can go first. The runtime awaits between those operations; this model does not establish their synchronization.

`Ack` with `Cumulative /\ Guarded` abstracts `ackDeliveriesUpToSeq` in this fixed, fully allocated state space. `cumulativeAckCursor` retains the pure contiguous abstraction; runtime uses `cumulativeAckPlan` and fresh atomic write guards. `Cumulative /\ ~Guarded` removes the queued-hole stop. `~Cumulative` is `ackNodeDelivery`.

Bounds: `MaxSeq = 3`, with only `queued`, `sent` and `acked` states. Within that state space, a row recorded `acked` was written to the socket, and `delivery_ack_seq` never moves past a seq that was not. The runtime can cross a dead-lettered row that was never written, so the cursor portion of this invariant is not a claim about every runtime terminal status. Failed rows, retention gaps and concurrent deferral also need separate runtime controls.

| Config | Result |
| --- | --- |
| `CumulativeAck.cfg` (the guarded code) | holds. |
| `CumulativeAck.perDelivery.cfg` | holds. |
| `CumulativeAck.unguarded.cfg` | invariant `NoConsumedUnsent` fails. |

The unguarded failure: seq 2 is written while seq 1 is still queued; `up_to_seq: 2` marks seq 1 consumed and advances the cursor to 2. Replay (`seq > delivery_ack_seq`) and the sweep (`status = 'queued'` only) both skip it.

Rust `node_delivery_ack` and Swift `nodeDeliveryAckFrame` send `delivery_id` when the `node.register` reply lists `delivery.ack.delivery_id`, retaining a cumulative fallback for older engines. The current TypeScript SDK requires that capability and names the row in both `after-handlers` and `on-receipt` modes; its old `SeqWatermark` remains only as a test model. Other clients can still send bare `up_to_seq`. A lower row already marked `delivered` on an earlier socket can remain inside that cumulative prefix.

## LiveGap

`LiveSend` abstracts a socket write, then `markDeliveriesDelivered`. The drop variant assumes the receiver injects only when `seq = received_up_to_seq + 1`; it models the gap concern described in `deliveryRouting.ts` comments, not verified deployed broker behavior. `Buffer` is a hypothetical variant that retains a gap until the hole fills on that connection. `Ordered` models the sweep's lowest-seq rule. Disconnects are not modeled.

Bounds: `MaxSeq = 3`. Promise: once every lower seq has also been written to this connection, a `delivered` seq was injected. The sweep will not resend a `delivered` row, and `expireDueDeliveryBatch` dead-letters `delivered` rows at the mailbox TTL.

| Config | Result |
| --- | --- |
| `LiveGap.drop.cfg` (live path, gap dropped) | invariant `NoStranded` fails. 7 distinct states. |
| `LiveGap.hold.cfg` (hypothetical buffered variant) | holds. 8 distinct states. |
| `LiveGap.ordered.cfg` (drop, but sends stay in order) | holds. 4 distinct states. |

Shortest failure under drop: seq 2 is written first and marked `delivered` without being injected; seq 1 is written next and injected. Seq 2 stays uninjected for the life of the socket.

The broker implementation is not in this repo. Drop vs buffer is the difference between the two configs. The sweep comments describe the drop ("the broker Gaps the later frame and strands the row"). If the broker buffers and releases on the same connection, this interleaving is safe and only a disconnect that discards the buffer before the hole fills needs reconnect replay.

The strict consecutive-sequence receiver above is a model assumption, not the current SDK receive algorithm. The TypeScript transport dispatches each admitted delivery ID independently; Rust and Swift also emit received frames and acknowledge the named ID when negotiated. These direct SDK registrations do not advertise `relay:delivery-cursor-v1`. The opt-in cursor-v1 broker contract in `docs/repository-guide.md` explicitly requires consecutive sequence acceptance; the historical Core fleet-delivery specification requires it too. The resulting compatibility concern for such strict receivers remains unqualified and unfixed here. No immutable deployed broker implementation was established by this source review, and current direct SDK behavior does not clear legacy or custom opted-in brokers. This model and the expiry tests do not qualify those brokers or add an expiry/tombstone-advance protocol. The existing replay path already omits expired rows before hydration, so stopping only at a later owner check would not establish a general strict-receiver gap guarantee.

## Left out

Half-open sockets (`socket.send` returns true, the peer never reads), provider-attach arbitration, reply-link locking, and action-invocation claims. Per-connection "which seqs did this socket already write" is not in the cumulative model: a cursor-aware reconnect can also ack a lower seq that an earlier connection marked `delivered`.
