# Mobile push alerts (APNs)

A self-hosted server can push "Needs your input" to a person's iPhone or iPad
when an agent is waiting for them in Agent Relay. The control plane that owns
the request (Relay Control) sends a hint; Relaycast stores it and pushes fixed
text to the devices that person registered.

Only these owner-inbox alerts are pushed. DM and channel messages are not.

| Endpoint | Caller | Purpose |
| --- | --- | --- |
| `PUT /v1/mobile/push-device` | A person's agent token (`type: human`) | Register this device |
| `DELETE /v1/mobile/push-device` | Same | Unregister it |
| `POST /v1/notifications/owner-inbox` | An `oia_live_` alert credential | Accept an alert hint |

The actors gateway does not serve these routes (`404`).

## Settings

Set all three or none. Each also has a `_FILE` form that reads a mounted file.

| Variable | Value |
| --- | --- |
| `RELAYCAST_APNS_PRIVATE_KEY_BASE64` | The `.p8` signing key from Apple, base64 encoded |
| `RELAYCAST_APNS_KEY_ID` | The key's 10-character ID |
| `RELAYCAST_APNS_TEAM_ID` | The 10-character Apple team ID |

- **None set:** devices can still register, and the alert endpoint answers
  `503 owner_inbox_unavailable`.
- **Some set, or a malformed value:** the server does not start (exit `64`,
  naming the variable, never its value). Check a new key before a rollout; see
  [Check the key](#check-the-key-before-a-rollout).

The key must be allowed to send for every app topic you use, in the APNs
environment the app registers with (TestFlight and App Store builds use
production). A key restricted to the other environment fails with
`BadEnvironmentKeyInToken` in the log.

The server needs outbound HTTPS (443) to `api.push.apple.com`, and to
`api.sandbox.push.apple.com` for development builds.

## Register a device

```http
PUT /v1/mobile/push-device
Authorization: Bearer <the person's agent token>

{"device_token":"<lowercase hex>","environment":"production","apns_topic":"com.agentworkforce.relayipad.alpha"}
```

- `environment` is `production` or `sandbox`.
- `apns_topic` is the app's bundle ID. Each push goes out under the topic its
  device registered with. Accepted: `com.agentworkforce.relayipad` (the default
  when omitted) and `com.agentworkforce.relayipad.alpha`.
- A device token belongs to one person. Registering it again moves it.
- The server checks the credential used to register the device before each
  send. After replacing a credential, register again using the new one.
  Older registrations without a recorded credential also need to register
  again.
- An agent token that is not a person's gets `403 mobile_agent_required`.
- A device Apple reports as gone is deleted.

## Accept an alert

```http
POST /v1/notifications/owner-inbox
Authorization: Bearer oia_live_...

{"idempotency_key":"stable-key","request_id":"apq_example","expires_at":1792040000}
```

The body has exactly these fields. `request_id` starts with `apq_` or `huq_`.
`expires_at` is in Unix seconds, at most 24 hours ahead and no later than the
scope's expiry.

`202` with `{"ok":true,"data":{"accepted":true}}` means the alert is stored,
not that a device showed it. Repeating the same request is accepted again
without a second push.

| Status | Code | Meaning |
| --- | --- | --- |
| 400 | `invalid_hint`, `invalid_expiry` | Fix the request |
| 401 | `unauthorized` | Unknown, expired or revoked credential |
| 403 | `scope_unavailable` | The scope expired or was revoked, or the person is gone |
| 409 | `idempotency_conflict` | The key was used with another request or expiry |
| 413 | `body_too_large` | Over 2 KB |
| 429 | `not_accepted` | Over 24,000 new alerts for this scope in an hour |
| 503 | `owner_inbox_unavailable` | No APNs key is configured |

Delivery:

- An alert goes to at most 20 devices, chosen when it is first processed. A
  device registered later gets only new alerts.
- A retryable failure is retried per device, up to 10 attempts, 5 seconds to
  5 minutes apart, until the alert expires. Retries continue after a restart.
  Permanent APNs rejections and unregistered-device outcomes end delivery for
  that device.
- A lost reply from Apple can cause a repeat push. Both carry the same collapse
  ID, so the device replaces the first with the second.
- The push holds fixed text and an opaque ID, never the request's content:

```json
{"aps":{"alert":{"title":"Needs your input","body":"An agent is waiting for you in Agent Relay."},"sound":"default"},"owner_inbox":{"version":1,"notification_id":"<opaque>"}}
```

Delivery records are deleted seven days after the alert expires.

## Grant a control plane access

There is no API for this. An operator with database access adds two rows, after
confirming that the control-plane user really is this Relaycast person. A name
match is not proof.

- `owner_inbox_alert_scopes`: the one person this grant may alert.
- `owner_inbox_alert_credentials`: the SHA-256 of a credential for that scope.

Generate the credential into a private file. It never goes on a command line,
into a log or into a message:

```sh
umask 077
node -e 'process.stdout.write("oia_live_" + require("crypto").randomBytes(32).toString("base64url"))' > alert-credential
node -e 'process.stdout.write(require("crypto").createHash("sha256").update(require("fs").readFileSync("alert-credential")).digest("hex"))' > alert-credential.sha256
```

Insert the rows (PostgreSQL; times are Unix seconds). Only the hash is stored:

```sh
psql "service=<owner connection>" -v ON_ERROR_STOP=1 \
  -v scope=<new scope id> -v workspace=<relaycast workspace id> -v person=<relaycast agent id> \
  -v ref='<who verified this and where>' -v hash="$(cat alert-credential.sha256)" <<'SQL'
BEGIN;
INSERT INTO owner_inbox_alert_scopes (id, workspace_id, recipient_id, authority_ref, expires_at)
SELECT :'scope', a.workspace_id, a.id, :'ref', extract(epoch FROM now() + interval '90 days')::bigint
  FROM agents a
 WHERE a.workspace_id = :'workspace' AND a.id = :'person' AND a.type = 'human' AND a.status <> 'released';
INSERT INTO owner_inbox_alert_credentials (token_hash, scope_id, expires_at)
SELECT :'hash', s.id, s.expires_at FROM owner_inbox_alert_scopes s WHERE s.id = :'scope';
SELECT count(*) AS must_be_1 FROM owner_inbox_alert_credentials WHERE scope_id = :'scope';
COMMIT;
SQL
```

If `must_be_1` is `0`, no live person matched and nothing was added.

On SQLite, open the server database with `sqlite3 /path/to/relaycast.db`.
Use a new scope ID, the verified workspace and agent IDs, and the contents of
`alert-credential.sha256`. Replace the placeholders inside their SQL string
literals and double any single quote in a value:

```sql
.bail on
PRAGMA foreign_keys = ON;
BEGIN IMMEDIATE;
INSERT INTO owner_inbox_alert_scopes (id, workspace_id, recipient_id, authority_ref, expires_at)
SELECT '<new scope id>', a.workspace_id, a.id, '<verification reference>', unixepoch('now', '+90 days')
  FROM agents a
 WHERE a.workspace_id = '<workspace id>' AND a.id = '<agent id>'
   AND a.type = 'human' AND a.status <> 'released';
INSERT INTO owner_inbox_alert_credentials (token_hash, scope_id, expires_at)
SELECT '<sha256 hash>', id, expires_at FROM owner_inbox_alert_scopes WHERE id = '<new scope id>';
SELECT count(*) AS must_be_1 FROM owner_inbox_alert_credentials WHERE scope_id = '<new scope id>';
COMMIT;
```

A scope cannot be moved to another person or workspace; a trigger refuses it.
Revoke it and create a new one. To rotate a credential, add a second one to the
same scope, switch the control plane over, then revoke the first.

```sql
-- PostgreSQL
-- Stop one credential:
UPDATE owner_inbox_alert_credentials SET revoked_at = extract(epoch FROM now())::bigint WHERE token_hash = '<hash>';
-- Stop the whole grant, including alerts not yet sent:
UPDATE owner_inbox_alert_scopes SET revoked_at = extract(epoch FROM now())::bigint WHERE id = '<scope id>';
```

```sql
-- SQLite
UPDATE owner_inbox_alert_credentials SET revoked_at = unixepoch() WHERE token_hash = '<hash>';
UPDATE owner_inbox_alert_scopes SET revoked_at = unixepoch() WHERE id = '<scope id>';
```

## Check the key before a rollout

A bad key stops the server, so check the three values where they are stored.
Run `relaycast-engine verify-apns` with the same environment the server will
use. For a global install, the command is available on your PATH. To check
replacement files, unset the corresponding direct values
for this invocation so they cannot override the files:

```sh
env -u RELAYCAST_APNS_PRIVATE_KEY_BASE64 -u RELAYCAST_APNS_KEY_ID -u RELAYCAST_APNS_TEAM_ID \
  RELAYCAST_APNS_PRIVATE_KEY_BASE64_FILE=./p8.b64 \
  RELAYCAST_APNS_KEY_ID_FILE=./key-id \
  RELAYCAST_APNS_TEAM_ID_FILE=./team-id \
  relaycast-engine verify-apns
```

For a standalone binary downloaded into the current directory, replace the
last line with `./relaycast-engine-$V-$T verify-apns` using the version and
platform from the filename (include `.exe` on Windows). For a one-off npm
installation, use `npx --package=@relaycast/engine -- relaycast-engine verify-apns`.
The command prints `ok` or a configuration error and never prints the values. This checks
the format. Apple verifies key and topic access on a real push.

## When a push does not arrive

| Look at | Meaning |
| --- | --- |
| No row in `mobile_push_devices` for the person | The app has not registered |
| No row in `owner_inbox_alerts` | The control plane sent nothing, or was refused |
| An alert with `planned_at` but no `owner_inbox_alert_deliveries` | No device was registered when it was processed |
| `status = 'delivered'` | Apple accepted it; check the phone's notification settings |
| Log line `owner inbox push not delivered` | `reason` has Apple's answer |

`device_token` identifies a phone. Do not paste it into tickets or chat.
