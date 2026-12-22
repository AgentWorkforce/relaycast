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
| `sendDm` (`POST /v1/dm`, `/v1/dm/guarded`, and the A2A routes over it) | sender to recipient, after the recipient resolves | `404 agent_not_found` |
| Group DM create | creator to each named participant | `404 agent_not_found` |
| Group DM post | sender to every other active participant | `404 agent_not_found` (the whole post is refused) |
| Group DM add participant | requester to invitee | `404 agent_not_found` |
| Thread reply on a DM-backed parent | replier to every other active participant | `404 agent_not_found` |
| Channel post into a DM-backed channel (`POST /v1/channels/:name/messages`, attachments included) | sender to every other active participant | `404 channel_not_found`, as for a non-participant (the whole post is refused) |
| Inbound webhook bound to a DM-backed channel (`POST /v1/hooks/:id`) | the hook's agent to every active participant | `404 webhook_not_found` |
| Relayfile integration message into a DM-backed channel | the integration agent to every active participant | skipped as `channel_not_found` |
| Action invoke with a handler agent | caller agent to handler agent | `404 action_not_found` |
| Agent release (`/v1/agents/release`, `/v1/agents/release-exact`, the `release` action) | caller agent to target agent | `404 agent_not_found` |

A channel backs a DM or group DM when a `dm_conversations` row names it. Thread replies
on any message in such a channel, including one posted through the channel route, are the
thread-reply row above. Messages cannot be edited, and a file reaches a DM only as an
attachment of a checked post. Reactions are not gated.

The owner-approval decision notice (a system message) is never gated. A workspace-key or
node caller has no caller agent and is not gated. Built-in `spawn` names a node, not an
existing agent, so it is not gated; a registered spawn alias with a handler agent is an
action invoke and is.

### Discovery

For an **agent** caller in `enforce` mode, these lists drop the agents it may not message:
`GET /v1/agents/presence`, `GET /v1/console/agents`, `GET /v1/directory/agents` and
`GET /v1/directory/search` (directory entries without a source agent stay). In `audit`
mode nothing is hidden; one `messaging_policy.would_hide` line reports how many would be.
Workspace-key and observer callers see everything, as before.

`GET /v1/agents?visible_to=<agentName>` (workspace key) and
`GET /internal/workspaces/:id/agents?visible_to=<agentName>` (internal secret) return the
roster as that agent may see it. Without `visible_to` they return everything.

## Reply exception

When a message from agent B to agent A is accepted, the engine records that A may reply to
B: a row `(workspace, from=A, to=B, granted_at)` in `messaging_reply_grants`, written in
the same atomic admission as the message. Grants are written only while the workspace
mode is not `off` (no write amplification while the policy is dark), refreshed at most
hourly per pair by each process, ignored after 30 days, and pruned on the next policy push.

`POST /v1/dm` with `reply_to_message_id` naming a message the recipient sent into a DM
conversation with the sender is also a reply, even without a stored grant (for example a
message sent before the policy was switched on). A DM thread reply to a parent the
recipient wrote is the same.

## Control contract

```
PUT /internal/workspaces/:workspaceId/messaging-policy
Authorization: Bearer <RELAYCAST_INTERNAL_SECRET>

{ "generation": <positive int, monotonic per workspace>,
  "mode": "off" | "audit" | "enforce",
  "defaultScope": "everyone" | "teams",
  "people": [{ "personId": str, "scope": "everyone" | "teams" | "only",
               "allow": [personId], "teams": [teamId], "admin": bool, "guest": bool }],
  "guestGrants": [{ "guestId": personId, "personId": personId }],
  "agents": [{ "agentId": str, "personId": personId }] }
```

- `:workspaceId` is the Relaycast workspace id; an unknown workspace is `404 not_found`.
- The body is validated strictly (unknown fields refused): ids are 1 to 256 printable
  ASCII characters; at most 10,000 people, 50 `allow` and 100 `teams` entries per person,
  50,000 guest grants and 50,000 agents. Duplicates are refused, as is any reference to a
  person not in `people`, a guest grant whose `guestId` is not a guest, and a person who
  is both admin and guest. `agents` is optional (until Control sends it, no agent has an
  owner and everything is allowed). The field names are Control's (camelCase), not the
  engine's usual snake_case.
- The snapshot replaces the stored one in one transaction (SQLite transaction, D1 batch
  or PostgreSQL transaction).
- A generation at or below the stored one is `409 stale_generation` (`error.details`
  carries the stored `{ generation, mode }`). An identical replay of the stored generation
  is `200` with `replayed: true` and writes nothing.
- `200` → `{ workspace_id, generation, mode, replayed }`.

```
GET /internal/workspaces/:workspaceId/messaging-policy   → { generation, mode }
```

For Control's health checks. A workspace with no policy answers `{ generation: 0, mode: "off" }`.

The actors gateway forwards both routes, and the internal roster route, to the workspace's
actor; the policy body may be up to 16 MiB there.

## Propagation

Each engine process caches a workspace's policy keyed by `(workspace, generation)`. It
rereads the stored generation at most every 5 seconds and reloads the snapshot only when
the generation changed. A push invalidates the cache of the process that served it at
once; other processes (or actors) follow within 5 seconds.

## Storage

SQLite migration `0096_messaging_policy.sql`, PostgreSQL `0023_messaging_policy.sql`, and
the bundled actor migrations add, each keyed by `workspace_id` (cascading on workspace
delete and drained by bounded workspace deletion):

- `messaging_policies` (`workspace_id` primary key, `generation`, `mode`, `default_scope`,
  `fingerprint`, `updated_at`);
- `messaging_policy_people`, `messaging_policy_guest_grants`, `messaging_policy_agents`;
- `messaging_reply_grants`.

All are additive: no backfill, and no existing row changes.
