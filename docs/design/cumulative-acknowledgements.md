# How much must a cumulative acknowledgement remember?

## Current TypeScript SDK contract

An automatic ack for durable delivery `d` may settle only `d`. The engine must advertise `delivery.ack.delivery_id` and implement its named-row semantics. The SDK checks the capability in the successful reply to its registration on every node socket. Deliveries racing the reply wait for admission. A missing capability closes the socket and stops retries. A missing delivery ID leaves the row pending. The default mode waits for all handlers to succeed. Explicit `on-receipt` mode can acknowledge as soon as the dispatch returns. [SDK transport](../../packages/sdk-typescript/src/ws.ts) · [Engine settlement](../../packages/engine/src/engine/delivery.ts)

**Proof.** Only the admitted socket can dispatch its buffered deliveries. The sole automatic ack send site copies the recipient and ID from that frame and checks that the receiving connection is still open and current. The engine applies a named ack to the matching row. Consequently an ack for row 2 cannot consume row 1 under any arrival order, including when row 1 was last seen on an earlier connection. This argument assumes stable row IDs and an engine that implements its advertised capability. It establishes row isolation even in `on-receipt` mode. Handler success is an additional guarantee of `after-handlers` mode.

On a word RAM with bounded IDs, each decision takes O(1) work and no sequence-history storage. Each in-flight handler retains its delivery identity. During registration the client holds at most 64 delivery frames per socket. Overflow closes the connection for replay. Progress requires a registration that completes within those bounds, a live socket, and, in the default mode, handlers that eventually succeed. If a socket closes after a side effect and before the ack reaches the engine, replay can run that side effect again. [SDK regression tests](../../packages/sdk-typescript/src/__tests__/agent-ws.test.ts) · [Engine settlement tests](../../packages/engine/src/__tests__/conformance/deliveryConfirmation.test.ts) · [Engine replay tests](../../packages/engine/src/__tests__/conformance/delivery.test.ts)

## Historical cumulative contract

The remaining analysis describes the first-arrival-anchored fallback removed from the SDK. Its test-only tracker preserves the executable model and documents why a more efficient implementation could still lose a delivery. The state lower bound applies to that historical output contract.

Fix one recipient on one WebSocket generation in automatic `after-handlers` mode. A durable sequence identifies a stable row and is a positive safe integer. Zero denotes an ephemeral event. The inputs are first and subsequent arrivals and the outcomes of persistence and dispatch. For the mathematical core, a successful cumulative completion is written `S(i)`. It can always be tested by delivering or retrying row `i` and letting its handlers succeed. The observation is the ordered sequence of emitted ack values or silence at those input boundaries. This observation excludes clocks, allocation, logging and loss after a frame is sent.

| Event at the SDK | Effect on the cumulative tracker | Outbound observation |
| --- | --- | --- |
| First durable arrival at sequence `a` | Assume the prefix through `a−1` | Silent |
| Later arrival or failed handler | Identity | Silent |
| Successful cumulative completion | Cover this sequence and compute the contiguous prefix | Emit `up_to_seq` exactly when the prefix advances |
| Successful completion with negotiated ack-by-ID and an ID | Identity | Emit `delivery_id` |
| Persistence success with acceptance enabled, a hook, ID and capability | Identity | Emit acceptance by ID before dispatch |
| Reopen | Forget all recipients’ trackers | Completions from the old generation cannot confirm on the new one |

An unsuccessful required persistence hook prevents dispatch. With automatic ack disabled there are no acks. The explicitly selected `on-receipt` mode emits the dispatched sequence directly. The historical SDK also tolerates an incoming durable frame missing its ID and falls back to cumulative ack after successful handlers. This accounts for keeping the first-arrival anchor even on an ID-capable connection. The fleet schema requires an ID on conforming delivery frames. [Delivery confirmation](../delivery-confirmation.md) · [Fleet wire schemas](../../packages/types/src/fleet-wire.ts) · [Node control handler](../../packages/engine/src/engine/node.ts) · [WebSocket integration tests](../../packages/sdk-typescript/src/__tests__/agent-ws.test.ts)

## Denotation, transitions and exact state count

Take the finite universe `U = {1,…,n}`. The initial state is `fresh`. After the first arrival `a`, let `C = {1,…,a−1}`. Thereafter `C` also includes the sequence of every cumulative success. These are *covered* positions. The initial segment can include rows the SDK has never seen. Define

