# Trajectory: Preserve signed qualified DM reply intent through storage and opt-in projection

> **Status:** ✅ Completed
> **Task:** 740
> **Confidence:** 98%
> **Started:** December 1, 2026 at 12:09 PM
> **Completed:** December 1, 2026 at 12:14 PM

---

## Summary

Preserved explicit qualified DM reply_required without changing signed bytes; red true/false storage failures become green, omission remains unknown, and opt-in projection/exact retry/conflict behavior is covered.

**Approach:** Added true/false/omission source-composition regression first, then matched the existing ordinary payload spread; SQLite57/57, isolated strict-role TLS PostgreSQL3/3 and typecheck passed. No live runtime, publication or authority changes.

---

## Chapters

### 1. Initial work
*Agent: layered_liveness_coordinator*

- Pass explicit reply_required through the qualified sendDm payload without changing signed bytes or replay fences: Pass explicit reply_required through the qualified sendDm payload without changing signed bytes or replay fences

## Exact product checkpoint and commands

Product commit: `c61c1d207ef783303f74f7cba9440b7d4dc0fd00`, parent `4c1324fc2c025c835f94e16d9ce5748e6080e0c3`. Source/test files: `packages/engine/src/routes/dm.ts` and `packages/engine/src/__tests__/conformance/senderIncarnation.test.ts`. The red run used the new regression against unchanged parent production code (2 failures, 1 pass); the following runs used the source/test bytes committed in c61. These are focused local receipts, not the later full official CI qualification.

From `packages/engine`, through the shared `aw-heavy` queue:

- Red: `npx vitest run src/__tests__/conformance/senderIncarnation.test.ts -t 'preserves qualified reply intent' --maxWorkers=1 --no-file-parallelism`
- Green SQLite: `npx vitest run src/__tests__/conformance/senderIncarnation.test.ts src/__tests__/conformance/replyIntent.test.ts --maxWorkers=1 --no-file-parallelism` (57/57).
- PostgreSQL child: `npx vitest run --config vitest.conformance-pg.config.ts src/__tests__/conformance/senderIncarnation.test.ts -t 'preserves qualified reply intent' --maxWorkers=1 --no-file-parallelism` (3/3). The finite wrapper created a fresh native-local PostgreSQL 15.17 cluster on T7, not a container or a shared database. Distinct restricted owner/runtime roles, TLS verification and owned-cluster cleanup were checked. No broad PostgreSQL 15 support claim.
- `npm run typecheck` and `npm run build` passed.

Exact local sanitized receipts: `engine740-qualified-intent-{red,green,typecheck,build}-20261201.log`, `engine740-qualified-intent-native-pg-20261201.json`, and `engine740-local-source-repair-c61c1d20-20261201.json` under `/Volumes/T7/agent-handoffs`. The PostgreSQL wrapper is `engine740-qualified-intent-native-pg-fixture-20261201.py`; no DSNs or passwords are retained in receipts.
