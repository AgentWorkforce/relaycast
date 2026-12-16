# Recipient settlement v1

Proposed for #732 against engine b3a0e476. This contract is for implementation review. Existing delivery behaviour is described in [Delivery confirmation](delivery-confirmation.md).

## Discovery and writes

All three routes require the recipient agent credential. Scope lookups to the authenticated workspace and immutable agent ID. Use the standard JSON envelopes. A workspace, node or observer credential cannot assert acceptance by a recipient.

| Method and path | Request | Success data |
| --- | --- | --- |
| GET /v1/deliveries/capabilities | No body | {"capabilities":["delivery.settle_without_read.v1"]} |
| POST /v1/deliveries/:id/settle | Evidence object below, kind native_accepted | Canonical evidence object plus delivery_id, recipient_agent_id and recorded_at |
| POST /v1/deliveries/:id/consume | Evidence object below, kind explicit_consume | Same response shape |

Advertise the capability only when both writes and sender snapshot projection work on the serving adapter. Cache discovery per origin and credential scope. Missing route (404/501) or a successful response without the capability selects legacy semantics. On authentication, network or malformed-response errors, report unknown and retry discovery. Never fall back to a legacy ACK after an ambiguous v1 write.

Select the settlement mode per delivery before the first settlement write and persist that choice with the local delivery record. A v1-capable engine can still serve a legacy adapter. If that adapter cannot attest native acceptance and has made no v1 attempt, keep its existing legacy ACK semantics and expose explicit consume as unknown. Never generate a v1 native acceptance from a legacy ACK. An adapter waiting for an uncertain native outcome remains in_doubt; lack of confirmation is not an unsupported-adapter signal.

Once a v1 attempt is saved, retain its mode, canonical evidence, original credential scope and idempotency key across restarts. On an unexpected route/capability error, rediscover under that scope; distinguish a successful capability list omitting v1 (withdrawn), discovery 404/501 (unavailable), and an inconclusive auth/network error (unknown). A delivery-write 404 alone cannot distinguish a missing row from a missing route. Inspect the authorized sender snapshot if independently available: matching canonical evidence establishes settlement; absence does not establish failure. While support is withdrawn, unavailable or unknown, keep the attempt pending reconciliation. Resume only the identical evidence write after positive discovery. Never downgrade that delivery to legacy ACK or reinject it.

Example settlement body:

```json
{
  "message_id": "message-A",
  "evidence_id": "event-A",
  "kind": "native_accepted",
  "adapter": "codex",
  "session_id": "session-A",
  "turn_id": "turn-A",
  "source_at": null,
  "source_authority": null,
  "observed_at": "2026-11-30T06:15:00Z"
}
```

All keys are required. IDs and adapter are bounded nonempty opaque strings (maximum 256 UTF-8 bytes). turn_id may be null when the adapter cannot attest a turn. Times are RFC 3339 UTC; source_at and source_authority must both be present or both null. observed_at is the adapter observation; recorded_at is engine commit time. Session and turn are assertions by the authenticated recipient adapter. They confer no authorization and do not establish an SLA start time. A producer lacking verified session evidence must leave the native milestone unknown. Explicit consume requires a separate runtime/client action attested by the adapter. Receipt polling, input acceptance, heartbeat, and a linked reply cannot supply that assertion.

## Persistence and recovery

For a supported recipient, Core durably records the confirmed native result and stable evidence ID before POST. Retry only the evidence write on timeout or restart. An uncertain injection remains in_doubt and requires reconciliation. On legacy deployments preserve existing ACK behavior and represent explicit consumption as unknown.

