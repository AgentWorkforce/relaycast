# OP sender incarnation protocol v3

This opt-in source feature binds original local DMs and DM replies to a Control-approved logical runtime and its private-key possession proof. It is disabled without explicit authority configuration. It does not attest physical hardware or itself authorize credential disclosure. The actual installed Core/Gate mode remains unverified until operator cutover checks.

## Encoding

- Binary values use canonical base64url without padding. Ed25519 public keys are 32 raw bytes and signatures are 64 bytes. SHA-256 digests are 64 lowercase hexadecimal characters.
- Signing transcripts are UTF-8 compact JSON arrays of strings in the exact order below. JavaScript `JSON.stringify(array)` and compact `serde_json` serialization agree. A nullable expected/current ID is encoded as an empty string in the transcript.
- IDs, references and revisions are bounded visible ASCII strings of 1–255 characters. Request keys follow the existing `Idempotency-Key` visible-ASCII limit.
- A raw body is the exact received UTF-8 JSON, before parsing or reserialization. Signed-body middleware rejects a UTF-8 BOM and malformed UTF-8 before admission parsing. Proof-bearing sends do not accept query strings. An explicitly present empty proof header is an invalid qualified request; it cannot fall back to legacy admission.
- `packages/engine/src/__tests__/fixtures/op-sender-v3.json` contains fixed, public-test-key cryptographic vectors. Its fixed timestamps test serialization and signatures, not current admission. End-to-end admission tests create and sign fresh timestamped translations.

All Engine HTTP routes use the existing `{ok:true,data:...}` or `{ok:false,error:{code,message}}` envelope. Field names below are snake_case.

## Enrollment HTTP

These routes require the existing authenticated Engine agent. Workspace and numeric agent identity come from authentication, never from a claimed request identity. Gate forwards enrollment bodies unchanged through its opt-in port and pinned upstream actor credential.

`POST /v1/agent/sender-incarnation/challenge` accepts:

```text
{operation:"enroll"|"renew"|"retire", enrollment_request_id,
 approved_enrollment_ref, runtime_public_key, expected_current_id:string|null}
```

It returns `{challenge_id,challenge,expires_at,workspace_id,agent_id}`. The persisted challenge is a random 32-byte nonce, valid for 60 seconds, single-use and bound to the exact enrollment tuple.

`POST /v1/agent/sender-incarnation/enroll` accepts the same fields plus `challenge_id` and `signature`. Its transcript is:

```text
["relaycast.op-sender.enrollment.v3", operation, workspace_id, agent_id,
 enrollment_request_id, approved_enrollment_ref, expected_current_id||"",
 runtime_public_key, challenge_id, challenge]
```

The Engine verifies possession, resolves independent canonical enrollment and applies a current-epoch compare-and-swap. The response is:

```text
{sender_incarnation:{id,issued_at,workspace_id,agent_id,
 approved_enrollment_ref,runtime_public_key}}
```

Retirement also returns `retired:true`. Enrollment request IDs are stable across exact retries and conflict when their tuple changes. A retry returns its original public receipt without reviving a retired epoch. Expired, unused challenges are removed in bounded batches. Enrollment conditionally consumes and locks a live nonce before writing an epoch; cleanup rechecks that a candidate remains unused after any row-lock wait. Consumed challenges remain as signature witnesses for exact accepted-enrollment recovery.

`GET /v1/agent/sender-incarnations/:id` returns the same authenticated actor's public epoch record, including `retired_at`. Gate uses this to verify original runtime signatures. It supplies neither enrollment approval nor observer authority. No private runtime key is transmitted.

