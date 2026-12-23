# CI6.4C-P1 Auth Platform Authority Contract

Status is an isolated internal foundation. The module is absent from the running AppModule and CanonicalAuthModule. This contract grants no appointment, administration, production activation or downstream Creator discovery authority.

## Ownership

| Fact or decision                                      | Owner                                  | Auth responsibility in this batch                                         |
| ----------------------------------------------------- | -------------------------------------- | ------------------------------------------------------------------------- |
| Platform Curator and Creator designation              | Auth                                   | Persist distinct designation facts and report current source observations |
| Canonical account identity and lifecycle eligibility  | Auth                                   | Bind to canonical Auth subject and existing lifecycle authority           |
| Editorial authorization                               | Curation                               | Not inferred from an Auth designation                                     |
| Community membership, enrollment and local governance | Community                              | Not returned or decided by Auth                                           |
| Canonical Creator identity and correspondence         | Profile                                | Not established by Auth                                                   |
| Semantic Creator or Content meaning                   | Knowledge                              | Not established by Auth                                                   |
| Viewer privacy, blocks and discoverability            | Profile or approved relationship owner | Not established by Auth                                                   |
| Native work identity, attribution and source access   | Publisher                              | Not inferred from account or designation facts                            |

The contract follows COMMUNITY-CREATOR-OWNER-DECISIONS.md OD1.1–OD1.3 and the downstream scope in CREATOR-AUTHORITY-CONTRACT-AND-PLAN.md. Creator designation is independent from Curator designation and account eligibility. It is not a universal prerequisite for ordinary eligible enrolled authors' approved Community Content submission rights.

## Native storage

Migration 20261222120000_platform_designation_authority adds enums PlatformDesignationKind with CURATOR and CREATOR, PlatformDesignationState with CURRENT and REVOKED, and table platform_designation_facts.

Each row is bound to User.id and has one unique auth_subject/designation slot, state, monotonic revision, first designated_at, optional revoked_at and transition changed_at. Database checks reject nonpositive revisions and inconsistent state/timestamp pairs. A trigger requires revision one for an initial current row, prevents edits to fact identity, requires a state transition with an exact one-step revision advance, and sets transition time in PostgreSQL. Regranting uses the same row with a higher revision. Hard account deletion cascades the fact. Historical individual transitions are not retained in this table.

The migration grants no application write permission and performs no designation backfill. The migration baseline manifest pins the new schema and migration hashes. Existing migration files remain unchanged.

## Authority operations

Both routes exist only in the isolated PlatformAuthorityModule.

| Operation                     | Method and path                                                 | Result                                                                                                |
| ----------------------------- | --------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| Requester Curator observation | POST /internal/v1/community/creator-authority/requester/observe | Account and Curator authority for the exact actor                                                     |
| Bounded target observation    | POST /internal/v1/community/creator-authority/targets/observe   | Account and Creator designation facts for the exact target set, after current requester authorization |

### Request envelope

The exact JSON object fields are contractVersion, providerVersion, action, audience, scope, requestAttemptId, actorAuthSubject, scopeDigest, intentDigest and deadlineUnixMs. The target operation also requires targetAuthSubjects.

contractVersion is 1. providerVersion is auth-platform-authority/1.0.0. Audience is community-creator-authority. Scope is community.creator_discovery.authority.observe. Actions are REQUESTER_AUTHORITY_OBSERVE and TARGET_AUTHORITY_OBSERVE. Digests are lowercase SHA-256 hex strings. Attempt and subject identifiers are UUIDs. Deadline is an epoch-millisecond integer with at most five seconds remaining when parsed. The UTF-8 JSON representation is limited to 32,768 bytes. Target sets contain 1–100 unique UUIDs in ascending canonical string order. The actor may also appear in the target set. Auth deduplicates the source read while preserving every requested target association.

Scope and intent digests are opaque correspondence bindings. Auth does not interpret Community membership, semantic scope, Profile identity or discovery intent.

The request field types are as follows.

| Field                                 | Type and rule                                           |
| ------------------------------------- | ------------------------------------------------------- |
| contractVersion                       | Integer 1                                               |
| providerVersion                       | String auth-platform-authority/1.0.0                    |
| action                                | Exact operation action string                           |
| audience and scope                    | Exact strings named above                               |
| requestAttemptId and actorAuthSubject | UUID strings                                            |
| scopeDigest and intentDigest          | 64 lowercase hexadecimal characters                     |
| deadlineUnixMs                        | Safe integer epoch milliseconds                         |
| targetAuthSubjects                    | Target operation only, 1–100 sorted unique UUID strings |

### Transport security