In one required atomic operation, verify owner and message binding, insert canonical evidence, record the first acceptance time and terminally settle exactly this delivery for active replay. Preserve earlier accepted_at. Exclude the settled row from all active paths (queue, reconnect, dispatch, expiry and retry) without advancing the cumulative delivery or channel read cursor, writing read_at or synthesizing an ACK timestamp. A later cumulative ACK must skip v1-settled rows when generating read markers. Keep the existing sender fields wire-compatible. For v1 settlement alone project derived state delivered. Add nullable settlement and explicit_consume fields, each carrying the canonical evidence response. Expose them through the existing sender-authorized snapshot; missing fields on legacy responses mean unknown. Apply existing sender/observer visibility rules, withholding session/turn provenance from observers unless independently authorized. Emit hints only after commit; reconcile by snapshot after disconnect.

Serialize evidence insertion with delivery state. A byte-equivalent logical retry (same parsed fields) under the same workspace/recipient/delivery/evidence ID returns the original 200 and recorded_at, including after restart. Changed payload under that key, or different evidence for an already recorded kind, returns 409 evidence_conflict. Failed/dead-lettered or legacy-acked deliveries reject new settlement with 409 delivery_terminal. Settlement winning first makes later failure/expiry ineligible. A queued pending reply is applied in the settlement transaction; a reply arriving second links normally, first linked reply wins. Neither transition rewrites acceptance time. Consume requires existing v1 settlement and the original settlement adapter, session and turn binding (including a null turn_id); an early consume returns 409 settlement_required and a mismatched binding returns 409 evidence_conflict. Persist explicit consumption separately from the legacy protocol marker. Once recorded, the sender snapshot reports its recorded_at as read_at, ahead of any earlier or later legacy read receipt, without writing a receipt, cursor or ACK. The legacy receipt stays readable through GET /v1/messages/:id/readers. Observers, who do not receive the evidence, see only the legacy receipt time. A non-null read_at without explicit_consume is not consume evidence. Missing, foreign and message-mismatched rows return identical 404 delivery_not_found. Reject invalid bodies with 400. Use the same rules on SQLite and PostgreSQL and advertise only where the atomicity requirement is satisfied.

For later-turn consumption, POST /consume accepts one additional optional field, consume_turn_id (nonempty opaque ID, same length bound). session_id and turn_id always identify the original accepted input. consume_turn_id identifies the turn that actually emitted the explicit consume action in that same attested session. If omitted, the assertion applies to the original turn. If the adapter cannot attest the link from a later turn to that exact delivery and original binding, leave consumption unknown. A different session cannot assert consumption through this v1 contract. Include consume_turn_id in the canonical response, snapshot evidence and idempotency comparison when present. A later-turn reply by itself supplies no consume evidence.

## Serving adapters

Node SQLite, PostgreSQL and durable actor SQLite provide the interactive transaction
required by both writes. Adapters without that transaction capability return an
empty discovery list and reject the writes with `501 capability_unavailable`.
Settlement evidence is retained with its delivery row under existing settled
delivery history retention. The sender snapshot is the reconciliation source for
explicit consume.

## Synthetic acceptance gates

- Settle sequence 2 before sequence 1. Query and reconnect: 1 stays eligible, 2 stays excluded. Check read rows and both cursors before and after a later cumulative ACK.
- Lose the response after commit, restart against the same database, and retry the evidence. Require one canonical record and timestamp, one transition, and zero additional harness injections.
- Explicitly consume later. Check duplicate and conflicting keys, out-of-order consume, immutable identity, foreign workspace/recipient denial and sender snapshot authorization.
- Race settlement with linked reply, fail and expiry in both orders. Verify the winning terminal outcome, pending reply preservation, and no resurrection or synthetic read.
- Test mixed adapters on a capable engine; withdraw capability after a committed write with lost response, restart, restore capability, and retry only the original evidence. Test explicitly linked later-turn consumption and reject cross-session or altered original bindings.
- Cover capability present, absent, malformed and unauthorized; unknown execution must never trigger a resend. Run shared engine conformance for both DB adapters, then one Core-to-engine synthetic trace before claiming interoperability.

Implementation must align shared schemas, OpenAPI, migrations, dispatch filters, legacy readers, and SDKs. This proposal assigns no admission-policy authority and introduces no production changes.