Renewal requires the same key, current epoch ID, a fresh challenge and current canonical enrollment. It preserves the epoch across ordinary bearer renewal. Replacement requires a new approved key and the expected old epoch; it retires the old epoch atomically. A retired key cannot be re-enrolled. Signed retirement requires the current key and challenge, and can safely deny further admission without a successful external resolver call. Identity takeover/recovery, unregister, location/provider replacement and hard deletion also retire affected epochs. Historical epochs survive actor deletion; they are terminal lifecycle records, not reusable grants. Retirement timestamps are clamped to be no earlier than issuance even if application and database clocks differ or a database update waited on an enrollment lock. Plain bearer rotation is not a new epoch. The existing receive-only `rgn_` socket and generic workspace credentials are not enrollment authority.

## Runtime send proof

Existing agent/Gate authentication and `Idempotency-Key` are required. Supported paths are exactly `/v1/dm` and `/v1/messages/<numeric_parent_id>/replies`. Qualified replies must belong to a local one-to-one DM.

- `Relay-Sender-Incarnation` contains the enrolled `incarnation_id`.
- `Relay-Sender-Proof` contains base64url-encoded UTF-8 JSON:

```text
{v:3,workspace_id,agent_id,incarnation_id,request_key,method:"POST",
 path,body_sha256,signature}
```

The runtime signs:

```text
["relaycast.op-sender.intent.v3",workspace_id,agent_id,incarnation_id,
 request_key,"POST",path,body_sha256]
```

`original_proof_sha256` means the digest of this transcript, excluding the signature and header encoding. In direct mode, the path and body digest must match the actual request. Missing proof headers preserve legacy, unknown provenance; partial or invalid proofs reject the request.

Core freezes the epoch, key, original bytes and signature for a logical operation. It must never silently retry that operation under a newer epoch or key. Numeric Engine `agent_id` and `workspace_id` are returned by enrollment; Gate's local agent UUID is not the Engine actor ID.

## Gate translation

Gate verifies the original bytes and signature using the same-actor Engine public record, applies its normal ACL and target normalization, and durably freezes the first exact final bytes, canonical target and mapping revision before dispatch. Retries recover that mapping without resolving a renamed recipient or changed policy again. Reusing the same Engine workspace/actor/request key with a different original epoch, route or body conflicts.

Protected operations must use the stored, pinned upstream actor token. They cannot use generic `asAgent` recovery, automatic 401 takeover, or workspace-key fallback. Gate strips any caller-supplied translation header and preserves the original runtime proof.

`Relay-Sender-Translation` contains base64url-encoded UTF-8 JSON:

```text
{v:3,translator_id,key_id,audience,purpose:"op-sender:attest",
 issued_at,expires_at,original_proof_sha256,final_path,final_body_sha256,
 target_kind:"agent"|"parent",target_id,mapping_revision,signature}
```

The HMAC-SHA256 transcript is:

```text
["relaycast.op-sender.translation.v3",translator_id,key_id,audience,
 "op-sender:attest",issued_at,expires_at,workspace_id,agent_id,
 incarnation_id,request_key,original_proof_sha256,"POST",final_path,
 final_body_sha256,target_kind,target_id,mapping_revision]
```

The signature is 32 bytes. The configured `key_id` selects a private, purpose-specific key under the exact translator ID and allowed Relay workspace IDs. The audience is the exact configured HTTPS Engine origin, without a path or trailing slash. Timestamps use exact UTC millisecond ISO strings, with no future issue time and a positive lifetime of at most 30 seconds.

A DM target is the actual numeric Engine recipient actor. A reply target is the exact numeric parent in the path. The mapping revision identifies the policy snapshot and immutable recipient snapshot and is bounded to 255 visible ASCII characters. The final body uses the Engine's supported recipient name/address syntax. A retry may refresh translation timestamps or rotate the selected translator key; these authentication fields are excluded from the stable admission fingerprint. An expired translation can recover only an already accepted identical receipt after its signature and immutable request binding verify. Expired translations never admit a fresh operation, and current configured translator keys remain required. Translator identity, target, mapping revision and final bytes remain bound.