Requests require an explicitly configured service identity with protocol version v2, the exact audience and scope, a configured key, and HMAC-SHA256 over canonical JSON body digest, service identity, POST method, exact path, nonce, timestamp, audience and scope. Headers are x-auth-service-id, x-auth-key-id, x-auth-timestamp, x-auth-nonce and x-auth-signature. Timestamp skew is limited to 60 seconds. A 43-character URL-safe nonce is reserved in Redis for 125 seconds with SET NX. The operation has no legacy credential fallback. Authentication failures do not query authority facts.

The module returns no email, username, credentials, private evidence or raw lifecycle fence records. An unauthorized requester receives no target rows.

### Source and disposition semantics

One Prisma repeatable-read transaction reads the complete requested set with a single set-based SQL statement. SET LOCAL statement_timeout is 1,200 ms, acquisition wait is at most 400 ms, transaction timeout is 1,800 ms, and a response expires no later than two seconds after the database observation or at the request deadline, whichever comes first. A relevant account, lifecycle, tombstone, deletion-fence or designation change changes the revision digest. Consumers must re-observe before using authority as current.

Account eligibility is derived from the current User summary and existing Auth lifecycle account and view, including verification, active account and voluntary state, suspension, disablement, deletion tombstones and pending or recovery-required ACCOUNT_DELETION_V1 safety operations. Consistent active verified facts with no restriction are ELIGIBLE. Other consistent active or account-restriction states are INELIGIBLE or RESTRICTED. A definitive deletion tombstone is DELETED. Missing facts are UNRESOLVED. Contradictory source summaries are CONFLICT.

Designation observations are CURRENT, ABSENT, REVOKED, NOT_APPLICABLE, UNRESOLVED or CONFLICT. Account restrictions remain a separate field and cannot be overridden by a stored designation. A target may therefore have a current Creator designation and a restricted account at the same observation. Consumers must apply the owning eligibility contract rather than treating designation alone as permission.

Requester outcome is AUTHORIZED, DENIED, UNRESOLVED or CONFLICT, with complete true for the one-subject source read. Target outcome is COMPLETE only when the requester has an eligible account and current platform Curator designation and one ordered disposition exists for each exact target. Otherwise it is DENIED, complete false, with zero covered targets and no target rows. A complete target response includes requested digest, requested and covered counts and ordered target rows. Unknown subjects remain unresolved rather than becoming eligible.

Every response begins with contractVersion, providerVersion, requestAttemptId, actorAuthSubject, scopeDigest, intentDigest, observedAt, expiresAt and authorityRevision. Requester responses add outcome, complete and requester. The requester object contains accountEligibility, curatorDesignation, accountStatus, lifecycleStatus, accountStatusRevision, lifecycleRevision and designationRevision. Target responses add outcome, complete, requestedSubjectsDigest, requestedCount, coveredCount and targets. Each target row contains authSubject, accountEligibility, creatorDesignation, accountStatus, lifecycleStatus, accountStatusRevision, lifecycleRevision and designationRevision. Revisions are returned as decimal strings where backed by database bigint values. Unknown revisions are null.

Malformed requests return 400, unauthenticated callers return 401, configured callers without the exact audience/scope receive 403, expired request work returns 504, and unavailable source or replay protection returns 503. Refusal bodies do not disclose private source records.

The envelope repeats version, attempt, actor, scope digest, intent digest, observed and expiry timestamps, and a deterministic authorityRevision digest over source facts. It is an observation, not durable current-use authority. There is no CI6.4D receipt or persistence here.

### Deadline, cancellation and recovery

Expired input is rejected. A request that finishes after its deadline is rejected. Prisma and PostgreSQL bounds terminate slow work. HTTP disconnect is checked before and after the authority read. The current Prisma client interface has no propagated AbortSignal for the in-flight transaction, so disconnect does not cancel the database query immediately. The database statement and transaction bounds constrain this residual work. Downstream use must re-observe and compare the authority revision. Transport, Redis or source outage returns a refusal or service error, never positive authority.

## Isolated composition and downstream use

The module is registered only by scripts/ci64c-p1-platform-authority-acceptance.ts with disposable PostgreSQL and Redis. Runtime role reads are column-limited. The independent fixture role is used only in that disposable acceptance. The isolated module is not imported by production composition, and no route is activated.

CI6.4C consumers must preserve typed Auth subject identity, exact request scope and intent bindings, freshness, revision, complete correspondence and the appropriate Profile, Community, Knowledge, Curation, publisher and viewer-authority checks. Auth does not determine portfolio qualification, community enrollment, semantic relevance or visibility.

Production designation grant and revoke workflows, operators, authorization, review, audit, dual control and lifecycle procedures remain unimplemented and require separate authority. This foundation is not ready for production activation.
