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
