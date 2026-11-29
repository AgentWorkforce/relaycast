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

`Send` is a socket write of one still-queued seq (`routeOneDeliveryOutcome`, or `replayPendingToNode`). Any queued seq can go first.

`Ack` with `Cumulative /\ Guarded` is `ackDeliveriesUpToSeq` / `cumulativeAckCursor`. `Cumulative /\ ~Guarded` is that function with the hole stop removed. `~Cumulative` is `ackNodeDelivery`.

Bounds: `MaxSeq = 3`. Promise: a row recorded `acked` was written to the socket, and `delivery_ack_seq` never moves past a seq that was not.

| Config | Result |
| --- | --- |
| `CumulativeAck.cfg` (the guarded code) | holds. |
| `CumulativeAck.perDelivery.cfg` | holds. |
| `CumulativeAck.unguarded.cfg` | invariant `NoConsumedUnsent` fails. |

The unguarded failure: seq 2 is written while seq 1 is still queued; `up_to_seq: 2` marks seq 1 consumed and advances the cursor to 2. Replay (`seq > delivery_ack_seq`) and the sweep (`status = 'queued'` only) both skip it.

Rust `node_delivery_ack` and Swift `nodeDeliveryAckFrame` send `delivery_id` when the `node.register` reply lists `delivery.ack.delivery_id`. The TypeScript SDK already did. Older engines, `ackMode: 'on-receipt'`, and the legacy `SeqWatermark` still send `up_to_seq`, which now stops at a queued hole. A lower row already marked `delivered` on an earlier socket is still inside the prefix.

## LiveGap

`LiveSend` is the same socket write, then `markDeliveriesDelivered`. The broker injects a frame only when `seq = received_up_to_seq + 1` (`deliveryRouting.ts`). `Buffer` keeps a gap frame until the hole fills on that connection. `Ordered` is the sweep's lowest-seq rule. The live path has no such rule.

Bounds: `MaxSeq = 3`. Promise: once every lower seq has also been written, a `delivered` seq was injected. The sweep will not resend a `delivered` row, and `expireDueDeliveryBatch` dead-letters `delivered` rows at the mailbox TTL.

| Config | Result |
| --- | --- |
| `LiveGap.drop.cfg` (live path, gap dropped) | invariant `NoStranded` fails. 7 distinct states. |
| `LiveGap.hold.cfg` (live path, gap buffered) | holds. 8 distinct states. |
| `LiveGap.ordered.cfg` (drop, but sends stay in order) | holds. 4 distinct states. |

Shortest failure under drop: seq 2 is written first and marked `delivered` without being injected; seq 1 is written next and injected. Seq 2 stays uninjected for the life of the socket.

The broker implementation is not in this repo. Drop vs buffer is the difference between the two configs. The sweep comments describe the drop ("the broker Gaps the later frame and strands the row"). If the broker buffers and releases on the same connection, this interleaving is safe and only a disconnect that discards the buffer before the hole fills needs reconnect replay.

## Left out

Half-open sockets (`socket.send` returns true, the peer never reads), provider-attach arbitration, reply-link locking, and action-invocation claims. Per-connection "which seqs did this socket already write" is not in the cumulative model: a cursor-aware reconnect can also ack a lower seq that an earlier connection marked `delivered`.
