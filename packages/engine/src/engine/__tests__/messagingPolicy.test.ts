import { describe, expect, it } from 'vitest';
import {
  buildMessagingPolicySnapshot,
  decide,
  messagingPolicySnapshotSchema,
  type MessagingPolicySnapshotInput,
} from '../messagingPolicy.js';

/**
 * Rule matrix for the messaging policy decision (docs/messaging-policy.md).
 *
 * People: alice and bob share team `t1`; carol is on `t2`; dana is `only`
 * with alice in her allow list; erin and frank are admins; gina is a guest
 * with a grant to bob. Each person owns one agent `<name>-agent`; `stray` has
 * no owner.
 */
function snapshot(overrides: Partial<MessagingPolicySnapshotInput> = {}) {
  const people: MessagingPolicySnapshotInput['people'] = [
    { personId: 'alice', scope: 'everyone', allow: [], teams: ['t1'], admin: false, guest: false },
    { personId: 'bob', scope: 'teams', allow: [], teams: ['t1'], admin: false, guest: false },
    { personId: 'carol', scope: 'teams', allow: [], teams: ['t2'], admin: false, guest: false },
    { personId: 'dana', scope: 'only', allow: ['alice'], teams: ['t1'], admin: false, guest: false },
    { personId: 'erin', scope: 'only', allow: [], teams: [], admin: true, guest: false },
    { personId: 'frank', scope: 'only', allow: [], teams: [], admin: true, guest: false },
    { personId: 'gina', scope: 'everyone', allow: [], teams: ['t1'], admin: false, guest: true },
  ];
  return buildMessagingPolicySnapshot({
    generation: 1,
    mode: 'enforce',
    defaultScope: 'everyone',
    people,
    guestGrants: [{ guestId: 'gina', personId: 'bob' }],
    agents: [
      ...people.map((person) => ({ agentId: `${person.personId}-agent`, personId: person.personId })),
      { agentId: 'alice-second', personId: 'alice' },
      { agentId: 'dana-second', personId: 'dana' },
      // Listed with an owner Control did not send in `people`.
      { agentId: 'ghost-agent', personId: 'ghost' },
    ],
    ...overrides,
  });
}

const check = (from: string, to: string, ctx = {}, snap = snapshot()) => decide(snap, from, to, ctx);

describe('messaging policy decide()', () => {
  it('allows everything in mode off', () => {
    expect(check('gina-agent', 'dana-agent', {}, snapshot({ mode: 'off' }))).toEqual({ allow: true, reason: 'mode_off' });
  });

  it('decides the same way in audit and enforce (the mode only changes what a denial does)', () => {
    expect(check('carol-agent', 'bob-agent', {}, snapshot({ mode: 'audit' }))).toEqual({ allow: false, reason: 'no_shared_team' });
    expect(check('carol-agent', 'bob-agent', {}, snapshot({ mode: 'enforce' }))).toEqual({ allow: false, reason: 'no_shared_team' });
  });

  it('always allows a self-message and your own agents', () => {
    expect(check('dana-agent', 'dana-agent')).toEqual({ allow: true, reason: 'self' });
    expect(check('dana-second', 'dana-agent')).toEqual({ allow: true, reason: 'own_agent' });
  });

  it('always allows admin to admin, whatever the scope', () => {
    expect(check('erin-agent', 'frank-agent')).toEqual({ allow: true, reason: 'admin' });
    // An admin is not special toward a non-admin.
    expect(check('erin-agent', 'dana-agent')).toEqual({ allow: false, reason: 'not_in_allow_list' });
    expect(check('dana-agent', 'erin-agent')).toEqual({ allow: false, reason: 'not_in_allow_list' });
  });

  it('always allows a reply the recipient started', () => {
    expect(check('carol-agent', 'bob-agent', { replyGranted: true })).toEqual({ allow: true, reason: 'reply' });
    expect(check('gina-agent', 'dana-agent', { replyGranted: true })).toEqual({ allow: true, reason: 'reply' });
    expect(check('stray', 'dana-agent', { replyGranted: true })).toEqual({ allow: true, reason: 'reply' });
  });

  it('scope everyone admits any non-guest sender', () => {
    expect(check('carol-agent', 'alice-agent')).toEqual({ allow: true, reason: 'scope_everyone' });
  });

  it('scope teams admits only a sender sharing a team', () => {
    expect(check('alice-agent', 'bob-agent')).toEqual({ allow: true, reason: 'shared_team' });
    expect(check('carol-agent', 'bob-agent')).toEqual({ allow: false, reason: 'no_shared_team' });
  });

  it('scope only admits the allow list, not team mates', () => {
    expect(check('alice-agent', 'dana-agent')).toEqual({ allow: true, reason: 'allow_list' });
    expect(check('alice-second', 'dana-agent')).toEqual({ allow: true, reason: 'allow_list' });
    expect(check('bob-agent', 'dana-agent')).toEqual({ allow: false, reason: 'not_in_allow_list' });
  });

  it('a guest needs a grant to the owner, whatever the scope', () => {
    // bob is teams-scoped and gina shares t1, but only the grant admits her.
    expect(check('gina-agent', 'bob-agent')).toEqual({ allow: true, reason: 'guest_grant' });
    // alice is everyone-scoped: a guest does not count under everyone.
    expect(check('gina-agent', 'alice-agent')).toEqual({ allow: false, reason: 'guest_without_grant' });
    expect(check('gina-agent', 'dana-agent')).toEqual({ allow: false, reason: 'guest_without_grant' });
  });

  it('a guest grant also admits a guest under scope only', () => {
    const snap = snapshot({ guestGrants: [{ guestId: 'gina', personId: 'dana' }] });
    expect(check('gina-agent', 'dana-agent', {}, snap)).toEqual({ allow: true, reason: 'guest_grant' });
  });

  it('the always-allowed rules apply to guests too', () => {
    const snap = snapshot({ agents: [{ agentId: 'g1', personId: 'gina' }, { agentId: 'g2', personId: 'gina' }, { agentId: 'd1', personId: 'dana' }] });
    expect(check('g1', 'g2', {}, snap)).toEqual({ allow: true, reason: 'own_agent' });
    expect(check('g1', 'd1', { replyGranted: true }, snap)).toEqual({ allow: true, reason: 'reply' });
    // Others may message a guest's agents by the guest's own scope.
    expect(check('d1', 'g1', {}, snap)).toEqual({ allow: true, reason: 'scope_everyone' });
  });

  it('allows a recipient with no known owner', () => {
    expect(check('gina-agent', 'stray')).toEqual({ allow: true, reason: 'recipient_unowned' });
    expect(check('stray', 'unknown')).toEqual({ allow: true, reason: 'recipient_unowned' });
  });

  it('treats an unowned sender as a non-member with no teams', () => {
    expect(check('stray', 'alice-agent')).toEqual({ allow: true, reason: 'scope_everyone' });
    expect(check('stray', 'bob-agent')).toEqual({ allow: false, reason: 'no_shared_team' });
    expect(check('stray', 'dana-agent')).toEqual({ allow: false, reason: 'not_in_allow_list' });
    // An owner Control listed for an agent but not in people is the same.
    expect(check('ghost-agent', 'bob-agent')).toEqual({ allow: false, reason: 'no_shared_team' });
    expect(check('ghost-agent', 'alice-agent')).toEqual({ allow: true, reason: 'scope_everyone' });
  });

  it('a recipient owner missing from people falls back to the workspace default scope', () => {
    expect(check('alice-agent', 'ghost-agent', {}, snapshot({ defaultScope: 'everyone' }))).toEqual({ allow: true, reason: 'scope_everyone' });
    expect(check('alice-agent', 'ghost-agent', {}, snapshot({ defaultScope: 'teams' }))).toEqual({ allow: false, reason: 'no_shared_team' });
  });
});