```text
p(C) = max { j in 0..n | {1,…,j} ⊆ C }.
S(i) takes C to D = C ∪ {i}.
output = p(D) if p(D) > p(C), otherwise silence.
```

This is a deterministic Mealy machine. A first success abbreviates an arrival followed by success. The operational representation is `(h,H)` with `h = p(C)` and `H = {i ∈ C | i > h}`. It has an inverse, `C = {1,…,h} ∪ H`. If `h < n`, then `h+1 ∉ H`. The inferred floor disappears into the prefix. The algorithm can forget the original anchor, sequence order, duplicate counts and failed attempts once their public effects have been emitted. [Mealy, *A Method for Synthesizing Sequential Circuits*](https://www.nokia.com/bell-labs/publications-and-media/publications/a-method-for-synthesizing-sequential-circuits/)

**Theorem.** Two anchored histories have identical future outputs for every common continuation iff they have the same `C`. With `n ≥ 2` the minimal machine has exactly `2^n + 1` states.

**Proof.** Equal sets give equal output and equal successor under each input. Induction extends this to every continuation. Conversely, run `S(1),…,S(n)` from both states. Before step `i`, all smaller positions are covered. Step `i` advances exactly when `i` was missing from the original set. The output/silence pattern therefore recovers the entire original set. Every subset is reachable by anchoring at 1 and succeeding on just its members. The ascending continuation distinguishes a fresh tracker from every nonempty set. Against the empty anchored set, a first arrival and success at 2 emits 2 when fresh and stays silent when anchored. This proves both attainability and minimality. For `n=1`, fresh and anchored-empty coincide observationally.

**Information bound.** A deterministic online transducer with private state, no external history oracle and a read-once input needs at least `ceil(log2(2^n+1)) = n+1` bits in a fixed-width encoding. A bitmap and a fresh flag attain this bound. At a fixed prefix with a gap followed by `w` independently successful positions, those positions alone require `w` bits. A fixed number of machine words cannot handle an arbitrarily large window with exact outputs. The historical sparse encoding spends one key per held success. The bit bound describes the worst case over all histories, while a gap-free connection needs only its advancing prefix.

## Algebra, normalization and refinement

For a fixed anchor, batches of successes form a commutative idempotent monoid under union, with identity ∅. The powerset ordered by inclusion is a lattice. Repeated successes lose their multiplicity, so a general inverse for insertion cannot exist. Union describes the final covered set. Output order still matters. After arrival 1, successes 1 then 2 emit `1,2`. The reverse order emits silence then `2`.

For a working prefix `x` and covered set `D`, use the rewrite `x → x+1` whenever `x+1 ∈ D`. Equivalently iterate `F(x) = x+1` when enabled and `F(x) = x` otherwise on the chain from the old prefix to `n`. This function is monotone and continuous on the finite chain. Its least fixed point above the old prefix is the end of the consecutive run. Each rewrite removes one held element or decreases `n−x`. This natural-number ranking proves termination. Only one rewrite is enabled at a given prefix, so every maximal rewrite sequence has the same normal form. For an unbounded mathematical sequence space, a finite input history still supplies only finitely many held elements. Widening over a gap could publish a false ack that later narrowing cannot retract. [Tarski, *A Lattice-Theoretical Fixpoint Theorem and Its Applications*](https://people.csail.mit.edu/carroll/probSem/Documents/Tarski.pdf)

**Simulation proof.** A map entry first constructed at `a` represents `({1,…,a−1})`. Given a related pair of states, there are three success cases.

1. For `i ≤ h`, union adds nothing and both machines stay silent.
2. For `i > h+1`, insert `i` in the held set. The hole at `h+1` remains and the prefix stays put.
3. For `i = h+1`, advance directly, then remove each consecutive held successor. The stopping condition is exactly the specification's first missing position. Both machines emit the same new prefix.

The empty held set can be represented by an absent field. The generation check runs before recording an ack, and an absent agent entry represents fresh. Acceptance always has a string ID at its only send site, so all values of the old acceptance tracker were observationally equivalent. Automatic-ack configuration is fixed for the client's lifetime, so disabling cumulative tracking in the disabled and on-receipt modes preserves every output. These facts connect the local simulation to the transport. In categorical terms, finite execution paths compose by concatenation, with the empty path as identity. The abstraction maps each implementation step to a specification step with the same output, so it preserves identity and composition. Proving the single-step cases discharges the obligation for every finite path. [Derived tracker](../../packages/sdk-typescript/src/__tests__/legacy-seq-watermark.ts) · [Historical transport and generation checks](https://github.com/AgentWorkforce/relaycast/blob/e94026d0d2a49df64986a8233b12a44ea847ed3d/packages/sdk-typescript/src/ws.ts)

**Representation independence.** Any implementation with the same output function and a successor relation preserving the abstract state on every reachable input refines this contract. Conversely, unequal abstract states have a distinguishing suffix, so an implementation that identifies them must change an observable trace. Bitmaps, sparse sets and normalized intervals can all satisfy this criterion. A lowering from delivery frame to recipient/generation event must preserve the first arrival even when its handler fails. The lowering from success to tracker input must preserve the negotiated ID branch. Encoding the resulting output must preserve exactly one frame or silence. Dropping the generation check would let an old handler advance a newer connection. TypeScript types capture frame shapes and the numeric-or-null result. Identity stability, safe integers, handler outcomes, routing and generation checks are runtime or environment obligations. The SDK's tolerant parser accepts some nonconforming numbers. The theorem covers the stated durable domain.

## Small experiments that distinguish competing models

| Hypothesis | Shortest distinguishing observation under the stated starting condition |
| --- | --- |
| The maximum successful sequence is a safe cursor. | After arrival 1, `S(2)` must be silent. |
| A prefix alone determines the next output. | After arrival 1, compare the empty history with `S(2)`. Both have prefix 0. On `S(1)` the outputs are 1 and 2. |
| A prefix and a count of held successes suffice. | With prefix 0, compare held sets `{2}` and `{3}`. Both counts are 1. On `S(1)` the outputs are 2 and 1. |
| The first successful handler can establish the floor. | The first arrival is 1 and its handler fails. The handler for 2 succeeds. A success-anchored tracker emits 2. |
| Ack-by-ID support alone makes every anchor dead state. | On an ID-capable socket, fail row 1, then handle a tolerated ID-less row 2. The fallback must stay silent. |

Starting an abstraction with just `h` merges the first two histories in the prefix-only example. An abstract transition emitting 2 from a genuinely empty history is spurious. Emitting 2 after holding 2 and filling 1 is concrete. Refining by the membership of 2 eliminates this counterexample. The ascending-suffix proof forces the other membership distinctions as the window grows. This is a manual counterexample-guided refinement. [Clarke et al., *Counterexample-Guided Abstraction Refinement*](https://doi.org/10.1184/R1/6604547)

## What the wire can establish

**Weakest safety assumption.** Inside the anchored interval, induction proves that every position newly covered by a cumulative frame has succeeded or belonged to the assumed initial prefix. For a guarantee that every row newly settled by the engine was consumed, the remaining necessary and sufficient condition is that every eligible row *below the anchor* newly settled by that frame has already been consumed when the engine applies it. This formulation permits previously settled rows, gaps without rows and genuine earlier consumption. A certified server cursor through `a−1` is a sufficient way to discharge it. [Engine settlement](../../packages/engine/src/engine/delivery.ts)

**Impossibility witness.** In one world row 1 is settled. In another, row 1 is pending and unconsumed. In both worlds the first frame after reconnect is row 2 and its handler succeeds. The SDK sees identical inputs. A legacy ack through 2 may settle row 1 in the second world. Silence fails the requirement to report 2 immediately in the first. Local memory and faster scheduling cannot distinguish these worlds. Per-row acknowledgement expresses “2 only,” and a trusted replay floor can rule out the second world. The analogous distinction between cumulative and selective information also occurs in TCP. Relaycast acknowledges application events. [Delivery confirmation](../delivery-confirmation.md) · [RFC 2018, §1](https://www.rfc-editor.org/rfc/rfc2018#section-1)

The engine side of this argument uses the behavior at commit `b3a0e476`. A proposed server-side guard stops a bare ack at a queued hole. The indistinguishable worlds still exist if the lower row was written to an earlier socket and its handler never consumed it. [Engine cumulative-ack proposal, PR 729](https://github.com/AgentWorkforce/relaycast/pull/729)

**Hyperproperties and scheduling.** Compose two copies with the same projected arrivals, results, capabilities and generation boundaries for agent A. Vary agent B's trace. Induction on the steps of the two runs gives identical untimed ack values for A, since B changes only its own tracker. This proves conditional value noninterference and determinism. Timestamps and event existence can reveal load. A stalled persistence hook holds the shared intake queue. A stalled handler holds that agent's dispatch queue, and an unresolved earlier sequence can hold the cumulative prefix forever even when later handlers finish. Event-loop fairness alone cannot close a hole. Eventual delivery/retry, successful termination of the relevant hooks and handlers, and fair dispatch on a live connection suffice for eventual progress over a finite prefix. A finite delay bound additionally needs bounds on backlog, service time and scheduling. [Transport queues](../../packages/sdk-typescript/src/ws.ts) · [Clarkson and Schneider, *Hyperproperties*](https://www.cs.cornell.edu/fbs/publications/Hyperproperties.pdf)

## Runtime and proof cost

Use a sequential word RAM with one word per sequence or reference, constant-cost word arithmetic, and a hash dictionary with expected amortized constant-time operations. The local transition is synchronous. With `k` held successes, storage is `O(1+k)` words. Closing a gap followed by `r` held successes costs `O(1+r)` expected dictionary work. Charge each successful removal to its earlier insertion to obtain `O(t)` expected total work for `t` input events from fresh. Rescanning from sequence 1 after each success costs Θ(t²) on the ordered trace `1,…,t`. Incremental maintenance pays for one new input and any newly released suffix. Reading each of the `t` inputs already costs Ω(t) in this model.

For `t` consecutive successes starting at the anchor, the earlier implementation made `t` adds, `2t` membership checks and `t` deletes on the ack held set. The derived loop performs zero set operations and allocates zero held sets on this trace. A separate acceptance watermark and its set per recipient also disappear. These are source-level counts. Object sizes, hash collisions, garbage collection and end-to-end throughput require a runtime measurement. An advance needs one logical output at its event boundary. Silent steps need none. A single JS turn owns the table, so the tracker requires no lock or cross-agent synchronization. [Baseline implementation](https://github.com/AgentWorkforce/relaycast/blob/b3a0e4764efb607bb485bde95bd794cdd4529fda/packages/sdk-typescript/src/ws.ts) · [Derived implementation](../../packages/sdk-typescript/src/__tests__/legacy-seq-watermark.ts)

The sparse implementation needs three transition cases and one decreasing loop. The bounded reference bitmap needs union plus an independent prefix scan. An interval representation could reduce storage for dense runs behind a hole, at the cost of proving membership, adjacency, splitting or merging as applicable, and lookup bounds. Whether that extra proof and implementation cost pays for itself on real gap distributions remains unmeasured.

## Reproducing the checks

From the repository root, with dependencies installed from the lockfile:

```sh
npm ci
npm exec -- vitest run packages/sdk-typescript/src/__tests__/seq-watermark.test.ts packages/sdk-typescript/src/__tests__/agent-ws.test.ts
```

The first test file enumerates all 6 anchors × 64 success masks × 6 next successes. Each of the 2,304 cases compares the output and a six-step distinguishing suffix against the bitmap oracle, giving 16,128 output comparisons after setup. A separate experiment measures 65 distinct output signatures on this universe. A boundary case closes a gap at JavaScript's largest safe integer. The mock-socket suite exercises the current SDK contract, including refusal of incompatible engines, ID-less durable frames, handler failure, per-agent ordering and a newer row arriving first on reconnect. [Finite oracle and distinguishing experiments](../../packages/sdk-typescript/src/__tests__/seq-watermark.test.ts) · [WebSocket suite](../../packages/sdk-typescript/src/__tests__/agent-ws.test.ts)

For a replacement tracker, the bounded proof certificate is executable. The bitmap labels each reachable anchored state, descending successes construct a representative, and the ascending suffix decodes the successor using only outputs. A candidate passes the finite check if each tested representative emits the specified value and its successor passes that decoder. An implementation with hidden history could agree on those representatives and diverge on a longer trace. The general result therefore also requires the single-step simulation to hold for every reachable concrete state. This is a hand proof. End-to-end exactly-once processing, wall-clock noninterference and successful network delivery after a socket write remain outside its observation model.

## Hosted socket-owner integration (maintainers)

Upgrade the hosted adapter together with the Major Engine socket-owner contract. The Cloud companion remains separately held until it pins an actually compatible **published** Engine dependency. Before landing it, verify that the package exposes the required socket-owner and node-control exports, resolves the expected entrypoint, and carries the matching migration bindings. A local candidate tarball or matching version label is not evidence of published capability.

The companion must preserve the replay marker through its strict wire schema and use the shared exact-row owner validation. A successful local Engine build is not a substitute for fresh companion typecheck and actual NodeDO/D1/WebSocket integration checks against the verified package payload. This is integration provenance, not a package-publication or deployment instruction.