Gate requires an explicit configured Relay workspace pin and stored numeric upstream actor. It must not infer the workspace from a workspace key, application UUID or caller metadata. Engine verifies the HMAC, original runtime signature, final bytes/path and resolved target, and requires the translator approved by canonical enrollment. A Gate-required enrollment cannot bypass Gate by omitting its translation. Ordinary Gate token bindings are immutable: replacement needs a fresh unbound token plus independently approved new runtime key and old-epoch compare-and-swap. Same-key renewal preserves the exact logical-runtime tuple.

## Canonical Control resolver port

Missing configuration returns `sender_incarnation_unavailable` (503). Import `controlSenderEnrollmentResolver` from `@relaycast/engine/adapters/control`. The existing `@relaycast/engine/ports` export remains available. The adapter calls an exact configured HTTPS endpoint at `/internal/v1/op-runtime-enrollments/resolve`, authenticates with a dedicated service bearer, refuses redirects and uses a five-second timeout. It bounds the response while streaming to 16 KiB. No endpoint or credential is enabled by default.

The strict request is:

```text
{purpose:"op-runtime-enrollment:resolve",operation:"enroll"|"renew"|"send",
 approved_enrollment_ref,workspace_id,agent_id,runtime_public_key,
 sender_incarnation_id:string|null}
```

The protected Control response is a raw strict object, without the Engine HTTP envelope:

```text
{active:true,enrollment_ref,revision,workspace_id,agent_id,
 logical_runtime_id,runtime_public_key,allowed_translator_id:string|null,
 observed_at,valid_until}
```

All identity/key/reference fields must match the authenticated tuple. Observation lifetime is positive and at most 60 seconds. Revisions are opaque equality tokens, not lexically ordered numbers. Observation endpoints retain exact millisecond precision in both database adapters, so a positive subsecond lifetime does not collapse in storage. Older observations of the same revision do not regress stored metadata; equal observation times with conflicting deadlines fail closed. A different revision within the same second is ambiguous and fails closed; a newer ordered observation may adopt a changed revision without changing the runtime epoch. These local snapshot rules do not establish global Control revocation ordering. A null translator explicitly approves direct mode; a string requires that Gate translator. The configured service identity, audience and purpose protect the resolver. A request field or peer's prose does not establish authority.

Control remains canonical for owner identity, application-to-Relay workspace mapping, operator-approved logical enrollment and grants. Engine stores lifecycle and accepted-event facts only; it adds no parallel owner or grant database.

## Acceptance, recovery and observer

Local SQL admission atomically commits the current-epoch fence, message, delivery effects, protected request binding, webhook outbox and workspace cursor. Qualified sends require an interactive transactional adapter and local recipients; external A2A dispatch is refused before admission. Nested helpers join the outer transaction. Transport fast paths run only after COMMIT, and a crash there leaves durable delivery work. Agent locks follow the same ordered recipient-lock convention as delivery allocation. A PostgreSQL deadlock retries the entire rolled-back unit rather than using an aborted inner transaction.

The durable request namespace is SHA-256 of `[workspace_id,agent_id,request_key]`, independent of epoch and route. Its fingerprint binds the original transcript digest, final path/body digest and stable translator/target/mapping information. Exact retry recovers the original receipt even after retirement and conveys no current grant. Initial qualified DMs, exact retries and outcome lookup return the same immutable admission-time delivery receipt. Qualified DMs do not park or overlay later live delivery state; `wait_ms` is ignored for waiting in this mode. Use the ordinary delivery-state API for subsequent acceptance or settlement. The entire signed raw body is frozen, including `wait_ms` and its omission/presence; the generic unsigned DM exclusion for wait budgets does not apply. Changed epoch, body, path, target or proof mode returns `idempotency_key_reused` (409). Protected claims survive generic 24-hour cleanup and KV expiry. Deletion of the original message scrubs copied receipt content, preserves its content-free binding and no-reissue tombstone, and returns 410. An unsigned send cannot reuse a protected claim. When qualification is configured, unsigned reply receipts retain their legacy parent-thread scope, parsed-field fingerprint (also after KV loss) and original 24-hour lifetime. A content-free actor/key namespace fence prevents an active legacy operation from being upgraded into a qualified send. SQL replay skips fresh-send notifications and does not extend the receipt lifetime when its KV cache was lost. With qualification disabled, unsigned replies retain the existing KV route behavior, while any previously protected claim remains fenced.

