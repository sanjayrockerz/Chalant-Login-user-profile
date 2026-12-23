# CI6.4C-P1 Auth Designation Authority Acceptance

Status covers only the bounded native Auth authority foundation. It is not production designation lifecycle readiness, hosted qualification, integrated CI6.4C acceptance or activation.

## P1.0 repository reconciliation

| Item                           | Observed and disposition                                                                                                                                                                                      |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Historical local main          | 7aa9e9307be3cee2655c073a73f1b85e08ec9a39, seven commits ahead of historical remote 1d283c12029f97b44b446e064417df59f4b290d3                                                                                   |
| Completed parent range         | The six commits below were validated as the accepted UP4A.2 handoff and published as eaa9401b6e4fe2c5aa32e96bd3dc77efce637aea                                                                                 |
| Later local commit             | 7aa9e9307be3cee2655c073a73f1b85e08ec9a39 contains lifecycle instrumentation only. It was preserved, not published, because clean build checks in its temporary worktree failed through symlinked dependencies |
| Original dirty files           | Six files were left untouched in canonical local main. They concern account deletion, lifecycle outbox and safety ordering and remain uncommitted                                                             |
| Original worktrees and stashes | Five pre-existing linked worktrees and zero stashes were preserved. The active P1 branch is a clean child of published eaa9401                                                                                |
| Existing hosted evidence       | The handoff pin check and 13 accepted validation groups were reported in UP4A.2. This task did not rerun them. Auth pins matched the exact eaa9401 tree                                                       |
| Reconciliation publication     | Ordinary push to remote main was independently confirmed at eaa9401. No force push or hook bypass was used                                                                                                    |

The accepted completed commits, in order, were 76ce72d fix(auth): release verified checked disclosure owners on abort, 2a594f7 feat(auth): coordinate protected disclosure and scoped history reservations, 1d5b783 fix(auth): reuse deletion transaction and claim causally ready lifecycle events, 71295a5 fix(auth): drain background workers before storage shutdown and verify readiness, 7be86d9 refactor(auth): tighten canonical and safety types and exercise lifecycle contracts, and eaa9401 feat(auth): coordinate reversible account restrictions and deadline-bound deletion.

## Implementation inventory

P1 changes are additive and isolated on branch codex/ci64c-p1-auth-authority from eaa9401.

| File                                                                          | Purpose                                                                                                                     |
| ----------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| prisma/auth.schema.prisma                                                     | Distinct Curator and Creator designation enums, fact model and User relation                                                |
| prisma/migrations/20261222120000_platform_designation_authority/migration.sql | Additive table, constraints, transition guard and no-write-grant migration                                                  |
| prisma/baseline/20261009160000_canonical_schema.json                          | Current schema hash and new migration hash for repository migration governance                                              |
| src/canonical-auth/platform-authority.types.ts                                | Versioned request, response and typed disposition contract                                                                  |
| src/canonical-auth/platform-authority.service.ts                              | Current Auth lifecycle and designation observation, revision digest and bounded exact set read                              |
| src/canonical-auth/platform-authority.controller.ts                           | Strict isolated requester and target operations                                                                             |
| src/canonical-auth/platform-authority-credential-verifier.ts                  | v2 HMAC, purpose/audience, timestamp, nonce and replay checks                                                               |
| src/canonical-auth/platform-authority.module.ts                               | Explicitly isolated module, not imported by production Auth composition                                                     |
| src/canonical-auth/platform-authority.service.spec.ts                         | Eight focused unit cases                                                                                                    |
| scripts/ci64c-p1-platform-authority-acceptance.ts                             | Thirty disposable native PostgreSQL and authenticated HTTP cases plus local diagnostics                                     |
| scripts/run-ci64c-p1-platform-authority.mjs                                   | Bounds disposable PostgreSQL/Redis, builds baseline and upgrade fixtures, validates privileges and removes owned containers |
| docs/ci6.4/CI6.4C-P1-AUTH-AUTHORITY-CONTRACT.md                               | Downstream contract and authority boundaries                                                                                |
| docs/ci6.4/CI6.4C-P1-AUTH-DESIGNATION-AUTHORITY-ACCEPTANCE.md                 | This acceptance and evidence record                                                                                         |

## Migration and database evidence

The accepted Auth baseline documentation states that the historical pre-canonical migration chain is not a valid empty-database replay path. Accordingly, the runner generated the accepted parent Prisma schema with the documented migrate diff from-empty approach, then applied the accepted SQL-only lifecycle foundations 20261220100000_account_management and 20261220110000_lifecycle_delivery and the new P1 additive migration to disposable databases. The upgrade database held a pre-existing synthetic account before P1 was applied.

