# Changelog

## 1.6.0 — privacy and data integrity (release candidate)

Source baseline: `fac544ab988c765d44b799e6b4ae43e7fa005a6c` (1.5.1). This entry describes repository changes, not an assertion that production has deployed them.

### Behavior changes

- Manual publication after activity close, fixed minimum sample size (default 3), suppressed small groups and immutable snapshots across results, dashboard, trends and statistical export.
- High-entropy, one-time-displayed timed links with explicit browser-bound claim, retry without extending expiry, revocation and reissue.
- Server-backed administrator/evaluator sessions, current-session logout, recent-password verification, HMAC invitation digests and strict production configuration.
- Existing scores prevent activity deletion; termination, period containment, frozen historical organization ownership and explicit historical read grants.
- Durable per-item batch outcomes and idempotency, server-side pagination, grouped progress queries and bounded task generation.
- Strict score/relationship/publication validation for import, encrypted web business backups, staged larger uploads, consistent recovery backups and encrypted SQLite maintenance CLI.
- Hourly cleanup, daily encrypted backups when configured, weekly integrity checks and recorded maintenance outcomes.
- Shared lifecycle/rule signatures, current task rule version checks, immutable historical trend comparison and privacy-aware frontend flows.

### Migration and operations

Schema 4 to 5 is an explicit, backed-up maintenance operation. Existing numeric scores and passwords are retained. Migration revokes legacy timed links; all restored active timed links require reissue. Application-layer anonymity does not protect against a server/database operator who possesses full backups and application secrets. See SERVER_DEPLOYMENT.md before migration or rollback.

### Validation and tooling

Added backend privacy/security/migration/backup regressions and desktop/mobile browser tests. Removed the legacy smoke-test preload that substituted cookies and rewrote an error response. Pinned the documentation tool through package-lock.json and updated the compatible Vite dependency to resolve the advisories found during this change. CI includes backend and browser gates; deployment remains manual.
