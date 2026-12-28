# Separating Relaycast delivery guarantees from Agent Relay workflows

Proposal for Relaycast, Relay Control and Cloud · 28 December 2026 · Based on Relaycast `b1be8325`

**First extract the private notice sender.** Approval decisions use it today. The local delivery-outcome work already needs the same behavior. It can ship behind the current contract before a client changes. Then generalize how Relaycast carries private evidence and how it restores an existing identity. Move the approval vocabulary, Desktop recovery rules, device registrations and Apple push operations into the Agent Relay services.

The boundary is whether the guarantee must hold at the instant a message or identity is written. Relaycast owns those transactions. Control (self-hosted) and Cloud (hosted) own the decisions about people, workflows and external providers. An application can change an approval class, mobile bundle ID or supported Desktop harness without a Relaycast release.

## Implementation and gates

These are additive changes. The engine now offers [producer notices](../private-notices.md),
[transactional message projection](../host-message-projection.md), versioned evidence
and a conditional registration snapshot. The revision fingerprints the current
registration. It cannot detect a change that later returns every field to its
original value. Keep the exact historical proof and credential checks in place.
The compatibility owner fields are for existing identity readers only.

The hosted comparison found that reusing a mentioned name before dequeue can
select a different device even when both counts match. Use the atomic projection
for the next trial. Do not switch senders based on count parity. Keep existing
chat push and v1 registrations until the new consumer, client and rollback
have passed the device and audience checks below.

The Node operator can leave Apple configuration unset. For a v2 owner-inbox
pilot, deploy the Cloud mobile gateway or an explicitly selected private
instance. Use a new producer scope after draining v1. A signed-in iOS app
requires a native workspace grant and notification consent. Direct Cloud
device issuance still needs its own native grant contract. Neither an
Inbox-only credential nor a generic CLI token substitutes for that proof.

## What to build

| Capability | Existing implementation to reuse | Missing piece | Product owner |
| --- | --- | --- | --- |
| Private system notices | [Decision notices](../../packages/engine/src/routes/approvalDecisionNotice.ts), exact-ID DM addressing and durable retry receipts | An internal send operation with a protected sender, independent of the approval schema | Control and Cloud delegation workers |
| Private message evidence | [Pending-delivery proof](../../packages/engine/src/engine/delivery.ts), immutable claim storage and quote redaction | A bounded, versioned attachment that carries a claim without interpreting its business rules | Control and Cloud delegation services, with Relay Node consuming the result |
| Conditional owner binding | [Identity recovery](../../packages/engine/src/engine/agentIdentity.ts) and audit transaction | Bind an unowned registration to an opaque principal after checking a server-issued registration revision | Relay Node supplies history. Control and Cloud verify ownership |
| Message notification eligibility | Existing message events, membership, mention parsing and mute state | First test the hosted event adapter. Add a private, replayable projection only if coverage or isolation is missing | Control and Cloud notification workers |
| Owner-inbox push | Existing product outbox and alert sink | No new Relaycast feature. Replace the sink's destination and move device delivery | Control, Cloud and the iOS app |