Final runner evidence reported both fresh and upgrade Prisma schema diffs empty, the synthetic upgrade account preserved and zero migration-created designation rows. Existing application role, migration role and independent fixture role were distinct. Runtime had no superuser, schema/table ownership, role membership or designation insert/update/delete authority. It had only the specified read columns. P1-29 verified PostgreSQL error 42501 for runtime insert, update and delete. A lifecycle no-op revision update was rejected with 23514.

The new migration was applied once to each disposable database. Prisma migrate deploy was not used because the accepted baseline explicitly disallows replaying invalid historical migrations and has no approved baseline adoption record for these synthetic databases. Therefore this acceptance does not claim repeat migrate deploy history behavior. Empty schema diffs and a fresh and upgrade rehearsal were verified.

The new migration sets no designation and leaves application mutation authority ungranted. No historical migration file was changed. The manifest hash for the current canonical Prisma schema and the new migration was verified by migration governance validation.

## Acceptance cases

Final registered isolated PostgreSQL and HTTP acceptance passed 30/30.

1. Current eligible platform Curator.
2. Applicable current Creator designation.
3. Independent Curator and Creator facts.
4. Ordinary account with neither designation.
5. Complete bounded subject coverage.
6. Source revision and expiry correspondence.
7. Independent requester and target observations.
8. Repeated observation with unchanged state.
9. Ordinary active requester denied Curator authority.
10. Curation role cannot substitute.
11. Community appointment or enrollment cannot substitute.
12. Curator revocation changes the observation revision and authority outcome.
13. Creator revocation is observed with the new source revision.
14. Stored designation cannot override account restrictions.
15. Deletion tombstone denies.
16. Unknown Auth subject is unresolved.
17. Missing lifecycle row is unresolved.
18. Conflicting account and lifecycle states fail closed.
19. Substituted actor binding is rejected.
20. Exact ordered target set is preserved, including when actor is also a requested target.
21. Unauthorized service caller is rejected.
22. Wrong audience and purpose are rejected.
23. Tampered scope or intent digest is rejected.
24. Unsupported contract version is rejected.
25. Expired deadline is rejected.
26. Malformed, empty, duplicate and oversized request sets are rejected.
27. Source access denial produces no positive authority.
28. Concurrent designation changes never return partial target coverage.
29. Restricted runtime cannot write designation facts and database transition rules reject no-op lifecycle revisions.
30. Production AppModule and CanonicalAuthModule do not contain the isolated authority module or controller.

The 30 cases are the P1 prerequisite suite. They are not the separate 25-case integrated CI6.4C suite in the Knowledge acceptance matrix.

## Local diagnostics

Final local synthetic diagnostics used a 512 MiB / 2 CPU PostgreSQL 16.15 container and 128 MiB / 1 CPU Redis 7.4.12 container. These limits are test harness limits, not production capacity claims. The final acceptance measured one requester request, one 100-target batch and eight concurrent bounded requests. It observed 10 request samples, zero errors, p50 8.61 ms and p95 9.14 ms. Request sizes were 760 bytes for one requester response, 25,298 bytes for the 100-target response and 3,648 bytes per concurrent response. Eight concurrent requests completed in 9.25 ms total in that local run.

Source inspection confirms one set-based SQL authority query per operation, with a local 1,200 ms PostgreSQL statement timeout. The harness emitted per-request timing and size data. A separate PostgreSQL log parser was removed after it failed to recognize prepared-statement log output; no database-statement count is claimed from that parser. No production throughput, SLO, query-plan, native-network, cancellation or capacity claim is made. HTTP disconnect is checked before and after the read but cannot currently propagate an AbortSignal into the Prisma transaction. Deadline and transaction timeouts bound that residual database work.

## Validation actually executed

