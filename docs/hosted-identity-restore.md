# Hosted identity restore contract

This workspace-admin operation revives 1–10 exact released hosted identities per reviewed batch.
It does not register replacement identities or change ordinary recovery rules.
The Cloud/relay-control coordinator must own the grant and encrypted local
participant handoff. The engine never reads their databases.

This is an operator contract, not permission to execute it. A production run
requires reviewed exact service heads, deployment and migration approval, a fresh
read-only preview, and the owner's separate approval for the exact restore.

## Reviewed manifest and preview

`POST /v1/agents/hosted-restore/plan` accepts an operation UUID, replacement grant UUID, Cloud workspace,
owner hash, and 1–10 targets. Each target pins the immutable agent ID,
original name, original direct-machine ID, exact release timestamp, and all
retained 1:1 conversation reservation IDs. Target IDs/names/machine IDs must be
distinct. Verify original addresses independently: the engine can validate
present collisions, but the released row does not establish a missing historical
machine ID. Do not infer it from the current registration format.

Before prepare, the coordinator must verify that `grant_id` exists, is live,
and belongs to the manifest owner and Cloud workspace, with the intended user,
organization, OAuth client and resource. Repeat these checks while holding its
grant and participant locks immediately before activation. Relaycast verifies
UUID syntax and hosted owner/workspace provenance; it has no grant database and
cannot establish grant existence or ownership. A UUID alone is not evidence.
Keep the authoritative grant-check result with the reviewed operator manifest.

Any holder of a valid workspace key can call these endpoints. They are not
restricted to a separate operator role. The handoff secret protects sealed
credentials and exact-operation retries; it does not narrow workspace-key
authority. Scope and protect that key accordingly.

The plan only reads. It checks hosted provenance, owner/workspace, exact release
reason/generation, no existing routing or memberships, no name/address conflict,
and the exact retained 1:1 pair reservations. It returns a digest bound to the
canonical manifest and full before-images, with the intended row changes.
Authorship never grants channel or group membership. No token is issued and no
journal is written by preview. No credential verifier or before-image is exposed
in its response.

## Durable phases

1. The coordinator persists a random 32-byte handoff secret encrypted with its
   existing credential encryption. It persists the exact manifest/digest and
   local row IDs before calling the engine.
2. `POST .../prepare` accepts the manifest, preview digest and handoff secret.
   It saves full before-images and newly issued, encrypted agent credentials in
   `hosted_identity_restores`. It changes no agent, node or membership. The
   original tombstones still cannot authenticate. Its `credentials` response
   contains the tokens and must never be logged or stored unencrypted.
3. A repeated prepare with the exact operation, manifest, digest and secret
   recovers the same credentials. A different key or manifest conflicts. A lost
   response never causes an additional rotation. The coordinator persists its
   encrypted participant handoff and pending reconnect bindings locally.
4. While holding its grant and participant locks and rechecking the live grant,
   the coordinator calls `POST .../activate` with the same handoff. One engine
   transaction/D1 batch revives all selected original rows, inserts their direct
   nodes/bindings and proven DM memberships, sets `metadata.chat_grant_id` to the reviewed replacement grant, preserving all other metadata, and appends identity audit entries.
   PostgreSQL locks the target agents; bounded compare-state statements keep
   each D1 statement below its parameter limit. A stale check changes no identity.
5. The coordinator records activation and allows an authenticated chat on the
   replacement grant to claim a pending reconnect reservation. It must not invent
   an old ChatGPT session ID or move any existing subscription.

`GET .../:operation_id` reads only the durable phase and digest. An `active`
receipt records what committed; it does not assert that no later user action
renamed, rotated or released an identity. An activation retry returns a no-op
only for the original live credential generation. A database/HTTP error has an
unknown outcome: inspect status and resume the same operation, never mint a new
operation ID to bypass a conflict.

## Resource limits

Each workspace may have at most 10 prepared operations. The quota is checked
inside the atomic prepare write, including concurrent PostgreSQL requests.
Retries of an existing operation continue to work at capacity; cancelling an
unused prepared operation frees one slot. Active and cancelled receipts remain
for reconciliation and audit. A prepared operation does not expire silently:
operators must reconcile unknown outcomes before cancelling stale preparations.

