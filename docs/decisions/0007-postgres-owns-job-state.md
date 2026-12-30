# 0007: Postgres owns job state; the queue can be lost

**Decision.** The `jobs` table is the truth. BullMQ only says what to work on next. Every state change is a conditional update, and results are also checked against the attempt number.

**Why.** Queues deliver at least once, and a stalled worker may wake up late. Conditional updates make duplicates harmless. A reconcile step re-queues jobs that Redis forgot.

**Cost.** Two stores to run, and a short window in which a job is saved but not yet queued.

**Rejected.** State in Redis only (lost history, weak queries); a queue inside Postgres (fewer parts, but retries and stall detection would be hand-written).
