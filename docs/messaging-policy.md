# Messaging policy

Who may message whose agents in a workspace. Control (AgentWorkforce/relay-control,
`docs/messaging-scope.md`) owns the settings and computes each person's effective scope;
it pushes a full snapshot to the engine, and the engine enforces it wherever a message is
admitted.

**Dark by default.** A workspace with no stored policy, or with mode `off`, behaves exactly
as before: everyone in the workspace may message everyone. Nothing changes until Control
pushes a policy in mode `audit` or `enforce`.

## The rule

Each agent may have an owner (a person). For a message from agent S to agent R:

1. **Mode `off`**, a self-message, or **R has no known owner**: allowed. (An unowned
   recipient has nobody to protect; in `audit` mode it is logged as
   `messaging_policy.unowned_recipient`.)
2. **Always allowed**, guests included:
   - S's owner is R's owner (your own agents);
   - both owners are admins (admin to admin);
   - a reply in a conversation R started (see [Reply exception](#reply-exception)).
3. **Guests** never count as senders under `everyone` or `teams`. A guest may message
   person P's agents only with a guest grant (guest to P), whatever P's scope.
4. Otherwise R's owner's **effective scope** (already narrowed by the workspace default;
   an owner Control did not list in `people` falls back to `defaultScope`):
   - `everyone`: any non-guest sender, including an unowned one;
   - `teams`: only a sender whose owner shares at least one team with R's owner;
   - `only`: only R's owner (rule 2) and the people in their `allow` list.

An agent with no known owner sending a message is a non-member with no teams, so only an
`everyone` recipient admits it.

Ordinary channels are out of scope: their posts and thread replies are not gated. A
channel that backs a DM or group DM is that conversation, so every way of writing into it
is checked (see below).

## Rollout modes

| Mode | Effect |
| --- | --- |
| `off` | No check. One cached read of the policy row per workspace every 5 s; no other query. |
| `audit` | Evaluate, log one `messaging_policy.would_deny` line, deliver anyway. |
| `enforce` | Refuse with the same `404 agent_not_found` a missing agent gets, so a denial does not reveal that the agent exists. Logs `messaging_policy.denied`. |

Log lines are one JSON object on stderr (`console.warn`):
`{"event":"messaging_policy.would_deny","workspace_id":…,"from_agent_id":…,"to_agent_id":…,"reason":…,"surface":…}`.
They never carry message content. `reason` is the rule that decided (for example
`not_in_allow_list`, `no_shared_team`, `guest_without_grant`); `surface` is the admission
path (`dm`, `group_dm.create`, `group_dm.post`, `group_dm.add_participant`,
`thread.reply`, `channel.dm_post`, `webhook.dm_post`, `integration.dm_post`,
`action.invoke`, `action.release`).

## Where it is enforced

Inside the engine functions, so every caller (HTTP, A2A, MCP, SDKs, node sockets) is
covered:

| Path | Check | Denial in `enforce` |
| --- | --- | --- |
| `sendDm` (`POST /v1/dm`, `/v1/dm/guarded`, and the A2A routes over it) | sender to recipient, after the recipient resolves (and, for a guarded DM, after `expected_recipient_id` matched) | `404 agent_not_found`. A guarded DM with a wrong id is `409 recipient_identity_mismatch`, as for a missing agent |
| Group DM create | creator to each named participant | `404 agent_not_found` |
| Group DM post | sender to every other active participant | `404 agent_not_found` (the whole post is refused) |
| Group DM add participant | requester to invitee | `404 agent_not_found` |
| Thread reply on a DM-backed parent | replier to every other active participant | `404 agent_not_found` |
| Channel post into a DM-backed channel (`POST /v1/channels/:name/messages`, attachments included) | sender to every other active participant | `404 channel_not_found`, as for a non-participant (the whole post is refused) |
| Inbound webhook bound to a DM-backed channel (`POST /v1/hooks/:id`) | the hook's agent to every active participant | `404 webhook_not_found` |
| Relayfile integration message into a DM-backed channel | the integration agent to every active participant | skipped as `channel_not_found` |
| Action invoke with a handler agent | caller agent to handler agent | `404 action_not_found` |
| Agent release (`/v1/agents/release`, the `release` action) | caller agent to target agent, after the name resolves and before the token-generation guard | `404 agent_not_found`, whatever `expected_token_hash` says |
| Exact release (`/v1/agents/release-exact`) | caller agent to target agent, after the name resolves and before the identity guard | `409 agent_identity_mismatch` "with expected identity is absent", whatever `expected_agent_id` says; the claimed invocation fails with that code |

A channel backs a DM or group DM when a `dm_conversations` row names it. Thread replies
on any message in such a channel, including one posted through the channel route, are the
thread-reply row above. Messages cannot be edited, and a file reaches a DM only as an
attachment of a checked post. Reactions are not gated.

A denial answers exactly what a missing agent gets on that route, so no guard tells the
caller that the agent exists: the policy runs after the name resolves and before any
identity or generation guard. A guarded DM is the one exception in order: a caller that
already names the agent's immutable id knows it exists, so the id check runs first.

The owner-approval decision notice (a system message) is never gated. A workspace-key or
node caller has no caller agent and is not gated. See [Known limitations](#known-limitations)
for spawn and node-hosted actions.

### Discovery

For an **agent** caller in `enforce` mode, these drop the agents it may not message:

- `GET /v1/agents/presence`, `GET /v1/console/agents`, `GET /v1/directory/agents` and
  `GET /v1/directory/search` (directory entries without a source agent stay);
- `GET /v1/directory/agents/:slug`: `404 directory_agent_not_found`, as for a missing slug;
- `GET /v1/console/stats`: `unique_agents` counts only the agents it may message;
- `POST /v1/route`: only agents it may message are candidates (none left is
  `404 route_not_found`);
- `GET /v1/channels/:name/members` of a DM-backed channel (ordinary channels are out of
  scope).

A reply grant in any conversation counts as "may message" here. In `audit` mode nothing is
hidden; one `messaging_policy.would_hide` line reports how many would be. Workspace-key
and observer callers see everything, as before. Websocket presence events
(`agent.status.*`) are broadcast to the whole workspace stream and are not filtered:
hiding is best-effort there.

`GET /v1/agents?visible_to=<agentName>` (workspace key) and
`GET /internal/workspaces/:id/agents?visible_to=<agentName>` (internal secret) return the
roster as that agent may see it. Without `visible_to` they return everything.

## Reply exception

A reply is allowed in **the conversation the other side started**, and only there. A
conversation is one DM or group DM (`dm_conversations.id`); a DM thread reply or a post
into a DM-backed channel is in that channel's conversation.

When a message from agent B into conversation C is accepted, the engine records that each
other participant A may answer B in C: a row `(workspace, from=A, to=B, conversation=C,
granted_at)` in `messaging_reply_grants`, written in the same atomic admission as the
message. So B's post in a group lets the group answer B in that group, never open a new
DM with B; B's DM lets A answer in that DM, not in a group. Grants are written only while
the workspace mode is not `off` (no write amplification while the policy is dark),
refreshed at most hourly per grant by each process, ignored after 30 days, and pruned on
the next policy push.

`reply_to_message_id` (on `POST /v1/dm`, and the parent of a DM thread reply) is also a
reply, even without a stored grant (for example a message sent before the policy was
switched on), when it names a message the recipient posted **in this same conversation**,
within the same 30 days, and the sender is still a participant. A message from another
conversation is no reply.

Paths that are not a conversation (action invoke, release, group DM create) have no reply
exception. A new group is a conversation its creator starts.

## Control contract

```
PUT /internal/workspaces/:workspaceId/messaging-policy
Authorization: Bearer <RELAYCAST_INTERNAL_SECRET>

{ "relaycastWorkspaceId": str,   (optional; must equal :workspaceId)
  "workspaceId": str,            (optional; Control's own id, accepted and ignored)
  "generation": <positive int, monotonic per workspace>,
  "expectedGeneration": <int >= 0, below generation>,  (optional; compare-and-set)
  "mode": "off" | "audit" | "enforce",
  "defaultScope": "everyone" | "teams",
  "people": [{ "personId": str, "scope": "everyone" | "teams" | "only",
               "allow": [personId], "teams": [teamId], "admin": bool, "guest": bool }],
  "guestGrants": [{ "guestId": personId, "personId": personId }],
  "agents": [{ "agentId": str, "personId": personId }] }
```

- `:workspaceId` is the Relaycast workspace id; an unknown workspace is `404 not_found`.
  A body whose `relaycastWorkspaceId` names another workspace is
  `400 workspace_mismatch`, before anything is read or written.
- The body is validated strictly (unknown fields refused, see [Limits](#limits)).
  Duplicates are refused, as is any reference to a person not in `people`, a guest grant
  whose `guestId` is not a guest, and a person who is both admin and guest. `agents` is
  optional (absent, no agent has an owner and everything is allowed). The field names are
  Control's (camelCase), not the engine's usual snake_case.
- The snapshot replaces the stored one in one transaction (SQLite transaction, D1 batch
  or PostgreSQL transaction). Concurrent pushes cannot interleave: the transaction is
  fenced on the stored generation **and** body fingerprint, so of two pushes at the same
  generation with different bodies exactly one is applied whole and the other is
  `409 stale_generation`. Of identical concurrent pushes one is applied and the rest are
  replays.
- **Any change to the body needs a new generation**, a change to `agents` (an agent's
  owner) included: the same generation with a different body is `409 stale_generation`
  (`error.details` carries the stored `{ generation, mode }`), as is any lower generation.
  An identical replay of the stored generation is `200` with `replayed: true` and writes
  nothing. `relaycastWorkspaceId`, `workspaceId` and `expectedGeneration` are not part of
  the body compared.
- `200` → `{ workspace_id, generation, mode, replayed }`.

### Compare-and-set (`expectedGeneration`)

Without `expectedGeneration`, any newer generation replaces whatever is stored. With it,
the push applies only if the stored generation is **exactly** `expectedGeneration`
(`0`: no policy stored yet). Otherwise it is `409 generation_mismatch` and nothing is
written:

```
409 { "ok": false,
      "error": { "code": "generation_mismatch",
                 "message": "Expected stored generation 4, but the stored generation is 5",
                 "details": { "generation": <stored>, "mode": <stored> } } }
```

`details` has the same shape as for `stale_generation`: the stored generation and mode
(`0` and `off` when nothing is stored).

- **Atomic.** The comparison is part of the write itself: the upsert of the policy row
  replaces it only `WHERE generation = expectedGeneration` (and the generation is newer),
  and the fence after it rolls the whole transaction back unless the row then holds
  exactly this push. With `expectedGeneration` above 0 a fresh insert can never apply
  (it carries a placeholder fingerprint the fence refuses), so a row removed after the
  pre-read (a workspace drain) is a mismatch at generation 0, never recreated. The
  pre-read only answers early; a write landing between it and the transaction is caught
  inside the transaction (SQLite, D1 batch and PostgreSQL alike).
  Of concurrent pushes expecting the same generation, exactly one applies and the others
  are `generation_mismatch`, whatever their generations. An identical copy of the winning
  push is a replay (`200`, `replayed: true`) and writes nothing: the fence admits only the
  transaction whose own upsert wrote the row (it carries a per-push mark until the same
  transaction restores the body's fingerprint).
- **Validation.** An integer from 0 to 2^53 - 1, and below `generation` (a push expecting
  its own generation or a higher one could never apply). Anything else, `null` included,
  is `400 invalid_request`.
- **Replays.** An identical replay of the stored generation (same generation, same body)
  answers `200` with `replayed: true` **whatever `expectedGeneration` says**, and writes
  nothing: the stored policy is already exactly what the push asks for, so nothing would
  be overwritten. A retry after a timeout whose first attempt did apply is therefore a
  replay, not a mismatch.
- **Order.** With `expectedGeneration`: a replay is `200`; then a stored generation other
  than `expectedGeneration` is `409 generation_mismatch`, even when the pushed generation
  is not newer either; then the write. (A matching push always has a newer generation, so
  it is never `stale_generation`.)
- **Cache.** Only an applied push is written through to the serving process's cache. A
  mismatch leaves the cached policy as it was.

**How Control uses it.** Send `ours`, the generation Control knows it stored last (`0` if
it never stored one), as `expectedGeneration` on every push. That closes the two
overwrite races of the sync worker (relay-control#663):

1. *Read-then-PUT window.* Another writer that lands after Control's read, at a generation
   above `ours` and below the push's own, is no longer overwritten: the push is
   `generation_mismatch` and carries the writer's generation and mode.
2. *Stale sent record.* Whether the engine stored a push is decided by the engine, not by
   Control's record. After a crash, timeout or non-409 error, retry the same body with the
   same `expectedGeneration`: `200 replayed: true` means it had applied, and Control may
   set `ours` to that generation; `generation_mismatch` means someone else wrote (or,
   with `details.generation` equal to the push's own, a different body at that
   generation), and the record must not count it as Control's.

On `generation_mismatch`, Control treats `details.generation` as a foreign write and
reconciles it (adopt it, or decide to replace it) rather than retrying blindly. Retrying
with `expectedGeneration` set to `details.generation` is a deliberate overwrite of that
write.

```
GET /internal/workspaces/:workspaceId/messaging-policy   → { generation, mode }
```

For Control's health checks. A workspace with no policy answers `{ generation: 0, mode: "off" }`.

The actors gateway forwards both routes, and the internal roster route, to the workspace's
actor; the policy body may be up to 16 MiB there (`MESSAGING_POLICY_MAX_BODY_BYTES`).

### Limits

`MESSAGING_POLICY_LIMITS` (exported from `@relaycast/engine/gateway`):

| Limit | Value |
| --- | --- |
| `people` | 10,000 |
| `allow` entries per person | 50 |
| `allow` entries across all people | 25,000 |
| `teams` entries per person | 100 |
| `teams` entries across all people | 25,000 |
| `guestGrants` | 10,000 |
| `agents` | 50,000 |
| id length (`personId`, team ids, `guestId`, `agentId`, both workspace ids) | 1 to 64 characters |
| id characters | printable ASCII (`!` to `~`) without `"` or `\` |
| `generation` | 1 to 2^53 - 1 |
| `expectedGeneration` (optional) | 0 to 2^53 - 1, below `generation` |

With every list full and every id at 64 characters the body is about 13.6 MiB, under the
16 MiB gateway cap. A body over a limit is `400 invalid_request`.

## Propagation

Each engine process caches a workspace's policy keyed by `(workspace, generation)`. It
rereads the stored generation at most every 5 seconds and reloads the snapshot only when
the generation changed. A push that applies is written straight into the cache of the
process that served it (the pushed snapshot replaces the cached one at once); other
processes (or actors) follow on their own recheck, within 5 seconds. A push that does not
apply there (it lost a race) leaves the cached policy in place, due for a recheck. A
snapshot read is checked against the generation read again after it, so a push landing
mid-read is never cached as a mix of two generations.

A process caches up to 1,000 workspaces. When full it evicts the least recently used
workspace in mode `off` (or with no policy) first, and only when there is none the least
recently used of all, so the workspaces that enforce are the last to lose their fallback
(see below).

### Read failures

A failure reading the policy never fails a send in a workspace the policy is not
enforcing, and never loosens one this process already holds in `enforce`:

- **A cached policy**, in any mode: it is used, `enforce` included, and the read is
  retried after one second. A process holds the policy once it has read it once, or
  served the push that stored it (write-through), so a failed read right after a push
  still enforces it; it keeps it across rechecks, lost push races and a read that was
  in flight when the push landed and then failed, and loses it only to eviction (mode
  `off` workspaces go first).
- **No cached policy**: the send is allowed as in mode `off`, and
  `messaging_policy.read_failed` is logged (`"using":"off"`). Nothing is cached, so the
  next send reads again. **This is the remaining fail-open case:** a process that has
  never read the workspace's policy (a cold start, or one that never served its push),
  or that evicted it with more than 1,000 workspaces not in mode `off` cached, admits
  sends in an `enforce` workspace while the policy tables are unreadable to it. It
  enforces again on the first read that succeeds. The same holds for a process that
  cached a looser policy (for example `off`, or `audit`) before another process served
  an `enforce` push: it keeps using the looser policy while its reads fail.
- **`audit`**: a failed reply-grant or recipient read admits the send and logs
  `messaging_policy.check_failed`.
- **`enforce`**: a failed reply-grant or recipient read fails the send (the engine cannot
  decide, and the send's own writes would fail on the same database).

## Known limitations

- Built-in `spawn` names a node, not an existing agent, and an action whose handler is a
  node rather than an agent has no recipient agent: neither is gated. Gating them on the
  node's owner is a follow-up. A registered spawn alias with a handler agent is an action
  invoke and is gated.
- After a push, processes other than the one that served it keep the previous policy for
  up to 5 seconds, so a narrowing takes up to 5 seconds to apply everywhere.
- Websocket presence events are not filtered (see [Discovery](#discovery)).

## Storage

SQLite migration `0096_messaging_policy.sql`, PostgreSQL `0023_messaging_policy.sql`, and
the bundled actor migrations add, each keyed by `workspace_id` (cascading on workspace
delete and drained by bounded workspace deletion):

- `messaging_policies` (`workspace_id` primary key, `generation`, `mode`, `default_scope`,
  `fingerprint`, `updated_at`);
- `messaging_policy_people`, `messaging_policy_guest_grants`, `messaging_policy_agents`;
- `messaging_reply_grants` (keyed by workspace, both agents and the conversation).

All are additive: no backfill, and no existing row changes.
