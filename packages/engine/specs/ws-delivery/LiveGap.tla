---- MODULE LiveGap ----
\* Conditional strict consecutive-sequence receiver model.
\*
\* Consecutive acceptance is the documented opt-in cursor-v1 broker contract;
\* deployed broker behavior is unverified and current direct SDKs do not opt in.
\* Under this conditional receiver model, a ws.node.v1
\* deliver frame is injected only when its seq is received_up_to_seq + 1.
\* Anything else is a Gap and is not injected. markDeliveriesDelivered still
\* runs after socket.send returns true, and fetchQueuedWsBacklogEvents only
\* redrives status = 'queued'. A delivered-but-uninjected row sits until a
\* later reconnect replay.
\*
\* Buffer = TRUE keeps the gap frame and releases it once the missing lower
\* seq arrives on the same connection. Buffer = FALSE drops it. The engine
\* comments describe the drop: an out-of-order send "strands the row".
\* Ordered = TRUE is the sweep's rule (lowest queued seq only). The live path
\* is Ordered = FALSE: two routeDeliveryOutcomes calls can socket.send a
\* higher seq first.
\*
\* Promise: once every lower seq has also been written to this connection, a
\* delivered seq was injected. Otherwise the message never reaches the agent
\* while the socket stays up.
\*
\* Bounds: MaxSeq = 3.

EXTENDS Naturals

CONSTANT MaxSeq, Buffer, Ordered
ASSUME MaxSeq \in Nat /\ MaxSeq >= 1 /\ MaxSeq <= 3
ASSUME Buffer \in BOOLEAN /\ Ordered \in BOOLEAN

Seqs == 1..MaxSeq

VARIABLES
  status,      \* seq |-> "queued" | "delivered"
  brokerNext,  \* next seq the broker will inject
  held,        \* gap frames buffered on this connection (empty when ~Buffer)
  injected     \* seqs the broker handed to the agent

vars == <<status, brokerNext, held, injected>>

Init ==
  /\ status = [s \in Seqs |-> "queued"]
  /\ brokerNext = 1
  /\ held = {}
  /\ injected = {}

\* Release a buffered contiguous prefix. Three steps cover MaxSeq <= 3.
Release(n, h, i) ==
  LET n1 == IF n \in h THEN n + 1 ELSE n
      h1 == IF n \in h THEN h \ {n} ELSE h
      i1 == IF n \in h THEN i \union {n} ELSE i
      n2 == IF n1 \in h1 THEN n1 + 1 ELSE n1
      h2 == IF n1 \in h1 THEN h1 \ {n1} ELSE h1
      i2 == IF n1 \in h1 THEN i1 \union {n1} ELSE i1
      n3 == IF n2 \in h2 THEN n2 + 1 ELSE n2
      h3 == IF n2 \in h2 THEN h2 \ {n2} ELSE h2
      i3 == IF n2 \in h2 THEN i2 \union {n2} ELSE i2
  IN <<n3, h3, i3>>

\* routeOneDeliveryOutcome for one seq: socket.send, then mark delivered.
LiveSend(s) ==
  /\ status[s] = "queued"
  /\ \/ ~Ordered
     \/ \A t \in Seqs: t < s => status[t] # "queued"
  /\ status' = [status EXCEPT ![s] = "delivered"]
  /\ IF s = brokerNext
       THEN LET released == Release(brokerNext + 1, held, injected \union {s})
            IN /\ brokerNext' = released[1]
               /\ held' = released[2]
               /\ injected' = released[3]
       ELSE /\ IF Buffer
                 THEN held' = held \union {s}
                 ELSE UNCHANGED held
            /\ UNCHANGED <<brokerNext, injected>>

Next == \E s \in Seqs: LiveSend(s)

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ status \in [Seqs -> {"queued", "delivered"}]
  /\ brokerNext \in 1..(MaxSeq + 1)
  /\ held \subseteq Seqs
  /\ injected \subseteq Seqs
  /\ brokerNext \notin held
  /\ \A s \in injected: s < brokerNext

\* A delivered prefix must have been injected. The sweep will not resend it.
NoStranded ==
  \A s \in Seqs:
    /\ status[s] = "delivered"
    /\ \A t \in Seqs: t < s => status[t] = "delivered"
    => s \in injected

====
