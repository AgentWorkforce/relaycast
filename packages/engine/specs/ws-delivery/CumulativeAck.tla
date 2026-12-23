---- MODULE CumulativeAck ----
\* Implicit machine behind ws-node delivery consumption.
\*
\* Send(s) abstracts the socket write AND delivered-state commit as one
\* atomic step. Runtime route/replay awaits between them are not modeled.
\* Any queued seq can be written first.
\*
\* Ack(s) is handleNodeControlMessage case 'delivery.ack'.
\*   Cumulative /\ Guarded — ackDeliveriesUpToSeq restricted to these states.
\*     cumulativeAckCursor is the pure abstraction; runtime adds allocation,
\*     retention and atomic-write predicates in cumulativeAckPlan/settlement.
\*     The contiguous prefix of rows already written ("sent"), crossing rows
\*     already acked. A queued hole stops the prefix. The cursor moves only
\*     to the end of the prefix. MaxSeq is 3, so the prefix is unrolled.
\*   Cumulative /\ ~Guarded — the previous engine: every row with seq <= s
\*     becomes acked and the cursor jumps to s. Kept so the checker still
\*     reports the bug when the guard is removed.
\*   ~Cumulative — delivery.ack {delivery_id} / ackNodeDelivery. That row
\*     only. The cursor stays.
\*
\* Model-only promise: a row recorded acked was written to the socket, and
\* the cursor never moves past a seq that was not. Failed, dead-lettered,
\* pruned and concurrently deferred rows are outside this state space.
\* Replay reads seq > delivery_ack_seq,
\* and the sweep only redrives status = 'queued'.
\*
\* Bounds: MaxSeq = 3.

EXTENDS Naturals

CONSTANT MaxSeq, Cumulative, Guarded
ASSUME MaxSeq = 3
ASSUME Cumulative \in BOOLEAN /\ Guarded \in BOOLEAN

Seqs == 1..MaxSeq

VARIABLES
  status,   \* seq |-> "queued" | "sent" | "acked"
  sent,     \* seqs written to the socket
  cursor    \* agents.delivery_ack_seq

vars == <<status, sent, cursor>>

Init ==
  /\ status = [s \in Seqs |-> "queued"]
  /\ sent = {}
  /\ cursor = 0

Send(s) ==
  /\ status[s] = "queued"
  /\ status' = [status EXCEPT ![s] = "sent"]
  /\ sent' = sent \union {s}
  /\ UNCHANGED cursor

\* End of the contiguous written-or-acked prefix at or below s. 0 means the
\* first seq is still queued.
PrefixEnd(s) ==
  IF status[1] = "queued" THEN 0
  ELSE IF s = 1 THEN 1
  ELSE IF status[2] = "queued" THEN 1
  ELSE IF s = 2 THEN 2
  ELSE IF status[3] = "queued" THEN 2
  ELSE 3

GuardedAck(s) ==
  /\ s \in sent
  /\ LET target == PrefixEnd(s)
     IN /\ target > cursor
        /\ status' = [t \in Seqs |->
             IF t <= target /\ status[t] = "sent" THEN "acked" ELSE status[t]]
        /\ cursor' = target
  /\ UNCHANGED sent

\* The old bare up_to_seq: every row <= s, written or not.
UnguardedAck(s) ==
  /\ s \in sent
  /\ \E t \in Seqs: t <= s /\ status[t] # "acked"
  /\ status' = [t \in Seqs |-> IF t <= s THEN "acked" ELSE status[t]]
  /\ cursor' = IF s > cursor THEN s ELSE cursor
  /\ UNCHANGED sent

PerDeliveryAck(s) ==
  /\ s \in sent
  /\ status[s] # "acked"
  /\ status' = [status EXCEPT ![s] = "acked"]
  /\ UNCHANGED <<sent, cursor>>

Ack(s) ==
  IF ~Cumulative THEN PerDeliveryAck(s)
  ELSE IF Guarded THEN GuardedAck(s)
  ELSE UnguardedAck(s)

Next == \E s \in Seqs: Send(s) \/ Ack(s)

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ status \in [Seqs -> {"queued", "sent", "acked"}]
  /\ sent \subseteq Seqs
  /\ cursor \in 0..MaxSeq
  /\ \A s \in Seqs: status[s] = "sent" => s \in sent

NoConsumedUnsent ==
  /\ \A s \in Seqs: status[s] = "acked" => s \in sent
  /\ \A s \in Seqs: s <= cursor => s \in sent

====