`POST /v1/agent/sender-incarnation/outcome` requires actual same-actor authentication and accepts `{request_key,incarnation_id,original_proof_sha256}`. It returns `{status:"missing"}` or `{status:"accepted",message_id,outcome:<original_public_operation_receipt>}`. A changed epoch or digest conflicts. A newer credential of the same immutable actor may recover an original outcome but cannot re-admit its send under a new epoch. DM outcome recovery shapes the stored delivery record into the public `delivery` receipt before removing private transport fields. Gate reconstructs the normal HTTP envelope from the raw operation receipt; lookup grants no runtime authority.

`GET /v1/messages/:id/sender-incarnation` requires an observer token with both `credential-intake:read` and `dms:read`, `include_dms:true`, and matching actor/conversation/date filters. Agent, node and workspace administrator credentials do not implicitly gain this purpose-specific read. A missing or out-of-scope message returns `message_not_found` (404), with the same response for both. Existing legacy messages return `{status:"unknown"}`. Qualified messages return:

```text
{status:"bound",purpose:"op-credential-intake.v3",message_id,workspace_id,
 agent_id,registration_epoch,approved_enrollment_ref,logical_runtime_id,
 accepted_at,original_proof_sha256,accepted_request_sha256,
 content:{accepted_text_sha256,current_text_sha256,unchanged},
 current:{local_observed_at,local_epoch_active,retired_at,enrollment_revision,
          observed_at,valid_until}}
```

No message text, private proof or grant is exposed. The broker/Control must compare accepted and current text digests and bind the exact independently fetched credential-request text. Editing a message cannot reinterpret the original proof as authority for new content. The observer never updates sender activity. Receipt replay, outcome and historical projection reads use the same transaction gate as admission, including on shared-memory SQLite; they cannot publish an uncommitted success that later rolls back.

`observed_at` and `valid_until` describe a bounded canonical snapshot. `local_observed_at` is a separate local lifecycle observation. Engine SQL fences local epochs only and does not serialize independent Control revocation globally. The final Control verifier must recheck active canonical enrollment and grant authority, issue short validity, and refuse disclosure when required authority ordering cannot be established.

## Errors and activation limits

Expected errors are `sender_incarnation_unavailable` (503), `sender_incarnation_invalid` (403), `sender_incarnation_stale` (409), `sender_enrollment_conflict` (409), `idempotency_key_reused` (409), and `sender_original_unavailable` (410). Errors and logs must not include payloads, tokens, private keys, signatures or authority responses.

Migration order is reconciled after the merged delivery-settlement and reply-intent lanes: SQLite `0091`/`0092` precede `0093_op_sender_incarnation`; PostgreSQL `0015`–`0017` precede sender tables `0018`, guards `0019` and feedback indexes `0020`. Journal indices and snapshot predecessors follow that order. Verify the actual deployed predecessor before applying migrations. Source review and fake-backed tests are not an activated credential service.

The PostgreSQL feedback-index upgrade requires the explicit writer drain and maintenance window in [the deploy ordering runbook](self-host-postgres.md#deploy-ordering). Its transactional index builds must not run alongside old servers still accepting writes.

Protected operator enrollment, service credentials, translator custody, actual installed-mode verification, reviewed deployment and positive/negative canaries remain required before activation. No OP token is stored in this repository. The final credential broker remains disabled until its independent authority and protected bootstrap prerequisites are complete.