describe('messaging policy snapshot validation', () => {
  const valid = {
    generation: 3,
    mode: 'audit',
    defaultScope: 'teams',
    people: [
      { personId: 'p1', scope: 'only', allow: ['p2'], teams: ['t'], admin: true, guest: false },
      { personId: 'p2', scope: 'everyone', allow: [], teams: [], admin: false, guest: false },
      { personId: 'g', scope: 'teams', allow: [], teams: [], admin: false, guest: true },
    ],
    guestGrants: [{ guestId: 'g', personId: 'p1' }],
    agents: [{ agentId: 'a1', personId: 'p1' }],
  };
  const issue = (body: unknown) => {
    const result = messagingPolicySnapshotSchema.safeParse(body);
    return result.success ? null : result.error.issues[0]?.message;
  };

  it('accepts the contract shape, with agents optional', () => {
    expect(messagingPolicySnapshotSchema.safeParse(valid).success).toBe(true);
    const { agents: _agents, ...withoutAgents } = valid;
    expect(messagingPolicySnapshotSchema.safeParse(withoutAgents).success).toBe(true);
  });

  it('rejects unknown fields, bad enums and non-positive generations', () => {
    expect(issue({ ...valid, extra: true })).toBeTruthy();
    expect(issue({ ...valid, mode: 'on' })).toBeTruthy();
    expect(issue({ ...valid, defaultScope: 'only' })).toBeTruthy();
    expect(issue({ ...valid, generation: 0 })).toBe('generation must be a positive integer');
    expect(issue({ ...valid, generation: 1.5 })).toBeTruthy();
    expect(issue({ ...valid, people: [{ ...valid.people[0], extra: 1 }, ...valid.people.slice(1)] })).toBeTruthy();
  });

  it('rejects duplicates and dangling references', () => {
    expect(issue({ ...valid, people: [...valid.people, valid.people[1]] })).toMatch(/duplicate personId/);
    expect(issue({ ...valid, agents: [...valid.agents, valid.agents[0]] })).toMatch(/duplicate agentId/);
    expect(issue({ ...valid, agents: [{ agentId: 'a2', personId: 'nobody' }] })).toMatch(/not in people/);
    expect(issue({ ...valid, guestGrants: [{ guestId: 'p2', personId: 'p1' }] })).toMatch(/not a guest/);
    expect(issue({ ...valid, guestGrants: [{ guestId: 'g', personId: 'nobody' }] })).toMatch(/not in people/);
    expect(issue({ ...valid, people: [{ ...valid.people[0], allow: ['nobody'] }, ...valid.people.slice(1)] })).toMatch(/unknown person/);
    expect(issue({ ...valid, people: [{ ...valid.people[0], admin: true, guest: true }, ...valid.people.slice(1)] })).toMatch(/both admin and guest/);
  });

  it('bounds sizes', () => {
    const allow = Array.from({ length: 51 }, (_, index) => `p${index}`);
    expect(issue({ ...valid, people: [{ ...valid.people[0], allow }, ...valid.people.slice(1)] })).toBeTruthy();
    expect(issue({ ...valid, agents: Array.from({ length: 50_001 }, (_, index) => ({ agentId: `a${index}`, personId: 'p1' })) })).toBeTruthy();
    expect(issue({ ...valid, people: [{ ...valid.people[0], personId: 'x'.repeat(257) }] })).toBeTruthy();
    expect(issue({ ...valid, people: [{ ...valid.people[0], personId: 'has space' }] })).toBeTruthy();
  });
});
