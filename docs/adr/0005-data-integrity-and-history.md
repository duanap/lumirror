# Preserve evaluation history and make partial writes reviewable

Date: 2026-12-03

Status: implemented for the v1.6.0 review branch. Deployment and database migration remain separate owner-operated steps.

## Context

The R2 contract protected relational atomicity while preserving older business behavior. That behavior included deleting scored activities, moving historical activity ownership when a team moved, returning a different activity when an explicit ID was not accessible, and reporting an entire batch as failed after some items had committed. v1.6.0 deliberately changes these contracts as part of the approved privacy and data-integrity remediation.

## Decisions

### Lifecycle and dates

`server/domain/evaluation/lifecycle.mjs` is the shared lifecycle authority. Activity time intervals are `[startTime, endTime)`: the end instant is closed to new submissions. Repository writes require explicit timezone-bearing dates and normalize them to UTC. An invalid interval never becomes an active activity.

An activity with any score cannot be deleted through ordinary CRUD or batch operations. Operators terminate an activity with a reason or archive a closed activity. Termination preserves the original schedule and scores, records `terminatedAt`, and prevents reopening. An ended activity cannot have its schedule moved back into an open interval. Published or withdrawn results retain their publication marker and freeze changes to the activity; archival remains available.

Period updates validate all associated activities in the same transaction. A shorter period cannot exclude an existing child interval. A period with an active, upcoming, or temporarily disabled activity cannot be deactivated until those activities are closed. Activity creation, update, and import enforce the opposite side of the same containment rule.

The minimum privacy sample size is an integer from 3 through 100 and is fixed at activity creation. It is a qualification threshold, not proof that anonymous invitation holders are distinct natural persons. Publication and suppression are handled by the publication repository.

### Historical organization ownership

The `department_id` and `team_id` of an activity represent historical ownership. Moving a team updates current employees and account scope, and invalidates affected account sessions through `authVersion`; it does not move existing activities into the new department's results scope.

New activities capture an owner organization snapshot and target organization snapshots. Migration captures the state currently available, marking it as a baseline with unknown accuracy before migration. The team-move operation also captures a missing owner snapshot before applying a move. A baseline must not be described as reconstructed historical truth.

Organization edits use a field allowlist. An omitted `status` keeps the previous status, including `inactive`. Administrators can list inactive teams to reactivate them. Deletion checks include polymorphic evaluation targets as well as tasks, scores, employees, accounts, and owned activities. A department referenced by historical activity ownership cannot be deleted.

### Import validation

Business JSON import preserves current account credentials and validates the uploaded business graph before replacement. In addition to relationship checks, every individual score must:

- have exactly the activity's enabled dimensions;
- use integer values inside each historical dimension's range;
- match the total recomputed with that activity's rules and rounding mode;
- match the activity's rule version and semantic signature when these are present; and
- reference exactly one submitted task in the same activity and with the same target.

Invalid historical scores block import; import does not silently rewrite them. Legacy records without rule metadata receive an activity-level baseline signature. Individual values and totals are preserved. Historical ownership snapshots permit a valid team to have moved since activity creation. Publication snapshots have their own aggregate, sample, ranking, and relationship validation before restore.

New invitation credentials carry `credentialVersion: hmac-sha256-v1`; import preserves their keyed digests and separately validates the credential key identity. Legacy raw hashes are upgraded by the credential migration in the restore transaction. Plaintext invitation codes and timed links are not restored into credential payloads.

### Durable batch outcomes

`batch_operations` and `batch_operation_items` make each requested item observable. A caller supplies an `idempotencyKey`; reusing it for an identical request returns the stored result. Reusing it for different content returns `IDEMPOTENCY_CONFLICT`.

Each mutation, its successful item result, and its audit entry share one short synchronous transaction. Nested repository transactions use SQLite savepoints. A business rejection rolls back that item and is recorded as failed while later items continue. A system error rolls back the current mutation, records failure, skips the unexecuted remainder, and returns an interrupted result. If storage itself cannot persist the error report, already committed item outcomes remain queryable after recovery.

An abandoned `running` operation is reconciled on the next read: pending items become skipped, and no mutation is replayed automatically. Retrying failed or skipped items is a separate request with a new idempotency key. Operation queries are limited to the initiating account or an administrator.

This mechanism does not introduce a process-wide request mutex. Transactions contain no asynchronous hashing, network calls, or file work.

### Bounded work

Activity creation accepts at most 200 participant qualifications and 20,000 newly generated tasks, counted after self-exclusion and before task allocation or writes. These are operational safety bounds, not measured throughput guarantees. Employee APIs paginate by default with 20 rows and a maximum page size of 200. An explicit internal-only option query may read the scoped employee collection; the HTTP API does not expose that bypass.

## Validation

`scripts/tests/data-hardening.test.mjs` covers the lifecycle boundary, scored-deletion protection, reverse period validation, status preservation, historical ownership, target-only delete references, invalid score imports, nested rollback, idempotent partial batch results, credential creation, task bounds, and abandoned operation recovery.

The original regression gates remain required. Test clients use real session records, refreshed cookies, and current scoring signatures. They must not rewrite responses or substitute old cookies to make outdated assertions pass. The legacy EdgeOne API has its own compatibility smoke; the current-task SQL smoke now exercises the native production route graph.

## Migration and rollback implications

Schema 5 adds publication, session, batch, maintenance, and explicit historical-access state. The old application must reject a Schema 5 database before changing it. Keep an integrity-checked, encrypted backup of the old database and its separately stored matching secrets before migration.

Before new writes, rollback can restore both the old application and its compatible database backup. After new writes, restoring the old backup would discard those writes; prefer a forward fix or an explicitly reviewed data reconciliation. A successful repository test does not imply that production configuration, live data migration, or deployment has been performed.