The sealed credential payload is limited to 64 KiB, with 1–10 credentials and a
maximum of 4096 characters per token. Oversized persisted payloads are rejected
before decryption. Cancel clears the sealed payload. Active receipts retain it
encrypted so exact-operation retries can verify the original live generation;
there is no automatic active-receipt deletion or secret-retention expiry.

## Cancellation and rollback map

Preparation overwrites no identity state. `POST .../cancel` changes a prepared
receipt to cancelled and clears the sealed handoff. It retains the manifest,
before-images and audit. A repeated cancellation is a no-op. The coordinator
then removes only its still-unclaimed local participant/reservation rows after
comparing their exact IDs and encrypted generations. If local compensation fails,
resume it from that receipt; do not run generic identity release.

After activation, cancellation always refuses with
`restore_forward_repair_required`. An identity may already have authenticated or
read retained history, even without a new message. Automatic rollback cannot
prove that access never happened. Preserve the receipt and before-images, fence
the identities only under a separately reviewed repair, and do not erase history
or re-enable old credentials. No automatic rollback changes an existing grant,
subscription, replacement identity, delivery or historical message.

## Fence-fast forward repair

Prepare this repair scope and approval alongside the restore so an unexpected
post-activation result can be contained promptly. These are production writes
and require the owner's approval; the restore approval does not imply it.

1. Pause coordinator retries and customer reconnect processing for this operation.
   Preserve the operation receipt, exact manifest, before-images, participant row
   IDs and encrypted handoff. Read current Relaycast status and each manifest
   identity; retain the immutable IDs even if their names changed.
2. For each manifest identity still present, use its verified current name with
   `POST /v1/agents/{current_name}/revoke-token`, authenticated by the workspace
   key, and JSON `{ "expected_agent_id": "<original immutable ID>",
   "actor": "restore-operator", "reason": "hosted restore containment" }`.
   Supply the validated origin actor header. Use the approved operator client;
   never put workspace keys or returned credentials in shell arguments or logs.
   This endpoint checks the expected immutable ID and atomically replaces the
   current and previous shared token authority, deletes device tokens, fences
   the direct-node credential, retires sender incarnations and disconnects the
   direct node. If a name now identifies a different ID, it returns conflict:
   stop and re-read by immutable ID, never revoke the new name holder.
3. Verify each response identifies the original ID, record its revoke audit ID,
   and verify that the restored token can no longer authenticate. An HTTP error
   has an unknown outcome: inspect the live generation and audit before retrying.
   Keep identities, names, addresses, messages and memberships intact. Do not
   attempt to undo disclosure of history or restore former recovery proofs.
4. Keep local participant/reconnect records disabled under their own approved
   exact-ID coordinator repair until the incident is reviewed. The Relaycast
   fence does not revoke the replacement grant, change its sender policy or
   subscription, or prevent another workspace administrator issuing new tokens.
   Resume only through a separately reviewed repair with fresh credentials.

## Migration composition

This change reserves SQLite `0102_hosted_identity_restores.sql` and PostgreSQL
`0032_hosted_identity_restores.sql`, avoiding the pending private-evidence
migration filenames. Before merge, recheck current main and pending migrations;
if an earlier migration lands first, rebuild the full PostgreSQL snapshot and
journal against that schema and rerun migration checks and real-PG conformance.
A free filename does not eliminate schema-snapshot composition requirements.

## Verification

Verify the original immutable IDs, names and addresses, readable authorized DM
history, unchanged replacement identity and subscription, and successful chat
reconnects. Wakes need their own verified subscription and observed receipt;
restored identity/history alone does not establish automatic reception.

The local conformance suite covers real SQLite and D1-shaped atomic batches,
credential non-usability before activation, same-token retry recovery, read-only
preview, wrong scope/generation refusal, a race at batch entry, retained history,
cancellation, D1 parameter limits, and rollback on a late audit write failure.
The same conformance cases support the separate real-PostgreSQL test mode.