| Command or check                                                                                    | Result                                                                                                                                                         |
| --------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| node --check services/personal-email-signup-backend/scripts/run-ci64c-p1-platform-authority.mjs     | Pass                                                                                                                                                           |
| node services/personal-email-signup-backend/scripts/run-ci64c-p1-platform-authority.mjs             | Pass, 30/30, fresh and upgrade schema diffs empty                                                                                                              |
| cd services/personal-email-signup-backend && npm run migration:governance:check                     | Pass, MIGRATION_GOVERNANCE_VALID                                                                                                                               |
| cd services/personal-email-signup-backend && npx prisma validate --schema=prisma/auth.schema.prisma | Pass                                                                                                                                                           |
| cd packages/phone-normalization && npm run build                                                    | Pass, temporary generated dist used to resolve local package in isolated worktree                                                                              |
| cd services/personal-email-signup-backend && npm run build                                          | Pass using temporary hard-linked dependency directory and a task-worktree-local package link; the original canonical checkout dependency tree was not modified |
| cd services/personal-email-signup-backend && npm run typecheck                                      | Pass using that same temporary local dependency arrangement                                                                                                    |
| cd services/personal-email-signup-backend && npm run lint                                           | Pass                                                                                                                                                           |
| cd services/personal-email-signup-backend && npm run test:migration-governance                      | Pass, 4/4                                                                                                                                                      |
| cd services/personal-email-signup-backend && npm run test:auth-lifecycle-outbox:evidence            | Pass, 6/6                                                                                                                                                      |
| cd services/personal-email-signup-backend && npm run test:unit -- --runInBand                       | Pass, 54 suites and 395 tests                                                                                                                                  |
| Prettier check on all new TypeScript and MJS files                                                  | Pass                                                                                                                                                           |
| git diff --check                                                                                    | Pending final publication validation                                                                                                                           |

The unit suite printed expected error/warning logs from negative-path tests and a ts-jest warning about compiling the local package generated JavaScript. Jest reported all cases passed. The known native full build initially failed under symlinked dependency resolution with TS2742, then exposed a broken relative package symlink in the temporary worktree. The dependencies were hard-linked locally and the workspace package build was run from the actual worktree, after which build and typecheck passed. The temporary package link and generated package output will be removed after final checks.

## Failed attempts and corrected harness issues

- Initial migrate deploy against an empty synthetic database replayed the historical 20250521120000_switch_user_ids_to_uuid migration and failed in its transaction. This matches the accepted baseline warning. The harness was changed to use canonical schema initialization plus accepted SQL-only lifecycle foundations and the new additive migration. No historical migration was modified and no migrate resolve was used.
- Prisma 6.7 rejected an unsupported schema option on migrate diff. The harness was corrected to use the documented schema-datamodel input directly.
- The upgrade seed omitted required updatedAt and the native fixture omitted the Prisma-generated UUID id. Both synthetic inserts were corrected.
- Initial schema diff found mismatched designation FK name, defaults and update action. The additive migration was aligned with the Prisma schema, then fresh and upgrade diffs returned empty.
- The first permission assertion asked for whole-table SELECT while the service was intentionally granted column-level SELECT. It was corrected to check the required column privilege and denied write privileges.
- TypeScript caught unknown numeric deadline comparison and mixed void/HTTP response inference in concurrent test code. Both test issues were corrected before the final suite.
- One failed test setup left only the child acceptance process alive with idle disposable DB clients. That process was the task's own, had already failed before opening the HTTP service, and was terminated; the runner then removed its uniquely labelled disposable containers. No other infrastructure was touched.
- A log-based query count failed because Docker/PostgreSQL logs were not available in the expected parser window. That check was removed. Request timing, output size, zero errors and source-level set-based query shape are reported; statement count remains unverified by runtime logs.
- One shell command pointed to a missing parent node_modules/.bin/tsc. It was immediately retried using the service-local binary and passed.

No failed acceptance case was suppressed or removed. All 30 required P1 cases ran in the final successful execution.

## Limitations and gates

- The authority module is intentionally not in production composition. Its HMAC key and Redis replay store were synthetic test configuration only.
- No Auth-to-Community production network path, native identity mapping, Profile Creator correspondence, Community membership, semantic relevance, viewer privacy, portfolio enumeration or Curation integration was implemented.
- Production grant/revoke authorities and procedures remain a separate owner-governed requirement.
- No production migration, deployment, staging access, account mutation or designation was attempted.
- Disconnect cannot cancel an in-flight Prisma query. The request deadline and database limits bound it, and a disconnected response is not delivered.
- Query-plan and PostgreSQL statement-count diagnostics were not independently captured. Local timing is not a throughput or SLO qualification.
- Hosted CI for the new P1 commits is pending publication and will be reported separately from local acceptance.
- The separate lifecycle instrumentation commit 7aa9e93 and six dirty canonical-checkout files remain preserved and unpublished.

## Publication record

The task branch is based on eaa9401b6e4fe2c5aa32e96bd3dc77efce637aea. P1.1–P1.2 was committed as 0f8d2a75f47640884abdbca02a78629c04fbc127 and P1.3–P1.5 as 1403ef496ae29899eb3558e0284e18398a58bc1a. Each was pushed by ordinary fast-forward to remote main and independently confirmed. This acceptance document is part of the final P1.6 publication. Hosted workflow outcomes are reported after the final push and do not imply production readiness.