The first three are extractions. Avoid a generic plugin system, a second messaging queue or a new service for each operation. Follow [the admission hooks precedent](https://github.com/AgentWorkforce/relaycast/pull/590), where the billing host chooses entitlements and Relaycast enforces them.

## 1. Private system notices

**Start inside the engine.** Pull sender provisioning, reserved-name protection, credential revocation, exact-recipient delivery, private routing and receipt replay out of the approval route. Have the existing route call this helper with unchanged inputs and responses. The in-progress delivery-outcome feature can use the same helper without importing approval code. Keep outcome state and events in Relaycast. Let the host choose whether a reminder is sent and supply its wording.

**Proposed service contract.** `POST /internal/workspaces/{id}/notices` takes an `Idempotency-Key` and a strict body such as the following.

```json
{"recipient_agent_id":"12345","text":"Your request has a decision. Open the inbox to review it."}
```

Return the existing `201` receipt with `ok`, `data.message_id` and nullable `data.delivery_id`. The host authenticates a service principal authorized for this workspace and operation, maps it to a reserved identity and enforces a size and rate limit. Do not give a notification worker the general internal admin credential. Never accept a caller-selected sender, arbitrary origin marker, policy bypass, action, attachment or webhook target. Keep unauthenticated and unconfigured surfaces closed. Route ordinary DMs through normal admission.

Reuse the DM transaction to commit the receipt and delivery together. A retry with the same key and inputs replays the original result. Changed recipient or content conflicts. Scope keys to the authenticated producer and workspace. Keep the retry horizon within the retained receipt window, currently 24 hours for direct DMs. Suppress workspace stream, webhook, external A2A and observer copies, including on reconnect and replay. A notice conveys no authority.

**Move composition upstream.** [Control](https://github.com/AgentWorkforce/relay-control/blob/af380f86/src/delegation/approval-decision-notice.ts) and [Cloud](https://github.com/AgentWorkforce/cloud/blob/2b653a499/packages/web/lib/delegation/approval-decision-notice.ts) already select recipients. Render the text there and persist the rendered body, logical key and route version for each recipient before the first attempt. Only the requester receives the approval reference and expiry. Keep personal notes and action details out of DMs. Do not route an outstanding v1 retry through the new endpoint, since the fingerprints differ. Preserve polling as the recovery path.

**Pass condition.** Rename the recipient and reuse its old name, simulate a lost response and a competing retry, and attempt to impersonate the sender. Exactly the intended immutable ID gets one private message within the retry window. Subscriber content stays restricted. Existing [decision notice tests](../../packages/engine/src/__tests__/conformance/approvalDecisionNotice.test.ts) still pass.

## 2. Private evidence bound to a message

The [trusted-delegates design, sections 6 and 16](https://github.com/AgentWorkforce/relay/blob/6c500d5f3b5f1407c476ad84a647087d1840c73a/docs/design/owner-trusted-delegates.md#L330-L382) relies on a server record of who sent what to whom. Public `data` is caller-controlled and visible. It cannot replace the private claim.

1. **Freeze v1.** Preserve the exact `owner_approval` parser, visibility flag, idempotency behavior, storage triggers, redaction and pending-proof reads for v1. Capture shared valid and invalid examples before moving any code. Update the trusted-delegates design with the v2 contract.
2. **Add an explicit send path.** Proposed routes are `POST /v1/dm/with-evidence` and `POST /v1/channels/{name}/messages/with-evidence`. Reuse current admission, guarded-recipient checks, node authority checks and idempotency. Require exactly one `private_evidence` object with a namespaced `kind`, integer `version`, bounded immutable `payload` and optional separately erasable `excerpt`. Reject mixed v1/v2 claims, unsupported destinations, malformed envelopes and excessive sizes. Use dedicated paths so an older server cannot silently strip the field. Never retry as a plain message.
3. **Keep storage and reads generic.** Persist the evidence and message atomically. Include all original evidence fields in retry identity without retaining a second plaintext copy of the excerpt. Normal sends, history and live or replayed frames expose only `has_private_evidence`. Extend `GET /v1/deliveries/by-message/{messageId}` for the exact pending recipient, with the server-derived sender, workspace, message and send time. Preserve identical missing, foreign, acknowledged and expired results. No evidence in analytics, search, webhooks, logs or external delivery. A scoped internal operation can erase the excerpt once and timestamp that change. It cannot replace the payload. The application maps the quote to that excerpt and applies its existing retention policy.
4. **Move interpretation to the product.** Keep the versioned product schema and fixtures in Control, with a verified copy pinned in Cloud as in the inbox parity suite. Validate the action list, owner, targets and conditions before sending in Agent Relay. A direct Relaycast caller can supply arbitrary well-formed evidence, so both product services must independently reject unknown or malformed claims at attestation. Retrieve evidence with the recipient's authenticated proof, recheck membership, sender binding, live grant, scope and expiry, and enforce redemption rules. Relay Node trusts only the service's attestation. A kind string, a presence flag or a quote is never proof of authority.
5. **Readers before writers.** Upgrade the hosted gateway, engine, product readers, Relay Node live/replay paths and SDKs first. Enable new sends only where the recipient runtime supports them. For mixed channels keep v1 for compatible claims or refuse unsupported claims explicitly. Never send both forms of one message. Retain v1 proof and redaction until the last eligible historical claim ages out.

**Pass condition.** A new product action passes end to end without an engine release. A forged action, edited message, revoked grant, replay, forwarded claim and wrong recipient each fail to obtain authority. Run [legacy evidence fixtures](../../packages/engine/src/__tests__/conformance/ownerApproval.test.ts) and the same new examples through both backends.

## 3. Conditional owner binding

[Relay Node](https://github.com/AgentWorkforce/relay/blob/6c500d5f3b5f1407c476ad84a647087d1840c73a/crates/relay-node/src/relay/agents/owner_recovery.rs) has the historical registration. It proves the signed-in account, workspace, session, machine and original immutable agent identity to the product backend. Control or Cloud verifies the association independently and maps it to a stable, workspace-scoped principal. Unknown history or conflicting evidence stops recovery.

Propose `PUT /internal/workspaces/{id}/agents/{agent_id}/owner-binding` for a restricted identity service. The request carries `expected_registration_revision`, `principal_ref` and an audit reference. Return the opaque revision in an authorized registration read. Advance it on re-registration, release, movement or any change to the session binding. The backend must verify the **same snapshot** it submits. The principal reference comes from the verified backend identity, never a caller-provided account label. If the engine cannot reliably detect such changes, keep the existing exact predicates until it can.

Relaycast checks active registration, workspace, revision and unbound owner in one conditional write with the audit insert. An identical successful retry returns the same audit receipt. A changed identity or competing binding conflicts. Preserve the agent ID, address, token and DM history. Prevent ordinary metadata updates from changing the protected binding. This operation cannot transfer ownership or rotate credentials.

Keep the legacy Desktop path while migrating the authenticated identity readers in both services. Map old `owner_hash` and Cloud metadata through a compatibility adapter, compare results and investigate mismatches. Never infer ownership from a matching name or overwrite a conflict. If the historical repair population has drained and there is no second use, retire the route instead of adding a permanent API.

**Pass condition.** Two competing repairs produce one binding and one audit row. A stale snapshot, different account or changed session fails. Reconnect and old-client reads still work. [Recovery fixtures](../../packages/engine/src/__tests__/conformance/agentIdentityRecovery.test.ts)

## 4. Mobile delivery without an Apple dependency in Relaycast

**Move owner-inbox alerts before chat push.** [Control](https://github.com/AgentWorkforce/relay-control/blob/af380f86/src/human-inbox/alert-transport.ts) and [Cloud](https://github.com/AgentWorkforce/cloud/blob/2b653a499/packages/web/lib/human-inbox/alert-transport.ts) already lease work from a durable outbox. Implement their existing alert sink against product-owned delivery storage. Persist an idempotent job before acknowledging acceptance. Preserve request settlement, cancellation, expiry, device retry limits and the distinction between queue acceptance and actual device display. Use the [shared inbox contract](https://github.com/AgentWorkforce/relay-control/blob/af380f86/contracts/owner-inbox/v1/suite.mjs) to test both implementations.

**Move registration with the iOS client.** Add product registration and revocation endpoints to Control and Cloud. Authenticate the person and workspace using an explicitly consented application session. An inbox-only grant cannot silently gain device management. Verify the link to the messaging principal for message alerts. Store the installation, device registration generation, session binding, environment and allowed bundle ID. Revalidate on send and sign-out, invalidate revoked sessions, and fence delayed provider responses from deleting a replacement registration. Update [the app](https://github.com/AgentWorkforce/relay-app/blob/35812dda/ipad/native/Sources/RelayClient.swift#L1628-L1636) to re-register during upgrade and token refresh.

**Separate the delivery provider.** Cloud operates the Apple sender for official builds. For official builds, I recommend that self-hosted Control installations opt into an authenticated gateway with per-installation grants and revocation. Require an explicit deployment decision about routing device data through Cloud. Keep official signing keys with the operator. Support a separately configured local sender for customer-owned builds or leave push disabled. The inbox must work without push. Keep owner-inbox lock-screen alerts generic and require an authenticated refresh to see the decision.

**Treat chat push as a separate hosted migration.** [The Node feature](https://github.com/AgentWorkforce/relaycast/blob/b1be83259986c67d0cdfabe37143b80ef030efda/docs/mobile-push.md) only sends owner-inbox alerts. Hosted Relaycast also handles DMs, group DMs, channel posts and replies. The [signal subscription](https://github.com/AgentWorkforce/relaycast/blob/b1be83259986c67d0cdfabe37143b80ef030efda/docs/subscription-signals.md) is a wake hint with limited data and potentially missing recipients. It cannot establish the full audience. Do not read or settle a user's pending mailbox as a notification worker.

- First trial a hosted adapter over the existing committed events. Compare its output against current delivery decisions, including offline people, renamed agents, large audiences, muted channels, mentions, membership changes and server notices. Never copy whole workspace message bodies into the push system.
- If coverage is insufficient, add a host-only projection of message ID, workspace, event kind and eligible immutable recipient IDs with mute and mention facts. Use bounded pages and a durable replay cursor tied to committed messages. Preserve the original audience and recheck current access before sending. Exclude the sender, protected notices and anyone no longer entitled. Product code selects devices, preferences and display text. Keep external providers outside message transactions.
- During migration maintain one active sender for each installation and notification category. Route old clients through the current registration path until they re-register or the support window ends. Reconcile revocations across both paths. Compare the new worker in dry run, then cut over a small cohort. Drain or fence old queued attempts before changing ownership. Roll back using the same fence. Delivery through Apple remains best effort.

**Pass condition.** Exercise physical devices with standard and Alpha builds, sandbox and production configurations as appropriate, refresh, account switch, sign-out, lost responses and revocation. Compare recipient sets before switching chat notifications. Any unexplained extra recipient blocks rollout. Keep devices on the legacy route if ownership is ambiguous.

## Delivery sequence

Each row is a reviewable workstream. Keep engine, product and client changes independently deployable. Workstreams 2, 3 and 4 may proceed independently after the baseline.

| Order | Repositories and deliverable | Exit criterion |
| --- | --- | --- |
| 0 | Relaycast, relaycast-cloud, Control, Cloud and Relay Node inventory enabled routes, deployed versions, consumers, migration ledgers and active retry horizons. Record the v1 fixtures and capabilities of each host. | Distinguish unreleased source from installed builds. Identify workspaces using each legacy path and the rollback version. |
| 1 | Relaycast extracts the sender helper and private delivery tests. Follow with the internal route and hosted wiring. Control and Cloud adopt identical notice fixtures. | Both services can change wording independently. Existing clients retain the same private delivery behavior. |
| 2 | Relaycast adds evidence storage, redaction, send routes and proof reads. Relay updates its design and node. Control and Cloud add attestation readers and product validation. SDKs enable writers last. | A new action passes with the engine pinned. No authority is gained by mixing versions. |
| 3 | Control, Cloud, relay-app and relaycast-cloud move owner-inbox alerts and device registration. Evaluate chat event coverage separately. | Device tests pass with one sender per installation. The Node server needs no Apple configuration. |
| 4 | Relay Node, Control and Cloud measure remaining repairs. Relaycast adds the conditional binding only if needed. | All identity readers agree and old clients retain their history. |
| 5 | Relaycast and relaycast-cloud remove superseded behavior after each independent migration. | No supported writer, live queue item, legacy reader or retention obligation depends on the retired path. |

### Release and rollback rules

- Use [internal capabilities](../../packages/engine/src/engine/internalCapabilities.ts) for service operations. Advertise support only on hosts that implement and authorize it. Check the actual request path during rolling upgrades. Missing support must leave work pending or produce a clear unsupported result.
- Keep [OpenAPI](../../openapi.yaml), runtime responses, SDK contracts and conformance fixtures together. Use snake_case HTTP JSON, camelCase TypeScript methods and the existing `ok/data` and `ok/error` envelopes. Document internal compatibility routes, including legacy quote redaction. Treat supported API removals as breaking changes.
- Test SQLite, PostgreSQL and applicable actor and hosted adapters, including previous-server and previous-client combinations. Preserve applied migration names and checksums. Use additive changes and separate cleanup migrations. Never require a database downgrade to disable a writer.
- Roll out readers first, then one writer per operation. Log aggregate attempts, legacy usage, mismatches, retry age, duplicates and rejected claims without recording evidence, device tokens or message text. On a mismatch pause new writes, keep compatible readers and drain work using its original version. Never downgrade a protected message to a plain DM. Retire compatibility code only after the longest applicable retry, retention and supported-client window.
- This proposal authorizes no release, deployment, production migration, deletion or credential change. Handle those operations separately under the existing repository gates.

## Keep future product rules out of the engine

Add a short ownership rule to the contributing guidance and PR template. For a new route, stored field, reserved sender or SDK option, name the invariant, a second application that benefits, the service that decides policy, and what happens when that service is absent. Have an independent engine reviewer and the affected product maintainer review new boundaries.

Use a CI comparison against the existing baseline for new product IDs, hardcoded providers, branded notice text and business-specific enums. Also run a standalone fixture using a different organization, no Cloud account and no Apple credentials. It should exchange messages and use its own provider information without Agent Relay dependencies.

Keep related cleanup separate. Give agent cards neutral provider defaults, let the product configure MCP copy and analytics, and isolate Relayfile parsing and the Control enrollment HTTP client in adapters. Keep generic permissions enforced at message admission. Only change the policy format if a new product rule requires it.
