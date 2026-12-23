/**
 * Caps on one messaging policy snapshot (docs/messaging-policy.md, "Limits").
 * Dependency-free so the actors gateway can share the body cap.
 *
 * With every id at the maximum length the largest valid body serializes to
 * about 13.6 MiB, under {@link MESSAGING_POLICY_MAX_BODY_BYTES}.
 */
export const MESSAGING_POLICY_LIMITS = Object.freeze({
  people: 10_000,
  allowPerPerson: 50,
  /** `allow` entries across all people. */
  allowTotal: 25_000,
  teamsPerPerson: 100,
  /** `teams` entries across all people. */
  teamsTotal: 25_000,
  guestGrants: 10_000,
  agents: 50_000,
  idLength: 64,
});

/** The largest PUT body the actors gateway forwards on the messaging policy route. */
export const MESSAGING_POLICY_MAX_BODY_BYTES = 16 * 1024 * 1024;
