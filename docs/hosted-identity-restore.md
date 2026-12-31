# Hosted identity restore contract

This workspace-admin operation revives three exact released hosted identities.
It does not register replacement identities or change ordinary recovery rules.
The Cloud/relay-control coordinator must own the grant and encrypted local
participant handoff. The engine never reads their databases.

This is an operator contract, not permission to execute it. A production run
requires reviewed exact service heads, deployment and migration approval, a fresh
read-only preview, and the owner's separate approval for the exact restore.

## Reviewed manifest and preview

`POST /v1/agents/hosted-restore/plan` accepts an operation UUID, replacement grant UUID, Cloud workspace,
owner hash, and exactly three targets. Each target pins the immutable agent ID,
original name, original direct-machine ID, exact release timestamp, and all
retained 1:1 conversation reservation IDs. Target IDs/names/machine IDs must be
distinct. Verify original addresses independently: the engine can validate
present collisions, but the released row does not establish a missing historical
machine ID. Do not infer it from the current registration format.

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
   transaction/D1 batch revives all three original rows, inserts their direct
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
